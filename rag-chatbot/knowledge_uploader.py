"""
knowledge_uploader.py
Handles document parsing:
- PDF: MinerU (`mineru-kit parse --tier standard --format zip`) + `mineru_parserpt2.py`
- DOCX, TXT, MD, JSON: local extraction & section-aware chunking
Then embeds chunks with `intfloat/multilingual-e5-large`, upserts into Qdrant
(`knowledge_documents` and `knowledge_chunks`), and invalidates Redis semantic
cache so newly uploaded knowledge is immediately searchable.
"""

import io
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import uuid
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from qdrant_client.http.models import (
    Distance,
    FieldCondition,
    Filter,
    FilterSelector,
    MatchValue,
    PointStruct,
    VectorParams,
)

from rag_qdrantpt2 import get_model, get_qdrant

logger = logging.getLogger("DoW-Defense-Gateway")

COLLECTION_DOCS = "knowledge_documents"
COLLECTION_CHUNKS = "knowledge_chunks"
VECTOR_DIMENSION = 1024  # intfloat/multilingual-e5-large

CHUNK_TARGET_WORDS = 240
CHUNK_OVERLAP_WORDS = 45
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".txt", ".md", ".json"}

MINERU_KIT_BIN = os.getenv("MINERU_KIT_BIN", "mineru-kit")
MINERU_TIER = os.getenv("MINERU_TIER", "standard")
MINERU_TIMEOUT = int(os.getenv("MINERU_TIMEOUT", "1800"))
DEFAULT_PUBLIC_API_BASE_URL = os.getenv(
    "PUBLIC_API_BASE_URL", "https://api.kurunabot.my.id"
).strip().rstrip("/")

CATEGORY_NAMES = {
    "CAT_REGULASI": "Peraturan Akademik",
    "CAT_PANDUAN": "Panduan ULT",
    "CAT_PERSURATAN": "Layanan Persuratan",
    "CAT_SIDANG": "Layanan Sidang",
    "CAT_WISUDA": "Layanan Wisuda",
    "CAT_UMUM": "Informasi Umum",
}

UPLOAD_STORAGE_DIR = Path(__file__).resolve().parent / "uploaded_docs"
UPLOAD_STORAGE_DIR.mkdir(parents=True, exist_ok=True)

MINERU_UPLOAD_DIR = Path(__file__).resolve().parent / "uploads"
MINERU_UPLOAD_DIR.mkdir(parents=True, exist_ok=True)


# ============================================================
# QDRANT COLLECTION INITIALIZATION
# ============================================================

def ensure_qdrant_collections() -> None:
    """Ensures both knowledge_documents and knowledge_chunks exist in Qdrant."""
    client = get_qdrant()

    if not client.collection_exists(COLLECTION_DOCS):
        logger.info("Creating Qdrant collection '%s'...", COLLECTION_DOCS)
        client.create_collection(
            collection_name=COLLECTION_DOCS,
            vectors_config={},
        )

    if not client.collection_exists(COLLECTION_CHUNKS):
        logger.info(
            "Creating Qdrant collection '%s' (dim=%d)...",
            COLLECTION_CHUNKS,
            VECTOR_DIMENSION,
        )
        client.create_collection(
            collection_name=COLLECTION_CHUNKS,
            vectors_config=VectorParams(
                size=VECTOR_DIMENSION,
                distance=Distance.COSINE,
            ),
        )


# ============================================================
# TEXT CLEANING & EXTRACTION
# ============================================================

def repair_mojibake(text: str) -> str:
    if not text:
        return ""
    suspicious = ("â", "Â", "Ã", "ð")
    if not any(ch in text for ch in suspicious):
        return text
    try:
        repaired = text.encode("latin1").decode("utf-8")
        if sum(repaired.count(x) for x in suspicious) < sum(text.count(x) for x in suspicious):
            return repaired
    except (UnicodeEncodeError, UnicodeDecodeError):
        pass
    return text


