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

import { ContactRepository } from '../repositories/ContactRepository';
import type {
  ContactInput,
  ContactRecord,
  DuplicateConflict,
  MarketingConsentStatus,
  NormalizedContactRow,
} from '../types';

export interface DeduplicationAnalysis {
  uniqueRows: NormalizedContactRow[];
  duplicates: DuplicateConflict[];
  nameSuggestions: DuplicateConflict[];
  mergedNewContacts: Map<number, ContactInput>;
  dbUpdates: Map<number, ContactInput>;
}

export class ContactDeduplicationService {
  private readonly contactRepository: ContactRepository;

  constructor(contactRepository: ContactRepository) {
    this.contactRepository = contactRepository;
  }

  /**
   * Merges incoming contact data into existing data without overwriting valid
   * values with empty fields, while preserving consent history and revocations.
   */
  public mergeContactData(
    existing: Partial<ContactRecord>,
    incoming: NormalizedContactRow,
    importSource: string
  ): ContactInput {
    const pick = (
      current: string | null | undefined,
      next: string | null | undefined
    ): string | null => {
      if (current && current.trim().length > 0) {
        return current;
      }
      if (next && next.trim().length > 0) {
        return next;
      }
      return null;
    };

    const first_name = pick(existing.first_name, incoming.first_name);
    const last_name = pick(existing.last_name, incoming.last_name);
    const full_name =
      pick(existing.full_name, incoming.full_name) ??
      ([first_name, last_name].filter(Boolean).join(' ') || null);

    // Combine notes if both exist and differ
    let notes = existing.notes ?? null;
    if (incoming.notes) {
      if (!notes) {
        notes = incoming.notes;
      } else if (!notes.includes(incoming.notes)) {
        notes = `${notes} | ${incoming.notes}`;
      }
    }

    // Preserve privacy consent
    const privacy_consent_at = pick(
      existing.privacy_consent_at,
      incoming.privacy_consent_at
    );

    // Preserve marketing consent strictly:
    // - Never override 'revoked'
    // - Preserve existing granted consent
    // - Only adopt incoming consent if incoming has a valid marketing_consent_at
    let marketing_consent_at = existing.marketing_consent_at ?? null;
    let marketing_consent_source = existing.marketing_consent_source ?? null;
    let marketing_consent_status: MarketingConsentStatus =
      existing.marketing_consent_status ?? 'none';

    if (marketing_consent_status !== 'revoked') {
      if (!marketing_consent_at && incoming.marketing_consent_at) {
        marketing_consent_at = incoming.marketing_consent_at;
        marketing_consent_source = importSource;
        marketing_consent_status = 'granted';
      }
    }

    return {
      first_name,
      last_name,
      full_name,
      email: pick(existing.email, incoming.email),
      phone: pick(existing.phone, incoming.phone),
      address: pick(existing.address, incoming.address),
      notes,
      birthday: pick(existing.birthday, incoming.birthday),
      privacy_consent_at,
      marketing_consent_at,
      marketing_consent_source,
      marketing_consent_status,
    };
  }

