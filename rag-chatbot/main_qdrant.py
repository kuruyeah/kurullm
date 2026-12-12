"""
Architecture Role:
FastAPI Defense Gateway ("Garda Depan") protecting the Academic RAG / LLM API
("Garda Belakang") against Denial of Wallet (DoW) and Long-Prompt DoS attacks.
"""

import os
import re
import time
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

import redis
from fastapi import (
    BackgroundTasks,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query as FastAPIQuery,
    Request,
    UploadFile,
    status,
)
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from knowledge_uploader import (
    MINERU_TIER,
    delete_knowledge_document,
    get_stored_document_file,
    ingest_knowledge_file,
    list_knowledge_documents,
    prepare_pdf_mineru_job,
    process_pdf_mineru_background,
)

from semantic_cache import (
    SIMILARITY_THRESHOLD,
    delete_cache_entry,
    flush_semantic_cache,
    generate_normalized_embedding,
    get_cache_stats,
    get_embed_model,
    get_redis_client,
    get_runtime_config,
    list_cache_entries,
    rebuild_semantic_cache_index,
    record_cache_event,
    reset_cache_metrics,
    save_to_redis_cache,
    search_semantic_cache,
    seed_cache_entry,
    test_semantic_cache_query,
    update_cache_entry,
    update_runtime_config,
)
from rag_qdrantpt2 import run_rag

# ============================================================
# LOGGING & THESIS CONFIGURATION
# ============================================================
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s",
)
logger = logging.getLogger("DoW-Defense-Gateway")

# Step 1: Maximum allowed characters per query (mitigates Context Window Stuffing)
MAX_QUERY_CHARS = 500
MAX_RAW_BODY_BYTES = 4096
MAX_ADMIN_CACHE_BODY_BYTES = 256 * 1024  # 256 KB for admin cache seeding/editing
MAX_UPLOAD_BODY_BYTES = 25 * 1024 * 1024  # 25 MB limit for admin knowledge uploads

# >>> THESIS BACKEND SWITCH <<<
# False = Uses call_dummy_llm() (2s sleep) for controlled Locust DoW benchmarking
# True  = Uses real run_rag() (Qdrant + Groq LLM) for live chatbot / Sidang demo
USE_REAL_RAG = os.getenv("USE_REAL_RAG", "true").lower() == "true"

PUBLIC_API_BASE_URL = os.getenv("PUBLIC_API_BASE_URL", "").strip().rstrip("/")
_LOCALHOST_ORIGIN_RE = re.compile(r"^https?://(localhost|127\.0\.0\.1)(:\d+)?", re.IGNORECASE)


def _resolve_public_base_url(request: Request) -> str:
    """Resolves the public API base URL, honoring PUBLIC_API_BASE_URL and reverse-proxy headers."""
    if PUBLIC_API_BASE_URL:
        return PUBLIC_API_BASE_URL
    forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip()
    forwarded_host = (request.headers.get("x-forwarded-host") or "").split(",")[0].strip()
    if forwarded_host:
        scheme = forwarded_proto or request.url.scheme or "https"
        return f"{scheme}://{forwarded_host}".rstrip("/")
    if forwarded_proto:
        return str(request.base_url.replace(scheme=forwarded_proto)).rstrip("/")
    return str(request.base_url).rstrip("/")


def _normalize_download_url(url: Optional[str], base_url: str) -> str:
    if not url or not isinstance(url, str):
        return ""
    if base_url:
        return _LOCALHOST_ORIGIN_RE.sub(base_url.rstrip("/"), url)
    return url


# ============================================================
# LIFESPAN: PRE-LOAD FASTEMBED & REDIS AT STARTUP
# ============================================================
@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Initializing front gateway (FastEmbed + Redis Stack)...")
    get_embed_model()
    try:
        get_redis_client()
        cfg = get_runtime_config(
            default_max_query_chars=MAX_QUERY_CHARS,
            default_use_real_rag=USE_REAL_RAG,
        )
        logger.info(
            "Gateway READY | CacheEnabled=%s | Threshold=%s | Algo=%s | Metric=%s | MaxChars=%s | USE_REAL_RAG=%s",
            cfg["cache_enabled"],
            cfg["similarity_threshold"],
            cfg["index_algorithm"],
            cfg["distance_metric"],
            cfg["max_query_chars"],
            cfg["use_real_rag"],
        )
    except redis.exceptions.RedisError as exc:
        logger.warning(
            "Redis Stack unavailable at startup (%s). Gateway started in degraded mode; "
            "Admin Redis dashboard will retry connection on demand.",
            exc,
        )
    yield


