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

export type MarketingConsentStatus =
  | 'granted'
  | 'unverified'
  | 'revoked'
  | 'none';

export type CampaignStatus =
  | 'draft'
  | 'scheduled'
  | 'running'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type RecipientStatus =
  | 'pending'
  | 'queued'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'skipped'
  | 'cancelled';

export type PhoneValidationStatus =
  | 'valid_mobile'
  | 'valid_landline'
  | 'valid_international'
  | 'incomplete'
  | 'invalid'
  | 'missing';

export type MediaType = 'image' | 'video' | 'document';

export interface ContactRecord {
  id: number;
  first_name: string | null;
  last_name: string | null;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  birthday: string | null;
  privacy_consent_at: string | null;
  marketing_consent_at: string | null;
  marketing_consent_source: string | null;
  marketing_consent_status: MarketingConsentStatus;
  created_at: string;
  updated_at: string;
  imported_at: string | null;
}

export interface ContactInput {
  first_name?: string | null;
  last_name?: string | null;
  full_name?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
  birthday?: string | null;
  privacy_consent_at?: string | null;
  marketing_consent_at?: string | null;
  marketing_consent_source?: string | null;
  marketing_consent_status?: MarketingConsentStatus;
  imported_at?: string | null;
}

export interface CampaignRecord {
  id: number;
  name: string;
  description: string | null;
  message: string;
  media_path: string | null;
  media_type: MediaType | null;
  status: CampaignStatus;
  scheduled_at: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface CampaignRecipientRecord {
  id: number;
  campaign_id: number;
  contact_id: number | null;
  contact_name: string | null;
  phone: string | null;
  status: RecipientStatus;
  error_message: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  provider_message_id: string | null;
  attempts: number;
  max_attempts: number;
  next_retry_at: string | null;
  locked_at: string | null;
}

export interface ImportHistoryRecord {
  id: number;
  filename: string;
  total_records: number;
  imported_records: number;
  updated_records: number;
  duplicate_records: number;
  rejected_records: number;
  imported_at: string;
}

export interface SuppressionRecord {
  id: number;
  phone: string;
  reason: string;
  created_at: string;
}

export interface AuditLogRecord {
  id: number;
  action: string;
  description: string;
  created_at: string;
}

export interface FieldMapping {
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  address?: string;
  notes?: string;
  birthday?: string;
  privacy_consent_at?: string;
  marketing_consent_at?: string;
}

export interface NormalizedPhoneResult {
  raw: string;
  normalized: string | null;
  status: PhoneValidationStatus;
  countryCode: string | null;
  isLandline: boolean;
  reason?: string;
}

export interface NormalizedDateResult {
  raw: string;
  normalized: string | null;
  valid: boolean;
}

export interface NormalizedEmailResult {
  raw: string;
  normalized: string | null;
  valid: boolean;
}

export interface NormalizedContactRow {
  rowNumber: number;
  raw: Record<string, string>;
  first_name: string | null;
  last_name: string | null;
  full_name: string | null;
  email: string | null;
  emailValid: boolean;
  emailRaw: string;
  phone: string | null;
  phoneStatus: PhoneValidationStatus;
  phoneRaw: string;
  phoneReason?: string;
  address: string | null;
  notes: string | null;
  birthday: string | null;
  birthdayRaw: string;
  privacy_consent_at: string | null;
  privacyConsentRaw: string;
  marketing_consent_at: string | null;
  marketingConsentRaw: string;
  marketing_consent_status: MarketingConsentStatus;
  warnings: string[];
  errors: string[];
  isIncomplete: boolean;
  isValidForImport: boolean;
}

export type DuplicateMatchType = 'phone' | 'email' | 'name_suggestion';

export interface DuplicateConflict {
  rowNumber: number;
  matchType: DuplicateMatchType;
  matchKey: string;
  source: 'csv_internal' | 'database';
  existingContactId?: number;
  existingRowNumber?: number;
  existingData: Partial<ContactRecord>;
  incomingData: NormalizedContactRow;
  mergedPreview: ContactInput;
  action: 'merge' | 'review_name';
}

export interface RejectedRow {
  rowNumber: number;
  reasons: string[];
  raw: Record<string, string>;
}

export interface ImportPreviewSummary {
  filename: string;
  delimiter: ',' | ';';
  headers: string[];
  mapping: FieldMapping;
  totalRecords: number;
  validContacts: number;
  contactsWithoutPhone: number;
  invalidPhones: number;
  landlinePhones: number;
  invalidEmails: number;
  duplicateRecords: number;
  nameDuplicateSuggestions: number;
  incompleteRecords: number;
  withMarketingConsent: number;
  withoutMarketingConsent: number;
  rejectedRecords: number;
}

export interface ImportPreviewResult {
  summary: ImportPreviewSummary;
  normalizedRows: NormalizedContactRow[];
  duplicates: DuplicateConflict[];
  nameSuggestions: DuplicateConflict[];
  rejected: RejectedRow[];
}

export interface ImportExecutionResult {
  history: ImportHistoryRecord;
  summary: ImportPreviewSummary;
  importedCount: number;
  updatedCount: number;
  duplicateCount: number;
  rejectedCount: number;
  rejectedRows: RejectedRow[];
}

export interface DashboardMetrics {
  totalContacts: number;
  contactsWithConsent: number;
  contactsWithoutConsent: number;
  totalCampaigns: number;
  runningCampaigns: number;
  scheduledCampaigns: number;
  sentMessages: number;
  deliveredMessages: number;
  failedMessages: number;
  suppressedContacts: number;
}

export interface MessageSendRequest {
  to: string;
  text: string;
  mediaPath?: string | null;
  mediaType?: MediaType | null;
  filename?: string;
}

export interface MessageSendResult {
  success: boolean;
  providerMessageId?: string;
  error?: string;
  recoverable?: boolean;
}

export interface MessageProvider {
  readonly name: string;
  isConnected(): Promise<boolean>;
  send(request: MessageSendRequest): Promise<MessageSendResult>;
}

export interface QueueRateLimitSettings {
  dispatchIntervalMs: number;
  maxPerHour: number;
  maxPerDay: number;
  batchSize: number;
  batchPauseMs: number;
  updatedAt?: string;
}

export interface QueueRateLimitStatus {
  settings: QueueRateLimitSettings;
  sentLastHour: number;
  sentLastDay: number;
  currentBatchCount: number;
  throttled: boolean;
  throttleReason: string | null;
  nextAvailableAt: string | null;
}

export interface OptOutBotSettings {
  enabled: boolean;
  optOutReply: string;
  allowResubscribe: boolean;
  resubscribeReply: string;
  updatedAt?: string;
}

export interface CampaignTemplateRecord {
  id: number;
  name: string;
  description: string | null;
  message: string;
  created_at: string;
  updated_at: string;
}
