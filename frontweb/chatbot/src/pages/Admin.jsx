import { useState, useEffect, useRef, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import { supabase } from "../SupabaseClient";
import { useModal } from "../components/ModalContext";
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer, PieChart, Pie, Cell, Legend } from 'recharts';
import { Users, MessageSquare, Clock, Star, LogOut, UploadCloud, FileText, CheckCircle2, Trash2, RefreshCw, ExternalLink } from 'lucide-react';

import "../styles/admin.css";

const API_BASE_URL = import.meta.env.VITE_API_URL || "https://api.kurunabot.my.id";
const COLORS = ['#10b981', '#3b82f6', '#f59e0b', '#ef4444'];

const KNOWLEDGE_CATEGORIES = [
  { id: 'CAT_REGULASI', label: 'Peraturan Akademik' },
  { id: 'CAT_PANDUAN', label: 'Panduan ULT' },
  { id: 'CAT_PERSURATAN', label: 'Layanan Persuratan' },
  { id: 'CAT_SIDANG', label: 'Layanan Sidang' },
  { id: 'CAT_WISUDA', label: 'Layanan Wisuda' },
  { id: 'CAT_UMUM', label: 'Informasi Umum' },
];

function AdminPage() {
  const navigate = useNavigate();
  const { showConfirm, showAlert } = useModal();
  const fileInputRef = useRef(null);
  const [file, setFile] = useState(null);
  const [docTitle, setDocTitle] = useState('');
  const [docCategory, setDocCategory] = useState('CAT_REGULASI');
  const [docDownloadUrl, setDocDownloadUrl] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [knowledgeDocs, setKnowledgeDocs] = useState([]);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [deletingDocId, setDeletingDocId] = useState(null);
  const [docsError, setDocsError] = useState('');

  const [platformFilter, setPlatformFilter] = useState('all'); // 'all', 'web', 'telegram'

  const [rawData, setRawData] = useState({
    webSessions: [],
    webMessages: [],
    tgSessions: [],
    tgMessages: []
  });

  // Dashboard Metrics
  const [metrics, setMetrics] = useState({
    totalSessions: 0,
    activeUsers: 0,
    avgDuration: "0m 0s",
    csatScore: "0.0",
    fallbackRate: 0,
    handoverRate: 0,
    avgResponseTime: 0,
    breakdown: null
  });

  const [chartData, setChartData] = useState([]);
  const [csatData, setCsatData] = useState([]);
  const [failedQuestions, setFailedQuestions] = useState([]);

  const fetchKnowledgeDocuments = useCallback(async () => {
    setLoadingDocs(true);
    setDocsError('');
    try {
      const res = await axios.get(`${API_BASE_URL}/knowledge/documents`, {
        timeout: 10000,
      });
      console.table(
  (res.data?.documents || []).map((doc) => ({
    document_id: doc.document_id,
    title: doc.title,
    file_name: doc.file_name,
    chunk_count: doc.chunk_count,
  }))
);
      setKnowledgeDocs(res.data?.documents || []);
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

  useEffect(() => {
    fetchDashboardData();
    fetchKnowledgeDocuments();
  }, [fetchKnowledgeDocuments]);

  useEffect(() => {
    calculateMetrics();
  }, [rawData, platformFilter]);

  const fetchDashboardData = async () => {
    try {
      const [
        { data: historyData },
        { data: messagesData },
        { data: tgHistoryData },
        { data: tgMessagesData }
      ] = await Promise.all([
        supabase.from('chat_history').select('*'),
        supabase.from('chat_messages').select('*'),
        supabase.from('telegram_conversations').select('*'),
        supabase.from('telegram_messages').select('*')
      ]);

      setRawData({
        webSessions: historyData || [],
        webMessages: messagesData || [],
        tgSessions: tgHistoryData || [],
        tgMessages: tgMessagesData || []
      });

    } catch (err) {
      console.error("Error fetching dashboard data:", err);
    }
  };

  const calculateMetrics = () => {
    // Helper to calculate breakdown stats for a specific platform
    const getStats = (sessions, messages, userIdField, platform) => {
      let unique = new Set();
      let totalDur = 0;
      let durCount = 0;
      sessions.forEach(s => {
        if (s[userIdField]) unique.add(s[userIdField]);
        if (s.updated_at && s.created_at) {
          const ms = new Date(s.updated_at) - new Date(s.created_at);
          if (ms > 0 && ms < 86400000) { totalDur += ms; durCount++; }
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
      let rCount = 0, rTotal = 0;
      messages.forEach(m => {
        if (m.role !== 'user') {
          let normalizedRating = m.rating;
          if (platform === 'telegram' && m.rating !== null && m.rating !== undefined) {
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
        csat: rCount > 0 ? (rTotal / rCount).toFixed(1) : "0.0"
      };
    };

    const webStats = getStats(rawData.webSessions, rawData.webMessages, 'user_id', 'web');
    const tgStats = getStats(rawData.tgSessions, rawData.tgMessages, 'telegram_id', 'telegram');

    let activeSessions = [];
    let activeMessages = [];

    if (platformFilter === 'all' || platformFilter === 'web') {
      activeSessions = [...activeSessions, ...rawData.webSessions.map(s => ({...s, platform_user_id: s.user_id}))];
      activeMessages = [...activeMessages, ...rawData.webMessages.map(m => ({...m, platform: 'web'}))];
    }
    if (platformFilter === 'all' || platformFilter === 'telegram') {
      activeSessions = [...activeSessions, ...rawData.tgSessions.map(s => ({...s, platform_user_id: s.telegram_id}))];
      activeMessages = [...activeMessages, ...rawData.tgMessages.map(m => ({...m, platform: 'telegram'}))];
    }

    let totalSessions = 0;
    let uniqueUsers = new Set();
    let totalDurationMs = 0;
    let sessionsWithDuration = 0;

    if (activeSessions.length > 0) {
      totalSessions = activeSessions.length;
      activeSessions.forEach(session => {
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
    const avgDurationMs = sessionsWithDuration > 0 ? totalDurationMs / sessionsWithDuration : 0;
    
    let formattedDuration = "0s";
    if (avgDurationMs > 0) {
      const hours = Math.floor(avgDurationMs / 3600000);
      const minutes = Math.floor((avgDurationMs % 3600000) / 60000);
      const seconds = Math.floor((avgDurationMs % 60000) / 1000);
      
      if (hours > 0) {
        formattedDuration = `${hours}h ${minutes}m`;
      } else if (minutes > 0) {
        formattedDuration = `${minutes}m ${seconds}s`;
      } else {
        formattedDuration = `${seconds}s`;
      }
    }

    let totalRatings = 0;
    let ratingCount = 0;
    let fallbacks = 0;
    let handovers = 0;
    let totalResponseTime = 0;
    let botMessagesCount = 0;
    
    let hourCounts = Array(24).fill(0);
    let csatDistribution = { 'Very Satisfied': 0, 'Satisfied': 0, 'Neutral': 0, 'Dissatisfied': 0, 'Very Dissatisfied': 0 };
    let failedQMap = {};

    if (activeMessages.length > 0) {
      activeMessages.forEach(msg => {
        // Time volume mapping
        const hour = new Date(msg.created_at).getHours();
        hourCounts[hour]++;

        if (msg.role !== 'user') {
          botMessagesCount++;
          if (msg.is_fallback) {
            fallbacks++;
            // Track failed questions
            const reason = msg.fallback_reason || 'Out of domain';
            if (failedQMap[reason]) {
              failedQMap[reason].frequency++;
            } else {
              failedQMap[reason] = { 
                question: "Failed Query (View logs)", 
                frequency: 1, 
                reason: reason 
              };
            }
          }
          if (msg.is_handover) handovers++;
          if (msg.response_time_ms) totalResponseTime += msg.response_time_ms;
          
          // CSAT Calculation
          let normalizedRating = msg.rating;
          if (msg.platform === 'telegram' && msg.rating !== null && msg.rating !== undefined) {
            normalizedRating = msg.rating === 1 ? 5 : 3;
          }

          if (normalizedRating > 0) {
            totalRatings += normalizedRating;
            ratingCount++;
            
            if (normalizedRating === 5) csatDistribution['Very Satisfied']++;
            else if (normalizedRating === 4) csatDistribution['Satisfied']++;
            else if (normalizedRating === 3) csatDistribution['Neutral']++;
            else if (normalizedRating === 2) csatDistribution['Dissatisfied']++;
            else if (normalizedRating === 1) csatDistribution['Very Dissatisfied']++;
          }
        }
      });
    }

    const csatScore = ratingCount > 0 ? (totalRatings / ratingCount).toFixed(1) : "0.0";
    const fallbackRate = botMessagesCount > 0 ? Math.round((fallbacks / botMessagesCount) * 100) : 0;
    const handoverRate = botMessagesCount > 0 ? Math.round((handovers / botMessagesCount) * 100) : 0;
    const avgResponseTime = botMessagesCount > 0 ? Math.round(totalResponseTime / botMessagesCount) : 0;

    const formattedChartData = hourCounts.map((count, index) => ({
      time: `${index.toString().padStart(2, '0')}:00`,
      volume: count
    }));

    const formattedCsatData = [
      { name: 'Very Satisfied', value: csatDistribution['Very Satisfied'] },
      { name: 'Satisfied', value: csatDistribution['Satisfied'] },
      { name: 'Neutral', value: csatDistribution['Neutral'] },
      { name: 'Dissatisfied', value: csatDistribution['Dissatisfied'] + csatDistribution['Very Dissatisfied'] },
    ].filter(item => item.value > 0);

    if (formattedCsatData.length === 0) {
      formattedCsatData.push({ name: 'No Data', value: 1 });
    }

    const formattedFailedQuestions = Object.values(failedQMap).sort((a, b) => b.frequency - a.frequency).slice(0, 5);

    setMetrics({
      totalSessions,
      activeUsers,
      avgDuration: formattedDuration,
      csatScore,
      fallbackRate,
      handoverRate,
      avgResponseTime,
      breakdown: { web: webStats, telegram: tgStats }
    });
    
    setChartData(formattedChartData);
    setCsatData(formattedCsatData);
    setFailedQuestions(formattedFailedQuestions);
  };

  const handleLogout = async () => {
    const confirmed = await showConfirm("Are you sure you want to log out?", {
      title: "Log Out",
      confirmText: "Log Out",
      cancelText: "Cancel",
      variant: "danger"
    });
    if (confirmed) {
      await supabase.auth.signOut();
      localStorage.removeItem('userRole');
      navigate('/');
    }
  };

  const handleSelectFile = (selectedFile) => {
    if (!selectedFile) return;
    setFile(selectedFile);
    const inferredTitle = selectedFile.name
      .replace(/\.[^/.]+$/, '')
      .replace(/[_-]+/g, ' ')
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
        variant: "warning"
      });
      return;
    }
    setUploading(true);
    const formData = new FormData();
    formData.append("file", file);
    if (docTitle.trim()) formData.append("title", docTitle.trim());
    formData.append("category_id", docCategory);
    if (docDownloadUrl.trim()) formData.append("download_url", docDownloadUrl.trim());

    try {
      const res = await axios.post(`${API_BASE_URL}/upload`, formData, {
        headers: { "Content-Type": "multipart/form-data" },
        timeout: 180000,
      });
      const data = res.data || {};
      console.log("UPLOAD STATUS:", res.status);
console.log("UPLOAD RESPONSE FULL:", JSON.stringify(res.data, null, 2));
console.log("UPLOAD RESPONSE KEYS:", Object.keys(res.data || {}));
      console.log("UPLOAD RESPONSE:", res.status, res.data);
      await showAlert(
        `${data.message || "Document uploaded & embedded successfully!"}\n\nID: ${data.document_id || "-"}\nChunks: ${data.chunks_created ?? "-"} | Pages: ${data.pages_processed ?? "-"}`,
        {
          title: "Upload Complete",
          variant: "success"
        }
      );
      setFile(null);
      setDocTitle('');
      setDocDownloadUrl('');
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      await fetchKnowledgeDocuments();
    } catch (err) {
      console.error("Upload Error:", err);
      console.log("UPLOAD ERROR CODE:", err.code);
console.log("UPLOAD ERROR STATUS:", err.response?.status);
console.log("UPLOAD ERROR DATA:", err.response?.data);
console.log("UPLOAD ERROR MESSAGE:", err.message);
console.log("UPLOAD ERROR URL:", err.config?.url);
      const detail =
        err.response?.data?.detail ||
        (err.code === 'ERR_NETWORK'
          ? `Tidak dapat terhubung ke backend (${API_BASE_URL}). Pastikan FastAPI server & Qdrant sedang berjalan.`
          : err.message || "Error during file upload.");
      await showAlert(detail, {
        title: "Upload Failed",
        variant: "danger"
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
    console.log("DELETE DOCUMENT:", doc);
console.log("DELETE ID:", doc.document_id);
    try {
      await axios.delete(
        `${API_BASE_URL}/knowledge/documents/${encodeURIComponent(doc.document_id)}`
      );
      await fetchKnowledgeDocuments();
      await showAlert(`Dokumen "${doc.title}" berhasil dihapus dari Knowledge Base.`, {
        title: "Document Deleted",
        variant: "success",
      });
    } catch (err) {
      console.error("Delete document error:", err);
      await showAlert(
        err.response?.data?.detail || "Gagal menghapus dokumen dari Knowledge Base.",
        {
          title: "Delete Failed",
          variant: "danger",
        }
      );
    } finally {
      setDeletingDocId(null);
    }
  };

  return (
    <div className="admin-layout">
      <main className="admin-main">
        
        {/* Header */}
        <header className="admin-header">
          <div className="header-title">
            <h1>Analytics Overview</h1>
            <p>Monitor your chatbot's performance and knowledge base.</p>
          </div>
          <div className="header-actions">
            <div className="admin-profile">
              <div className="admin-avatar">AD</div>
              <div className="admin-info">
                <h3>Administrator</h3>
                <p>System Admin</p>
              </div>
            </div>
            <button className="btn-logout" onClick={handleLogout}>
              <LogOut size={18} /> Logout
            </button>
          </div>
        </header>

        {/* Platform Toggle */}
        <div className="platform-toggle">
          <button 
            className={`toggle-btn ${platformFilter === 'all' ? 'active' : ''}`}
            onClick={() => setPlatformFilter('all')}
          >
            All Platforms
          </button>
          <button 
            className={`toggle-btn ${platformFilter === 'web' ? 'active' : ''}`}
            onClick={() => setPlatformFilter('web')}
          >
            Web Chat
          </button>
          <button 
            className={`toggle-btn ${platformFilter === 'telegram' ? 'active' : ''}`}
            onClick={() => setPlatformFilter('telegram')}
          >
            Telegram
          </button>
        </div>

        {metrics.totalSessions === 0 && (
          <div style={{ background: '#fef2f2', border: '1px solid #fca5a5', padding: '1rem', borderRadius: '0.5rem', marginBottom: '1.5rem', color: '#ef4444' }}>
            <strong>⚠️ No Data Found:</strong> Your Supabase tables are either completely empty for this platform, or Row Level Security (RLS) is blocking the admin from reading the data. Send a test message in the chatbot first, and if it still doesn't show up, check your Supabase RLS policies.
          </div>
        )}

        {/* Executive Overview */}
        <div className="metrics-grid">
          <div className="metric-card">
            <div className="metric-header">
              <h3 className="metric-title">Total Sessions</h3>
              <div className="metric-icon-wrapper blue"><MessageSquare size={20} /></div>
            </div>
            <p className="metric-value">{metrics.totalSessions}</p>
            {platformFilter === 'all' && metrics.breakdown ? (
              <div className="platform-breakdown">
                <span>🌐 Web: {metrics.breakdown.web.sessions}</span>
                <span>✈️ TG: {metrics.breakdown.telegram.sessions}</span>
              </div>
            ) : (
              <div className="metric-badge positive">+12% from last month</div>
            )}
          </div>

          <div className="metric-card">
            <div className="metric-header">
              <h3 className="metric-title">Active Users</h3>
              <div className="metric-icon-wrapper green"><Users size={20} /></div>
            </div>
            <p className="metric-value">{metrics.activeUsers}</p>
            {platformFilter === 'all' && metrics.breakdown ? (
              <div className="platform-breakdown">
                <span>🌐 Web: {metrics.breakdown.web.users}</span>
                <span>✈️ TG: {metrics.breakdown.telegram.users}</span>
              </div>
            ) : (
              <div className="metric-badge neutral">Current active</div>
            )}
          </div>

          <div className="metric-card">
            <div className="metric-header">
              <h3 className="metric-title">Average Duration</h3>
              <div className="metric-icon-wrapper purple"><Clock size={20} /></div>
            </div>
            <p className="metric-value">{metrics.avgDuration}</p>
            {platformFilter === 'all' && metrics.breakdown ? (
              <div className="platform-breakdown">
                <span>🌐 Web: {metrics.breakdown.web.duration}</span>
                <span>✈️ TG: {metrics.breakdown.telegram.duration}</span>
              </div>
            ) : (
              <div className="metric-badge neutral">Per session</div>
            )}
          </div>

          <div className="metric-card">
            <div className="metric-header">
              <h3 className="metric-title">CSAT Score</h3>
              <div className="metric-icon-wrapper orange"><Star size={20} /></div>
            </div>
            <p className="metric-value">{metrics.csatScore}</p>
            {platformFilter === 'all' && metrics.breakdown ? (
              <div className="platform-breakdown">
                <span>🌐 Web: {metrics.breakdown.web.csat}</span>
                <span>✈️ TG: {metrics.breakdown.telegram.csat}</span>
              </div>
            ) : (
              <div className="metric-badge positive">Excellent</div>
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
                <AreaChart data={chartData} margin={{ top: 10, right: 30, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="colorVolume" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.3}/>
                      <stop offset="95%" stopColor="#3b82f6" stopOpacity={0}/>
                    </linearGradient>
                  </defs>
                  <XAxis dataKey="time" axisLine={false} tickLine={false} tick={{fill: '#64748b', fontSize: 12}} dy={10} />
                  <YAxis axisLine={false} tickLine={false} tick={{fill: '#64748b', fontSize: 12}} />
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                  <RechartsTooltip contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}/>
                  <Area type="monotone" dataKey="volume" stroke="#3b82f6" strokeWidth={3} fillOpacity={1} fill="url(#colorVolume)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="chart-card">
            <div className="chart-header">
              <h3>Bot Quality Analysis</h3>
              <p>Friction & Performance indicators</p>
            </div>
            <div className="quality-metrics">
              
              <div className="quality-item">
                <div className="quality-header">
                  <span>Fallback Rate</span>
                  <span>{metrics.fallbackRate}%</span>
                </div>
                <div className="progress-bar-bg">
                  <div className={`progress-bar-fill ${metrics.fallbackRate > 20 ? 'danger' : 'warning'}`} style={{ width: `${metrics.fallbackRate}%` }}></div>
                </div>
                <span className="quality-target">Target: &lt; 15%</span>
              </div>

              <div className="quality-item">
                <div className="quality-header">
                  <span>Handover Rate</span>
                  <span>{metrics.handoverRate}%</span>
                </div>
                <div className="progress-bar-bg">
                  <div className={`progress-bar-fill ${metrics.handoverRate > 10 ? 'danger' : 'warning'}`} style={{ width: `${metrics.handoverRate}%` }}></div>
                </div>
                <span className="quality-target">Target: &lt; 10%</span>
              </div>

              <div className="speed-metric">
                <div className="speed-value">{metrics.avgResponseTime} <span style={{fontSize: '1rem', color: '#64748b'}}>ms</span></div>
                <div className="speed-status"><div className="dot"></div> Very Fast</div>
                <div className="quality-target" style={{marginTop: '0.2rem'}}>Average Response Speed</div>
              </div>

            </div>
          </div>
        </div>

        {/* Deep Dive Metrics & Upload */}
        <div className="bottom-grid">
          
          <div className="chart-card">
            <div className="chart-header">
              <h3>Top Failed Questions</h3>
              <p>Common questions triggering fallbacks</p>
            </div>
            <div className="table-container">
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
                      <td style={{fontWeight: 500}}>{item.question}</td>
                      <td>{item.frequency}</td>
                      <td><span className="reason-badge">{item.reason}</span></td>
                      <td><button className="btn-retrain">Retrain</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="chart-card">
            <div className="chart-header">
              <h3>CSAT Breakdown</h3>
              <p>Satisfaction Distribution</p>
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
                      <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                    ))}
                  </Pie>
                  <RechartsTooltip />
                  <Legend verticalAlign="bottom" height={36}/>
                </PieChart>
              </ResponsiveContainer>
            </div>
            
            <div style={{marginTop: '2rem'}}>
               <div className="chart-header">
                  <h3>Knowledge Base</h3>
                  <p>Upload PDF, DOCX, TXT, MD, or JSON files to index into Qdrant</p>
               </div>
               <div
                 className={`upload-zone ${isDragging ? 'dragging' : ''}`}
                 onDragOver={handleDragOver}
                 onDragLeave={handleDragLeave}
                 onDrop={handleDrop}
               >
                  <UploadCloud className="upload-icon" size={40} />
                  <h4>Upload Knowledge Document</h4>
                  <p>Drop file here or click to browse (.pdf, .docx, .txt, .md, .json)</p>
                  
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
                      <span>{file.name} ({(file.size / 1024).toFixed(1)} KB)</span>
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

                 <div className="kb-field">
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
                 {uploading ? "Extracting & Embedding into Qdrant..." : "Process & Embed Document"}
               </button>

               <div className="kb-docs-section">
                 <div className="kb-docs-header">
                   <h4>Indexed Knowledge ({knowledgeDocs.length})</h4>
                   <button
                     type="button"
                     className="kb-refresh-btn"
                     onClick={fetchKnowledgeDocuments}
                     disabled={loadingDocs}
                     title="Refresh documents"
                   >
                     <RefreshCw size={14} className={loadingDocs ? 'kb-spin' : ''} />
                     <span>Refresh</span>
                   </button>
                 </div>

                 {docsError ? (
                   <p className="kb-docs-error">{docsError}</p>
                 ) : loadingDocs && knowledgeDocs.length === 0 ? (
                   <p className="kb-docs-empty">Loading indexed documents...</p>
                 ) : knowledgeDocs.length === 0 ? (
                   <p className="kb-docs-empty">No documents indexed in Qdrant yet.</p>
                 ) : (
                   <div className="kb-docs-list">
                     {knowledgeDocs.map((doc) => (
                       <div key={doc.document_id} className="kb-doc-item">
                         <div className="kb-doc-info">
                           <div className="kb-doc-title" title={doc.title}>
                             {doc.title}
                           </div>
                           <div className="kb-doc-sub">
                             <span>{doc.file_name || doc.document_id}</span>
                             {doc.chunk_count ? <span>• {doc.chunk_count} chunks</span> : null}
                           </div>
                         </div>
                         <div className="kb-doc-actions">
                           {doc.download_url && (
                             <a
                               href={doc.download_url}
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

          </div>

        </div>

      </main>
    </div>
  );
}

export default AdminPage;