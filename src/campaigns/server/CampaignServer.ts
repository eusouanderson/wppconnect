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
import * as http from 'http';
import * as path from 'path';
import { URL } from 'url';
import { CampaignSystem } from '../index';
import { WhatsappSessionManager } from '../services/WhatsappSessionManager';
import type { FieldMapping, MarketingConsentStatus } from '../types';

export interface CampaignServerOptions {
  port?: number;
  host?: string;
  maxBodyBytes?: number;
  /** Reconnect WhatsApp automatically on start if a saved session exists. */
  autoReconnect?: boolean;
}

export class CampaignServer {
  private readonly system: CampaignSystem;
  private readonly sessionManager: WhatsappSessionManager;
  private readonly port: number;
  private readonly host: string;
  private readonly maxBodyBytes: number;
  private readonly autoReconnect: boolean;
  private server: http.Server | null = null;

  constructor(system: CampaignSystem, options: CampaignServerOptions = {}) {
    this.system = system;
    this.sessionManager = new WhatsappSessionManager(system);
    this.port = options.port ?? 3333;
    this.host = options.host ?? '127.0.0.1';
    this.maxBodyBytes = options.maxBodyBytes ?? 25 * 1024 * 1024;
    this.autoReconnect = options.autoReconnect ?? false;
  }

