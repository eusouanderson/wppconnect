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
  ContactRecord,
  OptOutBotSettings,
  SuppressionRecord,
} from '../types';
import { AuditService } from './AuditService';
import { ConsentManager } from './ConsentManager';
import { ContactNormalizer } from './ContactNormalizer';

export const OPT_OUT_COMMANDS = [
  'SAIR',
  'PARAR',
  'PARE',
  'CANCELAR',
  'DESCADASTRAR',
  'DESINSCREVER',
  'STOP',
] as const;

export const RESUBSCRIBE_COMMANDS = [
  'VOLTAR',
  'REATIVAR',
  'RETORNAR',
  'ATIVAR',
] as const;

const OPT_OUT_PHRASES: Array<{ pattern: RegExp; command: string }> = [
  {
    pattern: /\b(QUERO|DESEJO|GOSTARIA DE|PRECISO|PODE)\s+SAIR\b/,
    command: 'SAIR',
  },
  {
    pattern:
      /\bSAIR\s+(DA\s+LISTA|DAS?\s+MENSAGENS|DO\s+GRUPO|POR\s+FAVOR|PFV?|OBRIGAD[OA])\b/,
    command: 'SAIR',
  },
  {
    pattern: /\b(OI|OLA|BOM DIA|BOA TARDE|BOA NOITE|POR FAVOR|PFV?)\s+SAIR\b/,
    command: 'SAIR',
  },
  {
    pattern: /\b(QUERO|DESEJO|PODE)\s+(PARAR|CANCELAR)\b/,
    command: 'CANCELAR',
  },
  {
    pattern: /\b(PARAR|PARE|PARA)\s+DE\s+(RECEBER|MANDAR|ENVIAR)\b/,
    command: 'PARAR',
  },
  {
    pattern:
      /\b(CANCELAR)\s+(RECEBIMENTO|MENSAGENS|ENVIO|CADASTRO|INSCRICAO|OFERTAS|PROMOCOES)\b/,
    command: 'CANCELAR',
  },
  {
    pattern:
      /\b(NAO\s+QUERO(\s+MAIS)?\s+RECEBER|NAO\s+(MANDE|MANDAR|ENVIE|ENVIAR)\s+MAIS)\b/,
    command: 'PARAR',
  },
  {
    pattern:
      /\b(ME\s+)?(TIRA|TIRE|TIRAR|REMOVA|REMOVER|RETIRA|RETIRE|RETIRAR)\s+(DA\s+LISTA|MEU\s+NUMERO|MEU\s+CONTATO|O\s+MEU\s+NUMERO)\b/,
    command: 'SAIR',
  },
  {
    pattern: /\b(DESCADASTRAR|DESINSCREVER|DESATIVAR\s+MENSAGENS)\b/,
    command: 'CANCELAR',
  },
];

const RESUBSCRIBE_PHRASES: Array<{ pattern: RegExp; command: string }> = [
  {
    pattern: /\b(QUERO|DESEJO|PODE|GOSTARIA DE)\s+(VOLTAR|REATIVAR|RETORNAR)\b/,
    command: 'VOLTAR',
  },
  {
    pattern:
      /\b(OI|OLA|BOM DIA|BOA TARDE|BOA NOITE|POR FAVOR|PFV?)\s+(VOLTAR|REATIVAR)\b/,
    command: 'VOLTAR',
  },
  {
    pattern:
      /\b(VOLTAR|REATIVAR)\s+(A\s+RECEBER|PARA\s+A\s+LISTA|POR\s+FAVOR|PFV?|MENSAGENS|OFERTAS|PROMOCOES)\b/,
    command: 'VOLTAR',
  },
  {
    pattern:
      /\b(QUERO|PODE)\s+(RECEBER|MANDAR|ENVIAR)\s+(DE\s+NOVO|NOVAMENTE)\b/,
    command: 'VOLTAR',
  },
  {
    pattern:
      /\b(ME\s+)?(COLOCA|COLOQUE|INCLUI|INCLUA|ADICIONA|ADICIONE)\s+(DE\s+VOLTA|NOVAMENTE)\b/,
    command: 'VOLTAR',
  },
  { pattern: /\b(ATIVAR\s+NOVAMENTE|REATIVAR)\b/, command: 'REATIVAR' },
];

const DEFAULT_BOT_SETTINGS: OptOutBotSettings = {
  enabled: true,
  optOutReply:
    'Entendido! Seu número foi removido da nossa lista e você não receberá mais mensagens promocionais por aqui. Caso mude de ideia no futuro, responda VOLTAR.',
  allowResubscribe: true,
  resubscribeReply:
    'Pronto! Seu número foi reativado para voltar a receber nossas novidades. Para sair novamente quando quiser, basta responder SAIR.',
};

