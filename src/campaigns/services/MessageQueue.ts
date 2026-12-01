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
  CampaignRecord,
  CampaignRecipientRecord,
  QueueRateLimitSettings,
  QueueRateLimitStatus,
} from '../types';
import { AuditService } from './AuditService';
import { MessageDispatcher } from './MessageDispatcher';

export interface MessageQueueOptions {
  pollIntervalMs?: number;
  dispatchIntervalMs?: number;
  maxPerHour?: number;
  maxPerDay?: number;
  batchSize?: number;
  batchPauseMs?: number;
  retryBaseDelayMs?: number;
  maxAttempts?: number;
}

const DEFAULT_RATE_LIMIT: QueueRateLimitSettings = {
  dispatchIntervalMs: 15000,
  maxPerHour: 60,
  maxPerDay: 250,
  batchSize: 25,
  batchPauseMs: 300000,
};

/**
 * Persistent SQLite-backed message queue with controlled sequential processing,
 * explicit rate limiting (fixed interval, hourly/daily caps), batching with
 * fixed pauses, restart recovery, pause/resume/cancel controls and retries.
 */
export class MessageQueue {
  private readonly dbManager: DatabaseManager;
  private readonly dispatcher: MessageDispatcher;
  private readonly auditService: AuditService;
  private readonly pollIntervalMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxAttempts: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private processing = false;
  private lastDispatchAt = 0;
  private currentBatchCount = 0;
  private batchPauseUntil = 0;

  constructor(
    dbManager: DatabaseManager,
    dispatcher: MessageDispatcher,
    auditService: AuditService,
    options: MessageQueueOptions = {}
  ) {
    this.dbManager = dbManager;
    this.dispatcher = dispatcher;
    this.auditService = auditService;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 15000;
    this.maxAttempts = options.maxAttempts ?? 3;

    // If caller explicitly passed rate-limit options (e.g. tests or custom config),
    // persist them so the queue honors them consistently.
    const hasExplicitRateOptions =
      options.dispatchIntervalMs !== undefined ||
      options.maxPerHour !== undefined ||
      options.maxPerDay !== undefined ||
      options.batchSize !== undefined ||
      options.batchPauseMs !== undefined;

    if (hasExplicitRateOptions) {
      const current = this.getRateLimitSettings();
      const disableCapsForZeroInterval =
        options.dispatchIntervalMs === 0 &&
        options.maxPerHour === undefined &&
        options.maxPerDay === undefined &&
        options.batchSize === undefined;

      this.saveRateLimitSettingsRow({
        dispatchIntervalMs:
          options.dispatchIntervalMs ?? current.dispatchIntervalMs,
        maxPerHour:
          options.maxPerHour ??
          (disableCapsForZeroInterval ? 0 : current.maxPerHour),
        maxPerDay:
          options.maxPerDay ??
          (disableCapsForZeroInterval ? 0 : current.maxPerDay),
        batchSize:
          options.batchSize ??
          (disableCapsForZeroInterval ? 0 : current.batchSize),
        batchPauseMs: options.batchPauseMs ?? current.batchPauseMs,
      });
    }
  }

  public getRateLimitSettings(): QueueRateLimitSettings {
    const db = this.dbManager.getConnection();
    const row = db
      .prepare('SELECT * FROM queue_settings WHERE id = 1')
      .get() as
      | {
          dispatch_interval_ms: number;
          max_per_hour: number;
          max_per_day: number;
          batch_size: number;
          batch_pause_ms: number;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return { ...DEFAULT_RATE_LIMIT };
    }

    return {
      dispatchIntervalMs: Number(row.dispatch_interval_ms),
      maxPerHour: Number(row.max_per_hour),
      maxPerDay: Number(row.max_per_day),
      batchSize: Number(row.batch_size),
      batchPauseMs: Number(row.batch_pause_ms),
      updatedAt: row.updated_at,
    };
  }