  public analyze(
    validRows: NormalizedContactRow[],
    importSource: string
  ): DeduplicationAnalysis {
    const duplicates: DuplicateConflict[] = [];
    const nameSuggestions: DuplicateConflict[] = [];
    const uniqueRows: NormalizedContactRow[] = [];

    // Track in-batch records by phone, email, and normalized full name
    const batchByPhone = new Map<
      string,
      { rowNumber: number; data: ContactInput }
    >();
    const batchByEmail = new Map<
      string,
      { rowNumber: number; data: ContactInput }
    >();
    const batchByName = new Map<
      string,
      { rowNumber: number; data: ContactInput }
    >();

    const mergedNewContacts = new Map<number, ContactInput>();
    const dbUpdates = new Map<number, ContactInput>();

    for (const row of validRows) {
      // Priority 1: Normalized phone
      if (row.phone) {
        const dbMatch = this.contactRepository.findByPhone(row.phone);
        if (dbMatch) {
          const base = dbUpdates.get(dbMatch.id) ?? dbMatch;
          const merged = this.mergeContactData(base, row, importSource);
          dbUpdates.set(dbMatch.id, merged);
          duplicates.push({
            rowNumber: row.rowNumber,
            matchType: 'phone',
            matchKey: row.phone,
            source: 'database',
            existingContactId: dbMatch.id,
            existingData: base,
            incomingData: row,
            mergedPreview: merged,
            action: 'merge',
          });
          continue;
        }

        const batchMatch = batchByPhone.get(row.phone);
        if (batchMatch) {
          const merged = this.mergeContactData(
            batchMatch.data,
            row,
            importSource
          );
          batchMatch.data = merged;
          mergedNewContacts.set(batchMatch.rowNumber, merged);
          if (merged.email && !batchByEmail.has(merged.email)) {
            batchByEmail.set(merged.email, batchMatch);
          }
          duplicates.push({
            rowNumber: row.rowNumber,
            matchType: 'phone',
            matchKey: row.phone,
            source: 'csv_internal',
            existingRowNumber: batchMatch.rowNumber,
            existingData: batchMatch.data,
            incomingData: row,
            mergedPreview: merged,
            action: 'merge',
          });
          continue;
        }
      }

      // Priority 2: Normalized email (when there is no phone)
      if (!row.phone && row.email) {
        const dbMatch = this.contactRepository.findByEmail(row.email);
        if (dbMatch) {
          const base = dbUpdates.get(dbMatch.id) ?? dbMatch;
          const merged = this.mergeContactData(base, row, importSource);
          dbUpdates.set(dbMatch.id, merged);
          duplicates.push({
            rowNumber: row.rowNumber,
            matchType: 'email',
            matchKey: row.email,
            source: 'database',
            existingContactId: dbMatch.id,
            existingData: base,
            incomingData: row,
            mergedPreview: merged,
            action: 'merge',
          });
          continue;
        }

        const batchMatch = batchByEmail.get(row.email);
        if (batchMatch) {
          const merged = this.mergeContactData(
            batchMatch.data,
            row,
            importSource
          );
          batchMatch.data = merged;
          mergedNewContacts.set(batchMatch.rowNumber, merged);
          duplicates.push({
            rowNumber: row.rowNumber,
            matchType: 'email',
            matchKey: row.email,
            source: 'csv_internal',
            existingRowNumber: batchMatch.rowNumber,
            existingData: batchMatch.data,
            incomingData: row,
            mergedPreview: merged,
            action: 'merge',
          });
          continue;
        }
      }

      // Priority 3: Potential duplicate by full name (suggestion for manual review only; never auto-merge/delete)
      if (row.full_name) {
        const nameKey = row.full_name.toLowerCase();
        const dbNameMatches = this.contactRepository.findByFullName(
          row.full_name
        );
        if (dbNameMatches.length > 0) {
          nameSuggestions.push({
            rowNumber: row.rowNumber,
            matchType: 'name_suggestion',
            matchKey: row.full_name,
            source: 'database',
            existingContactId: dbNameMatches[0].id,
            existingData: dbNameMatches[0],
            incomingData: row,
            mergedPreview: this.mergeContactData(
              dbNameMatches[0],
              row,
              importSource
            ),
            action: 'review_name',
          });
        } else if (batchByName.has(nameKey)) {
          const existingBatch = batchByName.get(nameKey)!;
          nameSuggestions.push({
            rowNumber: row.rowNumber,
            matchType: 'name_suggestion',
            matchKey: row.full_name,
            source: 'csv_internal',
            existingRowNumber: existingBatch.rowNumber,
            existingData: existingBatch.data,
            incomingData: row,
            mergedPreview: this.mergeContactData(
              existingBatch.data,
              row,
              importSource
            ),
            action: 'review_name',
          });
        }
      }

      // Register as new unique contact in this batch
      const initialInput: ContactInput = {
        first_name: row.first_name,
        last_name: row.last_name,
        full_name: row.full_name,
        email: row.email,
        phone: row.phone,
        address: row.address,
        notes: row.notes,
        birthday: row.birthday,
        privacy_consent_at: row.privacy_consent_at,
        marketing_consent_at: row.marketing_consent_at,
        marketing_consent_source: row.marketing_consent_at
          ? importSource
          : null,
        marketing_consent_status: row.marketing_consent_status,
      };

      const entry = { rowNumber: row.rowNumber, data: initialInput };
      mergedNewContacts.set(row.rowNumber, initialInput);
      uniqueRows.push(row);

      if (row.phone) {
        batchByPhone.set(row.phone, entry);
      }
      if (row.email) {
        batchByEmail.set(row.email, entry);
      }
      if (row.full_name && !batchByName.has(row.full_name.toLowerCase())) {
        batchByName.set(row.full_name.toLowerCase(), entry);
      }
    }

    return {
      uniqueRows,
      duplicates,
      nameSuggestions,
      mergedNewContacts,
      dbUpdates,
    };
  }
}