export interface IncomingMessageLike {
  from?: string;
  body?: string;
  fromMe?: boolean;
  isGroupMsg?: boolean;
}

export interface WhatsappListenerLike {
  onMessage(callback: (message: IncomingMessageLike) => void): any;
  sendText?: (to: string, content: string) => Promise<any>;
}

export interface OptOutHandlingResult {
  matched: boolean;
  action?: 'opt_out' | 'resubscribe';
  command?: string;
  phone?: string;
  suppressed?: boolean;
  replyText?: string;
  replySent?: boolean;
}

export class ComplianceManager {
  private readonly dbManager: DatabaseManager;
  private readonly consentManager: ConsentManager;
  private readonly normalizer: ContactNormalizer;
  private readonly auditService: AuditService;
  private readonly replyCooldownMs: number;
  private readonly lastReplyAt = new Map<string, number>();

  constructor(
    dbManager: DatabaseManager,
    consentManager: ConsentManager,
    normalizer: ContactNormalizer,
    auditService: AuditService,
    replyCooldownMs: number = 30_000
  ) {
    this.dbManager = dbManager;
    this.consentManager = consentManager;
    this.normalizer = normalizer;
    this.auditService = auditService;
    this.replyCooldownMs = replyCooldownMs;
  }

  public getBotSettings(): OptOutBotSettings {
    const db = this.dbManager.getConnection();
    const row = db.prepare('SELECT * FROM bot_settings WHERE id = 1').get() as
      | {
          enabled: number;
          opt_out_reply: string;
          allow_resubscribe: number;
          resubscribe_reply: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return { ...DEFAULT_BOT_SETTINGS };
    }

    return {
      enabled: Boolean(row.enabled),
      optOutReply: row.opt_out_reply,
      allowResubscribe: Boolean(row.allow_resubscribe),
      resubscribeReply: row.resubscribe_reply,
      updatedAt: row.updated_at,
    };
  }

  public updateBotSettings(
    partial: Partial<OptOutBotSettings>
  ): OptOutBotSettings {
    const current = this.getBotSettings();
    const next: OptOutBotSettings = {
      enabled:
        partial.enabled !== undefined
          ? Boolean(partial.enabled)
          : current.enabled,
      optOutReply:
        partial.optOutReply !== undefined
          ? String(partial.optOutReply).trim()
          : current.optOutReply,
      allowResubscribe:
        partial.allowResubscribe !== undefined
          ? Boolean(partial.allowResubscribe)
          : current.allowResubscribe,
      resubscribeReply:
        partial.resubscribeReply !== undefined
          ? String(partial.resubscribeReply).trim()
          : current.resubscribeReply,
    };

    if (!next.optOutReply) {
      throw new Error('Mensagem de confirmação de saída não pode ficar vazia');
    }
    if (next.allowResubscribe && !next.resubscribeReply) {
      throw new Error(
        'Mensagem de confirmação de reativação não pode ficar vazia'
      );
    }

    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();
    db.prepare(
      `
      INSERT INTO bot_settings (
        id, enabled, opt_out_reply, allow_resubscribe, resubscribe_reply, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        enabled = excluded.enabled,
        opt_out_reply = excluded.opt_out_reply,
        allow_resubscribe = excluded.allow_resubscribe,
        resubscribe_reply = excluded.resubscribe_reply,
        updated_at = excluded.updated_at
    `
    ).run(
      next.enabled ? 1 : 0,
      next.optOutReply,
      next.allowResubscribe ? 1 : 0,
      next.resubscribeReply,
      now
    );

    this.auditService.log(
      'BOT_SETTINGS_UPDATED',
      `Bot de opt-out atualizado (enabled=${next.enabled}, allowResubscribe=${next.allowResubscribe})`
    );

    return { ...next, updatedAt: now };
  }

  public normalizePhoneForSuppression(rawPhone: string): string {
    const cleaned = rawPhone
      .replace(/@(c\.us|s\.whatsapp\.net|lid)$/i, '')
      .trim();
    const res = this.normalizer.normalizePhone(cleaned);
    if (res.normalized) {
      return res.normalized;
    }
    const digits = cleaned.replace(/\D/g, '');
    return digits ? `+${digits}` : cleaned;
  }

  public isOptOutMessage(text: string | null | undefined): string | null {
    return this.matchIntent(text, OPT_OUT_COMMANDS, OPT_OUT_PHRASES);
  }

