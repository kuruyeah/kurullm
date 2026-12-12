import { useEffect, useRef, useState } from 'react';
import {
  History,
  Maximize2,
  Minimize2,
  Plus,
  Send,
  X,
} from 'lucide-react';
import { supabase } from '../SupabaseClient';
import { API_BASE_URL, normalizeBackendUrl } from '../config/api';
import '../styles/chatbot-widget.css';

const RAG_STEPS = [
  'Memahami pertanyaan Anda...',
  'Mencari informasi di dokumen akademik...',
  'Memeriksa bagian dan referensi terkait...',
  'Menyusun jawaban untuk Anda...',
];

const INITIAL_GREETING = {
  role: 'bot',
  content:
    'Halo! Saya **Asisten Chatbot ULT** Universitas Mercu Buana. Ada yang bisa saya bantu terkait layanan persuratan, sidang, atau wisuda?',
  isGreeting: true,
};

function ChatbotLogoSvg({ size = 30 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      {/* Antenna */}
      <line
        x1="18"
        y1="4.5"
        x2="18"
        y2="9"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <circle cx="18" cy="4" r="2.2" fill="#facc15" />

      {/* Robot head / chat bubble */}
      <rect
        x="6"
        y="9"
        width="24"
        height="18"
        rx="7.5"
        fill="currentColor"
        fillOpacity="0.18"
        stroke="currentColor"
        strokeWidth="2.3"
      />
      {/* Side ears */}
      <rect x="2.8" y="15" width="3" height="6" rx="1.5" fill="currentColor" />
      <rect x="30.2" y="15" width="3" height="6" rx="1.5" fill="currentColor" />

      {/* Eyes */}
      <circle cx="13.5" cy="17.2" r="2.1" fill="#ffffff" />
      <circle cx="22.5" cy="17.2" r="2.1" fill="#ffffff" />

      {/* Friendly smile */}
      <path
        d="M14 21.8C15.1 23.1 16.5 23.7 18 23.7C19.5 23.7 20.9 23.1 22 21.8"
        stroke="#facc15"
        strokeWidth="2"
        strokeLinecap="round"
      />

      {/* Chat bubble tail */}
      <path
        d="M13 27L9.5 31.2L16.5 27.6"
        fill="currentColor"
      />
    </svg>
  );
}

function WidgetStarRating({ onRate, initialRating = 0 }) {
  const [rating, setRating] = useState(initialRating);
  const [hover, setHover] = useState(0);
  const [submitted, setSubmitted] = useState(initialRating > 0);

  const handleSubmit = () => {
    if (rating > 0 && !submitted) {
      onRate(rating);
      setSubmitted(true);
    }
  };

  return (
    <div className="ult-cb-stars">
      {[1, 2, 3, 4, 5].map((starIndex) => (
        <button
          key={starIndex}
          type="button"
          className={`ult-cb-star-btn ${
            starIndex <= (hover || rating) ? 'on' : ''
          }`}
          onClick={() => {
            if (!submitted) setRating(starIndex);
          }}
          onMouseEnter={() => {
            if (!submitted) setHover(starIndex);
          }}
          onMouseLeave={() => {
            if (!submitted) setHover(rating);
          }}
          disabled={submitted}
          aria-label={`Rate ${starIndex} stars`}
        >
          ★
        </button>
      ))}
      {!submitted && rating > 0 && (
        <button
          type="button"
          className="ult-cb-rate-submit"
          onClick={handleSubmit}
        >
          Submit
        </button>
      )}
      {submitted && <span className="ult-cb-rate-done">Thank you!</span>}
    </div>
  );
}

function renderInlineMarkdown(text) {
  const tokenRegex =
    /(\[[^\]]+\]\(https?:\/\/[^\s)]+\)|\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`)/g;
  const parts = [];
  let lastIndex = 0;
  let match;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${match.index}`;

    if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (linkMatch) {
        parts.push(
          <a
            key={key}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="ult-cb-ref-link"
          >
            {renderInlineMarkdown(linkMatch[1])}
          </a>
        );
      } else {
        parts.push(token);
      }
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      parts.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code key={key} className="ult-cb-code">
          {token.slice(1, -1)}
        </code>
      );
    } else {
      parts.push(token);
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts.length > 0 ? parts : text;
}

