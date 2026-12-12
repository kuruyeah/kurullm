"""
semantic_cache.py
Thesis: Comparative Analysis of Distributed Semantic Caching Algorithms
        for Mitigating Denial of Wallet in LLM APIs.

Contains:
- Step 2: FastEmbed 384-dim Vector Generation (all-MiniLM-L6-v2)
- Step 3: NumPy L2 Vector Normalization
- Step 4: Redis Vector Search (KNN) & Distance-to-Similarity Conversion
- Step 7: Redis Cache Persistence with TTL (Memory Exhaustion Protection)
- Admin Control Plane: Runtime config, telemetry, index rebuild, entry CRUD, and query simulator
"""

import os

# Disable Xet chunker and increase HTTPS timeout for one-time model download
os.environ["HF_HUB_DISABLE_XET"] = "1"
os.environ["HF_HUB_DOWNLOAD_TIMEOUT"] = "120"
os.environ["HF_HUB_ETAG_TIMEOUT"] = "60"

import json
import time
import uuid
import logging
from typing import Any, Optional

import numpy as np
import redis
from fastembed import TextEmbedding
from redis.commands.search.field import NumericField, TextField, VectorField
from redis.commands.search.index_definition import IndexDefinition, IndexType
from redis.commands.search.query import Query

logger = logging.getLogger("DoW-Defense-Gateway")

# =====================================================================
# CONFIGURATION
# =====================================================================
REDIS_HOST = os.getenv("REDIS_HOST", "localhost")
REDIS_PORT = int(os.getenv("REDIS_PORT", 6379))

INDEX_NAME = "idx:semantic_cache"
DOC_PREFIX = "cache:faq:"
VECTOR_DIM = 384

EMBEDDING_MODEL_NAME = "sentence-transformers/all-MiniLM-L6-v2"
SIMILARITY_THRESHOLD = float(os.getenv("SIMILARITY_THRESHOLD", "0.80"))
CACHE_TTL_SECONDS = int(os.getenv("CACHE_TTL_SECONDS", "3600"))  # 1 hour TTL
DEFAULT_DISTANCE_METRIC = os.getenv("DISTANCE_METRIC", "COSINE").upper()
DEFAULT_INDEX_ALGORITHM = os.getenv("INDEX_ALGORITHM", "HNSW").upper()

# Redis Runtime Config Keys
CONFIG_CACHE_ENABLED_KEY = "config:cache_enabled"
CONFIG_THRESHOLD_KEY = "config:similarity_threshold"
CONFIG_TTL_KEY = "config:cache_ttl_seconds"
CONFIG_METRIC_KEY = "config:active_distance_metric"
CONFIG_ALGO_KEY = "config:active_algorithm"
CONFIG_HNSW_M_KEY = "config:hnsw_m"
CONFIG_HNSW_EF_CONSTRUCT_KEY = "config:hnsw_ef_construction"
CONFIG_HNSW_EF_RUNTIME_KEY = "config:hnsw_ef_runtime"
CONFIG_MAX_QUERY_CHARS_KEY = "config:max_query_chars"
CONFIG_USE_REAL_RAG_KEY = "config:use_real_rag"

# Redis Telemetry Keys
METRICS_HITS_KEY = "metrics:cache:hits"
METRICS_MISSES_KEY = "metrics:cache:misses"
METRICS_BYPASSED_KEY = "metrics:cache:bypassed"
METRICS_DOW_BLOCKED_KEY = "metrics:cache:dow_blocked"
METRICS_HIT_LATENCY_SUM_KEY = "metrics:cache:hit_latency_sum_ms"
METRICS_MISS_LATENCY_SUM_KEY = "metrics:cache:miss_latency_sum_ms"
METRICS_RECENT_EVENTS_KEY = "metrics:cache:recent_events"
MAX_RECENT_EVENTS = 50

VALID_ALGORITHMS = {"HNSW", "FLAT"}
VALID_METRICS = {"COSINE", "IP", "L2"}

# Global singletons (loaded once)
_embed_model: TextEmbedding | None = None
_redis_client: redis.Redis | None = None


def _decode_str(value: Any, default: str = "") -> str:
    if value is None:
        return default
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return str(value)


def _parse_int(value: Any, default: int) -> int:
    try:
        return int(_decode_str(value))
    except (TypeError, ValueError):
        return default


def _parse_float(value: Any, default: float) -> float:
    try:
        return float(_decode_str(value))
    except (TypeError, ValueError):
        return default


def _parse_bool(value: Any, default: bool) -> bool:
    if value is None:
        return default
    raw = _decode_str(value).strip().lower()
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"0", "false", "no", "off"}:
        return False
    return default


def get_embed_model() -> TextEmbedding:
    """Loads the FastEmbed ONNX model once into memory."""
    global _embed_model
    if _embed_model is None:
        logger.info(f"Loading FastEmbed model: {EMBEDDING_MODEL_NAME} ...")
        _embed_model = TextEmbedding(
            model_name=EMBEDDING_MODEL_NAME,
            cache_dir="./model_cache",
        )
    return _embed_model


