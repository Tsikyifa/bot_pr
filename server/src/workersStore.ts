import fs from 'node:fs';
import path from 'node:path';
import type { WorkerNetworkMode, WorkerProfile, WorkerProxyConfig } from './types.js';

const DEFAULT_WORKERS: WorkerProfile[] = [
  {
    id: 'account-1',
    name: 'Compte 1',
    profileDirName: '.browser-profile',
    networkMode: 'direct',
  },
  {
    id: 'account-2',
    name: 'Compte 2',
    profileDirName: '.browser-profile-2',
    networkMode: 'direct',
  },
];

export function normalizeProxyConfig(input?: Partial<WorkerProxyConfig> | null): WorkerProxyConfig | undefined {
  if (!input || !input.server || !input.server.trim()) {
    return undefined;
  }

  let server = input.server.trim();
  if (!/^[a-z0-9]+:\/\//i.test(server)) {
    server = `http://${server}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(server);
  } catch {
    throw new Error('Adresse proxy invalide (exemple : http://ip:port ou socks5://ip:port)');
  }

  if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(parsed.protocol)) {
    throw new Error('Protocole proxy non supporté (utilisez http://, https://, socks4:// ou socks5://)');
  }

  const username = input.username?.trim() || (parsed.username ? decodeURIComponent(parsed.username) : undefined);
  const password = input.password?.trim() || (parsed.password ? decodeURIComponent(parsed.password) : undefined);

  const cleanServer = `${parsed.protocol}//${parsed.host}`;

  if ((parsed.protocol === 'socks5:' || parsed.protocol === 'socks4:') && (username || password)) {
    throw new Error(
      'Chromium ne supporte pas l’authentification sur SOCKS5/SOCKS4. Utilisez un proxy http:// avec identifiants ou un proxy socks5:// sans mot de passe.'
    );
  }

  return {
    server: cleanServer,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

function normalizeNetworkMode(mode?: unknown, proxy?: WorkerProxyConfig): WorkerNetworkMode {
  if (mode === 'tor' || mode === 'proxy' || mode === 'direct') {
    return mode;
  }
  return proxy?.server ? 'proxy' : 'direct';
}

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
        this.workers = DEFAULT_WORKERS.map((w) => ({ ...w }));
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
          .map((item) => {
            let proxy: WorkerProxyConfig | undefined;
            try {
              proxy = normalizeProxyConfig(item.proxy);
            } catch {
              proxy = undefined;
            }
            const networkMode = normalizeNetworkMode(item.networkMode, proxy);
            return {
              id: item.id,
              name: item.name,
              profileDirName: item.profileDirName,
              targetAccount: item.targetAccount,
              networkMode,
              ...(proxy ? { proxy } : {}),
            };
          });
      }

      if (this.workers.length === 0) {
        this.workers = DEFAULT_WORKERS.map((w) => ({ ...w }));
        this.save();
      }
    } catch {
      this.workers = DEFAULT_WORKERS.map((w) => ({ ...w }));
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
    return this.workers.map((w) => ({
      ...w,
      ...(w.proxy ? { proxy: { ...w.proxy } } : {}),
    }));
  }

  get(id: string): WorkerProfile | undefined {
    return this.list().find((w) => w.id === id);
  }

  add(
    name: string,
    targetAccount?: string,
    proxy?: Partial<WorkerProxyConfig> | null,
    networkMode?: WorkerNetworkMode
  ): WorkerProfile {
    const nextNumber = this.workers.length + 1;
    const id = `account-${Date.now()}`;
    const cleanName = name.trim() || `Compte ${nextNumber}`;
    const cleanTarget = targetAccount?.replace(/^@/, '').trim() || undefined;
    const cleanProxy = normalizeProxyConfig(proxy);
    const resolvedMode = normalizeNetworkMode(networkMode, cleanProxy);
    const profile: WorkerProfile = {
      id,
      name: cleanName,
      targetAccount: cleanTarget,
      profileDirName: `.browser-profile-${id}`,
      networkMode: resolvedMode,
      ...(cleanProxy ? { proxy: cleanProxy } : {}),
    };
    this.workers.push(profile);
    this.save();
    return profile;
  }

  update(
    id: string,
    updates: {
      name?: string;
      targetAccount?: string;
      networkMode?: WorkerNetworkMode;
      proxy?: Partial<WorkerProxyConfig> | null;
    }
  ): WorkerProfile | null {
    const target = this.workers.find((w) => w.id === id);
    if (!target) return null;

    if (typeof updates.name === 'string' && updates.name.trim()) {
      target.name = updates.name.trim();
    }
    if (typeof updates.targetAccount === 'string') {
      target.targetAccount = updates.targetAccount.replace(/^@/, '').trim() || undefined;
    }
    if (updates.proxy !== undefined) {
      const normalized = normalizeProxyConfig(updates.proxy);
      if (normalized) {
        // Le tableau de bord ne renvoie plus les secrets : un champ vide conserve la valeur déjà stockée.
        if (target.proxy && target.proxy.server === normalized.server) {
          if (!normalized.username && target.proxy.username) {
            normalized.username = target.proxy.username;
          }
          if (!normalized.password && target.proxy.password) {
            normalized.password = target.proxy.password;
          }
        }
        target.proxy = normalized;
      } else {
        delete target.proxy;
      }
    }
    if (updates.networkMode !== undefined) {
      target.networkMode = normalizeNetworkMode(updates.networkMode, target.proxy);
    } else if (updates.proxy !== undefined) {
      target.networkMode = target.proxy ? 'proxy' : target.networkMode === 'tor' ? 'tor' : 'direct';
    }

    this.save();
    return {
      ...target,
      ...(target.proxy ? { proxy: { ...target.proxy } } : {}),
    };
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
