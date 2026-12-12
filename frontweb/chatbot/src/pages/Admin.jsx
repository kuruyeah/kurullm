import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import { supabase } from "../SupabaseClient";
import { API_BASE_URL, normalizeBackendUrl } from "../config/api";
import { useModal } from "../components/ModalContext";
import RedisCacheDashboard from "../components/RedisCacheDashboard";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Legend,
} from "recharts";
import {
  Users,
  MessageSquare,
  Clock,
  Star,
  LogOut,
  UploadCloud,
  FileText,
  CheckCircle2,
  Trash2,
  RefreshCw,
  ExternalLink,
  LayoutDashboard,
  Database,
  BookOpen,
  Zap,
  ArrowRight,
  Shield,
} from "lucide-react";

import "../styles/admin.css";

const COLORS = ["#10b981", "#3b82f6", "#f59e0b", "#ef4444"];

const KNOWLEDGE_CATEGORIES = [
  { id: "CAT_REGULASI", label: "Peraturan Akademik" },
  { id: "CAT_PANDUAN", label: "Panduan ULT" },
  { id: "CAT_PERSURATAN", label: "Layanan Persuratan" },
  { id: "CAT_SIDANG", label: "Layanan Sidang" },
  { id: "CAT_WISUDA", label: "Layanan Wisuda" },
  { id: "CAT_UMUM", label: "Informasi Umum" },
];

const SECTION_META = {
  analytics: {
    title: "Analytics Overview",
    subtitle: "Monitor chatbot engagement, response quality, and user satisfaction.",
  },
  cache: {
    title: "Redis & Semantic Cache",
    subtitle:
      "Control vector index algorithms, similarity thresholds, TTL policies, and live cached entries.",
  },
  knowledge: {
    title: "Knowledge Base",
    subtitle: "Upload academic documents and manage indexed chunks in Qdrant.",
  },
};