def get_redis_client(force_reconnect: bool = False) -> redis.Redis:
    """Creates or returns the Redis Stack client connection."""
    global _redis_client
    if force_reconnect:
        _redis_client = None

    if _redis_client is not None:
        try:
            _redis_client.ping()
            return _redis_client
        except redis.exceptions.RedisError:
            _redis_client = None

    client = redis.Redis(
        host=REDIS_HOST,
        port=REDIS_PORT,
        decode_responses=False,  # Must be False for binary FLOAT32 vectors
        socket_connect_timeout=3,
        socket_timeout=5,
    )
    client.ping()
    _redis_client = client
    return _redis_client


# =====================================================================
# RUNTIME CONFIGURATION MANAGEMENT
# =====================================================================
def get_runtime_config(
    default_max_query_chars: int = 500,
    default_use_real_rag: bool = True,
) -> dict:
    """Reads dynamic semantic cache configuration from Redis with safe defaults."""
    r = get_redis_client()
    vals = r.mget(
        [
            CONFIG_CACHE_ENABLED_KEY,
            CONFIG_THRESHOLD_KEY,
            CONFIG_TTL_KEY,
            CONFIG_METRIC_KEY,
            CONFIG_ALGO_KEY,
            CONFIG_HNSW_M_KEY,
            CONFIG_HNSW_EF_CONSTRUCT_KEY,
            CONFIG_HNSW_EF_RUNTIME_KEY,
            CONFIG_MAX_QUERY_CHARS_KEY,
            CONFIG_USE_REAL_RAG_KEY,
        ]
    )

    distance_metric = _decode_str(vals[3], DEFAULT_DISTANCE_METRIC).upper()
    if distance_metric not in VALID_METRICS:
        distance_metric = "COSINE"

    index_algorithm = _decode_str(vals[4], DEFAULT_INDEX_ALGORITHM).upper()
    if index_algorithm not in VALID_ALGORITHMS:
        index_algorithm = "HNSW"

    return {
        "cache_enabled": _parse_bool(vals[0], True),
        "similarity_threshold": round(
            max(0.50, min(0.99, _parse_float(vals[1], SIMILARITY_THRESHOLD))), 2
        ),
        "cache_ttl_seconds": max(30, min(2592000, _parse_int(vals[2], CACHE_TTL_SECONDS))),
        "distance_metric": distance_metric,
        "index_algorithm": index_algorithm,
        "hnsw_m": max(4, min(128, _parse_int(vals[5], 16))),
        "hnsw_ef_construction": max(16, min(1000, _parse_int(vals[6], 200))),
        "hnsw_ef_runtime": max(4, min(500, _parse_int(vals[7], 10))),
        "max_query_chars": max(
            50, min(5000, _parse_int(vals[8], default_max_query_chars))
        ),
        "use_real_rag": _parse_bool(vals[9], default_use_real_rag),
    }


def update_runtime_config(
    *,
    cache_enabled: Optional[bool] = None,
    similarity_threshold: Optional[float] = None,
    cache_ttl_seconds: Optional[int] = None,
    max_query_chars: Optional[int] = None,
    use_real_rag: Optional[bool] = None,
    default_max_query_chars: int = 500,
    default_use_real_rag: bool = True,
) -> dict:
    """Updates runtime semantic cache settings in Redis without dropping cache entries."""
    r = get_redis_client()
    pipe = r.pipeline()

    if cache_enabled is not None:
        pipe.set(CONFIG_CACHE_ENABLED_KEY, b"1" if cache_enabled else b"0")

    if similarity_threshold is not None:
        if not (0.50 <= similarity_threshold <= 0.99):
            raise ValueError("similarity_threshold must be between 0.50 and 0.99.")
        pipe.set(CONFIG_THRESHOLD_KEY, f"{similarity_threshold:.2f}".encode("utf-8"))

    if cache_ttl_seconds is not None:
        if not (30 <= cache_ttl_seconds <= 2592000):
            raise ValueError("cache_ttl_seconds must be between 30 and 2592000 seconds.")
        pipe.set(CONFIG_TTL_KEY, str(int(cache_ttl_seconds)).encode("utf-8"))

    if max_query_chars is not None:
        if not (50 <= max_query_chars <= 5000):
            raise ValueError("max_query_chars must be between 50 and 5000 characters.")
        pipe.set(CONFIG_MAX_QUERY_CHARS_KEY, str(int(max_query_chars)).encode("utf-8"))

    if use_real_rag is not None:
        pipe.set(CONFIG_USE_REAL_RAG_KEY, b"1" if use_real_rag else b"0")

    pipe.execute()
    return get_runtime_config(
        default_max_query_chars=default_max_query_chars,
        default_use_real_rag=default_use_real_rag,
    )


