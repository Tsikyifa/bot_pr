import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright-core';
import type { StatsStore } from './statsStore.js';
import type { TorManager } from './torManager.js';
import type { BotState, BrowserBotConfig, LogEntry, WorkerNetworkMode, WorkerProxyConfig } from './types.js';

const PR_SOCIAL_TASKS_URL = 'https://pr.social/tasks?net=instagram';
const PR_SOCIAL_DASHBOARD_URL = 'https://pr.social/dashboard';
const PR_SOCIAL_WALLET_URL = 'https://pr.social/wallet';
const INSTAGRAM_HOME_URL = 'https://www.instagram.com/';
const VERIFY_BUTTON_REGEX = /^(vérifier|verify|check\s+my\s+(follow|like)|check\s+(follow|like)|check$)/i;
const CANCEL_PANEL_REGEX = /annuler la tâche|cancel task|cancel this task|yes, cancel it|oui, annuler|keep the task/i;
const DEFAULT_POPUP_TIMEOUT_MS = 15_000;
const DEFAULT_AUTO_WITHDRAW_MIN_USD = 0.25;
const DEFAULT_AUTO_WITHDRAW_CHECK_MINUTES = 15;
const WITHDRAW_ATTEMPT_COOLDOWN_MS = 10 * 60_000;

function isAutoWithdrawEnabled(): boolean {
  const raw = process.env.AUTO_WITHDRAW?.trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'non') {
    return false;
  }
  return true;
}

function readAutoWithdrawMinUsd(): number {
  const parsed = Number(process.env.AUTO_WITHDRAW_MIN_USD);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_AUTO_WITHDRAW_MIN_USD;
  }
  return parsed;
}

function readAutoWithdrawCheckMs(): number {
  const parsed = Number(process.env.AUTO_WITHDRAW_CHECK_MINUTES);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_AUTO_WITHDRAW_CHECK_MINUTES * 60_000;
  }
  return Math.round(parsed * 60_000);
}

function readTimeoutMultiplier(): number {
  const parsed = Number(process.env.TIMEOUT_MULTIPLIER);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return 1;
  }
  return parsed;
}

