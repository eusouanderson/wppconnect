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
import type { AuditLogRecord } from '../types';

export class AuditService {
  private readonly dbManager: DatabaseManager;

  constructor(dbManager: DatabaseManager) {
    this.dbManager = dbManager;
  }

  public log(action: string, description: string): AuditLogRecord {
    const db = this.dbManager.getConnection();
    const now = new Date().toISOString();
    const stmt = db.prepare(
      'INSERT INTO audit_logs (action, description, created_at) VALUES (?, ?, ?)'
    );
    const result = stmt.run(action, description, now);
    return {
      id: Number(result.lastInsertRowid),
      action,
      description,
      created_at: now,
    };
  }

  public listRecent(limit: number = 100): AuditLogRecord[] {
    const db = this.dbManager.getConnection();
    return db
      .prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as AuditLogRecord[];
  }
}
