import fs from 'node:fs';
import path from 'node:path';
import type { DailyStatEntry, PeriodStats, StatsSummary } from './types.js';

interface DailyBucket {
  tasks: number;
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
    this.filePath = filePath || path.resolve(process.cwd(), '.bot-stats.json');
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
          if (
            /^\d{4}-\d{2}-\d{2}$/.test(dateKey) &&
            typeof val === 'object' &&
            val !== null &&
            typeof (val as DailyBucket).tasks === 'number' &&
            typeof (val as DailyBucket).earned === 'number'
          ) {
            clean[dateKey] = {
              tasks: (val as DailyBucket).tasks,
              earned: (val as DailyBucket).earned,
            };
          }
        }
        this.buckets = clean;
      }
    } catch {
      this.buckets = {};
    }
  }

  private save(): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.buckets, null, 2), 'utf-8');
    } catch (error) {
      console.error('Failed to persist bot stats:', error);
    }
  }

  recordTask(earned: number, count = 1, date = new Date()): void {
    const key = formatLocalDate(date);
    const current = this.buckets[key] || { tasks: 0, earned: 0 };
    this.buckets[key] = {
      tasks: current.tasks + count,
      earned: Number((current.earned + Math.max(0, earned)).toFixed(6)),
    };
    this.save();
  }

  reset(): void {
    this.buckets = {};
    this.save();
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
