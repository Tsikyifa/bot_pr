import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DailyStatEntry, PeriodStats, StatsSummary } from './types.js';

interface DailyBucket {
  tasks: number;
  earned: number;
  workers?: Record<string, WorkerDailyBucket>;
}

interface WorkerDailyBucket {
  totalOrders: number;
  completedOrders: number;
  earned: number;
}

type PersistedStats = Record<string, DailyBucket>;

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getMondayOfWeek(date: Date): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = copy.getDay(); // 0 = Sunday, 1 = Monday...
  const diff = day === 0 ? -6 : 1 - day;
  copy.setDate(copy.getDate() + diff);
  return copy;
}

export class StatsStore {
  private readonly filePath: string;
  private buckets: PersistedStats = {};

  constructor(filePath?: string) {
    const defaultPath = fileURLToPath(new URL('../.bot-stats.json', import.meta.url));
    this.filePath = filePath || process.env.BOT_STATS_FILE || defaultPath;
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.buckets = {};
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const clean: PersistedStats = {};
        for (const [dateKey, val] of Object.entries(parsed)) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
            const bucket = this.cleanDailyBucket(val);
            if (bucket) {
              clean[dateKey] = bucket;
            }
          }
        }
        this.buckets = clean;
      }
    } catch {
      this.buckets = {};
    }
  }

  private cleanWorkerBuckets(value: unknown): Record<string, WorkerDailyBucket> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return {};
    }

    const workers: Record<string, WorkerDailyBucket> = {};
    for (const [workerId, stats] of Object.entries(value)) {
      if (
        typeof stats === 'object' &&
        stats !== null &&
        this.isNonNegativeFiniteNumber((stats as WorkerDailyBucket).totalOrders) &&
        this.isNonNegativeFiniteNumber((stats as WorkerDailyBucket).completedOrders) &&
        this.isNonNegativeFiniteNumber((stats as WorkerDailyBucket).earned)
      ) {
        workers[workerId] = {
          totalOrders: (stats as WorkerDailyBucket).totalOrders,
          completedOrders: (stats as WorkerDailyBucket).completedOrders,
          earned: (stats as WorkerDailyBucket).earned,
        };
      }
    }
    return workers;
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tempPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(this.buckets, null, 2), 'utf-8');
      fs.renameSync(tempPath, this.filePath);
    } catch (error) {
      console.error('Failed to persist bot stats:', error);
    }
  }

  private getOrCreateWorkerBucket(dateKey: string, workerId: string): WorkerDailyBucket {
    const daily = this.buckets[dateKey] || { tasks: 0, earned: 0 };
    this.buckets[dateKey] = daily;
    daily.workers ||= {};
    daily.workers[workerId] ||= { totalOrders: 0, completedOrders: 0, earned: 0 };
    return daily.workers[workerId];
  }

  private isNonNegativeFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  }

  private cleanDailyBucket(value: unknown): DailyBucket | null {
    if (typeof value !== 'object' || value === null) {
      return null;
    }
    const bucket = value as Partial<DailyBucket>;
    if (!this.isNonNegativeFiniteNumber(bucket.tasks) || !this.isNonNegativeFiniteNumber(bucket.earned)) {
      return null;
    }
    return {
      tasks: bucket.tasks,
      earned: bucket.earned,
      workers: this.cleanWorkerBuckets(bucket.workers),
    };
  }

  recordAttempt(workerId: string, count = 1, date = new Date()): void {
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    const worker = this.getOrCreateWorkerBucket(formatLocalDate(date), workerId);
    worker.totalOrders += safeCount;
    this.save();
  }

  recordTask(earned: number, workerId: string, count = 1, date = new Date()): void {
    const key = formatLocalDate(date);
    const current = this.buckets[key] || { tasks: 0, earned: 0 };
    const reward = Number.isFinite(earned) ? Math.max(0, earned) : 0;
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    this.buckets[key] = {
      tasks: current.tasks + safeCount,
      earned: Number((current.earned + reward).toFixed(6)),
      workers: current.workers,
    };
    const worker = this.getOrCreateWorkerBucket(key, workerId);
    worker.completedOrders += safeCount;
    worker.earned = Number((worker.earned + reward).toFixed(6));
    this.save();
  }

  getWorkerStats(workerId: string, now = new Date()): WorkerDailyBucket {
    const stats = this.buckets[formatLocalDate(now)]?.workers?.[workerId];
    return stats ? { ...stats } : { totalOrders: 0, completedOrders: 0, earned: 0 };
  }

  resetToday(now = new Date()): void {
    const todayKey = formatLocalDate(now);
    delete this.buckets[todayKey];
    this.save();
  }

  reset(): void {
    this.resetToday();
  }

  getSummary(now = new Date()): StatsSummary {
    const todayKey = formatLocalDate(now);
    const monthPrefix = todayKey.slice(0, 7);
    const weekStartKey = formatLocalDate(getMondayOfWeek(now));

    const today: PeriodStats = { tasks: 0, earned: 0 };
    const week: PeriodStats = { tasks: 0, earned: 0 };
    const month: PeriodStats = { tasks: 0, earned: 0 };
    const allTime: PeriodStats = { tasks: 0, earned: 0 };

    for (const [dateKey, bucket] of Object.entries(this.buckets)) {
      allTime.tasks += bucket.tasks;
      allTime.earned += bucket.earned;

      if (dateKey === todayKey) {
        today.tasks += bucket.tasks;
        today.earned += bucket.earned;
      }

      if (dateKey >= weekStartKey && dateKey <= todayKey) {
        week.tasks += bucket.tasks;
        week.earned += bucket.earned;
      }

      if (dateKey.startsWith(monthPrefix)) {
        month.tasks += bucket.tasks;
        month.earned += bucket.earned;
      }
    }

    const last7Days: DailyStatEntry[] = [];
    for (let offset = 6; offset >= 0; offset--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
      const key = formatLocalDate(d);
      const bucket = this.buckets[key] || { tasks: 0, earned: 0 };
      const label = d.toLocaleDateString('fr-FR', { weekday: 'short' });
      last7Days.push({
        date: key,
        label,
        tasks: bucket.tasks,
        earned: bucket.earned,
      });
    }

    return {
      today,
      week,
      month,
      allTime,
      last7Days,
    };
  }
}
