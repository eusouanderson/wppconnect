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

import { DatabaseManager } from '../database/DatabaseManager';
import { ContactRepository } from '../repositories/ContactRepository';
import type {
  CampaignRecord,
  CampaignRecipientRecord,
  CampaignStatus,
  CampaignTemplateRecord,
  ContactRecord,
  DashboardMetrics,
  MediaType,
} from '../types';
import { AuditService } from './AuditService';
import { ComplianceManager } from './ComplianceManager';
import { MediaManager } from './MediaManager';

export interface CreateCampaignInput {
  name: string;
  description?: string | null;
  message: string;
  media_path?: string | null;
  media_type?: MediaType | null;
  scheduled_at?: string | null;
  contactIds?: number[];
  /** Optional cap to split large audiences into smaller campaign batches. */
  maxRecipients?: number | null;
}

export interface DuplicateCampaignOptions {
  name?: string;
  description?: string | null;
  message?: string;
  scheduled_at?: string | null;
  contactIds?: number[];
  onlyNewContacts?: boolean;
  maxRecipients?: number | null;
}

export interface CampaignWithStats extends CampaignRecord {
  stats: {
    total: number;
    pending: number;
    queued: number;
    sending: number;
    sent: number;
    delivered: number;
    failed: number;
    skipped: number;
    cancelled: number;
  };
}

export class CampaignService {
  private readonly dbManager: DatabaseManager;
  private readonly contactRepository: ContactRepository;
  private readonly complianceManager: ComplianceManager;
  private readonly mediaManager: MediaManager;
  private readonly auditService: AuditService;

  constructor(
    dbManager: DatabaseManager,
    contactRepository: ContactRepository,
    complianceManager: ComplianceManager,
    mediaManager: MediaManager,
    auditService: AuditService
  ) {
    this.dbManager = dbManager;
    this.contactRepository = contactRepository;
    this.complianceManager = complianceManager;
    this.mediaManager = mediaManager;
    this.auditService = auditService;
  }

  public renderMessage(
    template: string,
    contact: Partial<ContactRecord>
  ): string {
    const firstName = contact.first_name ?? '';
    const lastName = contact.last_name ?? '';
    const fullName =
      contact.full_name ??
      ([firstName, lastName].filter(Boolean).join(' ') || '');

    return template
      .replace(/\{first_name\}/g, firstName)
      .replace(/\{last_name\}/g, lastName)
      .replace(/\{full_name\}/g, fullName);
  }

  public previewMessage(
    template: string,
    sampleContact?: Partial<ContactRecord>
  ): string {
    const contact: Partial<ContactRecord> = sampleContact ?? {
      first_name: 'Maria',
      last_name: 'Silva',
      full_name: 'Maria Silva',
    };
    return this.renderMessage(template, contact);
  }

  public createCampaign(input: CreateCampaignInput): CampaignWithStats {
    if (!input.name || !input.name.trim()) {
      throw new Error('Nome da campanha é obrigatório');
    }
    if (!input.message || !input.message.trim()) {
      throw new Error('Mensagem da campanha é obrigatória');
    }

    let mediaType: MediaType | null = input.media_type ?? null;
    if (input.media_path) {
      const check = this.mediaManager.verifyFileExistsAndValid(
        input.media_path
      );
      if (!check.valid) {
        throw new Error(check.error ?? 'Mídia inválida');
      }
      mediaType = mediaType ?? check.mediaType ?? null;
    }

    let authorizedContacts = this.contactRepository.findAuthorizedForCampaign(
      input.contactIds
    );

    if (
      input.maxRecipients !== undefined &&
      input.maxRecipients !== null &&
      Number(input.maxRecipients) > 0
    ) {
      authorizedContacts = authorizedContacts.slice(
        0,
        Math.floor(Number(input.maxRecipients))
      );
    }

    if (authorizedContacts.length === 0) {
      const msg = this.contactRepository.requireMarketingConsent
        ? 'Nenhum destinatário elegível: importe contatos com telefone válido e consentimento de marketing antes de criar a campanha.'
        : 'Nenhum destinatário elegível: importe contatos com telefone válido (e fora da lista de supressão) antes de criar a campanha.';
      throw new Error(msg);
    }

    const status: CampaignStatus = input.scheduled_at ? 'scheduled' : 'draft';
    const now = new Date().toISOString();

    const campaignId = this.dbManager.transaction(() => {
      const db = this.dbManager.getConnection();
      const res = db
        .prepare(
          `
        INSERT INTO campaigns (
          name, description, message, media_path, media_type,
          status, scheduled_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `
        )
        .run(
          input.name.trim(),
          input.description?.trim() ?? null,
          input.message,
          input.media_path ?? null,
          mediaType,
          status,
          input.scheduled_at ?? null,
          now
        );

      const newId = Number(res.lastInsertRowid);
      const insertRecipient = db.prepare(`
        INSERT OR IGNORE INTO campaign_recipients (
          campaign_id, contact_id, contact_name, phone, status
        ) VALUES (?, ?, ?, ?, 'pending')
      `);

      for (const contact of authorizedContacts) {
        insertRecipient.run(
          newId,
          contact.id,
          contact.full_name ?? null,
          contact.phone ?? null
        );
      }

      this.auditService.log(
        'CAMPAIGN_CREATED',
        `Campanha #${newId} "${input.name.trim()}" criada (status=${status}, destinatários autorizados=${
          authorizedContacts.length
        })`
      );

      return newId;
    });

    return this.getCampaignWithStats(campaignId)!;
  }