# =====================================================================
# VECTOR INDEX INITIALIZATION / REBUILD
# =====================================================================
def rebuild_semantic_cache_index(
    algorithm: str = "HNSW",
    distance_metric: str = "COSINE",
    hnsw_m: int = 16,
    hnsw_ef_construction: int = 200,
    hnsw_ef_runtime: int = 10,
    preserve_entries: bool = True,
) -> dict:
    """
    Creates or rebuilds the RediSearch vector index with the specified algorithm & metric.
    When preserve_entries=True, drops only the index definition so existing `cache:faq:*`
    hashes are automatically re-indexed by Redis Stack.
    """
    algo = algorithm.strip().upper()
    metric = distance_metric.strip().upper()

    if algo not in VALID_ALGORITHMS:
        raise ValueError(f"Unsupported algorithm '{algorithm}'. Choose HNSW or FLAT.")
    if metric not in VALID_METRICS:
        raise ValueError(f"Unsupported distance metric '{distance_metric}'. Choose COSINE, IP, or L2.")
    if not (4 <= hnsw_m <= 128):
        raise ValueError("hnsw_m must be between 4 and 128.")
    if not (16 <= hnsw_ef_construction <= 1000):
        raise ValueError("hnsw_ef_construction must be between 16 and 1000.")
    if not (4 <= hnsw_ef_runtime <= 500):
        raise ValueError("hnsw_ef_runtime must be between 4 and 500.")

    r = get_redis_client()

    dropped_existing = False
    try:
        r.ft(INDEX_NAME).dropindex(delete_documents=not preserve_entries)
        dropped_existing = True
    except redis.exceptions.ResponseError:
        dropped_existing = False

    vector_params: dict[str, Any] = {
        "TYPE": "FLOAT32",
        "DIM": VECTOR_DIM,
        "DISTANCE_METRIC": metric,
    }
    if algo == "HNSW":
        vector_params.update(
            {
                "M": int(hnsw_m),
                "EF_CONSTRUCTION": int(hnsw_ef_construction),
                "EF_RUNTIME": int(hnsw_ef_runtime),
            }
        )

    schema = (
        TextField("original_query"),
        TextField("response"),
        NumericField("created_at"),
        NumericField("hit_count"),
        VectorField("embedding", algo, vector_params),
    )
    definition = IndexDefinition(prefix=[DOC_PREFIX], index_type=IndexType.HASH)
    r.ft(INDEX_NAME).create_index(fields=schema, definition=definition)

    pipe = r.pipeline()
    pipe.set(CONFIG_ALGO_KEY, algo.encode("utf-8"))
    pipe.set(CONFIG_METRIC_KEY, metric.encode("utf-8"))
    pipe.set(CONFIG_HNSW_M_KEY, str(int(hnsw_m)).encode("utf-8"))
    pipe.set(CONFIG_HNSW_EF_CONSTRUCT_KEY, str(int(hnsw_ef_construction)).encode("utf-8"))
    pipe.set(CONFIG_HNSW_EF_RUNTIME_KEY, str(int(hnsw_ef_runtime)).encode("utf-8"))
    pipe.execute()

    logger.info(
        "[Index Rebuild] Index=%s | Algo=%s | Metric=%s | PreserveEntries=%s",
        INDEX_NAME,
        algo,
        metric,
        preserve_entries,
    )

    return {
        "index_name": INDEX_NAME,
        "algorithm": algo,
        "distance_metric": metric,
        "hnsw_m": int(hnsw_m),
        "hnsw_ef_construction": int(hnsw_ef_construction),
        "hnsw_ef_runtime": int(hnsw_ef_runtime),
        "preserve_entries": preserve_entries,
        "dropped_existing": dropped_existing,
    }


def _ensure_index_exists(r: redis.Redis) -> None:
    """Ensures the RediSearch index exists; creates it using current config if missing."""
    try:
        r.ft(INDEX_NAME).info()
    except redis.exceptions.ResponseError:
        cfg = get_runtime_config()
        rebuild_semantic_cache_index(
            algorithm=cfg["index_algorithm"],
            distance_metric=cfg["distance_metric"],
            hnsw_m=cfg["hnsw_m"],
            hnsw_ef_construction=cfg["hnsw_ef_construction"],
            hnsw_ef_runtime=cfg["hnsw_ef_runtime"],
            preserve_entries=True,
        )


# =====================================================================
# STEP 2 & STEP 3: EMBEDDING GENERATION + L2 NORMALIZATION
# =====================================================================
def generate_normalized_embedding(text: str) -> bytes:
    """
    [STEP 2]: Generates a 384-dimensional vector using FastEmbed (all-MiniLM-L6-v2).
    [STEP 3]: Applies explicit L2 normalization via NumPy so ||v||_2 = 1.0.
              This guarantees mathematical comparability across COSINE, IP, and L2.
    """
    model = get_embed_model()

    # Step 2: Generate raw 384-dim embedding vector
    raw_vector = next(model.embed([text]))
    vec = np.asarray(raw_vector, dtype=np.float32)

    # Step 3: Explicit L2 Normalization: v_norm = v / ||v||_2
    l2_norm = np.linalg.norm(vec)
    if l2_norm > 0:
        normalized_vec = vec / l2_norm
    else:
        normalized_vec = vec

    # Convert to raw FLOAT32 bytes for Redis storage & search
    return normalized_vec.astype(np.float32).tobytes()