# ============================================================
# INIT APP & CORS
# ============================================================
app = FastAPI(
    title="Academic RAG API with DoW Semantic Cache Defense",
    version="1.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ============================================================
# LAYER 0: RAW HTTP BODY SIZE GUARD MIDDLEWARE
# ============================================================
@app.middleware("http")
async def limit_raw_request_body(request: Request, call_next):
    """
    Drops oversized HTTP payloads (> 4 KB) on standard endpoints like /chat
    to prevent RAM exhaustion / Long-Prompt DoS, while allowing larger payloads
    on admin /upload (25 MB) and /cache/* (256 KB) endpoints.
    """
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            body_size = int(content_length)
        except ValueError:
            body_size = 0

        if request.url.path == "/upload":
            if body_size > MAX_UPLOAD_BODY_BYTES:
                return JSONResponse(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    content={
                        "detail": (
                            f"Uploaded file exceeds maximum limit of "
                            f"{MAX_UPLOAD_BODY_BYTES // (1024 * 1024)} MB."
                        )
                    },
                )
        elif request.url.path.startswith("/cache"):
            if body_size > MAX_ADMIN_CACHE_BODY_BYTES:
                return JSONResponse(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    content={
                        "detail": (
                            f"Admin cache request exceeds limit of "
                            f"{MAX_ADMIN_CACHE_BODY_BYTES // 1024} KB."
                        )
                    },
                )
        elif body_size > MAX_RAW_BODY_BYTES:
            return JSONResponse(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                content={
                    "detail": (
                        f"Raw HTTP body exceeds {MAX_RAW_BODY_BYTES} bytes. "
                        "Rejected to prevent Memory Exhaustion / DoS."
                    )
                },
            )
    return await call_next(request)


# ============================================================
# REQUEST SCHEMAS
# ============================================================
class ChatRequest(BaseModel):
    query: Optional[str] = None
    message: Optional[str] = None


class CacheConfigUpdateRequest(BaseModel):
    cache_enabled: Optional[bool] = None
    similarity_threshold: Optional[float] = Field(default=None, ge=0.50, le=0.99)
    cache_ttl_seconds: Optional[int] = Field(default=None, ge=30, le=2592000)
    max_query_chars: Optional[int] = Field(default=None, ge=50, le=5000)
    use_real_rag: Optional[bool] = None


class CacheIndexRebuildRequest(BaseModel):
    algorithm: str = Field(default="HNSW")
    distance_metric: str = Field(default="COSINE")
    hnsw_m: int = Field(default=16, ge=4, le=128)
    hnsw_ef_construction: int = Field(default=200, ge=16, le=1000)
    hnsw_ef_runtime: int = Field(default=10, ge=4, le=500)
    preserve_entries: bool = True


class CacheEntryCreateRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=2000)
    response: str = Field(..., min_length=1, max_length=50000)
    ttl_seconds: Optional[int] = Field(default=None, ge=30, le=2592000)


class CacheEntryUpdateRequest(BaseModel):
    response: Optional[str] = Field(default=None, min_length=1, max_length=50000)
    ttl_seconds: Optional[int] = Field(default=None, ge=30, le=2592000)


class CacheFlushRequest(BaseModel):
    reset_metrics: bool = False


class CacheTestRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=2000)
    top_k: int = Field(default=5, ge=1, le=20)
    threshold_override: Optional[float] = Field(default=None, ge=0.50, le=0.99)


# ============================================================
# STEP 6 HELPER: DUMMY LLM FOR BENCHMARKING
# ============================================================
def call_dummy_llm(query: str) -> str:
    """
    [STEP 6 - BENCHMARK MODE]: Simulates an expensive upstream LLM API call
    with a fixed 2.0-second delay. Every call here represents direct token cost.
    """
    time.sleep(2.0)
    return (
        f"[Simulated LLM Answer] Ini adalah jawaban resmi akademik untuk pertanyaan: "
        f"'{query}'. (Biaya token LLM dikeluarkan karena Cache Miss)."
    )