  /**
   * Duplicates a persisted campaign (reusing its message and saved media) for
   * the current eligible contacts while keeping the original history intact.
   */
  public duplicateCampaign(
    sourceCampaignId: number,
    options: DuplicateCampaignOptions = {}
  ): CampaignWithStats {
    const source = this.getCampaign(sourceCampaignId);
    if (!source) {
      throw new Error(`Campanha #${sourceCampaignId} não encontrada`);
    }

    let contactIds = options.contactIds;
    if (options.onlyNewContacts) {
      const db = this.dbManager.getConnection();
      const alreadySentRows = db
        .prepare(
          `SELECT DISTINCT phone FROM campaign_recipients
           WHERE campaign_id = ? AND status IN ('sent', 'delivered') AND phone IS NOT NULL`
        )
        .all(sourceCampaignId) as Array<{ phone: string }>;
      const alreadySentPhones = new Set(alreadySentRows.map((r) => r.phone));

      const eligible = this.contactRepository.findAuthorizedForCampaign(
        options.contactIds
      );
      const filtered = eligible.filter(
        (c) => c.phone && !alreadySentPhones.has(c.phone)
      );
      if (filtered.length === 0) {
        throw new Error(
          'Nenhum contato novo elegível: todos os contatos atuais já receberam esta campanha.'
        );
      }
      contactIds = filtered.map((c) => c.id);
    }

    // Reuse saved media if the file still exists on disk
    let mediaPath = source.media_path;
    let mediaType = source.media_type;
    if (mediaPath) {
      const check = this.mediaManager.verifyFileExistsAndValid(mediaPath);
      if (!check.valid) {
        mediaPath = null;
        mediaType = null;
      }
    }

    const duplicated = this.createCampaign({
      name: options.name?.trim() || `${source.name} (cópia)`,
      description:
        options.description !== undefined
          ? options.description
          : source.description,
      message: options.message ?? source.message,
      media_path: mediaPath,
      media_type: mediaType,
      scheduled_at: options.scheduled_at ?? null,
      contactIds,
      maxRecipients: options.maxRecipients ?? null,
    });

    this.auditService.log(
      'CAMPAIGN_DUPLICATED',
      `Campanha #${
        duplicated.id
      } criada a partir da campanha #${sourceCampaignId} (onlyNewContacts=${Boolean(
        options.onlyNewContacts
      )})`
    );

    return duplicated;
  }

  public getCampaign(id: number): CampaignRecord | null {
    const db = this.dbManager.getConnection();
    const row = db
      .prepare('SELECT * FROM campaigns WHERE id = ?')
      .get(id) as unknown as CampaignRecord | undefined;
    return row ?? null;
  }

  public getCampaignWithStats(id: number): CampaignWithStats | null {
    const campaign = this.getCampaign(id);
    if (!campaign) return null;

    const db = this.dbManager.getConnection();
    const rows = db
      .prepare(
        `
      SELECT status, COUNT(*) AS cnt
      FROM campaign_recipients
      WHERE campaign_id = ?
      GROUP BY status
    `
      )
      .all(id) as Array<{ status: string; cnt: number }>;

    const counts: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      counts[r.status] = Number(r.cnt);
      total += Number(r.cnt);
    }

