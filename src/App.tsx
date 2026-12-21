import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import './App.css';

interface LogEntry {
  timestamp: string;
  level: 'info' | 'error' | 'warning' | 'success';
  message: string;
}

interface PeriodStats {
  tasks: number;
  earned: number;
}

interface DailyStatEntry {
  date: string;
  label: string;
  tasks: number;
  earned: number;
}

interface StatsSummary {
  today: PeriodStats;
  week: PeriodStats;
  month: PeriodStats;
  allTime: PeriodStats;
  last7Days: DailyStatEntry[];
}

interface WorkerProxyConfig {
  server: string;
  hasPassword?: boolean;
  username?: string;
  password?: string;
}

type WorkerNetworkMode = 'direct' | 'proxy' | 'tor';

interface BotState {
  running: boolean;
  stats: {
    totalOrders: number;
    completedOrders: number;
    earned: number;
  };
  lastActivity?: string;
  logs: LogEntry[];
  pausedReason?: string | null;
  detectedIp?: string | null;
  torPort?: number | null;
}

interface WorkerState {
  id: string;
  name: string;
  targetAccount?: string;
  profileDirName: string;
  networkMode?: WorkerNetworkMode;
  proxy?: WorkerProxyConfig;
  queued?: boolean;
  bot: BotState;
}

interface DashboardState {
  workers: WorkerState[];
  history: StatsSummary;
  torInstalled?: boolean;
}

interface ToastMessage {
  level: 'info' | 'error' | 'warning' | 'success';
  text: string;
}

type LogFilter = 'all' | 'success' | 'warning' | 'error';

const API_URL = 'http://localhost:3001';
const WS_URL = 'ws://localhost:3001';
const HISTORY_STORAGE_KEY = 'pr_bot_history_stats';

const EMPTY_HISTORY: StatsSummary = {
  today: { tasks: 0, earned: 0 },
  week: { tasks: 0, earned: 0 },
  month: { tasks: 0, earned: 0 },
  allTime: { tasks: 0, earned: 0 },
  last7Days: [],
};

function loadCachedHistory(): StatsSummary {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return EMPTY_HISTORY;
    const parsed = JSON.parse(raw) as StatsSummary;
    if (parsed && parsed.today && parsed.week && parsed.month && parsed.allTime) {
      return parsed;
    }
    return EMPTY_HISTORY;
  } catch {
    return EMPTY_HISTORY;
  }
}

const LOG_LEVEL_LABELS: Record<LogEntry['level'], string> = {
  info: 'INFO',
  success: 'SUCCÈS',
  warning: 'ALERTE',
  error: 'ERREUR',
};

const LOG_FILTER_LABELS: Record<LogFilter, string> = {
  all: 'Tous',
  success: 'Succès',
  warning: 'Alertes',
  error: 'Erreurs',
};

interface DelayPreset {
  id: string;
  label: string;
  hint: string;
  min: number;
  max: number;
}

const DELAY_PRESETS: DelayPreset[] = [
  { id: 'fast', label: 'Rapide', hint: '5–10s', min: 5, max: 10 },
  { id: 'normal', label: 'Normal', hint: '10–20s', min: 10, max: 20 },
  { id: 'safe', label: 'Prudent', hint: '20–30s', min: 20, max: 30 },
  { id: 'slow', label: 'Très long', hint: '30–40s', min: 30, max: 40 },
];

