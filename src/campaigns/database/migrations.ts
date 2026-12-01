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

export interface Migration {
  version: number;
  name: string;
  up: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_campaign_schema',
    up: `
      CREATE TABLE IF NOT EXISTS contacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        first_name TEXT,
        last_name TEXT,
        full_name TEXT,
        email TEXT,
        phone TEXT,
        address TEXT,
        notes TEXT,
        birthday TEXT,
        privacy_consent_at TEXT,
        marketing_consent_at TEXT,
        marketing_consent_source TEXT,
        marketing_consent_status TEXT NOT NULL DEFAULT 'none',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        imported_at TEXT
      );

      CREATE TABLE IF NOT EXISTS campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        message TEXT NOT NULL,
        media_path TEXT,
        media_type TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        scheduled_at TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS campaign_recipients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        contact_id INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        error_message TEXT,
        sent_at TEXT,
        delivered_at TEXT,
        provider_message_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_retry_at TEXT,
        locked_at TEXT,
        FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
        FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE,
        UNIQUE(campaign_id, contact_id)
      );

      CREATE TABLE IF NOT EXISTS import_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        filename TEXT NOT NULL,
        total_records INTEGER NOT NULL DEFAULT 0,
        imported_records INTEGER NOT NULL DEFAULT 0,
        updated_records INTEGER NOT NULL DEFAULT 0,
        duplicate_records INTEGER NOT NULL DEFAULT 0,
        rejected_records INTEGER NOT NULL DEFAULT 0,
        imported_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS suppression_list (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL UNIQUE,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        description TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone);
      CREATE INDEX IF NOT EXISTS idx_contacts_email ON contacts(email);
      CREATE INDEX IF NOT EXISTS idx_contacts_full_name ON contacts(full_name);
      CREATE INDEX IF NOT EXISTS idx_contacts_marketing_status ON contacts(marketing_consent_status);
      CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status);
      CREATE INDEX IF NOT EXISTS idx_campaigns_scheduled_at ON campaigns(scheduled_at);
      CREATE INDEX IF NOT EXISTS idx_recipients_campaign_status ON campaign_recipients(campaign_id, status);
      CREATE INDEX IF NOT EXISTS idx_recipients_contact_id ON campaign_recipients(contact_id);
      CREATE INDEX IF NOT EXISTS idx_recipients_provider_msg ON campaign_recipients(provider_message_id);
      CREATE INDEX IF NOT EXISTS idx_suppression_phone ON suppression_list(phone);
      CREATE INDEX IF NOT EXISTS idx_audit_action_created ON audit_logs(action, created_at);
    `,
  },
  {
    // Progress/history must survive contact deletion: contact_id becomes
    // nullable (SET NULL instead of CASCADE) and a snapshot of the recipient
    // is stored on each row.
    version: 2,
    name: 'recipients_survive_contact_deletion',
    up: `
      CREATE TABLE campaign_recipients_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        contact_id INTEGER,
        contact_name TEXT,
        phone TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        error_message TEXT,
        sent_at TEXT,
        delivered_at TEXT,
        provider_message_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_retry_at TEXT,
        locked_at TEXT,
        FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
        FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE SET NULL,
        UNIQUE(campaign_id, contact_id)
      );

      INSERT INTO campaign_recipients_new (
        id, campaign_id, contact_id, contact_name, phone, status, error_message,
        sent_at, delivered_at, provider_message_id, attempts, max_attempts,
        next_retry_at, locked_at
      )
      SELECT r.id, r.campaign_id, r.contact_id, c.full_name, c.phone, r.status,
             r.error_message, r.sent_at, r.delivered_at, r.provider_message_id,
             r.attempts, r.max_attempts, r.next_retry_at, r.locked_at
      FROM campaign_recipients r
      LEFT JOIN contacts c ON c.id = r.contact_id;

      DROP TABLE campaign_recipients;
      ALTER TABLE campaign_recipients_new RENAME TO campaign_recipients;

      CREATE INDEX IF NOT EXISTS idx_recipients_campaign_status ON campaign_recipients(campaign_id, status);
      CREATE INDEX IF NOT EXISTS idx_recipients_contact_id ON campaign_recipients(contact_id);
      CREATE INDEX IF NOT EXISTS idx_recipients_provider_msg ON campaign_recipients(provider_message_id);
    `,
  },
  {
    version: 3,
    name: 'queue_rate_limit_settings',
    up: `
      CREATE TABLE IF NOT EXISTS queue_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        dispatch_interval_ms INTEGER NOT NULL DEFAULT 15000,
        max_per_hour INTEGER NOT NULL DEFAULT 60,
        max_per_day INTEGER NOT NULL DEFAULT 250,
        batch_size INTEGER NOT NULL DEFAULT 25,
        batch_pause_ms INTEGER NOT NULL DEFAULT 300000,
        updated_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO queue_settings (
        id, dispatch_interval_ms, max_per_hour, max_per_day,
        batch_size, batch_pause_ms, updated_at
      ) VALUES (
        1, 15000, 60, 250, 25, 300000, datetime('now')
      );

      CREATE INDEX IF NOT EXISTS idx_recipients_sent_at ON campaign_recipients(sent_at);
    `,
  },
  {
    version: 4,
    name: 'opt_out_bot_settings',
    up: `
      CREATE TABLE IF NOT EXISTS bot_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 1,
        opt_out_reply TEXT NOT NULL,
        allow_resubscribe INTEGER NOT NULL DEFAULT 1,
        resubscribe_reply TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO bot_settings (
        id, enabled, opt_out_reply, allow_resubscribe, resubscribe_reply, updated_at
      ) VALUES (
        1,
        1,
        'Entendido! Seu número foi removido da nossa lista e você não receberá mais mensagens promocionais por aqui. Caso mude de ideia no futuro, responda VOLTAR.',
        1,
        'Pronto! Seu número foi reativado para voltar a receber nossas novidades. Para sair novamente quando quiser, basta responder SAIR.',
        datetime('now')
      );
    `,
  },
  {
    version: 5,
    name: 'campaign_templates',
    up: `
      CREATE TABLE IF NOT EXISTS campaign_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO campaign_templates (name, description, message, created_at, updated_at)
      SELECT
        'Black Friday — Transformação do Sorriso (Lentes em Resina)',
        'Exemplo padrão salvo de campanha promocional',
        '🔥🖤 **BLACK FRIDAY DA TRANSFORMAÇÃO DO SORRISO!** 🖤🔥

Olá, {first_name}! 😍

Chegou a oportunidade que você estava esperando para conquistar aquele sorriso mais branco, bonito e harmonioso! ✨

😁 **BLACK FRIDAY ESPECIAL – LENTES EM RESINA!**

Imagine transformar seu sorriso, corrigir pequenas imperfeições, melhorar o formato e conquistar dentes com aparência natural e muito mais harmônica!

💎 **CONDIÇÕES EXCLUSIVAS PARA LENTES EM RESINA!**

🔥 Ofertas especiais por tempo limitado!
✨ Condições diferenciadas para transformar seu sorriso.
🦷 Avaliação personalizada para encontrar a melhor opção para você.

⏰ **ATENÇÃO: ESSA OPORTUNIDADE É POR TEMPO LIMITADO!**

Não deixe para depois o sorriso que você sempre desejou!

📲 **Responda AGENDAR** e nossa equipe entrará em contato para apresentar as condições especiais e marcar sua avaliação.

🖤 Seu novo sorriso pode começar agora!

*Condições sujeitas à avaliação odontológica e disponibilidade da campanha.*

Para deixar de receber mensagens promocionais, responda **SAIR**.',
        datetime('now'),
        datetime('now')
      WHERE NOT EXISTS (SELECT 1 FROM campaign_templates);
    `,
  },
];