  public updateRateLimitSettings(
    partial: Partial<QueueRateLimitSettings>
  ): QueueRateLimitSettings {
    const current = this.getRateLimitSettings();
    const next: QueueRateLimitSettings = {
      dispatchIntervalMs: this.validateNonNegativeInt(
        partial.dispatchIntervalMs ?? current.dispatchIntervalMs,
        'dispatchIntervalMs'
      ),
      maxPerHour: this.validateNonNegativeInt(
        partial.maxPerHour ?? current.maxPerHour,
        'maxPerHour'
      ),
      maxPerDay: this.validateNonNegativeInt(
        partial.maxPerDay ?? current.maxPerDay,
        'maxPerDay'
      ),
      batchSize: this.validateNonNegativeInt(
        partial.batchSize ?? current.batchSize,
        'batchSize'
      ),
      batchPauseMs: this.validateNonNegativeInt(
        partial.batchPauseMs ?? current.batchPauseMs,
        'batchPauseMs'
      ),
    };

    if (
      next.maxPerHour > 0 &&
      next.maxPerDay > 0 &&
      next.maxPerHour > next.maxPerDay
    ) {
      throw new Error(
        'O limite por hora não pode ser maior que o limite diário'
      );
    }

    const saved = this.saveRateLimitSettingsRow(next);
    // Reset active batch pause if batching was disabled
    if (saved.batchSize === 0 || saved.batchPauseMs === 0) {
      this.batchPauseUntil = 0;
      this.currentBatchCount = 0;
    }

    this.auditService.log(
      'QUEUE_SETTINGS_UPDATED',
      `Rate limit atualizado: intervalo=${saved.dispatchIntervalMs}ms, max/h=${saved.maxPerHour}, max/dia=${saved.maxPerDay}, lote=${saved.batchSize}, pausaLote=${saved.batchPauseMs}ms`
    );

    return saved;
  }

  public getRateLimitStatus(nowMs: number = Date.now()): QueueRateLimitStatus {
    const settings = this.getRateLimitSettings();
    const db = this.dbManager.getConnection();

    const oneHourAgoIso = new Date(nowMs - 3600_000).toISOString();
    const oneDayAgoIso = new Date(nowMs - 86_400_000).toISOString();

    const hourStats = db
      .prepare(
        `
      SELECT COUNT(*) AS cnt, MIN(sent_at) AS oldest
      FROM campaign_recipients
      WHERE status IN ('sent', 'delivered')
        AND sent_at IS NOT NULL
        AND sent_at >= ?
    `
      )
      .get(oneHourAgoIso) as { cnt: number; oldest: string | null };

    const dayStats = db
      .prepare(
        `
      SELECT COUNT(*) AS cnt, MIN(sent_at) AS oldest
      FROM campaign_recipients
      WHERE status IN ('sent', 'delivered')
        AND sent_at IS NOT NULL
        AND sent_at >= ?
    `
      )
      .get(oneDayAgoIso) as { cnt: number; oldest: string | null };

    const sentLastHour = Number(hourStats?.cnt ?? 0);
    const sentLastDay = Number(dayStats?.cnt ?? 0);

    let throttled = false;
    let throttleReason: string | null = null;
    let nextAvailableAt: string | null = null;

    if (settings.maxPerDay > 0 && sentLastDay >= settings.maxPerDay) {
      throttled = true;
      throttleReason = `Limite diário atingido (${sentLastDay}/${settings.maxPerDay} mensagens nas últimas 24h)`;
      const oldestMs = dayStats.oldest ? Date.parse(dayStats.oldest) : nowMs;
      nextAvailableAt = new Date(oldestMs + 86_400_000).toISOString();
    } else if (settings.maxPerHour > 0 && sentLastHour >= settings.maxPerHour) {
      throttled = true;
      throttleReason = `Limite por hora atingido (${sentLastHour}/${settings.maxPerHour} mensagens na última hora)`;
      const oldestMs = hourStats.oldest ? Date.parse(hourStats.oldest) : nowMs;
      nextAvailableAt = new Date(oldestMs + 3600_000).toISOString();
    } else if (settings.batchSize > 0 && this.batchPauseUntil > nowMs) {
      throttled = true;
      throttleReason = `Pausa entre lotes (lote de ${settings.batchSize} mensagens concluído)`;
      nextAvailableAt = new Date(this.batchPauseUntil).toISOString();
    } else if (
      settings.dispatchIntervalMs > 0 &&
      this.lastDispatchAt > 0 &&
      this.lastDispatchAt + settings.dispatchIntervalMs > nowMs
    ) {
      throttled = true;
      throttleReason = `Aguardando intervalo fixo entre mensagens (${Math.round(
        settings.dispatchIntervalMs / 1000
      )}s)`;
      nextAvailableAt = new Date(
        this.lastDispatchAt + settings.dispatchIntervalMs
      ).toISOString();
    }

    return {
      settings,
      sentLastHour,
      sentLastDay,
      currentBatchCount: this.currentBatchCount,
      throttled,
      throttleReason,
      nextAvailableAt,
    };
  }

