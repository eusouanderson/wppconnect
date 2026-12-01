# Sistema de Campanhas WhatsApp com Importação CSV

Módulo integrado ao WPPConnect para importação inteligente de contatos via CSV, persistência local em SQLite (`wppconnect.db`), gestão de consentimento/opt-out, criação de campanhas com texto e mídia, fila persistente e dashboard web.

## Arquitetura Modular (`src/campaigns/`)

- `database/DatabaseManager.ts` e `database/migrations.ts`: conexão SQLite via `node:sqlite` (`wppconnect.db`), transações ACID e migrations versionadas (`contacts`, `campaigns`, `campaign_recipients`, `import_history`, `suppression_list`, `audit_logs`).
- `services/CsvParserService.ts`: parser RFC 4180 com detecção automática de delimitador (`,` ou `;`), suporte a UTF-8 com/sem BOM, acentuação, campos entre aspas e quebras de linha.
- `services/ContactNormalizer.ts`: normalização E.164 de telefones brasileiros sem inventar dígitos ausentes, preservação de números internacionais, detecção de fixos/incompletos, limpeza de nomes preservando acentos/grafia, validação de e-mails e normalização de datas (BR e ISO).
- `services/ContactDeduplicationService.ts`: deduplicação por prioridade (1. telefone normalizado, 2. e-mail normalizado sem telefone, 3. sugestão de revisão por nome) com merge seguro sem sobrescrever dados válidos com vazios.
- `services/CsvImportService.ts`: pipeline completo de pré-visualização, importação transacional, histórico e exportação de rejeitados em CSV.
- `services/ConsentManager.ts` e `services/ComplianceManager.ts`: validação rigorosa de `marketingNotificationsAcceptedAt` (nunca usando `privacyPolicyAcceptedAt` como marketing), lista de supressão e processamento automático de `SAIR`, `PARAR` e `CANCELAR`.
- `services/MediaManager.ts`: armazenamento em `uploads/campaigns/` com validação de extensão, MIME type, tamanho e integridade binária (JPG, JPEG, PNG, WEBP, MP4, PDF).
- `services/CampaignService.ts`: criação de campanhas, renderização de variáveis (`{first_name}`, `{last_name}`, `{full_name}`), pré-visualização e métricas do dashboard.
- `services/MessageDispatcher.ts`: envio via `WppConnectMessageProvider` (usando `sendText`, `sendImage`, `sendFile` do `Whatsapp`) e adapter preparado para `WhatsAppCloudApiProvider`.
- `services/MessageQueue.ts` e `services/CampaignScheduler.ts`: fila persistente em SQLite com recuperação após reinicialização, controle de concorrência, pausa/retomada/cancelamento, retentativas limitadas e agendamento.
- `server/CampaignServer.ts` e `ui/index.html`: API REST + painel web responsivo com **Dashboard**, **Importar Contatos** (8 etapas), **Campanhas** e **Contatos & Supressão**.

## Como Executar

### 1. Subir o Painel Web e API REST

```bash
npm run campaigns:server
```

Acesse `http://127.0.0.1:3333`.

### 2. Conectar com uma Sessão WPPConnect Ativa (Programaticamente)

```ts
import { create, campaigns, CampaignServer } from '@wppconnect-team/wppconnect';

const system = new campaigns.CampaignSystem();
const client = await create({ session: 'campanhas' });

system.attachWhatsappClient(client);
system.startBackgroundWorkers();

const server = new CampaignServer(system, { port: 3333 });
await server.start();
```

### 3. Executar os Testes Automatizados

```bash
npm run test:campaigns
```