  public isResubscribeMessage(text: string | null | undefined): string | null {
    return this.matchIntent(text, RESUBSCRIBE_COMMANDS, RESUBSCRIBE_PHRASES);
  }

  public addToSuppressionList(
    rawPhone: string,
    reason: string
  ): SuppressionRecord {
    const phone = this.normalizePhoneForSuppression(rawPhone);
    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();

    const existing = db
      .prepare('SELECT * FROM suppression_list WHERE phone = ?')
      .get(phone) as unknown as SuppressionRecord | undefined;

    if (existing) {
      return existing;
    }

    const result = db
      .prepare(
        'INSERT INTO suppression_list (phone, reason, created_at) VALUES (?, ?, ?)'
      )
      .run(phone, reason, now);

    // Also revoke marketing consent and cancel pending/queued campaign deliveries
    this.consentManager.revokeByPhone(phone, reason);
    this.cancelPendingDeliveriesForPhone(phone, reason);

    this.auditService.log(
      'SUPPRESSION_ADDED',
      `Telefone ${phone} adicionado à lista de supressão. Motivo: ${reason}`
    );

    return {
      id: Number(result.lastInsertRowid),
      phone,
      reason,
      created_at: now,
    };
  }

  public removeFromSuppressionList(rawPhone: string): boolean {
    const phone = this.normalizePhoneForSuppression(rawPhone);
    const db = this.dbManager.getConnection();
    const res = db
      .prepare('DELETE FROM suppression_list WHERE phone = ?')
      .run(phone);
    if (Number(res.changes) > 0) {
      this.auditService.log(
        'SUPPRESSION_REMOVED',
        `Telefone ${phone} removido da lista de supressão`
      );
      return true;
    }
    return false;
  }

  public isSuppressed(rawPhone: string | null | undefined): boolean {
    if (!rawPhone) return false;
    const phone = this.normalizePhoneForSuppression(rawPhone);
    const db = this.dbManager.getConnection();
    const row = db
      .prepare(
        'SELECT 1 AS found FROM suppression_list WHERE phone = ? LIMIT 1'
      )
      .get(phone) as { found: number } | undefined;
    return Boolean(row);
  }