def _get_live_gateway_config() -> dict:
    try:
        return get_runtime_config(
            default_max_query_chars=MAX_QUERY_CHARS,
            default_use_real_rag=USE_REAL_RAG,
        )
    except redis.exceptions.RedisError:
        return {
            "cache_enabled": False,
            "similarity_threshold": SIMILARITY_THRESHOLD,
            "cache_ttl_seconds": 3600,
            "distance_metric": "COSINE",
            "index_algorithm": "HNSW",
            "hnsw_m": 16,
            "hnsw_ef_construction": 200,
            "hnsw_ef_runtime": 10,
            "max_query_chars": MAX_QUERY_CHARS,
            "use_real_rag": USE_REAL_RAG,
        }


# ============================================================
# ROOT HEALTH CHECK
# ============================================================
@app.get("/")
def root():
    cfg = _get_live_gateway_config()
    return {
        "message": "DoW Semantic Cache + Qdrant RAG API jalan 🔥",
        "cache_enabled": cfg["cache_enabled"],
        "use_real_rag": cfg["use_real_rag"],
        "max_query_chars": cfg["max_query_chars"],
        "similarity_threshold": cfg["similarity_threshold"],
        "index_algorithm": cfg["index_algorithm"],
        "distance_metric": cfg["distance_metric"],
    }


