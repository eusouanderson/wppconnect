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

import * as path from 'path';
import { DatabaseManager } from '../database/DatabaseManager';
import { ContactRepository } from '../repositories/ContactRepository';
import type {
  CampaignRecord,
  CampaignRecipientRecord,
  MessageProvider,
  MessageSendRequest,
  MessageSendResult,
} from '../types';
import { AuditService } from './AuditService';
import { CampaignService } from './CampaignService';
import { ComplianceManager } from './ComplianceManager';
import { MediaManager } from './MediaManager';

export interface WppClientLike {
  isConnected?: () => Promise<boolean>;
  sendText: (to: string, content: string) => Promise<any>;
  sendImage: (
    to: string,
    filePath: string,
    filename?: string,
    caption?: string
  ) => Promise<any>;
  sendFile: (
    to: string,
    pathOrBase64: string,
    options?: { type?: string; filename?: string; caption?: string }
  ) => Promise<any>;
}

/**
 * Provider backed by an active WPPConnect Whatsapp client session.
 */
export class WppConnectMessageProvider implements MessageProvider {
  public readonly name = 'wppconnect';
  private readonly client: WppClientLike;

  constructor(client: WppClientLike) {
    this.client = client;
  }

  public async isConnected(): Promise<boolean> {
    if (typeof this.client.isConnected === 'function') {
      try {
        return await this.client.isConnected();
      } catch {
        return false;
      }
    }
    return true;
  }

  public async send(request: MessageSendRequest): Promise<MessageSendResult> {
    const connected = await this.isConnected();
    if (!connected) {
      return {
        success: false,
        error: 'Sessão WPPConnect desconectada',
        recoverable: true,
      };
    }

    const chatId = this.toChatId(request.to);

    try {
      let response: any;
      if (request.mediaPath && request.mediaType === 'image') {
        const filename = request.filename ?? path.basename(request.mediaPath);
        response = await this.client.sendImage(
          chatId,
          request.mediaPath,
          filename,
          request.text
        );
      } else if (
        request.mediaPath &&
        (request.mediaType === 'document' || request.mediaType === 'video')
      ) {
        const filename = request.filename ?? path.basename(request.mediaPath);
        response = await this.client.sendFile(chatId, request.mediaPath, {
          type: 'auto-detect',
          filename,
          caption: request.text,
        });
      } else {
        response = await this.client.sendText(chatId, request.text);
      }

      const providerMessageId =
        response?.id?._serialized ??
        (typeof response?.id === 'string' ? response.id : undefined) ??
        response?.to ??
        undefined;

      return {
        success: true,
        providerMessageId,
      };
    } catch (error: any) {
      const msg = error?.message ?? error?.text ?? String(error);
      const recoverable =
        /disconnect|timeout|network|closed|socket|ECONN|ETIMEDOUT|Target closed/i.test(
          msg
        );
      return {
        success: false,
        error: msg,
        recoverable,
      };
    }
  }

  private toChatId(phone: string): string {
    if (phone.includes('@')) return phone;
    const digits = phone.replace(/\D/g, '');
    return `${digits}@c.us`;
  }
}

export interface WhatsAppCloudApiConfig {
  phoneNumberId: string;
  accessToken: string;
  apiVersion?: string;
}

/**
 * Prepared adapter for future migration to the official WhatsApp Cloud API.
 */
export class WhatsAppCloudApiProvider implements MessageProvider {
  public readonly name = 'whatsapp_cloud_api';
  private readonly config: WhatsAppCloudApiConfig;

  constructor(config: WhatsAppCloudApiConfig) {
    this.config = config;
  }

  public async isConnected(): Promise<boolean> {
    return Boolean(this.config.phoneNumberId && this.config.accessToken);
  }

  public async send(request: MessageSendRequest): Promise<MessageSendResult> {
    if (!this.config.phoneNumberId || !this.config.accessToken) {
      return {
        success: false,
        error: 'Credenciais da WhatsApp Cloud API não configuradas',
        recoverable: false,
      };
    }

    const version = this.config.apiVersion ?? 'v21.0';
    const url = `https://graph.facebook.com/${version}/${this.config.phoneNumberId}/messages`;
    const toDigits = request.to.replace(/\D/g, '');

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: toDigits,
          type: 'text',
          text: { body: request.text },
        }),
      });

      const data = (await res.json()) as any;
      if (!res.ok) {
        return {
          success: false,
          error: data?.error?.message ?? `HTTP ${res.status}`,
          recoverable: res.status >= 500 || res.status === 429,
        };
      }

      return {
        success: true,
        providerMessageId: data?.messages?.[0]?.id,
      };
    } catch (error: any) {
      return {
        success: false,
        error: error?.message ?? String(error),
        recoverable: true,
      };
    }
  }
}

export interface DispatchOutcome {
  status: 'sent' | 'skipped' | 'failed';
  recoverable: boolean;
  providerMessageId?: string;
  reason?: string;
}