function renderMessageLine(line, index) {
  const trimmed = line.trim();
  if (!trimmed) {
    return <div key={index} className="ult-cb-spacer" />;
  }

  const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
  if (headingMatch) {
    return (
      <h4 key={index} className="ult-cb-heading">
        {renderInlineMarkdown(headingMatch[2])}
      </h4>
    );
  }

  const numberedMatch = trimmed.match(/^(\d+\.)\s+(.*)$/);
  if (numberedMatch) {
    return (
      <div key={index} className="ult-cb-list-item numbered">
        <span className="ult-cb-list-marker">{numberedMatch[1]}</span>
        <span className="ult-cb-list-content">
          {renderInlineMarkdown(numberedMatch[2])}
        </span>
      </div>
    );
  }

  const bulletMatch = trimmed.match(/^([-•*])\s+(.*)$/);
  if (bulletMatch) {
    return (
      <div key={index} className="ult-cb-list-item bullet">
        <span className="ult-cb-list-marker">•</span>
        <span className="ult-cb-list-content">
          {renderInlineMarkdown(bulletMatch[2])}
        </span>
      </div>
    );
  }

  return (
    <p key={index} className="ult-cb-paragraph">
      {renderInlineMarkdown(line)}
    </p>
  );
}

function ChatbotWidget({ user, isOpen, onToggle, onClose }) {
  const scrollRef = useRef(null);
  const inputRef = useRef(null);

  const [messages, setMessages] = useState([INITIAL_GREETING]);
  const [input, setInput] = useState('');
  const [history, setHistory] = useState([]);
  const [currentChatId, setCurrentChatId] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadingStep, setLoadingStep] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);

  useEffect(() => {
    if (!user?.id) return;
    const loadHistory = async () => {
      const { data, error } = await supabase
        .from('chat_history')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false });

      if (!error && data) {
        setHistory(data);
      }
    };
    loadHistory();
  }, [user]);

  useEffect(() => {
    if (isOpen) {
      scrollRef.current?.scrollIntoView({ behavior: 'smooth' });
      setTimeout(() => inputRef.current?.focus(), 120);
    }
  }, [isOpen, messages, isLoading, loadingStep]);

  useEffect(() => {
    if (!isLoading) return undefined;
    const interval = setInterval(() => {
      setLoadingStep((prev) => (prev < RAG_STEPS.length - 1 ? prev + 1 : prev));
    }, 1200);
    return () => clearInterval(interval);
  }, [isLoading]);

  const loadChatSession = async (chatId) => {
    setCurrentChatId(chatId);
    const { data, error } = await supabase
      .from('chat_messages')
      .select('id, role, content, rating')
      .eq('chat_id', chatId)
      .order('created_at', { ascending: true });

    if (!error && data && data.length > 0) {
      setMessages(data);
    } else {
      setMessages([INITIAL_GREETING]);
    }
    if (!isExpanded) {
      setShowHistory(false);
    }
  };

  const handleNewChat = () => {
    setMessages([INITIAL_GREETING]);
    setCurrentChatId(null);
    if (!isExpanded) {
      setShowHistory(false);
    }
  };

  const handleSendMessage = async (e) => {
    e.preventDefault();
    if (!input.trim() || isLoading) return;

    const currentInput = input.trim();
    setMessages((prev) => [...prev, { role: 'user', content: currentInput }]);
    setInput('');
    setIsLoading(true);
    setLoadingStep(0);

    try {
      const startTime = performance.now();
      const response = await fetch(`${API_BASE_URL}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: currentInput }),
      });

      if (!response.ok) throw new Error('Network response was not ok');
      const data = await response.json();
      const endTime = performance.now();

      let botResponse = data.answer || '';
      const referencedDocs = data.referenced_docs || [];
      const responseTimeMs = Math.round(endTime - startTime);

      const fallbackKeywords = [
        'maaf',
        'tidak tahu',
        "don't know",
        'sorry',
        'cannot answer',
        'belum menemukan',
        "couldn't find",
        'cannot find',
      ];
      const lowerResponse = botResponse.toLowerCase();
      const isFallback = fallbackKeywords.some((keyword) =>
        lowerResponse.includes(keyword)
      );
      const fallbackReason = isFallback
        ? "Bot apologized or didn't know the answer"
        : null;

      if (referencedDocs.length > 0 && !isFallback) {
        botResponse += '\n\n📚 Sumber Referensi:';
        referencedDocs.forEach((doc, idx) => {
          const title = doc.title || 'Dokumen Akademik';
          const url = normalizeBackendUrl(doc.download_url || '');
          if (url) {
            botResponse += `\n${idx + 1}. [${title}](${url})`;
          } else {
            botResponse += `\n${idx + 1}. ${title}`;
          }
        });
      }

      setIsLoading(false);
      setMessages((prev) => [...prev, { role: 'bot', content: botResponse }]);

      if (!user?.id) return;

      let activeChatId = currentChatId;
      if (!activeChatId) {
        const { data: newChat } = await supabase
          .from('chat_history')
          .insert([
            {
              user_id: user.id,
              title:
                currentInput.substring(0, 30) +
                (currentInput.length > 30 ? '...' : ''),
              last_message:
                botResponse.substring(0, 50) +
                (botResponse.length > 50 ? '...' : ''),
            },
          ])
          .select()
          .single();

        if (newChat) {
          activeChatId = newChat.id;
          setCurrentChatId(activeChatId);
          setHistory((prev) => [newChat, ...prev]);
        }
      } else {
        await supabase
          .from('chat_history')
          .update({
            last_message:
              botResponse.substring(0, 50) +
              (botResponse.length > 50 ? '...' : ''),
            updated_at: new Date().toISOString(),
          })
          .eq('id', activeChatId);
      }

      if (activeChatId) {
        const { data: insertedMsg, error: insertError } = await supabase
          .from('chat_messages')
          .insert([
            { chat_id: activeChatId, role: 'user', content: currentInput },
            {
              chat_id: activeChatId,
              role: 'bot',
              content: botResponse,
              response_time_ms: responseTimeMs,
              is_fallback: isFallback,
              fallback_reason: fallbackReason,
            },
          ])
          .select();

        if (!insertError && insertedMsg && insertedMsg.length > 0) {
          const botMsgDb = insertedMsg.find((m) => m.role === 'bot');
          if (botMsgDb) {
            setMessages((prev) => {
              const updated = [...prev];
              for (let i = updated.length - 1; i >= 0; i--) {
                if (updated[i].role === 'bot' && !updated[i].id) {
                  updated[i] = { ...updated[i], id: botMsgDb.id };
                  break;
                }
              }
              return updated;
            });
          }
        }
      }
    } catch (error) {
      console.error('Error calling chatbot API:', error);
      setIsLoading(false);
      setMessages((prev) => [
        ...prev,
        {
          role: 'bot',
          content:
            `Koneksi ke server chatbot belum tersedia. Pastikan backend chatbot (\`${API_BASE_URL}\`) sedang berjalan.`,
        },
      ]);
    }
  };

  return (
    <>
      {isOpen && isExpanded && (
        <div
          className="ult-chatbot-backdrop"
          onClick={() => setIsExpanded(false)}
        />
      )}

      {isOpen && (
        <section
          className={`ult-chatbot-window ${isExpanded ? 'expanded' : ''}`}
          aria-label="Chatbot ULT"
        >
          {/* Header */}
          <header className="ult-chatbot-header">
            <div className="ult-chatbot-header-left">
              <div className="ult-chatbot-logo-badge">
                <ChatbotLogoSvg size={24} />
              </div>
              <div className="ult-chatbot-header-info">
                <h2 className="ult-chatbot-title">ULT Chatbot Assistant</h2>
                <p className="ult-chatbot-subtitle">
                  <span className="ult-chatbot-online-dot" />
                  <span>Online • Unit Layanan Terpadu</span>
                </p>
              </div>
            </div>

            <div className="ult-chatbot-header-actions">
              <button
                type="button"
                className={`ult-chatbot-icon-btn ${showHistory ? 'active' : ''}`}
                onClick={() => setShowHistory((v) => !v)}
                title="Riwayat Chat"
                aria-label="Riwayat Chat"
              >
                <History size={16} />
              </button>
              <button
                type="button"
                className="ult-chatbot-icon-btn"
                onClick={handleNewChat}
                title="Chat Baru"
                aria-label="Chat Baru"
              >
                <Plus size={16} />
              </button>
              <button
                type="button"
                className="ult-chatbot-icon-btn"
                onClick={() => setIsExpanded((v) => !v)}
                title={isExpanded ? 'Perkecil' : 'Perbesar'}
                aria-label={isExpanded ? 'Perkecil' : 'Perbesar'}
              >
                {isExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
              <button
                type="button"
                className="ult-chatbot-icon-btn"
                onClick={() => {
                  setIsExpanded(false);
                  onClose();
                }}
                title="Tutup Chatbot"
                aria-label="Tutup Chatbot"
              >
                <X size={17} />
              </button>
            </div>
          </header>

          {/* Body */}
          <div className="ult-chatbot-body-wrap">
            {showHistory && (
              <aside className="ult-chatbot-history-drawer">
                <button
                  type="button"
                  className="ult-chatbot-new-btn"
                  onClick={handleNewChat}
                >
                  <Plus size={15} />
                  <span>NEW CHAT</span>
                </button>
                <p className="ult-chatbot-history-heading">Chat History</p>
                <div className="ult-chatbot-history-list">
                  {history.length === 0 ? (
                    <p className="ult-chatbot-history-empty">
                      Belum ada riwayat chat.
                    </p>
                  ) : (
                    history.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`ult-chatbot-history-item ${
                          currentChatId === item.id ? 'active' : ''
                        }`}
                        onClick={() => loadChatSession(item.id)}
                      >
                        <span className="ult-chatbot-history-title">
                          {item.title}
                        </span>
                        <span className="ult-chatbot-history-time">
                          {item.created_at
                            ? new Date(item.created_at).toLocaleDateString()
                            : ''}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </aside>
            )}

            <div className="ult-chatbot-messages">
              {messages.map((msg, idx) => (
                <div key={idx} className={`ult-cb-row ${msg.role}`}>
                  {msg.role === 'bot' && (
                    <div className="ult-cb-bot-avatar">
                      <ChatbotLogoSvg size={18} />
                    </div>
                  )}
                  <div className="ult-cb-msg-wrap">
                    <div className="ult-cb-bubble">
                      {msg.content
                        .split('\n')
                        .map((line, lineIdx) => renderMessageLine(line, lineIdx))}
                    </div>

                    {msg.role === 'bot' && !msg.isGreeting && (
                      <div className="ult-cb-feedback">
                        <span className="ult-cb-feedback-label">
                          How helpful was this?
                        </span>
                        <WidgetStarRating
                          initialRating={msg.rating || 0}
                          onRate={async (rating) => {
                            if (msg.id) {
                              await supabase
                                .from('chat_messages')
                                .update({ rating })
                                .eq('id', msg.id);
                            }
                          }}
                        />
                      </div>
                    )}
                  </div>
                </div>
              ))}

              {isLoading && (
                <div className="ult-cb-row bot">
                  <div className="ult-cb-bot-avatar pulse">
                    <ChatbotLogoSvg size={18} />
                  </div>
                  <div className="ult-cb-msg-wrap">
                    <div className="ult-cb-bubble ult-cb-processing">
                      <div className="ult-cb-proc-header">
                        <span className="ult-cb-spinner" />
                        <span className="ult-cb-proc-title">
                          {RAG_STEPS[loadingStep]}
                        </span>
                      </div>
                      <div className="ult-cb-proc-steps">
                        {RAG_STEPS.map((stepText, sIdx) => {
                          const status =
                            sIdx < loadingStep
                              ? 'done'
                              : sIdx === loadingStep
                              ? 'active'
                              : 'pending';
                          return (
                            <div
                              key={sIdx}
                              className={`ult-cb-proc-step ${status}`}
                            >
                              <span>
                                {status === 'done'
                                  ? '✓'
                                  : status === 'active'
                                  ? '●'
                                  : '○'}
                              </span>
                              <span>{stepText}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <div ref={scrollRef} />
            </div>
          </div>

          {/* Input Footer */}
          <footer className="ult-chatbot-footer">
            <form className="ult-chatbot-form" onSubmit={handleSendMessage}>
              <input
                ref={inputRef}
                type="text"
                className="ult-chatbot-input"
                placeholder={
                  isLoading
                    ? 'Chatbot sedang memproses jawaban...'
                    : 'Ketik pertanyaan Anda di sini...'
                }
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={isLoading}
              />
              <button
                type="submit"
                className="ult-chatbot-send-btn"
                disabled={isLoading || !input.trim()}
                aria-label="Kirim pesan"
              >
                <Send size={17} />
              </button>
            </form>
          </footer>
        </section>
      )}

      {/* BOTTOM-RIGHT FLOATING CHATBOT LOGO BUTTON */}
      <div className="ult-chatbot-fab-wrap">
        {!isOpen && (
          <span className="ult-chatbot-fab-tooltip">Tanya Chatbot ULT</span>
        )}
        <button
          type="button"
          className="ult-chatbot-fab"
          onClick={onToggle}
          aria-label={isOpen ? 'Tutup Chatbot' : 'Buka Chatbot ULT'}
          title={isOpen ? 'Tutup Chatbot' : 'Buka Chatbot ULT'}
        >
          {isOpen ? <X size={26} /> : <ChatbotLogoSvg size={32} />}
          {!isOpen && <span className="ult-chatbot-fab-status" />}
        </button>
      </div>
    </>
  );
}

export default ChatbotWidget;