  public listSuppressed(limit: number = 200): SuppressionRecord[] {
    const db = this.dbManager.getConnection();
    return db
      .prepare('SELECT * FROM suppression_list ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as SuppressionRecord[];
  }

  public countSuppressed(): number {
    const db = this.dbManager.getConnection();
    const row = db
      .prepare('SELECT COUNT(*) AS total FROM suppression_list')
      .get() as { total: number };
    return Number(row.total ?? 0);
  }

  public evaluateEligibility(contact: ContactRecord): {
    eligible: boolean;
    reason?: string;
  } {
    const consentCheck = this.consentManager.canReceiveMarketing(contact);
    if (!consentCheck.allowed) {
      return { eligible: false, reason: consentCheck.reason };
    }
    if (contact.phone && this.isSuppressed(contact.phone)) {
      return {
        eligible: false,
        reason: 'Telefone está na lista de supressão (opt-out)',
      };
    }
    return { eligible: true };
  }

  public handleIncomingMessage(
    message: IncomingMessageLike
  ): OptOutHandlingResult {
    if (
      message.fromMe ||
      message.isGroupMsg ||
      !message.from ||
      !message.body ||
      /@g\.us$|@broadcast$/i.test(message.from)
    ) {
      return { matched: false };
    }

    const settings = this.getBotSettings();
    const phone = this.normalizePhoneForSuppression(message.from);

    const optOutCmd = this.isOptOutMessage(message.body);
    if (optOutCmd) {
      this.addToSuppressionList(
        phone,
        `Solicitação de cancelamento via WhatsApp (${optOutCmd})`
      );

      const replyText = settings.enabled
        ? this.renderBotReply(settings.optOutReply, phone)
        : undefined;

      return {
        matched: true,
        action: 'opt_out',
        command: optOutCmd,
        phone,
        suppressed: true,
        replyText,
        replySent: false,
      };
    }

    if (settings.allowResubscribe) {
      const resubCmd = this.isResubscribeMessage(message.body);
      if (resubCmd && this.isSuppressed(phone)) {
        this.removeFromSuppressionList(phone);
        this.restoreContactConsentByPhone(phone, `whatsapp:${resubCmd}`);

        const replyText = settings.enabled
          ? this.renderBotReply(settings.resubscribeReply, phone)
          : undefined;

        return {
          matched: true,
          action: 'resubscribe',
          command: resubCmd,
          phone,
          suppressed: false,
          replyText,
          replySent: false,
        };
      }
    }

    return { matched: false };
  }

  public attachToWhatsappClient(client: WhatsappListenerLike): void {
    client.onMessage((msg: IncomingMessageLike) => {
      void this.handleIncomingAndReply(msg, client);
    });
  }

  public async handleIncomingAndReply(
    msg: IncomingMessageLike,
    client?: Pick<WhatsappListenerLike, 'sendText'>
  ): Promise<OptOutHandlingResult> {
    try {
      const result = this.handleIncomingMessage(msg);
      if (
        !result.matched ||
        !result.replyText ||
        !msg.from ||
        !client ||
        typeof client.sendText !== 'function'
      ) {
        return result;
      }

      const cooldownKey = `${result.phone}:${result.action}`;
      const now = Date.now();
      const prev = this.lastReplyAt.get(cooldownKey) ?? 0;
      if (this.replyCooldownMs > 0 && now - prev < this.replyCooldownMs) {
        return result;
      }

      this.lastReplyAt.set(cooldownKey, now);
      await client.sendText(msg.from, result.replyText);

      this.auditService.log(
        result.action === 'opt_out'
          ? 'BOT_OPT_OUT_REPLY'
          : 'BOT_RESUBSCRIBE_REPLY',
        `Resposta automática enviada para ${result.phone} (comando=${result.command})`
      );

      return { ...result, replySent: true };
    } catch (error: any) {
      this.auditService.log(
        'OPT_OUT_ERROR',
        `Erro ao processar/responder opt-out: ${
          error?.message ?? String(error)
        }`
      );
      return { matched: false };
    }
  }

  private normalizeForCommand(text: string): string {
    return text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
  }

  private collapseRepeatedLetters(word: string): string {
    return word.replace(/(.)\1+/g, '$1');
  }

  private matchIntent(
    text: string | null | undefined,
    commands: readonly string[],
    phrases: Array<{ pattern: RegExp; command: string }>
  ): string | null {
    if (!text) return null;
    const normalized = this.normalizeForCommand(text);
    if (!normalized) return null;

    const words = normalized.split(' ');
    const firstWord = words[0];
    const firstCollapsed = this.collapseRepeatedLetters(firstWord);

    // 1. Direct single-word or short command (handles "sair", "Sair!", "saiiiir", "voltar.", "sair por favor")
    if (words.length <= 4) {
      for (const cmd of commands) {
        const cmdCollapsed = this.collapseRepeatedLetters(cmd);
        if (firstWord === cmd || firstCollapsed === cmdCollapsed) {
          return cmd;
        }
      }
    }

    // 2. Natural Portuguese phrases anywhere in a reasonably sized message
    if (normalized.length <= 200) {
      // Also test with collapsed repeated letters on each word (e.g. "quero saiiir")
      const collapsedSentence = words
        .map((w) => this.collapseRepeatedLetters(w))
        .join(' ');
      for (const { pattern, command } of phrases) {
        if (pattern.test(normalized) || pattern.test(collapsedSentence)) {
          return command;
        }
      }
    }

    return null;
  }

  private renderBotReply(template: string, phone: string): string {
    const db = this.dbManager.getConnection();
    const contact = db
      .prepare(
        'SELECT first_name, full_name FROM contacts WHERE phone = ? LIMIT 1'
      )
      .get(phone) as
      | { first_name: string | null; full_name: string | null }
      | undefined;

    const firstName = contact?.first_name ?? '';
    const fullName = contact?.full_name ?? firstName;

    return template
      .replace(/\{first_name\}/g, firstName)
      .replace(/\{full_name\}/g, fullName)
      .replace(/\s{2,}/g, ' ')
      .replace(/,\s*!/g, '!')
      .trim();
  }

  private restoreContactConsentByPhone(phone: string, source: string): void {
    const db = this.dbManager.getConnection();
    const contact = db
      .prepare('SELECT id FROM contacts WHERE phone = ? LIMIT 1')
      .get(phone) as { id: number } | undefined;
    if (contact) {
      this.consentManager.recordConsent(
        Number(contact.id),
        source,
        'marketing_whatsapp_resubscribe'
      );
    }
  }

  private cancelPendingDeliveriesForPhone(phone: string, reason: string): void {
    const db = this.dbManager.getConnection();
    db.prepare(
      `
      UPDATE campaign_recipients
      SET status = 'cancelled', error_message = ?, locked_at = NULL
      WHERE status IN ('pending', 'queued')
        AND (
          phone = ?
          OR contact_id IN (SELECT id FROM contacts WHERE phone = ?)
        )
    `
    ).run(`Cancelado por opt-out: ${reason}`, phone, phone);
  }
}