# =====================================================================
# STEP 4: REDIS VECTOR SEARCH & SIMILARITY CALCULATION
# =====================================================================
def _distance_to_similarity(vector_distance: float, active_metric: str) -> float:
    if active_metric == "L2":
        # On unit vectors: d_L2^2 = 2 * (1 - cosine_similarity)
        sim = 1.0 - (vector_distance / 2.0)
    else:
        # On unit vectors for COSINE and IP: distance = 1 - similarity
        sim = 1.0 - vector_distance
    return round(max(0.0, min(1.0, sim)), 4)


def search_semantic_cache(
    embedding_bytes: bytes,
    *,
    top_k: int = 1,
    threshold_override: Optional[float] = None,
    record_hit_on_entry: bool = True,
) -> dict:
    """
    [STEP 4]: Queries the Redis index for the closest cached question vector(s) (KNN)
    and converts Redis's raw distance into a normalized similarity score [0.0 - 1.0].
    """
    r = get_redis_client()

    raw_metric, raw_algo, raw_threshold = r.mget(
        [CONFIG_METRIC_KEY, CONFIG_ALGO_KEY, CONFIG_THRESHOLD_KEY]
    )
    active_metric = _decode_str(raw_metric, DEFAULT_DISTANCE_METRIC).upper()
    if active_metric not in VALID_METRICS:
        active_metric = "COSINE"

    active_algo = _decode_str(raw_algo, DEFAULT_INDEX_ALGORITHM).upper()
    if active_algo not in VALID_ALGORITHMS:
        active_algo = "HNSW"

    effective_threshold = (
        round(float(threshold_override), 4)
        if threshold_override is not None
        else round(_parse_float(raw_threshold, SIMILARITY_THRESHOLD), 4)
    )

    k = max(1, min(20, int(top_k)))

    redis_query = (
        Query(f"*=>[KNN {k} @embedding $vec_param AS vector_distance]")
        .sort_by("vector_distance")
        .return_fields("original_query", "response", "vector_distance", "hit_count", "created_at")
        .paging(0, k)
        .dialect(2)
    )

    try:
        search_results = r.ft(INDEX_NAME).search(
            redis_query,
            query_params={"vec_param": embedding_bytes},
        )
    except redis.exceptions.ResponseError as exc:
        if "no such index" in str(exc).lower():
            _ensure_index_exists(r)
            search_results = r.ft(INDEX_NAME).search(
                redis_query,
                query_params={"vec_param": embedding_bytes},
            )
        else:
            raise

    candidates = []
    for doc in search_results.docs:
        vec_dist = float(doc.vector_distance)
        sim_score = _distance_to_similarity(vec_dist, active_metric)
        doc_key = _decode_str(getattr(doc, "id", ""))
        entry_id = doc_key[len(DOC_PREFIX) :] if doc_key.startswith(DOC_PREFIX) else doc_key
        orig_q = _decode_str(getattr(doc, "original_query", None))
        resp_text = _decode_str(getattr(doc, "response", None))
        candidates.append(
            {
                "key": doc_key,
                "id": entry_id,
                "original_query": orig_q,
                "response": resp_text,
                "vector_distance": round(vec_dist, 6),
                "similarity_score": sim_score,
                "would_hit": bool(resp_text) and sim_score >= effective_threshold,
                "hit_count": _parse_int(getattr(doc, "hit_count", 0), 0),
                "created_at": _parse_int(getattr(doc, "created_at", 0), 0),
            }
        )

    best_similarity = 0.0
    cached_response = None
    matched_query = None
    matched_key = None

    if candidates:
        top = candidates[0]
        best_similarity = top["similarity_score"]
        cached_response = top["response"] or None
        matched_query = top["original_query"] or None
        matched_key = top["key"] or None

    is_hit = cached_response is not None and best_similarity >= effective_threshold

    if is_hit and record_hit_on_entry and matched_key:
        try:
            pipe = r.pipeline()
            pipe.hincrby(matched_key, "hit_count", 1)
            pipe.hset(matched_key, "last_hit_at", int(time.time()))
            pipe.execute()
        except redis.exceptions.RedisError:
            pass

    return {
        "is_hit": is_hit,
        "similarity_score": best_similarity,
        "cached_response": cached_response if is_hit else None,
        "matched_query": matched_query,
        "matched_key": matched_key,
        "distance_metric": active_metric,
        "index_algorithm": active_algo,
        "threshold": effective_threshold,
        "candidates": candidates,
    }