function App() {
  const [taskFilter, setTaskFilter] = useState<'all' | 'follow' | 'like'>('all');
  const [delayPresetId, setDelayPresetId] = useState<string>('normal');
  const [maxTasks, setMaxTasks] = useState(20);
  const [workers, setWorkers] = useState<WorkerState[]>([]);
  const [selectedWorkerId, setSelectedWorkerId] = useState<string>('all');
  const [editingWorkerId, setEditingWorkerId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editTargetAccount, setEditTargetAccount] = useState('');
  const [editNetworkMode, setEditNetworkMode] = useState<WorkerNetworkMode>('direct');
  const [editProxyServer, setEditProxyServer] = useState('');
  const [editProxyUsername, setEditProxyUsername] = useState('');
  const [editProxyPassword, setEditProxyPassword] = useState('');
  const [torInstalled, setTorInstalled] = useState(true);
  const [loading, setLoading] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const [autoScroll, setAutoScroll] = useState(true);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [historyStats, setHistoryStats] = useState<StatsSummary>(() => loadCachedHistory());

  const logsEndRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((level: ToastMessage['level'], text: string) => {
    setToast({ level, text });
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
    }, 5000);
  }, []);

  const applyDashboard = useCallback((data: DashboardState) => {
    if (Array.isArray(data.workers)) {
      setWorkers(data.workers);
    }
    if (typeof data.torInstalled === 'boolean') {
      setTorInstalled(data.torInstalled);
    }
    if (data.history) {
      setHistoryStats(data.history);
      try {
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(data.history));
      } catch {
        // Ignorer les erreurs de quota localStorage
      }
    }
  }, []);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let unmounted = false;

    const loadInitialStatus = async () => {
      try {
        const res = (await fetch(`${API_URL}/api/status`).then((r) => r.json())) as DashboardState;
        if (unmounted) return;
        applyDashboard(res);
      } catch (error) {
        console.error('Échec du chargement initial :', error);
      }
    };

    void loadInitialStatus();

    const connectWebSocket = () => {
      if (unmounted) return;
      ws = new WebSocket(WS_URL);

      ws.onopen = () => {
        if (!unmounted) {
          setWsConnected(true);
        }
      };

      ws.onmessage = (event) => {
        const message = JSON.parse(event.data) as { type: string; data: DashboardState };
        if (message.type === 'dashboard' && message.data) {
          applyDashboard(message.data);
        }
      };

      ws.onerror = (error) => {
        console.error('Erreur WebSocket :', error);
      };

      ws.onclose = () => {
        if (!unmounted) {
          setWsConnected(false);
          reconnectTimer = setTimeout(connectWebSocket, 5000);
        }
      };
    };

    connectWebSocket();

    return () => {
      unmounted = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
    };
  }, [applyDashboard]);

  const currentBotConfig = useCallback(() => {
    const preset = DELAY_PRESETS.find((p) => p.id === delayPresetId) || DELAY_PRESETS[1];
    return {
      taskFilter,
      minDelaySec: preset.min,
      maxDelaySec: preset.max,
      maxTasks,
    };
  }, [delayPresetId, maxTasks, taskFilter]);

  const openWorkerBrowser = async (worker: WorkerState) => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/${worker.id}/open`, { method: 'POST' });
      const data = await response.json();
      if (response.ok) {
        showToast(
          'info',
          `Chromium ouvert pour ${worker.name}. Connectez-vous à son compte Instagram et PR.Social.`
        );
      } else {
        showToast('error', `Impossible d’ouvrir ${worker.name} : ${data.error}`);
      }
    } catch {
      showToast('error', 'Impossible de joindre le serveur backend');
    } finally {
      setLoading(false);
    }
  };

  const startWorker = async (worker: WorkerState) => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/${worker.id}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(currentBotConfig()),
      });
      const data = await response.json();
      if (response.ok) {
        showToast(
          data.queued ? 'info' : 'success',
          data.queued ? data.message || `${worker.name} en attente` : `${worker.name} démarré`
        );
      } else {
        showToast('error', `Échec du démarrage (${worker.name}) : ${data.error}`);
      }
    } catch {
      showToast('error', `Impossible de démarrer ${worker.name}`);
    } finally {
      setLoading(false);
    }
  };

  const stopWorker = async (worker: WorkerState) => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/${worker.id}/stop`, { method: 'POST' });
      const data = await response.json();
      if (response.ok) {
        showToast('info', data.message || `${worker.name} arrêté`);
      } else {
        showToast('error', `Impossible d’arrêter ${worker.name} : ${data.error}`);
      }
    } catch {
      showToast('error', `Impossible d’arrêter ${worker.name}`);
    } finally {
      setLoading(false);
    }
  };

  const resumeWorker = async (worker: WorkerState) => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/${worker.id}/resume`, { method: 'POST' });
      const data = await response.json();
      if (response.ok) {
        showToast('success', `${worker.name} repris`);
      } else {
        showToast('error', `Impossible de reprendre ${worker.name} : ${data.error}`);
      }
    } catch {
      showToast('error', `Impossible de reprendre ${worker.name}`);
    } finally {
      setLoading(false);
    }
  };

  const startAllWorkers = async () => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/start-all`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(currentBotConfig()),
      });
      const data = await response.json();
      if (response.ok) {
        showToast('success', data.message || 'Démarrage lancé');
      } else {
        showToast('error', `Erreur : ${data.error}`);
      }
    } catch {
      showToast('error', 'Impossible de démarrer les comptes');
    } finally {
      setLoading(false);
    }
  };

  const stopAllWorkers = async () => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/stop-all`, { method: 'POST' });
      const data = await response.json();
      if (response.ok) {
        showToast('info', data.message || 'Tous les comptes ont été arrêtés');
      } else {
        showToast('error', `Erreur : ${data.error}`);
      }
    } catch {
      showToast('error', 'Impossible d’arrêter les comptes');
    } finally {
      setLoading(false);
    }
  };

  const addWorker = async () => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `Compte ${workers.length + 1}` }),
      });
      const data = await response.json();
      if (response.ok) {
        if (data.dashboard) applyDashboard(data.dashboard);
        showToast('success', `${data.worker.name} ajouté`);
      } else {
        showToast('error', `Erreur : ${data.error}`);
      }
    } catch {
      showToast('error', 'Impossible d’ajouter un compte');
    } finally {
      setLoading(false);
    }
  };

  const saveWorkerEdit = async (workerId: string) => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/${workerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: editName,
          targetAccount: editTargetAccount,
          networkMode: editNetworkMode,
          proxy:
            editNetworkMode === 'proxy' && editProxyServer.trim()
              ? {
                  server: editProxyServer.trim(),
                  username: editProxyUsername.trim() || undefined,
                  password: editProxyPassword.trim() || undefined,
                }
              : null,
        }),
      });
      const data = await response.json();
      if (response.ok) {
        if (data.dashboard) applyDashboard(data.dashboard);
        setEditingWorkerId(null);
        showToast('success', 'Configuration réseau et compte mis à jour');
      } else {
        showToast('error', `Erreur : ${data.error}`);
      }
    } catch {
      showToast('error', 'Impossible de modifier ce compte');
    } finally {
      setLoading(false);
    }
  };

  const checkWorkerIp = async (worker: WorkerState) => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/${worker.id}/check-ip`, {
        method: 'POST',
      });
      const data = await response.json();
      if (response.ok) {
        if (data.dashboard) applyDashboard(data.dashboard);
        showToast('info', `${worker.name} — IP publique : ${data.ip}`);
      } else {
        showToast('error', `Échec vérification IP (${worker.name}) : ${data.error}`);
      }
    } catch {
      showToast('error', `Impossible de vérifier l’IP de ${worker.name}`);
    } finally {
      setLoading(false);
    }
  };

  const rotateWorkerTorIp = async (worker: WorkerState) => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/${worker.id}/tor/new-ip`, {
        method: 'POST',
      });
      const data = await response.json();
      if (response.ok) {
        if (data.dashboard) applyDashboard(data.dashboard);
        showToast('success', `${worker.name} — Nouvelle IP Tor : ${data.ip}`);
      } else {
        showToast('error', `Échec changement IP Tor (${worker.name}) : ${data.error}`);
      }
    } catch {
      showToast('error', `Impossible de renouveler l’IP Tor de ${worker.name}`);
    } finally {
      setLoading(false);
    }
  };

  const removeWorker = async (worker: WorkerState) => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/workers/${worker.id}`, { method: 'DELETE' });
      const data = await response.json();
      if (response.ok) {
        if (data.dashboard) applyDashboard(data.dashboard);
        if (selectedWorkerId === worker.id) {
          setSelectedWorkerId('all');
        }
        showToast('info', `${worker.name} supprimé`);
      } else {
        showToast('error', data.error || 'Suppression impossible');
      }
    } catch {
      showToast('error', 'Impossible de supprimer ce compte');
    } finally {
      setLoading(false);
    }
  };

  const resetHistoryStats = async () => {
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/stats/reset`, { method: 'POST' });
      const data = await response.json();
      if (response.ok) {
        const nextHistory = data.history || EMPTY_HISTORY;
        setHistoryStats(nextHistory);
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(nextHistory));
        showToast('info', 'Historique des gains réinitialisé');
      } else {
        showToast('error', `Échec de la réinitialisation : ${data.error}`);
      }
    } catch {
      localStorage.removeItem(HISTORY_STORAGE_KEY);
      setHistoryStats(EMPTY_HISTORY);
      showToast('info', 'Cache local des gains vidé');
    } finally {
      setLoading(false);
    }
  };

  const runningCount = workers.filter((w) => w.bot.running).length;
  const queuedCount = workers.filter((w) => w.queued && !w.bot.running).length;
  const pausedWorkers = workers.filter((w) => Boolean(w.bot.pausedReason));
  const anyRunning = runningCount > 0;

  const totalOrders = workers.reduce((sum, w) => sum + (w.bot.stats?.totalOrders ?? 0), 0);
  const completedOrders = workers.reduce((sum, w) => sum + (w.bot.stats?.completedOrders ?? 0), 0);
  const earned = workers.reduce((sum, w) => sum + (w.bot.stats?.earned ?? 0), 0);
  const completionRate = totalOrders > 0 ? Math.round((completedOrders / totalOrders) * 100) : 0;

  const logsSignature = useMemo(() => {
    const parts: string[] = [];
    for (const worker of workers) {
      parts.push(worker.id, worker.name);
      for (const entry of worker.bot.logs ?? []) {
        parts.push(entry.timestamp, entry.level, entry.message);
      }
    }
    return parts.join('\u0001');
  }, [workers]);

  const mergedLogs = useMemo(() => {
    const list: Array<LogEntry & { workerName: string; workerId: string }> = [];
    for (const worker of workers) {
      if (selectedWorkerId !== 'all' && worker.id !== selectedWorkerId) continue;
      for (const entry of worker.bot.logs ?? []) {
        if (logFilter !== 'all' && entry.level !== logFilter) continue;
        list.push({
          ...entry,
          workerName: worker.name,
          workerId: worker.id,
        });
      }
    }
    list.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return list;
    // `workers` est lu uniquement quand la signature des logs change.
    // Sinon le tri est ignoré même si le tableau de bord a été renvoyé.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logsSignature, logFilter, selectedWorkerId]);

  useEffect(() => {
    if (autoScroll && logsEndRef.current) {
      logsEndRef.current.scrollIntoView({ behavior: 'instant', block: 'end' });
    }
  }, [mergedLogs, autoScroll]);

  const globalStatusClass =
    pausedWorkers.length > 0 ? 'paused' : anyRunning ? 'running' : queuedCount > 0 ? 'queued' : 'stopped';
  const globalStatusLabel =
    pausedWorkers.length > 0
      ? `${pausedWorkers.length} en pause`
      : anyRunning
        ? `${runningCount}/${workers.length} actifs${queuedCount > 0 ? ` · ${queuedCount} en attente` : ''}`
        : queuedCount > 0
          ? `${queuedCount} en attente`
          : 'Tous à l’arrêt';

  return (
    <div className="app-shell">
      <div className="app-container">
        {/* Barre supérieure */}
        <header className="topbar">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
              </svg>
            </div>
            <div className="brand-text">
              <h1>PR.Social — Console Multi-Comptes</h1>
              <div className="brand-subtitle">
                Automatisation parallèle avec profils Chromium isolés
              </div>
            </div>
          </div>

          <div className="topbar-status">
            <span className={`pill ${wsConnected ? 'live' : 'offline'}`}>
              <span className="pill-dot" />
              {wsConnected ? 'WebSocket en direct' : 'Déconnecté'}
            </span>
            <span className={`pill ${globalStatusClass}`}>
              <span className="pill-dot" />
              {globalStatusLabel}
            </span>
          </div>
        </header>

        {/* Notification toast */}
        {toast && (
          <div className={`toast ${toast.level}`} role="status">
            <span>{toast.text}</span>
            <button
              type="button"
              className="toast-close"
              onClick={() => setToast(null)}
              aria-label="Fermer la notification"
            >
              ×
            </button>
          </div>
        )}

        {/* Bannières d'action requise par compte */}
        {pausedWorkers.map((worker) => (
          <div key={worker.id} className="alert-banner" role="alert">
            <div className="alert-banner-content">
              <div className="alert-banner-title">
                Action requise dans Chromium — {worker.name}
              </div>
              <div className="alert-banner-desc">{worker.bot.pausedReason}</div>
            </div>
            <button
              type="button"
              onClick={() => resumeWorker(worker)}
              disabled={loading}
              className="btn btn-primary"
            >
              Reprendre {worker.name}
            </button>
          </div>
        ))}

        {/* Espace principal : cockpit à gauche + console pleine hauteur à droite */}
        <main className="cockpit-grid">
          <div className="cockpit-left">
            {/* Indicateurs de session cumulés */}
            <section className="kpi-grid" aria-label="Statistiques de session">
              <div className="kpi-card">
                <span className="kpi-label">Tentées</span>
                <span className="kpi-value">{totalOrders}</span>
                <span className="kpi-meta">Sur {workers.length} comptes</span>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">Soumises</span>
                <span className="kpi-value success">{completedOrders}</span>
                <span className="kpi-meta">Envoyées en vérification</span>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">Gains session</span>
                <span className="kpi-value accent">${earned.toFixed(4)}</span>
                <span className="kpi-meta">Cumul des comptes</span>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">Réussite</span>
                <span className="kpi-value">{completionRate}%</span>
                <span className="kpi-meta">{runningCount} bot(s) actif(s)</span>
              </div>
            </section>

            {/* Aperçu des gains persistants */}
            <section className="panel" aria-label="Historique des gains">
              <div className="panel-header">
                <h2 className="panel-title">
                  Aperçu des gains
                  <span className="panel-badge">BD locale + Web</span>
                </h2>
                <button
                  type="button"
                  onClick={resetHistoryStats}
                  disabled={loading}
                  className="filter-chip"
                >
                  Réinitialiser
                </button>
              </div>
              <div className="panel-body history-body">
                <div className="history-grid">
                  <div className="history-card">
                    <span className="history-period">Aujourd’hui</span>
                    <span className="history-amount">${historyStats.today.earned.toFixed(4)}</span>
                    <span className="history-tasks">{historyStats.today.tasks} tâches</span>
                  </div>
                  <div className="history-card">
                    <span className="history-period">Cette semaine</span>
                    <span className="history-amount">${historyStats.week.earned.toFixed(4)}</span>
                    <span className="history-tasks">{historyStats.week.tasks} tâches</span>
                  </div>
                  <div className="history-card">
                    <span className="history-period">Ce mois</span>
                    <span className="history-amount">${historyStats.month.earned.toFixed(4)}</span>
                    <span className="history-tasks">{historyStats.month.tasks} tâches</span>
                  </div>
                  <div className="history-card">
                    <span className="history-period">Total cumulé</span>
                    <span className="history-amount accent">${historyStats.allTime.earned.toFixed(4)}</span>
                    <span className="history-tasks">{historyStats.allTime.tasks} tâches</span>
                  </div>
                </div>

                {historyStats.last7Days.length > 0 && (
                  <div className="chart-wrap">
                    <div className="chart-caption">7 derniers jours</div>
                    <div className="chart-bars">
                      {(() => {
                        const maxEarned = Math.max(
                          ...historyStats.last7Days.map((d) => d.earned),
                          0.0001
                        );
                        return historyStats.last7Days.map((day) => {
                          const heightPct = day.earned > 0 ? Math.max(10, Math.round((day.earned / maxEarned) * 100)) : 4;
                          return (
                            <div
                              key={day.date}
                              className="chart-col"
                              title={`${day.date} : $${day.earned.toFixed(4)} (${day.tasks} tâches)`}
                            >
                              <div className="chart-val">
                                {day.earned > 0 ? `$${day.earned.toFixed(3)}` : '—'}
                              </div>
                              <div className="chart-track">
                                <div
                                  className={`chart-fill ${day.earned > 0 ? 'has-val' : ''}`}
                                  style={{ height: `${heightPct}%` }}
                                />
                              </div>
                              <div className="chart-day">{day.label}</div>
                            </div>
                          );
                        });
                      })()}
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* Comptes configurés & Paramètres globaux côte à côte */}
            <div className="controls-row">
              {/* Comptes / Profils Chromium */}
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">
                  Comptes configurés
                  <span className="panel-badge">{workers.length}</span>
                </h2>
                <button
                  type="button"
                  onClick={addWorker}
                  disabled={loading}
                  className="filter-chip"
                >
                  + Ajouter
                </button>
              </div>

              <div className="panel-body workers-list">
                {workers.map((worker) => {
                  const statusClass = worker.bot.pausedReason
                    ? 'paused'
                    : worker.bot.running
                      ? 'running'
                      : worker.queued
                        ? 'queued'
                        : 'stopped';
                  const statusText = worker.bot.pausedReason
                    ? 'En pause'
                    : worker.bot.running
                      ? 'En cours'
                      : worker.queued
                        ? 'En attente'
                        : 'Arrêté';
                  const isEditing = editingWorkerId === worker.id;

                  return (
                    <div
                      key={worker.id}
                      className={`worker-card ${selectedWorkerId === worker.id ? 'selected' : ''}`}
                    >
                      <div className="worker-top">
                        <div className="worker-info">
                          <div className="worker-name-row">
                            <span className="worker-name">{worker.name}</span>
                            {worker.targetAccount && (
                              <span className="worker-handle">@{worker.targetAccount}</span>
                            )}
                          </div>
                          <div className="worker-sub">
                            {worker.bot.stats.completedOrders} soumises · $
                            {worker.bot.stats.earned.toFixed(4)}
                          </div>
                          <div className="worker-net">
                            {worker.networkMode === 'tor' ? (
                              <span className="net-pill tor">
                                Tor{worker.bot.torPort ? ` :${worker.bot.torPort}` : ' (auto)'}
                              </span>
                            ) : worker.networkMode === 'proxy' && worker.proxy?.server ? (
                              <span className="net-pill proxied">Proxy: {worker.proxy.server}</span>
                            ) : (
                              <span className="net-pill">IP directe</span>
                            )}
                            {worker.bot.detectedIp && (
                              <span className="net-ip">IP: {worker.bot.detectedIp}</span>
                            )}
                          </div>
                        </div>

                        <span className={`pill ${statusClass}`}>
                          <span className="pill-dot" />
                          {statusText}
                        </span>
                      </div>

                      {isEditing ? (
                        <div className="worker-edit">
                          <input
                            type="text"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            placeholder="Nom (ex. Compte 2)"
                            className="control"
                          />
                          <input
                            type="text"
                            value={editTargetAccount}
                            onChange={(e) => setEditTargetAccount(e.target.value)}
                            placeholder="@pseudo_instagram (optionnel)"
                            className="control"
                          />
                          <div className="net-mode-row" role="group" aria-label="Mode réseau">
                            {(
                              [
                                { id: 'direct', label: 'IP directe' },
                                { id: 'tor', label: 'Tor (auto)' },
                                { id: 'proxy', label: 'Proxy manuel' },
                              ] as const
                            ).map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => setEditNetworkMode(opt.id)}
                                className={`net-mode-btn ${editNetworkMode === opt.id ? 'active' : ''}`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                          {editNetworkMode === 'tor' && !torInstalled && (
                            <div className="tor-warning">
                              Tor non détecté. Linux : <code>sudo apt install -y tor</code> · Windows : téléchargez Tor Expert Bundle et renseignez <code>TOR_PATH</code> dans <code>server/.env</code> (voir README).
                            </div>
                          )}
                          {editNetworkMode === 'tor' && torInstalled && (
                            <div className="proxy-hint">
                              Un circuit Tor isolé sera démarré automatiquement pour ce navigateur.
                            </div>
                          )}
                          {editNetworkMode === 'proxy' && (
                            <>
                              <input
                                type="text"
                                value={editProxyServer}
                                onChange={(e) => setEditProxyServer(e.target.value)}
                                placeholder="Proxy : http://ip:port ou socks5://ip:port"
                                className="control"
                              />
                              <div className="proxy-auth-row">
                                <input
                                  type="text"
                                  value={editProxyUsername}
                                  onChange={(e) => setEditProxyUsername(e.target.value)}
                                  placeholder="Utilisateur proxy (opt.)"
                                  className="control"
                                />
                                <input
                                  type="password"
                                  value={editProxyPassword}
                                  onChange={(e) => setEditProxyPassword(e.target.value)}
                                  placeholder="Mot de passe (vide = inchangé)"
                                  className="control"
                                />
                              </div>
                              <div className="proxy-hint">
                                HTTP/HTTPS accepte identifiants ; SOCKS5 fonctionne sans mot de passe (ex. tunnel SSH).
                                Laissez l’utilisateur et le mot de passe vides pour conserver ceux déjà enregistrés.
                                {worker.proxy?.hasPassword ? ' Un mot de passe est déjà enregistré.' : ''}
                              </div>
                            </>
                          )}
                          <div className="worker-actions">
                            <button
                              type="button"
                              onClick={() => saveWorkerEdit(worker.id)}
                              disabled={loading}
                              className="btn btn-primary btn-sm"
                            >
                              Enregistrer
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingWorkerId(null)}
                              className="btn btn-secondary btn-sm"
                            >
                              Annuler
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="worker-actions">
                          <button
                            type="button"
                            onClick={() => openWorkerBrowser(worker)}
                            disabled={loading}
                            className="btn btn-secondary btn-sm"
                            title="Ouvrir le navigateur dédié pour se connecter"
                          >
                            Connexion
                          </button>
                          <button
                            type="button"
                            onClick={() => checkWorkerIp(worker)}
                            disabled={loading}
                            className="btn btn-secondary btn-sm"
                            title="Tester l’adresse IP publique de ce navigateur"
                          >
                            Vérifier IP
                          </button>
                          {worker.networkMode === 'tor' && (
                            <button
                              type="button"
                              onClick={() => rotateWorkerTorIp(worker)}
                              disabled={loading}
                              className="btn btn-secondary btn-sm"
                              title="Obtenir une nouvelle IP de sortie Tor pour ce compte"
                            >
                              Nouvelle IP
                            </button>
                          )}
                          {worker.bot.running || worker.queued ? (
                            <button
                              type="button"
                              onClick={() => stopWorker(worker)}
                              disabled={loading}
                              className="btn btn-danger btn-sm"
                            >
                              {worker.queued && !worker.bot.running ? 'Retirer' : 'Arrêter'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => startWorker(worker)}
                              disabled={loading}
                              className="btn btn-primary btn-sm"
                            >
                              Démarrer
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setEditingWorkerId(worker.id);
                              setEditName(worker.name);
                              setEditTargetAccount(worker.targetAccount || '');
                              setEditNetworkMode(
                                worker.networkMode || (worker.proxy?.server ? 'proxy' : 'direct')
                              );
                              setEditProxyServer(worker.proxy?.server || '');
                              setEditProxyUsername(worker.proxy?.username || '');
                              setEditProxyPassword('');
                            }}
                            disabled={worker.bot.running}
                            className="btn btn-secondary btn-sm"
                          >
                            Éditer
                          </button>
                          {workers.length > 1 && (
                            <button
                              type="button"
                              onClick={() => removeWorker(worker)}
                              disabled={loading || worker.bot.running}
                              className="btn btn-danger btn-sm"
                              aria-label={`Supprimer ${worker.name}`}
                            >
                              ×
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Paramètres & lancement global */}
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">Paramètres globaux</h2>
                <span className="panel-badge">Chromium</span>
              </div>

              <div className="panel-body">
                <div className="field">
                  <label className="field-label" htmlFor="task-filter">
                    Tâches à automatiser
                  </label>
                  <select
                    id="task-filter"
                    value={taskFilter}
                    onChange={(e) => setTaskFilter(e.target.value as 'all' | 'follow' | 'like')}
                    disabled={anyRunning}
                    className="control"
                  >
                    <option value="all">Abonnements &amp; Likes (Tout)</option>
                    <option value="follow">Abonnements uniquement</option>
                    <option value="like">Likes uniquement</option>
                  </select>
                </div>

                <div className="field">
                  <span className="field-label">Cadence entre les tâches</span>
                  <div className="preset-grid" role="group" aria-label="Cadence entre les tâches">
                    {DELAY_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setDelayPresetId(preset.id)}
                        disabled={anyRunning}
                        className={`preset-btn ${delayPresetId === preset.id ? 'active' : ''}`}
                      >
                        <span className="preset-title">{preset.label}</span>
                        <span className="preset-hint">{preset.hint}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="max-tasks">
                    Limite par session (par compte)
                  </label>
                  <input
                    id="max-tasks"
                    type="number"
                    min={1}
                    value={maxTasks}
                    onChange={(e) => setMaxTasks(Number(e.target.value))}
                    disabled={anyRunning}
                    className="control"
                  />
                </div>

                <div className="btn-row">
                  <button
                    type="button"
                    onClick={startAllWorkers}
                    disabled={loading || workers.length === 0 || runningCount + queuedCount === workers.length}
                    className="btn btn-primary"
                  >
                    Tout démarrer ({workers.length})
                  </button>
                  <button
                    type="button"
                    onClick={stopAllWorkers}
                    disabled={loading || (!anyRunning && queuedCount === 0)}
                    className="btn btn-danger"
                  >
                    Tout arrêter
                  </button>
                </div>
              </div>
            </section>
            </div>
          </div>

          {/* Journaux en direct à droite sur toute la hauteur */}
          <section className="panel logs-panel">
            <div className="panel-header">
              <h2 className="panel-title">
                Journaux d’exécution
                <span className="panel-badge">{mergedLogs.length}</span>
              </h2>

              <div className="log-toolbar">
                <select
                  aria-label="Filtrer par compte"
                  value={selectedWorkerId}
                  onChange={(e) => setSelectedWorkerId(e.target.value)}
                  className="filter-select"
                >
                  <option value="all">Tous les comptes</option>
                  {workers.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
                {(['all', 'success', 'warning', 'error'] as const).map((level) => (
                  <button
                    key={level}
                    type="button"
                    onClick={() => setLogFilter(level)}
                    className={`filter-chip ${logFilter === level ? 'active' : ''}`}
                  >
                    {LOG_FILTER_LABELS[level]}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setAutoScroll((prev) => !prev)}
                  className={`filter-chip ${autoScroll ? 'active' : ''}`}
                >
                  Défilement auto
                </button>
              </div>
            </div>

            <div className="logs-viewport">
              {mergedLogs.length === 0 ? (
                <div className="empty-state">Aucun journal correspondant à ce filtre.</div>
              ) : (
                mergedLogs.map((entry, index) => (
                  <div key={`${entry.workerId}-${entry.timestamp}-${index}`} className="log-line">
                    <span className="log-time">
                      {new Date(entry.timestamp).toLocaleTimeString('fr-FR')}
                    </span>
                    <span className={`log-tag ${entry.level}`}>
                      {LOG_LEVEL_LABELS[entry.level]}
                    </span>
                    <span className="log-msg">
                      <span className="log-worker">[{entry.workerName}]</span> {entry.message}
                    </span>
                  </div>
                ))
              )}
              <div ref={logsEndRef} />
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}

export default App;
