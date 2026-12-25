import { createServer } from 'node:http';
import express from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import { BrowserBot } from './browserBot.js';
import { StatsStore } from './statsStore.js';
import { TorManager } from './torManager.js';
import { WorkersStore } from './workersStore.js';
import type {
  BrowserBotConfig,
  DashboardState,
  PublicWorkerProxy,
  WorkerNetworkMode,
  WorkerProfile,
  WorkerProxyConfig,
  WorkerState,
} from './types.js';
import dotenv from 'dotenv';

dotenv.config();

const HOST = '127.0.0.1';
const ALLOWED_ORIGIN = 'http://localhost:5173';
const START_SPACING_MS = 15_000;

function readPositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.floor(parsed);
}

const app = express();
const PORT = readPositiveInt(process.env.PORT, 3001);
const WS_PORT = readPositiveInt(process.env.WS_PORT, PORT);
const MAX_CONCURRENT_BOTS = readPositiveInt(process.env.MAX_CONCURRENT_BOTS, 2);

app.use(cors({ origin: ALLOWED_ORIGIN }));
app.use(express.json());

const httpServer = createServer(app);
const wss =
  WS_PORT === PORT
    ? new WebSocketServer({ server: httpServer })
    : new WebSocketServer({ port: WS_PORT, host: HOST });

const statsStore = new StatsStore();
const torManager = new TorManager();
const workersStore = new WorkersStore();
const bots = new Map<string, BrowserBot>();
const clients: Set<WebSocket> = new Set();

interface QueuedStart {
  workerId: string;
  config: Partial<BrowserBotConfig>;
}

const startQueue: QueuedStart[] = [];
let lastLaunchAt = 0;
let queueGeneration = 0;
let pumping = false;
let queuePumpTimer: ReturnType<typeof setTimeout> | null = null;

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function toPublicProxy(proxy?: WorkerProxyConfig): PublicWorkerProxy | undefined {
  if (!proxy?.server) {
    return undefined;
  }
  return {
    server: proxy.server,
    hasPassword: Boolean(proxy.password),
  };
}

function toPublicWorker(profile: WorkerProfile): Omit<WorkerState, 'bot' | 'queued'> {
  const { proxy, ...rest } = profile;
  const publicProxy = toPublicProxy(proxy);
  return {
    ...rest,
    ...(publicProxy ? { proxy: publicProxy } : {}),
  };
}

function isQueued(workerId: string): boolean {
  return startQueue.some((item) => item.workerId === workerId);
}

function removeQueued(workerId: string): boolean {
  const index = startQueue.findIndex((item) => item.workerId === workerId);
  if (index === -1) {
    return false;
  }
  startQueue.splice(index, 1);
  return true;
}

function clearStartQueue(): void {
  startQueue.length = 0;
  queueGeneration += 1;
  if (queuePumpTimer) {
    clearTimeout(queuePumpTimer);
    queuePumpTimer = null;
  }
}

function runningBotCount(excludedWorkerId?: string): number {
  let count = 0;
  for (const [id, bot] of bots.entries()) {
    if (excludedWorkerId && id === excludedWorkerId) continue;
    if (bot.getState().running || bot.hasOpenBrowser()) {
      count += 1;
    }
  }
  return count;
}

function hasClosingBrowsers(): boolean {
  for (const bot of bots.values()) {
    if (bot.isClosing()) {
      return true;
    }
  }
  return false;
}

async function waitForClosingBrowsers(): Promise<void> {
  const closing = Array.from(bots.values()).filter((bot) => bot.isClosing());
  if (closing.length > 0) {
    await Promise.all(closing.map((bot) => bot.waitForClose()));
  }
}