# ============================================================
# MAIN CHAT ENDPOINT (7-STEP DOW DEFENSE PIPELINE)
# ============================================================
@app.post("/chat")
def chat(req: ChatRequest, background_tasks: BackgroundTasks):
    start_time = time.perf_counter()
    cfg = _get_live_gateway_config()
    max_chars = cfg["max_query_chars"]
    use_real_rag = cfg["use_real_rag"]
    cache_enabled = cfg["cache_enabled"]

    # Accept either {"query": "..."} or {"message": "..."}
    raw_input = req.query if req.query is not None else req.message
    user_query = (raw_input or "").strip()

    if not user_query:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Query/message cannot be empty.",
        )

    # -----------------------------------------------------------------
    # STEP 1: PAYLOAD SIZE LIMITING (DoW Context Window Stuffing Defense)
    # -----------------------------------------------------------------
    if len(user_query) > max_chars:
        latency_ms = round((time.perf_counter() - start_time) * 1000, 2)
        logger.warning(
            "[DoW BLOCKED - HTTP 413] Query length (%d chars) exceeds limit of %d chars.",
            len(user_query),
            max_chars,
        )
        record_cache_event(
            event_status="BLOCKED",
            query=user_query,
            latency_ms=latency_ms,
            algorithm=cfg["index_algorithm"],
            metric=cfg["distance_metric"],
        )
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=(
                f"Payload Too Large: Query length ({len(user_query)} characters) "
                f"exceeds the maximum limit of {max_chars} characters "
                "to prevent Long-Prompt DoS (Context Window Stuffing)."
            ),
        )

    # -----------------------------------------------------------------
    # BYPASS MODE: When semantic cache is disabled from Admin Dashboard
    # -----------------------------------------------------------------
    if not cache_enabled:
        referenced_docs = []
        if use_real_rag:
            rag_output = run_rag(user_query)
            llm_answer = rag_output.get("answer", "")
            referenced_docs = rag_output.get("referenced_docs", [])
        else:
            llm_answer = call_dummy_llm(user_query)

        latency_ms = round((time.perf_counter() - start_time) * 1000, 2)
        background_tasks.add_task(
            record_cache_event,
            event_status="BYPASS",
            query=user_query,
            latency_ms=latency_ms,
            algorithm=cfg["index_algorithm"],
            metric=cfg["distance_metric"],
        )
        return {
            "query": user_query,
            "answer": llm_answer,
            "response": llm_answer,
            "cache_status": "BYPASS",
            "matched_cached_query": None,
            "similarity_score": 0.0,
            "distance_metric": cfg["distance_metric"],
            "index_algorithm": cfg["index_algorithm"],
            "latency_ms": latency_ms,
            "referenced_docs": referenced_docs,
        }

    # -----------------------------------------------------------------
    # STEP 2 & 3: EMBEDDING GENERATION (FastEmbed) + L2 NORMALIZATION
    # -----------------------------------------------------------------
    embedding_bytes = generate_normalized_embedding(user_query)

    # -----------------------------------------------------------------
    # STEP 4: REDIS VECTOR SEARCH (KNN 1)
    # -----------------------------------------------------------------
    cache_result = search_semantic_cache(embedding_bytes)

    # -----------------------------------------------------------------
    # STEP 5: CACHE HIT -> Return Immediately!
    # -----------------------------------------------------------------
    if cache_result["is_hit"]:
        latency_ms = round((time.perf_counter() - start_time) * 1000, 2)
        logger.info(
            "[CACHE HIT] Algo=%s | Metric=%s | Score=%.4f | Latency=%sms",
            cache_result["index_algorithm"],
            cache_result["distance_metric"],
            cache_result["similarity_score"],
            latency_ms,
        )
        background_tasks.add_task(
            record_cache_event,
            event_status="HIT",
            query=user_query,
            latency_ms=latency_ms,
            similarity_score=cache_result["similarity_score"],
            matched_query=cache_result["matched_query"],
            algorithm=cache_result["index_algorithm"],
            metric=cache_result["distance_metric"],
        )
        return {
            "query": user_query,
            "answer": cache_result["cached_response"],
            "response": cache_result["cached_response"],
            "cache_status": "HIT",
            "matched_cached_query": cache_result["matched_query"],
            "similarity_score": cache_result["similarity_score"],
            "distance_metric": cache_result["distance_metric"],
            "index_algorithm": cache_result["index_algorithm"],
            "latency_ms": latency_ms,
            "referenced_docs": [],
        }

    # -----------------------------------------------------------------
    # STEP 6: CACHE MISS -> Route to Backend LLM
    # -----------------------------------------------------------------
    logger.info(
        "[CACHE MISS] Algo=%s | Metric=%s | BestScore=%.4f (< %s) -> Routing to %s...",
        cache_result["index_algorithm"],
        cache_result["distance_metric"],
        cache_result["similarity_score"],
        cache_result["threshold"],
        "REAL QDRANT RAG" if use_real_rag else "DUMMY LLM (2s)",
    )

    referenced_docs = []
    if use_real_rag:
        rag_output = run_rag(user_query)
        llm_answer = rag_output.get("answer", "")
        referenced_docs = rag_output.get("referenced_docs", [])
    else:
        llm_answer = call_dummy_llm(user_query)

    # -----------------------------------------------------------------
    # STEP 7: ASYNCHRONOUS CACHE UPDATE (FastAPI BackgroundTasks)
    # -----------------------------------------------------------------
    background_tasks.add_task(
        save_to_redis_cache,
        query_text=user_query,
        embedding_bytes=embedding_bytes,
        llm_response=llm_answer,
    )

    latency_ms = round((time.perf_counter() - start_time) * 1000, 2)
    background_tasks.add_task(
        record_cache_event,
        event_status="MISS",
        query=user_query,
        latency_ms=latency_ms,
        similarity_score=cache_result["similarity_score"],
        matched_query=cache_result["matched_query"],
        algorithm=cache_result["index_algorithm"],
        metric=cache_result["distance_metric"],
    )
    return {
        "query": user_query,
        "answer": llm_answer,
        "response": llm_answer,
        "cache_status": "MISS",
        "matched_cached_query": cache_result["matched_query"],
        "similarity_score": cache_result["similarity_score"],
        "distance_metric": cache_result["distance_metric"],
        "index_algorithm": cache_result["index_algorithm"],
        "latency_ms": latency_ms,
        "referenced_docs": referenced_docs,
    }


# ============================================================
# ADMIN REDIS & SEMANTIC CACHE CONTROL ENDPOINTS
# ============================================================
@app.get("/cache/stats")
async def cache_stats():
    """Returns Redis health, memory, RediSearch vector index info, runtime config, and telemetry."""
    return await run_in_threadpool(
        get_cache_stats,
        MAX_QUERY_CHARS,
        USE_REAL_RAG,
    )


@app.patch("/cache/config")
async def cache_update_config(payload: CacheConfigUpdateRequest):
    """Updates runtime semantic cache policy without dropping cached vectors."""
    try:
        updated = await run_in_threadpool(
            update_runtime_config,
            cache_enabled=payload.cache_enabled,
            similarity_threshold=payload.similarity_threshold,
            cache_ttl_seconds=payload.cache_ttl_seconds,
            max_query_chars=payload.max_query_chars,
            use_real_rag=payload.use_real_rag,
            default_max_query_chars=MAX_QUERY_CHARS,
            default_use_real_rag=USE_REAL_RAG,
        )
        return {"success": True, "config": updated}
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Redis unavailable: {exc}",
        ) from exc