# =====================================================================
# STEP 7: REDIS CACHE UPDATE (WITH TTL FOR OOM PROTECTION)
# =====================================================================
def save_to_redis_cache(
    query_text: str,
    embedding_bytes: bytes,
    llm_response: str,
    ttl_seconds: Optional[int] = None,
) -> str:
    """
    [STEP 7]: Saves the normalized question vector and plain-text LLM answer
    into Redis Stack with a TTL to prevent memory exhaustion.
    """
    r = get_redis_client()
    _ensure_index_exists(r)

    if ttl_seconds is None:
        raw_ttl = r.get(CONFIG_TTL_KEY)
        effective_ttl = max(30, min(2592000, _parse_int(raw_ttl, CACHE_TTL_SECONDS)))
    else:
        effective_ttl = max(30, min(2592000, int(ttl_seconds)))

    doc_key = f"{DOC_PREFIX}{uuid.uuid4().hex}"
    now_ts = int(time.time())

    pipe = r.pipeline()
    pipe.hset(
        doc_key,
        mapping={
            "original_query": query_text.encode("utf-8"),
            "response": llm_response.encode("utf-8"),
            "embedding": embedding_bytes,
            "created_at": now_ts,
            "hit_count": 0,
            "last_hit_at": 0,
        },
    )
    # [DoW MITIGATION]: Auto-expire entry after TTL so RAM never overflows
    pipe.expire(doc_key, effective_ttl)
    pipe.execute()

    logger.info(
        "[Cache Write] Stored key=%s ttl=%ss for query='%s'",
        doc_key,
        effective_ttl,
        query_text[:45],
    )
    return doc_key


# =====================================================================
# TELEMETRY & ACTIVITY LOGGING
# =====================================================================
def record_cache_event(
    *,
    event_status: str,
    query: str,
    latency_ms: float,
    similarity_score: float = 0.0,
    matched_query: Optional[str] = None,
    algorithm: Optional[str] = None,
    metric: Optional[str] = None,
) -> None:
    """Atomically records a cache lookup event & updates rolling telemetry in Redis."""
    try:
        r = get_redis_client()
        pipe = r.pipeline()
        status_upper = event_status.upper()

        if status_upper == "HIT":
            pipe.incr(METRICS_HITS_KEY)
            pipe.incrbyfloat(METRICS_HIT_LATENCY_SUM_KEY, float(latency_ms))
        elif status_upper == "MISS":
            pipe.incr(METRICS_MISSES_KEY)
            pipe.incrbyfloat(METRICS_MISS_LATENCY_SUM_KEY, float(latency_ms))
        elif status_upper == "BYPASS":
            pipe.incr(METRICS_BYPASSED_KEY)
        elif status_upper == "BLOCKED":
            pipe.incr(METRICS_DOW_BLOCKED_KEY)

        event_payload = json.dumps(
            {
                "id": uuid.uuid4().hex[:10],
                "timestamp": int(time.time()),
                "status": status_upper,
                "query": (query or "")[:160],
                "matched_query": (matched_query or "")[:160] if matched_query else None,
                "similarity_score": round(float(similarity_score), 4),
                "latency_ms": round(float(latency_ms), 2),
                "algorithm": algorithm or "-",
                "metric": metric or "-",
            },
            ensure_ascii=False,
        )
        pipe.lpush(METRICS_RECENT_EVENTS_KEY, event_payload.encode("utf-8"))
        pipe.ltrim(METRICS_RECENT_EVENTS_KEY, 0, MAX_RECENT_EVENTS - 1)
        pipe.execute()
    except redis.exceptions.RedisError as exc:
        logger.debug("Skipping telemetry write (Redis unavailable): %s", exc)


def reset_cache_metrics() -> dict:
    """Resets semantic cache telemetry counters & recent event log without deleting cached entries."""
    r = get_redis_client()
    r.delete(
        METRICS_HITS_KEY,
        METRICS_MISSES_KEY,
        METRICS_BYPASSED_KEY,
        METRICS_DOW_BLOCKED_KEY,
        METRICS_HIT_LATENCY_SUM_KEY,
        METRICS_MISS_LATENCY_SUM_KEY,
        METRICS_RECENT_EVENTS_KEY,
    )
    return {"reset": True}


