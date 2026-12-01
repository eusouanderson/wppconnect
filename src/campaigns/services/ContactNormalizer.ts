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

import type {
  FieldMapping,
  MarketingConsentStatus,
  NormalizedContactRow,
  NormalizedDateResult,
  NormalizedEmailResult,
  NormalizedPhoneResult,
} from '../types';

const VALID_BR_DDDS = new Set([
  11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 24, 27, 28, 31, 32, 33, 34, 35,
  37, 38, 41, 42, 43, 44, 45, 46, 47, 48, 49, 51, 53, 54, 55, 61, 62, 63, 64,
  65, 66, 67, 68, 69, 71, 73, 74, 75, 77, 79, 81, 82, 83, 84, 85, 86, 87, 88,
  89, 91, 92, 93, 94, 95, 96, 97, 98, 99,
]);

export class ContactNormalizer {
  public normalizeName(value: string | null | undefined): string | null {
    if (!value) {
      return null;
    }
    const cleaned = value.trim().replace(/\s+/g, ' ');
    return cleaned.length > 0 ? cleaned : null;
  }

  public buildFullName(
    firstName: string | null,
    lastName: string | null
  ): string | null {
    const parts = [firstName, lastName].filter((p): p is string => Boolean(p));
    return parts.length > 0 ? parts.join(' ') : null;
  }

  public normalizeEmail(
    value: string | null | undefined
  ): NormalizedEmailResult {
    const raw = (value ?? '').trim();
    if (!raw) {
      return { raw: '', normalized: null, valid: true };
    }
    const cleaned = raw.replace(/\s+/g, '').toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
    const valid = emailRegex.test(cleaned);
    return {
      raw,
      normalized: valid ? cleaned : null,
      valid,
    };
  }

