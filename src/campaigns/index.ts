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
import { DatabaseManager } from './database/DatabaseManager';
import { ContactRepository } from './repositories/ContactRepository';
import { AuditService } from './services/AuditService';
import { CampaignScheduler } from './services/CampaignScheduler';
import { CampaignService } from './services/CampaignService';
import {
  ComplianceManager,
  type WhatsappListenerLike,
} from './services/ComplianceManager';
import { ConsentManager } from './services/ConsentManager';
import { ContactDeduplicationService } from './services/ContactDeduplicationService';
import { ContactNormalizer } from './services/ContactNormalizer';
import { CsvImportService } from './services/CsvImportService';
import { CsvParserService } from './services/CsvParserService';
import { MediaManager } from './services/MediaManager';
import {
  MessageDispatcher,
  WppConnectMessageProvider,
  type WppClientLike,
} from './services/MessageDispatcher';
import {
  MessageQueue,
  type MessageQueueOptions,
} from './services/MessageQueue';
import type { MessageProvider } from './types';

export interface CampaignSystemOptions {
  dbPath?: string;
  uploadsDir?: string;
  queueOptions?: MessageQueueOptions;
  schedulerIntervalMs?: number;
  provider?: MessageProvider | null;
  /** Default false: every contact with a valid phone can receive campaigns. */
  requireMarketingConsent?: boolean;
}

export interface WhatsappClientIntegration
  extends WppClientLike,
    Omit<WhatsappListenerLike, 'sendText'> {
  onAck?: (callback: (ack: any) => void) => any;
}

export class CampaignSystem {
  public readonly dbManager: DatabaseManager;
  public readonly auditService: AuditService;
  public readonly contactRepository: ContactRepository;
  public readonly csvParserService: CsvParserService;
  public readonly contactNormalizer: ContactNormalizer;
  public readonly contactDeduplicationService: ContactDeduplicationService;
  public readonly csvImportService: CsvImportService;
  public readonly consentManager: ConsentManager;
  public readonly complianceManager: ComplianceManager;
  public readonly mediaManager: MediaManager;
  public readonly campaignService: CampaignService;
  public readonly messageDispatcher: MessageDispatcher;
  public readonly messageQueue: MessageQueue;
  public readonly campaignScheduler: CampaignScheduler;

  constructor(options: CampaignSystemOptions = {}) {
    const dbPath =
      options.dbPath ?? path.resolve(process.cwd(), 'wppconnect.db');
    const uploadsDir =
      options.uploadsDir ?? path.resolve(process.cwd(), 'uploads/campaigns');

    this.dbManager = new DatabaseManager(dbPath);
    this.auditService = new AuditService(this.dbManager);
    this.contactRepository = new ContactRepository(this.dbManager, {
      requireMarketingConsent: options.requireMarketingConsent,
    });
    this.csvParserService = new CsvParserService();
    this.contactNormalizer = new ContactNormalizer();
    this.contactDeduplicationService = new ContactDeduplicationService(
      this.contactRepository
    );
    this.csvImportService = new CsvImportService(
      this.dbManager,
      this.csvParserService,
      this.contactNormalizer,
      this.contactDeduplicationService,
      this.contactRepository,
      this.auditService
    );
    this.consentManager = new ConsentManager(
      this.contactRepository,
      this.auditService
    );
    this.complianceManager = new ComplianceManager(
      this.dbManager,
      this.consentManager,
      this.contactNormalizer,
      this.auditService
    );
    this.mediaManager = new MediaManager(uploadsDir);
    this.campaignService = new CampaignService(
      this.dbManager,
      this.contactRepository,
      this.complianceManager,
      this.mediaManager,
      this.auditService
    );
    this.messageDispatcher = new MessageDispatcher(
      this.dbManager,
      this.contactRepository,
      this.complianceManager,
      this.campaignService,
      this.mediaManager,
      this.auditService,
      options.provider ?? null
    );
    this.messageQueue = new MessageQueue(
      this.dbManager,
      this.messageDispatcher,
      this.auditService,
      options.queueOptions
    );
    this.campaignScheduler = new CampaignScheduler(
      this.dbManager,
      this.messageQueue,
      this.auditService,
      options.schedulerIntervalMs ?? 15000
    );
  }

  public attachWhatsappClient(client: WhatsappClientIntegration): void {
    const provider = new WppConnectMessageProvider(client);
    this.messageDispatcher.setProvider(provider);
    this.complianceManager.attachToWhatsappClient(client);

    if (typeof client.onAck === 'function') {
      client.onAck((ack: any) => {
        const msgId = ack?.id?._serialized ?? ack?.id?.id;
        const level = Number(ack?.ack ?? 0);
        if (msgId && level >= 2) {
          this.messageDispatcher.recordDeliveryAck(msgId, level);
        }
      });
    }

    this.auditService.log(
      'WPP_CLIENT_ATTACHED',
      'Cliente WPPConnect conectado ao sistema de campanhas'
    );
  }

  public startBackgroundWorkers(): void {
    this.messageQueue.start();
    this.campaignScheduler.start();
  }

  public stopBackgroundWorkers(): void {
    this.campaignScheduler.stop();
    this.messageQueue.stop();
  }

  public close(): void {
    this.stopBackgroundWorkers();
    this.dbManager.close();
  }
}

export * from './types';
export { DatabaseManager } from './database/DatabaseManager';
export { ContactRepository } from './repositories/ContactRepository';
export { AuditService } from './services/AuditService';
export { ContactNormalizer } from './services/ContactNormalizer';
export { CsvParserService } from './services/CsvParserService';
export { ContactDeduplicationService } from './services/ContactDeduplicationService';
export { CsvImportService } from './services/CsvImportService';
export { ConsentManager } from './services/ConsentManager';
export { ComplianceManager } from './services/ComplianceManager';
export { MediaManager } from './services/MediaManager';
export { CampaignService } from './services/CampaignService';
export {
  MessageDispatcher,
  WppConnectMessageProvider,
  WhatsAppCloudApiProvider,
} from './services/MessageDispatcher';
export { MessageQueue } from './services/MessageQueue';
export { CampaignScheduler } from './services/CampaignScheduler';
