import asyncio
import logging
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

# Import pipeline RAG Anda
from rag_qdrantpt2 import run_rag

logging.basicConfig(
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    level=logging.INFO,
)
logger = logging.getLogger(__name__)

app = FastAPI(title="Kurubot Web RAG API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

STATIC_INDEX = Path(__file__).parent / "static" / "index.html"


class ChatRequest(BaseModel):
    question: str
    mode: str = "AUTO"


def compute_confidence(top_score: float) -> tuple[str, str]:
    """Mengklasifikasikan Cosine Similarity Score menjadi level keyakinan."""
    if top_score >= 0.78:
        return "HIGH", "Tinggi (Sangat Relevan)"
    elif top_score >= 0.65:
        return "MEDIUM", "Sedang (Cukup Relevan)"
    return "LOW", "Rendah (Kurang Relevan)"


def build_next_moves(referenced_docs: list) -> list[str]:
    """Saran pertanyaan lanjutan (Suggest Next Move) untuk tombol di UI."""
    if not referenced_docs:
        return [
            "Di mana melihat daftar dosen pembimbing TA?",
            "Bagaimana cara mendaftar akun Web ULT?",
            "Apa saja syarat pendaftaran sidang proposal?",
        ]
    return [
        "Bagaimana prosedur langkah selanjutnya dari dokumen ini?",
        "Apakah ada syarat berkas PDF yang wajib dilampirkan?",
        "Tampilkan ringkasan poin penting dokumen ini",
    ]


@app.get("/")
async def serve_ui():
    if not STATIC_INDEX.exists():
        raise HTTPException(
            status_code=404,
            detail="File static/index.html belum ditemukan. Simpan HTML dari Studio ke static/index.html.",
        )
    return FileResponse(STATIC_INDEX)


@app.post("/api/chat")
async def chat_endpoint(payload: ChatRequest):
    question = payload.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Pertanyaan tidak boleh kosong.")

    try:
        # Jalankan run_rag di thread terpisah agar tidak memblokir event loop FastAPI
        result = await asyncio.to_thread(run_rag, question)

        matches = result.get("matches", [])
        referenced_docs = result.get("referenced_docs", [])
        top_score = float(matches[0]["score"]) if matches else 0.0
        confidence_level, confidence_label = compute_confidence(top_score)

        return {
            "strategy": payload.mode if payload.mode != "AUTO" else "DENSE",
            "rewrittenQuery": result.get("rewritten_query", question),
            "topScore": top_score,
            "confidenceLevel": confidence_level,
            "confidenceLabel": confidence_label,
            "answer": result.get("answer", "Maaf, saya belum dapat menemukan jawaban."),
            "matches": matches,
            "referencedDocs": referenced_docs,
            "nextMoves": build_next_moves(referenced_docs),
        }

    except Exception as e:
        logger.exception("Error pada /api/chat")
        raise HTTPException(status_code=500, detail=str(e))
