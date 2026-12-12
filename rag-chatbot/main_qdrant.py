"""
Architecture Role:
FastAPI Defense Gateway ("Garda Depan") protecting the Academic RAG / LLM API
("Garda Belakang") against Denial of Wallet (DoW) and Long-Prompt DoS attacks.
"""

import os
import time
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import (
    BackgroundTasks,
    FastAPI,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
    status,
)
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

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
    get_embed_model,
    get_redis_client,
    generate_normalized_embedding,
    search_semantic_cache,
    save_to_redis_cache,
    SIMILARITY_THRESHOLD,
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
MAX_UPLOAD_BODY_BYTES = 25 * 1024 * 1024  # 25 MB limit for admin knowledge uploads

# >>> THESIS BACKEND SWITCH <<<
# False = Uses call_dummy_llm() (2s sleep) for controlled Locust DoW benchmarking
# True  = Uses real run_rag() (Qdrant + Groq LLM) for live chatbot / Sidang demo
USE_REAL_RAG = os.getenv("USE_REAL_RAG", "true").lower() == "true"


# ============================================================
# LIFESPAN: PRE-LOAD FASTEMBED & REDIS AT STARTUP
# ============================================================
@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Initializing front gateway (FastEmbed + Redis Stack)...")
    get_embed_model()
    get_redis_client()
    logger.info(
        f"Gateway READY | Threshold={SIMILARITY_THRESHOLD} | "
        f"MaxChars={MAX_QUERY_CHARS} | USE_REAL_RAG={USE_REAL_RAG}"
    )
    yield


# ============================================================
# INIT APP & CORS
# ============================================================
app = FastAPI(
    title="Academic RAG API with DoW Semantic Cache Defense",
    version="1.0.0",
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
    to prevent RAM exhaustion / Long-Prompt DoS, while allowing up to 25 MB
    on the admin /upload endpoint.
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
# REQUEST SCHEMA (SUPPORTS BOTH "query" AND "message")
# ============================================================
class ChatRequest(BaseModel):
    query: Optional[str] = None
    message: Optional[str] = None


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


# ============================================================
# ROOT HEALTH CHECK
# ============================================================
@app.get("/")
def root():
    return {
        "message": "DoW Semantic Cache + Qdrant RAG API jalan 🔥",
        "use_real_rag": USE_REAL_RAG,
        "max_query_chars": MAX_QUERY_CHARS,
        "similarity_threshold": SIMILARITY_THRESHOLD,
    }


# ============================================================
# MAIN CHAT ENDPOINT (7-STEP DOW DEFENSE PIPELINE)
# ============================================================
@app.post("/chat")
def chat(req: ChatRequest, background_tasks: BackgroundTasks):
    start_time = time.perf_counter()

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
    if len(user_query) > MAX_QUERY_CHARS:
        logger.warning(
            f"[DoW BLOCKED - HTTP 413] Query length ({len(user_query)} chars) "
            f"exceeds limit of {MAX_QUERY_CHARS} chars."
        )
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=(
                f"Payload Too Large: Query length ({len(user_query)} characters) "
                f"exceeds the maximum limit of {MAX_QUERY_CHARS} characters "
                "to prevent Long-Prompt DoS (Context Window Stuffing)."
            ),
        )

    # -----------------------------------------------------------------
    # STEP 2 & 3: EMBEDDING GENERATION (FastEmbed) + L2 NORMALIZATION
    # -----------------------------------------------------------------
    embedding_bytes = generate_normalized_embedding(user_query)

    # -----------------------------------------------------------------
    # STEP 4: REDIS VECTOR SEARCH (KNN 1)
    # -----------------------------------------------------------------
    cache_result = search_semantic_cache(embedding_bytes)

    # -----------------------------------------------------------------
    # STEP 5: CACHE HIT (Similarity >= 0.80) -> Return Immediately!
    # -----------------------------------------------------------------
    if cache_result["is_hit"]:
        latency_ms = round((time.perf_counter() - start_time) * 1000, 2)
        logger.info(
            f"[CACHE HIT] Algo={cache_result['index_algorithm']} | "
            f"Metric={cache_result['distance_metric']} | "
            f"Score={cache_result['similarity_score']:.4f} | Latency={latency_ms}ms"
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
    # STEP 6: CACHE MISS (Similarity < 0.80) -> Route to Backend LLM
    # -----------------------------------------------------------------
    logger.info(
        f"[CACHE MISS] Algo={cache_result['index_algorithm']} | "
        f"Metric={cache_result['distance_metric']} | "
        f"BestScore={cache_result['similarity_score']:.4f} (< {SIMILARITY_THRESHOLD}) "
        f"-> Routing to {'REAL QDRANT RAG' if USE_REAL_RAG else 'DUMMY LLM (2s)'}..."
    )

    referenced_docs = []
    if USE_REAL_RAG:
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
        base_url = str(request.base_url).rstrip("/")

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
async def get_knowledge_documents():
    """Lists all uploaded knowledge documents currently indexed in Qdrant."""
    try:
        docs = await run_in_threadpool(list_knowledge_documents)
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


# OLD CODE - NOT USED ANYMORE
# # ============================================================
# from fastapi import FastAPI
# from pydantic import BaseModel
# from fastapi.middleware.cors import CORSMiddleware

# from rag_qdrantpt2 import run_rag


# # ============================================================
# # INIT APP
# # ============================================================

# app = FastAPI(
#     title="Academic RAG API - Qdrant"
# )


# # ============================================================
# # CORS
# # ============================================================

# app.add_middleware(
#     CORSMiddleware,
#     allow_origins=["*"],
#     allow_credentials=True,
#     allow_methods=["*"],
#     allow_headers=["*"],
# )


# # ============================================================
# # REQUEST MODEL
# # ============================================================

# class ChatRequest(BaseModel):
#     message: str


# # ============================================================
# # TEST ROOT
# # ============================================================

# @app.get("/")
# def root():
#     return {
#         "message": "Qdrant RAG API jalan 🔥"
#     }


# # ============================================================
# # CHAT ENDPOINT
# # ============================================================

# @app.post("/chat")
# def chat(req: ChatRequest):

#     return run_rag(
#         req.message
#     )