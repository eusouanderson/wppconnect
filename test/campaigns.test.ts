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

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  CampaignSystem,
  ContactNormalizer,
  CsvParserService,
  MediaManager,
} from '../src/campaigns/index';
import { CampaignServer } from '../src/campaigns/server/CampaignServer';
import type { IncomingMessageLike } from '../src/campaigns/services/ComplianceManager';
import { WhatsappSessionManager } from '../src/campaigns/services/WhatsappSessionManager';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wppconnect-campaigns-test-'));
}

function createMockWppClient(options?: {
  connected?: boolean;
  failUntilAttempt?: number;
}) {
  const sentTexts: Array<{ to: string; content: string }> = [];
  const sentImages: Array<{
    to: string;
    filePath: string;
    filename?: string;
    caption?: string;
  }> = [];
  const sentFiles: Array<{ to: string; path: string; options?: any }> = [];
  const messageListeners: Array<(msg: IncomingMessageLike) => void> = [];
  const ackListeners: Array<(ack: any) => void> = [];
  let attempts = 0;

  const client = {
    isConnected: async () => options?.connected ?? true,
    sendText: async (to: string, content: string) => {
      attempts++;
      if (options?.failUntilAttempt && attempts < options.failUntilAttempt) {
        throw new Error('socket timeout temporary network error');
      }
      sentTexts.push({ to, content });
      return { id: { _serialized: `msg_text_${sentTexts.length}` } };
    },
    sendImage: async (
      to: string,
      filePath: string,
      filename?: string,
      caption?: string
    ) => {
      sentImages.push({ to, filePath, filename, caption });
      return { id: { _serialized: `msg_img_${sentImages.length}` } };
    },
    sendFile: async (to: string, filePath: string, opts?: any) => {
      sentFiles.push({ to, path: filePath, options: opts });
      return { id: { _serialized: `msg_file_${sentFiles.length}` } };
    },
    onMessage: (cb: (msg: IncomingMessageLike) => void) => {
      messageListeners.push(cb);
    },
    onAck: (cb: (ack: any) => void) => {
      ackListeners.push(cb);
    },
    emitMessage: (msg: IncomingMessageLike) => {
      for (const cb of messageListeners) cb(msg);
    },
    emitAck: (ack: any) => {
      for (const cb of ackListeners) cb(ack);
    },
  };

  return { client, sentTexts, sentImages, sentFiles };
}

describe('1. CsvParserService — leitura, delimitadores, UTF-8/BOM, aspas e quebras de linha', () => {
  const parser = new CsvParserService();

  it('lê CSV separado por vírgula com acentuação, campos vazios e mapeamento automático', () => {
    const csv = [
      'firstname,lastname,email,phone,address,note,birthday,privacyPolicyAcceptedAt,marketingNotificationsAcceptedAt',
      'João,Conceição,joao@exemplo.com.br,(11) 98765-4321,,Cliente VIP,15/03/1990,"25.10.2024, 17:04","25.10.2024, 17:04"',
      'Maria,José,,,,,,,',
    ].join('\n');

    const res = parser.parse(csv);
    assert.equal(res.delimiter, ',');
    assert.equal(res.rows.length, 2);
    assert.equal(res.rows[0].firstname, 'João');
    assert.equal(res.rows[0].lastname, 'Conceição');
    assert.equal(res.rows[0].address, '');
    assert.equal(res.rows[1].phone, '');
    assert.equal(res.detectedMapping.first_name, 'firstname');
    assert.equal(
      res.detectedMapping.marketing_consent_at,
      'marketingNotificationsAcceptedAt'
    );
  });

  it('lê CSV separado por ponto e vírgula e UTF-8 com BOM', () => {
    const csv =
      '\uFEFFfirstname;lastname;phone;note\r\n' +
      'Ágata;Sá;11999998888;"Linha 1\r\nLinha 2 com ""aspas"" e ; ponto e vírgula"';

    const res = parser.parse(csv);
    assert.equal(res.delimiter, ';');
    assert.equal(res.headers[0], 'firstname');
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0].firstname, 'Ágata');
    assert.equal(
      res.rows[0].note,
      'Linha 1\r\nLinha 2 com "aspas" e ; ponto e vírgula'
    );
  });
});

describe('2. ContactNormalizer — telefones, nomes, e-mails e datas', () => {
  const normalizer = new ContactNormalizer();

  it('normaliza telefones brasileiros para E.164 sem inventar dígitos e preserva internacionais', () => {
    assert.equal(
      normalizer.normalizePhone('(11) 98765-4321').normalized,
      '+5511987654321'
    );
    assert.equal(
      normalizer.normalizePhone('+55 11 98765-4321').normalized,
      '+5511987654321'
    );

    // Telefone fixo brasileiro
    const landline = normalizer.normalizePhone('(11) 3456-7890');
    assert.equal(landline.status, 'valid_landline');
    assert.equal(landline.isLandline, true);
    assert.equal(landline.normalized, '+551134567890');

    // Celular sem 9º dígito: NÃO inventar dígito
    const missing9 = normalizer.normalizePhone('+551191591838');
    assert.equal(missing9.status, 'incomplete');
    assert.equal(missing9.normalized, null);

    // Número sem DDD: incompleto
    const noDdd = normalizer.normalizePhone('98765-4321');
    assert.equal(noDdd.status, 'incomplete');
    assert.equal(noDdd.normalized, null);

    // Número internacional: NÃO alterar para +55
    const intl = normalizer.normalizePhone('+1 (415) 555-2671');
    assert.equal(intl.status, 'valid_international');
    assert.equal(intl.normalized, '+14155552671');
  });

  it('preserva acentos e grafia original nos nomes e normaliza e-mails', () => {
    assert.equal(
      normalizer.normalizeName('  ADRIANA   da  Conceição  '),
      'ADRIANA da Conceição'
    );

    const okEmail = normalizer.normalizeEmail('  Maria.Silva@Exemplo.COM.BR ');
    assert.equal(okEmail.valid, true);
    assert.equal(okEmail.normalized, 'maria.silva@exemplo.com.br');

    const badEmail = normalizer.normalizeEmail('email-invalido@');
    assert.equal(badEmail.valid, false);
    assert.equal(badEmail.normalized, null);
  });

  it('converte datas brasileiras e ISO preservando valor original', () => {
    const brDot = normalizer.normalizeDate('25.10.2024, 17:04');
    assert.equal(brDot.valid, true);
    assert.equal(brDot.normalized, '2024-10-25T17:04:00');
    assert.equal(brDot.raw, '25.10.2024, 17:04');

    const brSlash = normalizer.normalizeDate('05/08/1992');
    assert.equal(brSlash.valid, true);
    assert.equal(brSlash.normalized, '1992-08-05');

    const iso = normalizer.normalizeDate('2025-01-10T09:30:00Z');
    assert.equal(iso.valid, true);
    assert.equal(iso.normalized, '2025-01-10T09:30:00');

    const invalidDate = normalizer.normalizeDate('31/02/2024');
    assert.equal(invalidDate.valid, false);
  });
});