function spacingWaitMs(): number {
  if (lastLaunchAt === 0) {
    return 0;
  }
  return Math.max(0, START_SPACING_MS - (Date.now() - lastLaunchAt));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function schedulePump(): void {
  if (startQueue.length === 0 || pumping || queuePumpTimer) {
    return;
  }
  if (hasClosingBrowsers()) {
    return;
  }
  const next = startQueue[0];
  if (!next || runningBotCount(next.workerId) >= MAX_CONCURRENT_BOTS) {
    return;
  }
  queuePumpTimer = setTimeout(() => {
    queuePumpTimer = null;
    void pumpQueue();
  }, spacingWaitMs());
}

async function pumpQueue(): Promise<void> {
  if (pumping) {
    return;
  }
  pumping = true;
  const generation = queueGeneration;
  try {
    while (generation === queueGeneration && startQueue.length > 0) {
      await waitForClosingBrowsers();
      if (generation !== queueGeneration || startQueue.length === 0) {
        break;
      }
      const peek = startQueue[0];
      if (runningBotCount(peek.workerId) >= MAX_CONCURRENT_BOTS) {
        break;
      }
      const waitMs = spacingWaitMs();
      if (waitMs > 0) {
        await delay(waitMs);
        if (generation !== queueGeneration || startQueue.length === 0) {
          break;
        }
        await waitForClosingBrowsers();
        if (generation !== queueGeneration || startQueue.length === 0) {
          break;
        }
        if (runningBotCount(startQueue[0].workerId) >= MAX_CONCURRENT_BOTS) {
          break;
        }
      }
      const next = startQueue.shift();
      if (!next) {
        break;
      }
      const bot = bots.get(next.workerId);
      if (!bot || bot.getState().running) {
        continue;
      }
      lastLaunchAt = Date.now();
      await bot.start(next.config);
      if (generation !== queueGeneration) {
        if (bot.getState().running) {
          await bot.stop();
        }
        break;
      }
    }
  } finally {
    pumping = false;
    broadcastDashboard();
    if (
      generation === queueGeneration &&
      startQueue.length > 0 &&
      runningBotCount(startQueue[0].workerId) < MAX_CONCURRENT_BOTS
    ) {
      schedulePump();
    }
  }
}

function enqueueStart(workerId: string, config: Partial<BrowserBotConfig>): void {
  if (!isQueued(workerId)) {
    startQueue.push({ workerId, config });
  }
}

function getDashboardState(): DashboardState {
  const workers: WorkerState[] = workersStore.list().map((profile) => {
    const bot = bots.get(profile.id);
    return {
      ...toPublicWorker(profile),
      queued: isQueued(profile.id),
      bot: bot
        ? bot.getState()
        : {
            running: false,
            stats: { totalOrders: 0, completedOrders: 0, earned: 0 },
            logs: [],
            pausedReason: null,
          },
    };
  });

  return {
    workers,
    history: statsStore.getSummary(),
    torInstalled: torManager.isInstalled(),
  };
}

let broadcastTimer: ReturnType<typeof setTimeout> | null = null;

function broadcastDashboard(): void {
  if (broadcastTimer) {
    return;
  }
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    const message = JSON.stringify({ type: 'dashboard', data: getDashboardState() });
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    }
  }, 500);
}

function createBotForProfile(profile: WorkerProfile): BrowserBot {
  const bot = new BrowserBot({
    id: profile.id,
    name: profile.name,
    profileDirName: profile.profileDirName,
    targetAccount: profile.targetAccount,
    networkMode: profile.networkMode,
    proxy: profile.proxy,
    statsStore,
    torManager,
  });
  bot.onStateUpdate(() => {
    broadcastDashboard();
    schedulePump();
  });
  bots.set(profile.id, bot);
  return bot;
}

for (const profile of workersStore.list()) {
  createBotForProfile(profile);
}

wss.on('connection', (ws, request) => {
  const origin = request.headers.origin;
  if (origin && origin !== ALLOWED_ORIGIN) {
    ws.close(1008, 'Origin non autorisée');
    return;
  }

  clients.add(ws);
  console.log('Client WebSocket connecté');

  ws.on('close', () => {
    clients.delete(ws);
    console.log('Client WebSocket déconnecté');
  });

  ws.send(JSON.stringify({ type: 'dashboard', data: getDashboardState() }));
});