  /**
   * Recovers any jobs left in 'sending' state after an unexpected process restart.
   */
  public recoverInterruptedJobs(): number {
    const db = this.dbManager.getConnection();
    const res = db
      .prepare(
        `
      UPDATE campaign_recipients
      SET status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
          error_message = CASE
            WHEN attempts < max_attempts THEN 'Recuperado após reinicialização'
            ELSE 'Limite de tentativas excedido após reinicialização'
          END,
          locked_at = NULL
      WHERE status = 'sending'
    `
      )
      .run();

    const recovered = Number(res.changes ?? 0);
    if (recovered > 0) {
      this.auditService.log(
        'QUEUE_RECOVERED',
        `Recuperados ${recovered} envios interrompidos após reinicialização`
      );
    }
    return recovered;
  }

  public enqueueCampaign(campaignId: number): number {
    const db = this.dbManager.getConnection();
    const campaign = db
      .prepare('SELECT * FROM campaigns WHERE id = ?')
      .get(campaignId) as unknown as CampaignRecord | undefined;

    if (!campaign) {
      throw new Error(`Campanha #${campaignId} não encontrada`);
    }

    if (campaign.status === 'cancelled' || campaign.status === 'completed') {
      throw new Error(
        `Campanha #${campaignId} não pode ser iniciada no status "${campaign.status}"`
      );
    }

    const now = new Date().toISOString();
    let queuedCount = 0;

    const total = db
      .prepare(
        'SELECT COUNT(*) AS cnt FROM campaign_recipients WHERE campaign_id = ?'
      )
      .get(campaignId) as { cnt: number };
    if (Number(total.cnt) === 0) {
      throw new Error(`Campanha #${campaignId} não possui destinatários`);
    }

    this.dbManager.transaction(() => {
      const res = db
        .prepare(
          `
        UPDATE campaign_recipients
        SET status = 'queued', max_attempts = ?
        WHERE campaign_id = ? AND status = 'pending'
      `
        )
        .run(this.maxAttempts, campaignId);
      queuedCount = Number(res.changes ?? 0);

      const remaining = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM campaign_recipients WHERE campaign_id = ? AND status = 'queued'`
        )
        .get(campaignId) as { cnt: number };

      if (Number(remaining.cnt) === 0) {
        db.prepare(
          `UPDATE campaigns SET status = 'completed', started_at = COALESCE(started_at, ?), finished_at = ? WHERE id = ?`
        ).run(now, now, campaignId);
      } else {
        db.prepare(
          `UPDATE campaigns SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?`
        ).run(now, campaignId);
      }

      this.auditService.log(
        'CAMPAIGN_STARTED',
        `Campanha #${campaignId} enfileirada (${remaining.cnt} destinatários na fila)`
      );
    });

