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
import type {
  ContactInput,
  ContactRecord,
  ImportHistoryRecord,
  MarketingConsentStatus,
} from '../types';

export interface ContactListFilters {
  search?: string;
  consentStatus?: MarketingConsentStatus;
  onlyWithPhone?: boolean;
  excludeSuppressed?: boolean;
  limit?: number;
  offset?: number;
}

export interface ContactRepositoryOptions {
  /**
   * When true, only contacts with a proven marketing consent are eligible for
   * campaigns. When false, every contact with a valid phone is eligible, but
   * revoked contacts and the suppression list are still always excluded.
   */
  requireMarketingConsent?: boolean;
}

export class ContactRepository {
  private readonly dbManager: DatabaseManager;
  public readonly requireMarketingConsent: boolean;

  constructor(
    dbManager: DatabaseManager,
    options: ContactRepositoryOptions = {}
  ) {
    this.dbManager = dbManager;
    this.requireMarketingConsent = options.requireMarketingConsent ?? false;
  }

  public findById(id: number): ContactRecord | null {
    const db = this.dbManager.getConnection();
    const row = db
      .prepare('SELECT * FROM contacts WHERE id = ?')
      .get(id) as unknown as ContactRecord | undefined;
    return row ?? null;
  }

  public findByPhone(phone: string): ContactRecord | null {
    const db = this.dbManager.getConnection();
    const row = db
      .prepare('SELECT * FROM contacts WHERE phone = ? LIMIT 1')
      .get(phone) as unknown as ContactRecord | undefined;
    return row ?? null;
  }

  public findByEmail(email: string): ContactRecord | null {
    const db = this.dbManager.getConnection();
    const row = db
      .prepare('SELECT * FROM contacts WHERE LOWER(email) = LOWER(?) LIMIT 1')
      .get(email) as unknown as ContactRecord | undefined;
    return row ?? null;
  }

  public findByFullName(fullName: string): ContactRecord[] {
    const db = this.dbManager.getConnection();
    return db
      .prepare('SELECT * FROM contacts WHERE LOWER(full_name) = LOWER(?)')
      .all(fullName) as unknown as ContactRecord[];
  }

  public findAll(filters: ContactListFilters = {}): ContactRecord[] {
    const db = this.dbManager.getConnection();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters.search && filters.search.trim()) {
      const term = `%${filters.search.trim()}%`;
      clauses.push(
        '(c.full_name LIKE ? OR c.phone LIKE ? OR c.email LIKE ? OR c.notes LIKE ?)'
      );
      params.push(term, term, term, term);
    }

    if (filters.consentStatus) {
      clauses.push('c.marketing_consent_status = ?');
      params.push(filters.consentStatus);
    }

    if (filters.onlyWithPhone) {
      clauses.push("c.phone IS NOT NULL AND c.phone != ''");
    }