describe('3. Deduplicação, Importação SQLite, Atualização e Preservação de Consentimento', () => {
  it('identifica duplicados (telefone > e-mail > sugestão por nome), mescla sem sobrescrever e preserva consentimento', () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    });

    try {
      const csv1 = [
        'firstname,lastname,email,phone,address,note,birthday,privacyPolicyAcceptedAt,marketingNotificationsAcceptedAt',
        'Alice,Capana,,11 960900845,,Nota inicial,,,',
        'Alice,Capana,alice@example.com,+5511960900845,,,,,"18.08.2025, 11:24"',
        'Alice,Capana,,,,,,,',
        'Bruno,Dias,bruno@example.com,,,,10/10/1990,"01.01.2025, 10:00",',
        'Bruno,Dias,BRUNO@EXAMPLE.COM,,,Nota 2,,,',
        'Erro,Telefone,,12345,,,,,',
      ].join('\n');

      const preview = system.csvImportService.preview(csv1, 'lote1.csv');
      assert.equal(preview.summary.totalRecords, 6);
      assert.equal(preview.summary.duplicateRecords, 2); // Alice phone + Bruno email
      assert.equal(preview.summary.nameDuplicateSuggestions, 1); // 3ª Alice sem telefone
      assert.equal(preview.summary.rejectedRecords, 1);

      const res1 = system.csvImportService.executeImport(csv1, 'lote1.csv');
      assert.equal(res1.importedCount, 3); // Alice (merged), Alice (sem tel), Bruno (merged)
      assert.equal(res1.rejectedCount, 1);

      const alice = system.contactRepository.findByPhone('+5511960900845');
      assert.ok(alice);
      assert.equal(alice.email, 'alice@example.com');
      assert.equal(alice.notes, 'Nota inicial');
      assert.equal(alice.marketing_consent_status, 'granted');
      assert.equal(alice.marketing_consent_at, '2025-08-18T11:24:00');

      // Bruno tem privacyPolicyAcceptedAt mas NÃO tem marketingNotificationsAcceptedAt
      const bruno = system.contactRepository.findByEmail('bruno@example.com');
      assert.ok(bruno);
      assert.equal(bruno.privacy_consent_at, '2025-01-01T10:00:00');
      assert.equal(bruno.marketing_consent_status, 'none');
      assert.equal(bruno.marketing_consent_at, null);

      // Reimportação com campos vazios NÃO deve apagar email nem consentimento da Alice
      const csv2 = [
        'firstname,lastname,email,phone,address,note,birthday,privacyPolicyAcceptedAt,marketingNotificationsAcceptedAt',
        'Alice,Capana,,+5511960900845,Rua Nova,,,,',
      ].join('\n');
      const res2 = system.csvImportService.executeImport(csv2, 'lote2.csv');
      assert.equal(res2.updatedCount, 1);
      assert.equal(res2.importedCount, 0);

      const aliceAfter = system.contactRepository.findByPhone('+5511960900845');
      assert.ok(aliceAfter);
      assert.equal(aliceAfter.email, 'alice@example.com');
      assert.equal(aliceAfter.address, 'Rua Nova');
      assert.equal(aliceAfter.marketing_consent_status, 'granted');

      // Histórico de importações
      const history = system.contactRepository.listImportHistory();
      assert.equal(history.length, 2);

      // Exportação de rejeitados
      const rejCsv = system.csvImportService.exportRejectedToCsv(
        res1.rejectedRows,
        res1.summary.headers
      );
      assert.ok(rejCsv.includes('rejection_reasons'));
      assert.ok(rejCsv.includes('12345'));
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('4. Consentimento, Opt-out (SAIR/PARAR/CANCELAR), Envio de Texto/Imagem e Bloqueio', () => {
  it('bloqueia contatos não autorizados, respeita opt-out e envia imagem com legenda via mock', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0, pollIntervalMs: 50 },
      requireMarketingConsent: true,
    });

    try {
      const { client, sentImages } = createMockWppClient();
      system.attachWhatsappClient(client);

      const csv = [
        'firstname,lastname,email,phone,address,note,birthday,privacyPolicyAcceptedAt,marketingNotificationsAcceptedAt',
        'Ana,Authorized,ana@test.com,+5511988881111,,,,"01.01.2025, 10:00","01.01.2025, 10:00"',
        'Carlos,OptOut,carlos@test.com,+5511988882222,,,,"01.01.2025, 10:00","01.01.2025, 10:00"',
        'Pedro,NoConsent,pedro@test.com,+5511988883333,,,,"01.01.2025, 10:00",',
      ].join('\n');

      system.csvImportService.executeImport(csv, 'campanha.csv');

      // Simular Carlos respondendo SAIR no WhatsApp antes do envio
      client.emitMessage({
        from: '5511988882222@c.us',
        body: '  sair! ',
        fromMe: false,
      });

      assert.equal(
        system.complianceManager.isSuppressed('+5511988882222'),
        true
      );
      const carlos = system.contactRepository.findByPhone('+5511988882222');
      assert.equal(carlos?.marketing_consent_status, 'revoked');

      // Testar também PARAR e CANCELAR
      assert.equal(system.complianceManager.isOptOutMessage('PARAR'), 'PARAR');
      assert.equal(
        system.complianceManager.isOptOutMessage('Cancelar por favor'),
        'CANCELAR'
      );

      // Salvar imagem PNG válida (magic bytes PNG)
      const validPng = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      ]);
      const savedMedia = system.mediaManager.saveMedia(
        validPng,
        'banner.png',
        'image/png'
      );
      assert.equal(savedMedia.mediaType, 'image');

      // Rejeitar arquivo com magic bytes falsos
      assert.throws(() => {
        system.mediaManager.saveMedia(
          Buffer.from('not a real png'),
          'fake.png',
          'image/png'
        );
      });

      // Criar campanha com imagem e variáveis
      const campaign = system.campaignService.createCampaign({
        name: 'Promoção Imagem',
        message:
          'Olá, {first_name} ({full_name})! Responda SAIR para cancelar.',
        media_path: savedMedia.filePath,
      });

      // Apenas Ana deve estar nos destinatários autorizados (Pedro não tem consentimento, Carlos deu SAIR)
      assert.equal(campaign.stats.total, 1);

      // Mesmo se alguém inserir Pedro manualmente em campaign_recipients, o MessageDispatcher DEVE bloquear!
      const pedro = system.contactRepository.findByPhone('+5511988883333')!;
      system.dbManager
        .getConnection()
        .prepare(
          `INSERT INTO campaign_recipients (campaign_id, contact_id, status) VALUES (?, ?, 'pending')`
        )
        .run(campaign.id, pedro.id);

      system.messageQueue.enqueueCampaign(campaign.id);
      await system.messageQueue.drainAll();

      // Apenas Ana recebeu a imagem
      assert.equal(sentImages.length, 1);
      assert.equal(sentImages[0].to, '5511988881111@c.us');
      assert.equal(
        sentImages[0].caption,
        'Olá, Ana (Ana Authorized)! Responda SAIR para cancelar.'
      );

      // Confirmar ack de entrega
      client.emitAck({ id: { _serialized: 'msg_img_1' }, ack: 2 });

      const metrics = system.campaignService.getDashboardMetrics();
      assert.equal(metrics.sentMessages, 1);
      assert.equal(metrics.deliveredMessages, 1);
      assert.equal(metrics.suppressedContacts, 1);
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('5. Persistência da Fila, Recuperação após Reinicialização, Pausa/Retomada e Agendamento', () => {
  it('persiste fila no SQLite entre reinicializações e recupera jobs interrompidos em sending', async () => {
    const tmpDir = createTempDir();
    const dbPath = path.join(tmpDir, 'wppconnect.db');

    // Instância 1: cria contatos, campanha e enfileira — simula crash com 1 job preso em 'sending'
    const sys1 = new CampaignSystem({
      dbPath,
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0, retryBaseDelayMs: 0 },
    });

    let campaignId = 0;
    try {
      const csv = [
        'firstname,lastname,phone,marketingNotificationsAcceptedAt',
        'C1,Teste,+5511977770001,"01.01.2025, 10:00"',
        'C2,Teste,+5511977770002,"01.01.2025, 10:00"',
      ].join('\n');
      sys1.csvImportService.executeImport(csv, 'fila.csv');

      const camp = sys1.campaignService.createCampaign({
        name: 'Campanha Persistente',
        message: 'Oi {first_name}',
      });
      campaignId = camp.id;
      sys1.messageQueue.enqueueCampaign(campaignId);

      // Simular que o processo morreu no meio do envio do primeiro destinatário
      sys1.dbManager
        .getConnection()
        .prepare(
          `UPDATE campaign_recipients SET status = 'sending', attempts = 1, locked_at = ? WHERE id = (SELECT MIN(id) FROM campaign_recipients WHERE campaign_id = ?)`
        )
        .run(new Date().toISOString(), campaignId);
    } finally {
      sys1.close();
    }

    // Instância 2 (após reinicialização): reabre o mesmo wppconnect.db
    const sys2 = new CampaignSystem({
      dbPath,
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0, retryBaseDelayMs: 0 },
    });

    try {
      const { client, sentTexts } = createMockWppClient();
      sys2.attachWhatsappClient(client);

      const recovered = sys2.messageQueue.recoverInterruptedJobs();
      assert.equal(recovered, 1);

      // Testar pausa e retomada
      sys2.messageQueue.pauseCampaign(campaignId);
      const processedWhilePaused = await sys2.messageQueue.drainAll();
      assert.equal(processedWhilePaused, 0);

      sys2.messageQueue.resumeCampaign(campaignId);
      await sys2.messageQueue.drainAll();

      assert.equal(sentTexts.length, 2);
      const finalCamp = sys2.campaignService.getCampaignWithStats(campaignId)!;
      assert.equal(finalCamp.status, 'completed');
      assert.equal(finalCamp.stats.sent, 2);
    } finally {
      sys2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('dispara campanha agendada pelo CampaignScheduler quando o horário é atingido', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0 },
    });

    try {
      const { client, sentTexts } = createMockWppClient();
      system.attachWhatsappClient(client);

      const csv = [
        'firstname,phone,marketingNotificationsAcceptedAt',
        'Agendado,+5511966660001,"01.01.2025, 10:00"',
      ].join('\n');
      system.csvImportService.executeImport(csv, 'sched.csv');

      const scheduledAt = '2026-01-15T12:00:00.000Z';
      const camp = system.campaignService.createCampaign({
        name: 'Agendada',
        message: 'Olá {first_name}',
        scheduled_at: scheduledAt,
      });
      assert.equal(camp.status, 'scheduled');

      // Antes da hora: não dispara
      assert.deepEqual(
        system.campaignScheduler.tick('2026-01-15T11:59:00.000Z'),
        []
      );

      // Na hora: dispara
      assert.deepEqual(
        system.campaignScheduler.tick('2026-01-15T12:00:00.000Z'),
        [camp.id]
      );

      await system.messageQueue.drainAll();
      assert.equal(sentTexts.length, 1);
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('6. Validação com CSV Real (clientes/clients (1).csv) e Servidor HTTP', () => {
  it('importa o CSV real de clientes via API HTTP e reflete dados reais no Dashboard', async () => {
    const realCsvPath = path.resolve(process.cwd(), 'clientes/clients (1).csv');
    if (!fs.existsSync(realCsvPath)) {
      return;
    }

    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    });
    const server = new CampaignServer(system, { port: 0, host: '127.0.0.1' });

    try {
      const { url } = await server.start();
      const csvBase64 = fs.readFileSync(realCsvPath).toString('base64');

      // 1. Página HTML da interface carrega
      const uiRes = await fetch(url + '/');
      assert.equal(uiRes.status, 200);
      const html = await uiRes.text();
      assert.ok(html.includes('Importar Contatos'));

      // 2. Preview via API
      const prevRes = await fetch(url + '/api/imports/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'clients (1).csv', csvBase64 }),
      });
      assert.equal(prevRes.status, 200);
      const preview = (await prevRes.json()) as any;
      assert.ok(preview.summary.totalRecords > 1000);
      assert.ok(preview.summary.duplicateRecords > 0);
      assert.ok(preview.summary.withMarketingConsent > 0);

      // 3. Confirmar importação via API
      const impRes = await fetch(url + '/api/imports/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'clients (1).csv', csvBase64 }),
      });
      assert.equal(impRes.status, 200);
      const imported = (await impRes.json()) as any;
      assert.ok(imported.importedCount > 800);
      assert.ok(imported.rejectedCsv.length > 0);

      // 4. Dashboard apresenta dados reais
      const dashRes = await fetch(url + '/api/dashboard');
      assert.equal(dashRes.status, 200);
      const dash = (await dashRes.json()) as any;
      assert.equal(dash.totalContacts, imported.importedCount);
      assert.equal(
        dash.contactsWithConsent + dash.contactsWithoutConsent,
        dash.totalContacts
      );

      // 5. Apagar todos os contatos via API
      const delRes = await fetch(url + '/api/contacts', { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const delData = (await delRes.json()) as any;
      assert.equal(delData.deleted, imported.importedCount);

      const dashAfter = (await (
        await fetch(url + '/api/dashboard')
      ).json()) as any;
      assert.equal(dashAfter.totalContacts, 0);
    } finally {
      await server.stop();
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('7. WhatsappSessionManager — carregamento real do WPPConnect e fluxo de QR Code', () => {
  it('encerra navegador órfão que mantém o perfil travado, sem tocar em outros processos', async () => {
    const { spawnSync } = await import('node:child_process');
    const tmpDir = createTempDir();
    const prevCwd = process.cwd();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    });
    let orphanPid = 0;
    let bystanderPid = 0;

    try {
      process.chdir(tmpDir);
      const sessionDir = path.join(tmpDir, 'tokens', 'orf');
      fs.mkdirSync(path.join(sessionDir, 'Default'), { recursive: true });

      // Processos "netos" (reparentados ao init): um usa o perfil, outro não
      const launch = (extraArg: string) => {
        const r = spawnSync(
          'sh',
          [
            '-c',
            `(node -e "setTimeout(()=>{},60000)" -- ${extraArg} >/dev/null 2>&1 & echo $!)`,
          ],
          { encoding: 'utf8' }
        );
        return Number(r.stdout.trim());
      };
      orphanPid = launch(`--user-data-dir=${sessionDir}`);
      bystanderPid = launch(`--user-data-dir=/outro/perfil`);
      await new Promise((r) => setTimeout(r, 300));

      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      assert.equal(isAlive(orphanPid), true, 'precondição: órfão vivo');
      assert.equal(isAlive(bystanderPid), true, 'precondição: outro vivo');

      fs.symlinkSync(
        `host-${orphanPid}`,
        path.join(sessionDir, 'SingletonLock')
      );

      const manager = new WhatsappSessionManager(system, async () => ({
        ...createMockWppClient().client,
        close: async () => true,
      }));
      manager.startConnection('orf');
      await new Promise((r) => setTimeout(r, 400));

      assert.equal(
        isAlive(orphanPid),
        false,
        'órfão deveria ter sido encerrado'
      );
      assert.equal(
        isAlive(bystanderPid),
        true,
        'outro processo não pode ser afetado'
      );
      assert.equal(manager.getStatus().state, 'connected');
    } finally {
      for (const pid of [orphanPid, bystanderPid]) {
        try {
          if (pid) process.kill(pid, 'SIGKILL');
        } catch {}
      }
      process.chdir(prevCwd);
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('remove lock de perfil órfão, faz logout apagando sessão e detecta perda de conexão', async () => {
    const tmpDir = createTempDir();
    const prevCwd = process.cwd();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    });

    try {
      process.chdir(tmpDir);
      const sessionDir = path.join(tmpDir, 'tokens', 'sess');
      fs.mkdirSync(path.join(sessionDir, 'Default'), { recursive: true });
      // lock órfão apontando para PID inexistente
      fs.symlinkSync('host-999999', path.join(sessionDir, 'SingletonLock'));

      const { client } = createMockWppClient();
      let stateCb: ((s: string) => void) | null = null;
      let loggedOut = false;
      const mockCreate = async () => ({
        ...client,
        onStateChange: (cb: (s: string) => void) => {
          stateCb = cb;
        },
        logout: async () => {
          loggedOut = true;
          return true;
        },
        close: async () => true,
      });

      const manager = new WhatsappSessionManager(system, mockCreate);
      assert.equal(manager.hasSavedSession('sess'), true);

      manager.startConnection('sess');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(manager.getStatus().state, 'connected');
      assert.equal(
        fs.existsSync(path.join(sessionDir, 'SingletonLock')),
        false
      );

      // Perda de conexão (conflito) derruba o provider
      stateCb!('CONFLICT');
      assert.equal(manager.getStatus().state, 'error');
      assert.equal(system.messageDispatcher.getProvider(), null);

      // Reconecta e faz logout completo
      manager.startConnection('sess');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(manager.getStatus().state, 'connected');
      const st = await manager.logout();
      assert.equal(loggedOut, true);
      assert.equal(st.state, 'disconnected');
      assert.equal(fs.existsSync(sessionDir), false);
    } finally {
      process.chdir(prevCwd);
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('carrega create() de dist/index.js via createRequire sem erro de require is not defined', () => {
    const distIndex = path.resolve(process.cwd(), 'dist/index.js');
    if (!fs.existsSync(distIndex)) {
      return;
    }

    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    });

    try {
      const manager = new WhatsappSessionManager(system);
      const createFn = manager.loadWppCreate();
      assert.equal(typeof createFn, 'function');
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('transita corretamente pelos estados connecting -> qr_ready -> connected -> disconnected', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    });

    try {
      const { client } = createMockWppClient();
      let resolveCreate!: (val: any) => void;
      let capturedOptions: any = null;

      const mockCreate = (opts: any) => {
        capturedOptions = opts;
        return new Promise((resolve) => {
          resolveCreate = resolve;
        });
      };

      const manager = new WhatsappSessionManager(system, mockCreate);
      const st1 = manager.startConnection('minha-sessao');
      assert.equal(st1.state, 'connecting');
      assert.equal(st1.sessionName, 'minha-sessao');

      // Aguarda microtask do launchSession
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(capturedOptions);

      // Simula QR Code gerado pelo WPPConnect
      capturedOptions.catchQR('iVBORw0KGgoAAAANSUhEUg==', 'ASCII_QR', 1);
      const stQr = manager.getStatus();
      assert.equal(stQr.state, 'qr_ready');
      assert.equal(stQr.attempts, 1);
      assert.equal(
        stQr.qrCodeBase64,
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
      );

      // Simula autenticação concluída
      resolveCreate({ ...client, close: async () => true });
      await new Promise((r) => setTimeout(r, 20));

      const stConnected = manager.getStatus();
      assert.equal(stConnected.state, 'connected');
      assert.equal(stConnected.connected, true);
      assert.equal(stConnected.qrCodeBase64, null);
      assert.ok(system.messageDispatcher.getProvider());

      // Desconectar
      const stDisc = await manager.disconnect();
      assert.equal(stDisc.state, 'disconnected');
      assert.equal(stDisc.connected, false);
      assert.equal(system.messageDispatcher.getProvider(), null);
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('8. Persistência do progresso das campanhas', () => {
  const CSV = [
    'firstname,lastname,phone,marketingNotificationsAcceptedAt',
    'P1,Teste,+5511955550001,"01.01.2025, 10:00"',
    'P2,Teste,+5511955550002,"01.01.2025, 10:00"',
  ].join('\n');

  it('mantém histórico e progresso após apagar todos os contatos', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0 },
    });
    try {
      const { client, sentTexts } = createMockWppClient();
      system.attachWhatsappClient(client);
      system.csvImportService.executeImport(CSV, 'p.csv');

      const camp = system.campaignService.createCampaign({
        name: 'Hist',
        message: 'Oi {first_name}',
      });
      system.messageQueue.enqueueCampaign(camp.id);
      await system.messageQueue.drainAll();
      assert.equal(sentTexts.length, 2);

      system.contactRepository.deleteAll();

      const after = system.campaignService.getCampaignWithStats(camp.id)!;
      assert.equal(after.status, 'completed');
      assert.equal(after.stats.total, 2);
      assert.equal(after.stats.sent, 2);

      const recipients = system.campaignService.listCampaignRecipients(camp.id);
      assert.equal(recipients.length, 2);
      assert.equal(recipients[0].full_name, 'P1 Teste');
      assert.equal(recipients[0].phone, '+5511955550001');
      assert.equal(
        system.campaignService.getDashboardMetrics().sentMessages,
        2
      );
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('não consome tentativas com WhatsApp desconectado e retoma ao reconectar', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0 },
    });
    try {
      system.csvImportService.executeImport(CSV, 'p.csv');
      const camp = system.campaignService.createCampaign({
        name: 'Espera',
        message: 'Oi',
      });
      system.messageQueue.enqueueCampaign(camp.id);

      // Sem provider: nada é processado
      assert.equal(await system.messageQueue.drainAll(), 0);
      let st = system.campaignService.getCampaignWithStats(camp.id)!;
      assert.equal(st.stats.queued, 2);
      assert.equal(st.stats.failed, 0);
      const attempts = system.dbManager
        .getConnection()
        .prepare('SELECT SUM(attempts) AS a FROM campaign_recipients')
        .get() as { a: number };
      assert.equal(Number(attempts.a), 0);

      // Reconecta: retoma de onde parou
      const { client, sentTexts } = createMockWppClient();
      system.attachWhatsappClient(client);
      await system.messageQueue.drainAll();
      st = system.campaignService.getCampaignWithStats(camp.id)!;
      assert.equal(sentTexts.length, 2);
      assert.equal(st.status, 'completed');
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('migra banco antigo preservando destinatários e recusa campanha sem destinatários', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { MIGRATIONS } = await import('../src/campaigns/database/migrations');
    const tmpDir = createTempDir();
    const dbPath = path.join(tmpDir, 'old.db');

    const raw = new DatabaseSync(dbPath);
    raw.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);'
    );
    raw.exec(MIGRATIONS[0].up);
    raw
      .prepare('INSERT INTO schema_migrations VALUES (1, ?, ?)')
      .run('initial', 'x');
    raw.exec(`
      INSERT INTO contacts (full_name, phone, marketing_consent_status, created_at, updated_at)
        VALUES ('Antigo', '+5511944440001', 'granted', 'x', 'x');
      INSERT INTO campaigns (name, message, status, created_at) VALUES ('Velha', 'm', 'completed', 'x');
      INSERT INTO campaign_recipients (campaign_id, contact_id, status, sent_at)
        VALUES (1, 1, 'sent', '2025-01-01T00:00:00Z');
    `);
    raw.close();

    const system = new CampaignSystem({
      dbPath,
      uploadsDir: path.join(tmpDir, 'uploads'),
    });
    try {
      const rec = system.campaignService.listCampaignRecipients(1);
      assert.equal(rec.length, 1);
      assert.equal(rec[0].status, 'sent');
      assert.equal(rec[0].full_name, 'Antigo');
      assert.equal(rec[0].phone, '+5511944440001');

      system.contactRepository.deleteAll();
      assert.equal(
        system.campaignService.getCampaignWithStats(1)!.stats.sent,
        1
      );

      assert.throws(
        () =>
          system.campaignService.createCampaign({
            name: 'Vazia',
            message: 'x',
          }),
        /Nenhum destinatário elegível/
      );
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('9. Todos contatos autorizados por padrão e Reaproveitamento de Campanhas', () => {
  it('permite envio para contatos sem coluna de marketing, mantendo bloqueio de opt-out/supressão', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0 },
    });

    try {
      const { client, sentTexts } = createMockWppClient();
      system.attachWhatsappClient(client);

      const csv = [
        'firstname,lastname,phone,marketingNotificationsAcceptedAt',
        'Maria,SemColuna,+5511933330001,',
        'Joao,ComOptOut,+5511933330002,',
        'Sem,Telefone,,',
      ].join('\n');
      system.csvImportService.executeImport(csv, 'todos.csv');

      // Joao responde SAIR -> continua bloqueado mesmo sem exigir consentimento prévio
      client.emitMessage({
        from: '5511933330002@c.us',
        body: 'SAIR',
        fromMe: false,
      });

      const camp = system.campaignService.createCampaign({
        name: 'Geral',
        message: 'Olá {first_name}',
      });
      assert.equal(camp.stats.total, 1);

      system.messageQueue.enqueueCampaign(camp.id);
      await system.messageQueue.drainAll();

      // João recebeu apenas a confirmação do bot de saída; Maria recebeu a campanha
      const campaignMsgs = sentTexts.filter((m) =>
        m.content.startsWith('Olá ')
      );
      assert.equal(campaignMsgs.length, 1);
      assert.equal(campaignMsgs[0].to, '5511933330001@c.us');

      const botReplies = sentTexts.filter((m) => m.to === '5511933330002@c.us');
      assert.equal(botReplies.length, 1);
      assert.match(botReplies[0].content, /removido/i);
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reaproveita e duplica campanha persistida com mídia, preservando histórico e suportando onlyNewContacts', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0 },
    });
    const server = new CampaignServer(system, { port: 0, host: '127.0.0.1' });

    try {
      const { url } = await server.start();
      const { client, sentImages } = createMockWppClient();
      system.attachWhatsappClient(client);

      system.csvImportService.executeImport(
        'firstname,phone\nA,+5511922220001\n',
        'lote1.csv'
      );

      const validPng = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      ]);
      const media = system.mediaManager.saveMedia(
        validPng,
        'promo.png',
        'image/png'
      );

      const original = system.campaignService.createCampaign({
        name: 'Promo Mensal',
        description: 'Campanha reutilizável',
        message: 'Oferta para {first_name}!',
        media_path: media.filePath,
      });

      system.messageQueue.enqueueCampaign(original.id);
      await system.messageQueue.drainAll();
      assert.equal(sentImages.length, 1);

      // GET /api/campaigns/:id retorna dados completos para reaproveitar no formulário
      const getRes = await fetch(`${url}/api/campaigns/${original.id}`);
      assert.equal(getRes.status, 200);
      const loaded = (await getRes.json()) as any;
      assert.equal(loaded.message, 'Oferta para {first_name}!');
      assert.equal(loaded.media_path, media.filePath);

      // Importa um contato novo e duplica via API apenas para contatos novos
      system.csvImportService.executeImport(
        'firstname,phone\nB,+5511922220002\n',
        'lote2.csv'
      );

      const dupNewRes = await fetch(
        `${url}/api/campaigns/${original.id}/duplicate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ onlyNewContacts: true }),
        }
      );
      assert.equal(dupNewRes.status, 201);
      const dupNew = (await dupNewRes.json()) as any;
      assert.equal(dupNew.name, 'Promo Mensal (cópia)');
      assert.equal(dupNew.media_path, media.filePath);
      assert.equal(dupNew.stats.total, 1);

      // Duplica para todos os contatos atuais
      const dupAllRes = await fetch(
        `${url}/api/campaigns/${original.id}/duplicate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Promo Mensal - Rodada 2' }),
        }
      );
      assert.equal(dupAllRes.status, 201);
      const dupAll = (await dupAllRes.json()) as any;
      assert.equal(dupAll.stats.total, 2);

      // Histórico da campanha original permanece intacto
      const origAfter = system.campaignService.getCampaignWithStats(
        original.id
      )!;
      assert.equal(origAfter.status, 'completed');
      assert.equal(origAfter.stats.sent, 1);
    } finally {
      await server.stop();
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('10. Controle de Taxa (Rate Limiting) e Envio em Lotes', () => {
  it('respeita limite por hora/dia, pausa automática entre lotes e persiste configurações no SQLite', async () => {
    const tmpDir = createTempDir();
    const dbPath = path.join(tmpDir, 'wppconnect.db');
    const uploadsDir = path.join(tmpDir, 'uploads');

    const sys1 = new CampaignSystem({
      dbPath,
      uploadsDir,
      queueOptions: {
        dispatchIntervalMs: 0,
        maxPerHour: 3,
        maxPerDay: 5,
        batchSize: 2,
        batchPauseMs: 60_000,
      },
    });

    try {
      const { client, sentTexts } = createMockWppClient();
      sys1.attachWhatsappClient(client);

      const csv = [
        'firstname,phone',
        'C1,+5511911110001',
        'C2,+5511911110002',
        'C3,+5511911110003',
        'C4,+5511911110004',
        'C5,+5511911110005',
      ].join('\n');
      sys1.csvImportService.executeImport(csv, 'lotes.csv');

      // Testar criação limitada a 4 destinatários (maxRecipients)
      const camp = sys1.campaignService.createCampaign({
        name: 'Campanha em Lotes',
        message: 'Olá {first_name}',
        maxRecipients: 4,
      });
      assert.equal(camp.stats.total, 4);

      sys1.messageQueue.enqueueCampaign(camp.id);

      // Processa 2 mensagens (tamanho do lote = 2) -> entra em pausa de lote
      const processedFirstBatch = await sys1.messageQueue.drainAll();
      assert.equal(processedFirstBatch, 2);
      assert.equal(sentTexts.length, 2);

      const pausedStatus = sys1.messageQueue.getRateLimitStatus();
      assert.equal(pausedStatus.throttled, true);
      assert.match(pausedStatus.throttleReason ?? '', /Pausa entre lotes/);
      assert.equal(pausedStatus.sentLastHour, 2);

      // Após passar a pausa do lote (+65s), permite enviar a 3ª mensagem, mas bloqueia na 4ª pelo limite/hora = 3
      const afterPauseMs = Date.now() + 65_000;
      const didThird = await sys1.messageQueue.processNext(afterPauseMs);
      assert.equal(didThird, true);
      assert.equal(sentTexts.length, 3);

      const didFourth = await sys1.messageQueue.processNext(
        afterPauseMs + 1000
      );
      assert.equal(didFourth, false);

      const hourCapStatus = sys1.messageQueue.getRateLimitStatus(
        afterPauseMs + 1000
      );
      assert.equal(hourCapStatus.throttled, true);
      assert.match(
        hourCapStatus.throttleReason ?? '',
        /Limite por hora atingido/
      );

      // A 4ª mensagem permanece em 'queued' com 0 tentativas (não queimada como erro)
      const campMid = sys1.campaignService.getCampaignWithStats(camp.id)!;
      assert.equal(campMid.status, 'running');
      assert.equal(campMid.stats.sent, 3);
      assert.equal(campMid.stats.queued, 1);
      assert.equal(campMid.stats.failed, 0);
    } finally {
      sys1.close();
    }

    // Reabre o banco para validar persistência em queue_settings e API HTTP
    const sys2 = new CampaignSystem({ dbPath, uploadsDir });
    const server = new CampaignServer(sys2, { port: 0, host: '127.0.0.1' });
    try {
      const { url } = await server.start();

      const getRes = await fetch(`${url}/api/queue/settings`);
      assert.equal(getRes.status, 200);
      const st = (await getRes.json()) as any;
      assert.equal(st.settings.maxPerHour, 3);
      assert.equal(st.settings.maxPerDay, 5);
      assert.equal(st.settings.batchSize, 2);
      assert.equal(st.settings.batchPauseMs, 60_000);

      // Atualiza via PUT /api/queue/settings
      const putRes = await fetch(`${url}/api/queue/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dispatchIntervalMs: 10000,
          maxPerHour: 40,
          maxPerDay: 200,
          batchSize: 20,
          batchPauseMs: 180000,
        }),
      });
      assert.equal(putRes.status, 200);
      const updated = (await putRes.json()) as any;
      assert.equal(updated.settings.dispatchIntervalMs, 10000);
      assert.equal(updated.settings.maxPerHour, 40);
      assert.equal(updated.settings.batchSize, 20);
    } finally {
      await server.stop();
      sys2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('11. Bot de Cancelamento (Opt-out/VOLTAR) e Exclusão de Campanhas', () => {
  it('responde automaticamente ao SAIR/VOLTAR, ignora grupos e persiste configurações', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0 },
    });
    const server = new CampaignServer(system, { port: 0, host: '127.0.0.1' });

    try {
      const { url } = await server.start();
      const { client, sentTexts } = createMockWppClient();
      system.attachWhatsappClient(client);

      system.csvImportService.executeImport(
        'firstname,lastname,phone\nLuciana,Mendes,+5511944441111\n',
        'bot.csv'
      );

      // Personalizar mensagem do bot via API
      const putBot = await fetch(`${url}/api/bot/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          optOutReply: 'Tudo certo, {first_name}! Você foi descadastrada.',
          allowResubscribe: true,
          resubscribeReply: 'Bem-vinda de volta, {first_name}!',
        }),
      });
      assert.equal(putBot.status, 200);

      // Ignora mensagem de grupo
      client.emitMessage({
        from: '120363000000@g.us',
        body: 'SAIR',
        fromMe: false,
        isGroupMsg: true,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sentTexts.length, 0);

      // Cliente manda SAIR -> bot responde com o nome dela e bloqueia
      client.emitMessage({
        from: '5511944441111@c.us',
        body: 'SAIR',
        fromMe: false,
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        system.complianceManager.isSuppressed('+5511944441111'),
        true
      );
      assert.equal(sentTexts.length, 1);
      assert.equal(
        sentTexts[0].content,
        'Tudo certo, Luciana! Você foi descadastrada.'
      );

      // Cliente manda VOLTAR -> bot reativa e confirma
      client.emitMessage({
        from: '5511944441111@c.us',
        body: 'VOLTAR',
        fromMe: false,
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        system.complianceManager.isSuppressed('+5511944441111'),
        false
      );
      assert.equal(sentTexts.length, 2);
      assert.equal(sentTexts[1].content, 'Bem-vinda de volta, Luciana!');

      // Desativar bot -> ainda suprime ao enviar PARAR, mas NÃO envia resposta
      system.complianceManager.updateBotSettings({ enabled: false });
      client.emitMessage({
        from: '5511944441111@c.us',
        body: 'PARAR',
        fromMe: false,
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        system.complianceManager.isSuppressed('+5511944441111'),
        true
      );
      assert.equal(sentTexts.length, 2);

      // Variações de escrita de saída e retorno
      for (const sample of [
        'sair',
        'Sair',
        'SAIR!!!',
        '"sair"',
        'saiiiir',
        'Olá, quero sair por favor',
        'não quero mais receber mensagens',
        'me tira da lista',
        'pode cancelar',
        'descadastrar',
        'pare de mandar',
      ]) {
        assert.ok(
          system.complianceManager.isOptOutMessage(sample),
          `deveria reconhecer opt-out em: ${sample}`
        );
      }

      for (const sample of [
        'voltar',
        'Voltar',
        'VOLTAR!',
        'voltarrrr',
        'Oi quero voltar',
        'pode reativar por favor',
        'voltar a receber ofertas',
        'me coloca de volta',
      ]) {
        assert.ok(
          system.complianceManager.isResubscribeMessage(sample),
          `deveria reconhecer retorno em: ${sample}`
        );
      }

      // Não deve dar falso positivo em conversas comuns
      assert.equal(
        system.complianceManager.isOptOutMessage(
          'Vou sair de casa agora e passo na loja às 14h'
        ),
        null
      );
      assert.equal(
        system.complianceManager.isResubscribeMessage(
          'Vou voltar na loja amanhã para ver os produtos'
        ),
        null
      );
    } finally {
      await server.stop();
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('apaga uma campanha individual e apaga todas as campanhas via API sem remover contatos', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
    });
    const server = new CampaignServer(system, { port: 0, host: '127.0.0.1' });

    try {
      const { url } = await server.start();
      system.csvImportService.executeImport(
        'firstname,phone\nAna,+5511988887777\n',
        'c.csv'
      );

      const c1 = system.campaignService.createCampaign({
        name: 'C1',
        message: 'M1',
      });
      system.campaignService.createCampaign({ name: 'C2', message: 'M2' });
      system.campaignService.createCampaign({ name: 'C3', message: 'M3' });

      // Apagar 1 campanha
      const delOne = await fetch(`${url}/api/campaigns/${c1.id}`, {
        method: 'DELETE',
      });
      assert.equal(delOne.status, 200);
      assert.equal(system.campaignService.listCampaigns().length, 2);

      // Apagar todas as campanhas restantes
      const delAll = await fetch(`${url}/api/campaigns`, { method: 'DELETE' });
      assert.equal(delAll.status, 200);
      const delData = (await delAll.json()) as any;
      assert.equal(delData.deleted, 2);
      assert.equal(system.campaignService.listCampaigns().length, 0);

      // Contatos preservados
      assert.equal(system.contactRepository.countStats().total, 1);

      // Modelo de exemplo Black Friday já vem salvo no SQLite e suporta CRUD via API
      const listTplRes = await fetch(`${url}/api/templates`);
      assert.equal(listTplRes.status, 200);
      const listTpl = (await listTplRes.json()) as any;
      assert.equal(listTpl.items.length, 1);
      assert.match(
        listTpl.items[0].message,
        /BLACK FRIDAY DA TRANSFORMAÇÃO DO SORRISO/
      );

      const addTplRes = await fetch(`${url}/api/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Modelo Extra',
          message: 'Oi {first_name}',
        }),
      });
      assert.equal(addTplRes.status, 201);
      const createdTpl = (await addTplRes.json()) as any;

      const delTplRes = await fetch(`${url}/api/templates/${createdTpl.id}`, {
        method: 'DELETE',
      });
      assert.equal(delTplRes.status, 200);
    } finally {
      await server.stop();
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolve @lid do WhatsApp e equivalência do 9º dígito para bloquear de verdade quem responde SAIR', async () => {
    const tmpDir = createTempDir();
    const system = new CampaignSystem({
      dbPath: path.join(tmpDir, 'wppconnect.db'),
      uploadsDir: path.join(tmpDir, 'uploads'),
      queueOptions: { dispatchIntervalMs: 0 },
    });

    try {
      const { client, sentTexts } = createMockWppClient();
      const lidMap: Record<string, string> = {
        '217376951898219@lid': '5511942724123@c.us',
        // Simula WhatsApp retornando número brasileiro sem o 9º dígito
        '158325379477537@lid': '551154914441@c.us',
      };
      const clientWithLid = {
        ...client,
        getPnLidEntry: async (phoneOrLid: string) => {
          const pn = lidMap[phoneOrLid];
          return pn ? { phoneNumber: { _serialized: pn, id: pn } } : null;
        },
      };

      // Pré-insere um LID legado na suppression_list para testar conversão automática ao conectar
      system.dbManager
        .getConnection()
        .prepare(
          'INSERT INTO suppression_list (phone, reason, created_at) VALUES (?, ?, ?)'
        )
        .run(
          '+158325379477537',
          'Solicitação de cancelamento via WhatsApp (SAIR)',
          new Date().toISOString()
        );

      system.csvImportService.executeImport(
        [
          'firstname,lastname,phone',
          'Fabiana,Bueno,+5511942724123',
          'Anderson,Silva,+5511954914441',
          'Cliente,Ativo,+5511999990000',
        ].join('\n'),
        'lid-test.csv'
      );

      // Conecta cliente: deve resolver automaticamente o LID legado +158325379477537 -> +5511954914441
      system.attachWhatsappClient(clientWithLid);
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        system.complianceManager.isSuppressed('+5511954914441'),
        true
      );
      assert.equal(
        system.complianceManager.isSuppressed('+158325379477537'),
        false
      );

      // Fabiana responde SAIR chegando como @lid
      client.emitMessage({
        from: '217376951898219@lid',
        body: 'SAIR',
        fromMe: false,
      });
      await new Promise((r) => setTimeout(r, 30));

      // Deve salvar o telefone real (+5511942724123) e bloquear na campanha
      assert.equal(
        system.complianceManager.isSuppressed('+5511942724123'),
        true
      );
      assert.equal(
        system.contactRepository.findByPhone('+5511942724123')
          ?.marketing_consent_status,
        'revoked'
      );

      // Bot respondeu no chat @lid de onde veio a mensagem
      assert.equal(sentTexts.length, 1);
      assert.equal(sentTexts[0].to, '217376951898219@lid');

      // Nova campanha deve incluir APENAS o Cliente Ativo (nem Fabiana nem Anderson!)
      const camp = system.campaignService.createCampaign({
        name: 'Campanha Pós-OptOut',
        message: 'Oferta para {first_name}',
      });
      assert.equal(camp.stats.total, 1);

      system.messageQueue.enqueueCampaign(camp.id);
      await system.messageQueue.drainAll();

      const campMsgs = sentTexts.filter((m) =>
        m.content.startsWith('Oferta para')
      );
      assert.equal(campMsgs.length, 1);
      assert.equal(campMsgs[0].to, '5511999990000@c.us');
    } finally {
      system.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
