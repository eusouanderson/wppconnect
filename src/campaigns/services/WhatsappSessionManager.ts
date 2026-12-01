/*
 * This file is part of WPPConnect.
 *
 * WPPConnect is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Lesser General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * WPPConnect is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public License
 * along with WPPConnect.  If not, see <https://www.gnu.org/licenses/>.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { CampaignSystem, WhatsappClientIntegration } from '../index';

export type WhatsappSessionState =
  | 'disconnected'
  | 'connecting'
  | 'qr_ready'
  | 'connected'
  | 'error';

export interface WhatsappSessionStatus {
  state: WhatsappSessionState;
  sessionName: string;
  statusSession: string | null;
  qrCodeBase64: string | null;
  attempts: number;
  error: string | null;
  connected: boolean;
}

interface ClosableWhatsappClient extends WhatsappClientIntegration {
  close?: () => Promise<boolean>;
}

export type WppCreateFn = (options: any) => Promise<any>;

export class WhatsappSessionManager {
  private readonly system: CampaignSystem;
  private readonly createFnOverride?: WppCreateFn;
  private client: ClosableWhatsappClient | null = null;
  private state: WhatsappSessionState = 'disconnected';
  private sessionName = 'campanhas';
  private statusSession: string | null = null;
  private qrCodeBase64: string | null = null;
  private attempts = 0;
  private error: string | null = null;

  constructor(system: CampaignSystem, createFnOverride?: WppCreateFn) {
    this.system = system;
    this.createFnOverride = createFnOverride;
  }

  public getStatus(): WhatsappSessionStatus {
    return {
      state: this.state,
      sessionName: this.sessionName,
      statusSession: this.statusSession,
      qrCodeBase64: this.qrCodeBase64,
      attempts: this.attempts,
      error: this.error,
      connected: this.state === 'connected',
    };
  }

  public startConnection(sessionName?: string): WhatsappSessionStatus {
    if (
      this.state === 'connecting' ||
      this.state === 'qr_ready' ||
      this.state === 'connected'
    ) {
      return this.getStatus();
    }

    const cleanSession =
      (sessionName ?? this.sessionName)
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '_') || 'campanhas';

    this.sessionName = cleanSession;
    this.state = 'connecting';
    this.statusSession = 'initializing';
    this.qrCodeBase64 = null;
    this.attempts = 0;
    this.error = null;

    void this.launchSession(cleanSession);
    return this.getStatus();
  }

  public getSessionDir(sessionName: string = this.sessionName): string {
    return path.resolve(process.cwd(), 'tokens', sessionName);
  }

  public hasSavedSession(sessionName: string = this.sessionName): boolean {
    const dir = this.getSessionDir(sessionName);
    return fs.existsSync(path.join(dir, 'Default'));
  }

  /**
   * Reconnects automatically on server start when a saved session exists,
   * so the user does not need to scan the QR Code again.
   */
  public autoReconnect(): boolean {
    if (this.createFnOverride || !this.hasSavedSession()) {
      return false;
    }
    this.startConnection(this.sessionName);
    return true;
  }

  /**
   * Removes stale Chrome profile locks left by a crashed/killed browser,
   * which otherwise make the next launch fail.
   */
  private cleanStaleProfileLocks(sessionName: string): void {
    const dir = this.getSessionDir(sessionName);
    const lockPath = path.join(dir, 'SingletonLock');
    try {
      const target = fs.readlinkSync(lockPath);
      const pid = Number(target.split('-').pop());
      let alive = false;
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if (alive && this.killOrphanBrowser(pid, dir)) {
        alive = false;
      }
      if (alive) return;
    } catch {
      // No lock file present
    }
    for (const name of [
      'SingletonLock',
      'SingletonCookie',
      'SingletonSocket',
    ]) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        // ignore
      }
    }
  }

  /**
   * A browser left behind by a killed server keeps the profile locked.
   * Only kills it when it is a Chrome using exactly this profile folder and
   * has been orphaned (parent is not a live node process), so a live server's browser is never touched.
   */
  private killOrphanBrowser(pid: number, profileDir: string): boolean {
    try {
      const cmdline = fs
        .readFileSync(`/proc/${pid}/cmdline`, 'utf8')
        .split('\0');
      const usesProfile = cmdline.some(
        (arg) =>
          arg === `--user-data-dir=${profileDir}` ||
          arg === `--user-data-dir=${profileDir}/`
      );
      if (!usesProfile) return false;

      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const afterName = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(afterName[1]);
      if (ppid === process.pid) return false;
      if (ppid !== 1) {
        // Reparented to a subreaper (e.g. WSL init) => orphan. If the parent is
        // still a live node process, it is another running server: leave it alone.
        let parentComm = '';
        try {
          parentComm = fs.readFileSync(`/proc/${ppid}/comm`, 'utf8').trim();
        } catch {
          parentComm = '';
        }
        if (/node/i.test(parentComm)) return false;
      }

      process.kill(pid, 'SIGTERM');
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          return true;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Logs the phone out of the linked device and erases the saved session,
   * so another number can be connected with a fresh QR Code.
   */
  public async logout(): Promise<WhatsappSessionStatus> {
    const sessionName = this.sessionName;
    try {
      if (this.client && typeof (this.client as any).logout === 'function') {
        await (this.client as any).logout();
      }
    } catch {
      // ignore logout errors, session folder is removed anyway
    }
    await this.disconnect();
    try {
      fs.rmSync(this.getSessionDir(sessionName), {
        recursive: true,
        force: true,
      });
    } catch {
      // ignore
    }
    this.system.auditService.log(
      'WPP_CLIENT_LOGOUT',
      `Sessão WhatsApp "${sessionName}" encerrada e dados locais removidos`
    );
    return this.getStatus();
  }

  public async disconnect(): Promise<WhatsappSessionStatus> {
    try {
      if (this.client && typeof this.client.close === 'function') {
        await this.client.close();
      }
    } catch {
      // Ignore close errors if browser already closed
    }

    this.client = null;
    this.system.messageDispatcher.setProvider(null);
    this.state = 'disconnected';
    this.statusSession = 'disconnected';
    this.qrCodeBase64 = null;
    this.attempts = 0;
    this.error = null;

    this.system.auditService.log(
      'WPP_CLIENT_DISCONNECTED',
      `Sessão WhatsApp "${this.sessionName}" desconectada`
    );

    return this.getStatus();
  }

  private async launchSession(sessionName: string): Promise<void> {
    try {
      const createFn = this.loadWppCreate();
      this.cleanStaleProfileLocks(sessionName);

      const puppeteerOptions: Record<string, any> = {};
      if (process.env.CHROME_EXECUTABLE_PATH) {
        puppeteerOptions.executablePath = process.env.CHROME_EXECUTABLE_PATH;
      }

      const client = (await createFn({
        session: sessionName,
        headless: true,
        useChrome: false,
        logQR: true,
        autoClose: 0,
        deviceSyncTimeout: 0,
        puppeteerOptions,
        browserArgs: ['--no-sandbox', '--disable-setuid-sandbox'],
        catchQR: (base64Qr: string, _asciiQR: string, attempts: number) => {
          const formatted = base64Qr.startsWith('data:image')
            ? base64Qr
            : `data:image/png;base64,${base64Qr}`;
          this.qrCodeBase64 = formatted;
          this.attempts = attempts;
          this.state = 'qr_ready';
          this.statusSession = 'notLogged';
          this.error = null;
        },
        statusFind: (statusSession: string) => {
          this.statusSession = statusSession;
          if (
            statusSession === 'isLogged' ||
            statusSession === 'inChat' ||
            statusSession === 'qrReadSuccess'
          ) {
            this.qrCodeBase64 = null;
          } else if (
            statusSession === 'autocloseCalled' ||
            statusSession === 'browserClose' ||
            statusSession === 'serverClose' ||
            statusSession === 'desconnectedMobile'
          ) {
            this.client = null;
            this.state = 'disconnected';
            this.qrCodeBase64 = null;
            this.error =
              statusSession === 'desconnectedMobile'
                ? 'Sessão desconectada no celular. Clique em Conectar para gerar um novo QR Code.'
                : 'Navegador da sessão foi encerrado. Clique em Conectar para retomar.';
            this.system.messageDispatcher.setProvider(null);
          }
        },
      })) as ClosableWhatsappClient;

      this.client = client;
      this.system.attachWhatsappClient(client);

      // Detect connection loss after login (phone offline, logged out, conflict)
      if (typeof (client as any).onStateChange === 'function') {
        (client as any).onStateChange((st: string) => {
          if (this.client !== client) return;
          if (['CONFLICT', 'UNPAIRED', 'UNLAUNCHED'].includes(String(st))) {
            this.state = 'error';
            this.statusSession = String(st);
            this.error =
              st === 'CONFLICT'
                ? 'WhatsApp aberto em outro lugar (conflito). Clique em Reconectar.'
                : 'Aparelho desconectado do WhatsApp. Clique em Reconectar.';
            this.system.messageDispatcher.setProvider(null);
          }
        });
      }

      this.state = 'connected';
      this.statusSession = 'inChat';
      this.qrCodeBase64 = null;
      this.error = null;
    } catch (err: any) {
      this.client = null;
      this.system.messageDispatcher.setProvider(null);
      this.state = 'error';
      this.qrCodeBase64 = null;
      this.error = err?.message ?? String(err);

      this.system.auditService.log(
        'WPP_CLIENT_ERROR',
        `Erro ao conectar sessão "${sessionName}": ${this.error}`
      );
    }
  }

  public loadWppCreate(): WppCreateFn {
    if (this.createFnOverride) {
      return this.createFnOverride;
    }

    const distIndex = path.resolve(process.cwd(), 'dist/index.js');
    if (fs.existsSync(distIndex)) {
      const cjsRequire = createRequire(pathToFileURL(distIndex).href);
      const mod = cjsRequire(distIndex);
      if (typeof mod.create === 'function') {
        return mod.create;
      }
    }

    throw new Error(
      'Build do WPPConnect não encontrado em dist/index.js. Execute "npm install && npm run build" antes de conectar ao WhatsApp.'
    );
  }
}