    if (filters.excludeSuppressed) {
      clauses.push(
        'NOT EXISTS (SELECT 1 FROM suppression_list s WHERE s.phone = c.phone)'
      );
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filters.limit ?? 200;
    const offset = filters.offset ?? 0;

    return db
      .prepare(
        `SELECT c.* FROM contacts c ${where} ORDER BY c.id DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as unknown as ContactRecord[];
  }

  public findAuthorizedForCampaign(contactIds?: number[]): ContactRecord[] {
    const db = this.dbManager.getConnection();
    const consentClause = this.requireMarketingConsent
      ? `AND c.marketing_consent_status = 'granted' AND c.marketing_consent_at IS NOT NULL`
      : `AND c.marketing_consent_status != 'revoked'`;
    const baseWhere = `
      c.phone IS NOT NULL
      AND c.phone != ''
      ${consentClause}
      AND NOT EXISTS (
        SELECT 1 FROM suppression_list s
        WHERE s.phone = c.phone
           OR (length(c.phone) = 14 AND substr(c.phone, 1, 3) = '+55' AND substr(c.phone, 6, 1) = '9'
               AND s.phone = substr(c.phone, 1, 5) || substr(c.phone, 7))
           OR (length(c.phone) = 13 AND substr(c.phone, 1, 3) = '+55'
               AND s.phone = substr(c.phone, 1, 5) || '9' || substr(c.phone, 6))
      )
    `;

    if (contactIds && contactIds.length > 0) {
      const placeholders = contactIds.map(() => '?').join(', ');
      return db
        .prepare(
          `SELECT c.* FROM contacts c WHERE ${baseWhere} AND c.id IN (${placeholders}) ORDER BY c.id ASC`
        )
        .all(...contactIds) as unknown as ContactRecord[];
    }

    return db
      .prepare(
        `SELECT c.* FROM contacts c WHERE ${baseWhere} ORDER BY c.id ASC`
      )
      .all() as unknown as ContactRecord[];
  }

  public create(input: ContactInput): ContactRecord {
    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();
    const status: MarketingConsentStatus =
      input.marketing_consent_status ??
      (input.marketing_consent_at ? 'granted' : 'none');

    const stmt = db.prepare(`
      INSERT INTO contacts (
        first_name, last_name, full_name, email, phone, address, notes,
        birthday, privacy_consent_at, marketing_consent_at,
        marketing_consent_source, marketing_consent_status,
        created_at, updated_at, imported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      input.first_name ?? null,
      input.last_name ?? null,
      input.full_name ?? null,
      input.email ?? null,
      input.phone ?? null,
      input.address ?? null,
      input.notes ?? null,
      input.birthday ?? null,
      input.privacy_consent_at ?? null,
      input.marketing_consent_at ?? null,
      input.marketing_consent_source ?? null,
      status,
      now,
      now,
      input.imported_at ?? null
    );

    return this.findById(Number(result.lastInsertRowid))!;
  }

  public update(id: number, input: ContactInput): ContactRecord {
    const existing = this.findById(id);
    if (!existing) {
      throw new Error(`Contact ${id} not found`);
    }

    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();

    const merged = {
      first_name:
        input.first_name !== undefined ? input.first_name : existing.first_name,
      last_name:
        input.last_name !== undefined ? input.last_name : existing.last_name,
      full_name:
        input.full_name !== undefined ? input.full_name : existing.full_name,
      email: input.email !== undefined ? input.email : existing.email,
      phone: input.phone !== undefined ? input.phone : existing.phone,
      address: input.address !== undefined ? input.address : existing.address,
      notes: input.notes !== undefined ? input.notes : existing.notes,
      birthday:
        input.birthday !== undefined ? input.birthday : existing.birthday,
      privacy_consent_at:
        input.privacy_consent_at !== undefined
          ? input.privacy_consent_at
          : existing.privacy_consent_at,
      marketing_consent_at:
        input.marketing_consent_at !== undefined
          ? input.marketing_consent_at
          : existing.marketing_consent_at,
      marketing_consent_source:
        input.marketing_consent_source !== undefined
          ? input.marketing_consent_source
          : existing.marketing_consent_source,
      marketing_consent_status:
        input.marketing_consent_status !== undefined
          ? input.marketing_consent_status
          : existing.marketing_consent_status,
      imported_at:
        input.imported_at !== undefined
          ? input.imported_at
          : existing.imported_at,
    };

    db.prepare(
      `
      UPDATE contacts SET
        first_name = ?,
        last_name = ?,
        full_name = ?,
        email = ?,
        phone = ?,
        address = ?,
        notes = ?,
        birthday = ?,
        privacy_consent_at = ?,
        marketing_consent_at = ?,
        marketing_consent_source = ?,
        marketing_consent_status = ?,
        updated_at = ?,
        imported_at = ?
      WHERE id = ?
    `
    ).run(
      merged.first_name,
      merged.last_name,
      merged.full_name,
      merged.email,
      merged.phone,
      merged.address,
      merged.notes,
      merged.birthday,
      merged.privacy_consent_at,
      merged.marketing_consent_at,
      merged.marketing_consent_source,
      merged.marketing_consent_status,
      now,
      merged.imported_at,
      id
    );

    return this.findById(id)!;
  }

  public recordImportHistory(entry: {
    filename: string;
    total_records: number;
    imported_records: number;
    updated_records: number;
    duplicate_records: number;
    rejected_records: number;
  }): ImportHistoryRecord {
    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `
      INSERT INTO import_history (
        filename, total_records, imported_records, updated_records,
        duplicate_records, rejected_records, imported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        entry.filename,
        entry.total_records,
        entry.imported_records,
        entry.updated_records,
        entry.duplicate_records,
        entry.rejected_records,
        now
      );

    return {
      id: Number(res.lastInsertRowid),
      ...entry,
      imported_at: now,
    };
  }

  public listImportHistory(limit: number = 50): ImportHistoryRecord[] {
    const db = this.dbManager.getConnection();
    return db
      .prepare('SELECT * FROM import_history ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as ImportHistoryRecord[];
  }

  public deleteAll(): number {
    return this.dbManager.transaction(() => {
      const db = this.dbManager.getConnection();
      // Pending sends can no longer be delivered; sent/failed history is kept.
      db.prepare(
        `UPDATE campaign_recipients
         SET status = 'cancelled', error_message = 'Contato removido da base', locked_at = NULL
         WHERE status IN ('pending', 'queued')`
      ).run();
      const res = db.prepare('DELETE FROM contacts').run();
      return Number(res.changes ?? 0);
    });
  }

  public countStats(): {
    total: number;
    withConsent: number;
    withoutConsent: number;
  } {
    const db = this.dbManager.getConnection();
    const row = db
      .prepare(
        `
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN marketing_consent_status = 'granted' AND marketing_consent_at IS NOT NULL THEN 1 ELSE 0 END) AS with_consent
      FROM contacts
    `
      )
      .get() as { total: number; with_consent: number | null };

    const total = Number(row.total ?? 0);
    const withConsent = Number(row.with_consent ?? 0);
    return {
      total,
      withConsent,
      withoutConsent: total - withConsent,
    };
  }
}