@app.post("/cache/index/rebuild")
async def cache_rebuild_index(payload: CacheIndexRebuildRequest):
    """Rebuilds the RediSearch vector index with chosen algorithm (HNSW/FLAT) and metric (COSINE/IP/L2)."""
    try:
        result = await run_in_threadpool(
            rebuild_semantic_cache_index,
            algorithm=payload.algorithm,
            distance_metric=payload.distance_metric,
            hnsw_m=payload.hnsw_m,
            hnsw_ef_construction=payload.hnsw_ef_construction,
            hnsw_ef_runtime=payload.hnsw_ef_runtime,
            preserve_entries=payload.preserve_entries,
        )
        return {"success": True, **result}
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Failed to rebuild Redis index: {exc}",
        ) from exc


@app.get("/cache/entries")
async def cache_list_entries(
    search: str = FastAPIQuery(default=""),
    sort: str = FastAPIQuery(default="recent"),
    limit: int = FastAPIQuery(default=100, ge=1, le=500),
):
    """Lists cached semantic entries stored under `cache:faq:*`."""
    try:
        return await run_in_threadpool(
            list_cache_entries,
            search=search,
            sort_by=sort,
            limit=limit,
        )
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Redis unavailable: {exc}",
        ) from exc


@app.post("/cache/entries", status_code=status.HTTP_201_CREATED)
async def cache_create_entry(payload: CacheEntryCreateRequest):
    """Manually seeds/warms a verified query & response pair into the semantic cache."""
    try:
        entry = await run_in_threadpool(
            seed_cache_entry,
            query_text=payload.query,
            response_text=payload.response,
            ttl_seconds=payload.ttl_seconds,
        )
        return {"success": True, "entry": entry}
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Failed to store cache entry in Redis: {exc}",
        ) from exc


@app.patch("/cache/entries/{entry_id}")
async def cache_edit_entry(entry_id: str, payload: CacheEntryUpdateRequest):
    """Updates an existing cached response and/or refreshes its TTL."""
    try:
        updated = await run_in_threadpool(
            update_cache_entry,
            entry_id,
            response_text=payload.response,
            ttl_seconds=payload.ttl_seconds,
        )
        return {"success": True, "entry": updated}
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Redis unavailable: {exc}",
        ) from exc


@app.delete("/cache/entries/{entry_id}")
async def cache_remove_entry(entry_id: str):
    """Deletes a single cached semantic entry from Redis."""
    try:
        deleted = await run_in_threadpool(delete_cache_entry, entry_id)
        if not deleted:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Cache entry '{entry_id}' not found.",
            )
        return {"success": True, "deleted_id": entry_id}
    except HTTPException:
        raise
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Redis unavailable: {exc}",
        ) from exc


@app.post("/cache/flush")
async def cache_flush(payload: CacheFlushRequest):
    """Clears all `cache:faq:*` semantic cache entries while preserving the index definition."""
    try:
        result = await run_in_threadpool(
            flush_semantic_cache,
            reset_metrics=payload.reset_metrics,
        )
        return {"success": True, **result}
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Failed to flush semantic cache: {exc}",
        ) from exc


@app.post("/cache/metrics/reset")
async def cache_reset_metrics():
    """Resets hit/miss/latency/event telemetry counters without touching cached entries."""
    try:
        result = await run_in_threadpool(reset_cache_metrics)
        return {"success": True, **result}
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Redis unavailable: {exc}",
        ) from exc


@app.post("/cache/test")
async def cache_test_query(payload: CacheTestRequest):
    """Runs a read-only semantic vector search simulator against Redis without calling the LLM."""
    try:
        return await run_in_threadpool(
            test_semantic_cache_query,
            query_text=payload.query,
            top_k=payload.top_k,
            threshold_override=payload.threshold_override,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except redis.exceptions.RedisError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Redis unavailable: {exc}",
        ) from exc