function scaledMs(baseMs: number): number {
  return Math.round(baseMs * readTimeoutMultiplier());
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

function readPopupTimeoutMs(): number {
  const parsed = Number(process.env.POPUP_TIMEOUT_MS);
  if (!Number.isFinite(parsed) || parsed < 1000) {
    return scaledMs(DEFAULT_POPUP_TIMEOUT_MS);
  }
  return Math.floor(parsed);
}

type TaskOutcome = 'completed' | 'no_tasks' | 'cooldown' | 'taken' | 'retry' | 'stopped';

export interface BrowserBotOptions {
  id: string;
  name: string;
  profileDirName: string;
  targetAccount?: string;
  networkMode?: WorkerNetworkMode;
  proxy?: WorkerProxyConfig;
  statsStore?: StatsStore;
  torManager?: TorManager;
}

export class BrowserBot {
  private context: BrowserContext | null = null;
  private running = false;
  private config: BrowserBotConfig = {
    taskFilter: 'all',
    minDelaySec: 25,
    maxDelaySec: 45,
    maxTasks: 20,
  };
  private stats = {
    totalOrders: 0,
    completedOrders: 0,
    earned: 0,
  };
  private logs: LogEntry[] = [];
  private onStateChange?: (state: BotState) => void;
  private abortController: AbortController | null = null;
  private pausedReason: string | null = null;
  private resumeResolver: (() => void) | null = null;
  private recentlySkippedTasks: Map<string, number> = new Map();
  private ignoredActiveTaskKeys: Map<string, number> = new Map();
  private lastWithdrawCheckAt = 0;
  private lastWithdrawAttemptAt = 0;
  private readonly workerId: string;
  private workerName: string;
  private targetAccount?: string;
  private networkMode: WorkerNetworkMode;
  private proxy?: WorkerProxyConfig;
  private detectedIp: string | null = null;
  private closingPromise: Promise<void> | null = null;
  private readonly profileDir: string;
  private readonly executablePath: string;
  private readonly statsStore?: StatsStore;
  private readonly torManager?: TorManager;

  constructor(options: BrowserBotOptions) {
    this.workerId = options.id;
    this.workerName = options.name;
    this.targetAccount = options.targetAccount?.replace(/^@/, '').trim() || undefined;
    this.networkMode = options.networkMode || (options.proxy?.server ? 'proxy' : 'direct');
    this.proxy = options.proxy ? { ...options.proxy } : undefined;
    this.statsStore = options.statsStore;
    this.torManager = options.torManager;
    this.profileDir = path.resolve(process.cwd(), options.profileDirName);
    // Cross-platform Chromium / Chrome detection
    if (process.env.CHROME_PATH) {
      this.executablePath = process.env.CHROME_PATH;
    } else if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA;
      const winCandidates = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ].filter(Boolean);
      this.executablePath = winCandidates.find((p) => fs.existsSync(p)) || winCandidates[0];
    } else {
      const linuxCandidates = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
      this.executablePath = linuxCandidates.find((p) => fs.existsSync(p)) || '/usr/bin/chromium';
    }
  }

  async setWorkerInfo(
    name: string,
    targetAccount?: string,
    proxy?: WorkerProxyConfig,
    networkMode?: WorkerNetworkMode
  ): Promise<void> {
    this.workerName = name;
    this.targetAccount = targetAccount?.replace(/^@/, '').trim() || undefined;

    const prevMode = this.networkMode;
    const prevProxy = JSON.stringify(this.proxy || null);
    const nextMode: WorkerNetworkMode = networkMode || (proxy?.server ? 'proxy' : 'direct');
    const nextProxy = JSON.stringify(proxy || null);

    this.networkMode = nextMode;
    this.proxy = proxy ? { ...proxy } : undefined;

    if (prevMode !== nextMode || prevProxy !== nextProxy) {
      this.detectedIp = null;
      if (this.context) {
        this.log('info', 'Configuration réseau modifiée, fermeture du navigateur pour appliquer le changement...');
        await this.closeContext();
      }
      if (prevMode === 'tor' && nextMode !== 'tor') {
        await this.torManager?.stopWorker(this.workerId);
      }
      this.emitState();
    }
  }

  hasOpenBrowser(): boolean {
    return this.context !== null || this.closingPromise !== null;
  }

  isClosing(): boolean {
    return this.closingPromise !== null;
  }

  waitForClose(): Promise<void> {
    return this.closingPromise ?? Promise.resolve();
  }

  private closeCurrentContext(): Promise<void> {
    if (this.closingPromise) {
      return this.closingPromise;
    }
    const ctx = this.context;
    if (!ctx) {
      return Promise.resolve();
    }
    const promise = ctx
      .close()
      .catch(() => undefined)
      .finally(() => {
        if (this.context === ctx) {
          this.context = null;
        }
        if (this.closingPromise === promise) {
          this.closingPromise = null;
        }
        this.emitState();
      });
    this.closingPromise = promise;
    return promise;
  }

  async closeContext(): Promise<void> {
    await this.stop();
  }

  onStateUpdate(callback: (state: BotState) => void) {
    this.onStateChange = callback;
  }

  private log(level: LogEntry['level'], message: string) {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > 100) {
      this.logs.shift();
    }
    this.emitState();
    console.log(`[${this.workerName} (${this.workerId})][${level.toUpperCase()}] ${message}`);
  }

  private emitState() {
    if (this.onStateChange) {
      this.onStateChange(this.getState());
    }
  }

  getState(): BotState {
    return {
      running: this.running,
      stats: this.stats,
      history: this.statsStore?.getSummary(),
      lastActivity: new Date().toISOString(),
      logs: this.logs,
      pausedReason: this.pausedReason,
      detectedIp: this.detectedIp,
      torPort: this.networkMode === 'tor' ? (this.torManager?.getSocksPort(this.workerId) ?? null) : null,
    };
  }

  private async resolveEffectiveProxy(): Promise<WorkerProxyConfig | undefined> {
    if (this.networkMode === 'tor') {
      if (!this.torManager) {
        throw new Error('Gestionnaire Tor indisponible');
      }
      const socksPort = await this.torManager.ensureStarted(this.workerId, (msg) => this.log('info', msg));
      return { server: `socks5://127.0.0.1:${socksPort}` };
    }
    if (this.networkMode === 'proxy' && this.proxy?.server) {
      return this.proxy;
    }
    return undefined;
  }

  private async ensureContext(): Promise<BrowserContext> {
    if (this.closingPromise) {
      await this.closingPromise;
    }

    if (this.context) {
      try {
        this.context.pages();
        return this.context;
      } catch {
        this.context = null;
      }
    }

    const effectiveProxy = await this.resolveEffectiveProxy();
    const proxyInfo = effectiveProxy?.server
      ? ` | ${this.networkMode === 'tor' ? 'Tor' : 'Proxy'} : ${effectiveProxy.server}`
      : ' | IP directe (sans proxy)';
    this.log('info', `Lancement de Chromium (${this.profileDir})${proxyInfo}`);
    const headless = process.env.HEADLESS === 'true';
    const context = await chromium.launchPersistentContext(this.profileDir, {
      executablePath: this.executablePath,
      headless,
      viewport: null,
      args: [
        ...(!headless ? ['--start-maximized'] : []),
        '--disable-blink-features=AutomationControlled',
        '--disable-extensions',
        '--disable-background-networking',
        '--disk-cache-size=52428800',
        '--js-flags=--max-old-space-size=512',
      ],
      ...(effectiveProxy?.server
        ? {
          proxy: {
            server: effectiveProxy.server,
            ...(effectiveProxy.username ? { username: effectiveProxy.username } : {}),
            ...(effectiveProxy.password ? { password: effectiveProxy.password } : {}),
          },
        }
        : {}),
    });

    // Define __name to prevent errors from injected scripts
    await context.addInitScript(() => {
      const win = window as unknown as Record<string, unknown>;
      if (typeof win.__name === 'undefined') {
        win.__name = (fn: (...args: unknown[]) => unknown, name: string) => {
          Object.defineProperty(fn, 'name', { value: name, configurable: true });
          return fn;
        };
      }
    });

    context.on('close', () => {
      if (this.context === context) {
        this.context = null;
      }
      if (this.running) {
        this.log('warning', 'La fenêtre Chromium a été fermée, arrêt du bot');
        void this.stop();
      } else {
        this.emitState();
      }
    });

    const pagesAtLaunch = context.pages();
    const openPageCount = pagesAtLaunch.length;
    for (const extraPage of pagesAtLaunch.slice(1)) {
      await extraPage.close().catch(() => undefined);
    }

    this.log('info', `Diagnostic profil : ${openPageCount} page(s) ouverte(s) juste après le lancement`);
    this.logProfileSizeInBackground();

    if (process.env.BLOCK_HEAVY_RESOURCES === 'true') {
      // Follow/Like : innerText des boutons et aria-label, pas les fichiers image/média/police.
      // Exception : autoriser les images pendant la connexion manuelle, en pause, ou sur les écrans CAPTCHA/challenge.
      const captchaOrAuthUrlRegex =
        /captcha|recaptcha|hcaptcha|arkoselabs|funcaptcha|challenges\.cloudflare\.com|gstatic\.com\/recaptcha|fbsbx\.com\/captcha|\/(accounts\/login|accounts\/emailsignup|challenge|checkpoint|two_factor|login|signin|auth)\b/i;

      await context.route('**/*', (route) => {
        const request = route.request();
        const type = request.resourceType();
        if (type === 'image' || type === 'media' || type === 'font') {
          if (!this.running || this.pausedReason !== null) {
            return route.continue().catch(() => undefined);
          }

          const reqUrl = request.url();
          let frameUrl = '';
          let pageUrl = '';
          try {
            const frame = request.frame();
            frameUrl = frame.url();
            pageUrl = frame.page().url();
          } catch {
            // Requête sans frame active (ex. worker) ou frame détachée
          }

          if (
            captchaOrAuthUrlRegex.test(reqUrl) ||
            captchaOrAuthUrlRegex.test(frameUrl) ||
            captchaOrAuthUrlRegex.test(pageUrl)
          ) {
            return route.continue().catch(() => undefined);
          }

          return route.abort().catch(() => undefined);
        }
        return route.continue().catch(() => undefined);
      });
      this.log('info', 'Ressources lourdes bloquées (image, media, font — hors connexion et CAPTCHA)');
    }

    this.context = context;
    return context;
  }

  private logProfileSizeInBackground(): void {
    const PROFILE_SIZE_TIMEOUT_MS = 10_000;
    const deadline = Date.now() + PROFILE_SIZE_TIMEOUT_MS;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PROFILE_SIZE_TIMEOUT_MS);
    });

    void Promise.race([this.measureProfileSizeMb(this.profileDir, deadline), timeoutPromise])
      .then((sizeMb) => {
        if (timer) {
          clearTimeout(timer);
        }
        if (sizeMb === null) {
          this.log('info', 'Diagnostic profil : taille non calculée (délai de 10s dépassé)');
        } else {
          this.log('info', `Diagnostic profil : ${sizeMb.toFixed(1)} Mo`);
        }
      })
      .catch(() => {
        if (timer) {
          clearTimeout(timer);
        }
        this.log('info', 'Diagnostic profil : taille non calculée');
      });
  }

  private async measureProfileSizeMb(dir: string, deadline = Date.now() + 10_000): Promise<number | null> {
    const bytes = await this.directorySizeBytes(dir, deadline);
    if (bytes === null) {
      return null;
    }
    return bytes / (1024 * 1024);
  }

  private async directorySizeBytes(dir: string, deadline: number): Promise<number | null> {
    if (Date.now() > deadline) {
      return null;
    }
    let total = 0;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return 0;
    }

    for (const entry of entries) {
      if (Date.now() > deadline) {
        return null;
      }
      const fullPath = path.join(dir, entry.name);
      try {
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          const sub = await this.directorySizeBytes(fullPath, deadline);
          if (sub === null) {
            return null;
          }
          total += sub;
        } else if (entry.isFile()) {
          const stat = await fs.promises.stat(fullPath);
          total += stat.size;
        }
      } catch {
        // Fichier verrouillé par Chromium ou illisible : on l’ignore.
      }
    }

    return total;
  }

  async openForLogin(): Promise<void> {
    const context = await this.ensureContext();
    const pages = context.pages();
    const prPage = pages[0] || (await context.newPage());

    if (!prPage.url().includes('pr.social')) {
      await prPage.goto(PR_SOCIAL_TASKS_URL, { waitUntil: 'domcontentloaded' });
    }

    const hasInstagramTab = context.pages().some((p) => p.url().includes('instagram.com') && !p.isClosed());
    if (!hasInstagramTab) {
      const igPage = await context.newPage();
      await igPage.goto(INSTAGRAM_HOME_URL, { waitUntil: 'domcontentloaded' });
    }

    await prPage.bringToFront();
    this.log('info', 'Navigateur ouvert. Connectez-vous à PR.Social et Instagram si nécessaire, puis démarrez le bot.');
  }

  async rotateTorIp(): Promise<string> {
    if (this.networkMode !== 'tor' || !this.torManager) {
      throw new Error('Ce compte n’est pas configuré en mode Tor');
    }
    await this.torManager.ensureStarted(this.workerId, (msg) => this.log('info', msg));
    this.log('info', 'Demande d’un nouveau circuit / nouvelle IP Tor...');
    await this.torManager.rotateIp(this.workerId);
    return this.checkPublicIp();
  }

  async checkPublicIp(): Promise<string> {
    const context = await this.ensureContext();
    const page = await context.newPage();
    try {
      await page.goto('https://api.ipify.org?format=json', { waitUntil: 'domcontentloaded', timeout: scaledMs(25_000) });
      const text = await page.locator('body').innerText();
      const parsed = JSON.parse(text) as { ip?: string };
      const ip = parsed.ip?.trim();
      if (!ip) {
        throw new Error('Réponse IP vide');
      }
      this.detectedIp = ip;
      this.log('info', `Adresse IP publique du navigateur : ${ip}`);
      this.emitState();
      return ip;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.log('error', `Impossible de vérifier l’IP (${this.networkMode}) : ${message}`);
      throw error;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async start(partialConfig?: Partial<BrowserBotConfig>): Promise<void> {
    if (this.running) {
      this.log('warning', 'Le bot est déjà en cours d’exécution');
      return;
    }

    const minDelay = Math.max(5, Number(partialConfig?.minDelaySec ?? 25));
    const maxDelay = Math.max(minDelay, Number(partialConfig?.maxDelaySec ?? 45));
    const maxTasks = Math.max(1, Number(partialConfig?.maxTasks ?? 20));
    const taskFilter = partialConfig?.taskFilter ?? 'all';
    const targetAccount = partialConfig?.targetAccount?.replace(/^@/, '').trim() || this.targetAccount;

    this.config = {
      taskFilter,
      minDelaySec: minDelay,
      maxDelaySec: maxDelay,
      maxTasks,
      targetAccount,
    };

    this.abortController = new AbortController();
    this.pausedReason = null;
    this.resumeResolver = null;
    this.recentlySkippedTasks.clear();
    this.ignoredActiveTaskKeys.clear();
    this.lastWithdrawCheckAt = 0;
    this.running = true;

    const autoWithdrawMsg = isAutoWithdrawEnabled()
      ? `, retrait auto >= $${readAutoWithdrawMinUsd().toFixed(2)}`
      : ', retrait auto désactivé';
    this.log(
      'info',
      `Démarrage du bot (filtre : ${taskFilter}, délai : ${minDelay}-${maxDelay}s, max : ${maxTasks} tâches${autoWithdrawMsg})`
    );
    this.emitState();

    void this.runLoop();
  }

  stop(): Promise<void> {
    const wasRunning = this.running;
    this.running = false;
    this.pausedReason = null;
    if (this.resumeResolver) {
      const resolve = this.resumeResolver;
      this.resumeResolver = null;
      resolve();
    }
    this.abortController?.abort();
    if (wasRunning) {
      this.log('info', 'Bot arrêté');
    }
    const closing = this.closeCurrentContext();
    this.emitState();
    return closing;
  }

  resume(): boolean {
    if (!this.pausedReason || !this.resumeResolver) {
      return false;
    }

    this.log('info', 'Reprise du bot...');
    this.pausedReason = null;
    const resolve = this.resumeResolver;
    this.resumeResolver = null;
    this.emitState();
    resolve();
    return true;
  }

  private async waitForUserResume(reason: string): Promise<boolean> {
    this.log('warning', reason);
    this.pausedReason = reason;
    this.emitState();

    await new Promise<void>((resolve) => {
      this.resumeResolver = resolve;
    });

    return this.running;
  }

  private async runLoop(): Promise<void> {
    try {
      const context = await this.ensureContext();
      const prPage = await this.getOrCreatePrPage(context);
      let completedThisSession = 0;

      while (this.running) {
        if (completedThisSession >= this.config.maxTasks) {
          this.log('success', `Limite de session atteinte (${this.config.maxTasks} tâches effectuées). Arrêt automatique.`);
          await this.stop();
          break;
        }

        try {
          await this.maybeAutoWithdraw(prPage);
          if (!this.running) {
            break;
          }

          const outcome = await this.processNextTask(prPage);
          if (!this.running || outcome === 'stopped') {
            break;
          }

          if (outcome === 'completed') {
            completedThisSession++;
            const delayMs = this.randomBetween(this.config.minDelaySec * 1000, this.config.maxDelaySec * 1000);
            this.log('info', `Pause de ${Math.round(delayMs / 1000)}s avant la tâche suivante...`);
            await this.sleep(delayMs);
          } else if (outcome === 'taken') {
            await this.sleep(80);
          } else if (outcome === 'cooldown') {
            await this.sleep(500);
          } else if (outcome === 'no_tasks') {
            await this.sleep(30000);
          } else {
            await this.sleep(5000);
          }
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          this.log('error', `Erreur dans la boucle navigateur : ${message}`);
          await this.sleep(10000);
        }
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.log('error', `Impossible de lancer le bot navigateur : ${message}`);
      await this.stop();
    }
  }

  private async getOrCreatePrPage(context: BrowserContext): Promise<Page> {
    const existing = context.pages().find((p) => p.url().includes('pr.social'));
    if (existing) {
      return existing;
    }
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(PR_SOCIAL_TASKS_URL, { waitUntil: 'domcontentloaded' });
    return page;
  }

  private isBaseInstagramUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (!/(^|\.)instagram\.com$/i.test(parsed.hostname)) {
        return false;
      }
      const cleanPath = parsed.pathname.replace(/\/+$/, '');
      return cleanPath === '' || cleanPath === '/accounts/login';
    } catch {
      return false;
    }
  }

  private async cleanupExtraTabs(prPage: Page): Promise<number> {
    if (!this.context || this.closingPromise) {
      return 0;
    }

    let keptBaseIg = false;
    let closedCount = 0;

    for (const page of this.context.pages()) {
      if (page === prPage || page.isClosed()) {
        continue;
      }
      if (!keptBaseIg && this.isBaseInstagramUrl(page.url())) {
        keptBaseIg = true;
        continue;
      }
      await page.close().catch(() => undefined);
      closedCount += 1;
    }

    return closedCount;
  }

  private async processNextTask(prPage: Page): Promise<TaskOutcome> {
    let taskAttempted = false;
    let threwError = false;

    try {
      const loopStartMs = Date.now();
      await prPage.bringToFront();

      if (!prPage.url().includes('pr.social/tasks')) {
        await prPage.goto(PR_SOCIAL_TASKS_URL, { waitUntil: 'domcontentloaded', timeout: scaledMs(30_000) });
        await this.sleep(scaledMs(2000));
      } else {
        await this.sleep(100);
      }

      if (!this.running) return 'stopped';

      // Check login / security challenge on PR.Social
      if (await this.isPrSocialLoginRequired(prPage)) {
        const resumed = await this.waitForUserResume(
          'Connexion à PR.Social requise. Connectez-vous dans la fenêtre Chromium, puis cliquez sur « Reprendre le bot ».'
        );
        return resumed ? 'retry' : 'stopped';
      }

      if (await this.hasSecurityChallenge(prPage)) {
        const resumed = await this.waitForUserResume(
          'Vérification de sécurité / CAPTCHA détecté sur PR.Social. Résolvez-le dans Chromium, puis cliquez sur « Reprendre le bot ».'
        );
        return resumed ? 'retry' : 'stopped';
      }

      if (this.config.targetAccount) {
        await this.ensureTargetInstagramAccount(prPage, this.config.targetAccount);
      }

      // Check if a task is already "En cours" / "In progress" (Check my follow / Verify button already visible)
      this.pruneSkippedTasks();
      const verifyBtn = prPage.locator('button', { hasText: VERIFY_BUTTON_REGEX }).first();
      let taskAction: 'follow' | 'like';
      let reward: number;
      let currentTaskKey: string;
      let resumedIgnoredActive = false;

      if (await verifyBtn.isVisible().catch(() => false)) {
        const panelText = await this.getRightPanelText(prPage);
        const activeTaskKey = this.extractTaskKey(panelText);
        if (activeTaskKey && this.ignoredActiveTaskKeys.has(activeTaskKey)) {
          resumedIgnoredActive = true;
          this.log(
            'info',
            `Tâche active ${activeTaskKey} marquée incertaine précédemment, ignorée pour passer à la suivante.`
          );
        } else {
          taskAttempted = true;
          this.log('info', 'Tâche déjà en cours détectée sur PR.Social, reprise...');
          taskAction = this.detectTaskAction(panelText);
          reward = this.parseReward(panelText);
          currentTaskKey = activeTaskKey;

          if (await this.isScreenshotRequired(prPage)) {
            this.log('warning', `La tâche active ${currentTaskKey} demande une capture d’écran, annulation et passage...`);
            this.markTaskSkipped(currentTaskKey, 15 * 60_000);
            await this.cancelCurrentTask(prPage);
            return 'taken';
          }
        }
      } else {
        resumedIgnoredActive = true;
      }

      if (resumedIgnoredActive) {
        if (await this.clickNextTaskIfVisible(prPage)) {
          this.log('info', 'Panneau précédent fermé via « Next task »');
        }

        const selected = await this.findBestMatchingTask(prPage);
        if (!selected) {
          const cooldownMs = await this.detectCooldownWaitMs(prPage);
          if (cooldownMs !== null) {
            const waitSec = Math.ceil(cooldownMs / 1000);
            this.log(
              'warning',
              `Pause horaire PR.Social active (« A break to keep your accounts safe »). Attente de ${waitSec}s (~${Math.ceil(waitSec / 60)} min)...`
            );
            await this.sleep(cooldownMs);
            if (this.running) {
              await prPage.reload({ waitUntil: 'domcontentloaded', timeout: scaledMs(30_000) }).catch(() => undefined);
            }
            return this.running ? 'cooldown' : 'stopped';
          }

          this.log('info', 'Aucune tâche Instagram correspondante disponible. Rafraîchissement dans 30s...');
          await prPage.reload({ waitUntil: 'domcontentloaded', timeout: scaledMs(30_000) }).catch(() => undefined);
          return 'no_tasks';
        }

        taskAttempted = true;
        const taskCard = selected.locator;
        const cardText = selected.text;
        taskAction = this.detectTaskAction(cardText);
        reward = selected.reward;
        currentTaskKey = selected.taskKey;

        const placesInfo = selected.placesLeft > 0 ? ` (${selected.placesLeft} places)` : '';
        this.log('info', `Sélection prioritaire${placesInfo} : ${cardText.slice(0, 90)}`);

        const selectClickStart = Date.now();
        await taskCard.scrollIntoViewIfNeeded({ timeout: scaledMs(2500) }).catch(() => undefined);
        await taskCard.click({ timeout: scaledMs(3000) });

        const startBtn = prPage.locator('button', { hasText: /^(commencer|start)\b/i }).first();
        const panelState = await this.waitForStartOrTaken(prPage, startBtn);
        if (panelState === 'taken') {
          await this.handleTaskTaken(prPage, currentTaskKey);
          return 'taken';
        }
        if (panelState === 'timeout') {
          this.log(
            'warning',
            `Bouton « Commencer / Start » introuvable (${formatDuration(Date.now() - selectClickStart)}), nouvelle tentative...`
          );
          this.markTaskSkipped(currentTaskKey);
          return 'retry';
        }

        if (await this.isScreenshotRequired(prPage)) {
          this.log('info', `La tâche ${currentTaskKey} demande une capture d’écran, ignorée.`);
          this.markTaskSkipped(currentTaskKey, 15 * 60_000);
          return 'taken';
        }

        const startText = await startBtn.innerText().catch(() => '');
        if (reward === 0) {
          reward = this.parseReward(startText);
        }

        this.stats.totalOrders++;
        this.emitState();

        await startBtn.click({ timeout: scaledMs(3000) });
        this.log(
          'info',
          `Clic sur Commencer/Start (${formatDuration(Date.now() - selectClickStart)}), attente du lien Instagram...`
        );
        await this.sleep(scaledMs(150));

        if (await this.isTaskTaken(prPage)) {
          await this.handleTaskTaken(prPage, currentTaskKey);
          return 'taken';
        }

        if (await this.isScreenshotRequired(prPage)) {
          this.log('warning', `La tâche ${currentTaskKey} demande une capture d’écran après Start, annulation...`);
          this.markTaskSkipped(currentTaskKey, 15 * 60_000);
          await this.cancelCurrentTask(prPage);
          return 'taken';
        }
      }

      // Click the Instagram link/arrow on PR.Social to open Instagram in a new tab
      const openLinkStart = Date.now();
      const openResult = await this.openInstagramFromPrSocial(prPage);
      if (openResult.status === 'taken') {
        await this.handleTaskTaken(prPage, currentTaskKey!);
        return 'taken';
      }
      if (openResult.status === 'stopped') {
        return 'stopped';
      }
      if (openResult.status === 'not_found' || !openResult.page) {
        this.log(
          'warning',
          `Impossible d’ouvrir le lien Instagram depuis PR.Social (${formatDuration(Date.now() - openLinkStart)}), annulation de la tâche...`
        );
        this.markTaskSkipped(currentTaskKey!);
        await this.cancelCurrentTask(prPage);
        return 'retry';
      }

      const igUrl = openResult.url || openResult.page.url();
      if (igUrl) {
        currentTaskKey = this.extractTaskKey(igUrl) || currentTaskKey!;
      }
      this.log(
        'info',
        `Onglet Instagram ouvert (${taskAction! === 'follow' ? 'abonnement' : 'like'}) en ${formatDuration(Date.now() - openLinkStart)} : ${igUrl}`
      );

      const igStepStart = Date.now();
      const igResult = await this.performInstagramActionInTab(openResult.page, taskAction!);
      const igElapsed = formatDuration(Date.now() - igStepStart);

      if (igResult === 'stopped') {
        return 'stopped';
      }
      if (igResult === 'paused') {
        return 'retry';
      }
      if (igResult === 'unavailable' || igResult === 'failed') {
        this.log(
          'warning',
          `Action Instagram non effectuée (${igResult}, ${igElapsed}), annulation de la tâche sur PR.Social...`
        );
        this.markTaskSkipped(currentTaskKey!);
        await this.cancelCurrentTask(prPage, igResult === 'unavailable');
        return 'retry';
      }
      if (igResult === 'uncertain') {
        this.log(
          'warning',
          `Action Instagram (${igElapsed}) : résultat incertain — tâche PR.Social non annulée, passage à la suivante.`
        );
        this.markTaskUncertain(currentTaskKey!);
        return 'retry';
      }

      // Back to PR.Social and click Check my follow / Verify
      await prPage.bringToFront();
      await this.sleep(this.randomBetween(scaledMs(1500), scaledMs(3000)));

      const verifyButton = prPage.locator('button', { hasText: VERIFY_BUTTON_REGEX }).first();
      if (!(await verifyButton.isVisible().catch(() => false))) {
        if (await this.isTaskTaken(prPage)) {
          await this.handleTaskTaken(prPage, currentTaskKey!);
          return 'taken';
        }
        this.log(
          'warning',
          'Bouton de vérification non visible sur PR.Social après action Instagram confirmée : résultat incertain, passage à la suivante.'
        );
        this.markTaskUncertain(currentTaskKey!);
        return 'retry';
      }

      const verifyLabel = (await verifyButton.innerText().catch(() => 'Vérifier')).trim();
      const verifyStart = Date.now();
      this.log('info', `Clic sur « ${verifyLabel} » sur PR.Social...`);
      await verifyButton.click({ timeout: scaledMs(5000) });

      const verificationStatus = await this.waitForVerificationResult(prPage, currentTaskKey!, igUrl);
      const verifyElapsed = formatDuration(Date.now() - verifyStart);

      if (verificationStatus === 'verified') {
        this.stats.completedOrders++;
        if (reward! > 0) {
          this.stats.earned += reward!;
        }
        this.statsStore?.recordTask(reward!, 1);
        this.log(
          'success',
          `Tâche soumise / vérifiée en ${verifyElapsed} (total ${formatDuration(Date.now() - loopStartMs)}) (+$${reward!.toFixed(4)})`
        );
        this.emitState();

        if (await this.clickNextTaskIfVisible(prPage)) {
          this.log('info', 'Clic sur « Next task »');
        }

        return 'completed';
      }

      this.log(
        'warning',
        `Vérification PR.Social (${verifyElapsed}, statut : ${verificationStatus}) après action Instagram confirmée : résultat incertain — tâche non annulée, passage à la suivante.`
      );
      this.markTaskUncertain(currentTaskKey!);
      return 'retry';
    } catch (error: unknown) {
      threwError = true;
      throw error;
    } finally {
      if (this.context && !this.closingPromise) {
        const closedCount = await this.cleanupExtraTabs(prPage);
        if (taskAttempted || threwError || closedCount > 0) {
          this.log('info', `Onglets fermés après la tâche : ${closedCount}`);
        }
      }
    }
  }

  private async ensureTargetInstagramAccount(prPage: Page, targetAccount: string): Promise<void> {
    const cleanTarget = targetAccount.replace(/^@/, '').trim().toLowerCase();
    if (!cleanTarget) return;

    const alreadySelected = await prPage
      .evaluate((target) => {
        const text = (document.body.innerText || '').toLowerCase();
        return text.includes(`tâches · @${target}`) || text.includes(`tasks · @${target}`);
      }, cleanTarget)
      .catch(() => false);

    if (alreadySelected) {
      return;
    }

    // Try clicking an account selector / handle in the middle header or sidebar if available
    const switched = await prPage
      .evaluate((target) => {
        const targetRegex = new RegExp(`^@?${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
        const candidates = Array.from(
          document.querySelectorAll<HTMLElement>('button, a, [role="button"], [role="option"], li, div')
        );
        for (const el of candidates) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || rect.height > 60) continue;
          const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (targetRegex.test(text)) {
            el.click();
            return true;
          }
        }
        return false;
      }, cleanTarget)
      .catch(() => false);

    if (switched) {
      this.log('info', `Compte Instagram cible basculé vers @${cleanTarget}`);
      await this.sleep(600);
    }
  }

  private async isPrSocialLoginRequired(page: Page): Promise<boolean> {
    const url = page.url().toLowerCase();
    if (url.includes('/login') || url.includes('/signin') || url.includes('/auth')) {
      return true;
    }
    const passwordInput = page.locator('input[type="password"]').first();
    return passwordInput.isVisible().catch(() => false);
  }

  private async hasSecurityChallenge(page: Page): Promise<boolean> {
    const challengeSelectors = [
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      '#challenge-running',
    ];
    for (const sel of challengeSelectors) {
      if (await page.locator(sel).first().isVisible().catch(() => false)) {
        return true;
      }
    }
    const bodyText = await page.locator('body').innerText().catch(() => '');
    return /verify you are human|vérifier que vous êtes humain|checking your browser/i.test(bodyText);
  }

  private pruneSkippedTasks(): void {
    const now = Date.now();
    for (const [key, expiresAt] of this.recentlySkippedTasks.entries()) {
      if (expiresAt <= now) {
        this.recentlySkippedTasks.delete(key);
      }
    }
    for (const [key, expiresAt] of this.ignoredActiveTaskKeys.entries()) {
      if (expiresAt <= now) {
        this.ignoredActiveTaskKeys.delete(key);
      }
    }
  }

  private extractTaskKey(text: string): string {
    const handleMatch = text.match(/@[A-Za-z0-9._]+/);
    if (handleMatch) {
      return handleMatch[0].toLowerCase();
    }
    const urlMatch = text.match(/instagram\.com\/([A-Za-z0-9._]+)/i);
    if (urlMatch && !['p', 'reel', 'reels', 'stories', 'explore', 'accounts'].includes(urlMatch[1].toLowerCase())) {
      return `@${urlMatch[1].toLowerCase()}`;
    }
    return text.replace(/\s+/g, ' ').trim().slice(0, 80).toLowerCase();
  }

  private markTaskSkipped(taskKey: string, durationMs = 120_000): void {
    if (taskKey) {
      this.recentlySkippedTasks.set(taskKey, Date.now() + durationMs);
    }
  }

  private markTaskUncertain(taskKey: string, durationMs = 5 * 60_000): void {
    if (taskKey) {
      const expiresAt = Date.now() + durationMs;
      this.recentlySkippedTasks.set(taskKey, expiresAt);
      this.ignoredActiveTaskKeys.set(taskKey, expiresAt);
    }
  }

  private async isScreenshotRequired(prPage: Page): Promise<boolean> {
    const fileInputCount = await prPage.locator('input[type="file"]').count().catch(() => 0);
    if (fileInputCount > 0) {
      return true;
    }

    const panelText = await this.getRightPanelText(prPage);
    if (!panelText) {
      return false;
    }

    if (
      /no screenshot is needed|aucune capture d'écran n'est nécessaire|aucune capture n'est nécessaire|we check it by ourselves|nous vérifions nous-mêmes/i.test(
        panelText
      )
    ) {
      return false;
    }

    return /screenshot|capture d'écran|capture d’écran|upload.*image|attach.*photo|joindre.*capture|envoyer.*capture/i.test(
      panelText
    );
  }

  private async detectCooldownWaitMs(prPage: Page): Promise<number | null> {
    const bodyText = await prPage.locator('body').innerText().catch(() => '');
    if (
      !/a break to keep your accounts safe|une pause pour protéger vos comptes|hourly limit reached|limite horaire atteinte/i.test(
        bodyText
      )
    ) {
      return null;
    }

    // Focus near the Instagram cooldown section if present
    const sectionMatch = bodyText.match(/(?:hourly limit reached|limite horaire atteinte|a break to keep your accounts safe)[\s\S]{0,200}/i);
    const snippet = sectionMatch ? sectionMatch[0] : bodyText;

    // Match formats like "1 h 10 min", "5 min", "45 s", "04:59"
    const hmMatch = snippet.match(/(\d+)\s*h(?:\s*(\d+)\s*min)?/i);
    if (hmMatch) {
      const hours = Number.parseInt(hmMatch[1], 10);
      const mins = hmMatch[2] ? Number.parseInt(hmMatch[2], 10) : 0;
      const ms = (hours * 3600 + mins * 60) * 1000 + 10_000;
      return Math.min(Math.max(ms, 30_000), 65 * 60_000);
    }

    const minMatch = snippet.match(/(\d+)\s*min/i);
    if (minMatch) {
      const mins = Number.parseInt(minMatch[1], 10);
      const ms = mins * 60_000 + 10_000;
      return Math.min(Math.max(ms, 30_000), 65 * 60_000);
    }

    const mmssMatch = snippet.match(/\b(\d{1,2}):(\d{2})\b/);
    if (mmssMatch) {
      const mins = Number.parseInt(mmssMatch[1], 10);
      const secs = Number.parseInt(mmssMatch[2], 10);
      const ms = (mins * 60 + secs) * 1000 + 5_000;
      return Math.min(Math.max(ms, 15_000), 65 * 60_000);
    }

    const secMatch = snippet.match(/(\d+)\s*s(?:ec)?\b/i);
    if (secMatch) {
      const secs = Number.parseInt(secMatch[1], 10);
      return Math.min(Math.max(secs * 1000 + 5_000, 15_000), 65 * 60_000);
    }

    return 120_000; // Default 2 min fallback
  }

  private async clickNextTaskIfVisible(prPage: Page): Promise<boolean> {
    const clicked = await prPage
      .evaluate(() => {
        const nextRegex = /^(next task|tâche suivante)/i;
        const buttons = Array.from(
          document.querySelectorAll<HTMLElement>('button, a, [role="button"]')
        );
        for (const btn of buttons) {
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const text = (btn.innerText || '').replace(/\s+/g, ' ').trim();
          if (nextRegex.test(text)) {
            btn.click();
            return true;
          }
        }
        return false;
      })
      .catch(() => false);

    if (clicked) {
      await this.sleep(150);
      return true;
    }
    return false;
  }

  private async isTaskTaken(prPage: Page): Promise<boolean> {
    return prPage
      .evaluate(() => {
        const takenRegex =
          /all places are taken|toutes les places sont prises|someone took the last place|quelqu['’]un a pris la dernière place/i;
        const rightHalfText = Array.from(document.querySelectorAll<HTMLElement>('div, p, span, section'))
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && rect.left >= window.innerWidth * 0.45;
          })
          .map((el) => el.innerText || '')
          .join('\n');
        return takenRegex.test(rightHalfText);
      })
      .catch(() => false);
  }

  private async waitForStartOrTaken(
    prPage: Page,
    startBtn: Locator
  ): Promise<'start' | 'taken' | 'timeout'> {
    const deadline = Date.now() + scaledMs(4500);
    while (Date.now() < deadline && this.running) {
      const quickState = await prPage
        .evaluate(() => {
          const takenRegex =
            /all places are taken|toutes les places sont prises|someone took the last place|quelqu['’]un a pris la dernière place/i;
          const startRegex = /^(commencer|start)\b/i;

          const rightNodes = Array.from(document.querySelectorAll<HTMLElement>('div, p, span, section')).filter(
            (el) => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0 && rect.left >= window.innerWidth * 0.45;
            }
          );

          for (const el of rightNodes) {
            if (takenRegex.test(el.innerText || '')) {
              return 'taken' as const;
            }
          }

          const buttons = Array.from(document.querySelectorAll<HTMLElement>('button'));
          for (const btn of buttons) {
            const rect = btn.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const text = (btn.innerText || '').replace(/\s+/g, ' ').trim();
            if (startRegex.test(text)) {
              return 'start' as const;
            }
          }

          return 'pending' as const;
        })
        .catch(() => 'pending' as const);

      if (quickState === 'taken') return 'taken';
      if (quickState === 'start' && (await startBtn.isVisible().catch(() => false))) return 'start';

      await this.sleep(100);
    }
    return (await this.isTaskTaken(prPage)) ? 'taken' : 'timeout';
  }

  private async handleTaskTaken(prPage: Page, taskKey: string): Promise<void> {
    this.markTaskSkipped(taskKey);
    this.log('info', `Tâche ${taskKey || ''} déjà prise (« All places are taken »), passage à la suivante...`.trim());
    await this.clickNextTaskIfVisible(prPage);
  }

  private async findBestMatchingTask(
    prPage: Page
  ): Promise<{ locator: Locator; text: string; placesLeft: number; reward: number; taskKey: string } | null> {
    this.pruneSkippedTasks();

    const skippedKeys = Array.from(this.recentlySkippedTasks.keys());
    const filterMode = this.config.taskFilter;

    const picked = await prPage.evaluate(
      ({ filter, skipped }: { filter: BrowserBotConfig['taskFilter']; skipped: string[] }) => {
        const prev = document.querySelectorAll('[data-prbot-pick]');
        prev.forEach((el) => el.removeAttribute('data-prbot-pick'));

        const patterns: Record<BrowserBotConfig['taskFilter'], RegExp> = {
          all: /(Abonnement sur Instagram|Follow on Instagram|Like sur Instagram|J['’]aime sur Instagram|Like on Instagram)/i,
          follow: /(Abonnement sur Instagram|Follow on Instagram)/i,
          like: /(Like sur Instagram|J['’]aime sur Instagram|Like on Instagram)/i,
        };
        const taskRegex = patterns[filter];
        const excludeRegex =
          /commencer|\bstart\b|vérifier|\bverify\b|check my (follow|like)|annuler la tâche|cancel task|cancel this task|yes, cancel it|fin de la liste|end of list|next task|tâche suivante|all places are taken|toutes les places sont prises|places left|places restantes|\breward\b|récompense/i;

        const extractKey = (raw: string): string => {
          const handleMatch = raw.match(/@[A-Za-z0-9._]+/);
          if (handleMatch) return handleMatch[0].toLowerCase();
          return raw.replace(/\s+/g, ' ').trim().slice(0, 80).toLowerCase();
        };

        const parsePlaces = (raw: string): number => {
          const colonMatch = raw.match(/places?\s*:\s*([\d.,\s]+)/i);
          if (colonMatch) {
            const num = Number.parseInt(colonMatch[1].replace(/\D/g, ''), 10);
            if (!Number.isNaN(num)) return num;
          }
          const leftMatch = raw.match(/(\d[\d.,\s]*)\s*(?:left|places?\b|restantes?)/i);
          if (leftMatch) {
            const num = Number.parseInt(leftMatch[1].replace(/\D/g, ''), 10);
            if (!Number.isNaN(num)) return num;
          }
          return 0;
        };

        const parsePrice = (raw: string): number => {
          const m = raw.match(/\$\s*([0-9]+(?:\.[0-9]+)?)/);
          return m ? Number.parseFloat(m[1]) : 0;
        };

        const allElements = Array.from(
          document.querySelectorAll<HTMLElement>('button, a, [role="button"], li, div')
        );

        const rawMatches: HTMLElement[] = [];
        for (const el of allElements) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (rect.width > 650 || rect.height > 160) continue;
          if (rect.left > window.innerWidth * 0.68) continue;

          const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (!text || text.length > 220) continue;
          if (!taskRegex.test(text) || !/\$\s*\d+\.\d+/.test(text)) continue;
          if (excludeRegex.test(text)) continue;

          rawMatches.push(el);
        }

        // Keep only innermost elements (not containing another matched element)
        const innermost = rawMatches.filter(
          (el) => !rawMatches.some((other) => other !== el && el.contains(other))
        );

        const candidates = innermost
          .map((el) => {
            const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
            const taskKey = extractKey(text);
            return {
              el,
              text,
              taskKey,
              placesLeft: parsePlaces(text),
              reward: parsePrice(text),
            };
          })
          .filter((item) => !skipped.includes(item.taskKey));

        if (candidates.length === 0) {
          return null;
        }

        candidates.sort((a, b) => {
          if (b.placesLeft !== a.placesLeft) {
            return b.placesLeft - a.placesLeft;
          }
          return b.reward - a.reward;
        });

        const best = candidates[0];
        best.el.setAttribute('data-prbot-pick', '1');
        return {
          text: best.text,
          placesLeft: best.placesLeft,
          reward: best.reward,
          taskKey: best.taskKey,
        };
      },
      { filter: filterMode, skipped: skippedKeys }
    );

    if (!picked) {
      return null;
    }

    return {
      locator: prPage.locator('[data-prbot-pick="1"]').first(),
      ...picked,
    };
  }

  private async getRightPanelText(prPage: Page): Promise<string> {
    const panel = prPage
      .locator('div')
      .filter({
        has: prPage.locator('button', {
          hasText: /^(vérifier|verify|check\s+my\s+(follow|like)|commencer|start)\b/i,
        }),
      })
      .filter({ hasText: /reward|récompense|account|compte/i })
      .last();
    return panel.innerText().catch(() => '');
  }

  private detectTaskAction(text: string): 'follow' | 'like' {
    if (
      /^(?:like|j['’]aime)\b/i.test(text.trim()) ||
      /\b(like\s+(?:on|sur)\s+instagram|j['’]aime\s+sur\s+instagram|check\s+my\s+like|confirm\s+your\s+like|open\s+the\s+post\s+and\s+like)\b/i.test(
        text
      )
    ) {
      return 'like';
    }
    return 'follow';
  }

  private parseReward(text: string): number {
    const match = text.match(/\$\s*([0-9]+(?:\.[0-9]+)?)/);
    return match ? Number.parseFloat(match[1]) : 0;
  }

  private async findInstagramLinkLocator(prPage: Page): Promise<{ locator: Locator; href: string | null } | null> {
    const viewportWidth = prPage.viewportSize()?.width ?? 1280;

    // 1. Check visible <a href*="instagram.com"> links, preferring the rightmost one (task detail panel)
    const links = prPage.locator('a[href*="instagram.com"]');
    const count = await links.count().catch(() => 0);
    let bestLink: { index: number; href: string; x: number } | null = null;

    for (let i = 0; i < count; i++) {
      const link = links.nth(i);
      if (!(await link.isVisible().catch(() => false))) continue;
      const href = await link.getAttribute('href').catch(() => null);
      if (!href || !/instagram\.com\/[^/?#]+/i.test(href) || /pr\.?social/i.test(href)) continue;

      const box = await link.boundingBox().catch(() => null);
      const x = box?.x ?? 0;
      if (!bestLink || x > bestLink.x) {
        bestLink = { index: i, href, x };
      }
    }

    if (bestLink) {
      return {
        locator: links.nth(bestLink.index),
        href: bestLink.href.startsWith('http') ? bestLink.href : `https://${bestLink.href.replace(/^\/+/, '')}`,
      };
    }

    // 2. Fallback: find a clickable arrow button/link inside the right-hand "Open the profile..." / "www.instagram..." box
    const openSection = prPage
      .locator('div')
      .filter({ hasText: /open the profile|ouvrez le profil|open the post|ouvrez la publication/i })
      .last();
    const clickables = openSection.locator('a, button, [role="button"]');
    const clickableCount = await clickables.count().catch(() => 0);
    for (let i = 0; i < clickableCount; i++) {
      const el = clickables.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const box = await el.boundingBox().catch(() => null);
      if (box && box.x >= viewportWidth * 0.4) {
        const href = await el.getAttribute('href').catch(() => null);
        return { locator: el, href };
      }
    }

    return null;
  }

  private async openInstagramFromPrSocial(
    prPage: Page
  ): Promise<{ status: 'opened' | 'taken' | 'not_found' | 'stopped'; page?: Page; url?: string }> {
    if (!this.context) return { status: 'stopped' };

    const popupTimeoutMs = readPopupTimeoutMs();
    const deadline = Date.now() + scaledMs(10000);
    while (Date.now() < deadline && this.running) {
      if (await this.isTaskTaken(prPage)) {
        return { status: 'taken' };
      }

      const target = await this.findInstagramLinkLocator(prPage);
      if (target) {
        this.log('info', `Clic sur le lien Instagram PR.Social${target.href ? ` (${target.href})` : ''}...`);

        const knownPages = new Set(this.context.pages());
        const popupPromise = this.context
          .waitForEvent('page', { timeout: popupTimeoutMs })
          .catch(() => null);
        await target.locator.click({ timeout: scaledMs(5000) });
        const popupPage = await popupPromise;

        if (popupPage) {
          return { status: 'opened', page: popupPage, url: target.href ?? popupPage.url() };
        }

        const findNewTab = () =>
          this.context
            ?.pages()
            .find((page) => page !== prPage && !knownPages.has(page) && !page.isClosed());

        const appearedTab = findNewTab();
        if (appearedTab) {
          return { status: 'opened', page: appearedTab, url: target.href ?? appearedTab.url() };
        }

        // If clicking opened Instagram in the same tab, navigate back and open in a new tab
        if (prPage.url().includes('instagram.com')) {
          const currentIgUrl = prPage.url();
          await prPage.goBack({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
          const lateTab = findNewTab();
          if (lateTab) {
            return { status: 'opened', page: lateTab, url: currentIgUrl };
          }
          const igPage = await this.context.newPage();
          await igPage.goto(currentIgUrl, { waitUntil: 'domcontentloaded', timeout: scaledMs(30000) });
          return { status: 'opened', page: igPage, url: currentIgUrl };
        }

        // Fallback if click didn't open a popup but we have the href
        if (target.href) {
          const lateTab = findNewTab();
          if (lateTab) {
            return { status: 'opened', page: lateTab, url: target.href ?? lateTab.url() };
          }
          const igPage = await this.context.newPage();
          await igPage.goto(target.href, { waitUntil: 'domcontentloaded', timeout: scaledMs(30000) });
          return { status: 'opened', page: igPage, url: target.href };
        }
      }

      await this.sleep(120);
    }

    return this.running ? { status: 'not_found' } : { status: 'stopped' };
  }

  private async performInstagramActionInTab(
    igPage: Page,
    action: 'follow' | 'like'
  ): Promise<'ok' | 'unavailable' | 'failed' | 'uncertain' | 'paused' | 'stopped'> {
    let actionClicked = false;

    try {
      const loadStart = Date.now();
      await igPage.bringToFront();
      await igPage.waitForLoadState('domcontentloaded', { timeout: scaledMs(30000) }).catch(() => undefined);
      await this.sleep(this.randomBetween(scaledMs(2500), scaledMs(4500)));
      if (!this.running) return 'stopped';

      const currentUrl = igPage.url().toLowerCase();
      if (currentUrl.includes('/accounts/login') || currentUrl.includes('/challenge')) {
        const resumed = await this.waitForUserResume(
          'Instagram demande une connexion ou une vérification. Réglez-le dans l’onglet Instagram, puis cliquez sur « Reprendre le bot ».'
        );
        return resumed ? 'paused' : 'stopped';
      }

      if (await this.hasSecurityChallenge(igPage)) {
        const resumed = await this.waitForUserResume(
          'CAPTCHA / vérification de sécurité détecté sur Instagram. Résolvez-le dans Chromium, puis cliquez sur « Reprendre le bot ».'
        );
        return resumed ? 'paused' : 'stopped';
      }

      const bodyText = await igPage.locator('body').innerText().catch(() => '');
      if (
        /sorry, this page isn't available|cette page n'est malheureusement pas disponible|page not found/i.test(
          bodyText
        )
      ) {
        this.log('warning', `Page Instagram indisponible : ${igPage.url()}`);
        return 'unavailable';
      }

      if (action === 'follow') {
        const followState = await this.waitForInstagramFollowState(igPage);
        const detectElapsed = formatDuration(Date.now() - loadStart);
        if (followState.state === 'already_following') {
          this.log('info', `Compte déjà suivi sur Instagram (${followState.label}, ${detectElapsed}), passage à la vérification`);
          return 'ok';
        }
        if (followState.state === 'not_found' || !followState.button) {
          this.log(
            'warning',
            `Bouton Follow/Suivre introuvable sur Instagram après ${detectElapsed} (boutons visibles : ${followState.seenButtons.join(', ') || 'aucun'})`
          );
          return 'failed';
        }

        const clickStart = Date.now();
        await followState.button.click({ timeout: scaledMs(5000) });
        actionClicked = true;
        this.log(
          'info',
          `Clic sur « ${followState.label} » sur Instagram (chargement+détection ${detectElapsed}), confirmation du changement...`
        );

        const confirmedOnIg = await this.waitForFollowConfirmation(igPage);
        const confirmElapsed = formatDuration(Date.now() - clickStart);
        if (confirmedOnIg === 'blocked') {
          await this.waitForUserResume(
            'Instagram limite temporairement les actions (« Try Again Later / Action Blocked »). Patientez puis cliquez sur « Reprendre le bot ».'
          );
          return 'paused';
        }

        if (confirmedOnIg === 'unchanged') {
          this.log('warning', `Le bouton affiche toujours Follow/Suivre après revérification (${confirmElapsed})`);
          return 'failed';
        }

        if (confirmedOnIg === 'uncertain') {
          this.log('warning', `Confirmation Follow incertaine sur Instagram après ${confirmElapsed}`);
          return 'uncertain';
        }

        this.log('info', `Confirmation Follow réussie sur Instagram (${confirmElapsed})`);
        await this.sleep(this.randomBetween(scaledMs(1500), scaledMs(3000)));
        return 'ok';
      } else {
        // Like action
        const likeState = await this.waitForInstagramLikeState(igPage);
        const detectElapsed = formatDuration(Date.now() - loadStart);
        if (likeState.state === 'already_liked') {
          this.log('info', `Publication déjà likée sur Instagram (${detectElapsed}), passage à la vérification`);
          return 'ok';
        }
        if (likeState.state === 'not_found') {
          this.log(
            'warning',
            `Bouton Like/J’aime introuvable sur Instagram après ${detectElapsed} (labels vus : ${likeState.seenLabels.join(', ') || 'aucun'})`
          );
          return 'failed';
        }

        const likeTarget = igPage.locator('[data-igbot-like="1"]').first();
        await likeTarget.scrollIntoViewIfNeeded({ timeout: scaledMs(3000) }).catch(() => undefined);
        await this.sleep(scaledMs(300));

        const clickStart = Date.now();
        await likeTarget.click({ timeout: scaledMs(5000) });
        actionClicked = true;
        this.log(
          'info',
          `Clic sur « ${likeState.label} » sur Instagram (chargement+détection ${detectElapsed}), confirmation...`
        );

        const confirmedLike = await this.waitForLikeConfirmation(igPage);
        const confirmElapsed = formatDuration(Date.now() - clickStart);
        if (confirmedLike === 'blocked') {
          await this.waitForUserResume(
            'Instagram limite temporairement les actions (« Try Again Later / Action Blocked »). Patientez puis cliquez sur « Reprendre le bot ».'
          );
          return 'paused';
        }

        if (confirmedLike === 'unchanged') {
          this.log('warning', `Le statut Like n’a pas changé sur Instagram après revérification (${confirmElapsed})`);
          return 'failed';
        }

        if (confirmedLike === 'uncertain') {
          this.log('warning', `Confirmation Like incertaine sur Instagram après ${confirmElapsed}`);
          return 'uncertain';
        }

        this.log('info', `Confirmation Like réussie sur Instagram (${confirmElapsed})`);
        await this.sleep(this.randomBetween(scaledMs(1500), scaledMs(2500)));
        return 'ok';
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.log('error', `Erreur dans l’onglet Instagram : ${message}`);
      return actionClicked ? 'uncertain' : 'failed';
    } finally {
      if (!igPage.isClosed() && !this.pausedReason) {
        await igPage.close().catch(() => undefined);
      }
    }
  }

  private async waitForInstagramFollowState(
    igPage: Page
  ): Promise<{ state: 'can_follow' | 'already_following' | 'not_found'; button?: Locator; label?: string; seenButtons: string[] }> {
    const deadline = Date.now() + scaledMs(12000);
    let seenButtons: string[] = [];

    while (Date.now() < deadline && this.running) {
      const buttons = igPage.locator('header button, main button, header [role="button"], main [role="button"]');
      const count = await buttons.count().catch(() => 0);
      const labels: string[] = [];

      for (let i = 0; i < count; i++) {
        const btn = buttons.nth(i);
        if (!(await btn.isVisible().catch(() => false))) continue;
        const raw = await btn.innerText().catch(() => '');
        const text = raw.replace(/\s+/g, ' ').trim();
        if (!text) continue;
        labels.push(text);

        if (/^(suivi\(e\)|suivi|abonné\(e\)|abonné|following|requested|demandé|en attente)\b/i.test(text)) {
          return { state: 'already_following', label: text, seenButtons: labels };
        }

        if (/^(suivre|follow|s'abonner|follow back|suivre en retour)$/i.test(text)) {
          return { state: 'can_follow', button: btn, label: text, seenButtons: labels };
        }
      }

      seenButtons = labels;
      await this.sleep(500);
    }

    return { state: 'not_found', seenButtons };
  }

  private async readFollowConfirmationState(
    igPage: Page
  ): Promise<'confirmed' | 'blocked' | 'unchanged' | 'ambiguous'> {
    const afterText = await igPage.locator('body').innerText().catch(() => '');
    if (/try again later|action blocked|réessayez plus tard|action bloquée|limit how often/i.test(afterText)) {
      return 'blocked';
    }

    const buttons = igPage.locator('header button, main button, header [role="button"], main [role="button"]');
    const count = await buttons.count().catch(() => 0);
    let stillShowsFollow = false;
    let visibleCount = 0;

    for (let i = 0; i < count; i++) {
      const btn = buttons.nth(i);
      if (!(await btn.isVisible().catch(() => false))) continue;
      const text = (await btn.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      visibleCount += 1;

      if (/^(suivi\(e\)|suivi|abonné\(e\)|abonné|following|requested|demandé|en attente)\b/i.test(text)) {
        return 'confirmed';
      }
      if (/^(suivre|follow|s'abonner|follow back|suivre en retour)$/i.test(text)) {
        stillShowsFollow = true;
      }
    }

    if (stillShowsFollow) {
      return 'unchanged';
    }
    if (visibleCount > 0) {
      return 'confirmed';
    }
    return 'ambiguous';
  }

  private async waitForFollowConfirmation(
    igPage: Page
  ): Promise<'confirmed' | 'blocked' | 'unchanged' | 'uncertain'> {
    const deadline = Date.now() + scaledMs(7000);
    while (Date.now() < deadline && this.running) {
      const state = await this.readFollowConfirmationState(igPage);
      if (state === 'confirmed' || state === 'blocked') {
        return state;
      }

      await this.sleep(500);
    }

    if (!this.running) {
      return 'uncertain';
    }

    // Wait for slow network activity / UI update to settle before a final recheck
    await igPage.waitForLoadState('networkidle', { timeout: scaledMs(5000) }).catch(() => undefined);
    await this.sleep(scaledMs(2000));

    const finalState = await this.readFollowConfirmationState(igPage);
    if (finalState === 'ambiguous') {
      return 'uncertain';
    }
    return finalState;
  }

  private async waitForInstagramLikeState(
    igPage: Page
  ): Promise<{ state: 'can_like' | 'already_liked' | 'not_found'; label?: string; seenLabels: string[] }> {
    const deadline = Date.now() + scaledMs(12000);
    let seenLabels: string[] = [];

    while (Date.now() < deadline && this.running) {
      const result = await igPage.evaluate(() => {
        document.querySelectorAll('[data-igbot-like]').forEach((el) => el.removeAttribute('data-igbot-like'));

        const likeRegex = /^(like|j['’]aime)$/i;
        const unlikeRegex = /^(unlike|je n['’]aime plus|ne plus aimer)$/i;

        const nodes = Array.from(
          document.querySelectorAll<HTMLElement>('svg[aria-label], button[aria-label], [role="button"][aria-label]')
        );

        const seen: string[] = [];
        const likeCandidates: Array<{ target: HTMLElement; label: string; score: number }> = [];
        let hasMainUnlike = false;

        for (const node of nodes) {
          const rect = node.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const label = (node.getAttribute('aria-label') || '').trim();
          if (!label) continue;
          if (!seen.includes(label)) seen.push(label);

          const isInViewport =
            rect.top >= 0 &&
            rect.left >= 0 &&
            rect.bottom <= window.innerHeight + 250 &&
            rect.right <= window.innerWidth;

          if (unlikeRegex.test(label) && rect.width >= 18) {
            hasMainUnlike = true;
          }

          if (likeRegex.test(label)) {
            const clickable =
              (node.closest('button, [role="button"]') as HTMLElement | null) || node;
            const clickRect = clickable.getBoundingClientRect();
            if (clickRect.width <= 0 || clickRect.height <= 0) continue;

            // Main post/reel heart icons are >= 20px (comment hearts are 12px)
            let score = rect.width >= 20 ? 100 : 10;
            if (isInViewport) score += 50;
            if (node.closest('article, main')) score += 20;

            likeCandidates.push({ target: clickable, label, score });
          }
        }

        if (likeCandidates.length > 0) {
          likeCandidates.sort((a, b) => b.score - a.score);
          likeCandidates[0].target.setAttribute('data-igbot-like', '1');
          return { state: 'can_like' as const, label: likeCandidates[0].label, seen };
        }

        if (hasMainUnlike) {
          return { state: 'already_liked' as const, seen };
        }

        return { state: 'not_found' as const, seen };
      });

      if (result.state === 'can_like' || result.state === 'already_liked') {
        return { state: result.state, label: result.label, seenLabels: result.seen };
      }

      seenLabels = result.seen;
      await this.sleep(500);
    }

    return { state: 'not_found', seenLabels };
  }

  private async readLikeConfirmationState(
    igPage: Page
  ): Promise<'confirmed' | 'blocked' | 'unchanged' | 'ambiguous'> {
    const afterText = await igPage.locator('body').innerText().catch(() => '');
    if (/try again later|action blocked|réessayez plus tard|action bloquée|limit how often/i.test(afterText)) {
      return 'blocked';
    }

    return igPage
      .evaluate(() => {
        const likeRegex = /^(like|j['’]aime)$/i;
        const unlikeRegex = /^(unlike|je n['’]aime plus|ne plus aimer)$/i;
        const nodes = Array.from(
          document.querySelectorAll<HTMLElement>('svg[aria-label], button[aria-label], [role="button"][aria-label]')
        );

        let hasMainUnlike = false;
        let hasMainLike = false;

        for (const node of nodes) {
          const rect = node.getBoundingClientRect();
          if (rect.width < 18 || rect.height < 18) continue;
          const label = (node.getAttribute('aria-label') || '').trim();
          if (unlikeRegex.test(label)) {
            hasMainUnlike = true;
          } else if (likeRegex.test(label)) {
            hasMainLike = true;
          }
        }

        if (hasMainUnlike) return 'confirmed' as const;
        if (hasMainLike) return 'unchanged' as const;
        return 'ambiguous' as const;
      })
      .catch(() => 'ambiguous' as const);
  }

  private async waitForLikeConfirmation(
    igPage: Page
  ): Promise<'confirmed' | 'blocked' | 'unchanged' | 'uncertain'> {
    const deadline = Date.now() + scaledMs(7000);
    while (Date.now() < deadline && this.running) {
      const state = await this.readLikeConfirmationState(igPage);
      if (state === 'confirmed' || state === 'blocked') {
        return state;
      }

      await this.sleep(400);
    }

    if (!this.running) {
      return 'uncertain';
    }

    // Wait for slow network activity / UI update to settle before a final recheck
    await igPage.waitForLoadState('networkidle', { timeout: scaledMs(5000) }).catch(() => undefined);
    await this.sleep(scaledMs(2000));

    const finalState = await this.readLikeConfirmationState(igPage);
    if (finalState === 'ambiguous') {
      return 'uncertain';
    }
    return finalState;
  }

  private async waitForVerificationResult(
    prPage: Page,
    taskKey: string,
    igUrl?: string
  ): Promise<'verified' | 'rejected' | 'uncertain'> {
    const deadline = Date.now() + scaledMs(25000);
    const verifyBtn = prPage.locator('button', { hasText: VERIFY_BUTTON_REGEX }).first();
    const cancelBtn = prPage.locator('button, a', { hasText: CANCEL_PANEL_REGEX }).first();
    const checkingText = prPage.locator('button, div', { hasText: /checking|vérification en cours/i }).first();
    const submittedBanner = prPage
      .locator('text=/on review|en vérification|open my tasks|ouvrir mes tâches/i')
      .first();
    const rejectionRegex =
      /abonnement introuvable|non trouvé|not found|failed|échoué|vous n'avez pas|you haven't|couldn't verify|impossible de vérifier|not confirmed|not subscribed|pas abonné/i;

    // Give PR.Social a brief moment to start the verification request
    await this.sleep(scaledMs(1200));

    while (Date.now() < deadline && this.running) {
      if (await submittedBanner.isVisible().catch(() => false)) {
        return 'verified';
      }

      const panelText = await this.getRightPanelText(prPage);
      if (rejectionRegex.test(panelText)) {
        return 'rejected';
      }

      const verifyVisible = await verifyBtn.isVisible().catch(() => false);
      const cancelVisible = await cancelBtn.isVisible().catch(() => false);
      const isChecking = await checkingText.isVisible().catch(() => false);

      // Fallback: panel closed completely without error
      if (!verifyVisible && !cancelVisible && !isChecking) {
        await this.sleep(scaledMs(600));
        if (await submittedBanner.isVisible().catch(() => false)) {
          return 'verified';
        }
        const recheckText = await this.getRightPanelText(prPage);
        if (rejectionRegex.test(recheckText)) {
          return 'rejected';
        }
        return 'verified';
      }

      await this.sleep(800);
    }

    if (!this.running) {
      return 'uncertain';
    }

    this.log(
      'info',
      'Délai de vérification PR.Social expiré, consultation de « Mes tâches » avant de conclure...'
    );
    const inMyTasks = await this.checkTaskInMyTasks(prPage, taskKey, igUrl);
    if (inMyTasks) {
      return 'verified';
    }

    return 'uncertain';
  }

  private async checkTaskInMyTasks(prPage: Page, taskKey: string, igUrl?: string): Promise<boolean> {
    const checkStart = Date.now();
    const returnUrl = prPage.url().includes('pr.social/tasks') ? prPage.url() : PR_SOCIAL_TASKS_URL;

    try {
      const myTasksTrigger = prPage
        .locator('button, a', { hasText: /^(open my tasks|ouvrir mes tâches|my tasks|mes tâches)$/i })
        .first();

      if (await myTasksTrigger.isVisible().catch(() => false)) {
        await myTasksTrigger.click({ timeout: scaledMs(5000) }).catch(() => undefined);
        await prPage.waitForLoadState('domcontentloaded', { timeout: scaledMs(15000) }).catch(() => undefined);
      }

      if (!prPage.url().includes('my-tasks') && !prPage.url().includes('my_tasks')) {
        const sidebarLink = prPage.locator('a[href*="my-tasks"], a[href*="my_tasks"], a:has-text("Mes tâches"), a:has-text("My tasks")').first();
        if (await sidebarLink.isVisible().catch(() => false)) {
          await sidebarLink.click({ timeout: scaledMs(5000) }).catch(() => undefined);
          await prPage.waitForLoadState('domcontentloaded', { timeout: scaledMs(15000) }).catch(() => undefined);
        }
      }

      if (!prPage.url().includes('my')) {
        await prPage.goto('https://pr.social/my-tasks', { waitUntil: 'domcontentloaded', timeout: scaledMs(20000) }).catch(() => undefined);
      } else {
        await prPage.reload({ waitUntil: 'domcontentloaded', timeout: scaledMs(20000) }).catch(() => undefined);
      }

      await prPage.waitForLoadState('networkidle', { timeout: scaledMs(6000) }).catch(() => undefined);
      await this.sleep(scaledMs(1500));

      const cleanHandle = taskKey.replace(/^@/, '').trim().toLowerCase();
      const postCodeMatch = igUrl?.match(/instagram\.com\/(?:p|reel|reels)\/([A-Za-z0-9_-]+)/i);
      const postCode = postCodeMatch ? postCodeMatch[1].toLowerCase() : '';

      const found = await prPage
        .evaluate(
          ({ handle, code }) => {
            const statusRegex =
              /on review|en vérification|in review|checking|vérification en cours|pending|en attente|approved|approuvé|completed|terminé/i;
            const rows = Array.from(
              document.querySelectorAll<HTMLElement>('tr, [role="row"], article, li, div')
            );

            for (const row of rows) {
              const rect = row.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0 || rect.height > 260) continue;
              const text = (row.innerText || '').replace(/\s+/g, ' ').trim();
              if (!text || text.length > 400) continue;

              const lower = text.toLowerCase();
              const html = (row.innerHTML || '').toLowerCase();
              const matchesHandle = Boolean(handle && lower.includes(handle));
              const matchesCode = Boolean(code && (lower.includes(code) || html.includes(code)));
              if ((matchesHandle || matchesCode) && statusRegex.test(text)) {
                return true;
              }
            }

            return false;
          },
          { handle: cleanHandle, code: postCode }
        )
        .catch(() => false);

      this.log(
        found ? 'success' : 'info',
        `Vérification dans « Mes tâches » (${formatDuration(Date.now() - checkStart)}) : ${found ? 'tâche trouvée (« En vérification »)' : 'non trouvée'
        }`
      );
      return found;
    } catch {
      return false;
    } finally {
      await prPage
        .goto(returnUrl, { waitUntil: 'domcontentloaded', timeout: scaledMs(20000) })
        .catch(() => undefined);
    }
  }

  private async cancelCurrentTask(prPage: Page, brokenLink = false): Promise<void> {
    try {
      // If the 2-step confirmation is already showing, click "Yes, cancel it" directly
      const confirmCancelBtn = prPage
        .locator('button, a', { hasText: /^(yes, cancel it|oui, annuler)/i })
        .first();
      if (await confirmCancelBtn.isVisible().catch(() => false)) {
        await confirmCancelBtn.click();
        await this.sleep(1500);
        this.log('info', 'Annulation confirmée de la tâche PR.Social');
        return;
      }

      const selectorText = brokenLink
        ? /le lien ne fonctionne pas|link doesn't work|link does not work|annuler la tâche|cancel task/i
        : /annuler la tâche|cancel task|^cancel$/i;
      const cancelBtn = prPage.locator('button, a', { hasText: selectorText }).first();
      if (await cancelBtn.isVisible().catch(() => false)) {
        await cancelBtn.click();
        await this.sleep(800);

        // PR.Social asks "Cancel this task? Yes, cancel it"
        const confirmAfterClick = prPage
          .locator('button, a', { hasText: /^(yes, cancel it|oui, annuler)/i })
          .first();
        if (await confirmAfterClick.isVisible().catch(() => false)) {
          await confirmAfterClick.click();
          await this.sleep(1200);
        }

        this.log('info', 'Tâche PR.Social annulée');
      }
    } catch {
      // Ignore cancel errors
    }
  }

  private async maybeAutoWithdraw(prPage: Page): Promise<void> {
    if (!this.running || !isAutoWithdrawEnabled()) {
      return;
    }

    const now = Date.now();
    const checkIntervalMs = readAutoWithdrawCheckMs();
    if (this.lastWithdrawCheckAt > 0 && now - this.lastWithdrawCheckAt < checkIntervalMs) {
      return;
    }
    if (this.lastWithdrawAttemptAt > 0 && now - this.lastWithdrawAttemptAt < WITHDRAW_ATTEMPT_COOLDOWN_MS) {
      return;
    }

    // Never interrupt an active login/CAPTCHA or an active in-progress task
    if (
      (await this.isPrSocialLoginRequired(prPage)) ||
      (await this.hasSecurityChallenge(prPage))
    ) {
      return;
    }

    const verifyVisible = await prPage
      .locator('button', { hasText: VERIFY_BUTTON_REGEX })
      .first()
      .isVisible()
      .catch(() => false);
    if (verifyVisible) {
      return;
    }

    this.lastWithdrawCheckAt = now;
    const minUsd = readAutoWithdrawMinUsd();
    const checkStart = Date.now();
    const returnUrl = prPage.url().includes('pr.social/tasks') ? prPage.url() : PR_SOCIAL_TASKS_URL;

    try {
      await prPage.bringToFront();

      const dashboardLink = prPage
        .locator('a[href*="dashboard"], a:has-text("Tableau de bord"), a:has-text("Dashboard")')
        .first();
      if (await dashboardLink.isVisible().catch(() => false)) {
        await dashboardLink.click({ timeout: scaledMs(5000) }).catch(() => undefined);
        await prPage.waitForLoadState('domcontentloaded', { timeout: scaledMs(15_000) }).catch(() => undefined);
      }

      if (!prPage.url().includes('dashboard') && !prPage.url().endsWith('pr.social/')) {
        await prPage.goto(PR_SOCIAL_DASHBOARD_URL, {
          waitUntil: 'domcontentloaded',
          timeout: scaledMs(25_000),
        });
      }

      await prPage.waitForLoadState('networkidle', { timeout: scaledMs(6000) }).catch(() => undefined);
      await this.sleep(scaledMs(1500));

      if (!this.running) return;
      if (await this.isPrSocialLoginRequired(prPage)) {
        return;
      }
      if (await this.hasSecurityChallenge(prPage)) {
        await this.waitForUserResume(
          'Vérification de sécurité détectée sur le Tableau de bord PR.Social. Résolvez-la puis cliquez sur « Reprendre le bot ».'
        );
        return;
      }

      const { availableUsd: initialBalance, pendingUsd } = await this.readDashboardBalances(prPage);
      if (initialBalance === null) {
        this.log(
          'warning',
          `Tableau de bord PR.Social : impossible de lire le solde vérifié (${formatDuration(Date.now() - checkStart)})`
        );
        return;
      }

      const pendingInfo = pendingUsd !== null ? `, en vérification : $${pendingUsd.toFixed(4)}` : '';
      this.log(
        'info',
        `Tableau de bord PR.Social : solde vérifié $${initialBalance.toFixed(4)}${pendingInfo} (seuil retrait auto : $${minUsd.toFixed(2)}, ${formatDuration(Date.now() - checkStart)})`
      );

      if (initialBalance < minUsd) {
        return;
      }

      const dashboardText = await prPage.locator('body').innerText().catch(() => '');
      if (/confirm(?:ez)?.*e-?mail|e-?mail.*not confirmed|e-?mail non confirmé/i.test(dashboardText)) {
        this.log('warning', 'Retrait auto impossible : e-mail PR.Social non confirmé.');
        return;
      }
      if (/already.*pending|demande.*en cours|retrait en cours|security hold|délai de sécurité/i.test(dashboardText)) {
        this.log('info', 'Un retrait PR.Social est déjà en cours ou en attente de sécurité.');
        this.lastWithdrawAttemptAt = Date.now();
        return;
      }

      const withdrawTrigger = prPage
        .locator('main button, main a, main [role="button"], button, a, [role="button"]')
        .filter({ hasText: /^(retirer|retrait|faire un retrait|demander un retrait|withdraw|request withdrawal|payout)$/i })
        .first();

      const hasFormAlready = await this.hasVisibleWithdrawForm(prPage);
      const beforeTriggerUrl = prPage.url();
      let urlChangedAfterTrigger = false;

      if (!hasFormAlready) {
        if (!(await withdrawTrigger.isVisible().catch(() => false))) {
          // Fallback to Wallet page if Withdraw button wasn't found on Dashboard
          await prPage
            .goto(PR_SOCIAL_WALLET_URL, { waitUntil: 'domcontentloaded', timeout: scaledMs(25_000) })
            .catch(() => undefined);
          await prPage.waitForLoadState('networkidle', { timeout: scaledMs(5000) }).catch(() => undefined);
          if (!(await withdrawTrigger.isVisible().catch(() => false)) && !(await this.hasVisibleWithdrawForm(prPage))) {
            this.log('warning', 'Bouton « Retirer / Withdraw » introuvable sur le Tableau de bord PR.Social.');
            return;
          }
        }
        if (await withdrawTrigger.isVisible().catch(() => false)) {
          await withdrawTrigger.click({ timeout: scaledMs(5000) });
          this.log('info', 'Clic sur « Retirer / Withdraw » sur le Tableau de bord PR.Social...');
          await prPage.waitForLoadState('networkidle', { timeout: scaledMs(4000) }).catch(() => undefined);
          await this.sleep(scaledMs(1200));
          urlChangedAfterTrigger = prPage.url() !== beforeTriggerUrl;
        }
      }

      // If PR.Social asks for 2FA code, let the user handle it safely
      const afterTriggerText = await prPage.locator('body').innerText().catch(() => '');
      if (/2fa|two-factor|deux facteurs|authenticator|code de vérification/i.test(afterTriggerText)) {
        const resumed = await this.waitForUserResume(
          'PR.Social demande un code 2FA pour le retrait. Validez-le dans Chromium puis cliquez sur « Reprendre le bot ».'
        );
        if (!resumed) return;
      }

      // Click "Max / Tout" if present in the withdrawal form/modal
      const maxBtn = prPage
        .locator('button, a, [role="button"]')
        .filter({ hasText: /^(max|tout|all|tout retirer|withdraw all)$/i })
        .first();
      if (await maxBtn.isVisible().catch(() => false)) {
        await maxBtn.click({ timeout: scaledMs(3000) }).catch(() => undefined);
        await this.sleep(scaledMs(400));
      }

      const hasFormOrDialog =
        hasFormAlready ||
        urlChangedAfterTrigger ||
        (await this.hasVisibleWithdrawForm(prPage)) ||
        (await prPage.locator('[role="dialog"]').first().isVisible().catch(() => false)) ||
        (await prPage
          .locator('button, [role="button"]')
          .filter({ hasText: /^(confirmer|confirm|oui|yes)\b/i })
          .first()
          .isVisible()
          .catch(() => false));

      if (hasFormOrDialog) {
        const formCheck = await this.prepareWithdrawForm(prPage, initialBalance);
        if (formCheck === 'missing_address') {
          this.log(
            'warning',
            'Champ adresse de dépôt vide sur PR.Social : retrait automatique annulé par sécurité.'
          );
          return;
        }

        // Click the final confirm/withdraw submit button inside modal or form
        const submitted = await this.clickConfirmWithdrawButton(prPage);
        if (!submitted) {
          this.log('warning', 'Bouton de confirmation du retrait introuvable ou désactivé sur PR.Social.');
          return;
        }
      }

      const outcome = await this.waitForWithdrawOutcome(prPage, initialBalance);
      this.lastWithdrawAttemptAt = Date.now();

      if (outcome === 'submitted') {
        this.log(
          'success',
          `Retrait automatique PR.Social demandé (~$${initialBalance.toFixed(4)}) en ${formatDuration(Date.now() - checkStart)} !`
        );
      } else if (outcome === 'needs_user') {
        await this.waitForUserResume(
          'Confirmation manuelle (2FA / sécurité) requise pour finaliser le retrait PR.Social. Terminez dans Chromium puis cliquez sur « Reprendre le bot ».'
        );
      } else {
        this.log(
          'warning',
          `Retrait PR.Social tenté ($${initialBalance.toFixed(4)}), statut incertain — vérification au prochain cycle.`
        );
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.log('warning', `Erreur lors du retrait automatique : ${message}`);
    } finally {
      if (this.running) {
        await prPage
          .goto(returnUrl, { waitUntil: 'domcontentloaded', timeout: scaledMs(25_000) })
          .catch(() => undefined);
      }
    }
  }

  private async readDashboardBalances(
    prPage: Page
  ): Promise<{ availableUsd: number | null; pendingUsd: number | null }> {
    return prPage
      .evaluate(() => {
        const amountRegex = /\$\s*([0-9]+(?:[.,][0-9]+)?)|([0-9]+(?:[.,][0-9]+)?)\s*\$/;
        const parseAmount = (text: string): number | null => {
          const match = text.match(amountRegex);
          if (!match) return null;
          const raw = (match[1] || match[2] || '').replace(',', '.');
          const value = Number.parseFloat(raw);
          return Number.isFinite(value) ? value : null;
        };

        const pendingRegex = /\b(pending|en attente|on review|en vérification|in review|en cours de vérification)\b/i;
        const excludeBalanceRegex =
          /\b(pending|en attente|on review|en vérification|minimum|min\.|earned|gagné|withdrawn|retiré|history|historique|aujourd['’]hui|today)\b/i;
        const balanceLabelRegex = /\b(balance|solde|available|disponible|withdrawable|retirable|vérifié|verified)\b/i;

        // 1. Detect "En vérification / On review / Pending" amount if displayed on the dashboard
        let pendingUsd: number | null = null;
        const allBlocks = Array.from(document.querySelectorAll<HTMLElement>('div, section, span, p'));
        for (const el of allBlocks) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || rect.height > 200) continue;
          const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (!text || text.length > 140 || !pendingRegex.test(text)) continue;
          const val = parseAmount(text);
          if (val !== null) {
            pendingUsd = val;
            break;
          }
        }

        // 2. Prefer the card/container that actually holds the "Retirer / Withdraw" button
        const withdrawBtnRegex = /^(retirer|retrait|faire un retrait|demander un retrait|withdraw|request withdrawal|payout)$/i;
        const withdrawBtns = Array.from(document.querySelectorAll<HTMLElement>('button, a, [role="button"]')).filter(
          (el) => {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const label = (el.innerText || '').replace(/\s+/g, ' ').trim();
            return withdrawBtnRegex.test(label);
          }
        );

        for (const btn of withdrawBtns) {
          let parent: HTMLElement | null = btn.parentElement;
          for (let depth = 0; depth < 4 && parent; depth += 1) {
            const text = (parent.innerText || '').replace(/\s+/g, ' ').trim();
            if (text && text.length <= 240 && !pendingRegex.test(text)) {
              const val = parseAmount(text);
              if (val !== null) {
                return { availableUsd: val, pendingUsd };
              }
            }
            parent = parent.parentElement;
          }
        }

        // 3. Fallback: labeled balance cards (excluding pending/today/earned)
        let bestCandidate: { value: number; score: number } | null = null;
        for (const el of allBlocks) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || rect.height > 240) continue;

          const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (!text || text.length > 180) continue;
          if (!balanceLabelRegex.test(text) || excludeBalanceRegex.test(text)) continue;

          const value = parseAmount(text);
          if (value === null) continue;

          let score = 100 - Math.min(text.length, 90);
          if (/available|disponible|balance|solde/i.test(text)) score += 30;
          if (!bestCandidate || score > bestCandidate.score) {
            bestCandidate = { value, score };
          }
        }

        if (bestCandidate) {
          return { availableUsd: bestCandidate.value, pendingUsd };
        }

        // 4. Last fallback: prominent $X.XX near top of main dashboard
        const topNodes = Array.from(document.querySelectorAll<HTMLElement>('main div, main span, main p'));
        for (const el of topNodes) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || rect.top > 420) continue;
          const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (!text || text.length > 40 || excludeBalanceRegex.test(text)) continue;
          const value = parseAmount(text);
          if (value !== null) {
            return { availableUsd: value, pendingUsd };
          }
        }

        return { availableUsd: null, pendingUsd };
      })
      .catch(() => ({ availableUsd: null, pendingUsd: null }));
  }

  private async hasVisibleWithdrawForm(prPage: Page): Promise<boolean> {
    return prPage
      .evaluate(() => {
        const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input'));
        return inputs.some((input) => {
          const rect = input.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const hint = `${input.name} ${input.placeholder} ${input.getAttribute('aria-label') || ''}`.toLowerCase();
          return /amount|montant|sum|usd|withdraw|retrait/.test(hint) || input.type === 'number';
        });
      })
      .catch(() => false);
  }

  private async prepareWithdrawForm(prPage: Page, availableUsd: number): Promise<'ok' | 'missing_address'> {
    const amountStr = (Math.floor(availableUsd * 10000) / 10000).toString();
    const result = await prPage
      .evaluate((fallbackAmount) => {
        const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input'));
        for (const input of inputs) {
          const rect = input.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;

          const containerText = (input.closest('label, div, form')?.textContent || '').toLowerCase();
          const hint = `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') || ''} ${containerText}`;

          if (/\b(address|adresse|wallet|portefeuille|bep20|trc20|ton)\b/i.test(hint) && !input.value.trim()) {
            return 'missing_address' as const;
          }
        }

        for (const input of inputs) {
          const rect = input.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || input.disabled || input.readOnly) continue;

          const containerText = (input.closest('label, div, form')?.textContent || '').toLowerCase();
          const hint = `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') || ''} ${containerText}`;
          const isAmount = input.type === 'number' || /\b(amount|montant|sum|usd)\b/i.test(hint);

          if (isAmount && (!input.value.trim() || Number.parseFloat(input.value.replace(',', '.')) <= 0)) {
            input.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            setter?.call(input, fallbackAmount);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            break;
          }
        }

        return 'ok' as const;
      }, amountStr)
      .catch(() => 'ok' as const);

    return result;
  }

  private async clickConfirmWithdrawButton(prPage: Page): Promise<boolean> {
    const scope = (await prPage.locator('[role="dialog"]').first().isVisible().catch(() => false))
      ? prPage.locator('[role="dialog"]').first()
      : (await prPage.locator('main').first().isVisible().catch(() => false))
        ? prPage.locator('main').first()
        : prPage.locator('form, body').first();

    const confirmBtn = scope
      .locator('button[type="submit"], button, [role="button"]')
      .filter({
        hasText: /^(confirmer|confirm|retirer|retrait|withdraw|request withdrawal|submit|envoyer|send|continue|continuer)/i,
      })
      .last();

    if (!(await confirmBtn.isVisible().catch(() => false))) {
      return false;
    }
    if (await confirmBtn.isDisabled().catch(() => false)) {
      return false;
    }

    await confirmBtn.click({ timeout: scaledMs(5000) });
    return true;
  }

  private async waitForWithdrawOutcome(
    prPage: Page,
    initialBalance: number
  ): Promise<'submitted' | 'needs_user' | 'uncertain'> {
    const deadline = Date.now() + scaledMs(10_000);
    await this.sleep(scaledMs(1200));

    while (Date.now() < deadline && this.running) {
      const bodyText = await prPage.locator('body').innerText().catch(() => '');
      if (/2fa|two-factor|deux facteurs|code de vérification|captcha|not a robot/i.test(bodyText)) {
        return 'needs_user';
      }
      if (
        /withdrawal.*(?:created|submitted|requested|pending|processing|success)|retrait.*(?:créé|soumis|demandé|en cours|traitement|succès)|security hold|délai de sécurité/i.test(
          bodyText
        )
      ) {
        return 'submitted';
      }

      const { availableUsd: currentBalance } = await this.readDashboardBalances(prPage);
      if (currentBalance !== null && currentBalance < initialBalance - 0.01) {
        return 'submitted';
      }

      await this.sleep(600);
    }

    return 'uncertain';
  }

  private randomBetween(min: number, max: number): number {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  private sleep(ms: number): Promise<void> {
    if (!this.running || this.abortController?.signal.aborted) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      const signal = this.abortController?.signal;
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);

      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
