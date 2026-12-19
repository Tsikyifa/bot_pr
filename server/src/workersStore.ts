import fs from 'node:fs';
import path from 'node:path';
import type { WorkerProfile } from './types.js';

const DEFAULT_WORKERS: WorkerProfile[] = [
  {
    id: 'account-1',
    name: 'Compte 1',
    profileDirName: '.browser-profile',
  },
  {
    id: 'account-2',
    name: 'Compte 2',
    profileDirName: '.browser-profile-2',
  },
];

export class WorkersStore {
  private readonly filePath: string;
  private workers: WorkerProfile[] = [];

  constructor(filePath?: string) {
    this.filePath = filePath || path.resolve(process.cwd(), '.bot-workers.json');
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.workers = [...DEFAULT_WORKERS];
        this.save();
        return;
      }

      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        this.workers = parsed
          .filter(
            (item): item is WorkerProfile =>
              typeof item === 'object' &&
              item !== null &&
              typeof (item as WorkerProfile).id === 'string' &&
              typeof (item as WorkerProfile).name === 'string' &&
              typeof (item as WorkerProfile).profileDirName === 'string'
          )
          .map((item) => ({
            id: item.id,
            name: item.name,
            profileDirName: item.profileDirName,
            targetAccount: item.targetAccount,
          }));
      }

      if (this.workers.length === 0) {
        this.workers = [...DEFAULT_WORKERS];
        this.save();
      }
    } catch {
      this.workers = [...DEFAULT_WORKERS];
      this.save();
    }
  }

  private save(): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.workers, null, 2), 'utf-8');
    } catch (error) {
      console.error('Impossible de sauvegarder la configuration des comptes :', error);
    }
  }

  list(): WorkerProfile[] {
    return [...this.workers];
  }

  get(id: string): WorkerProfile | undefined {
    return this.workers.find((w) => w.id === id);
  }

  add(name: string, targetAccount?: string): WorkerProfile {
    const nextNumber = this.workers.length + 1;
    const id = `account-${Date.now()}`;
    const cleanName = name.trim() || `Compte ${nextNumber}`;
    const cleanTarget = targetAccount?.replace(/^@/, '').trim() || undefined;
    const profile: WorkerProfile = {
      id,
      name: cleanName,
      targetAccount: cleanTarget,
      profileDirName: `.browser-profile-${id}`,
    };
    this.workers.push(profile);
    this.save();
    return profile;
  }

  update(id: string, updates: { name?: string; targetAccount?: string }): WorkerProfile | null {
    const target = this.workers.find((w) => w.id === id);
    if (!target) return null;

    if (typeof updates.name === 'string' && updates.name.trim()) {
      target.name = updates.name.trim();
    }
    if (typeof updates.targetAccount === 'string') {
      target.targetAccount = updates.targetAccount.replace(/^@/, '').trim() || undefined;
    }
    this.save();
    return { ...target };
  }

  remove(id: string): boolean {
    if (this.workers.length <= 1) {
      return false;
    }
    const index = this.workers.findIndex((w) => w.id === id);
    if (index === -1) return false;
    this.workers.splice(index, 1);
    this.save();
    return true;
  }
}
