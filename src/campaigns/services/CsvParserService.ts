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

import type { FieldMapping } from '../types';

export interface ParsedCsvResult {
  delimiter: ',' | ';';
  headers: string[];
  rows: Record<string, string>[];
  detectedMapping: FieldMapping;
}

const KNOWN_FIELD_ALIASES: Record<keyof FieldMapping, string[]> = {
  first_name: ['firstname', 'first_name', 'nome', 'primeiro_nome'],
  last_name: ['lastname', 'last_name', 'sobrenome', 'ultimo_nome'],
  email: ['email', 'e-mail', 'mail'],
  phone: ['phone', 'telefone', 'celular', 'whatsapp', 'fone', 'tel'],
  address: ['address', 'endereco', 'endereço'],
  notes: ['note', 'notes', 'observacao', 'observação', 'notas'],
  birthday: ['birthday', 'nascimento', 'data_nascimento', 'aniversario'],
  privacy_consent_at: [
    'privacypolicyacceptedat',
    'privacy_consent_at',
    'privacidade_aceita_em',
  ],
  marketing_consent_at: [
    'marketingnotificationsacceptedat',
    'marketing_consent_at',
    'marketing_aceito_em',
  ],
};

export class CsvParserService {
  public stripBom(content: string): string {
    return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  }

  public detectDelimiter(content: string): ',' | ';' {
    const clean = this.stripBom(content);
    // Extract first logical line (respecting quotes)
    let inQuotes = false;
    let commaCount = 0;
    let semicolonCount = 0;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === '"') {
        if (inQuotes && clean[i + 1] === '"') {
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (!inQuotes) {
        if (ch === '\n' || ch === '\r') {
          break;
        }
        if (ch === ',') commaCount++;
        if (ch === ';') semicolonCount++;
      }
    }

    return semicolonCount > commaCount ? ';' : ',';
  }

  public parse(
    content: string | Buffer,
    explicitDelimiter?: ',' | ';'
  ): ParsedCsvResult {
    const text = this.stripBom(
      Buffer.isBuffer(content) ? content.toString('utf8') : content
    );
    const delimiter = explicitDelimiter ?? this.detectDelimiter(text);
    const matrix = this.parseToMatrix(text, delimiter);

    if (matrix.length === 0) {
      return {
        delimiter,
        headers: [],
        rows: [],
        detectedMapping: {},
      };
    }

    const headers = matrix[0].map((h) => h.trim());
    const rows: Record<string, string>[] = [];

    for (let i = 1; i < matrix.length; i++) {
      const cells = matrix[i];
      // Skip completely empty trailing lines
      const isEmptyLine = cells.every((c) => c.trim() === '');
      if (isEmptyLine) {
        continue;
      }

      const rowObj: Record<string, string> = {};
      for (let colIdx = 0; colIdx < headers.length; colIdx++) {
        const header = headers[colIdx];
        if (!header) continue;
        rowObj[header] = cells[colIdx] ?? '';
      }
      rows.push(rowObj);
    }

    return {
      delimiter,
      headers,
      rows,
      detectedMapping: this.detectMapping(headers),
    };
  }

  public detectMapping(headers: string[]): FieldMapping {
    const mapping: FieldMapping = {};
    const normalizedHeaders = headers.map((h) => ({
      original: h,
      key: h.trim().toLowerCase().replace(/\s+/g, ''),
    }));

    for (const [internalField, aliases] of Object.entries(
      KNOWN_FIELD_ALIASES
    ) as Array<[keyof FieldMapping, string[]]>) {
      const match = normalizedHeaders.find((h) => aliases.includes(h.key));
      if (match) {
        mapping[internalField] = match.original;
      }
    }

    return mapping;
  }

  public stringifyCsv(
    headers: string[],
    rows: Record<string, string>[],
    delimiter: ',' | ';' = ','
  ): string {
    const escapeCell = (val: string): string => {
      const str = val ?? '';
      if (
        str.includes(delimiter) ||
        str.includes('"') ||
        str.includes('\n') ||
        str.includes('\r')
      ) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    const lines: string[] = [];
    lines.push(headers.map(escapeCell).join(delimiter));
    for (const row of rows) {
      lines.push(headers.map((h) => escapeCell(row[h] ?? '')).join(delimiter));
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  private parseToMatrix(text: string, delimiter: ',' | ';'): string[][] {
    const rows: string[][] = [];
    let currentRow: string[] = [];
    let currentCell = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];

      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            currentCell += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          currentCell += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === delimiter) {
          currentRow.push(currentCell);
          currentCell = '';
        } else if (ch === '\r') {
          if (text[i + 1] === '\n') {
            i++;
          }
          currentRow.push(currentCell);
          rows.push(currentRow);
          currentRow = [];
          currentCell = '';
        } else if (ch === '\n') {
          currentRow.push(currentCell);
          rows.push(currentRow);
          currentRow = [];
          currentCell = '';
        } else {
          currentCell += ch;
        }
      }
    }

    if (currentCell.length > 0 || currentRow.length > 0) {
      currentRow.push(currentCell);
      rows.push(currentRow);
    }

    return rows;
  }
}