  public async start(): Promise<{ port: number; host: string; url: string }> {
    if (this.server) {
      const addr = this.server.address();
      const actualPort =
        typeof addr === 'object' && addr ? addr.port : this.port;
      return {
        port: actualPort,
        host: this.host,
        url: `http://${this.host}:${actualPort}`,
      };
    }

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    if (this.autoReconnect) {
      this.sessionManager.autoReconnect();
    }

    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, this.host, () => {
        const addr = this.server!.address();
        const actualPort =
          typeof addr === 'object' && addr ? addr.port : this.port;
        resolve({
          port: actualPort,
          host: this.host,
          url: `http://${this.host}:${actualPort}`,
        });
      });
    });
  }

  public async stop(): Promise<void> {
    if (this.sessionManager.getStatus().state !== 'disconnected') {
      await this.sessionManager.disconnect();
    }
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    try {
      const method = req.method ?? 'GET';
      const parsedUrl = new URL(
        req.url ?? '/',
        `http://${req.headers.host ?? 'localhost'}`
      );
      const pathname = parsedUrl.pathname;

      // UI page
      if (
        method === 'GET' &&
        (pathname === '/' || pathname === '/index.html')
      ) {
        const uiPath = this.resolveUiHtmlPath();
        const html = fs.readFileSync(uiPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      // Health & provider status
      if (method === 'GET' && pathname === '/api/health') {
        const provider = this.system.messageDispatcher.getProvider();
        const connected = provider ? await provider.isConnected() : false;
        this.sendJson(res, 200, {
          status: 'ok',
          provider: provider?.name ?? 'none',
          providerConnected: connected,
          whatsappSession: this.sessionManager.getStatus(),
          dbPath: this.system.dbManager.getPath(),
        });
        return;
      }

      // WhatsApp Session & QR Code
      if (method === 'GET' && pathname === '/api/whatsapp/status') {
        this.sendJson(res, 200, this.sessionManager.getStatus());
        return;
      }

      if (method === 'POST' && pathname === '/api/whatsapp/connect') {
        const body = await this.readJsonBody(req);
        const sessionName = body.sessionName
          ? String(body.sessionName)
          : undefined;
        const status = this.sessionManager.startConnection(sessionName);
        this.sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/whatsapp/logout') {
        const status = await this.sessionManager.logout();
        this.sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/whatsapp/disconnect') {
        const status = await this.sessionManager.disconnect();
        this.sendJson(res, 200, status);
        return;
      }

      // Dashboard metrics
      if (method === 'GET' && pathname === '/api/dashboard') {
        const metrics = this.system.campaignService.getDashboardMetrics();
        this.sendJson(res, 200, metrics);
        return;
      }

      // CSV Import — Preview (Steps 1 to 5)
      if (method === 'POST' && pathname === '/api/imports/preview') {
        const body = await this.readJsonBody(req);
        const filename = String(body.filename || 'contatos.csv');
        const csvBuffer = this.decodeCsvPayload(body);
        const mapping = body.mapping as FieldMapping | undefined;
        const preview = this.system.csvImportService.preview(
          csvBuffer,
          filename,
          mapping
        );
        this.sendJson(res, 200, preview);
        return;
      }

      // CSV Import — Execute (Step 6)
      if (method === 'POST' && pathname === '/api/imports/confirm') {
        const body = await this.readJsonBody(req);
        const filename = String(body.filename || 'contatos.csv');
        const csvBuffer = this.decodeCsvPayload(body);
        const mapping = body.mapping as FieldMapping | undefined;
        const result = this.system.csvImportService.executeImport(
          csvBuffer,
          filename,
          mapping
        );
        const rejectedCsv =
          result.rejectedRows.length > 0
            ? this.system.csvImportService.exportRejectedToCsv(
                result.rejectedRows,
                result.summary.headers,
                result.summary.delimiter
              )
            : '';
        this.sendJson(res, 200, { ...result, rejectedCsv });
        return;
      }

      // Import history
      if (method === 'GET' && pathname === '/api/imports/history') {
        const history = this.system.contactRepository.listImportHistory(50);
        this.sendJson(res, 200, { items: history });
        return;
      }

      // Contacts list
      if (method === 'GET' && pathname === '/api/contacts') {
        const search = parsedUrl.searchParams.get('search') ?? undefined;
        const consentStatus =
          (parsedUrl.searchParams.get(
            'consentStatus'
          ) as MarketingConsentStatus) || undefined;
        const limit = Number(parsedUrl.searchParams.get('limit') ?? 100);
        const offset = Number(parsedUrl.searchParams.get('offset') ?? 0);
        const items = this.system.contactRepository.findAll({
          search,
          consentStatus,
          limit,
          offset,
        });
        const stats = this.system.contactRepository.countStats();
        this.sendJson(res, 200, { items, stats });
        return;
      }

      if (method === 'GET' && pathname === '/api/contacts/authorized') {
        const items = this.system.contactRepository.findAuthorizedForCampaign();
        this.sendJson(res, 200, {
          items,
          total: items.length,
          requireConsent: this.system.contactRepository.requireMarketingConsent,
        });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/contacts') {
        const deleted = this.system.contactRepository.deleteAll();
        this.system.auditService.log(
          'CONTACTS_CLEARED',
          `Todos os contatos importados foram apagados (${deleted} registros removidos)`
        );
        this.sendJson(res, 200, { deleted });
        return;
      }

      // Suppression list & Opt-out
      if (method === 'GET' && pathname === '/api/suppression') {
        const items = this.system.complianceManager.listSuppressed(200);
        this.sendJson(res, 200, { items });
        return;
      }

      if (method === 'POST' && pathname === '/api/suppression') {
        const body = await this.readJsonBody(req);
        if (!body.phone) {
          this.sendJson(res, 400, { error: 'Telefone é obrigatório' });
          return;
        }
        const record = this.system.complianceManager.addToSuppressionList(
          String(body.phone),
          String(body.reason || 'Cancelamento manual')
        );
        this.sendJson(res, 201, record);
        return;
      }

      if (method === 'DELETE' && pathname.startsWith('/api/suppression/')) {
        const phone = decodeURIComponent(
          pathname.slice('/api/suppression/'.length)
        );
        const removed =
          this.system.complianceManager.removeFromSuppressionList(phone);
        this.sendJson(res, 200, { removed });
        return;
      }

      if (method === 'POST' && pathname === '/api/compliance/opt-out') {
        const body = await this.readJsonBody(req);
        const result = this.system.complianceManager.handleIncomingMessage({
          from: String(body.from || ''),
          body: String(body.body || ''),
          fromMe: false,
        });
        this.sendJson(res, 200, result);
        return;
      }

      // Opt-out Bot settings
      if (method === 'GET' && pathname === '/api/bot/settings') {
        const settings = this.system.complianceManager.getBotSettings();
        this.sendJson(res, 200, settings);
        return;
      }

      if (
        (method === 'PUT' || method === 'POST') &&
        pathname === '/api/bot/settings'
      ) {
        const body = await this.readJsonBody(req);
        const updated = this.system.complianceManager.updateBotSettings({
          enabled:
            body.enabled !== undefined ? Boolean(body.enabled) : undefined,
          optOutReply:
            body.optOutReply !== undefined
              ? String(body.optOutReply)
              : undefined,
          allowResubscribe:
            body.allowResubscribe !== undefined
              ? Boolean(body.allowResubscribe)
              : undefined,
          resubscribeReply:
            body.resubscribeReply !== undefined
              ? String(body.resubscribeReply)
              : undefined,
        });
        this.sendJson(res, 200, updated);
        return;
      }

      // Media upload
      if (method === 'POST' && pathname === '/api/media/upload') {
        const body = await this.readJsonBody(req);
        if (!body.filename || !body.dataBase64) {
          this.sendJson(res, 400, {
            error: 'filename e dataBase64 são obrigatórios',
          });
          return;
        }
        const buffer = Buffer.from(String(body.dataBase64), 'base64');
        const saved = this.system.mediaManager.saveMedia(
          buffer,
          String(body.filename),
          body.mimeType ? String(body.mimeType) : undefined
        );
        this.sendJson(res, 201, saved);
        return;
      }

      // Queue rate limiting & batch settings
      if (method === 'GET' && pathname === '/api/queue/settings') {
        const status = this.system.messageQueue.getRateLimitStatus();
        this.sendJson(res, 200, status);
        return;
      }

      if (
        (method === 'PUT' || method === 'POST') &&
        pathname === '/api/queue/settings'
      ) {
        const body = await this.readJsonBody(req);
        this.system.messageQueue.updateRateLimitSettings({
          dispatchIntervalMs:
            body.dispatchIntervalMs !== undefined
              ? Number(body.dispatchIntervalMs)
              : undefined,
          maxPerHour:
            body.maxPerHour !== undefined ? Number(body.maxPerHour) : undefined,
          maxPerDay:
            body.maxPerDay !== undefined ? Number(body.maxPerDay) : undefined,
          batchSize:
            body.batchSize !== undefined ? Number(body.batchSize) : undefined,
          batchPauseMs:
            body.batchPauseMs !== undefined
              ? Number(body.batchPauseMs)
              : undefined,
        });
        const status = this.system.messageQueue.getRateLimitStatus();
        this.sendJson(res, 200, status);
        return;
      }

      // Campaign message templates
      if (method === 'GET' && pathname === '/api/templates') {
        const items = this.system.campaignService.listTemplates();
        this.sendJson(res, 200, { items });
        return;
      }

      if (method === 'POST' && pathname === '/api/templates') {
        const body = await this.readJsonBody(req);
        const created = this.system.campaignService.createTemplate(
          String(body.name || ''),
          String(body.message || ''),
          body.description ? String(body.description) : null
        );
        this.sendJson(res, 201, created);
        return;
      }

      const templateMatch = pathname.match(/^\/api\/templates\/(\d+)$/);
      if (templateMatch && method === 'DELETE') {
        const id = Number(templateMatch[1]);
        const deleted = this.system.campaignService.deleteTemplate(id);
        if (!deleted) {
          this.sendJson(res, 404, { error: 'Modelo não encontrado' });
          return;
        }
        this.sendJson(res, 200, { deleted: true, id });
        return;
      }

      // Campaigns
      if (method === 'POST' && pathname === '/api/campaigns/preview-message') {
        const body = await this.readJsonBody(req);
        const rendered = this.system.campaignService.previewMessage(
          String(body.message || ''),
          body.sampleContact
        );
        this.sendJson(res, 200, { preview: rendered });
        return;
      }

      if (method === 'GET' && pathname === '/api/campaigns') {
        const items = this.system.campaignService.listCampaigns(50);
        this.sendJson(res, 200, { items });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/campaigns') {
        const deleted = this.system.campaignService.deleteAllCampaigns();
        this.sendJson(res, 200, { deleted });
        return;
      }

      if (method === 'POST' && pathname === '/api/campaigns') {
        const body = await this.readJsonBody(req);
        const created = this.system.campaignService.createCampaign({
          name: String(body.name || ''),
          description: body.description ? String(body.description) : null,
          message: String(body.message || ''),
          media_path: body.media_path ? String(body.media_path) : null,
          media_type: body.media_type ?? null,
          scheduled_at: body.scheduled_at ? String(body.scheduled_at) : null,
          maxRecipients:
            body.maxRecipients !== undefined && body.maxRecipients !== ''
              ? Number(body.maxRecipients)
              : null,
          contactIds: Array.isArray(body.contactIds)
            ? body.contactIds.map(Number)
            : undefined,
        });
        this.sendJson(res, 201, created);
        return;
      }

      const singleCampaignMatch = pathname.match(/^\/api\/campaigns\/(\d+)$/);
      if (singleCampaignMatch && method === 'GET') {
        const campaignId = Number(singleCampaignMatch[1]);
        const campaign =
          this.system.campaignService.getCampaignWithStats(campaignId);
        if (!campaign) {
          this.sendJson(res, 404, { error: 'Campanha não encontrada' });
          return;
        }
        this.sendJson(res, 200, campaign);
        return;
      }

      if (singleCampaignMatch && method === 'DELETE') {
        const campaignId = Number(singleCampaignMatch[1]);
        const deleted = this.system.campaignService.deleteCampaign(campaignId);
        if (!deleted) {
          this.sendJson(res, 404, { error: 'Campanha não encontrada' });
          return;
        }
        this.sendJson(res, 200, { deleted: true, id: campaignId });
        return;
      }

      const campaignActionMatch = pathname.match(
        /^\/api\/campaigns\/(\d+)\/(start|pause|resume|cancel|recipients|duplicate)$/
      );
      if (campaignActionMatch) {
        const campaignId = Number(campaignActionMatch[1]);
        const action = campaignActionMatch[2];

        if (method === 'POST' && action === 'duplicate') {
          const body = await this.readJsonBody(req);
          const duplicated = this.system.campaignService.duplicateCampaign(
            campaignId,
            {
              name: body.name ? String(body.name) : undefined,
              description:
                body.description !== undefined
                  ? body.description
                    ? String(body.description)
                    : null
                  : undefined,
              message: body.message ? String(body.message) : undefined,
              scheduled_at: body.scheduled_at
                ? String(body.scheduled_at)
                : null,
              onlyNewContacts: Boolean(body.onlyNewContacts),
              maxRecipients:
                body.maxRecipients !== undefined && body.maxRecipients !== ''
                  ? Number(body.maxRecipients)
                  : null,
              contactIds: Array.isArray(body.contactIds)
                ? body.contactIds.map(Number)
                : undefined,
            }
          );
          this.sendJson(res, 201, duplicated);
          return;
        }

        if (method === 'GET' && action === 'recipients') {
          const items =
            this.system.campaignService.listCampaignRecipients(campaignId);
          this.sendJson(res, 200, { items });
          return;
        }
        if (method === 'POST' && action === 'start') {
          const queued = this.system.messageQueue.enqueueCampaign(campaignId);
          const updated =
            this.system.campaignService.getCampaignWithStats(campaignId);
          this.sendJson(res, 200, { queued, campaign: updated });
          return;
        }
        if (method === 'POST' && action === 'pause') {
          this.system.messageQueue.pauseCampaign(campaignId);
          this.sendJson(
            res,
            200,
            this.system.campaignService.getCampaignWithStats(campaignId)
          );
          return;
        }
        if (method === 'POST' && action === 'resume') {
          this.system.messageQueue.resumeCampaign(campaignId);
          this.sendJson(
            res,
            200,
            this.system.campaignService.getCampaignWithStats(campaignId)
          );
          return;
        }
        if (method === 'POST' && action === 'cancel') {
          this.system.messageQueue.cancelCampaign(campaignId);
          this.sendJson(
            res,
            200,
            this.system.campaignService.getCampaignWithStats(campaignId)
          );
          return;
        }
      }

      // Audit logs
      if (method === 'GET' && pathname === '/api/audit') {
        const items = this.system.auditService.listRecent(100);
        this.sendJson(res, 200, { items });
        return;
      }

      this.sendJson(res, 404, { error: 'Rota não encontrada' });
    } catch (error: any) {
      this.sendJson(res, 400, {
        error: error?.message ?? 'Erro interno ao processar requisição',
      });
    }
  }

  private resolveUiHtmlPath(): string {
    const candidates: string[] = [];
    if (typeof __dirname !== 'undefined') {
      candidates.push(path.resolve(__dirname, '../ui/index.html'));
    }
    candidates.push(
      path.resolve(process.cwd(), 'src/campaigns/ui/index.html'),
      path.resolve(process.cwd(), 'dist/campaigns/ui/index.html')
    );
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    throw new Error('Arquivo de interface index.html não encontrado');
  }

  private decodeCsvPayload(body: any): Buffer {
    if (body.csvBase64) {
      return Buffer.from(String(body.csvBase64), 'base64');
    }
    if (typeof body.csvText === 'string') {
      return Buffer.from(body.csvText, 'utf8');
    }
    throw new Error('Arquivo CSV não fornecido (envie csvBase64 ou csvText)');
  }

  private readJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;

      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > this.maxBodyBytes) {
          reject(new Error('Payload excede o limite máximo permitido'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(JSON.parse(text));
        } catch {
          reject(new Error('JSON inválido no corpo da requisição'));
        }
      });

      req.on('error', reject);
    });
  }

  private sendJson(
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }
}
