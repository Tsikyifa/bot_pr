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
  WorkerNetworkMode,
  WorkerProfile,
  WorkerProxyConfig,
} from './types.js';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

const wss = new WebSocketServer({ port: 3002 });

const statsStore = new StatsStore();
const torManager = new TorManager();
const workersStore = new WorkersStore();
const bots = new Map<string, BrowserBot>();
const clients: Set<WebSocket> = new Set();

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function getDashboardState(): DashboardState {
  const workers = workersStore.list().map((profile) => {
    const bot = bots.get(profile.id);
    return {
      ...profile,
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

function broadcastDashboard() {
  const message = JSON.stringify({ type: 'dashboard', data: getDashboardState() });
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  }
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
  });
  bots.set(profile.id, bot);
  return bot;
}

for (const profile of workersStore.list()) {
  createBotForProfile(profile);
}

wss.on('connection', (ws) => {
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
  statsStore.reset();
  const state = getDashboardState();
  broadcastDashboard();
  res.json({ message: 'Statistiques réinitialisées', history: state.history });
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
    res.status(201).json({ worker: profile, dashboard: getDashboardState() });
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
    res.json({ worker: updated, dashboard: getDashboardState() });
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
  const bot = bots.get(req.params.id);
  if (!bot) {
    return res.status(404).json({ error: 'Compte introuvable' });
  }
  const config = (req.body || {}) as Partial<BrowserBotConfig>;
  await bot.start(config);
  res.json({ message: 'Bot démarré' });
});

app.post('/api/workers/:id/stop', (req, res) => {
  const bot = bots.get(req.params.id);
  if (!bot) {
    return res.status(404).json({ error: 'Compte introuvable' });
  }
  bot.stop();
  res.json({ message: 'Bot arrêté' });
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
app.post('/api/workers/start-all', async (req, res) => {
  const config = (req.body || {}) as Partial<BrowserBotConfig>;
  for (const profile of workersStore.list()) {
    const bot = bots.get(profile.id);
    if (bot && !bot.getState().running) {
      await bot.start(config);
    }
  }
  res.json({ message: 'Tous les comptes ont été démarrés' });
});

app.post('/api/workers/stop-all', (_req, res) => {
  for (const bot of bots.values()) {
    if (bot.getState().running) {
      bot.stop();
    }
  }
  res.json({ message: 'Tous les comptes ont été arrêtés' });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const bot of bots.values()) {
    await bot.closeContext();
  }
  await torManager.stopAll();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('SIGHUP', () => void shutdown());

app.listen(PORT, () => {
  console.log(`Serveur HTTP démarré sur http://localhost:${PORT}`);
  console.log(`Serveur WebSocket démarré sur ws://localhost:3002`);
});
