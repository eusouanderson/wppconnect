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
  FieldMapping,
  ImportExecutionResult,
  ImportPreviewResult,
  ImportPreviewSummary,
  NormalizedContactRow,
  RejectedRow,
} from '../types';
import { AuditService } from './AuditService';
import { ContactDeduplicationService } from './ContactDeduplicationService';
import { ContactNormalizer } from './ContactNormalizer';
import { CsvParserService } from './CsvParserService';

export class CsvImportService {
  private readonly dbManager: DatabaseManager;
  private readonly parser: CsvParserService;
  private readonly normalizer: ContactNormalizer;
  private readonly deduplicator: ContactDeduplicationService;
  private readonly contactRepository: ContactRepository;
  private readonly auditService: AuditService;

  constructor(
    dbManager: DatabaseManager,
    parser: CsvParserService,
    normalizer: ContactNormalizer,
    deduplicator: ContactDeduplicationService,
    contactRepository: ContactRepository,
    auditService: AuditService
  ) {
    this.dbManager = dbManager;
    this.parser = parser;
    this.normalizer = normalizer;
    this.deduplicator = deduplicator;
    this.contactRepository = contactRepository;
    this.auditService = auditService;
  }

  public preview(
    content: string | Buffer,
    filename: string,
    customMapping?: FieldMapping
  ): ImportPreviewResult {
    const parsed = this.parser.parse(content);
    const mapping: FieldMapping =
      customMapping && Object.keys(customMapping).length > 0
        ? customMapping
        : parsed.detectedMapping;

    const normalizedRows: NormalizedContactRow[] = parsed.rows.map(
      (rawRow, idx) => this.normalizer.normalizeRow(idx + 2, rawRow, mapping)
    );

    const validRows = normalizedRows.filter((r) => r.isValidForImport);
    const rejected: RejectedRow[] = normalizedRows
      .filter((r) => !r.isValidForImport)
      .map((r) => ({
        rowNumber: r.rowNumber,
        reasons: r.errors,
        raw: r.raw,
      }));

    const importSource = `csv:${filename}`;
    const dedup = this.deduplicator.analyze(validRows, importSource);

    const summary: ImportPreviewSummary = {
      filename,
      delimiter: parsed.delimiter,
      headers: parsed.headers,
      mapping,
      totalRecords: normalizedRows.length,
      validContacts: validRows.length,
      contactsWithoutPhone: normalizedRows.filter(
        (r) => r.phoneStatus === 'missing'
      ).length,
      invalidPhones: normalizedRows.filter(
        (r) => r.phoneStatus === 'invalid' || r.phoneStatus === 'incomplete'
      ).length,
      landlinePhones: normalizedRows.filter(
        (r) => r.phoneStatus === 'valid_landline'
      ).length,
      invalidEmails: normalizedRows.filter((r) => !r.emailValid).length,
      duplicateRecords: dedup.duplicates.length,
      nameDuplicateSuggestions: dedup.nameSuggestions.length,
      incompleteRecords: normalizedRows.filter((r) => r.isIncomplete).length,
      withMarketingConsent: normalizedRows.filter(
        (r) => r.marketing_consent_status === 'granted'
      ).length,
      withoutMarketingConsent: normalizedRows.filter(
        (r) => r.marketing_consent_status !== 'granted'
      ).length,
      rejectedRecords: rejected.length,
    };

    return {
      summary,
      normalizedRows,
      duplicates: dedup.duplicates,
      nameSuggestions: dedup.nameSuggestions,
      rejected,
    };
  }

  public executeImport(
    content: string | Buffer,
    filename: string,
    customMapping?: FieldMapping
  ): ImportExecutionResult {
    const parsed = this.parser.parse(content);
    const mapping: FieldMapping =
      customMapping && Object.keys(customMapping).length > 0
        ? customMapping
        : parsed.detectedMapping;

    const normalizedRows: NormalizedContactRow[] = parsed.rows.map(
      (rawRow, idx) => this.normalizer.normalizeRow(idx + 2, rawRow, mapping)
    );

    const validRows = normalizedRows.filter((r) => r.isValidForImport);
    const rejectedRows: RejectedRow[] = normalizedRows
      .filter((r) => !r.isValidForImport)
      .map((r) => ({
        rowNumber: r.rowNumber,
        reasons: r.errors,
        raw: r.raw,
      }));

    const importSource = `csv:${filename}`;
    const dedup = this.deduplicator.analyze(validRows, importSource);
    const importedAt = new Date().toISOString();

    let importedCount = 0;
    let updatedCount = 0;

    const history = this.dbManager.transaction(() => {
      for (const [, contactInput] of dedup.mergedNewContacts) {
        this.contactRepository.create({
          ...contactInput,
          imported_at: importedAt,
        });
        importedCount++;
      }

      for (const [contactId, updateInput] of dedup.dbUpdates) {
        this.contactRepository.update(contactId, {
          ...updateInput,
          imported_at: importedAt,
        });
        updatedCount++;
      }

      const hist = this.contactRepository.recordImportHistory({
        filename,
        total_records: normalizedRows.length,
        imported_records: importedCount,
        updated_records: updatedCount,
        duplicate_records: dedup.duplicates.length,
        rejected_records: rejectedRows.length,
      });

      this.auditService.log(
        'CSV_IMPORT',
        `Importação "${filename}": total=${normalizedRows.length}, inseridos=${importedCount}, atualizados=${updatedCount}, duplicados=${dedup.duplicates.length}, rejeitados=${rejectedRows.length}`
      );

      return hist;
    });

    const summary: ImportPreviewSummary = {
      filename,
      delimiter: parsed.delimiter,
      headers: parsed.headers,
      mapping,
      totalRecords: normalizedRows.length,
      validContacts: validRows.length,
      contactsWithoutPhone: normalizedRows.filter(
        (r) => r.phoneStatus === 'missing'
      ).length,
      invalidPhones: normalizedRows.filter(
        (r) => r.phoneStatus === 'invalid' || r.phoneStatus === 'incomplete'
      ).length,
      landlinePhones: normalizedRows.filter(
        (r) => r.phoneStatus === 'valid_landline'
      ).length,
      invalidEmails: normalizedRows.filter((r) => !r.emailValid).length,
      duplicateRecords: dedup.duplicates.length,
      nameDuplicateSuggestions: dedup.nameSuggestions.length,
      incompleteRecords: normalizedRows.filter((r) => r.isIncomplete).length,
      withMarketingConsent: normalizedRows.filter(
        (r) => r.marketing_consent_status === 'granted'
      ).length,
      withoutMarketingConsent: normalizedRows.filter(
        (r) => r.marketing_consent_status !== 'granted'
      ).length,
      rejectedRecords: rejectedRows.length,
    };

    return {
      history,
      summary,
      importedCount,
      updatedCount,
      duplicateCount: dedup.duplicates.length,
      rejectedCount: rejectedRows.length,
      rejectedRows,
    };
  }

  public exportRejectedToCsv(
    rejectedRows: RejectedRow[],
    originalHeaders: string[],
    delimiter: ',' | ';' = ','
  ): string {
    const headers = ['row_number', 'rejection_reasons', ...originalHeaders];
    const rows = rejectedRows.map((item) => ({
      row_number: String(item.rowNumber),
      rejection_reasons: item.reasons.join(' | '),
      ...item.raw,
    }));
    return this.parser.stringifyCsv(headers, rows, delimiter);
  }
}