# =====================================================================
# ADMIN INSPECTOR: STATS, ENTRY CRUD, FLUSH & SIMULATOR
# =====================================================================
def get_cache_stats(
    default_max_query_chars: int = 500,
    default_use_real_rag: bool = True,
) -> dict:
    """Collects Redis server health, vector index metadata, runtime config, and cache telemetry."""
    try:
        r = get_redis_client()
    except redis.exceptions.RedisError as exc:
        return {
            "connected": False,
            "error": f"Cannot connect to Redis Stack at {REDIS_HOST}:{REDIS_PORT} ({exc})",
            "connection": {
                "host": REDIS_HOST,
                "port": REDIS_PORT,
                "redis_version": None,
                "uptime_seconds": 0,
                "connected_clients": 0,
            },
            "memory": {
                "used_memory_bytes": 0,
                "used_memory_human": "0B",
                "used_memory_peak_human": "0B",
                "maxmemory_bytes": 0,
                "maxmemory_human": "Unlimited",
                "mem_fragmentation_ratio": 0.0,
            },
            "index": {
                "exists": False,
                "index_name": INDEX_NAME,
                "doc_prefix": DOC_PREFIX,
                "num_docs": 0,
                "indexing": False,
                "vector_dim": VECTOR_DIM,
                "embedding_model": EMBEDDING_MODEL_NAME,
                "algorithm": DEFAULT_INDEX_ALGORITHM,
                "distance_metric": DEFAULT_DISTANCE_METRIC,
                "hnsw_m": 16,
                "hnsw_ef_construction": 200,
                "hnsw_ef_runtime": 10,
            },
            "config": {
                "cache_enabled": True,
                "similarity_threshold": SIMILARITY_THRESHOLD,
                "cache_ttl_seconds": CACHE_TTL_SECONDS,
                "distance_metric": DEFAULT_DISTANCE_METRIC,
                "index_algorithm": DEFAULT_INDEX_ALGORITHM,
                "hnsw_m": 16,
                "hnsw_ef_construction": 200,
                "hnsw_ef_runtime": 10,
                "max_query_chars": default_max_query_chars,
                "use_real_rag": default_use_real_rag,
            },
            "telemetry": {
                "hits": 0,
                "misses": 0,
                "bypassed": 0,
                "dow_blocked": 0,
                "total_lookups": 0,
                "hit_rate_pct": 0.0,
                "avg_hit_latency_ms": 0.0,
                "avg_miss_latency_ms": 0.0,
                "latency_saved_ms": 0.0,
                "speedup_factor": 0.0,
                "recent_events": [],
            },
        }

    server_info = r.info("server")
    memory_info = r.info("memory")
    clients_info = r.info("clients")

    cfg = get_runtime_config(
        default_max_query_chars=default_max_query_chars,
        default_use_real_rag=default_use_real_rag,
    )

    index_exists = False
    num_docs = 0
    indexing = False
    try:
        idx_info = r.ft(INDEX_NAME).info()
        index_exists = True
        num_docs = _parse_int(idx_info.get("num_docs"), 0)
        indexing = _parse_int(idx_info.get("indexing"), 0) == 1
    except redis.exceptions.ResponseError:
        index_exists = False

    # Count actual cache keys if index doesn't report docs yet
    if not index_exists:
        num_docs = sum(1 for _ in r.scan_iter(match=f"{DOC_PREFIX}*", count=200))

    raw_metrics = r.mget(
        [
            METRICS_HITS_KEY,
            METRICS_MISSES_KEY,
            METRICS_BYPASSED_KEY,
            METRICS_DOW_BLOCKED_KEY,
            METRICS_HIT_LATENCY_SUM_KEY,
            METRICS_MISS_LATENCY_SUM_KEY,
        ]
    )
    hits = _parse_int(raw_metrics[0], 0)
    misses = _parse_int(raw_metrics[1], 0)
    bypassed = _parse_int(raw_metrics[2], 0)
    dow_blocked = _parse_int(raw_metrics[3], 0)
    hit_lat_sum = _parse_float(raw_metrics[4], 0.0)
    miss_lat_sum = _parse_float(raw_metrics[5], 0.0)

    total_lookups = hits + misses
    hit_rate_pct = round((hits / total_lookups) * 100.0, 1) if total_lookups > 0 else 0.0
    avg_hit_ms = round(hit_lat_sum / hits, 2) if hits > 0 else 0.0
    avg_miss_ms = round(miss_lat_sum / misses, 2) if misses > 0 else 0.0
    latency_saved_ms = round(max(0.0, (avg_miss_ms - avg_hit_ms) * hits), 1) if (hits > 0 and avg_miss_ms > avg_hit_ms) else 0.0
    speedup_factor = round(avg_miss_ms / avg_hit_ms, 1) if (avg_hit_ms > 0 and avg_miss_ms > 0) else 0.0

    raw_events = r.lrange(METRICS_RECENT_EVENTS_KEY, 0, MAX_RECENT_EVENTS - 1)
    recent_events = []
    for item in raw_events:
        try:
            recent_events.append(json.loads(_decode_str(item)))
        except json.JSONDecodeError:
            continue

    maxmemory_bytes = int(memory_info.get("maxmemory", 0) or 0)
    maxmemory_human = _decode_str(memory_info.get("maxmemory_human"), "0B")
    if maxmemory_bytes == 0:
        maxmemory_human = "Unlimited"

    return {
        "connected": True,
        "error": None,
        "connection": {
            "host": REDIS_HOST,
            "port": REDIS_PORT,
            "redis_version": _decode_str(server_info.get("redis_version"), "unknown"),
            "uptime_seconds": int(server_info.get("uptime_in_seconds", 0) or 0),
            "connected_clients": int(clients_info.get("connected_clients", 0) or 0),
        },
        "memory": {
            "used_memory_bytes": int(memory_info.get("used_memory", 0) or 0),
            "used_memory_human": _decode_str(memory_info.get("used_memory_human"), "0B"),
            "used_memory_peak_human": _decode_str(
                memory_info.get("used_memory_peak_human"), "0B"
            ),
            "maxmemory_bytes": maxmemory_bytes,
            "maxmemory_human": maxmemory_human,
            "mem_fragmentation_ratio": float(
                memory_info.get("mem_fragmentation_ratio", 0.0) or 0.0
            ),
        },
        "index": {
            "exists": index_exists,
            "index_name": INDEX_NAME,
            "doc_prefix": DOC_PREFIX,
            "num_docs": num_docs,
            "indexing": indexing,
            "vector_dim": VECTOR_DIM,
            "embedding_model": EMBEDDING_MODEL_NAME,
            "algorithm": cfg["index_algorithm"],
            "distance_metric": cfg["distance_metric"],
            "hnsw_m": cfg["hnsw_m"],
            "hnsw_ef_construction": cfg["hnsw_ef_construction"],
            "hnsw_ef_runtime": cfg["hnsw_ef_runtime"],
        },
        "config": cfg,
        "telemetry": {
            "hits": hits,
            "misses": misses,
            "bypassed": bypassed,
            "dow_blocked": dow_blocked,
            "total_lookups": total_lookups,
            "hit_rate_pct": hit_rate_pct,
            "avg_hit_latency_ms": avg_hit_ms,
            "avg_miss_latency_ms": avg_miss_ms,
            "latency_saved_ms": latency_saved_ms,
            "speedup_factor": speedup_factor,
            "recent_events": recent_events,
        },
    }


