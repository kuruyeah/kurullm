
import uuid
import shutil
import subprocess
import zipfile
from pathlib import Path

from fastapi import (
    FastAPI,
    UploadFile,
    File,
    Form,
    HTTPException,
    BackgroundTasks
)

from pydantic import BaseModel
from fastapi.middleware.cors import CORSMiddleware

from qdrant_client.models import (
    Filter,
    FieldCondition,
    MatchValue,
    FilterSelector
)

from rag_qdrant import run_rag
from mineru_parserpt2 import process_structured_json
from qdrant_ingest import upsert_chunks, get_qdrant_client
from qdrant_client.models import (
    Filter,
    FieldCondition,
    MatchValue,
    FilterSelector,
    PointStruct
)

from datetime import datetime, timezone


# ============================================================
# CONFIG
# ============================================================

CHUNKS_COLLECTION = "knowledge_chunks"
DOCUMENTS_COLLECTION = "knowledge_documents"

UPLOAD_DIR = Path("uploads")

MINERU_TIMEOUT = 1800


# ============================================================
# INIT APP
# ============================================================

app = FastAPI(
    title="Academic RAG API - Qdrant"
)


# ============================================================
# CORS
# ============================================================

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ============================================================
# REQUEST MODEL
# ============================================================

class ChatRequest(BaseModel):
    message: str


# ============================================================
# ROOT
# ============================================================

@app.get("/")
def root():
    return {
        "message": "Qdrant RAG API jalan"
    }


# ============================================================
# CHAT
# ============================================================

@app.post("/chat")
def chat(req: ChatRequest):

    return run_rag(req.message)


def process_document_background(
    document_id,
    version_id,
    file_id,
    file_name,
    title,
    category_id,
    category_name,
    download_url,
    pdf_path,
    output_dir,
    metadata_point_id
):

    client = None

    try:
        client = get_qdrant_client()

        # ============================================
        # RUN MINERU
        # ============================================

        output_dir.mkdir(parents=True, exist_ok=True)

        command = [
            "mineru-kit",
            "parse",
            str(pdf_path.resolve()),
            "-o",
            str(output_dir.resolve()),
            "--tier",
            "standard",
            "--format",
            "zip"
        ]

        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=MINERU_TIMEOUT,
            check=False
        )

        if result.returncode != 0:
            raise RuntimeError(
                "MinerU gagal: " + result.stderr[-3000:]
            )

        # ============================================
        # EXTRACT ZIP
        # ============================================

        zip_candidates = list(output_dir.glob("*.zip"))

        if not zip_candidates:
            raise RuntimeError("File ZIP MinerU tidak ditemukan.")

        for zip_path in zip_candidates:
            with zipfile.ZipFile(zip_path, "r") as archive:
                archive.extractall(output_dir)

        structured_candidates = list(
            output_dir.rglob("structured_content.json")
        )

        if not structured_candidates:
            raise RuntimeError(
                "structured_content.json tidak ditemukan."
            )

        structured_json = structured_candidates[0]

        # ============================================
        # PARSE DOCUMENT
        # ============================================

        chunks = process_structured_json(
            input_json=structured_json,
            document_id=document_id,
            version_id=version_id,
            document_title=title,
            category_id=category_id,
            category_name=category_name,
            file_id=file_id,
            output_json=pdf_path.parent / "knowledge_chunks.json"
        )

        if not chunks:
            raise RuntimeError("Tidak ada chunks yang berhasil dibuat.")

        for chunk in chunks:
            chunk["file_name"] = file_name
            chunk["download_url"] = download_url

        # ============================================
        # EMBEDDING + QDRANT
        # ============================================

        ingestion_result = upsert_chunks(chunks)

        now = datetime.now(timezone.utc).isoformat()

        document_metadata = {
            "document_id": document_id,
            "version_id": version_id,
            "file_id": file_id,
            "title": title,
            "category_id": category_id,
            "category_name": category_name,
            "file_name": file_name,
            "download_url": download_url,
            "status": "active",
            "chunks_created": len(chunks),
            "pages_processed": max(
                (chunk.get("page_end", 0) or 0 for chunk in chunks),
                default=0
            ),
            "points_uploaded": ingestion_result["points_uploaded"],
            "created_at": now,
            "updated_at": now
        }

        client.upsert(
            collection_name=DOCUMENTS_COLLECTION,
            points=[
                PointStruct(
                    id=metadata_point_id,
                    vector={},
                    payload=document_metadata
                )
            ],
            wait=True
        )

    except Exception as error:

        # Hapus chunks jika proses gagal
        if client is not None:
            try:
                document_filter = Filter(
                    must=[
                        FieldCondition(
                            key="document_id",
                            match=MatchValue(value=document_id)
                        )
                    ]
                )

                client.delete(
                    collection_name=CHUNKS_COLLECTION,
                    points_selector=FilterSelector(
                        filter=document_filter
                    ),
                    wait=True
                )

            except Exception:
                pass

            # Tandai metadata sebagai gagal
            try:
                client.set_payload(
                    collection_name=DOCUMENTS_COLLECTION,
                    payload={
                        "status": "failed",
                        "error": str(error),
                        "updated_at": datetime.now(
                            timezone.utc
                        ).isoformat()
                    },
                    points=[metadata_point_id],
                    wait=True
                )

            except Exception:
                pass

        print(
            f"[BACKGROUND UPLOAD FAILED] {document_id}: {error}"
        )

