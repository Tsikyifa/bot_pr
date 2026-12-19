import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';

interface TorInstance {
  workerId: string;
  socksPort: number;
  controlPort: number;
  process: ChildProcess;
  ready: boolean;
}

function findFreePort(startPort: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryPort = (port: number) => {
      if (port > startPort + 100) {
        reject(new Error('Aucun port local disponible pour Tor'));
        return;
      }
      const server = net.createServer();
      server.unref();
      server.on('error', () => tryPort(port + 1));
      server.listen(port, '127.0.0.1', () => {
        server.close(() => resolve(port));
      });
    };
    tryPort(startPort);
  });
}

export class TorManager {
  private readonly baseDataDir: string;
  private readonly instances = new Map<string, TorInstance>();
  private readonly startingPromises = new Map<string, Promise<number>>();

  constructor(baseDataDir?: string) {
    this.baseDataDir = baseDataDir || path.resolve(process.cwd(), '.tor-data');
  }

  getTorBinary(): string | null {
    const candidates: Array<string | undefined> = [process.env.TOR_PATH];

    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA;
      const userProfile = process.env.USERPROFILE;
      const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
      candidates.push(
        path.join(programFiles, 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe'),
        localAppData ? path.join(localAppData, 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe') : undefined,
        userProfile ? path.join(userProfile, 'Desktop', 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe') : undefined,
        'C:\\tor\\tor\\tor.exe',
        'C:\\tor\\tor.exe'
      );
    } else {
      candidates.push('/usr/bin/tor', '/usr/sbin/tor', '/usr/local/bin/tor');
    }

    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  isInstalled(): boolean {
    return this.getTorBinary() !== null;
  }

  getSocksPort(workerId: string): number | null {
    const inst = this.instances.get(workerId);
    return inst && inst.ready ? inst.socksPort : null;
  }

  async ensureStarted(workerId: string, onLog?: (msg: string) => void): Promise<number> {
    const existing = this.instances.get(workerId);
    if (existing && existing.ready && !existing.process.killed && existing.process.exitCode === null) {
      return existing.socksPort;
    }

    const inFlight = this.startingPromises.get(workerId);
    if (inFlight) {
      return inFlight;
    }

    const promise = this.startInstance(workerId, onLog).finally(() => {
      this.startingPromises.delete(workerId);
    });
    this.startingPromises.set(workerId, promise);
    return promise;
  }

  private async startInstance(workerId: string, onLog?: (msg: string) => void): Promise<number> {
    const torBin = this.getTorBinary();
    if (!torBin) {
      throw new Error(
        process.platform === 'win32'
          ? 'Tor introuvable sous Windows. Téléchargez Tor Expert Bundle et définissez TOR_PATH=C:\\chemin\\vers\\tor.exe dans server/.env (voir README).'
          : 'Tor n’est pas installé sur votre machine. Installez-le avec : sudo apt update && sudo apt install -y tor'
      );
    }

    await this.stopWorker(workerId);

    const safeId = workerId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dataDir = path.join(this.baseDataDir, safeId);
    fs.mkdirSync(dataDir, { recursive: true });

    const pidPath = path.join(dataDir, 'tor.pid');
    await this.cleanupStalePid(pidPath);

    const usedPorts = new Set<number>();
    for (const inst of this.instances.values()) {
      usedPorts.add(inst.socksPort);
      usedPorts.add(inst.controlPort);
    }

    let socksPort = await findFreePort(9150);
    while (usedPorts.has(socksPort)) {
      socksPort = await findFreePort(socksPort + 1);
    }
    usedPorts.add(socksPort);

    let controlPort = await findFreePort(socksPort + 1);
    while (usedPorts.has(controlPort)) {
      controlPort = await findFreePort(controlPort + 1);
    }

    this.seedPublicConsensusCache(dataDir);

    const quoteTorPath = (p: string) => `"${p.replace(/\\/g, '/')}"`;
    const torrcPath = path.join(dataDir, 'torrc');
    const torrcContent = [
      `SocksPort 127.0.0.1:${socksPort}`,
      `ControlPort 127.0.0.1:${controlPort}`,
      'CookieAuthentication 0',
      `DataDirectory ${quoteTorPath(dataDir)}`,
      `PidFile ${quoteTorPath(pidPath)}`,
      'Log notice stdout',
      '',
    ].join('\n');
    fs.writeFileSync(torrcPath, torrcContent, 'utf-8');

    onLog?.(`Démarrage du tunnel Tor local (port SOCKS5 : ${socksPort})...`);

    const child = spawn(torBin, ['-f', torrcPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const instance: TorInstance = {
      workerId,
      socksPort,
      controlPort,
      process: child,
      ready: false,
    };
    this.instances.set(workerId, instance);

    await new Promise<void>((resolve, reject) => {
      const recentLines: string[] = [];
      let lastLoggedPct = -1;
      let settled = false;

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this.stopWorker(workerId);
          reject(new Error(`Délai dépassé lors de la connexion Tor (${recentLines.slice(-2).join(' | ') || 'timeout'})`));
        }
      }, 120_000);

      const handleOutput = (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
        for (const line of lines) {
          recentLines.push(line);
          if (recentLines.length > 6) {
            recentLines.shift();
          }
        }

        const pctMatch = text.match(/Bootstrapped (\d+)%/);
        if (pctMatch) {
          const pct = Number.parseInt(pctMatch[1], 10);
          if (pct < 100 && pct >= lastLoggedPct + 25) {
            lastLoggedPct = pct;
            onLog?.(`Tor (port ${socksPort}) : ${pct}%`);
          }
        }

        if (text.includes('Bootstrapped 100%') && !settled) {
          settled = true;
          clearTimeout(timeout);
          instance.ready = true;
          onLog?.(`Tunnel Tor prêt sur socks5://127.0.0.1:${socksPort}`);
          resolve();
        }
      };

      child.stdout?.on('data', handleOutput);
      child.stderr?.on('data', handleOutput);

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          this.instances.delete(workerId);
          reject(err);
        }
      });

      child.on('exit', (code) => {
        if (this.instances.get(workerId) === instance) {
          this.instances.delete(workerId);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          const detail = recentLines.slice(-3).join(' | ');
          reject(new Error(`Tor s’est arrêté prématurément (code ${code ?? 'inconnu'}) : ${detail}`));
        }
      });
    });