def list_cache_entries(
    search: str = "",
    sort_by: str = "recent",
    limit: int = 100,
) -> dict:
    """Lists semantic cache entries stored under `cache:faq:*` with TTL and hit stats."""
    r = get_redis_client()
    keys = [
        _decode_str(k)
        for k in r.scan_iter(match=f"{DOC_PREFIX}*", count=250)
    ]

    if not keys:
        return {"entries": [], "total": 0, "filtered": 0}

    pipe = r.pipeline()
    for key in keys:
        pipe.hmget(
            key,
            ["original_query", "response", "created_at", "hit_count", "last_hit_at"],
        )
        pipe.ttl(key)
    results = pipe.execute()

    query_filter = (search or "").strip().lower()
    entries = []
    for idx, key in enumerate(keys):
        fields = results[idx * 2]
        ttl_val = results[idx * 2 + 1]
        if not fields or (fields[0] is None and fields[1] is None):
            continue

        orig_query = _decode_str(fields[0])
        response_text = _decode_str(fields[1])
        created_at = _parse_int(fields[2], 0)
        hit_count = _parse_int(fields[3], 0)
        last_hit_at = _parse_int(fields[4], 0)

        if query_filter and (
            query_filter not in orig_query.lower()
            and query_filter not in response_text.lower()
            and query_filter not in key.lower()
        ):
            continue

        entry_id = key[len(DOC_PREFIX) :] if key.startswith(DOC_PREFIX) else key
        # Approximate entry footprint: 384*4 bytes vector + UTF-8 strings + hash overhead
        approx_bytes = (
            VECTOR_DIM * 4
            + len(orig_query.encode("utf-8"))
            + len(response_text.encode("utf-8"))
            + 128
        )
        entries.append(
            {
                "key": key,
                "id": entry_id,
                "original_query": orig_query,
                "response": response_text,
                "created_at": created_at,
                "ttl_seconds": int(ttl_val) if ttl_val is not None else -1,
                "hit_count": hit_count,
                "last_hit_at": last_hit_at,
                "size_bytes": approx_bytes,
            }
        )

    if sort_by == "hits":
        entries.sort(key=lambda x: (x["hit_count"], x["created_at"]), reverse=True)
    elif sort_by == "ttl_asc":
        entries.sort(key=lambda x: x["ttl_seconds"])
    elif sort_by == "ttl_desc":
        entries.sort(key=lambda x: x["ttl_seconds"], reverse=True)
    else:
        entries.sort(key=lambda x: x["created_at"], reverse=True)

    max_items = max(1, min(500, int(limit)))
    return {
        "entries": entries[:max_items],
        "total": len(keys),
        "filtered": len(entries),
    }


def seed_cache_entry(
    query_text: str,
    response_text: str,
    ttl_seconds: Optional[int] = None,
) -> dict:
    """Generates a normalized embedding and stores a verified Q&A entry in Redis."""
    clean_query = query_text.strip()
    clean_response = response_text.strip()
    if not clean_query or not clean_response:
        raise ValueError("Both query and response are required.")

    embedding_bytes = generate_normalized_embedding(clean_query)
    doc_key = save_to_redis_cache(
        query_text=clean_query,
        embedding_bytes=embedding_bytes,
        llm_response=clean_response,
        ttl_seconds=ttl_seconds,
    )
    entry_id = doc_key[len(DOC_PREFIX) :] if doc_key.startswith(DOC_PREFIX) else doc_key
    r = get_redis_client()
    return {
        "key": doc_key,
        "id": entry_id,
        "original_query": clean_query,
        "response": clean_response,
        "ttl_seconds": int(r.ttl(doc_key)),
    }


