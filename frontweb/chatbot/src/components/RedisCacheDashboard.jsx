import { useState, useEffect, useCallback, useMemo } from "react";
import axios from "axios";
import {
  Database,
  Zap,
  ShieldCheck,
  HardDrive,
  Activity,
  RefreshCw,
  Trash2,
  Plus,
  Search,
  Sliders,
  Cpu,
  Play,
  Edit3,
  Clock,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  Sparkles,
  Power,
  X,
} from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
  Cell,
} from "recharts";
import { useModal } from "./ModalContext";
import "../styles/redis-cache.css";

const TTL_PRESETS = [
  { label: "15m", seconds: 900 },
  { label: "1h", seconds: 3600 },
  { label: "6h", seconds: 21600 },
  { label: "24h", seconds: 86400 },
  { label: "7d", seconds: 604800 },
];

const DISTANCE_METRICS = [
  { id: "COSINE", label: "COSINE", desc: "Angular distance (1 - cos)" },
  { id: "IP", label: "IP", desc: "Inner product on unit vectors" },
  { id: "L2", label: "L2", desc: "Squared Euclidean distance" },
];

function formatDurationSeconds(sec) {
  if (sec === null || sec === undefined) return "-";
  if (sec < 0) return "No expiry";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatTimestamp(ts) {
  if (!ts) return "-";
  const date = new Date(ts * 1000);
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getThresholdBadge(val) {
  if (val >= 0.92) return { label: "Near-Exact", tone: "purple" };
  if (val >= 0.84) return { label: "Strict", tone: "blue" };
  if (val >= 0.74) return { label: "Balanced", tone: "green" };
  return { label: "Loose", tone: "amber" };
}

function getEventBarColor(status) {
  if (status === "HIT") return "#10b981";
  if (status === "MISS") return "#3b82f6";
  if (status === "BYPASS") return "#f59e0b";
  return "#ef4444";
}

function RedisCacheDashboard({ apiBaseUrl, onStatusChange }) {
  const { showConfirm } = useModal();

  // Core data
  const [stats, setStats] = useState(null);
  const [entries, setEntries] = useState([]);
  const [entriesMeta, setEntriesMeta] = useState({ total: 0, filtered: 0 });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [apiError, setApiError] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);

  // Toast feedback
  const [toast, setToast] = useState(null);

  // Runtime policy form
  const [policyForm, setPolicyForm] = useState({
    similarity_threshold: 0.8,
    cache_ttl_seconds: 3600,
    max_query_chars: 500,
    use_real_rag: true,
  });
  const [policyDirty, setPolicyDirty] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [togglingMaster, setTogglingMaster] = useState(false);

  // Index engine form
  const [indexForm, setIndexForm] = useState({
    algorithm: "HNSW",
    distance_metric: "COSINE",
    hnsw_m: 16,
    hnsw_ef_construction: 200,
    hnsw_ef_runtime: 10,
    preserve_entries: true,
  });
  const [indexDirty, setIndexDirty] = useState(false);
  const [rebuildingIndex, setRebuildingIndex] = useState(false);

  // Entries inspector controls
  const [entrySearch, setEntrySearch] = useState("");
  const [entrySort, setEntrySort] = useState("recent");
  const [expandedEntryId, setExpandedEntryId] = useState(null);
  const [deletingEntryId, setDeletingEntryId] = useState(null);
  const [flushing, setFlushing] = useState(false);
  const [resettingMetrics, setResettingMetrics] = useState(false);

  // Playground / Simulator
  const [testQuery, setTestQuery] = useState("");
  const [testTopK, setTestTopK] = useState(5);
  const [useCustomThreshold, setUseCustomThreshold] = useState(false);
  const [customThreshold, setCustomThreshold] = useState(0.8);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [testError, setTestError] = useState("");

  // Seed & Edit Modals
  const [showSeedModal, setShowSeedModal] = useState(false);
  const [seedForm, setSeedForm] = useState({
    query: "",
    response: "",
    ttl_seconds: 3600,
  });
  const [seeding, setSeeding] = useState(false);

  const [editingEntry, setEditingEntry] = useState(null);
  const [editForm, setEditForm] = useState({
    response: "",
    ttl_seconds: 3600,
  });
  const [savingEdit, setSavingEdit] = useState(false);

  const notify = useCallback((message, variant = "success") => {
    setToast({ message, variant, id: Date.now() });
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const fetchDashboard = useCallback(
    async ({ silent = false } = {}) => {
      if (!silent) setRefreshing(true);
      try {
        const statsRes = await axios.get(`${apiBaseUrl}/cache/stats`, {
          timeout: 8000,
        });
        const data = statsRes.data;
        setStats(data);
        setApiError("");

        onStatusChange?.({
          connected: Boolean(data?.connected),
          numDocs: data?.index?.num_docs ?? 0,
          cacheEnabled: data?.config?.cache_enabled ?? true,
          hitRatePct: data?.telemetry?.hit_rate_pct ?? 0,
        });

        if (data?.config && !policyDirty) {
          setPolicyForm({
            similarity_threshold: data.config.similarity_threshold,
            cache_ttl_seconds: data.config.cache_ttl_seconds,
            max_query_chars: data.config.max_query_chars,
            use_real_rag: data.config.use_real_rag,
          });
        }
        if (data?.config && !indexDirty) {
          setIndexForm((prev) => ({
            ...prev,
            algorithm: data.config.index_algorithm || "HNSW",
            distance_metric: data.config.distance_metric || "COSINE",
            hnsw_m: data.config.hnsw_m ?? 16,
            hnsw_ef_construction: data.config.hnsw_ef_construction ?? 200,
            hnsw_ef_runtime: data.config.hnsw_ef_runtime ?? 10,
          }));
        }

        if (data?.connected) {
          const entriesRes = await axios.get(`${apiBaseUrl}/cache/entries`, {
            params: {
              search: entrySearch.trim(),
              sort: entrySort,
              limit: 150,
            },
            timeout: 8000,
          });
          setEntries(entriesRes.data?.entries || []);
          setEntriesMeta({
            total: entriesRes.data?.total ?? 0,
            filtered: entriesRes.data?.filtered ?? 0,
          });
        } else {
          setEntries([]);
          setEntriesMeta({ total: 0, filtered: 0 });
        }
      } catch (err) {
        console.error("Failed to fetch Redis cache dashboard:", err);
        setApiError(
          err.response?.data?.detail ||
            `Cannot reach FastAPI Defense Gateway at ${apiBaseUrl}. Ensure main_qdrant.py and Redis Stack are running.`
        );
        onStatusChange?.({
          connected: false,
          numDocs: 0,
          cacheEnabled: false,
          hitRatePct: 0,
        });
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [apiBaseUrl, entrySearch, entrySort, indexDirty, onStatusChange, policyDirty]
  );

  useEffect(() => {
    let cancelled = false;
    const loadInitial = async () => {
      if (!cancelled) {
        await fetchDashboard({ silent: true });
      }
    };
    loadInitial();
    return () => {
      cancelled = true;
    };
  }, [fetchDashboard]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const interval = setInterval(() => {
      fetchDashboard({ silent: true });
    }, 5000);
    return () => clearInterval(interval);
  }, [autoRefresh, fetchDashboard]);

  // Derived data
  const isConnected = Boolean(stats?.connected);
  const config = stats?.config || policyForm;
  const telemetry = stats?.telemetry || {
    hits: 0,
    misses: 0,
    bypassed: 0,
    dow_blocked: 0,
    total_lookups: 0,
    hit_rate_pct: 0,
    avg_hit_latency_ms: 0,
    avg_miss_latency_ms: 0,
    latency_saved_ms: 0,
    speedup_factor: 0,
    recent_events: [],
  };
  const memory = stats?.memory || {};
  const connection = stats?.connection || {};
  const indexInfo = stats?.index || {};

  const latencyChartData = useMemo(() => {
    const events = telemetry.recent_events || [];
    return [...events]
      .slice(0, 20)
      .reverse()
      .map((ev, idx) => ({
        name: `#${idx + 1}`,
        latency_ms: ev.latency_ms,
        status: ev.status,
        similarity: ev.similarity_score,
        query: ev.query,
      }));
  }, [telemetry.recent_events]);

  const thresholdMeta = getThresholdBadge(policyForm.similarity_threshold);

  // Handlers
  const handleMasterToggle = async () => {
    if (!isConnected || togglingMaster) return;
    const nextState = !config.cache_enabled;
    setTogglingMaster(true);
    try {
      await axios.patch(`${apiBaseUrl}/cache/config`, {
        cache_enabled: nextState,
      });
      notify(
        nextState
          ? "Semantic cache ENABLED — incoming queries will check Redis first."
          : "Semantic cache BYPASSED — queries now go directly to upstream RAG/LLM.",
        nextState ? "success" : "warning"
      );
      await fetchDashboard({ silent: true });
    } catch (err) {
      notify(
        err.response?.data?.detail || "Failed to toggle semantic cache.",
        "danger"
      );
    } finally {
      setTogglingMaster(false);
    }
  };

  const handleSavePolicy = async (e) => {
    e.preventDefault();
    if (!isConnected) return;
    setSavingPolicy(true);
    try {
      await axios.patch(`${apiBaseUrl}/cache/config`, {
        similarity_threshold: Number(policyForm.similarity_threshold),
        cache_ttl_seconds: Number(policyForm.cache_ttl_seconds),
        max_query_chars: Number(policyForm.max_query_chars),
        use_real_rag: Boolean(policyForm.use_real_rag),
      });
      setPolicyDirty(false);
      notify("Runtime cache policy updated live in Redis.");
      await fetchDashboard({ silent: true });
    } catch (err) {
      notify(
        err.response?.data?.detail || "Failed to save runtime configuration.",
        "danger"
      );
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleDiscardPolicy = () => {
    if (stats?.config) {
      setPolicyForm({
        similarity_threshold: stats.config.similarity_threshold,
        cache_ttl_seconds: stats.config.cache_ttl_seconds,
        max_query_chars: stats.config.max_query_chars,
        use_real_rag: stats.config.use_real_rag,
      });
    }
    setPolicyDirty(false);
  };

  const handleRebuildIndex = async (e) => {
    e.preventDefault();
    if (!isConnected) return;

    const actionDesc = indexForm.preserve_entries
      ? `Rebuild index '${indexInfo.index_name || "idx:semantic_cache"}' as ${indexForm.algorithm} / ${indexForm.distance_metric} while preserving existing cached entries?`
      : `Rebuild index '${indexInfo.index_name || "idx:semantic_cache"}' as ${indexForm.algorithm} / ${indexForm.distance_metric} and DELETE all existing cached entries?`;

    const confirmed = await showConfirm(actionDesc, {
      title: "Rebuild Redis Vector Index",
      confirmText: "Rebuild Index",
      cancelText: "Cancel",
      variant: indexForm.preserve_entries ? "info" : "danger",
    });
    if (!confirmed) return;

    setRebuildingIndex(true);
    try {
      await axios.post(`${apiBaseUrl}/cache/index/rebuild`, {
        algorithm: indexForm.algorithm,
        distance_metric: indexForm.distance_metric,
        hnsw_m: Number(indexForm.hnsw_m),
        hnsw_ef_construction: Number(indexForm.hnsw_ef_construction),
        hnsw_ef_runtime: Number(indexForm.hnsw_ef_runtime),
        preserve_entries: Boolean(indexForm.preserve_entries),
      });
      setIndexDirty(false);
      notify(
        `Vector index rebuilt (${indexForm.algorithm} · ${indexForm.distance_metric}).`
      );
      await fetchDashboard({ silent: true });
    } catch (err) {
      notify(
        err.response?.data?.detail || "Failed to rebuild vector index.",
        "danger"
      );
    } finally {
      setRebuildingIndex(false);
    }
  };

  const handleFlushCache = async () => {
    if (!isConnected || flushing) return;
    const confirmed = await showConfirm(
      `Flush all ${entriesMeta.total} cached semantic entries from Redis? The vector index definition will stay intact and telemetry counters will also be reset.`,
      {
        title: "Flush Semantic Cache",
        confirmText: "Flush All Entries",
        cancelText: "Cancel",
        variant: "danger",
      }
    );
    if (!confirmed) return;

    setFlushing(true);
    try {
      const res = await axios.post(`${apiBaseUrl}/cache/flush`, {
        reset_metrics: true,
      });
      notify(
        `Cleared ${res.data?.deleted_entries ?? 0} cached entries and reset telemetry.`,
        "warning"
      );
      setTestResult(null);
      await fetchDashboard({ silent: true });
    } catch (err) {
      notify(
        err.response?.data?.detail || "Failed to flush semantic cache.",
        "danger"
      );
    } finally {
      setFlushing(false);
    }
  };

  const handleResetMetrics = async () => {
    if (!isConnected || resettingMetrics) return;
    const confirmed = await showConfirm(
      "Reset hit/miss counters, latency averages, and recent activity feed? Cached entries will remain untouched.",
      {
        title: "Reset Telemetry Counters",
        confirmText: "Reset Telemetry",
        cancelText: "Cancel",
        variant: "warning",
      }
    );
    if (!confirmed) return;

    setResettingMetrics(true);
    try {
      await axios.post(`${apiBaseUrl}/cache/metrics/reset`);
      notify("Telemetry counters and activity log reset.");
      await fetchDashboard({ silent: true });
    } catch (err) {
      notify(
        err.response?.data?.detail || "Failed to reset telemetry.",
        "danger"
      );
    } finally {
      setResettingMetrics(false);
    }
  };

  const handleRunSimulator = async (e) => {
    e.preventDefault();
    if (!testQuery.trim() || !isConnected) return;
    setTesting(true);
    setTestError("");
    try {
      const payload = {
        query: testQuery.trim(),
        top_k: Number(testTopK),
      };
      if (useCustomThreshold) {
        payload.threshold_override = Number(customThreshold);
      }
      const res = await axios.post(`${apiBaseUrl}/cache/test`, payload, {
        timeout: 15000,
      });
      setTestResult(res.data);
    } catch (err) {
      setTestError(
        err.response?.data?.detail || "Failed to execute vector similarity search."
      );
    } finally {
      setTesting(false);
    }
  };

  const handleDeleteEntry = async (entry) => {
    const confirmed = await showConfirm(
      `Remove cached entry for "${entry.original_query.slice(0, 90)}" from Redis?`,
      {
        title: "Delete Cache Entry",
        confirmText: "Delete",
        cancelText: "Cancel",
        variant: "danger",
      }
    );
    if (!confirmed) return;

    setDeletingEntryId(entry.id);
    try {
      await axios.delete(
        `${apiBaseUrl}/cache/entries/${encodeURIComponent(entry.id)}`
      );
      notify("Cache entry deleted.");
      if (expandedEntryId === entry.id) setExpandedEntryId(null);
      await fetchDashboard({ silent: true });
    } catch (err) {
      notify(
        err.response?.data?.detail || "Failed to delete cache entry.",
        "danger"
      );
    } finally {
      setDeletingEntryId(null);
    }
  };

  const handleSeedSubmit = async (e) => {
    e.preventDefault();
    if (!seedForm.query.trim() || !seedForm.response.trim()) return;
    setSeeding(true);
    try {
      await axios.post(`${apiBaseUrl}/cache/entries`, {
        query: seedForm.query.trim(),
        response: seedForm.response.trim(),
        ttl_seconds: Number(seedForm.ttl_seconds),
      });
      setShowSeedModal(false);
      setSeedForm({
        query: "",
        response: "",
        ttl_seconds: config.cache_ttl_seconds || 3600,
      });
      notify("Verified Q&A pair embedded and stored in Redis semantic cache.");
      await fetchDashboard({ silent: true });
    } catch (err) {
      notify(
        err.response?.data?.detail || "Failed to warm cache entry.",
        "danger"
      );
    } finally {
      setSeeding(false);
    }
  };

  const openEditModal = (entry) => {
    setEditingEntry(entry);
    setEditForm({
      response: entry.response || "",
      ttl_seconds: entry.ttl_seconds > 0 ? entry.ttl_seconds : config.cache_ttl_seconds || 3600,
    });
  };

  const handleEditSubmit = async (e) => {
    e.preventDefault();
    if (!editingEntry || !editForm.response.trim()) return;
    setSavingEdit(true);
    try {
      await axios.patch(
        `${apiBaseUrl}/cache/entries/${encodeURIComponent(editingEntry.id)}`,
        {
          response: editForm.response.trim(),
          ttl_seconds: Number(editForm.ttl_seconds),
        }
      );
      setEditingEntry(null);
      notify("Cache entry response & TTL updated.");
      await fetchDashboard({ silent: true });
    } catch (err) {
      notify(
        err.response?.data?.detail || "Failed to update cache entry.",
        "danger"
      );
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <div className="rc-dashboard">
      {/* Live Toast */}
      {toast && (
        <div className={`rc-toast ${toast.variant}`} role="status">
          {toast.variant === "danger" ? (
            <XCircle size={16} />
          ) : toast.variant === "warning" ? (
            <AlertTriangle size={16} />
          ) : (
            <CheckCircle2 size={16} />
          )}
          <span>{toast.message}</span>
          <button
            type="button"
            className="rc-toast-close"
            onClick={() => setToast(null)}
            aria-label="Dismiss notification"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Top Status & Quick Action Bar */}
      <section className="rc-status-bar">
        <div className="rc-status-left">
          <div className={`rc-conn-pill ${isConnected ? "online" : "offline"}`}>
            <span className="rc-pulse-dot" />
            <span>{isConnected ? "Redis Stack Connected" : "Redis Disconnected"}</span>
          </div>

          <div className="rc-meta-chips">
            <span className="rc-chip">
              <Database size={13} />
              {connection.host || "localhost"}:{connection.port || 6379}
            </span>
            {connection.redis_version && (
              <span className="rc-chip">v{connection.redis_version}</span>
            )}
            <span className="rc-chip accent">
              <Cpu size={13} />
              {indexInfo.algorithm || config.index_algorithm || "HNSW"} ·{" "}
              {indexInfo.distance_metric || config.distance_metric || "COSINE"}
            </span>
            {isConnected && (
              <span className="rc-chip">
                <Clock size={13} />
                Up {formatDurationSeconds(connection.uptime_seconds)}
              </span>
            )}
          </div>
        </div>

        <div className="rc-status-actions">
          <button
            type="button"
            className={`rc-master-switch ${config.cache_enabled ? "on" : "off"}`}
            onClick={handleMasterToggle}
            disabled={!isConnected || togglingMaster}
            title="Enable or bypass semantic cache on /chat"
          >
            <Power size={15} />
            <span>
              {config.cache_enabled ? "Cache Active" : "Cache Bypassed"}
            </span>
          </button>

          <button
            type="button"
            className={`rc-action-btn ${autoRefresh ? "live" : ""}`}
            onClick={() => setAutoRefresh((v) => !v)}
            title="Toggle 5-second auto-refresh"
          >
            <Activity size={15} />
            <span>{autoRefresh ? "Live 5s" : "Paused"}</span>
          </button>

          <button
            type="button"
            className="rc-action-btn"
            onClick={() => fetchDashboard()}
            disabled={refreshing}
            title="Refresh Redis stats"
          >
            <RefreshCw size={15} className={refreshing ? "kb-spin" : ""} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            className="rc-action-btn primary"
            onClick={() => {
              setSeedForm({
                query: "",
                response: "",
                ttl_seconds: config.cache_ttl_seconds || 3600,
              });
              setShowSeedModal(true);
            }}
            disabled={!isConnected}
          >
            <Plus size={15} />
            <span>Warm Cache</span>
          </button>

          <button
            type="button"
            className="rc-action-btn danger"
            onClick={handleFlushCache}
            disabled={!isConnected || flushing}
          >
            <Trash2 size={15} />
            <span>{flushing ? "Flushing..." : "Flush Cache"}</span>
          </button>
        </div>
      </section>

      {/* Connection / API Warning Banner */}
      {(apiError || (stats && !stats.connected)) && (
        <div className="rc-alert-banner">
          <AlertTriangle size={18} />
          <div className="rc-alert-content">
            <strong>Redis Semantic Cache Unavailable</strong>
            <p>{apiError || stats?.error}</p>
          </div>
          <button
            type="button"
            className="rc-action-btn"
            onClick={() => fetchDashboard()}
          >
            Retry Connection
          </button>
        </div>
      )}

      {/* Row 1: 5 Executive KPI Cards */}
      <section className="rc-kpi-grid">
        <div className="rc-kpi-card">
          <div className="rc-kpi-top">
            <span className="rc-kpi-label">Semantic Hit Rate</span>
            <div className="rc-kpi-icon emerald">
              <Zap size={18} />
            </div>
          </div>
          <div className="rc-kpi-value">
            {loading ? "--" : `${telemetry.hit_rate_pct}%`}
          </div>
          <div className="rc-mini-bar">
            <div
              className="rc-mini-bar-fill emerald"
              style={{ width: `${Math.min(100, telemetry.hit_rate_pct || 0)}%` }}
            />
          </div>
          <div className="rc-kpi-sub">
            <span>{telemetry.hits} hits</span>
            <span>·</span>
            <span>{telemetry.misses} misses</span>
            {telemetry.bypassed > 0 && (
              <>
                <span>·</span>
                <span>{telemetry.bypassed} bypass</span>
              </>
            )}
          </div>
        </div>

        <div className="rc-kpi-card">
          <div className="rc-kpi-top">
            <span className="rc-kpi-label">Cached Vectors</span>
            <div className="rc-kpi-icon blue">
              <Database size={18} />
            </div>
          </div>
          <div className="rc-kpi-value">
            {loading ? "--" : indexInfo.num_docs ?? entriesMeta.total}
          </div>
          <div className="rc-kpi-pill-row">
            <span className="rc-mini-pill blue">
              {indexInfo.vector_dim || 384}-dim FLOAT32
            </span>
            <span className={`rc-mini-pill ${indexInfo.exists ? "emerald" : "amber"}`}>
              {indexInfo.exists ? "Index Ready" : "No Index"}
            </span>
          </div>
          <div className="rc-kpi-sub">
            <span className="rc-mono">{indexInfo.index_name || "idx:semantic_cache"}</span>
          </div>
        </div>

        <div className="rc-kpi-card">
          <div className="rc-kpi-top">
            <span className="rc-kpi-label">Avg Hit Latency</span>
            <div className="rc-kpi-icon violet">
              <Activity size={18} />
            </div>
          </div>
          <div className="rc-kpi-value">
            {loading ? "--" : `${telemetry.avg_hit_latency_ms}`}
            <span className="rc-kpi-unit">ms</span>
          </div>
          <div className="rc-kpi-pill-row">
            <span className="rc-mini-pill violet">
              {telemetry.speedup_factor > 1
                ? `${telemetry.speedup_factor}× faster vs miss`
                : "Awaiting hits"}
            </span>
          </div>
          <div className="rc-kpi-sub">
            <span>Miss avg: {telemetry.avg_miss_latency_ms} ms</span>
          </div>
        </div>

        <div className="rc-kpi-card">
          <div className="rc-kpi-top">
            <span className="rc-kpi-label">Redis Memory</span>
            <div className="rc-kpi-icon amber">
              <HardDrive size={18} />
            </div>
          </div>
          <div className="rc-kpi-value">
            {loading ? "--" : memory.used_memory_human || "0B"}
          </div>
          <div className="rc-kpi-pill-row">
            <span className="rc-mini-pill slate">
              Peak: {memory.used_memory_peak_human || "0B"}
            </span>
            <span className="rc-mini-pill slate">
              {connection.connected_clients || 0} clients
            </span>
          </div>
          <div className="rc-kpi-sub">
            <span>
              Max: {memory.maxmemory_human || "Unlimited"} · Frag{" "}
              {memory.mem_fragmentation_ratio?.toFixed?.(2) || "0.00"}
            </span>
          </div>
        </div>

        <div className="rc-kpi-card">
          <div className="rc-kpi-top">
            <span className="rc-kpi-label">DoW Defense Shield</span>
            <div className="rc-kpi-icon rose">
              <ShieldCheck size={18} />
            </div>
          </div>
          <div className="rc-kpi-value">
            {loading ? "--" : telemetry.hits}
            <span className="rc-kpi-unit">LLM calls saved</span>
          </div>
          <div className="rc-kpi-pill-row">
            <span className="rc-mini-pill rose">
              {telemetry.dow_blocked} DoS blocked (413)
            </span>
          </div>
          <div className="rc-kpi-sub">
            <span>
              Guard: max {config.max_query_chars || 500} chars ·{" "}
              {config.use_real_rag ? "Real RAG" : "Dummy 2s"}
            </span>
          </div>
        </div>
      </section>

      {/* Row 2: Control Plane (Runtime Policy + Vector Index Engine) */}
      <section className="rc-control-grid">
        {/* Card A: Runtime Policy Controls */}
        <form className="rc-card" onSubmit={handleSavePolicy}>
          <div className="rc-card-header">
            <div className="rc-card-title-group">
              <div className="rc-card-icon blue">
                <Sliders size={18} />
              </div>
              <div>
                <h3>Runtime Cache Policy</h3>
                <p>Live thresholds, TTL eviction, and DoW guards (no index reset)</p>
              </div>
            </div>
            {policyDirty && <span className="rc-unsaved-badge">Unsaved</span>}
          </div>

          <div className="rc-form-stack">
            {/* Similarity Threshold Slider */}
            <div className="rc-field">
              <div className="rc-field-label-row">
                <label htmlFor="rc-threshold">Similarity Threshold</label>
                <div className="rc-threshold-readout">
                  <span className={`rc-mini-pill ${thresholdMeta.tone}`}>
                    {thresholdMeta.label}
                  </span>
                  <strong>{Number(policyForm.similarity_threshold).toFixed(2)}</strong>
                </div>
              </div>
              <input
                id="rc-threshold"
                type="range"
                min="0.50"
                max="0.99"
                step="0.01"
                className="rc-range"
                value={policyForm.similarity_threshold}
                disabled={!isConnected}
                onChange={(e) => {
                  setPolicyForm((prev) => ({
                    ...prev,
                    similarity_threshold: parseFloat(e.target.value),
                  }));
                  setPolicyDirty(true);
                }}
              />
              <div className="rc-range-scale">
                <span>0.50 (Broad)</span>
                <span>0.80 (Default)</span>
                <span>0.99 (Exact)</span>
              </div>
            </div>

            {/* TTL Setting + Quick Presets */}
            <div className="rc-field">
              <div className="rc-field-label-row">
                <label htmlFor="rc-ttl">Default Cache TTL (seconds)</label>
                <span className="rc-field-hint">
                  {formatDurationSeconds(policyForm.cache_ttl_seconds)}
                </span>
              </div>
              <div className="rc-ttl-row">
                <input
                  id="rc-ttl"
                  type="number"
                  min={30}
                  max={2592000}
                  className="rc-input"
                  value={policyForm.cache_ttl_seconds}
                  disabled={!isConnected}
                  onChange={(e) => {
                    setPolicyForm((prev) => ({
                      ...prev,
                      cache_ttl_seconds: parseInt(e.target.value, 10) || 60,
                    }));
                    setPolicyDirty(true);
                  }}
                />
                <div className="rc-preset-group">
                  {TTL_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      className={`rc-preset-btn ${
                        Number(policyForm.cache_ttl_seconds) === preset.seconds
                          ? "active"
                          : ""
                      }`}
                      disabled={!isConnected}
                      onClick={() => {
                        setPolicyForm((prev) => ({
                          ...prev,
                          cache_ttl_seconds: preset.seconds,
                        }));
                        setPolicyDirty(true);
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* DoW Max Query Chars & Upstream Mode */}
            <div className="rc-two-col">
              <div className="rc-field">
                <label htmlFor="rc-max-chars">DoW Max Query Chars</label>
                <input
                  id="rc-max-chars"
                  type="number"
                  min={50}
                  max={5000}
                  className="rc-input"
                  value={policyForm.max_query_chars}
                  disabled={!isConnected}
                  onChange={(e) => {
                    setPolicyForm((prev) => ({
                      ...prev,
                      max_query_chars: parseInt(e.target.value, 10) || 500,
                    }));
                    setPolicyDirty(true);
                  }}
                />
              </div>

              <div className="rc-field">
                <label>Upstream Execution Mode</label>
                <div className="rc-segmented">
                  <button
                    type="button"
                    className={`rc-seg-btn ${policyForm.use_real_rag ? "active" : ""}`}
                    disabled={!isConnected}
                    onClick={() => {
                      setPolicyForm((prev) => ({ ...prev, use_real_rag: true }));
                      setPolicyDirty(true);
                    }}
                  >
                    Real RAG
                  </button>
                  <button
                    type="button"
                    className={`rc-seg-btn ${!policyForm.use_real_rag ? "active" : ""}`}
                    disabled={!isConnected}
                    onClick={() => {
                      setPolicyForm((prev) => ({ ...prev, use_real_rag: false }));
                      setPolicyDirty(true);
                    }}
                  >
                    Dummy (2s)
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className="rc-card-footer">
            <button
              type="button"
              className="rc-btn-ghost"
              disabled={!policyDirty || savingPolicy}
              onClick={handleDiscardPolicy}
            >
              Discard
            </button>
            <button
              type="submit"
              className="rc-btn-primary"
              disabled={!isConnected || !policyDirty || savingPolicy}
            >
              {savingPolicy ? "Applying..." : "Apply Runtime Policy"}
            </button>
          </div>
        </form>

        {/* Card B: RediSearch Vector Index Engine */}
        <form className="rc-card" onSubmit={handleRebuildIndex}>
          <div className="rc-card-header">
            <div className="rc-card-title-group">
              <div className="rc-card-icon violet">
                <Cpu size={18} />
              </div>
              <div>
                <h3>Vector Index Engine</h3>
                <p>Switch RediSearch ANN algorithm & distance metric for benchmarks</p>
              </div>
            </div>
            {indexDirty && <span className="rc-unsaved-badge">Pending Rebuild</span>}
          </div>

          <div className="rc-form-stack">
            {/* Algorithm Choice */}
            <div className="rc-field">
              <label>Index Algorithm</label>
              <div className="rc-algo-grid">
                <button
                  type="button"
                  className={`rc-algo-card ${indexForm.algorithm === "HNSW" ? "selected" : ""}`}
                  disabled={!isConnected}
                  onClick={() => {
                    setIndexForm((prev) => ({ ...prev, algorithm: "HNSW" }));
                    setIndexDirty(true);
                  }}
                >
                  <div className="rc-algo-head">
                    <strong>HNSW</strong>
                    <span className="rc-mini-pill blue">Fast ANN</span>
                  </div>
                  <p>Hierarchical navigable graph. Sub-millisecond KNN at scale.</p>
                </button>

                <button
                  type="button"
                  className={`rc-algo-card ${indexForm.algorithm === "FLAT" ? "selected" : ""}`}
                  disabled={!isConnected}
                  onClick={() => {
                    setIndexForm((prev) => ({ ...prev, algorithm: "FLAT" }));
                    setIndexDirty(true);
                  }}
                >
                  <div className="rc-algo-head">
                    <strong>FLAT</strong>
                    <span className="rc-mini-pill emerald">100% Exact</span>
                  </div>
                  <p>Brute-force vector scan. Zero approximation recall loss.</p>
                </button>
              </div>
            </div>

            {/* Distance Metric */}
            <div className="rc-field">
              <label>Distance Metric (L2-Normalized Unit Vectors)</label>
              <div className="rc-metric-grid">
                {DISTANCE_METRICS.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`rc-metric-btn ${
                      indexForm.distance_metric === m.id ? "selected" : ""
                    }`}
                    disabled={!isConnected}
                    onClick={() => {
                      setIndexForm((prev) => ({ ...prev, distance_metric: m.id }));
                      setIndexDirty(true);
                    }}
                  >
                    <strong>{m.label}</strong>
                    <span>{m.desc}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* HNSW Hyperparameters */}
            <div className={`rc-hnsw-params ${indexForm.algorithm !== "HNSW" ? "disabled" : ""}`}>
              <div className="rc-field">
                <label htmlFor="rc-hnsw-m">HNSW M</label>
                <input
                  id="rc-hnsw-m"
                  type="number"
                  min={4}
                  max={128}
                  className="rc-input"
                  value={indexForm.hnsw_m}
                  disabled={!isConnected || indexForm.algorithm !== "HNSW"}
                  onChange={(e) => {
                    setIndexForm((prev) => ({
                      ...prev,
                      hnsw_m: parseInt(e.target.value, 10) || 16,
                    }));
                    setIndexDirty(true);
                  }}
                />
              </div>
              <div className="rc-field">
                <label htmlFor="rc-hnsw-efc">EF_CONSTRUCTION</label>
                <input
                  id="rc-hnsw-efc"
                  type="number"
                  min={16}
                  max={1000}
                  className="rc-input"
                  value={indexForm.hnsw_ef_construction}
                  disabled={!isConnected || indexForm.algorithm !== "HNSW"}
                  onChange={(e) => {
                    setIndexForm((prev) => ({
                      ...prev,
                      hnsw_ef_construction: parseInt(e.target.value, 10) || 200,
                    }));
                    setIndexDirty(true);
                  }}
                />
              </div>
              <div className="rc-field">
                <label htmlFor="rc-hnsw-efr">EF_RUNTIME</label>
                <input
                  id="rc-hnsw-efr"
                  type="number"
                  min={4}
                  max={500}
                  className="rc-input"
                  value={indexForm.hnsw_ef_runtime}
                  disabled={!isConnected || indexForm.algorithm !== "HNSW"}
                  onChange={(e) => {
                    setIndexForm((prev) => ({
                      ...prev,
                      hnsw_ef_runtime: parseInt(e.target.value, 10) || 10,
                    }));
                    setIndexDirty(true);
                  }}
                />
              </div>
            </div>

            <label className="rc-checkbox-row">
              <input
                type="checkbox"
                checked={indexForm.preserve_entries}
                disabled={!isConnected}
                onChange={(e) =>
                  setIndexForm((prev) => ({
                    ...prev,
                    preserve_entries: e.target.checked,
                  }))
                }
              />
              <span>
                Preserve &amp; re-index existing cached entries (uncheck for clean benchmark reset)
              </span>
            </label>
          </div>

          <div className="rc-card-footer">
            <span className="rc-footer-note">
              Model: <code>all-MiniLM-L6-v2</code> (384d)
            </span>
            <button
              type="submit"
              className="rc-btn-dark"
              disabled={!isConnected || rebuildingIndex}
            >
              <RefreshCw size={14} className={rebuildingIndex ? "kb-spin" : ""} />
              <span>{rebuildingIndex ? "Rebuilding..." : "Rebuild Vector Index"}</span>
            </button>
          </div>
        </form>
      </section>

      {/* Row 3: Live Latency Telemetry + Semantic Search Playground */}
      <section className="rc-analytics-grid">
        {/* Latency & Lookup Telemetry */}
        <div className="rc-card">
          <div className="rc-card-header">
            <div className="rc-card-title-group">
              <div className="rc-card-icon emerald">
                <Activity size={18} />
              </div>
              <div>
                <h3>Lookup Latency Telemetry</h3>
                <p>Recent gateway response times by cache outcome (ms)</p>
              </div>
            </div>
            <button
              type="button"
              className="rc-action-btn"
              onClick={handleResetMetrics}
              disabled={!isConnected || resettingMetrics}
              title="Reset telemetry counters"
            >
              <RotateCcw size={13} />
              <span>Reset Stats</span>
            </button>
          </div>

          <div className="rc-legend-strip">
            <span className="rc-legend-item">
              <i className="rc-dot emerald" /> HIT ({telemetry.hits})
            </span>
            <span className="rc-legend-item">
              <i className="rc-dot blue" /> MISS ({telemetry.misses})
            </span>
            <span className="rc-legend-item">
              <i className="rc-dot amber" /> BYPASS ({telemetry.bypassed})
            </span>
            <span className="rc-legend-item">
              <i className="rc-dot rose" /> BLOCKED ({telemetry.dow_blocked})
            </span>
          </div>

          {latencyChartData.length === 0 ? (
            <div className="rc-empty-box">
              <Activity size={28} />
              <p>No gateway lookups recorded yet.</p>
              <span>
                Send a message through the chatbot to see live HIT vs MISS latency bars here.
              </span>
            </div>
          ) : (
            <div className="rc-chart-box">
              <ResponsiveContainer width="100%" height={235}>
                <BarChart
                  data={latencyChartData}
                  margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
                >
                  <CartesianGrid
                    strokeDasharray="3 3"
                    vertical={false}
                    stroke="#e2e8f0"
                  />
                  <XAxis
                    dataKey="name"
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: "#64748b", fontSize: 11 }}
                  />
                  <YAxis
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: "#64748b", fontSize: 11 }}
                    unit="ms"
                  />
                  <RechartsTooltip
                    cursor={{ fill: "#f1f5f9" }}
                    content={({ active, payload }) => {
                      if (!active || !payload?.length) return null;
                      const item = payload[0].payload;
                      return (
                        <div className="rc-chart-tooltip">
                          <div className="rc-chart-tooltip-head">
                            <span className={`rc-status-tag ${item.status.toLowerCase()}`}>
                              {item.status}
                            </span>
                            <strong>{item.latency_ms} ms</strong>
                          </div>
                          <p>{item.query}</p>
                          {item.similarity > 0 && (
                            <span>Similarity: {(item.similarity * 100).toFixed(1)}%</span>
                          )}
                        </div>
                      );
                    }}
                  />
                  <Bar dataKey="latency_ms" radius={[5, 5, 0, 0]} maxBarSize={28}>
                    {latencyChartData.map((entry, idx) => (
                      <Cell key={`bar-${idx}`} fill={getEventBarColor(entry.status)} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Semantic Cache Playground / Simulator */}
        <div className="rc-card">
          <div className="rc-card-header">
            <div className="rc-card-title-group">
              <div className="rc-card-icon amber">
                <Sparkles size={18} />
              </div>
              <div>
                <h3>Semantic Cache Simulator</h3>
                <p>Dry-run KNN vector search against Redis without invoking LLM</p>
              </div>
            </div>
          </div>

          <form className="rc-sim-form" onSubmit={handleRunSimulator}>
            <div className="rc-sim-input-row">
              <input
                type="text"
                className="rc-input"
                placeholder="Try a paraphrased question, e.g. 'syarat daftar sidang skripsi'..."
                value={testQuery}
                disabled={!isConnected || testing}
                onChange={(e) => setTestQuery(e.target.value)}
              />
              <button
                type="submit"
                className="rc-btn-primary"
                disabled={!isConnected || !testQuery.trim() || testing}
              >
                <Play size={14} />
                <span>{testing ? "Searching..." : "Test Search"}</span>
              </button>
            </div>

            <div className="rc-sim-options">
              <label className="rc-inline-control">
                <span>Top-K:</span>
                <select
                  value={testTopK}
                  onChange={(e) => setTestTopK(Number(e.target.value))}
                  disabled={!isConnected}
                >
                  <option value={3}>3</option>
                  <option value={5}>5</option>
                  <option value={10}>10</option>
                </select>
              </label>

              <label className="rc-inline-control">
                <input
                  type="checkbox"
                  checked={useCustomThreshold}
                  disabled={!isConnected}
                  onChange={(e) => {
                    setUseCustomThreshold(e.target.checked);
                    setCustomThreshold(config.similarity_threshold || 0.8);
                  }}
                />
                <span>Override threshold</span>
              </label>

              {useCustomThreshold && (
                <div className="rc-inline-control">
                  <input
                    type="number"
                    min="0.50"
                    max="0.99"
                    step="0.01"
                    className="rc-input rc-input-xs"
                    value={customThreshold}
                    onChange={(e) =>
                      setCustomThreshold(parseFloat(e.target.value) || 0.8)
                    }
                  />
                </div>
              )}
            </div>
          </form>

          {testError && <div className="rc-inline-error">{testError}</div>}

          {testResult ? (
            <div className="rc-sim-results">
              <div className={`rc-verdict ${testResult.is_hit ? "hit" : "miss"}`}>
                <div>
                  <strong>
                    {testResult.is_hit ? "WOULD HIT CACHE" : "WOULD MISS CACHE"}
                  </strong>
                  <span>
                    Best similarity {(testResult.similarity_score * 100).toFixed(2)}% vs{" "}
                    {(testResult.threshold * 100).toFixed(0)}% threshold
                  </span>
                </div>
                <div className="rc-verdict-timing">
                  <span>Embed {testResult.embed_ms}ms</span>
                  <span>Search {testResult.search_ms}ms</span>
                </div>
              </div>

              {testResult.candidates?.length > 0 ? (
                <div className="rc-candidates-list">
                  {testResult.candidates.map((cand, idx) => (
                    <div key={cand.key || idx} className="rc-candidate-item">
                      <div className="rc-candidate-head">
                        <span className="rc-candidate-rank">#{idx + 1}</span>
                        <span className="rc-candidate-query" title={cand.original_query}>
                          {cand.original_query}
                        </span>
                        <span
                          className={`rc-status-tag ${cand.would_hit ? "hit" : "miss"}`}
                        >
                          {(cand.similarity_score * 100).toFixed(2)}%
                        </span>
                      </div>
                      <div className="rc-mini-bar">
                        <div
                          className={`rc-mini-bar-fill ${
                            cand.would_hit ? "emerald" : "slate"
                          }`}
                          style={{
                            width: `${Math.min(100, cand.similarity_score * 100)}%`,
                          }}
                        />
                      </div>
                      <p className="rc-candidate-resp">{cand.response}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rc-empty-box compact">
                  <p>No vectors currently stored in Redis to match against.</p>
                </div>
              )}
            </div>
          ) : (
            <div className="rc-empty-box compact">
              <Search size={24} />
              <p>Test paraphrase matching before deploying threshold changes.</p>
              <span>
                Generates a 384-dim L2-normalized vector and returns ranked KNN candidates.
              </span>
            </div>
          )}
        </div>
      </section>

      {/* Row 4: Cached Entries Explorer */}
      <section className="rc-card">
        <div className="rc-card-header wrap">
          <div className="rc-card-title-group">
            <div className="rc-card-icon blue">
              <Database size={18} />
            </div>
            <div>
              <h3>
                Cached Semantic Entries{" "}
                <span className="rc-count-pill">
                  {entriesMeta.filtered}
                  {entriesMeta.filtered !== entriesMeta.total
                    ? ` / ${entriesMeta.total}`
                    : ""}
                </span>
              </h3>
              <p>Inspect, edit, extend TTL, or evict live Redis vector keys (`cache:faq:*`)</p>
            </div>
          </div>

          <div className="rc-explorer-toolbar">
            <div className="rc-search-wrap">
              <Search size={14} />
              <input
                type="text"
                placeholder="Filter cached queries or answers..."
                value={entrySearch}
                onChange={(e) => setEntrySearch(e.target.value)}
              />
            </div>

            <select
              className="rc-select"
              value={entrySort}
              onChange={(e) => setEntrySort(e.target.value)}
              aria-label="Sort cache entries"
            >
              <option value="recent">Newest First</option>
              <option value="hits">Most Hits</option>
              <option value="ttl_asc">Expiring Soon</option>
              <option value="ttl_desc">Longest TTL</option>
            </select>
          </div>
        </div>

        {entries.length === 0 ? (
          <div className="rc-empty-box">
            <Database size={30} />
            <p>
              {entrySearch
                ? "No cached entries match your filter."
                : "Semantic cache is currently empty."}
            </p>
            <span>
              {entrySearch
                ? "Try clearing the search query."
                : "Entries appear automatically on chatbot cache misses, or click 'Warm Cache' to seed FAQ answers."}
            </span>
          </div>
        ) : (
          <div className="rc-entries-list">
            {entries.map((entry) => {
              const isExpanded = expandedEntryId === entry.id;
              const ttlTone =
                entry.ttl_seconds < 0
                  ? "slate"
                  : entry.ttl_seconds < 120
                  ? "rose"
                  : entry.ttl_seconds < 600
                  ? "amber"
                  : "emerald";

              return (
                <div
                  key={entry.key}
                  className={`rc-entry-row ${isExpanded ? "expanded" : ""}`}
                >
                  <div className="rc-entry-main">
                    <button
                      type="button"
                      className="rc-entry-toggle"
                      onClick={() =>
                        setExpandedEntryId(isExpanded ? null : entry.id)
                      }
                      aria-label={isExpanded ? "Collapse entry" : "Expand entry"}
                    >
                      {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                    </button>

                    <div
                      className="rc-entry-body"
                      onClick={() =>
                        setExpandedEntryId(isExpanded ? null : entry.id)
                      }
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setExpandedEntryId(isExpanded ? null : entry.id);
                        }
                      }}
                    >
                      <div className="rc-entry-query">{entry.original_query}</div>
                      <div className="rc-entry-preview">{entry.response}</div>
                    </div>

                    <div className="rc-entry-meta">
                      <span className="rc-mini-pill blue" title="Cache hits served">
                        {entry.hit_count} hits
                      </span>
                      <span className={`rc-mini-pill ${ttlTone}`} title="Remaining TTL">
                        <Clock size={11} />
                        {formatDurationSeconds(entry.ttl_seconds)}
                      </span>
                      <span className="rc-entry-size">
                        {formatBytes(entry.size_bytes)}
                      </span>
                    </div>

                    <div className="rc-entry-actions">
                      <button
                        type="button"
                        className="kb-doc-icon-btn"
                        title="Edit response or extend TTL"
                        onClick={() => openEditModal(entry)}
                      >
                        <Edit3 size={14} />
                      </button>
                      <button
                        type="button"
                        className="kb-doc-icon-btn danger"
                        title="Evict entry from Redis"
                        disabled={deletingEntryId === entry.id}
                        onClick={() => handleDeleteEntry(entry)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="rc-entry-detail">
                      <div className="rc-entry-detail-meta">
                        <span>
                          Key: <code>{entry.key}</code>
                        </span>
                        <span>Created: {formatTimestamp(entry.created_at)}</span>
                        {entry.last_hit_at > 0 && (
                          <span>Last hit: {formatTimestamp(entry.last_hit_at)}</span>
                        )}
                      </div>
                      <div className="rc-entry-full-answer">{entry.response}</div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Row 5: Recent Gateway Activity Log */}
      <section className="rc-card">
        <div className="rc-card-header">
          <div className="rc-card-title-group">
            <div className="rc-card-icon slate">
              <Activity size={18} />
            </div>
            <div>
              <h3>Recent Cache Lookup Log</h3>
              <p>Latest 50 requests evaluated by the DoW Defense Gateway</p>
            </div>
          </div>
        </div>

        {!telemetry.recent_events?.length ? (
          <div className="rc-empty-box compact">
            <p>No recent gateway events logged yet.</p>
          </div>
        ) : (
          <div className="table-container">
            <table className="modern-table rc-log-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Status</th>
                  <th>Incoming Query</th>
                  <th>Matched Cached Query</th>
                  <th>Similarity</th>
                  <th>Engine</th>
                  <th>Latency</th>
                </tr>
              </thead>
              <tbody>
                {telemetry.recent_events.slice(0, 15).map((ev) => (
                  <tr key={ev.id}>
                    <td className="rc-nowrap">{formatTimestamp(ev.timestamp)}</td>
                    <td>
                      <span className={`rc-status-tag ${ev.status.toLowerCase()}`}>
                        {ev.status}
                      </span>
                    </td>
                    <td className="rc-cell-clip" title={ev.query}>
                      {ev.query}
                    </td>
                    <td className="rc-cell-clip muted" title={ev.matched_query || "-"}>
                      {ev.matched_query || "—"}
                    </td>
                    <td className="rc-nowrap">
                      {ev.similarity_score > 0
                        ? `${(ev.similarity_score * 100).toFixed(1)}%`
                        : "—"}
                    </td>
                    <td className="rc-nowrap">
                      <span className="rc-mini-pill slate">
                        {ev.algorithm}/{ev.metric}
                      </span>
                    </td>
                    <td className="rc-nowrap rc-mono">{ev.latency_ms} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Modal: Seed / Warm Cache Entry */}
      {showSeedModal && (
        <div
          className="rc-modal-overlay"
          onClick={() => !seeding && setShowSeedModal(false)}
        >
          <div className="rc-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="rc-modal-head">
              <div>
                <h3>Warm Semantic Cache Entry</h3>
                <p>Pre-embed a verified FAQ answer directly into Redis Stack</p>
              </div>
              <button
                type="button"
                className="rc-modal-close"
                onClick={() => setShowSeedModal(false)}
                disabled={seeding}
              >
                <X size={18} />
              </button>
            </div>

            <form className="rc-modal-body" onSubmit={handleSeedSubmit}>
              <div className="rc-field">
                <label htmlFor="rc-seed-query">Canonical User Question</label>
                <input
                  id="rc-seed-query"
                  type="text"
                  className="rc-input"
                  placeholder="e.g. Bagaimana cara mendaftar sidang proposal di ULT?"
                  value={seedForm.query}
                  onChange={(e) =>
                    setSeedForm((prev) => ({ ...prev, query: e.target.value }))
                  }
                  required
                />
              </div>

              <div className="rc-field">
                <label htmlFor="rc-seed-resp">Verified Cached Answer</label>
                <textarea
                  id="rc-seed-resp"
                  rows={5}
                  className="rc-textarea"
                  placeholder="Enter the exact answer to return on semantic cache hits..."
                  value={seedForm.response}
                  onChange={(e) =>
                    setSeedForm((prev) => ({ ...prev, response: e.target.value }))
                  }
                  required
                />
              </div>

              <div className="rc-field">
                <div className="rc-field-label-row">
                  <label htmlFor="rc-seed-ttl">TTL (seconds)</label>
                  <span className="rc-field-hint">
                    {formatDurationSeconds(seedForm.ttl_seconds)}
                  </span>
                </div>
                <div className="rc-ttl-row">
                  <input
                    id="rc-seed-ttl"
                    type="number"
                    min={30}
                    max={2592000}
                    className="rc-input"
                    value={seedForm.ttl_seconds}
                    onChange={(e) =>
                      setSeedForm((prev) => ({
                        ...prev,
                        ttl_seconds: parseInt(e.target.value, 10) || 3600,
                      }))
                    }
                  />
                  <div className="rc-preset-group">
                    {TTL_PRESETS.map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        className={`rc-preset-btn ${
                          Number(seedForm.ttl_seconds) === p.seconds ? "active" : ""
                        }`}
                        onClick={() =>
                          setSeedForm((prev) => ({ ...prev, ttl_seconds: p.seconds }))
                        }
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="rc-modal-actions">
                <button
                  type="button"
                  className="rc-btn-ghost"
                  onClick={() => setShowSeedModal(false)}
                  disabled={seeding}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rc-btn-primary"
                  disabled={
                    seeding || !seedForm.query.trim() || !seedForm.response.trim()
                  }
                >
                  {seeding ? "Embedding & Storing..." : "Embed & Store Entry"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Edit Existing Cache Entry */}
      {editingEntry && (
        <div
          className="rc-modal-overlay"
          onClick={() => !savingEdit && setEditingEntry(null)}
        >
          <div className="rc-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="rc-modal-head">
              <div>
                <h3>Edit Cached Entry</h3>
                <p>Update cached answer text or extend key expiration</p>
              </div>
              <button
                type="button"
                className="rc-modal-close"
                onClick={() => setEditingEntry(null)}
                disabled={savingEdit}
              >
                <X size={18} />
              </button>
            </div>

            <form className="rc-modal-body" onSubmit={handleEditSubmit}>
              <div className="rc-field">
                <label>Indexed Query (Vector Anchor)</label>
                <div className="rc-readonly-box">{editingEntry.original_query}</div>
              </div>

              <div className="rc-field">
                <label htmlFor="rc-edit-resp">Cached Answer</label>
                <textarea
                  id="rc-edit-resp"
                  rows={6}
                  className="rc-textarea"
                  value={editForm.response}
                  onChange={(e) =>
                    setEditForm((prev) => ({ ...prev, response: e.target.value }))
                  }
                  required
                />
              </div>

              <div className="rc-field">
                <div className="rc-field-label-row">
                  <label htmlFor="rc-edit-ttl">Reset TTL (seconds)</label>
                  <span className="rc-field-hint">
                    {formatDurationSeconds(editForm.ttl_seconds)}
                  </span>
                </div>
                <div className="rc-ttl-row">
                  <input
                    id="rc-edit-ttl"
                    type="number"
                    min={30}
                    max={2592000}
                    className="rc-input"
                    value={editForm.ttl_seconds}
                    onChange={(e) =>
                      setEditForm((prev) => ({
                        ...prev,
                        ttl_seconds: parseInt(e.target.value, 10) || 3600,
                      }))
                    }
                  />
                  <div className="rc-preset-group">
                    {TTL_PRESETS.map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        className={`rc-preset-btn ${
                          Number(editForm.ttl_seconds) === p.seconds ? "active" : ""
                        }`}
                        onClick={() =>
                          setEditForm((prev) => ({ ...prev, ttl_seconds: p.seconds }))
                        }
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="rc-modal-actions">
                <button
                  type="button"
                  className="rc-btn-ghost"
                  onClick={() => setEditingEntry(null)}
                  disabled={savingEdit}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rc-btn-primary"
                  disabled={savingEdit || !editForm.response.trim()}
                >
                  {savingEdit ? "Saving..." : "Save Changes"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default RedisCacheDashboard;