def clean_text(text: str) -> str:
    if not isinstance(text, str):
        return ""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = repair_mojibake(text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def sanitize_filename(filename: str) -> str:
    base = Path(filename or "document").name
    cleaned = re.sub(r"[^A-Za-z0-9._\- ]+", "_", base).strip()
    return cleaned or "document"


def _resolve_mineru_kit_bin() -> str:
    """Resolves `mineru-kit` from env, PATH, or the current Python venv Scripts dir."""
    configured = (MINERU_KIT_BIN or "mineru-kit").strip()
    if Path(configured).is_file():
        return str(Path(configured).resolve())
    found_in_path = shutil.which(configured)
    if found_in_path:
        return found_in_path
    scripts_dir = Path(sys.executable).resolve().parent
    for name in (configured, f"{configured}.exe", "mineru-kit.exe", "mineru-kit"):
        candidate = scripts_dir / name
        if candidate.is_file():
            return str(candidate)
    return configured


def parse_pdf_with_mineru(
    pdf_path: Path,
    output_dir: Path,
    document_id: str,
    version_id: str,
    file_id: str,
    file_name: str,
    document_title: str,
    category_id: str,
    category_name: str,
    download_url: str,
) -> List[Dict]:
    """
    Runs `mineru-kit parse --tier standard --format zip`, extracts the ZIP
    archive, and parses `structured_content.json` using `mineru_parserpt2.py`.
    """
    from mineru_parserpt2 import process_structured_json

    output_dir.mkdir(parents=True, exist_ok=True)
    mineru_bin = _resolve_mineru_kit_bin()

    command = [
        mineru_bin,
        "parse",
        str(pdf_path.resolve()),
        "-o",
        str(output_dir.resolve()),
        "--tier",
        MINERU_TIER,
        "--format",
        "zip",
    ]

    logger.info(
        "[MinerU] Running command for %s: %s",
        document_id,
        " ".join(command),
    )

    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=MINERU_TIMEOUT,
            check=False,
        )
    except FileNotFoundError as exc:
        raise RuntimeError(
            f"Perintah '{MINERU_KIT_BIN}' tidak ditemukan di PATH. "
            "Pastikan mineru-kit sudah terpasang atau atur env MINERU_KIT_BIN."
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(
            f"MinerU timeout melebihi {MINERU_TIMEOUT} detik."
        ) from exc

    if result.returncode != 0:
        err_tail = (result.stderr or result.stdout or "").strip()[-3000:]
        raise RuntimeError(f"MinerU gagal (exit={result.returncode}): {err_tail}")

    zip_candidates = list(output_dir.glob("*.zip"))
    if not zip_candidates:
        raise RuntimeError("File ZIP hasil output MinerU tidak ditemukan.")

    for zip_path in zip_candidates:
        with zipfile.ZipFile(zip_path, "r") as archive:
            archive.extractall(output_dir)

    structured_candidates = list(output_dir.rglob("structured_content.json"))
    if not structured_candidates:
        raise RuntimeError("structured_content.json tidak ditemukan di output MinerU.")

    structured_json = structured_candidates[0]
    chunks = process_structured_json(
        input_json=structured_json,
        document_id=document_id,
        version_id=version_id,
        document_title=document_title,
        category_id=category_id,
        category_name=category_name,
        file_id=file_id,
        output_json=pdf_path.parent / "knowledge_chunks.json",
    )

    if not chunks:
        raise RuntimeError("mineru_parserpt2 tidak menghasilkan chunks yang valid.")

    for chunk in chunks:
        chunk["file_name"] = file_name
        chunk["download_url"] = download_url

    return chunks


def extract_pages_from_docx(file_bytes: bytes) -> List[Tuple[int, str]]:
    paragraphs: List[str] = []

    try:
        import docx  # python-docx

        document = docx.Document(io.BytesIO(file_bytes))
        for para in document.paragraphs:
            text = clean_text(para.text)
            if text:
                paragraphs.append(text)

        for table in document.tables:
            row_lines = []
            for row in table.rows:
                cells = [clean_text(cell.text) for cell in row.cells]
                cells = [c for c in cells if c]
                if cells:
                    row_lines.append(" | ".join(cells))
            if row_lines:
                paragraphs.append("[Tabel]\n" + "\n".join(row_lines))
    except ImportError:
        # Built-in fallback for .docx (ZIP + word/document.xml)
        with zipfile.ZipFile(io.BytesIO(file_bytes)) as zf:
            xml_bytes = zf.read("word/document.xml")
        root = ET.fromstring(xml_bytes)
        ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
        for p in root.findall(".//w:p", ns):
            texts = [t.text for t in p.findall(".//w:t", ns) if t.text]
            line = clean_text("".join(texts))
            if line:
                paragraphs.append(line)

    full_text = "\n\n".join(paragraphs).strip()
    return [(1, full_text)] if full_text else []


def extract_pages_from_text(file_bytes: bytes) -> List[Tuple[int, str]]:
    try:
        raw = file_bytes.decode("utf-8")
    except UnicodeDecodeError:
        raw = file_bytes.decode("latin-1", errors="ignore")
    cleaned = clean_text(raw)
    return [(1, cleaned)] if cleaned else []


# ============================================================
# SECTION DETECTION & CHUNKING
# ============================================================

def is_heading_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped or len(stripped) > 120:
        return False
    if re.match(r"^#{1,4}\s+\S+", stripped):
        return True
    if re.match(r"^(BAB|PASAL|BAGIAN)\s+[A-Z0-9IVXLCDM]+", stripped, flags=re.I):
        return True
    if re.match(r"^\d+[\.\)]\s+[A-Z]", stripped) and not stripped.endswith("."):
        return True
    alpha_chars = [c for c in stripped if c.isalpha()]
    if len(alpha_chars) >= 5 and stripped.isupper() and len(stripped.split()) <= 10:
        return True
    return False


def build_chunks_from_pages(
    pages: List[Tuple[int, str]],
    document_id: str,
    version_id: str,
    default_title: str,
) -> List[Dict]:
    """
    Splits extracted page texts into overlapping semantic chunks while
    tracking page_start, page_end, and detected section headings.
    """
    segments: List[Dict] = []
    current_section = default_title

    for page_num, page_text in pages:
        blocks = [b.strip() for b in re.split(r"\n{2,}", page_text) if b.strip()]
        for block in blocks:
            lines = [ln.strip() for ln in block.split("\n") if ln.strip()]
            if not lines:
                continue

            if len(lines) == 1 and is_heading_line(lines[0]):
                current_section = re.sub(r"^#{1,4}\s+", "", lines[0]).strip()
                continue

            if is_heading_line(lines[0]) and len(lines) > 1:
                current_section = re.sub(r"^#{1,4}\s+", "", lines[0]).strip()
                body_text = "\n".join(lines[1:]).strip()
            else:
                body_text = "\n".join(lines).strip()

            if body_text:
                segments.append(
                    {
                        "page": page_num,
                        "section": current_section,
                        "text": body_text,
                    }
                )

    chunks: List[Dict] = []
    buffer_words: List[str] = []
    buffer_pages: List[int] = []
    buffer_section = default_title

    def flush_buffer():
        if not buffer_words:
            return
        chunk_idx = len(chunks) + 1
        chunk_text = " ".join(buffer_words).strip()
        if not chunk_text:
            return
        chunks.append(
            {
                "chunk_id": f"{document_id}_CHUNK_{chunk_idx:03d}",
                "document_id": document_id,
                "version_id": version_id,
                "section": buffer_section,
                "subsections": [],
                "page_start": min(buffer_pages) if buffer_pages else 1,
                "page_end": max(buffer_pages) if buffer_pages else 1,
                "chunk_number": chunk_idx,
                "token_count": len(buffer_words),
                "is_active": True,
                "text": chunk_text,
            }
        )

    for seg in segments:
        seg_words = seg["text"].split()
        if not seg_words:
            continue

        # If section changed and buffer already has decent content, start fresh chunk
        if buffer_words and seg["section"] != buffer_section and len(buffer_words) >= 80:
            flush_buffer()
            buffer_words = []
            buffer_pages = []

        if not buffer_words:
            buffer_section = seg["section"]

        cursor = 0
        while cursor < len(seg_words):
            space_left = CHUNK_TARGET_WORDS - len(buffer_words)
            if space_left <= 0:
                flush_buffer()
                overlap = buffer_words[-CHUNK_OVERLAP_WORDS:] if CHUNK_OVERLAP_WORDS > 0 else []
                last_page = buffer_pages[-1] if buffer_pages else seg["page"]
                buffer_words = list(overlap)
                buffer_pages = [last_page] if overlap else []
                buffer_section = seg["section"]
                space_left = CHUNK_TARGET_WORDS - len(buffer_words)

            take = seg_words[cursor : cursor + space_left]
            buffer_words.extend(take)
            buffer_pages.append(seg["page"])
            cursor += len(take)

            if len(buffer_words) >= CHUNK_TARGET_WORDS:
                flush_buffer()
                overlap = buffer_words[-CHUNK_OVERLAP_WORDS:] if CHUNK_OVERLAP_WORDS > 0 else []
                buffer_words = list(overlap)
                buffer_pages = [seg["page"]] if overlap else []
                buffer_section = seg["section"]

    flush_buffer()
    return chunks


# ============================================================
# REDIS SEMANTIC CACHE INVALIDATION
# ============================================================

def clear_semantic_faq_cache() -> int:
    """
    Clears cached FAQ answers (`cache:faq:*`) in Redis so newly uploaded
    or deleted knowledge documents take effect immediately.
    """
    try:
        from semantic_cache import DOC_PREFIX, get_redis_client

        r = get_redis_client()
        keys = list(r.scan_iter(match=f"{DOC_PREFIX}*"))
        if keys:
            r.delete(*keys)
        logger.info("[Knowledge Upload] Cleared %d Redis semantic cache entries.", len(keys))
        return len(keys)
    except Exception as exc:
        logger.warning("[Knowledge Upload] Skipping Redis cache clear: %s", exc)
        return 0


# ============================================================
# MAIN INGESTION PIPELINE
# ============================================================

def _embed_and_upsert_chunks(
    chunks: List[Dict],
    document_id: str,
    doc_title: str,
) -> int:
    """Encodes chunks with multilingual-e5-large and upserts them to Qdrant."""
    ensure_qdrant_collections()
    qdrant_client = get_qdrant()

    logger.info(
        "[Knowledge Upload] Embedding %d chunks for '%s' (%s)...",
        len(chunks),
        doc_title,
        document_id,
    )
    model = get_model()
    passages = [f"passage: {c['text']}" for c in chunks]
    embeddings = model.encode(
        passages,
        normalize_embeddings=True,
        show_progress_bar=False,
    )

    chunk_points = []
    for chunk, emb in zip(chunks, embeddings):
        point_id = str(uuid.uuid5(uuid.NAMESPACE_URL, chunk["chunk_id"]))
        chunk_points.append(
            PointStruct(
                id=point_id,
                vector=emb.tolist(),
                payload=chunk,
            )
        )

    qdrant_client.upsert(
        collection_name=COLLECTION_CHUNKS,
        wait=True,
        points=chunk_points,
    )
    return len(chunk_points)


def prepare_pdf_mineru_job(
    file_bytes: bytes,
    filename: str,
    title: Optional[str] = None,
    category_id: Optional[str] = None,
    download_url: Optional[str] = None,
    base_url: str = DEFAULT_PUBLIC_API_BASE_URL,
) -> Dict:
    """
    Validates and saves a PDF upload, creates a 'processing' metadata record in
    Qdrant, and returns job arguments for `process_pdf_mineru_background`.
    """
    safe_name = sanitize_filename(filename)
    ext = Path(safe_name).suffix.lower()

    if ext != ".pdf":
        raise ValueError("Hanya file .pdf yang diproses oleh pipeline MinerU.")

    if not file_bytes:
        raise ValueError("File PDF yang diunggah kosong.")

    default_title = Path(safe_name).stem.replace("_", " ").replace("-", " ").strip()
    doc_title = (title or "").strip() or default_title or safe_name
    doc_category = (category_id or "").strip() or "CAT_REGULASI"
    category_name = CATEGORY_NAMES.get(doc_category, doc_category)

    unique_id = uuid.uuid4().hex[:12].upper()
    document_id = f"DOC_{unique_id}"
    version_id = "VER_001"
    file_id = f"FILE_{unique_id}"

    document_dir = MINERU_UPLOAD_DIR / document_id
    output_dir = document_dir / "mineru_output"
    document_dir.mkdir(parents=True, exist_ok=True)

    pdf_path = document_dir / safe_name
    pdf_path.write_bytes(file_bytes)

    final_download_url = (download_url or "").strip()
    if not final_download_url:
        final_download_url = f"{base_url.rstrip('/')}/documents/{document_id}/download"

    ensure_qdrant_collections()
    qdrant_client = get_qdrant()

    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    metadata_point_id = str(uuid.uuid5(uuid.NAMESPACE_URL, document_id))

    doc_payload = {
        "document_id": document_id,
        "version_id": version_id,
        "file_id": file_id,
        "title": doc_title,
        "category_id": doc_category,
        "category_name": category_name,
        "file_name": safe_name,
        "stored_path": str(pdf_path.resolve()),
        "download_url": final_download_url,
        "parser": f"mineru-kit:{MINERU_TIER}+mineru_parserpt2",
        "status": "processing",
        "chunk_count": 0,
        "chunks_created": 0,
        "pages_processed": 0,
        "created_at": now_iso,
        "updated_at": now_iso,
    }

    qdrant_client.upsert(
        collection_name=COLLECTION_DOCS,
        wait=True,
        points=[
            PointStruct(
                id=metadata_point_id,
                vector={},
                payload=doc_payload,
            )
        ],
    )

    return {
        "document_id": document_id,
        "version_id": version_id,
        "file_id": file_id,
        "file_name": safe_name,
        "title": doc_title,
        "category_id": doc_category,
        "category_name": category_name,
        "download_url": final_download_url,
        "pdf_path": str(pdf_path.resolve()),
        "output_dir": str(output_dir.resolve()),
        "metadata_point_id": metadata_point_id,
        "created_at": now_iso,
    }


def process_pdf_mineru_background(
    document_id: str,
    version_id: str,
    file_id: str,
    file_name: str,
    title: str,
    category_id: str,
    category_name: str,
    download_url: str,
    pdf_path: str,
    output_dir: str,
    metadata_point_id: str,
    created_at: str,
) -> None:
    """
    Background worker: runs `mineru-kit --tier standard` + `mineru_parserpt2.py`,
    embeds chunks into Qdrant, updates document metadata, and clears Redis cache.
    """
    client = None
    try:
        ensure_qdrant_collections()
        client = get_qdrant()

        pdf_file = Path(pdf_path)
        mineru_out = Path(output_dir)

        chunks = parse_pdf_with_mineru(
            pdf_path=pdf_file,
            output_dir=mineru_out,
            document_id=document_id,
            version_id=version_id,
            file_id=file_id,
            file_name=file_name,
            document_title=title,
            category_id=category_id,
            category_name=category_name,
            download_url=download_url,
        )

        points_uploaded = _embed_and_upsert_chunks(
            chunks=chunks,
            document_id=document_id,
            doc_title=title,
        )

        pages_processed = max(
            (int(chunk.get("page_end", 0) or 0) for chunk in chunks),
            default=1,
        )
        now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

        client.upsert(
            collection_name=COLLECTION_DOCS,
            wait=True,
            points=[
                PointStruct(
                    id=metadata_point_id,
                    vector={},
                    payload={
                        "document_id": document_id,
                        "version_id": version_id,
                        "file_id": file_id,
                        "title": title,
                        "category_id": category_id,
                        "category_name": category_name,
                        "file_name": file_name,
                        "stored_path": str(pdf_file.resolve()),
                        "download_url": download_url,
                        "parser": f"mineru-kit:{MINERU_TIER}+mineru_parserpt2",
                        "status": "active",
                        "chunk_count": len(chunks),
                        "chunks_created": len(chunks),
                        "pages_processed": pages_processed,
                        "points_uploaded": points_uploaded,
                        "created_at": created_at,
                        "updated_at": now_iso,
                    },
                )
            ],
        )

        cache_cleared = clear_semantic_faq_cache()
        logger.info(
            "[MinerU Upload] SUCCESS doc=%s tier=%s chunks=%d pages=%d cache_cleared=%d",
            document_id,
            MINERU_TIER,
            len(chunks),
            pages_processed,
            cache_cleared,
        )
    except Exception as exc:
        logger.exception("[MinerU Upload] FAILED doc=%s: %s", document_id, exc)
        if client is not None:
            doc_filter = Filter(
                must=[
                    FieldCondition(
                        key="document_id",
                        match=MatchValue(value=document_id),
                    )
                ]
            )
            try:
                client.delete(
                    collection_name=COLLECTION_CHUNKS,
                    points_selector=FilterSelector(filter=doc_filter),
                    wait=True,
                )
            except Exception:
                pass
            try:
                client.set_payload(
                    collection_name=COLLECTION_DOCS,
                    payload={
                        "status": "failed",
                        "error": str(exc),
                        "updated_at": datetime.now(timezone.utc)
                        .isoformat()
                        .replace("+00:00", "Z"),
                    },
                    points=[metadata_point_id],
                    wait=True,
                )
            except Exception:
                pass


def ingest_knowledge_file(
    file_bytes: bytes,
    filename: str,
    title: Optional[str] = None,
    category_id: Optional[str] = None,
    download_url: Optional[str] = None,
    base_url: str = DEFAULT_PUBLIC_API_BASE_URL,
) -> Dict:
    """
    Synchronously parses, chunks, embeds, and upserts an uploaded knowledge file
    into Qdrant. PDFs use `mineru-kit --tier standard` + `mineru_parserpt2.py`.
    """
    safe_name = sanitize_filename(filename)
    ext = Path(safe_name).suffix.lower()

    if ext not in ALLOWED_EXTENSIONS:
        raise ValueError(
            f"Format file '{ext or 'tidak dikenal'}' tidak didukung. "
            f"Gunakan format: {', '.join(sorted(ALLOWED_EXTENSIONS))}."
        )

    if not file_bytes:
        raise ValueError("File yang diunggah kosong.")

    default_title = Path(safe_name).stem.replace("_", " ").replace("-", " ").strip()
    doc_title = (title or "").strip() or default_title or safe_name
    doc_category = (category_id or "").strip() or "CAT_REGULASI"
    category_name = CATEGORY_NAMES.get(doc_category, doc_category)
    doc_slug = re.sub(r"[^A-Za-z0-9]+", "_", Path(safe_name).stem).strip("_").upper()[:24] or "DOC"
    short_uid = uuid.uuid4().hex[:8].upper()
    document_id = f"DOC_{doc_slug}_{short_uid}"
    version_id = "VER_001"
    file_id = f"FILE_{short_uid}"

    chunks: List[Dict] = []
    pages_processed = 1
    stored_filename = None
    stored_path: Optional[Path] = None

    final_download_url = (download_url or "").strip()

    if ext == ".pdf":
        unique_id = uuid.uuid4().hex[:12].upper()
        document_id = f"DOC_{unique_id}"
        file_id = f"FILE_{unique_id}"
        if not final_download_url:
            final_download_url = f"{base_url.rstrip('/')}/documents/{document_id}/download"

        document_dir = MINERU_UPLOAD_DIR / document_id
        output_dir = document_dir / "mineru_output"
        document_dir.mkdir(parents=True, exist_ok=True)
        stored_path = document_dir / safe_name
        stored_path.write_bytes(file_bytes)

        chunks = parse_pdf_with_mineru(
            pdf_path=stored_path,
            output_dir=output_dir,
            document_id=document_id,
            version_id=version_id,
            file_id=file_id,
            file_name=safe_name,
            document_title=doc_title,
            category_id=doc_category,
            category_name=category_name,
            download_url=final_download_url,
        )
        pages_processed = max(
            (int(c.get("page_end", 0) or 0) for c in chunks),
            default=1,
        )
    elif ext == ".json":
        try:
            parsed_json = json.loads(file_bytes.decode("utf-8"))
        except Exception as exc:
            raise ValueError(f"File JSON tidak valid: {exc}") from exc

        if not isinstance(parsed_json, list) or not parsed_json:
            raise ValueError("File JSON harus berupa array chunk yang tidak kosong.")

        first_doc_id = parsed_json[0].get("document_id")
        if isinstance(first_doc_id, str) and first_doc_id.strip():
            document_id = first_doc_id.strip()
        version_id = str(parsed_json[0].get("version_id", version_id))

        if not final_download_url:
            final_download_url = f"{base_url.rstrip('/')}/documents/{document_id}/download"

        for idx, item in enumerate(parsed_json, start=1):
            text = clean_text(str(item.get("text", "")))
            if not text:
                continue
            chunks.append(
                {
                    "chunk_id": item.get("chunk_id") or f"{document_id}_CHUNK_{idx:03d}",
                    "document_id": document_id,
                    "version_id": str(item.get("version_id", version_id)),
                    "file_id": item.get("file_id", file_id),
                    "file_name": item.get("file_name", safe_name),
                    "download_url": item.get("download_url", final_download_url),
                    "document_title": item.get("document_title", doc_title),
                    "category_id": item.get("category_id", doc_category),
                    "category_name": item.get("category_name", category_name),
                    "section": str(item.get("section", doc_title)),
                    "subsections": item.get("subsections", []) if isinstance(item.get("subsections"), list) else [],
                    "page_start": int(item.get("page_start", 1) or 1),
                    "page_end": int(item.get("page_end", 1) or 1),
                    "chunk_number": int(item.get("chunk_number", idx) or idx),
                    "token_count": int(item.get("token_count", len(text.split())) or len(text.split())),
                    "is_active": bool(item.get("is_active", True)),
                    "text": text,
                }
            )
        pages_processed = max((c["page_end"] for c in chunks), default=1)
    else:
        if ext == ".docx":
            pages = extract_pages_from_docx(file_bytes)
        else:
            pages = extract_pages_from_text(file_bytes)

        if not pages:
            raise ValueError("Tidak ada teks yang dapat diekstrak dari dokumen ini.")

        pages_processed = len(pages)
        chunks = build_chunks_from_pages(
            pages=pages,
            document_id=document_id,
            version_id=version_id,
            default_title=doc_title,
        )

    if not chunks:
        raise ValueError("Dokumen tidak menghasilkan potongan teks (chunks) yang valid.")

    if not final_download_url:
        final_download_url = f"{base_url.rstrip('/')}/documents/{document_id}/download"

    # Save original file to local storage for non-PDF uploads so download links work
    if stored_path is None:
        stored_filename = f"{document_id}_{safe_name}"
        stored_path = UPLOAD_STORAGE_DIR / stored_filename
        stored_path.write_bytes(file_bytes)

    ensure_qdrant_collections()
    qdrant_client = get_qdrant()

    _embed_and_upsert_chunks(
        chunks=chunks,
        document_id=document_id,
        doc_title=doc_title,
    )

    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    doc_point_id = str(uuid.uuid5(uuid.NAMESPACE_URL, document_id))
    doc_payload = {
        "document_id": document_id,
        "version_id": version_id,
        "file_id": file_id,
        "title": doc_title,
        "category_id": doc_category,
        "category_name": category_name,
        "file_name": safe_name,
        "stored_path": str(stored_path.resolve()),
        "download_url": final_download_url,
        "parser": f"mineru-kit:{MINERU_TIER}+mineru_parserpt2" if ext == ".pdf" else "local",
        "status": "active",
        "chunk_count": len(chunks),
        "chunks_created": len(chunks),
        "pages_processed": pages_processed,
        "created_at": now_iso,
        "updated_at": now_iso,
    }
    if stored_filename:
        doc_payload["stored_file"] = stored_filename

    qdrant_client.upsert(
        collection_name=COLLECTION_DOCS,
        wait=True,
        points=[
            PointStruct(
                id=doc_point_id,
                vector={},
                payload=doc_payload,
            )
        ],
    )

    cache_cleared = clear_semantic_faq_cache()

    logger.info(
        "[Knowledge Upload] SUCCESS doc=%s chunks=%d pages=%d",
        document_id,
        len(chunks),
        pages_processed,
    )

    return {
        "status": "success",
        "message": f"Dokumen '{doc_title}' berhasil diunggah dan di-embed ({len(chunks)} chunks).",
        "document_id": document_id,
        "title": doc_title,
        "file_name": safe_name,
        "category_id": doc_category,
        "chunks_created": len(chunks),
        "pages_processed": pages_processed,
        "download_url": final_download_url,
        "cache_cleared": cache_cleared,
        "created_at": now_iso,
    }


# ============================================================
# LIST, GET FILE, AND DELETE KNOWLEDGE DOCUMENTS
# ============================================================

def list_knowledge_documents() -> List[Dict]:
    """Returns all documents stored in Qdrant knowledge_documents."""
    ensure_qdrant_collections()
    client = get_qdrant()

    docs_by_id: Dict[str, Dict] = {}
    offset = None
    while True:
        records, offset = client.scroll(
            collection_name=COLLECTION_DOCS,
            limit=100,
            offset=offset,
            with_payload=True,
            with_vectors=False,
        )
        for rec in records:
            payload = rec.payload or {}
            doc_id = payload.get("document_id", str(rec.id))
            chunk_count = payload.get("chunk_count")
            if chunk_count is None:
                chunk_count = payload.get("chunks_created")

            doc_entry = {
                "id": str(rec.id),
                "document_id": doc_id,
                "title": payload.get("title", "Untitled Document"),
                "file_name": payload.get("file_name", ""),
                "category_id": payload.get("category_id", "CAT_UMUM"),
                "version_id": payload.get("version_id", "VER_001"),
                "download_url": payload.get("download_url", ""),
                "status": payload.get("status", "active"),
                "error": payload.get("error"),
                "parser": payload.get("parser"),
                "chunk_count": chunk_count,
                "created_at": payload.get("created_at", ""),
                "updated_at": payload.get("updated_at", ""),
            }

            existing = docs_by_id.get(doc_id)
            if existing is None or (doc_entry["updated_at"] or "") >= (existing["updated_at"] or ""):
                docs_by_id[doc_id] = doc_entry

        if offset is None:
            break

    docs = list(docs_by_id.values())
    docs.sort(key=lambda d: d.get("created_at") or "", reverse=True)
    return docs


def get_stored_document_file(document_id: str) -> Optional[Tuple[Path, str]]:
    """Finds the locally stored file path and original filename for download."""
    client = get_qdrant()
    if not client.collection_exists(COLLECTION_DOCS):
        return None

    records, _ = client.scroll(
        collection_name=COLLECTION_DOCS,
        scroll_filter=Filter(
            must=[
                FieldCondition(
                    key="document_id",
                    match=MatchValue(value=document_id),
                )
            ]
        ),
        limit=1,
        with_payload=True,
    )
    if not records:
        return None

    payload = records[0].payload or {}
    stored_path_str = payload.get("stored_path")
    stored_file = payload.get("stored_file")
    file_name = payload.get("file_name") or stored_file or f"{document_id}.pdf"

    candidates: List[Path] = []
    if stored_path_str:
        candidates.append(Path(stored_path_str))
    if stored_file:
        candidates.append(UPLOAD_STORAGE_DIR / stored_file)
    if file_name:
        candidates.append(MINERU_UPLOAD_DIR / document_id / file_name)

    for candidate in candidates:
        if candidate.exists() and candidate.is_file():
            return candidate, file_name
    return None


def delete_knowledge_document(document_id: str) -> Dict:
    """Deletes a document's metadata, all its Qdrant chunks, local files, and stale Redis cache."""
    ensure_qdrant_collections()
    client = get_qdrant()

    stored_info = get_stored_document_file(document_id)

    doc_filter = FilterSelector(
        filter=Filter(
            must=[
                FieldCondition(
                    key="document_id",
                    match=MatchValue(value=document_id),
                )
            ]
        )
    )

    client.delete(
        collection_name=COLLECTION_CHUNKS,
        points_selector=doc_filter,
        wait=True,
    )
    client.delete(
        collection_name=COLLECTION_DOCS,
        points_selector=doc_filter,
        wait=True,
    )

    mineru_doc_dir = MINERU_UPLOAD_DIR / document_id
    if mineru_doc_dir.exists() and mineru_doc_dir.is_dir():
        try:
            shutil.rmtree(mineru_doc_dir)
        except OSError as exc:
            logger.warning("Failed to remove MinerU upload dir %s: %s", mineru_doc_dir, exc)

    if stored_info:
        stored_path, _ = stored_info
        if stored_path.exists():
            try:
                stored_path.unlink(missing_ok=True)
            except OSError as exc:
                logger.warning("Failed to remove local uploaded file %s: %s", stored_path, exc)

    cache_cleared = clear_semantic_faq_cache()

    return {
        "status": "deleted",
        "document_id": document_id,
        "cache_cleared": cache_cleared,
    }