    return {
      ...campaign,
      stats: {
        total,
        pending: counts['pending'] ?? 0,
        queued: counts['queued'] ?? 0,
        sending: counts['sending'] ?? 0,
        sent: counts['sent'] ?? 0,
        delivered: counts['delivered'] ?? 0,
        failed: counts['failed'] ?? 0,
        skipped: counts['skipped'] ?? 0,
        cancelled: counts['cancelled'] ?? 0,
      },
    };
  }

  public listCampaigns(limit: number = 50): CampaignWithStats[] {
    const db = this.dbManager.getConnection();
    const rows = db
      .prepare('SELECT id FROM campaigns ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<{ id: number }>;

    return rows
      .map((r) => this.getCampaignWithStats(Number(r.id)))
      .filter((c): c is CampaignWithStats => c !== null);
  }

  public deleteCampaign(id: number): boolean {
    const existing = this.getCampaign(id);
    if (!existing) return false;

    const deleted = this.dbManager.transaction(() => {
      const db = this.dbManager.getConnection();
      const res = db.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
      return Number(res.changes ?? 0) > 0;
    });

    if (deleted) {
      this.auditService.log(
        'CAMPAIGN_DELETED',
        `Campanha #${id} "${existing.name}" apagada`
      );
    }
    return deleted;
  }

  public deleteAllCampaigns(): number {
    const deleted = this.dbManager.transaction(() => {
      const db = this.dbManager.getConnection();
      const res = db.prepare('DELETE FROM campaigns').run();
      return Number(res.changes ?? 0);
    });

    this.auditService.log(
      'CAMPAIGNS_CLEARED',
      `Todas as campanhas foram apagadas (${deleted} removidas)`
    );
    return deleted;
  }

  public listTemplates(): CampaignTemplateRecord[] {
    const db = this.dbManager.getConnection();
    return db
      .prepare('SELECT * FROM campaign_templates ORDER BY id DESC')
      .all() as unknown as CampaignTemplateRecord[];
  }

  public createTemplate(
    name: string,
    message: string,
    description?: string | null
  ): CampaignTemplateRecord {
    if (!name || !name.trim()) {
      throw new Error('Nome do modelo é obrigatório');
    }
    if (!message || !message.trim()) {
      throw new Error('Mensagem do modelo é obrigatória');
    }
    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `
      INSERT INTO campaign_templates (name, description, message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `
      )
      .run(name.trim(), description?.trim() ?? null, message, now, now);

    const id = Number(res.lastInsertRowid);
    this.auditService.log(
      'TEMPLATE_CREATED',
      `Modelo #${id} "${name.trim()}" salvo`
    );

    return db
      .prepare('SELECT * FROM campaign_templates WHERE id = ?')
      .get(id) as unknown as CampaignTemplateRecord;
  }

  public deleteTemplate(id: number): boolean {
    const db = this.dbManager.getConnection();
    const res = db
      .prepare('DELETE FROM campaign_templates WHERE id = ?')
      .run(id);
    if (Number(res.changes ?? 0) > 0) {
      this.auditService.log('TEMPLATE_DELETED', `Modelo #${id} apagado`);
      return true;
    }
    return false;
  }

  public listCampaignRecipients(
    campaignId: number,
    limit: number = 200
  ): Array<
    CampaignRecipientRecord & {
      full_name: string | null;
      phone: string | null;
    }
  > {
    const db = this.dbManager.getConnection();
    return db
      .prepare(
        `
      SELECT r.*,
             COALESCE(c.full_name, r.contact_name) AS full_name,
             COALESCE(c.phone, r.phone) AS phone
      FROM campaign_recipients r
      LEFT JOIN contacts c ON c.id = r.contact_id
      WHERE r.campaign_id = ?
      ORDER BY r.id ASC
      LIMIT ?
    `
      )
      .all(campaignId, limit) as unknown as Array<
      CampaignRecipientRecord & {
        full_name: string | null;
        phone: string | null;
      }
    >;
  }

  public getDashboardMetrics(): DashboardMetrics {
    const db = this.dbManager.getConnection();
    const contactStats = this.contactRepository.countStats();

    const campStats = db
      .prepare(
        `
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN status = 'scheduled' THEN 1 ELSE 0 END) AS scheduled
      FROM campaigns
    `
      )
      .get() as {
      total: number;
      running: number | null;
      scheduled: number | null;
    };

    const msgStats = db
      .prepare(
        `
      SELECT
        SUM(CASE WHEN status IN ('sent', 'delivered') THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM campaign_recipients
    `
      )
      .get() as {
      sent: number | null;
      delivered: number | null;
      failed: number | null;
    };

    return {
      totalContacts: contactStats.total,
      contactsWithConsent: contactStats.withConsent,
      contactsWithoutConsent: contactStats.withoutConsent,
      totalCampaigns: Number(campStats.total ?? 0),
      runningCampaigns: Number(campStats.running ?? 0),
      scheduledCampaigns: Number(campStats.scheduled ?? 0),
      sentMessages: Number(msgStats.sent ?? 0),
      deliveredMessages: Number(msgStats.delivered ?? 0),
      failedMessages: Number(msgStats.failed ?? 0),
      suppressedContacts: this.complianceManager.countSuppressed(),
    };
  }
}
