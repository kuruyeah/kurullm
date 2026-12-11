
import uuid
import torch

from datetime import datetime, timezone

from sentence_transformers import SentenceTransformer
from qdrant_client import QdrantClient
from qdrant_client.models import PointStruct


# =========================================================
# CONFIG
# =========================================================

MODEL_NAME = "intfloat/multilingual-e5-large"

QDRANT_URL = "http://localhost:6333"

CHUNKS_COLLECTION = "knowledge_chunks"
DOCUMENTS_COLLECTION = "knowledge_documents"

BATCH_SIZE = 16

_model = None
_client = None


# =========================================================
# LOAD MODEL
# =========================================================

def get_embedding_model():

    global _model

    if _model is None:

        device = "cuda" if torch.cuda.is_available() else "cpu"

        print(f"Loading embedding model on {device}...")

        _model = SentenceTransformer(
            MODEL_NAME,
            device=device
        )

        print("Embedding model loaded.")

    return _model


# =========================================================
# QDRANT CONNECTION
# =========================================================

def get_qdrant_client():

    global _client

    if _client is None:
        _client = QdrantClient(url=QDRANT_URL)

    return _client


# =========================================================
# UPSERT CHUNKS + DOCUMENT METADATA
# =========================================================

def upsert_chunks(chunks):

    if not chunks:
        raise ValueError("Chunks kosong.")

    client = get_qdrant_client()
    model = get_embedding_model()

    # Check collections
    collections = {
        item.name
        for item in client.get_collections().collections
    }

    for name in [CHUNKS_COLLECTION, DOCUMENTS_COLLECTION]:

        if name not in collections:
            raise RuntimeError(
                f"Collection {name} tidak ditemukan."
            )

    # -----------------------------------------------------
    # PREPARE EMBEDDINGS
    # -----------------------------------------------------

    texts = []

    for chunk in chunks:

        text = chunk.get("text", "").strip()

        if not text:
            raise ValueError(
                f"Teks kosong pada chunk {chunk.get('chunk_id')}"
            )

        texts.append("passage: " + text)

    print(f"Generating embeddings: {len(texts)} chunks")

    embeddings = model.encode(
        texts,
        batch_size=BATCH_SIZE,
        show_progress_bar=True,
        normalize_embeddings=True,
        convert_to_numpy=True
    )

    # -----------------------------------------------------
    # BUILD CHUNK POINTS
    # -----------------------------------------------------

    points = []

    for index, chunk in enumerate(chunks):

        chunk_id = chunk["chunk_id"]

        point_id = str(
            uuid.uuid5(
                uuid.NAMESPACE_URL,
                chunk_id
            )
        )

        payload = {
            "chunk_id": chunk.get("chunk_id"),
            "document_id": chunk.get("document_id"),
            "version_id": chunk.get("version_id"),
            "file_id": chunk.get("file_id"),
            "file_name": chunk.get("file_name"),
            "download_url": chunk.get("download_url"),
            "document_title": chunk.get("document_title"),
            "category_id": chunk.get("category_id"),
            "category_name": chunk.get("category_name"),
            "section": chunk.get("section"),
            "subsections": chunk.get("subsections", []),
            "page_start": chunk.get("page_start"),
            "page_end": chunk.get("page_end"),
            "chunk_number": chunk.get("chunk_number"),
            "token_count": chunk.get("token_count"),
            "is_active": chunk.get("is_active", True),
            "text": chunk.get("text")
        }

        points.append(
            PointStruct(
                id=point_id,
                vector=embeddings[index].tolist(),
                payload=payload
            )
        )

    # -----------------------------------------------------
    # UPSERT CHUNKS
    # -----------------------------------------------------

    client.upsert(
        collection_name=CHUNKS_COLLECTION,
        points=points,
        wait=True
    )

    print(
        f"Uploaded {len(points)} chunks to {CHUNKS_COLLECTION}"
    )

    # -----------------------------------------------------
    # BUILD DOCUMENT METADATA
    # -----------------------------------------------------

    first = chunks[0]

    document_id = first["document_id"]

    now = datetime.now(timezone.utc).isoformat()

    document_payload = {
        "document_id": document_id,
        "version_id": first.get("version_id"),
        "title": first.get("document_title"),
        "category_id": first.get("category_id"),
        "file_id": first.get("file_id"),
        "file_name": first.get("file_name"),
        "download_url": first.get("download_url", ""),
        "status": "active",
        "chunk_count": len(chunks),
        "created_at": now,
        "updated_at": now
    }

    document_point_id = str(
        uuid.uuid5(
            uuid.NAMESPACE_URL,
            "DOCUMENT:" + document_id
        )
    )

    document_point = PointStruct(
        id=document_point_id,
        vector={},
        payload=document_payload
    )

    # -----------------------------------------------------
    # UPSERT DOCUMENT METADATA
    # -----------------------------------------------------

    client.upsert(
        collection_name=DOCUMENTS_COLLECTION,
        points=[document_point],
        wait=True
    )

    print(
        f"Uploaded metadata to {DOCUMENTS_COLLECTION}"
    )

    return {
        "points_uploaded": len(points),
        "documents_uploaded": 1,
        "chunks_collection": CHUNKS_COLLECTION,
        "documents_collection": DOCUMENTS_COLLECTION
    }