    return socksPort;
  }

  async rotateIp(workerId: string): Promise<void> {
    const instance = this.instances.get(workerId);
    if (!instance || !instance.ready) {
      throw new Error('Le tunnel Tor de ce compte n’est pas encore démarré');
    }

    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: instance.controlPort }, () => {
        socket.write('AUTHENTICATE\r\nSIGNAL NEWNYM\r\nQUIT\r\n');
      });

      let response = '';
      socket.on('data', (chunk) => {
        response += chunk.toString('utf-8');
      });

      socket.on('error', (err) => {
        reject(new Error(`Erreur ControlPort Tor : ${err.message}`));
      });

      socket.on('end', () => {
        if (response.includes('250')) {
          resolve();
        } else {
          reject(new Error(`Échec du renouvellement d’IP Tor : ${response.trim() || 'pas de réponse'}`));
        }
      });
    });

    // Brief pause so Tor establishes a fresh exit circuit
    await new Promise((r) => setTimeout(r, 1500));
  }

  async stopWorker(workerId: string): Promise<void> {
    const instance = this.instances.get(workerId);
    if (!instance) return;
    this.instances.delete(workerId);
    instance.ready = false;

    if (instance.process.exitCode === null && !instance.process.killed) {
      instance.process.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (instance.process.exitCode === null) {
            instance.process.kill('SIGKILL');
          }
          resolve();
        }, 2000);
        instance.process.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.instances.keys());
    await Promise.all(ids.map((id) => this.stopWorker(id)));
  }

  private async cleanupStalePid(pidPath: string): Promise<void> {
    try {
      if (!fs.existsSync(pidPath)) return;
      const raw = fs.readFileSync(pidPath, 'utf-8').trim();
      const pid = Number.parseInt(raw, 10);
      if (!Number.isFinite(pid) || pid <= 0) {
        fs.rmSync(pidPath, { force: true });
        return;
      }

      try {
        process.kill(pid, 0);
      } catch {
        // Process no longer exists
        fs.rmSync(pidPath, { force: true });
        return;
      }

      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        return;
      }

      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        try {
          process.kill(pid, 0);
        } catch {
          fs.rmSync(pidPath, { force: true });
          return;
        }
      }

      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore
      }
      fs.rmSync(pidPath, { force: true });
    } catch {
      // Ignore PID cleanup errors
    }
  }

  private seedPublicConsensusCache(targetDataDir: string): void {
    const targetConsensus = path.join(targetDataDir, 'cached-microdesc-consensus');
    if (fs.existsSync(targetConsensus)) {
      return;
    }
    if (!fs.existsSync(this.baseDataDir)) {
      return;
    }

    const publicFiles = ['cached-certs', 'cached-microdesc-consensus', 'cached-microdescs'];
    try {
      const entries = fs.readdirSync(this.baseDataDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const siblingDir = path.join(this.baseDataDir, entry.name);
        if (siblingDir === targetDataDir) continue;
        const siblingConsensus = path.join(siblingDir, 'cached-microdesc-consensus');
        if (!fs.existsSync(siblingConsensus)) continue;

        for (const file of publicFiles) {
          const src = path.join(siblingDir, file);
          const dst = path.join(targetDataDir, file);
          if (fs.existsSync(src) && !fs.existsSync(dst)) {
            fs.copyFileSync(src, dst);
          }
        }
        return;
      }
    } catch {
      // Ignore cache seed errors; Tor will download consensus directly
    }
  }
}
