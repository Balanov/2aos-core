/* Тесты Telegram-панели: команды, кнопки согласования, доступ по ID. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';

const CHAT = '424242';

function botFixture(t) {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(resolve(root, 'knowledge'), { recursive: true });
  writeFileSync(resolve(root, 'knowledge', 'company.md'), '# Услуги\nПодбор автомобиля под ключ, от 30 000 рублей. Напишите в Telegram.', 'utf8');
  const config = createConfig({
    dataDir: resolve(root, 'data'),
    masterKey: Buffer.alloc(32, 13).toString('base64'),
    adminKey: 'test-key', logLevel: 'silent',
    youtube: { knowledgeDir: resolve(root, 'knowledge'), leadsFile: resolve(root, 'leads.md'), quotaLimit: 10000, botEnabled: false },
  });
  const runtime = createRuntime(config);
  t.after(async () => {
    await runtime.orchestrator.shutdown();
    if (runtime.server.listening) await new Promise((done) => runtime.server.close(done));
    runtime.store.close();
    rmSync(root, { recursive: true, force: true });
  });
  runtime.dispatcher.upsertIntegration({
    tenantId: 'tenant_default', kind: 'youtube', name: 'youtube',
    config: { mock: true, channelId: 'UC_mock_channel_1', channelName: 'Автор канала', videoIds: ['vid_auto_1'] },
    actor: 'user_admin',
  });
  runtime.dispatcher.upsertIntegration({ tenantId: 'tenant_default', kind: 'memory', name: 'telegram', config: { chatId: CHAT }, actor: 'user_admin' });
  return { runtime, root, leadsFile: resolve(root, 'leads.md') };
}

function stubModel() {
  return {
    async health() { return { enabled: true, available: true, name: 'stub' }; },
    async resolve() { return { enabled: true, name: 'stub', models: ['stub'] }; },
    async complete({ prompt }) {
      if (String(prompt).includes('Определи тип комментария')) return { type: 'opinion', reason: 'заглушка' };
      return { reply: 'Подбор от 30 000 рублей, напишите в Telegram.', sources: ['company.md'], needsHuman: false };
    },
  };
}

async function draftOnce(runtime, leadsFile) {
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  const context = {
    tenantId: 'tenant_default', actor: 'test', model: stubModel(), knowledge: runtime.knowledge,
    store: runtime.store, jobId: null, director: runtime.director,
    orchestrator: runtime.orchestrator, dispatcher: runtime.dispatcher, youtube: runtime.youtube, leadsFile,
  };
  await youtubeComments({ maxVideos: 1, maxComments: 3 }, context);
  const approval = runtime.store.get("SELECT * FROM approvals WHERE action='youtube.comment.insert' AND status='pending' LIMIT 1");
  return approval ? runtime.store.get('SELECT * FROM approvals WHERE id=?', approval.id) : null;
}

test('кнопка «Опубликовать» публикует черновик от имени канала', async (t) => {
  const { runtime, leadsFile } = botFixture(t);
  runtime.youtube.settings('tenant_default').settings.setMode('draft');
  const approval = await draftOnce(runtime, leadsFile);
  assert.ok(approval, 'черновик не подготовлен');
  const digest = approval.payload_digest;

  const bot = runtime.telegramBot;
  await bot.handleCallback({
    id: 'cb1',
    from: { id: CHAT },
    data: 'yt:approve:' + approval.id + ':' + digest,
    message: { chat: { id: CHAT } },
  });

  const sent = runtime.store.get("SELECT * FROM outbox WHERE operation='youtube.comment.insert' AND status='sent'");
  assert.ok(sent, 'ответ не опубликован после нажатия кнопки');
  const receipt = JSON.parse(sent.provider_receipt_json);
  assert.equal(receipt.accepted, true);
  assert.ok(receipt.commentId, 'нет идентификатора ответа в YouTube');
  assert.equal(runtime.store.get('SELECT status FROM approvals WHERE id=?', approval.id).status, 'consumed');
});

test('кнопка «Отклонить» закрывает черновик без публикации', async (t) => {
  const { runtime, leadsFile } = botFixture(t);
  runtime.youtube.settings('tenant_default').settings.setMode('draft');
  const approval = await draftOnce(runtime, leadsFile);
  const bot = runtime.telegramBot;
  await bot.handleCallback({
    id: 'cb2',
    from: { id: CHAT },
    data: 'yt:reject:' + approval.id,
    message: { chat: { id: CHAT } },
  });
  assert.equal(runtime.store.get('SELECT status FROM approvals WHERE id=?', approval.id).status, 'rejected');
  assert.equal(runtime.store.get("SELECT COUNT(*) count FROM outbox WHERE operation='youtube.comment.insert' AND status='sent'").count, 0);
});

test('команда /mode переключает режим без перезапуска', async (t) => {
  const { runtime } = botFixture(t);
  const bot = runtime.telegramBot;
  await bot.handleMessage({ from: { id: CHAT }, chat: { id: CHAT }, text: '/mode auto' });
  assert.equal(runtime.youtube.settings('tenant_default').settings.mode(), 'auto');
  await bot.handleMessage({ from: { id: CHAT }, chat: { id: CHAT }, text: '/mode pause' });
  assert.equal(runtime.youtube.settings('tenant_default').settings.mode(), 'pause');
});

test('команда /report отдаёт отчёт с лидами и остатком квоты', async (t) => {
  const { runtime, leadsFile } = botFixture(t);
  runtime.youtube.settings('tenant_default').settings.setMode('draft');
  await draftOnce(runtime, leadsFile);
  const bot = runtime.telegramBot;
  await bot.handleMessage({ from: { id: CHAT }, chat: { id: CHAT }, text: '/report' });
  const messages = runtime.store.all("SELECT payload_json FROM outbox WHERE operation='message.send'").map((row) => JSON.parse(row.payload_json).text);
  const report = messages.find((text) => text.includes('Отчёт за сутки'));
  assert.ok(report, 'отчёт не отправлен');
  assert.ok(report.includes('Квота'));
});

test('чужой Telegram ID не может управлять агентом', async (t) => {
  const { runtime } = botFixture(t);
  const bot = runtime.telegramBot;
  await bot.handleMessage({ from: { id: '999999' }, chat: { id: '999999' }, text: '/mode auto' });
  assert.notEqual(runtime.youtube.settings('tenant_default').settings.mode(), 'auto');
});

test('правка черновика создаёт новое согласование', async (t) => {
  const { runtime, leadsFile } = botFixture(t);
  runtime.youtube.settings('tenant_default').settings.setMode('draft');
  const approval = await draftOnce(runtime, leadsFile);
  const bot = runtime.telegramBot;
  await bot.handleCallback({
    id: 'cb3',
    from: { id: CHAT },
    data: 'yt:edit:' + approval.id,
    message: { chat: { id: CHAT } },
  });
  await bot.handleMessage({ from: { id: CHAT }, chat: { id: CHAT }, text: 'Новый текст ответа: уточните бюджет.' });
  const fresh = runtime.store.get("SELECT * FROM approvals WHERE action='youtube.comment.insert' AND status='pending' AND id<>? LIMIT 1", approval.id);
  assert.ok(fresh, 'новое согласование не создано');
  const payload = JSON.parse(fresh.payload_json);
  assert.equal(payload.effect.payload.textOriginal, 'Новый текст ответа: уточните бюджет.');
});