def update_cache_entry(
    entry_id: str,
    *,
    response_text: Optional[str] = None,
    ttl_seconds: Optional[int] = None,
) -> dict:
    """Updates the cached response text and/or TTL of an existing semantic cache entry."""
    r = get_redis_client()
    doc_key = entry_id if entry_id.startswith(DOC_PREFIX) else f"{DOC_PREFIX}{entry_id}"
    if not r.exists(doc_key):
        raise KeyError(f"Cache entry '{entry_id}' not found or already expired.")

    pipe = r.pipeline()
    if response_text is not None:
        clean_resp = response_text.strip()
        if not clean_resp:
            raise ValueError("Response text cannot be empty.")
        pipe.hset(doc_key, "response", clean_resp.encode("utf-8"))

    if ttl_seconds is not None:
        if not (30 <= ttl_seconds <= 2592000):
            raise ValueError("ttl_seconds must be between 30 and 2592000 seconds.")
        pipe.expire(doc_key, int(ttl_seconds))

    pipe.execute()

    fields = r.hmget(
        doc_key, ["original_query", "response", "created_at", "hit_count", "last_hit_at"]
    )
    return {
        "key": doc_key,
        "id": doc_key[len(DOC_PREFIX) :],
        "original_query": _decode_str(fields[0]),
        "response": _decode_str(fields[1]),
        "created_at": _parse_int(fields[2], 0),
        "hit_count": _parse_int(fields[3], 0),
        "last_hit_at": _parse_int(fields[4], 0),
        "ttl_seconds": int(r.ttl(doc_key)),
    }


def delete_cache_entry(entry_id: str) -> bool:
    """Deletes a single semantic cache entry by ID or full Redis key."""
    r = get_redis_client()
    doc_key = entry_id if entry_id.startswith(DOC_PREFIX) else f"{DOC_PREFIX}{entry_id}"
    deleted = r.delete(doc_key)
    return bool(deleted)


def flush_semantic_cache(reset_metrics: bool = False) -> dict:
    """Deletes all `cache:faq:*` entries while keeping the RediSearch index definition intact."""
    r = get_redis_client()
    keys = list(r.scan_iter(match=f"{DOC_PREFIX}*", count=500))
    deleted_count = 0
    if keys:
        # Delete in batches to avoid huge single commands
        for i in range(0, len(keys), 500):
            deleted_count += int(r.delete(*keys[i : i + 500]))

    if reset_metrics:
        reset_cache_metrics()

    logger.info(
        "[Cache Flush] Deleted %d semantic cache entries (reset_metrics=%s)",
        deleted_count,
        reset_metrics,
    )
    return {
        "deleted_entries": deleted_count,
        "metrics_reset": reset_metrics,
    }


def test_semantic_cache_query(
    query_text: str,
    *,
    top_k: int = 5,
    threshold_override: Optional[float] = None,
) -> dict:
    """
    Runs a read-only semantic search against Redis without calling the LLM
    or mutating cache entries/telemetry.
    """
    clean_query = query_text.strip()
    if not clean_query:
        raise ValueError("Test query cannot be empty.")

    t0 = time.perf_counter()
    embedding_bytes = generate_normalized_embedding(clean_query)
    t1 = time.perf_counter()
    result = search_semantic_cache(
        embedding_bytes,
        top_k=top_k,
        threshold_override=threshold_override,
        record_hit_on_entry=False,
    )
    t2 = time.perf_counter()

    return {
        "query": clean_query,
        "is_hit": result["is_hit"],
        "similarity_score": result["similarity_score"],
        "threshold": result["threshold"],
        "distance_metric": result["distance_metric"],
        "index_algorithm": result["index_algorithm"],
        "matched_query": result["matched_query"],
        "cached_response": result["cached_response"],
        "candidates": result["candidates"],
        "embed_ms": round((t1 - t0) * 1000, 2),
        "search_ms": round((t2 - t1) * 1000, 2),
        "total_ms": round((t2 - t0) * 1000, 2),
    }


# =====================================================================
# QUICK SELF-TEST (RUN DIRECTLY IN TERMINAL TO VERIFY)
# =====================================================================
if __name__ == "__main__":
    print("1. Loading FastEmbed & generating normalized vector for Query 1...")
    q1 = "How do I pay my semester tuition fee at the university?"
    vec1 = generate_normalized_embedding(q1)

    # Verify L2 Norm == 1.0
    arr1 = np.frombuffer(vec1, dtype=np.float32)
    print(f"   Vector shape: {arr1.shape} | L2 Norm: {np.linalg.norm(arr1):.6f}")

    print("\n2. Saving Query 1 + Dummy Answer into Redis...")
    key = save_to_redis_cache(
        query_text=q1,
        embedding_bytes=vec1,
        llm_response="You can pay your semester tuition fee (UKT) via the student portal Virtual Account.",
    )
    print(f"   Saved under Redis key: {key}")

    print("\n3. Testing Semantic Search with a PARAPHRASED Query 2...")
    q2 = "What is the procedure for paying university tuition fees?"
    vec2 = generate_normalized_embedding(q2)
    result = search_semantic_cache(vec2)

    print("   Search Result:")
    print(f"   - Input Query     : {q2}")
    print(f"   - Matched in Cache: {result['matched_query']}")
    print(f"   - Algorithm/Metric: {result['index_algorithm']} / {result['distance_metric']}")
    print(f"   - Similarity Score: {result['similarity_score']} (Threshold: {result['threshold']})")
    print(f"   - Cache Status    : {'HIT' if result['is_hit'] else 'MISS'}")
    print(f"   - Returned Answer : {result['cached_response']}")