# ============================================================
# UPLOAD PDF
# ============================================================

        
@app.post("/upload", status_code=202)
def upload_document(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    title: str = Form(...),
    category_id: str = Form(...),
    download_url: str = Form("")
):

    # ============================================
    # VALIDATE
    # ============================================

    if not file.filename:
        raise HTTPException(
            status_code=400,
            detail="Nama file tidak ditemukan."
        )

    if Path(file.filename).suffix.lower() != ".pdf":
        raise HTTPException(
            status_code=400,
            detail="Hanya PDF yang didukung."
        )

    if not title.strip():
        raise HTTPException(
            status_code=400,
            detail="Judul dokumen wajib diisi."
        )

    # ============================================
    # GENERATE IDS
    # ============================================

    unique_id = uuid.uuid4().hex[:12].upper()

    document_id = f"DOC_{unique_id}"
    version_id = "VER_001"
    file_id = f"FILE_{unique_id}"

    file_name = Path(file.filename).name

    document_dir = UPLOAD_DIR / document_id
    output_dir = document_dir / "mineru_output"

    document_dir.mkdir(
        parents=True,
        exist_ok=True
    )

    pdf_path = document_dir / file_name

    # ============================================
    # SAVE PDF
    # ============================================

    try:
        with open(pdf_path, "wb") as destination:
            shutil.copyfileobj(file.file, destination)

    finally:
        file.file.close()

    # ============================================
    # CATEGORY
    # ============================================

    category_names = {
        "CAT_REGULASI": "Regulasi",
        "CAT_PANDUAN": "Panduan",
        "CAT_PERSURATAN": "Persuratan",
        "CAT_SIDANG": "Sidang",
        "CAT_WISUDA": "Wisuda",
        "CAT_UMUM": "Umum",
    }

    category_name = category_names.get(
        category_id,
        category_id
    )

    # ============================================
    # CREATE PROCESSING METADATA
    # ============================================

    client = get_qdrant_client()

    now = datetime.now(timezone.utc).isoformat()

    metadata_point_id = str(
        uuid.uuid5(
            uuid.NAMESPACE_URL,
            document_id
        )
    )

    document_metadata = {
        "document_id": document_id,
        "version_id": version_id,
        "file_id": file_id,
        "title": title,
        "category_id": category_id,
        "category_name": category_name,
        "file_name": file_name,
        "download_url": download_url,
        "status": "processing",
        "created_at": now,
        "updated_at": now
    }

    client.upsert(
        collection_name=DOCUMENTS_COLLECTION,
        points=[
            PointStruct(
                id=metadata_point_id,
                vector={},
                payload=document_metadata
            )
        ],
        wait=True
    )

    # ============================================
    # START BACKGROUND TASK
    # ============================================

    background_tasks.add_task(
        process_document_background,
        document_id,
        version_id,
        file_id,
        file_name,
        title,
        category_id,
        category_name,
        download_url,
        pdf_path,
        output_dir,
        metadata_point_id
    )

    return {
        "success": True,
        "status": "processing",
        "message": "PDF berhasil diterima. Sedang diproses di background.",
        "document_id": document_id
    }

# ============================================================
# LIST DOCUMENTS
# ============================================================
# ============================================================


@app.get("/knowledge/documents")
def list_documents():

    client = get_qdrant_client()

    documents = []
    seen = set()
    offset = None

    while True:

        points, next_offset = client.scroll(
            collection_name=DOCUMENTS_COLLECTION,
            limit=1000,
            offset=offset,
            with_payload=True,
            with_vectors=False
        )

        for point in points:

            payload = point.payload or {}
            document_id = payload.get("document_id")

            if not document_id or document_id in seen:
                continue

            seen.add(document_id)

            document_filter = Filter(
                must=[
                    FieldCondition(
                        key="document_id",
                        match=MatchValue(value=document_id)
                    )
                ]
            )

            chunk_result = client.count(
                collection_name=CHUNKS_COLLECTION,
                count_filter=document_filter,
                exact=True
            )

            documents.append({
                "document_id": document_id,
                "title": payload.get("title", "Tanpa judul"),
                "file_name": payload.get("file_name", ""),
                "download_url": payload.get("download_url", ""),
                "category_id": payload.get("category_id", ""),
                "chunk_count": chunk_result.count,
                "status": payload.get("status", "active")
            })

        if next_offset is None:
            break

        offset = next_offset

    return {"documents": documents}


@app.delete("/knowledge/documents/{document_id}")
def delete_document(document_id: str):

    client = get_qdrant_client()

    document_filter = Filter(
        must=[
            FieldCondition(
                key="document_id",
                match=MatchValue(value=document_id)
            )
        ]
    )

    # Periksa chunks
    chunk_result = client.count(
        collection_name=CHUNKS_COLLECTION,
        count_filter=document_filter,
        exact=True
    )

    # Periksa metadata
    metadata_result = client.count(
        collection_name=DOCUMENTS_COLLECTION,
        count_filter=document_filter,
        exact=True
    )

    if chunk_result.count == 0 and metadata_result.count == 0:
        raise HTTPException(
            status_code=404,
            detail="Dokumen tidak ditemukan di Qdrant."
        )

    # Hapus semua chunks
    if chunk_result.count > 0:
        client.delete(
            collection_name=CHUNKS_COLLECTION,
            points_selector=FilterSelector(
                filter=document_filter
            ),
            wait=True
        )

    # Hapus metadata
    if metadata_result.count > 0:
        client.delete(
            collection_name=DOCUMENTS_COLLECTION,
            points_selector=FilterSelector(
                filter=document_filter
            ),
            wait=True
        )

    return {
        "success": True,
        "message": "Dokumen berhasil dihapus.",
        "document_id": document_id,
        "chunks_deleted": chunk_result.count,
        "metadata_deleted": metadata_result.count
    }