app.get('/api/status', (_req, res) => {
  res.json(getDashboardState());
});

app.post('/api/stats/reset', (_req, res) => {
  statsStore.resetToday();
  const state = getDashboardState();
  broadcastDashboard();
  res.json({ message: 'Statistiques du jour réinitialisées', history: state.history });
});

// Workers management
app.post('/api/workers', (req, res) => {
  try {
    const { name, targetAccount, networkMode, proxy } = (req.body || {}) as {
      name?: string;
      targetAccount?: string;
      networkMode?: WorkerNetworkMode;
      proxy?: Partial<WorkerProxyConfig> | null;
    };
    const profile = workersStore.add(name || '', targetAccount, proxy, networkMode);
    createBotForProfile(profile);
    broadcastDashboard();
    res.status(201).json({ worker: toPublicWorker(profile), dashboard: getDashboardState() });
  } catch (error: unknown) {
    res.status(400).json({ error: getErrorMessage(error) });
  }
});

app.patch('/api/workers/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, targetAccount, networkMode, proxy } = (req.body || {}) as {
      name?: string;
      targetAccount?: string;
      networkMode?: WorkerNetworkMode;
      proxy?: Partial<WorkerProxyConfig> | null;
    };
    const updated = workersStore.update(id, { name, targetAccount, networkMode, proxy });
    if (!updated) {
      return res.status(404).json({ error: 'Compte introuvable' });
    }
    const bot = bots.get(id);
    if (bot) {
      await bot.setWorkerInfo(updated.name, updated.targetAccount, updated.proxy, updated.networkMode);
    }
    broadcastDashboard();
    res.json({ worker: toPublicWorker(updated), dashboard: getDashboardState() });
  } catch (error: unknown) {
    res.status(400).json({ error: getErrorMessage(error) });
  }
});

app.post('/api/workers/:id/check-ip', async (req, res) => {
  const bot = bots.get(req.params.id);
  if (!bot) {
    return res.status(404).json({ error: 'Compte introuvable' });
  }
  try {
    const ip = await bot.checkPublicIp();
    res.json({ ip, dashboard: getDashboardState() });
  } catch (error: unknown) {
    res.status(500).json({ error: getErrorMessage(error) });
  }
});

app.post('/api/workers/:id/tor/new-ip', async (req, res) => {
  const bot = bots.get(req.params.id);
  if (!bot) {
    return res.status(404).json({ error: 'Compte introuvable' });
  }
  try {
    const ip = await bot.rotateTorIp();
    res.json({ ip, dashboard: getDashboardState() });
  } catch (error: unknown) {
    res.status(500).json({ error: getErrorMessage(error) });
  }
});

app.delete('/api/workers/:id', async (req, res) => {
  const { id } = req.params;
  removeQueued(id);
  const bot = bots.get(id);
  if (bot) {
    await bot.closeContext();
  }
  await torManager.stopWorker(id);
  const removed = workersStore.remove(id);
  if (!removed) {
    return res.status(400).json({ error: 'Impossible de supprimer ce compte (au moins un compte doit rester)' });
  }
  bots.delete(id);
  broadcastDashboard();
  res.json({ message: 'Compte supprimé', dashboard: getDashboardState() });
});

// Per-worker browser controls
app.post('/api/workers/:id/open', async (req, res) => {
  const bot = bots.get(req.params.id);
  if (!bot) {
    return res.status(404).json({ error: 'Compte introuvable' });
  }
  try {
    await bot.openForLogin();
    res.json({ message: 'Navigateur ouvert' });
  } catch (error: unknown) {
    res.status(500).json({ error: getErrorMessage(error) });
  }
});

