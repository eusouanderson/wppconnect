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
import { AuditService } from './AuditService';
import { MessageQueue } from './MessageQueue';

export class CampaignScheduler {
  private readonly dbManager: DatabaseManager;
  private readonly queue: MessageQueue;
  private readonly auditService: AuditService;
  private readonly checkIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    dbManager: DatabaseManager,
    queue: MessageQueue,
    auditService: AuditService,
    checkIntervalMs: number = 15000
  ) {
    this.dbManager = dbManager;
    this.queue = queue;
    this.auditService = auditService;
    this.checkIntervalMs = checkIntervalMs;
  }

  public start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => {
      this.tick();
    }, this.checkIntervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public tick(nowIso: string = new Date().toISOString()): number[] {
    const db = this.dbManager.getConnection();
    const due = db
      .prepare(
        `
      SELECT id
      FROM campaigns
      WHERE status = 'scheduled'
        AND scheduled_at IS NOT NULL
        AND scheduled_at <= ?
      ORDER BY scheduled_at ASC
    `
      )
      .all(nowIso) as Array<{ id: number }>;

    const triggeredIds: number[] = [];
    for (const row of due) {
      const id = Number(row.id);
      try {
        this.queue.enqueueCampaign(id);
        triggeredIds.push(id);
      } catch (error: any) {
        this.auditService.log(
          'SCHEDULER_ERROR',
          `Falha ao disparar campanha agendada #${id}: ${
            error?.message ?? String(error)
          }`
        );
      }
    }

    return triggeredIds;
  }
}
