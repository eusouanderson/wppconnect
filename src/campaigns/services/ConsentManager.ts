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
import type { ContactRecord } from '../types';
import { AuditService } from './AuditService';

export interface ConsentCheckResult {
  allowed: boolean;
  reason?: string;
}

export class ConsentManager {
  private readonly contactRepository: ContactRepository;
  private readonly auditService: AuditService;

  constructor(
    contactRepository: ContactRepository,
    auditService: AuditService
  ) {
    this.contactRepository = contactRepository;
    this.auditService = auditService;
  }

  /**
   * Strictly checks whether a contact has valid marketing consent.
   * Having a phone number or privacy_consent_at is NEVER sufficient.
   */
  public canReceiveMarketing(contact: ContactRecord): ConsentCheckResult {
    if (!contact.phone) {
      return { allowed: false, reason: 'Contato não possui telefone válido' };
    }
    if (contact.marketing_consent_status === 'revoked') {
      return {
        allowed: false,
        reason: 'Contato revogou o consentimento de marketing',
      };
    }
    if (!this.contactRepository.requireMarketingConsent) {
      return { allowed: true };
    }
    if (
      contact.marketing_consent_status !== 'granted' ||
      !contact.marketing_consent_at
    ) {
      return {
        allowed: false,
        reason:
          'Contato não possui consentimento comprovado para marketing (marketingNotificationsAcceptedAt ausente)',
      };
    }
    return { allowed: true };
  }

  /**
   * Records explicit marketing consent with auditable source and purpose.
   */
  public recordConsent(
    contactId: number,
    source: string,
    purpose: string = 'marketing_whatsapp',
    acceptedAt: string = new Date().toISOString()
  ): ContactRecord {
    const contact = this.contactRepository.findById(contactId);
    if (!contact) {
      throw new Error(`Contato ${contactId} não encontrado`);
    }

    const sourceTag = `${source} (${purpose})`;
    const updated = this.contactRepository.update(contactId, {
      marketing_consent_at: acceptedAt,
      marketing_consent_source: sourceTag,
      marketing_consent_status: 'granted',
    });

    this.auditService.log(
      'CONSENT_GRANTED',
      `Consentimento de marketing registrado para contato #${contactId} (${
        contact.phone ?? 'sem telefone'
      }), origem="${sourceTag}", data=${acceptedAt}`
    );

    return updated;
  }

  public revokeConsent(contactId: number, reason: string): ContactRecord {
    const contact = this.contactRepository.findById(contactId);
    if (!contact) {
      throw new Error(`Contato ${contactId} não encontrado`);
    }

    const updated = this.contactRepository.update(contactId, {
      marketing_consent_status: 'revoked',
    });

    this.auditService.log(
      'CONSENT_REVOKED',
      `Consentimento revogado para contato #${contactId} (${
        contact.phone ?? 'sem telefone'
      }): ${reason}`
    );

    return updated;
  }

  public revokeByPhone(phone: string, reason: string): ContactRecord | null {
    const contact = this.contactRepository.findByPhone(phone);
    if (!contact) {
      return null;
    }
    return this.revokeConsent(contact.id, reason);
  }
}
