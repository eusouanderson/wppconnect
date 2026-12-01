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

import * as path from 'path';
import { CampaignSystem } from './index';
import { CampaignServer } from './server/CampaignServer';

async function main() {
  const port = Number(process.env.CAMPAIGNS_PORT || 3333);
  const host = process.env.CAMPAIGNS_HOST || '127.0.0.1';
  const dbPath =
    process.env.CAMPAIGNS_DB_PATH ||
    path.resolve(process.cwd(), 'wppconnect.db');

  const system = new CampaignSystem({
    dbPath,
    requireMarketingConsent: process.env.CAMPAIGNS_REQUIRE_CONSENT === 'true',
  });
  system.startBackgroundWorkers();

  const server = new CampaignServer(system, {
    port,
    host,
    autoReconnect: process.env.CAMPAIGNS_AUTO_RECONNECT !== 'false',
  });
  const info = await server.start();

  console.log(`WPPConnect Campanhas rodando em ${info.url}`);
  console.log(`Banco SQLite: ${system.dbManager.getPath()}`);
  console.log(`Diretório de mídias: ${system.mediaManager.getUploadsDir()}`);

  const shutdown = async () => {
    await server.stop();
    system.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main();