# ============================================================
# ADMIN KNOWLEDGE BASE ENDPOINTS (UPLOAD / LIST / DELETE / DOWNLOAD)
# ============================================================
@app.post("/upload")
async def upload_knowledge(
    request: Request,
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    title: Optional[str] = Form(None),
    category_id: Optional[str] = Form("CAT_REGULASI"),
    download_url: Optional[str] = Form(None),
):
    """
    Accepts a PDF, DOCX, TXT, MD, or JSON document from the Admin dashboard:
    - PDF: processed in background via `mineru-kit --tier standard` + `mineru_parserpt2.py`
      (returns HTTP 202 while processing).
    - DOCX/TXT/MD/JSON: processed synchronously and indexed into Qdrant.
    """
    try:
        file_bytes = await file.read()
        if len(file_bytes) > MAX_UPLOAD_BODY_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=(
                    f"File size exceeds maximum limit of "
                    f"{MAX_UPLOAD_BODY_BYTES // (1024 * 1024)} MB."
                ),
            )

        filename = file.filename or "document.pdf"
        ext = Path(filename).suffix.lower()
        base_url = _resolve_public_base_url(request)

        if ext == ".pdf":
            job = await run_in_threadpool(
                prepare_pdf_mineru_job,
                file_bytes=file_bytes,
                filename=filename,
                title=title,
                category_id=category_id,
                download_url=download_url,
                base_url=base_url,
            )
            background_tasks.add_task(
                process_pdf_mineru_background,
                document_id=job["document_id"],
                version_id=job["version_id"],
                file_id=job["file_id"],
                file_name=job["file_name"],
                title=job["title"],
                category_id=job["category_id"],
                category_name=job["category_name"],
                download_url=job["download_url"],
                pdf_path=job["pdf_path"],
                output_dir=job["output_dir"],
                metadata_point_id=job["metadata_point_id"],
                created_at=job["created_at"],
            )
            return JSONResponse(
                status_code=status.HTTP_202_ACCEPTED,
                content={
                    "success": True,
                    "status": "processing",
                    "message": (
                        f"PDF '{job['title']}' diterima. Sedang diproses dengan "
                        f"MinerU (tier {MINERU_TIER}) + mineru_parserpt2 di background."
                    ),
                    "document_id": job["document_id"],
                    "title": job["title"],
                    "file_name": job["file_name"],
                    "category_id": job["category_id"],
                    "download_url": job["download_url"],
                    "parser": f"mineru-kit:{MINERU_TIER}+mineru_parserpt2",
                    "created_at": job["created_at"],
                },
            )

        result = await run_in_threadpool(
            ingest_knowledge_file,
            file_bytes=file_bytes,
            filename=filename,
            title=title,
            category_id=category_id,
            download_url=download_url,
            base_url=base_url,
        )
        return result
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("[Knowledge Upload] Unexpected error during upload")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal memproses dokumen ke Qdrant: {exc}",
        ) from exc


@app.get("/knowledge/documents")
async def get_knowledge_documents(request: Request):
    """Lists all uploaded knowledge documents currently indexed in Qdrant."""
    try:
        docs = await run_in_threadpool(list_knowledge_documents)
        base_url = _resolve_public_base_url(request)
        for doc in docs:
            if doc.get("download_url"):
                doc["download_url"] = _normalize_download_url(doc["download_url"], base_url)
        return {"documents": docs, "total": len(docs)}
    except Exception as exc:
        logger.exception("[Knowledge List] Failed to fetch documents from Qdrant")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal mengambil daftar dokumen dari Qdrant: {exc}",
        ) from exc


@app.delete("/knowledge/documents/{document_id}")
async def remove_knowledge_document(document_id: str):
    """Deletes a knowledge document and all its embedded chunks from Qdrant."""
    try:
        result = await run_in_threadpool(delete_knowledge_document, document_id)
        return result
    except Exception as exc:
        logger.exception("[Knowledge Delete] Failed to delete document %s", document_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Gagal menghapus dokumen: {exc}",
        ) from exc


@app.get("/documents/{document_id}/download")
async def download_knowledge_document(document_id: str):
    """Serves the original uploaded knowledge document for chatbot reference links."""
    stored_info = await run_in_threadpool(get_stored_document_file, document_id)
    if not stored_info:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="File dokumen tidak ditemukan.",
        )
    stored_path, original_filename = stored_info
    return FileResponse(path=str(stored_path), filename=original_filename)