    return queuedCount;
  }

  public pauseCampaign(campaignId: number): void {
    const db = this.dbManager.getConnection();
    db.prepare(
      `UPDATE campaigns SET status = 'paused' WHERE id = ? AND status = 'running'`
    ).run(campaignId);
    this.auditService.log('CAMPAIGN_PAUSED', `Campanha #${campaignId} pausada`);
  }

  public resumeCampaign(campaignId: number): void {
    const db = this.dbManager.getConnection();
    db.prepare(
      `UPDATE campaigns SET status = 'running' WHERE id = ? AND status = 'paused'`
    ).run(campaignId);
    this.auditService.log(
      'CAMPAIGN_RESUMED',
      `Campanha #${campaignId} retomada`
    );
  }

  public cancelCampaign(campaignId: number): void {
    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();
    this.dbManager.transaction(() => {
      db.prepare(
        `UPDATE campaigns SET status = 'cancelled', finished_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')`
      ).run(now, campaignId);

      db.prepare(
        `
        UPDATE campaign_recipients
        SET status = 'cancelled', error_message = 'Campanha cancelada', locked_at = NULL
        WHERE campaign_id = ? AND status IN ('pending', 'queued')
      `
      ).run(campaignId);

      this.auditService.log(
        'CAMPAIGN_CANCELLED',
        `Campanha #${campaignId} cancelada`
      );
    });
  }

  public start(): void {
    if (this.timer) return;
    this.recoverInterruptedJobs();
    this.timer = setInterval(() => {
      void this.processNext();
    }, this.pollIntervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Claims and processes one eligible queued recipient safely (concurrency = 1),
   * respecting explicit rate limits and batch pauses without burning attempts.
   */
  public async processNext(nowMs: number = Date.now()): Promise<boolean> {
    if (this.processing) {
      return false;
    }
    this.processing = true;

    try {
      const provider = this.dispatcher.getProvider();
      if (!provider || !(await provider.isConnected())) {
        return false;
      }

      const rateStatus = this.getRateLimitStatus(nowMs);
      if (rateStatus.throttled) {
        return false;
      }

      const claimed = this.claimNextRecipient();
      if (!claimed) {
        this.finalizeCompletedCampaigns();
        return false;
      }

      const { campaign, recipient } = claimed;
      const outcome = await this.dispatcher.dispatchRecipient(
        campaign,
        recipient
      );

      if (outcome.status === 'sent') {
        const sentAtMs = Date.now();
        this.lastDispatchAt = sentAtMs;

        const { batchSize, batchPauseMs } = rateStatus.settings;
        if (batchSize > 0) {
          this.currentBatchCount++;
          if (this.currentBatchCount >= batchSize) {
            this.currentBatchCount = 0;
            if (batchPauseMs > 0) {
              this.batchPauseUntil = sentAtMs + batchPauseMs;
              this.auditService.log(
                'QUEUE_BATCH_PAUSE',
                `Lote de ${batchSize} mensagens concluído; pausa de ${Math.round(
                  batchPauseMs / 1000
                )}s até ${new Date(this.batchPauseUntil).toISOString()}`
              );
            }
          }
        }
      } else if (outcome.status === 'failed') {
        this.handleFailure(
          recipient,
          outcome.reason ?? 'Erro no envio',
          outcome.recoverable
        );
      }

      this.finalizeCompletedCampaigns();
      return true;
    } finally {
      this.processing = false;
    }
  }

  public async drainAll(maxSteps: number = 10000): Promise<number> {
    let processed = 0;
    while (processed < maxSteps) {
      const didWork = await this.processNext();
      if (!didWork) break;
      processed++;
    }
    return processed;
  }

  private saveRateLimitSettingsRow(
    settings: QueueRateLimitSettings
  ): QueueRateLimitSettings {
    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();
    db.prepare(
      `
      INSERT INTO queue_settings (
        id, dispatch_interval_ms, max_per_hour, max_per_day,
        batch_size, batch_pause_ms, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        dispatch_interval_ms = excluded.dispatch_interval_ms,
        max_per_hour = excluded.max_per_hour,
        max_per_day = excluded.max_per_day,
        batch_size = excluded.batch_size,
        batch_pause_ms = excluded.batch_pause_ms,
        updated_at = excluded.updated_at
    `
    ).run(
      settings.dispatchIntervalMs,
      settings.maxPerHour,
      settings.maxPerDay,
      settings.batchSize,
      settings.batchPauseMs,
      now
    );

    return {
      ...settings,
      updatedAt: now,
    };
  }

  private validateNonNegativeInt(value: number, field: string): number {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`Valor inválido para ${field}: deve ser um número >= 0`);
    }
    return Math.floor(num);
  }

  private claimNextRecipient(): {
    campaign: CampaignRecord;
    recipient: CampaignRecipientRecord;
  } | null {
    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();

    return this.dbManager.transaction(() => {
      const row = db
        .prepare(
          `
        SELECT r.*
        FROM campaign_recipients r
        JOIN campaigns c ON c.id = r.campaign_id
        WHERE c.status = 'running'
          AND r.status = 'queued'
          AND (r.next_retry_at IS NULL OR r.next_retry_at <= ?)
        ORDER BY r.id ASC
        LIMIT 1
      `
        )
        .get(now) as unknown as CampaignRecipientRecord | undefined;

      if (!row) {
        return null;
      }

      db.prepare(
        `
        UPDATE campaign_recipients
        SET status = 'sending',
            attempts = attempts + 1,
            locked_at = ?
        WHERE id = ? AND status = 'queued'
      `
      ).run(now, row.id);

      const updatedRecipient = db
        .prepare('SELECT * FROM campaign_recipients WHERE id = ?')
        .get(row.id) as unknown as CampaignRecipientRecord;

      const campaign = db
        .prepare('SELECT * FROM campaigns WHERE id = ?')
        .get(row.campaign_id) as unknown as CampaignRecord;

      return { campaign, recipient: updatedRecipient };
    });
  }

  private handleFailure(
    recipient: CampaignRecipientRecord,
    reason: string,
    recoverable: boolean
  ): void {
    const db = this.dbManager.getConnection();
    const canRetry = recoverable && recipient.attempts < recipient.max_attempts;

    if (canRetry) {
      const delay = this.retryBaseDelayMs * recipient.attempts;
      const nextRetryAt = new Date(Date.now() + delay).toISOString();
      db.prepare(
        `
        UPDATE campaign_recipients
        SET status = 'queued',
            error_message = ?,
            next_retry_at = ?,
            locked_at = NULL
        WHERE id = ?
      `
      ).run(reason, nextRetryAt, recipient.id);
    } else {
      db.prepare(
        `
        UPDATE campaign_recipients
        SET status = 'failed',
            error_message = ?,
            locked_at = NULL
        WHERE id = ?
      `
      ).run(reason, recipient.id);
    }
  }

  private finalizeCompletedCampaigns(): void {
    const db = this.dbManager.getConnection();
    const running = db
      .prepare(`SELECT id FROM campaigns WHERE status = 'running'`)
      .all() as Array<{ id: number }>;

    const now = new Date().toISOString();
    for (const c of running) {
      const pending = db
        .prepare(
          `
        SELECT COUNT(*) AS cnt
        FROM campaign_recipients
        WHERE campaign_id = ? AND status IN ('pending', 'queued', 'sending')
      `
        )
        .get(c.id) as { cnt: number };

      if (Number(pending.cnt) === 0) {
        db.prepare(
          `UPDATE campaigns SET status = 'completed', finished_at = ? WHERE id = ?`
        ).run(now, c.id);
        this.auditService.log(
          'CAMPAIGN_COMPLETED',
          `Campanha #${c.id} concluída`
        );
      }
    }
  }
}
