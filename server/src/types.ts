export interface PeriodStats {
  tasks: number;
  earned: number;
}

export interface DailyStatEntry {
  date: string;
  label: string;
  tasks: number;
  earned: number;
}

export interface StatsSummary {
  today: PeriodStats;
  week: PeriodStats;
  month: PeriodStats;
  allTime: PeriodStats;
  last7Days: DailyStatEntry[];
}

export type BrowserTaskFilter = 'all' | 'follow' | 'like';

export interface BrowserBotConfig {
  taskFilter: BrowserTaskFilter;
  minDelaySec: number;
  maxDelaySec: number;
  maxTasks: number;
  targetAccount?: string;
}

export interface LogEntry {
  timestamp: string;
  level: 'info' | 'error' | 'warning' | 'success';
  message: string;
}

export interface WorkerProxyConfig {
  server: string;
  username?: string;
  password?: string;
}

export type WorkerNetworkMode = 'direct' | 'proxy' | 'tor';

export interface BotState {
  running: boolean;
  stats: {
    totalOrders: number;
    completedOrders: number;
    earned: number;
  };
  history?: StatsSummary;
  lastActivity?: string;
  logs: LogEntry[];
  pausedReason?: string | null;
  detectedIp?: string | null;
  torPort?: number | null;
}

export interface WorkerProfile {
  id: string;
  name: string;
  targetAccount?: string;
  profileDirName: string;
  networkMode?: WorkerNetworkMode;
  proxy?: WorkerProxyConfig;
}

/** Proxy exposé au tableau de bord : jamais de mot de passe. */
export interface PublicWorkerProxy {
  server: string;
  hasPassword: boolean;
}

export interface WorkerState extends Omit<WorkerProfile, 'proxy'> {
  proxy?: PublicWorkerProxy;
  queued: boolean;
  bot: BotState;
}

export interface DashboardState {
  workers: WorkerState[];
  history: StatsSummary;
  torInstalled: boolean;
}