app.post('/api/workers/:id/start', async (req, res) => {
  const { id } = req.params;
  const bot = bots.get(id);
  if (!bot) {
    return res.status(404).json({ error: 'Compte introuvable' });
  }
  if (bot.getState().running) {
    return res.json({ queued: false, message: 'Bot déjà en cours d’exécution' });
  }
  if (isQueued(id)) {
    return res.json({ queued: true, message: 'Compte déjà en file d’attente' });
  }

  const config = (req.body || {}) as Partial<BrowserBotConfig>;
  if (
    bot.isClosing() ||
    hasClosingBrowsers() ||
    startQueue.length > 0 ||
    runningBotCount(id) >= MAX_CONCURRENT_BOTS
  ) {
    enqueueStart(id, config);
    broadcastDashboard();
    schedulePump();
    return res.json({
      queued: true,
      message: `Limite de concurrence atteinte (${MAX_CONCURRENT_BOTS} max). Compte mis en file d’attente.`,
    });
  }

  await bot.start(config);
  lastLaunchAt = Date.now();
  broadcastDashboard();
  res.json({ queued: false, message: 'Bot démarré' });
});

app.post('/api/workers/:id/stop', async (req, res) => {
  const bot = bots.get(req.params.id);
  if (!bot) {
    return res.status(404).json({ error: 'Compte introuvable' });
  }
  const wasQueued = removeQueued(req.params.id);
  if (bot.getState().running || bot.hasOpenBrowser()) {
    await bot.stop();
    broadcastDashboard();
    schedulePump();
    res.json({ message: 'Bot arrêté' });
    return;
  }
  if (wasQueued) {
    broadcastDashboard();
    schedulePump();
  }
  res.json({ message: wasQueued ? 'Compte retiré de la file d’attente' : 'Bot arrêté' });
});

app.post('/api/workers/:id/resume', (req, res) => {
  const bot = bots.get(req.params.id);
  if (!bot) {
    return res.status(404).json({ error: 'Compte introuvable' });
  }
  const resumed = bot.resume();
  if (!resumed) {
    return res.status(400).json({ error: 'Ce bot n’est pas en pause' });
  }
  res.json({ message: 'Bot repris' });
});

// Global controls
app.post('/api/workers/start-all', (req, res) => {
  const config = (req.body || {}) as Partial<BrowserBotConfig>;
  let added = 0;
  for (const profile of workersStore.list()) {
    const bot = bots.get(profile.id);
    if (!bot || bot.getState().running || isQueued(profile.id)) {
      continue;
    }
    enqueueStart(profile.id, config);
    added += 1;
  }
  broadcastDashboard();
  schedulePump();
  const waiting = startQueue.length;
  res.json({
    message:
      added === 0
        ? 'Tous les comptes sont déjà démarrés ou en attente'
        : `Démarrage échelonné : ${added} compte(s), ${MAX_CONCURRENT_BOTS} maximum en parallèle, 15 s entre chaque lancement. ${waiting} encore en attente.`,
  });
});

app.post('/api/workers/stop-all', async (_req, res) => {
  clearStartQueue();
  await Promise.all(
    Array.from(bots.values()).map((bot) =>
      bot.getState().running || bot.hasOpenBrowser() ? bot.stop() : Promise.resolve()
    )
  );
  broadcastDashboard();
  res.json({ message: 'Tous les comptes ont été arrêtés' });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearStartQueue();
  for (const bot of bots.values()) {
    await bot.closeContext();
  }
  await torManager.stopAll();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('SIGHUP', () => void shutdown());

let dashboardDateKey = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

setInterval(() => {
  const dateKey = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  if (dateKey !== dashboardDateKey) {
    dashboardDateKey = dateKey;
    broadcastDashboard();
  }
}, 30_000);

httpServer.listen(PORT, HOST, () => {
  console.log(`Serveur HTTP démarré sur http://${HOST}:${PORT}`);
  console.log(`Serveur WebSocket démarré sur ws://${HOST}:${WS_PORT}`);
  console.log(`Navigateurs simultanés (Tout démarrer) : ${MAX_CONCURRENT_BOTS}`);
});