export class MessageDispatcher {
  private readonly dbManager: DatabaseManager;
  private readonly contactRepository: ContactRepository;
  private readonly complianceManager: ComplianceManager;
  private readonly campaignService: CampaignService;
  private readonly mediaManager: MediaManager;
  private readonly auditService: AuditService;
  private provider: MessageProvider | null;

  constructor(
    dbManager: DatabaseManager,
    contactRepository: ContactRepository,
    complianceManager: ComplianceManager,
    campaignService: CampaignService,
    mediaManager: MediaManager,
    auditService: AuditService,
    provider: MessageProvider | null = null
  ) {
    this.dbManager = dbManager;
    this.contactRepository = contactRepository;
    this.complianceManager = complianceManager;
    this.campaignService = campaignService;
    this.mediaManager = mediaManager;
    this.auditService = auditService;
    this.provider = provider;
  }

  public setProvider(provider: MessageProvider | null): void {
    this.provider = provider;
  }

  public getProvider(): MessageProvider | null {
    return this.provider;
  }

  public async dispatchRecipient(
    campaign: CampaignRecord,
    recipient: CampaignRecipientRecord
  ): Promise<DispatchOutcome> {
    // Prevent duplicate sends
    if (recipient.status === 'sent' || recipient.status === 'delivered') {
      return {
        status: 'skipped',
        recoverable: false,
        reason: 'Mensagem já enviada anteriormente para este destinatário',
      };
    }

    const contact = recipient.contact_id
      ? this.contactRepository.findById(recipient.contact_id)
      : null;
    if (!contact) {
      const reason = 'Contato removido da base antes do envio';
      this.markRecipient(recipient.id, 'skipped', reason);
      return { status: 'skipped', recoverable: false, reason };
    }

    // Strict pre-send compliance check (consent + suppression list)
    const eligibility = this.complianceManager.evaluateEligibility(contact);
    if (!eligibility.eligible) {
      const reason = eligibility.reason ?? 'Destinatário não autorizado';
      this.markRecipient(recipient.id, 'skipped', reason);
      this.auditService.log(
        'DISPATCH_BLOCKED',
        `Envio bloqueado para contato #${contact.id} (${
          contact.phone ?? 'sem telefone'
        }) na campanha #${campaign.id}: ${reason}`
      );
      return { status: 'skipped', recoverable: false, reason };
    }

    if (!this.provider) {
      return {
        status: 'failed',
        recoverable: true,
        reason: 'Nenhum provedor de mensagens conectado (WPPConnect/Cloud API)',
      };
    }

    if (campaign.media_path) {
      const mediaCheck = this.mediaManager.verifyFileExistsAndValid(
        campaign.media_path
      );
      if (!mediaCheck.valid) {
        const reason = mediaCheck.error ?? 'Arquivo de mídia inválido';
        this.markRecipient(recipient.id, 'failed', reason);
        return { status: 'failed', recoverable: false, reason };
      }
    }

    const renderedText = this.campaignService.renderMessage(
      campaign.message,
      contact
    );

    const sendRes = await this.provider.send({
      to: contact.phone!,
      text: renderedText,
      mediaPath: campaign.media_path,
      mediaType: campaign.media_type,
      filename: campaign.media_path
        ? path.basename(campaign.media_path)
        : undefined,
    });

    if (sendRes.success) {
      const now = new Date().toISOString();
      const db = this.dbManager.getConnection();
      db.prepare(
        `
        UPDATE campaign_recipients
        SET status = 'sent',
            sent_at = ?,
            provider_message_id = ?,
            error_message = NULL,
            locked_at = NULL
        WHERE id = ?
      `
      ).run(now, sendRes.providerMessageId ?? null, recipient.id);

      return {
        status: 'sent',
        recoverable: false,
        providerMessageId: sendRes.providerMessageId,
      };
    }

    return {
      status: 'failed',
      recoverable: Boolean(sendRes.recoverable),
      reason: sendRes.error ?? 'Falha desconhecida no envio',
    };
  }

  public recordDeliveryAck(
    providerMessageId: string,
    ackLevel: number
  ): boolean {
    // In WhatsApp / WPPConnect, ack >= 2 means delivered to device (2=device, 3=read)
    if (!providerMessageId || ackLevel < 2) {
      return false;
    }
    const db = this.dbManager.getConnection();
    const res = db
      .prepare(
        `
      UPDATE campaign_recipients
      SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?)
      WHERE provider_message_id = ? AND status = 'sent'
    `
      )
      .run(new Date().toISOString(), providerMessageId);
    return Number(res.changes) > 0;
  }

  private markRecipient(
    recipientId: number,
    status: 'skipped' | 'failed',
    errorMessage: string
  ): void {
    const db = this.dbManager.getConnection();
    db.prepare(
      `
      UPDATE campaign_recipients
      SET status = ?, error_message = ?, locked_at = NULL
      WHERE id = ?
    `
    ).run(status, errorMessage, recipientId);
  }
}