function AdminPage() {
  const navigate = useNavigate();
  const { showConfirm, showAlert } = useModal();
  const fileInputRef = useRef(null);

  // Active dashboard view: 'analytics' | 'cache' | 'knowledge'
  const [activeTab, setActiveTab] = useState("analytics");

  // Lightweight Redis status for sidebar badge & Overview summary banner
  const [cacheSummary, setCacheSummary] = useState({
    connected: false,
    numDocs: 0,
    cacheEnabled: true,
    hitRatePct: 0,
  });

  // Knowledge Base state
  const [file, setFile] = useState(null);
  const [docTitle, setDocTitle] = useState("");
  const [docCategory, setDocCategory] = useState("CAT_REGULASI");
  const [docDownloadUrl, setDocDownloadUrl] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [knowledgeDocs, setKnowledgeDocs] = useState([]);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [deletingDocId, setDeletingDocId] = useState(null);
  const [docsError, setDocsError] = useState("");

  // Analytics state
  const [platformFilter, setPlatformFilter] = useState("all"); // 'all', 'web', 'telegram'
  const [rawData, setRawData] = useState({
    webSessions: [],
    webMessages: [],
    tgSessions: [],
    tgMessages: [],
  });

  const fetchCacheSummary = useCallback(async () => {
    try {
      const res = await axios.get(`${API_BASE_URL}/cache/stats`, {
        timeout: 6000,
      });
      const data = res.data || {};
      setCacheSummary({
        connected: Boolean(data.connected),
        numDocs: data.index?.num_docs ?? 0,
        cacheEnabled: data.config?.cache_enabled ?? true,
        hitRatePct: data.telemetry?.hit_rate_pct ?? 0,
      });
    } catch {
      setCacheSummary((prev) => ({ ...prev, connected: false }));
    }
  }, []);

  const fetchKnowledgeDocuments = useCallback(async ({ silent = false } = {}) => {
    if (!silent) {
      setLoadingDocs(true);
      setDocsError("");
    }
    try {
      const res = await axios.get(`${API_BASE_URL}/knowledge/documents`, {
        timeout: 10000,
      });
      setKnowledgeDocs(res.data?.documents || []);
      setDocsError("");
    } catch (err) {
      console.error("Failed to fetch knowledge documents:", err);
      setDocsError(
        err.response?.data?.detail ||
          `Backend knowledge API (${API_BASE_URL}) tidak dapat dijangkau.`
      );
    } finally {
      setLoadingDocs(false);
    }
  }, []);

  const fetchDashboardData = useCallback(async () => {
    try {
      const [
        { data: historyData },
        { data: messagesData },
        { data: tgHistoryData },
        { data: tgMessagesData },
      ] = await Promise.all([
        supabase.from("chat_history").select("*"),
        supabase.from("chat_messages").select("*"),
        supabase.from("telegram_conversations").select("*"),
        supabase.from("telegram_messages").select("*"),
      ]);

      setRawData({
        webSessions: historyData || [],
        webMessages: messagesData || [],
        tgSessions: tgHistoryData || [],
        tgMessages: tgMessagesData || [],
      });
    } catch (err) {
      console.error("Error fetching dashboard data:", err);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const init = async () => {
      if (!active) return;
      await Promise.all([
        fetchDashboardData(),
        fetchKnowledgeDocuments({ silent: true }),
        fetchCacheSummary(),
      ]);
    };
    init();
    return () => {
      active = false;
    };
  }, [fetchDashboardData, fetchKnowledgeDocuments, fetchCacheSummary]);

  const { metrics, chartData, csatData, failedQuestions } = useMemo(() => {
    const getStats = (sessions, messages, userIdField, platform) => {
      const unique = new Set();
      let totalDur = 0;
      let durCount = 0;
      sessions.forEach((s) => {
        if (s[userIdField]) unique.add(s[userIdField]);
        if (s.updated_at && s.created_at) {
          const ms = new Date(s.updated_at) - new Date(s.created_at);
          if (ms > 0 && ms < 86400000) {
            totalDur += ms;
            durCount++;
          }
        }
      });
      const avgMs = durCount > 0 ? totalDur / durCount : 0;
      let durStr = "0s";
      if (avgMs > 0) {
        const h = Math.floor(avgMs / 3600000);
        const m = Math.floor((avgMs % 3600000) / 60000);
        const s = Math.floor((avgMs % 60000) / 1000);
        if (h > 0) durStr = `${h}h ${m}m`;
        else if (m > 0) durStr = `${m}m ${s}s`;
        else durStr = `${s}s`;
      }
      let rCount = 0;
      let rTotal = 0;
      messages.forEach((m) => {
        if (m.role !== "user") {
          let normalizedRating = m.rating;
          if (
            platform === "telegram" &&
            m.rating !== null &&
            m.rating !== undefined
          ) {
            normalizedRating = m.rating === 1 ? 5 : 3;
          }
          if (normalizedRating > 0) {
            rTotal += normalizedRating;
            rCount++;
          }
        }
      });
      return {
        sessions: sessions.length,
        users: unique.size,
        duration: durStr,
        csat: rCount > 0 ? (rTotal / rCount).toFixed(1) : "0.0",
      };
    };

    const webStats = getStats(
      rawData.webSessions,
      rawData.webMessages,
      "user_id",
      "web"
    );
    const tgStats = getStats(
      rawData.tgSessions,
      rawData.tgMessages,
      "telegram_id",
      "telegram"
    );

    let activeSessions = [];
    let activeMessages = [];

    if (platformFilter === "all" || platformFilter === "web") {
      activeSessions = [
        ...activeSessions,
        ...rawData.webSessions.map((s) => ({ ...s, platform_user_id: s.user_id })),
      ];
      activeMessages = [
        ...activeMessages,
        ...rawData.webMessages.map((m) => ({ ...m, platform: "web" })),
      ];
    }
    if (platformFilter === "all" || platformFilter === "telegram") {
      activeSessions = [
        ...activeSessions,
        ...rawData.tgSessions.map((s) => ({
          ...s,
          platform_user_id: s.telegram_id,
        })),
      ];
      activeMessages = [
        ...activeMessages,
        ...rawData.tgMessages.map((m) => ({ ...m, platform: "telegram" })),
      ];
    }

    let totalSessions = 0;
    const uniqueUsers = new Set();
    let totalDurationMs = 0;
    let sessionsWithDuration = 0;

    if (activeSessions.length > 0) {
      totalSessions = activeSessions.length;
      activeSessions.forEach((session) => {
        if (session.platform_user_id) uniqueUsers.add(session.platform_user_id);

        if (session.updated_at && session.created_at) {
          const start = new Date(session.created_at);
          const end = new Date(session.updated_at);
          const durationMs = end - start;

          if (durationMs > 0 && durationMs < 86400000) {
            totalDurationMs += durationMs;
            sessionsWithDuration++;
          }
        }
      });
    }

    const activeUsers = uniqueUsers.size;
    const avgDurationMs =
      sessionsWithDuration > 0 ? totalDurationMs / sessionsWithDuration : 0;

    let formattedDuration = "0s";
    if (avgDurationMs > 0) {
      const hours = Math.floor(avgDurationMs / 3600000);
      const minutes = Math.floor((avgDurationMs % 3600000) / 60000);
      const seconds = Math.floor((avgDurationMs % 60000) / 1000);

      if (hours > 0) formattedDuration = `${hours}h ${minutes}m`;
      else if (minutes > 0) formattedDuration = `${minutes}m ${seconds}s`;
      else formattedDuration = `${seconds}s`;
    }

    let totalRatings = 0;
    let ratingCount = 0;
    let fallbacks = 0;
    let handovers = 0;
    let totalResponseTime = 0;
    let botMessagesCount = 0;

    const hourCounts = Array(24).fill(0);
    const csatDistribution = {
      "Very Satisfied": 0,
      Satisfied: 0,
      Neutral: 0,
      Dissatisfied: 0,
      "Very Dissatisfied": 0,
    };
    const failedQMap = {};

    if (activeMessages.length > 0) {
      activeMessages.forEach((msg) => {
        const hour = new Date(msg.created_at).getHours();
        hourCounts[hour]++;

        if (msg.role !== "user") {
          botMessagesCount++;
          if (msg.is_fallback) {
            fallbacks++;
            const reason = msg.fallback_reason || "Out of domain";
            if (failedQMap[reason]) {
              failedQMap[reason].frequency++;
            } else {
              failedQMap[reason] = {
                question: "Failed Query (View logs)",
                frequency: 1,
                reason,
              };
            }
          }
          if (msg.is_handover) handovers++;
          if (msg.response_time_ms) totalResponseTime += msg.response_time_ms;

          let normalizedRating = msg.rating;
          if (
            msg.platform === "telegram" &&
            msg.rating !== null &&
            msg.rating !== undefined
          ) {
            normalizedRating = msg.rating === 1 ? 5 : 3;
          }

          if (normalizedRating > 0) {
            totalRatings += normalizedRating;
            ratingCount++;

            if (normalizedRating === 5) csatDistribution["Very Satisfied"]++;
            else if (normalizedRating === 4) csatDistribution.Satisfied++;
            else if (normalizedRating === 3) csatDistribution.Neutral++;
            else if (normalizedRating === 2) csatDistribution.Dissatisfied++;
            else if (normalizedRating === 1) csatDistribution["Very Dissatisfied"]++;
          }
        }
      });
    }

    const csatScore =
      ratingCount > 0 ? (totalRatings / ratingCount).toFixed(1) : "0.0";
    const fallbackRate =
      botMessagesCount > 0
        ? Math.round((fallbacks / botMessagesCount) * 100)
        : 0;
    const handoverRate =
      botMessagesCount > 0
        ? Math.round((handovers / botMessagesCount) * 100)
        : 0;
    const avgResponseTime =
      botMessagesCount > 0
        ? Math.round(totalResponseTime / botMessagesCount)
        : 0;

    const formattedChartData = hourCounts.map((count, index) => ({
      time: `${index.toString().padStart(2, "0")}:00`,
      volume: count,
    }));

    const formattedCsatData = [
      { name: "Very Satisfied", value: csatDistribution["Very Satisfied"] },
      { name: "Satisfied", value: csatDistribution.Satisfied },
      { name: "Neutral", value: csatDistribution.Neutral },
      {
        name: "Dissatisfied",
        value:
          csatDistribution.Dissatisfied + csatDistribution["Very Dissatisfied"],
      },
    ].filter((item) => item.value > 0);

    if (formattedCsatData.length === 0) {
      formattedCsatData.push({ name: "No Data", value: 1 });
    }

    const formattedFailedQuestions = Object.values(failedQMap)
      .sort((a, b) => b.frequency - a.frequency)
      .slice(0, 5);

    return {
      metrics: {
        totalSessions,
        activeUsers,
        avgDuration: formattedDuration,
        csatScore,
        fallbackRate,
        handoverRate,
        avgResponseTime,
        breakdown: { web: webStats, telegram: tgStats },
      },
      chartData: formattedChartData,
      csatData: formattedCsatData,
      failedQuestions: formattedFailedQuestions,
    };
  }, [rawData, platformFilter]);

  const handleLogout = async () => {
    const confirmed = await showConfirm("Are you sure you want to log out?", {
      title: "Log Out",
      confirmText: "Log Out",
      cancelText: "Cancel",
      variant: "danger",
    });
    if (confirmed) {
      await supabase.auth.signOut();
      localStorage.removeItem("userRole");
      navigate("/");
    }
  };

  const handleSelectFile = (selectedFile) => {
    if (!selectedFile) return;
    setFile(selectedFile);
    const inferredTitle = selectedFile.name
      .replace(/\.[^/.]+$/, "")
      .replace(/[_-]+/g, " ")
      .trim();
    setDocTitle(inferredTitle);
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    const dropped = e.dataTransfer?.files?.[0];
    if (dropped) {
      handleSelectFile(dropped);
    }
  };

  const handleFileUpload = async () => {
    if (!file) {
      await showAlert("Please choose a file first.", {
        title: "No File Selected",
        variant: "warning",
      });
      return;
    }
    setUploading(true);
    const formData = new FormData();
    formData.append("file", file);
    if (docTitle.trim()) formData.append("title", docTitle.trim());
    formData.append("category_id", docCategory);
    if (docDownloadUrl.trim())
      formData.append("download_url", docDownloadUrl.trim());

    try {
      const res = await axios.post(`${API_BASE_URL}/upload`, formData, {
        headers: { "Content-Type": "multipart/form-data" },
        timeout: 180000,
      });
      const data = res.data || {};
      const isProcessing = data.status === "processing";
      await showAlert(
        isProcessing
          ? `${data.message || "PDF diterima dan sedang diproses dengan MinerU di background."}\n\nID: ${data.document_id || "-"}\nStatus: processing (klik Refresh untuk memantau hasil)`
          : `${data.message || "Document uploaded & embedded successfully!"}\n\nID: ${data.document_id || "-"}\nChunks: ${data.chunks_created ?? "-"} | Pages: ${data.pages_processed ?? "-"}`,
        {
          title: isProcessing ? "Processing in Background" : "Upload Complete",
          variant: isProcessing ? "info" : "success",
        }
      );
      setFile(null);
      setDocTitle("");
      setDocDownloadUrl("");
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      await fetchKnowledgeDocuments();
    } catch (err) {
      console.error("Upload Error:", err);
      const detail =
        err.response?.data?.detail ||
        (err.code === "ERR_NETWORK"
          ? `Tidak dapat terhubung ke backend (${API_BASE_URL}). Pastikan FastAPI server & Qdrant sedang berjalan.`
          : err.message || "Error during file upload.");
      await showAlert(detail, {
        title: "Upload Failed",
        variant: "danger",
      });
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteDocument = async (doc) => {
    const confirmed = await showConfirm(
      `Hapus dokumen "${doc.title}" (${doc.document_id}) beserta seluruh chunks-nya dari Qdrant?`,
      {
        title: "Delete Knowledge Document",
        confirmText: "Delete",
        cancelText: "Cancel",
        variant: "danger",
      }
    );
    if (!confirmed) return;

    setDeletingDocId(doc.document_id);
    try {
      await axios.delete(
        `${API_BASE_URL}/knowledge/documents/${encodeURIComponent(doc.document_id)}`
      );
      await fetchKnowledgeDocuments();
      await showAlert(
        `Dokumen "${doc.title}" berhasil dihapus dari Knowledge Base.`,
        {
          title: "Document Deleted",
          variant: "success",
        }
      );
    } catch (err) {
      console.error("Delete document error:", err);
      await showAlert(
        err.response?.data?.detail ||
          "Gagal menghapus dokumen dari Knowledge Base.",
        {
          title: "Delete Failed",
          variant: "danger",
        }
      );
    } finally {
      setDeletingDocId(null);
    }
  };

  const currentSection = SECTION_META[activeTab] || SECTION_META.analytics;

  return (
    <div className="admin-layout">
      {/* Left Admin Sidebar Navigation */}
      <aside className="admin-sidebar">
        <div className="admin-brand">
          <div className="admin-brand-mark">
            <Shield size={20} />
          </div>
          <div>
            <h2>ULT Admin</h2>
            <p>DoW Gateway Console</p>
          </div>
        </div>

        <nav className="admin-nav" aria-label="Admin sections">
          <div className="admin-nav-group-label">WORKSPACE</div>

          <button
            type="button"
            className={`admin-nav-item ${activeTab === "analytics" ? "active" : ""}`}
            onClick={() => setActiveTab("analytics")}
          >
            <LayoutDashboard size={18} />
            <span>Analytics Overview</span>
          </button>

          <button
            type="button"
            className={`admin-nav-item ${activeTab === "cache" ? "active" : ""}`}
            onClick={() => setActiveTab("cache")}
          >
            <Database size={18} />
            <span>Redis &amp; Semantic Cache</span>
            <span className="admin-nav-badges">
              <span
                className={`admin-status-dot ${cacheSummary.connected ? "online" : "offline"}`}
                title={cacheSummary.connected ? "Redis Online" : "Redis Offline"}
              />
              <span className="admin-nav-count">{cacheSummary.numDocs}</span>
            </span>
          </button>

          <button
            type="button"
            className={`admin-nav-item ${activeTab === "knowledge" ? "active" : ""}`}
            onClick={() => setActiveTab("knowledge")}
          >
            <BookOpen size={18} />
            <span>Knowledge Base</span>
            <span className="admin-nav-count">{knowledgeDocs.length}</span>
          </button>
        </nav>

        <div className="admin-sidebar-footer">
          <div className="admin-gateway-card">
            <div className="admin-gateway-row">
              <span>Semantic Cache</span>
              <span
                className={`admin-gateway-state ${
                  !cacheSummary.connected
                    ? "offline"
                    : cacheSummary.cacheEnabled
                    ? "online"
                    : "paused"
                }`}
              >
                {!cacheSummary.connected
                  ? "Offline"
                  : cacheSummary.cacheEnabled
                  ? "Active"
                  : "Bypassed"}
              </span>
            </div>
            <div className="admin-gateway-meta">
              Hit rate: <strong>{cacheSummary.hitRatePct}%</strong> ·{" "}
              {cacheSummary.numDocs} vectors
            </div>
          </div>

          <div className="admin-profile-card">
            <div className="admin-avatar">AD</div>
            <div className="admin-info">
              <h3>Administrator</h3>
              <p>System Admin</p>
            </div>
            <button
              type="button"
              className="btn-logout-icon"
              onClick={handleLogout}
              title="Log Out"
              aria-label="Log Out"
            >
              <LogOut size={17} />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="admin-main">
        {/* Top Header */}
        <header className="admin-header">
          <div className="header-title">
            <h1>{currentSection.title}</h1>
            <p>{currentSection.subtitle}</p>
          </div>

          <div className="header-actions">
            {activeTab === "analytics" && (
              <div className="platform-toggle inline">
                <button
                  type="button"
                  className={`toggle-btn ${platformFilter === "all" ? "active" : ""}`}
                  onClick={() => setPlatformFilter("all")}
                >
                  All Platforms
                </button>
                <button
                  type="button"
                  className={`toggle-btn ${platformFilter === "web" ? "active" : ""}`}
                  onClick={() => setPlatformFilter("web")}
                >
                  Web Chat
                </button>
                <button
                  type="button"
                  className={`toggle-btn ${platformFilter === "telegram" ? "active" : ""}`}
                  onClick={() => setPlatformFilter("telegram")}
                >
                  Telegram
                </button>
              </div>
            )}

            <button className="btn-logout mobile-logout" onClick={handleLogout}>
              <LogOut size={16} /> Logout
            </button>
          </div>
        </header>

        {/* Mobile / Tablet Section Switcher */}
        <div className="admin-mobile-tabs">
          <button
            type="button"
            className={`admin-mobile-tab ${activeTab === "analytics" ? "active" : ""}`}
            onClick={() => setActiveTab("analytics")}
          >
            <LayoutDashboard size={15} /> Analytics
          </button>
          <button
            type="button"
            className={`admin-mobile-tab ${activeTab === "cache" ? "active" : ""}`}
            onClick={() => setActiveTab("cache")}
          >
            <Database size={15} /> Redis Cache ({cacheSummary.numDocs})
          </button>
          <button
            type="button"
            className={`admin-mobile-tab ${activeTab === "knowledge" ? "active" : ""}`}
            onClick={() => setActiveTab("knowledge")}
          >
            <BookOpen size={15} /> Knowledge ({knowledgeDocs.length})
          </button>
        </div>

        {/* ============================================================
            VIEW 1: ANALYTICS OVERVIEW
           ============================================================ */}
        {activeTab === "analytics" && (
          <>
            {/* Quick Semantic Cache Status Banner */}
            <div
              className="admin-cache-banner"
              onClick={() => setActiveTab("cache")}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setActiveTab("cache");
                }
              }}
            >
              <div className="admin-cache-banner-left">
                <div
                  className={`admin-cache-banner-icon ${
                    cacheSummary.connected ? "online" : "offline"
                  }`}
                >
                  <Zap size={18} />
                </div>
                <div>
                  <div className="admin-cache-banner-title">
                    <strong>Redis Semantic Cache Defense</strong>
                    <span
                      className={`admin-gateway-state ${
                        !cacheSummary.connected
                          ? "offline"
                          : cacheSummary.cacheEnabled
                          ? "online"
                          : "paused"
                      }`}
                    >
                      {!cacheSummary.connected
                        ? "Disconnected"
                        : cacheSummary.cacheEnabled
                        ? "Active"
                        : "Bypassed"}
                    </span>
                  </div>
                  <p>
                    {cacheSummary.numDocs} cached vectors · {cacheSummary.hitRatePct}% hit
                    rate — open the Redis dashboard to tune thresholds, HNSW/FLAT index, or
                    inspect entries.
                  </p>
                </div>
              </div>
              <span className="admin-cache-banner-cta">
                Open Cache Control <ArrowRight size={15} />
              </span>
            </div>

            {metrics.totalSessions === 0 && (
              <div className="admin-warning-box">
                <strong>No Data Found:</strong> Your Supabase tables are either
                completely empty for this platform, or Row Level Security (RLS) is
                blocking the admin from reading the data. Send a test message in the
                chatbot first, and if it still doesn&apos;t show up, check your
                Supabase RLS policies.
              </div>
            )}

            {/* Executive Overview KPIs */}
            <div className="metrics-grid">
              <div className="metric-card">
                <div className="metric-header">
                  <h3 className="metric-title">Total Sessions</h3>
                  <div className="metric-icon-wrapper blue">
                    <MessageSquare size={20} />
                  </div>
                </div>
                <p className="metric-value">{metrics.totalSessions}</p>
                {platformFilter === "all" && metrics.breakdown ? (
                  <div className="platform-breakdown">
                    <span>Web: {metrics.breakdown.web.sessions}</span>
                    <span>Telegram: {metrics.breakdown.telegram.sessions}</span>
                  </div>
                ) : (
                  <div className="metric-badge positive">Selected platform</div>
                )}
              </div>

              <div className="metric-card">
                <div className="metric-header">
                  <h3 className="metric-title">Active Users</h3>
                  <div className="metric-icon-wrapper green">
                    <Users size={20} />
                  </div>
                </div>
                <p className="metric-value">{metrics.activeUsers}</p>
                {platformFilter === "all" && metrics.breakdown ? (
                  <div className="platform-breakdown">
                    <span>Web: {metrics.breakdown.web.users}</span>
                    <span>Telegram: {metrics.breakdown.telegram.users}</span>
                  </div>
                ) : (
                  <div className="metric-badge neutral">Unique users</div>
                )}
              </div>

              <div className="metric-card">
                <div className="metric-header">
                  <h3 className="metric-title">Average Duration</h3>
                  <div className="metric-icon-wrapper purple">
                    <Clock size={20} />
                  </div>
                </div>
                <p className="metric-value">{metrics.avgDuration}</p>
                {platformFilter === "all" && metrics.breakdown ? (
                  <div className="platform-breakdown">
                    <span>Web: {metrics.breakdown.web.duration}</span>
                    <span>Telegram: {metrics.breakdown.telegram.duration}</span>
                  </div>
                ) : (
                  <div className="metric-badge neutral">Per session</div>
                )}
              </div>

              <div className="metric-card">
                <div className="metric-header">
                  <h3 className="metric-title">CSAT Score</h3>
                  <div className="metric-icon-wrapper orange">
                    <Star size={20} />
                  </div>
                </div>
                <p className="metric-value">{metrics.csatScore}</p>
                {platformFilter === "all" && metrics.breakdown ? (
                  <div className="platform-breakdown">
                    <span>Web: {metrics.breakdown.web.csat}</span>
                    <span>Telegram: {metrics.breakdown.telegram.csat}</span>
                  </div>
                ) : (
                  <div className="metric-badge positive">Average rating</div>
                )}
              </div>
            </div>

            {/* Main Analytics & Bot Quality */}
            <div className="charts-grid">
              <div className="chart-card">
                <div className="chart-header">
                  <h3>Peak Activity Time</h3>
                  <p>Chat volume distribution by hour</p>
                </div>
                <div className="area-chart-wrapper">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart
                      data={chartData}
                      margin={{ top: 10, right: 30, left: 0, bottom: 0 }}
                    >
                      <defs>
                        <linearGradient
                          id="colorVolume"
                          x1="0"
                          y1="0"
                          x2="0"
                          y2="1"
                        >
                          <stop
                            offset="5%"
                            stopColor="#3b82f6"
                            stopOpacity={0.3}
                          />
                          <stop
                            offset="95%"
                            stopColor="#3b82f6"
                            stopOpacity={0}
                          />
                        </linearGradient>
                      </defs>
                      <XAxis
                        dataKey="time"
                        axisLine={false}
                        tickLine={false}
                        tick={{ fill: "#64748b", fontSize: 12 }}
                        dy={10}
                      />
                      <YAxis
                        axisLine={false}
                        tickLine={false}
                        tick={{ fill: "#64748b", fontSize: 12 }}
                      />
                      <CartesianGrid
                        strokeDasharray="3 3"
                        vertical={false}
                        stroke="#e2e8f0"
                      />
                      <RechartsTooltip
                        contentStyle={{
                          borderRadius: "8px",
                          border: "none",
                          boxShadow: "0 4px 6px -1px rgb(0 0 0 / 0.1)",
                        }}
                      />
                      <Area
                        type="monotone"
                        dataKey="volume"
                        stroke="#3b82f6"
                        strokeWidth={3}
                        fillOpacity={1}
                        fill="url(#colorVolume)"
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="chart-card">
                <div className="chart-header">
                  <h3>Bot Quality Analysis</h3>
                  <p>Friction &amp; Performance indicators</p>
                </div>
                <div className="quality-metrics">
                  <div className="quality-item">
                    <div className="quality-header">
                      <span>Fallback Rate</span>
                      <span>{metrics.fallbackRate}%</span>
                    </div>
                    <div className="progress-bar-bg">
                      <div
                        className={`progress-bar-fill ${
                          metrics.fallbackRate > 20 ? "danger" : "warning"
                        }`}
                        style={{ width: `${metrics.fallbackRate}%` }}
                      />
                    </div>
                    <span className="quality-target">Target: &lt; 15%</span>
                  </div>

                  <div className="quality-item">
                    <div className="quality-header">
                      <span>Handover Rate</span>
                      <span>{metrics.handoverRate}%</span>
                    </div>
                    <div className="progress-bar-bg">
                      <div
                        className={`progress-bar-fill ${
                          metrics.handoverRate > 10 ? "danger" : "warning"
                        }`}
                        style={{ width: `${metrics.handoverRate}%` }}
                      />
                    </div>
                    <span className="quality-target">Target: &lt; 10%</span>
                  </div>

                  <div className="speed-metric">
                    <div className="speed-value">
                      {metrics.avgResponseTime}{" "}
                      <span style={{ fontSize: "1rem", color: "#64748b" }}>
                        ms
                      </span>
                    </div>
                    <div className="speed-status">
                      <div className="dot" /> Very Fast
                    </div>
                    <div
                      className="quality-target"
                      style={{ marginTop: "0.2rem" }}
                    >
                      Average Response Speed
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Bottom Analytics Grid: CSAT Breakdown & Top Failed Questions */}
            <div className="analytics-bottom-grid">
              <div className="chart-card">
                <div className="chart-header">
                  <h3>CSAT Breakdown</h3>
                  <p>Satisfaction distribution across rated responses</p>
                </div>
                <div className="pie-chart-wrapper">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={csatData}
                        cx="50%"
                        cy="50%"
                        innerRadius={60}
                        outerRadius={80}
                        paddingAngle={5}
                        dataKey="value"
                      >
                        {csatData.map((entry, index) => (
                          <Cell
                            key={`cell-${index}`}
                            fill={COLORS[index % COLORS.length]}
                          />
                        ))}
                      </Pie>
                      <RechartsTooltip />
                      <Legend verticalAlign="bottom" height={36} />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="chart-card">
                <div className="chart-header">
                  <h3>Top Failed Questions</h3>
                  <p>Common fallback triggers to review or warm into cache</p>
                </div>
                <div className="table-container">
                  {failedQuestions.length === 0 ? (
                    <p className="kb-docs-empty">
                      No fallback queries recorded for this platform.
                    </p>
                  ) : (
                    <table className="modern-table">
                      <thead>
                        <tr>
                          <th>Failed Question</th>
                          <th>Freq.</th>
                          <th>Reason</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {failedQuestions.map((item, idx) => (
                          <tr key={idx}>
                            <td style={{ fontWeight: 500 }}>{item.question}</td>
                            <td>{item.frequency}</td>
                            <td>
                              <span className="reason-badge">{item.reason}</span>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="btn-retrain"
                                onClick={() => setActiveTab("knowledge")}
                              >
                                Upload Doc
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </div>
          </>
        )}

        {/* ============================================================
            VIEW 2: REDIS & SEMANTIC CACHE DASHBOARD
           ============================================================ */}
        {activeTab === "cache" && (
          <RedisCacheDashboard
            apiBaseUrl={API_BASE_URL}
            onStatusChange={setCacheSummary}
          />
        )}

        {/* ============================================================
            VIEW 3: KNOWLEDGE BASE MANAGEMENT
           ============================================================ */}
        {activeTab === "knowledge" && (
          <div className="kb-workspace-grid">
            <div className="chart-card">
              <div className="chart-header">
                <h3>Upload Knowledge Document</h3>
                <p>
                  Upload PDF, DOCX, TXT, MD, or JSON files to extract and index into
                  Qdrant
                </p>
              </div>
              <div
                className={`upload-zone ${isDragging ? "dragging" : ""}`}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
                <UploadCloud className="upload-icon" size={40} />
                <h4>Upload Knowledge Document</h4>
                <p>
                  Drop file here or click to browse (.pdf, .docx, .txt, .md, .json)
                </p>

                <label className="upload-label">
                  Choose File
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="upload-input"
                    accept=".pdf,.docx,.txt,.md,.json"
                    onChange={(e) => handleSelectFile(e.target.files?.[0])}
                  />
                </label>

                {file && (
                  <div className="file-name">
                    <FileText size={16} />
                    <span>
                      {file.name} ({(file.size / 1024).toFixed(1)} KB)
                    </span>
                    <CheckCircle2 size={16} color="#10b981" />
                  </div>
                )}
              </div>

              <div className="kb-meta-fields">
                <div className="kb-field">
                  <label htmlFor="kb-title">Document Title</label>
                  <input
                    id="kb-title"
                    type="text"
                    placeholder="e.g. Panduan Sidang Proposal 2026"
                    value={docTitle}
                    onChange={(e) => setDocTitle(e.target.value)}
                    disabled={uploading}
                  />
                </div>

                <div className="kb-field">
                  <label htmlFor="kb-category">Category</label>
                  <select
                    id="kb-category"
                    value={docCategory}
                    onChange={(e) => setDocCategory(e.target.value)}
                    disabled={uploading}
                  >
                    {KNOWLEDGE_CATEGORIES.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="kb-field kb-field-full">
                  <label htmlFor="kb-url">Reference URL (Optional)</label>
                  <input
                    id="kb-url"
                    type="url"
                    placeholder="Leave empty to auto-serve uploaded file"
                    value={docDownloadUrl}
                    onChange={(e) => setDocDownloadUrl(e.target.value)}
                    disabled={uploading}
                  />
                </div>
              </div>

              <button
                className="btn-save"
                onClick={handleFileUpload}
                disabled={!file || uploading}
              >
                {uploading
                  ? "Extracting & Embedding into Qdrant..."
                  : "Process & Embed Document"}
              </button>
            </div>

            <div className="chart-card">
              <div className="kb-docs-header" style={{ marginBottom: "1rem" }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: "1.1rem" }}>
                    Indexed Knowledge ({knowledgeDocs.length})
                  </h3>
                  <p
                    style={{
                      margin: "0.2rem 0 0 0",
                      fontSize: "0.84rem",
                      color: "#64748b",
                    }}
                  >
                    Active academic documents stored in Qdrant
                  </p>
                </div>
                <button
                  type="button"
                  className="kb-refresh-btn"
                  onClick={fetchKnowledgeDocuments}
                  disabled={loadingDocs}
                  title="Refresh documents"
                >
                  <RefreshCw size={14} className={loadingDocs ? "kb-spin" : ""} />
                  <span>Refresh</span>
                </button>
              </div>

              {docsError ? (
                <p className="kb-docs-error">{docsError}</p>
              ) : loadingDocs && knowledgeDocs.length === 0 ? (
                <p className="kb-docs-empty">Loading indexed documents...</p>
              ) : knowledgeDocs.length === 0 ? (
                <p className="kb-docs-empty">
                  No documents indexed in Qdrant yet.
                </p>
              ) : (
                <div className="kb-docs-list kb-docs-list-tall">
                  {knowledgeDocs.map((doc) => (
                    <div key={doc.document_id} className="kb-doc-item">
                      <div className="kb-doc-info">
                        <div className="kb-doc-title" title={doc.title}>
                          {doc.title}
                        </div>
                        <div className="kb-doc-sub">
                          <span>{doc.file_name || doc.document_id}</span>
                          {doc.status === "processing" ? (
                            <span>• Processing (MinerU)...</span>
                          ) : doc.status === "failed" ? (
                            <span
                              title={doc.error || "Processing failed"}
                              style={{ color: "#ef4444" }}
                            >
                              • Failed
                            </span>
                          ) : doc.chunk_count ? (
                            <span>• {doc.chunk_count} chunks</span>
                          ) : null}
                        </div>
                      </div>
                      <div className="kb-doc-actions">
                        {doc.download_url && (
                          <a
                            href={normalizeBackendUrl(doc.download_url)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="kb-doc-icon-btn"
                            title="Open reference document"
                          >
                            <ExternalLink size={14} />
                          </a>
                        )}
                        <button
                          type="button"
                          className="kb-doc-icon-btn danger"
                          onClick={() => handleDeleteDocument(doc)}
                          disabled={deletingDocId === doc.document_id}
                          title="Delete document from Qdrant"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export default AdminPage;