  public normalizeDate(value: string | null | undefined): NormalizedDateResult {
    const raw = (value ?? '').trim();
    if (!raw) {
      return { raw: '', normalized: null, valid: true };
    }

    // ISO date or datetime: YYYY-MM-DD or YYYY-MM-DDTHH:mm(:ss)?(.sss)?(Z|+00:00)?
    const isoMatch = raw.match(
      /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
    );
    if (isoMatch) {
      const year = Number(isoMatch[1]);
      const month = Number(isoMatch[2]);
      const day = Number(isoMatch[3]);
      if (!this.isValidCalendarDate(year, month, day)) {
        return { raw, normalized: null, valid: false };
      }
      if (isoMatch[4] !== undefined && isoMatch[5] !== undefined) {
        const hour = Number(isoMatch[4]);
        const minute = Number(isoMatch[5]);
        const second = Number(isoMatch[6] ?? '0');
        if (!this.isValidTime(hour, minute, second)) {
          return { raw, normalized: null, valid: false };
        }
        return {
          raw,
          normalized: `${this.pad4(year)}-${this.pad2(month)}-${this.pad2(
            day
          )}T${this.pad2(hour)}:${this.pad2(minute)}:${this.pad2(second)}`,
          valid: true,
        };
      }
      return {
        raw,
        normalized: `${this.pad4(year)}-${this.pad2(month)}-${this.pad2(day)}`,
        valid: true,
      };
    }

    // Brazilian format: DD/MM/YYYY or DD.MM.YYYY or DD-MM-YYYY, optional time (, HH:mm(:ss)? or HH:mm(:ss)?)
    const brMatch = raw.match(
      /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:(?:,\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
    );
    if (brMatch) {
      const day = Number(brMatch[1]);
      const month = Number(brMatch[2]);
      const year = Number(brMatch[3]);
      if (!this.isValidCalendarDate(year, month, day)) {
        return { raw, normalized: null, valid: false };
      }
      if (brMatch[4] !== undefined && brMatch[5] !== undefined) {
        const hour = Number(brMatch[4]);
        const minute = Number(brMatch[5]);
        const second = Number(brMatch[6] ?? '0');
        if (!this.isValidTime(hour, minute, second)) {
          return { raw, normalized: null, valid: false };
        }
        return {
          raw,
          normalized: `${this.pad4(year)}-${this.pad2(month)}-${this.pad2(
            day
          )}T${this.pad2(hour)}:${this.pad2(minute)}:${this.pad2(second)}`,
          valid: true,
        };
      }
      return {
        raw,
        normalized: `${this.pad4(year)}-${this.pad2(month)}-${this.pad2(day)}`,
        valid: true,
      };
    }

    return { raw, normalized: null, valid: false };
  }

  public normalizePhone(
    value: string | null | undefined
  ): NormalizedPhoneResult {
    const raw = (value ?? '').trim();
    if (!raw) {
      return {
        raw: '',
        normalized: null,
        status: 'missing',
        countryCode: null,
        isLandline: false,
      };
    }

    // Strip formatting characters while keeping leading '+' if present
    let cleaned = raw.replace(/[\s().\-/]/g, '');
    if (cleaned.startsWith('00')) {
      cleaned = '+' + cleaned.slice(2);
    }

    const hasPlus = cleaned.startsWith('+');
    const digits = cleaned.replace(/\D/g, '');

    if (!digits) {
      return {
        raw,
        normalized: null,
        status: 'invalid',
        countryCode: null,
        isLandline: false,
        reason: 'Telefone não contém dígitos válidos',
      };
    }

    // Reject obviously fake repeated digits (e.g. 00000000000, 11111111111)
    if (/^(\d)\1{7,}$/.test(digits)) {
      return {
        raw,
        normalized: null,
        status: 'invalid',
        countryCode: null,
        isLandline: false,
        reason: 'Número com dígitos repetidos inválido',
      };
    }

    // Case 1: Explicitly international (+...)
    if (hasPlus) {
      if (digits.startsWith('55')) {
        return this.validateBrazilNational(raw, digits.slice(2));
      }
      // Non-Brazilian international number: do NOT alter to +55
      if (digits.length >= 8 && digits.length <= 15) {
        return {
          raw,
          normalized: `+${digits}`,
          status: 'valid_international',
          countryCode: digits.slice(0, 2),
          isLandline: false,
        };
      }
      return {
        raw,
        normalized: null,
        status: digits.length < 8 ? 'incomplete' : 'invalid',
        countryCode: null,
        isLandline: false,
        reason:
          digits.length < 8
            ? 'Número internacional incompleto'
            : 'Número internacional excede 15 dígitos (E.164)',
      };
    }

    // Case 2: No leading '+': check if already starts with Brazil country code 55
    if (
      digits.startsWith('55') &&
      (digits.length === 12 || digits.length === 13)
    ) {
      const candidateDdd = Number(digits.slice(2, 4));
      if (VALID_BR_DDDS.has(candidateDdd)) {
        return this.validateBrazilNational(raw, digits.slice(2));
      }
    }

    // Remove Brazilian trunk prefix '0' if present before DDD (e.g. 011987654321)
    let national = digits;
    if (
      national.startsWith('0') &&
      (national.length === 11 || national.length === 12)
    ) {
      const candidateDdd = Number(national.slice(1, 3));
      if (VALID_BR_DDDS.has(candidateDdd)) {
        national = national.slice(1);
      }
    }

    return this.validateBrazilNational(raw, national);
  }

  private validateBrazilNational(
    raw: string,
    national: string
  ): NormalizedPhoneResult {
    if (national.length < 10) {
      return {
        raw,
        normalized: null,
        status: 'incomplete',
        countryCode: '55',
        isLandline: false,
        reason:
          'Número brasileiro incompleto (menos de 10 dígitos; DDD ou dígito ausente)',
      };
    }

    if (national.length > 11) {
      return {
        raw,
        normalized: null,
        status: 'invalid',
        countryCode: '55',
        isLandline: false,
        reason: 'Número brasileiro com excesso de dígitos',
      };
    }

    const ddd = Number(national.slice(0, 2));
    if (!VALID_BR_DDDS.has(ddd)) {
      return {
        raw,
        normalized: null,
        status: 'invalid',
        countryCode: '55',
        isLandline: false,
        reason: `DDD brasileiro inválido (${national.slice(0, 2)})`,
      };
    }

    const subscriber = national.slice(2);
    const firstDigit = subscriber[0];

    if (national.length === 11) {
      if (firstDigit === '9') {
        return {
          raw,
          normalized: `+55${national}`,
          status: 'valid_mobile',
          countryCode: '55',
          isLandline: false,
        };
      }
      return {
        raw,
        normalized: null,
        status: 'invalid',
        countryCode: '55',
        isLandline: false,
        reason:
          'Número brasileiro com 11 dígitos deve iniciar com 9 após o DDD',
      };
    }

    // national.length === 10 (DDD + 8 digits)
    if (['2', '3', '4', '5'].includes(firstDigit)) {
      return {
        raw,
        normalized: `+55${national}`,
        status: 'valid_landline',
        countryCode: '55',
        isLandline: true,
        reason: 'Possível telefone fixo brasileiro',
      };
    }

    // 10 digits starting with 6-9 after DDD: likely mobile missing the 9th digit.
    // Rule: DO NOT invent missing digits.
    return {
      raw,
      normalized: null,
      status: 'incomplete',
      countryCode: '55',
      isLandline: false,
      reason:
        'Número com 10 dígitos iniciando em 6-9 (possível celular sem o 9º dígito; não corrigido automaticamente)',
    };
  }

  public normalizeRow(
    rowNumber: number,
    rawRow: Record<string, string>,
    mapping: FieldMapping
  ): NormalizedContactRow {
    const get = (field: keyof FieldMapping): string => {
      const col = mapping[field];
      if (!col) return '';
      return rawRow[col] ?? '';
    };

    const first_name = this.normalizeName(get('first_name'));
    const last_name = this.normalizeName(get('last_name'));
    const full_name = this.buildFullName(first_name, last_name);

    const emailRes = this.normalizeEmail(get('email'));
    const phoneRes = this.normalizePhone(get('phone'));
    const address = this.normalizeName(get('address'));
    const notes = this.normalizeName(get('notes'));

    const birthdayRes = this.normalizeDate(get('birthday'));
    const privacyRes = this.normalizeDate(get('privacy_consent_at'));
    const marketingRes = this.normalizeDate(get('marketing_consent_at'));

    const warnings: string[] = [];
    const errors: string[] = [];

    if (!emailRes.valid) {
      errors.push(`E-mail inválido: "${emailRes.raw}"`);
    }

    if (phoneRes.status === 'invalid') {
      errors.push(
        `Telefone inválido: "${phoneRes.raw}" (${
          phoneRes.reason ?? 'formato inválido'
        })`
      );
    } else if (phoneRes.status === 'incomplete') {
      errors.push(
        `Telefone incompleto: "${phoneRes.raw}" (${
          phoneRes.reason ?? 'dígitos ausentes'
        })`
      );
    } else if (phoneRes.status === 'valid_landline') {
      warnings.push(
        `Possível telefone fixo: "${phoneRes.raw}" -> ${phoneRes.normalized}`
      );
    } else if (phoneRes.status === 'missing') {
      warnings.push('Contato sem telefone');
    }

    if (birthdayRes.raw && !birthdayRes.valid) {
      warnings.push(`Data de nascimento inválida: "${birthdayRes.raw}"`);
    }
    if (privacyRes.raw && !privacyRes.valid) {
      warnings.push(
        `Data de política de privacidade inválida: "${privacyRes.raw}"`
      );
    }
    if (marketingRes.raw && !marketingRes.valid) {
      warnings.push(
        `Data de consentimento de marketing inválida: "${marketingRes.raw}"`
      );
    }

    // Consent rule: ONLY valid marketingNotificationsAcceptedAt grants historical marketing consent.
    // Never use privacyPolicyAcceptedAt as marketing consent.
    const marketing_consent_status: MarketingConsentStatus =
      marketingRes.valid && marketingRes.normalized ? 'granted' : 'none';

    const hasContactIdentifier = Boolean(
      phoneRes.normalized || emailRes.normalized
    );
    const hasAnyUsefulData = Boolean(
      first_name || last_name || phoneRes.normalized || emailRes.normalized
    );

    if (!hasAnyUsefulData) {
      errors.push('Registro vazio sem nome, telefone ou e-mail');
    }

    const isIncomplete =
      !full_name ||
      !phoneRes.normalized ||
      phoneRes.status === 'incomplete' ||
      phoneRes.status === 'missing';

    // A row is valid for import if it has at least one valid identifier (phone or email)
    // and no blocking phone/email validation error, OR has a name with no invalid phone/email.
    // However, if a phone or email was provided and is invalid/incomplete, we reject it so user can review/export.
    const isValidForImport =
      hasAnyUsefulData &&
      errors.length === 0 &&
      (hasContactIdentifier || Boolean(full_name));

    return {
      rowNumber,
      raw: rawRow,
      first_name,
      last_name,
      full_name,
      email: emailRes.normalized,
      emailValid: emailRes.valid,
      emailRaw: emailRes.raw,
      phone: phoneRes.normalized,
      phoneStatus: phoneRes.status,
      phoneRaw: phoneRes.raw,
      phoneReason: phoneRes.reason,
      address,
      notes,
      birthday: birthdayRes.valid ? birthdayRes.normalized : null,
      birthdayRaw: birthdayRes.raw,
      privacy_consent_at: privacyRes.valid ? privacyRes.normalized : null,
      privacyConsentRaw: privacyRes.raw,
      marketing_consent_at: marketingRes.valid ? marketingRes.normalized : null,
      marketingConsentRaw: marketingRes.raw,
      marketing_consent_status,
      warnings,
      errors,
      isIncomplete,
      isValidForImport,
    };
  }

  private isValidCalendarDate(
    year: number,
    month: number,
    day: number
  ): boolean {
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1) {
      return false;
    }
    const dt = new Date(Date.UTC(year, month - 1, day));
    return (
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day
    );
  }

  private isValidTime(hour: number, minute: number, second: number): boolean {
    return (
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59 &&
      second >= 0 &&
      second <= 59
    );
  }

  private pad2(n: number): string {
    return String(n).padStart(2, '0');
  }

  private pad4(n: number): string {
    return String(n).padStart(4, '0');
  }
}
