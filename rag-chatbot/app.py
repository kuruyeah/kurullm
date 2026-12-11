import asyncio
import logging
from typing import Optional, Union

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from rag_qdrantpt2 import run_rag
from services.telegram_service import (
    activate_conversation,
    add_message,
    create_conversation,
    deactivate_all_conversations,
    ensure_active_conversation,
    get_conversations,
    update_conversation_title,
    update_rating,
)

load_dotenv()

logging.basicConfig(
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    level=logging.INFO,
)
logger = logging.getLogger(__name__)

app = FastAPI(title="Kurubot Academic Web AI")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ============================================================
# SCHEMAS
# ============================================================

class ChatRequest(BaseModel):
    user_id: Union[int, str] = 9000000001
    question: str
    conversation_id: Optional[str] = None


class RatingRequest(BaseModel):
    message_id: str
    rating: int  # 1 = suka, 0 = tidak suka


class NewConversationRequest(BaseModel):
    user_id: Union[int, str] = 9000000001


class SelectConversationRequest(BaseModel):
    user_id: Union[int, str] = 9000000001
    conversation_id: str


# ============================================================
# ROUTES
# ============================================================

@app.get("/")
async def serve_ui():
    return FileResponse("index.html")


@app.get("/api/conversations")
async def list_conversations(user_id: str = "web_guest"):
    try:
        convs = await asyncio.to_thread(get_conversations, user_id)
        return {"conversations": convs or []}
    except Exception as e:
        logger.exception("Error list_conversations")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/conversations/new")
async def new_conversation(req: NewConversationRequest):
    try:
        await asyncio.to_thread(deactivate_all_conversations, req.user_id)
        conv = await asyncio.to_thread(create_conversation, req.user_id)
        return {"conversation": conv}
    except Exception as e:
        logger.exception("Error new_conversation")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/conversations/open")
async def open_conversation(req: SelectConversationRequest):
    try:
        await asyncio.to_thread(activate_conversation, req.user_id, req.conversation_id)
        return {"status": "ok", "conversation_id": req.conversation_id}
    except Exception as e:
        logger.exception("Error open_conversation")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/chat")
async def chat_endpoint(req: ChatRequest):
    question = req.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Pertanyaan tidak boleh kosong.")

    logger.info("Web question from %s: %s", req.user_id, question)

    try:
        conversation = await asyncio.to_thread(
            ensure_active_conversation,
            req.user_id,
            req.user_id,
            req.user_id,
            "Web User",
        )
        if not conversation:
            conversation = await asyncio.to_thread(create_conversation, req.user_id)

        conversation_id = req.conversation_id or conversation.get("id")

        await asyncio.to_thread(add_message, conversation_id, "user", question)

        current_title = conversation.get("title") or ""
        if not current_title or current_title.lower() == "new chat":
            await asyncio.to_thread(update_conversation_title, conversation_id, question[:60])

        result = await asyncio.to_thread(run_rag, question)

        answer = result.get("answer", "Maaf, saya belum dapat menemukan jawaban.")
        referenced_docs = result.get("referenced_docs", [])

        formatted_answer = answer
        if referenced_docs:
            formatted_answer += "\n\n**Sumber Referensi:**"
            for idx, doc in enumerate(referenced_docs, 1):
                title = doc.get("title", "Dokumen Akademik")
                url = doc.get("download_url", "")
                if url:
                    formatted_answer += f"\n{idx}. [{title}]({url})"
                else:
                    formatted_answer += f"\n{idx}. {title}"

        saved_msg = await asyncio.to_thread(
            add_message,
            conversation_id,
            "assistant",
            formatted_answer,
        )

        message_id = None
        if isinstance(saved_msg, dict):
            message_id = saved_msg.get("id") or saved_msg.get("message_id")

        return {
            "conversation_id": conversation_id,
            "message_id": str(message_id) if message_id else None,
            "answer": answer,
            "referenced_docs": referenced_docs,
        }
    except Exception as e:
        logger.exception("Error chat_endpoint")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/rating")
async def rating_endpoint(req: RatingRequest):
    try:
        await asyncio.to_thread(update_rating, req.message_id, req.rating)
        return {"status": "ok"}
    except Exception as e:
        logger.exception("Error rating_endpoint")
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/debug")
async def debug_endpoint(q: str):
    if not q.strip():
        raise HTTPException(status_code=400, detail="Parameter q wajib diisi.")
    try:
        result = await asyncio.to_thread(run_rag, q.strip())
        return {
            "question": q,
            "rewritten_query": result.get("rewritten_query", "-"),
            "result_count": result.get("result_count", 0),
            "matches": result.get("matches", [])[:5],
        }
    except Exception as e:
        logger.exception("Error debug_endpoint")
        raise HTTPException(status_code=500, detail=str(e))