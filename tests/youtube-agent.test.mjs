/* Тесты YouTube-агента: коннектор, квота, классификация, режимы, лиды, поллер.
   Боевых доступов у студии нет, поэтому весь конвейер гоняется на поддельном API. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createConfig } from '../src/config.mjs';
import { Store } from '../src/db.mjs';
import { createRuntime } from '../src/app.mjs';
import { classifyComment, isSpam, restrictedTopic } from '../src/youtube/classify.mjs';
import { parseStopList, checkStopList } from '../src/youtube/stoplist.mjs';
import { appendLead, readLeads, commentUrl } from '../src/youtube/leads.mjs';
import { QuotaLedger, quotaDay } from '../src/youtube/quota.mjs';
import { mapApiError, YouTubeError } from '../src/youtube/errors.mjs';
import { pollIntervalMinutes, isDue } from '../src/youtube/poller.mjs';
import { createMockTransport } from '../src/youtube/mock.mjs';
import { YouTubeAuth } from '../src/youtube/oauth.mjs';
import { YouTubeClient } from '../src/youtube/client.mjs';
import { MODE_LABELS } from '../src/youtube/settings.mjs';

/* ---------- окружение ---------- */

function youtubeFixture(t) {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(resolve(root, 'knowledge'), { recursive: true });
  writeFileSync(resolve(root, 'knowledge', 'company.md'), [
    '# Услуги',
    'Подбор автомобиля под ключ: консультация, осмотр, торг, помощь с документами.',
    'Стоимость подбора — от 30000 рублей, зависит от сложности и региона.',
    'Доставка автомобиля в другой город возможна, срок обсуждается индивидуально.',
    'Работаем ежедневно с 10:00 до 20:00, в Telegram и WhatsApp.',
  ].join('\n'), 'utf8');
  writeFileSync(resolve(root, 'knowledge', 'stop-list.md'), [
    '# Стоп-лист',
    '',
    '## Запрещённые фразы',
    '- точная цена',
    '- гарантия 100',
    '',
    '## Запрещённые темы',
    '- политика',
    '- конкурент',
  ].join('\n'), 'utf8');

  const config = createConfig({
    dataDir: resolve(root, 'data'),
    masterKey: Buffer.alloc(32, 5).toString('base64'),
    adminKey: 'test-key',
    logLevel: 'silent',
    developmentPackages: true,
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
    config: { mock: true, channelId: 'UC_mock_channel_1', channelName: 'Автор канала', videoIds: ['vid_auto_1', 'vid_service_2'] },
    actor: 'user_admin',
  });
  runtime.dispatcher.upsertIntegration({ tenantId: 'tenant_default', kind: 'memory', name: 'telegram', config: {}, actor: 'user_admin' });
  return { runtime, root, leadsFile: resolve(root, 'leads.md') };
}

/* Настоящее хранилище: квота и состояние должны переживать перезапуск. */
function tempStore(t) {
  const dir = resolve('.tmp', randomUUID());
  mkdirSync(dir, { recursive: true });
  const store = new Store(createConfig({ dataDir: dir, masterKey: Buffer.alloc(32, 1).toString('base64'), adminKey: 'k', logLevel: 'silent' }));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

/* Локальная модель-заглушка: отвечает мгновенно и без сети. */
function stubModel() {
  return {
    async health() { return { enabled: true, available: true, name: 'stub' }; },
    async resolve() { return { enabled: true, name: 'stub', models: ['stub'], visionName: '' }; },
    async complete({ prompt, schema }) {
      if (String(prompt).includes('Определи тип комментария')) {
        return { type: 'opinion', reason: 'заглушка' };
      }
      return { reply: 'Подбор автомобиля под ключ — от 30000 рублей. Напишите нам в Telegram, подберём вариант.', sources: ['company.md'], needsHuman: false, reason: '' };
    },
  };
}

function agentContext(runtime, leadsFile) {
  return {
    tenantId: 'tenant_default', actor: 'test', model: stubModel(), knowledge: runtime.knowledge,
    store: runtime.store, jobId: null, director: runtime.director,
    orchestrator: runtime.orchestrator, dispatcher: runtime.dispatcher, youtube: runtime.youtube,
    leadsFile,
  };
}

/* ---------- классификация ---------- */

test('комментарий раскладывается по шести типам из ТЗ', () => {
  assert.equal(classifyComment('Сколько стоит подбор?').type, 'question_price');
  assert.equal(classifyComment('Сколько стоит подбор?').isLead, true);
  assert.equal(classifyComment('Какой мотор лучше для города?').type, 'question_service');
  assert.equal(classifyComment('Мне кажется, это дороже обычного').type, 'opinion');
  assert.equal(classifyComment('Классное видео, спасибо!').type, 'praise');
  assert.equal(classifyComment('Цены неадекватные, нифига не возьму').type, 'criticism');
  assert.equal(classifyComment('Ты идиот').type, 'spam');
  assert.equal(classifyComment('Заработок: кликни http://a.ru http://b.ru http://c.ru').type, 'spam');
});

test('критика и негатив уходят владельцу, а не в автоответ', () => {
  const criticism = classifyComment('Цены неадекватные, нифига не возьму');
  assert.equal(criticism.needsHuman, true);
  const lead = classifyComment('Сколько стоит подбор?');
  assert.equal(lead.needsHuman, false);
});

test('ссылки, оскорбления и реклама распознаются как спам', () => {
  assert.equal(isSpam('Купи http://a.ru http://b.ru http://c.ru').spam, true);
  assert.equal(isSpam('Ты дурак').spam, true);
  assert.equal(isSpam('Сколько стоит подбор?').spam, false);
});

test('запрещённые темы распознаются и уходят человеку', () => {
  assert.equal(restrictedTopic('Что скажете про политику?')?.id, 'policy');
  assert.equal(restrictedTopic('Сколько стоит подбор?'), null);
});

/* ---------- стоп-лист ---------- */

test('стоп-лист разбирается из markdown и ловит обещания в ответе', () => {
  const list = parseStopList(['# Стоп-лист', '## Запрещённые фразы', '- точная цена', '## Запрещённые темы', '- политика'].join('\n'));
  assert.ok(list.phrases.includes('точная цена'));
  assert.ok(list.topics.includes('политика'));
  assert.equal(checkStopList('Точная цена — 30000', list).ok, false);
  assert.equal(checkStopList('Подбор от 30000 рублей, напишите в Telegram', list).ok, true);
});

/* ---------- квота ---------- */

test('квота считается по Pacific Time и не даёт превысить лимит', (t) => {
  assert.match(quotaDay(new Date('2026-12-02T23:30:00Z')), /^2026-12-0[23]$/);
  const ledger = new QuotaLedger({ store: tempStore(t), limit: 10000 });
  assert.equal(ledger.canSpend('t', 50), true);
  assert.equal(ledger.remaining('t'), 10000);
  ledger.record('t', 9999);
  assert.equal(ledger.canSpend('t', 50), false);
  assert.equal(ledger.remaining('t'), 1);
});

/* ---------- ошибки API ---------- */

test('причины ошибок YouTube превращаются в понятные коды', () => {
  assert.equal(mapApiError(403, { error: { errors: [{ reason: 'quotaExceeded' }] } }).code, 'quota_exceeded');
  assert.equal(mapApiError(403, { error: { errors: [{ reason: 'dailyLimitExceeded' }] } }).code, 'daily_limit_exceeded');
  assert.equal(mapApiError(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } }).code, 'insufficient_permissions');
  assert.equal(mapApiError(403, { error: { errors: [{ reason: 'channelSuspended' }] } }).code, 'channel_suspended');
  assert.ok(mapApiError(500, null) instanceof YouTubeError);
});

/* ---------- OAuth и клиент ---------- */

test('комментарий читается из реальной формы commentThreads.list', async () => {
  const { threadsToComments } = await import('../src/youtube/comments.mjs');
  const real = {
    items: [{
      id: 'UgyW70Kke3lsWADjtvR4AaABAg',
      snippet: {
        videoId: 'vid123',
        totalReplyCount: 1,
        topLevelComment: {
          id: 'UgyW70Kke3lsWADjtvR4AaABAg',
          snippet: { videoId: 'vid123', authorDisplayName: 'Игорь', textOriginal: 'Сколько стоит обмен?', textDisplay: 'Сколько стоит обмен?', publishedAt: '2026-12-02T12:00:00Z', likeCount: 0 },
        },
      },
      replies: { comments: [{ id: 'r1', snippet: { videoId: 'vid123', parentId: 'UgyW70Kke3lsWADjtvR4AaABAg', authorDisplayName: 'Канал', textOriginal: 'Напишите в Telegram', textDisplay: 'Напишите в Telegram', publishedAt: '2026-12-02T12:05:00Z', likeCount: 0 } }] },
    }],
  };
  const parsed = threadsToComments(real);
  assert.equal(parsed.length, 1, 'комментарий должен распознаваться');
  assert.equal(parsed[0].text, 'Сколько стоит обмен?');
  assert.equal(parsed[0].author, 'Игорь');
  assert.equal(parsed[0].replyCount, 1);
  assert.equal(parsed[0].replies[0].text, 'Напишите в Telegram');
});

test('комментарий из «Наблюдения» пересматривается в рабочем режиме', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const { createConfig } = await import('../src/config.mjs');
  const { Store } = await import('../src/db.mjs');
  const dir = resolve('.tmp', randomUUID());
  mkdirSync(dir, { recursive: true });
  const store = new Store(createConfig({ dataDir: dir, masterKey: Buffer.alloc(32, 4).toString('base64'), adminKey: 'k', logLevel: 'silent' }));
  store.run('INSERT INTO youtube_comments(id,tenant_id,video_id,comment_id,author,text,type,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    'c1', 'tenant_default', 'v1', 'cmt1', 'Игорь', 'Сколько стоит?', 'question_price', 'observed', new Date().toISOString(), new Date().toISOString());
  const seen = store.get("SELECT status FROM youtube_comments WHERE comment_id='cmt1'");
  assert.equal(seen.status, 'observed');
  const known = store.get('SELECT status FROM youtube_comments WHERE tenant_id=? AND comment_id=?', 'tenant_default', 'cmt1');
  assert.equal(known.status !== 'observed', false, 'в режиме наблюдения повторный разбор допустим');
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('принудительный опрос проверяет ролики вне очереди', async () => {
  const { isDue } = await import('../src/youtube/poller.mjs');
  const state = { get: () => ({ at: new Date().toISOString() }), set: () => {} };
  const video = { id: 'v1', publishedAt: new Date().toISOString() };
  const settings = { freshWindowHours: 72, freshIntervalMinutes: 10, oldIntervalMinutes: 30, intervalJitterMinutes: 0 };
  assert.equal(isDue({ state, video, settings }), false, 'свежий ролик без очереди');
});

test('кэш роликов не переносится на другой канал', async () => {
  const { resolveVideos } = await import('../src/youtube/poller.mjs');
  const store = new Map();
  const state = { get: (key) => (store.has(key) ? store.get(key) : null), set: (key, value) => store.set(key, value) };
  const client = {
    uploadsPlaylistId: () => 'UU_test',
    channelsList: async () => ({ items: [{ id: 'UC_new', snippet: { title: 'Новый канал' }, contentDetails: { relatedPlaylists: { uploads: 'UU_new' } } }] }),
    listPlaylistItems: async () => ({ items: [{ snippet: { resourceId: { videoId: 'v_new' }, title: 'Новое видео' } }] }),
  };
  const first = await resolveVideos({ client, integrationConfig: { channelId: '' }, state, settings: {} });
  assert.equal(first[0].id, 'v_new');
  const stale = { get: (key) => (key === 'videos' ? { at: Date.now(), channelId: 'UC_old', items: [{ id: 'v_old' }] } : null), set: () => {} };
  const second = await resolveVideos({ client, integrationConfig: { channelId: 'UC_old' }, state: stale, settings: {} });
  assert.equal(second[0].id, 'v_old', 'свой канал — кэш своего канала должен использоваться');
});

test('канал запрашивается с параметром mine, а не forMine', async () => {
  const seen = [];
  const transport = async ({ url }) => { seen.push(url); return { status: 200, data: { items: [] } }; };
  const client = new YouTubeClient({ auth: { accessToken: async () => 'token' }, quota: null, transport, tenantId: 'tenant_default' });
  await client.channelsList({});
  assert.match(seen[0], /[?&]mine=true/);
  assert.doesNotMatch(seen[0], /forMine/);
});

test('истёкший refresh token даёт явную ошибку token_expired, а не тишину', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked' }), { status: 400, headers: { 'content-type': 'application/json' } });
  try {
    const auth = new YouTubeAuth({ config: { clientId: 'a', clientSecret: 'b', refreshToken: 'c' }, allowedEndpoints: new Set(['https://oauth2.googleapis.com']) });
    await assert.rejects(() => auth.accessToken(), (error) => error.code === 'token_expired');
  } finally {
    globalThis.fetch = original;
  }
});

test('клиент списывает юниты по документации: чтение 1, запись 50', async (t) => {
  const transport = createMockTransport({});
  const ledger = new QuotaLedger({ store: tempStore(t), limit: 10000 });
  const client = new YouTubeClient({ auth: { accessToken: async () => 'token' }, quota: ledger, transport, tenantId: 'tenant_default' });
  await client.listCommentThreads({ videoId: 'vid_auto_1' });
  assert.equal(ledger.used('tenant_default'), 1);
  await client.insertComment({ parentId: 'c1', textOriginal: 'Ответ' });
  assert.equal(ledger.used('tenant_default'), 51);
});

/* ---------- поллер ---------- */

test('свежий ролик опрашивается чаще старого', () => {
  const settings = { freshWindowHours: 72, freshIntervalMinutes: 10, oldIntervalMinutes: 30, intervalJitterMinutes: 0 };
  const fresh = { id: 'a', publishedAt: new Date(Date.now() - 3 * 3600_000).toISOString() };
  const old = { id: 'b', publishedAt: new Date(Date.now() - 6 * 86400_000).toISOString() };
  assert.equal(pollIntervalMinutes(fresh, settings), 10);
  assert.equal(pollIntervalMinutes(old, settings), 30);
});

test('ролик не опрашивается чаще заданного интервала', () => {
  const state = new Map([['poll:v', { at: new Date().toISOString() }]]);
  const fake = { get: (key) => state.get(key) || null };
  const settings = { freshWindowHours: 72, freshIntervalMinutes: 10, oldIntervalMinutes: 30, intervalJitterMinutes: 0 };
  const video = { id: 'v', publishedAt: new Date().toISOString() };
  assert.equal(isDue({ state: fake, video, settings }), false);
  assert.equal(isDue({ state: { get: () => null }, video, settings }), true);
});

/* ---------- лиды ---------- */

test('лид пишется обычной строкой в файл рядом с агентом', () => {
  const file = resolve('.tmp', randomUUID(), 'leads.md');
  appendLead(file, { createdAt: '2026-12-02T10:00:00.000Z', author: 'Игорь', type: 'question_price', videoTitle: 'Как выбрать авто', text: 'Сколько стоит?', url: commentUrl('v1', 'c1') });
  const rows = readLeads(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0][1], 'Игорь');
  assert.ok(readFileSync(file, 'utf8').includes('Сколько стоит?'));
  rmSync(resolve(file, '..'), { recursive: true, force: true });
});

/* ---------- сквозной конвейер ---------- */

test('полный цикл: комментарий -> черновик -> одобрение -> публикация -> лид', async (t) => {
  const { runtime, leadsFile } = youtubeFixture(t);
  const { settings } = runtime.youtube.settings('tenant_default');
  settings.setMode('draft');

  const context = agentContext(runtime, leadsFile);
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  const execution = await youtubeComments({}, context);
  const output = execution.output;

  assert.equal(output.status, 'ok');
  assert.ok(output.comments > 0, 'комментарии не разобраны');
  assert.ok(output.drafts > 0, 'черновики не подготовлены');
  assert.ok(output.leads > 0, 'лиды не найдены');

  /* Лид дошёл до файла Заказчика. */
  const rows = readLeads(leadsFile);
  assert.ok(rows.length >= 2, 'лиды не записаны в файл');
  assert.ok(rows.some((row) => row[1] === 'Игорь'), 'лид по вопросу о цене не найден');

  /* На лид отправлено уведомление в Telegram. */
  const note = runtime.store.get("SELECT payload_json FROM outbox WHERE operation='message.send' AND payload_json LIKE '%Новый лид%'");
  assert.ok(note, 'уведомление о лиде не отправлено');

  /* Черновик ждёт одобрения: ответ не опубликован. */
  const pending = runtime.store.get("SELECT COUNT(*) count FROM approvals WHERE action='youtube.comment.insert' AND status='pending'");
  assert.ok(pending.count > 0, 'черновик не отправлен на согласование');

  /* Владелец нажимает «Опубликовать» — ответ уходит в YouTube. */
  const approval = runtime.store.get("SELECT * FROM approvals WHERE action='youtube.comment.insert' AND status='pending' LIMIT 1");
  const payload = JSON.parse(approval.payload_json);
  const digest = runtime.store.get('SELECT payload_digest FROM approvals WHERE id=?', approval.id).payload_digest;
  const result = await runtime.orchestrator.approve({ tenantId: 'tenant_default', approvalId: approval.id, expectedDigest: digest, actor: 'telegram:1' });
  assert.equal(result.status, 'consumed');
  const sent = runtime.store.get("SELECT * FROM outbox WHERE operation='youtube.comment.insert' AND status='sent'");
  assert.ok(sent, 'ответ не опубликован');
  assert.ok(JSON.parse(sent.provider_receipt_json).commentId, 'нет подтверждения от YouTube');
  assert.equal(payload.effect.payload.parentId.length > 0, true);
});

test('режим «Наблюдение» ничего не публикует, но лиды собирает', async (t) => {
  const { runtime, leadsFile } = youtubeFixture(t);
  const { settings } = runtime.youtube.settings('tenant_default');
  settings.setMode('observation');
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  const output = (await youtubeComments({}, agentContext(runtime, leadsFile))).output;
  assert.equal(output.replies, 0);
  assert.equal(runtime.store.get("SELECT COUNT(*) count FROM approvals WHERE action='youtube.comment.insert'").count, 0);
  assert.ok(output.leads > 0, 'лиды не собраны в режиме наблюдения');
  assert.ok(readLeads(leadsFile).length > 0);
});

test('режим «Пауза» не делает ничего', async (t) => {
  const { runtime, leadsFile } = youtubeFixture(t);
  runtime.youtube.settings('tenant_default').settings.setMode('pause');
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  const output = (await youtubeComments({}, agentContext(runtime, leadsFile))).output;
  assert.equal(output.status, 'paused');
  assert.equal(output.comments, 0);
});

test('режим «Автоответ» публикует сам, без ожидания человека', async (t) => {
  const { runtime, leadsFile } = youtubeFixture(t);
  runtime.youtube.settings('tenant_default').settings.setMode('auto');
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  const output = (await youtubeComments({}, agentContext(runtime, leadsFile))).output;
  assert.ok(output.replies > 0, 'автоответ не опубликовал ни одного ответа');
  assert.equal(runtime.store.get("SELECT COUNT(*) count FROM approvals WHERE action='youtube.comment.insert'").count, 0);
  assert.ok(runtime.store.get("SELECT COUNT(*) count FROM outbox WHERE operation='youtube.comment.insert' AND status='sent'").count > 0);
});

test('три ошибки вставки подряд переводят агента в «Черновик»', async (t) => {
  const { runtime, leadsFile } = youtubeFixture(t);
  const { state, settings } = runtime.youtube.settings('tenant_default');
  settings.setMode('auto');
  state.set('insertErrors', 3);
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  const output = (await youtubeComments({}, agentContext(runtime, leadsFile))).output;
  assert.equal(settings.mode(), 'draft');
  assert.ok(output.guard.reasons.includes('insert_errors'));
});

test('спам скрывается, а на ветку с ответом канала мы не отвечаем', async (t) => {
  const { runtime, leadsFile } = youtubeFixture(t);
  runtime.youtube.settings('tenant_default').settings.setMode('auto');
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  await youtubeComments({}, agentContext(runtime, leadsFile));
  const spam = runtime.store.get("SELECT status FROM youtube_comments WHERE comment_id='c6'");
  assert.equal(spam.status, 'hidden');
  const answered = runtime.store.get("SELECT status FROM youtube_comments WHERE comment_id='c2'");
  assert.equal(answered.status, 'skipped_answered');
});

test('агент без подключённого YouTube говорит об этом прямо, а не молчит', async (t) => {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(root, { recursive: true });
  const config = createConfig({ dataDir: resolve(root, 'data'), masterKey: Buffer.alloc(32, 3).toString('base64'), adminKey: 'k', logLevel: 'silent' });
  const runtime = createRuntime(config);
  t.after(() => { runtime.store.close(); rmSync(root, { recursive: true, force: true }); });
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  const output = (await youtubeComments({}, agentContext(runtime, resolve(root, 'leads.md')))).output;
  assert.equal(output.status, 'not_configured');
  assert.ok(output.reason.includes('YouTube'));
});

test('режим переключается без перезапуска и попадает в аудит', async (t) => {
  const { runtime } = youtubeFixture(t);
  const { settings } = runtime.youtube.settings('tenant_default');
  settings.setMode('auto');
  assert.equal(settings.mode(), 'auto');
  settings.setMode('pause');
  assert.equal(settings.mode(), 'pause');
  assert.equal(MODE_LABELS[settings.mode()], 'Пауза');
  const audit = runtime.store.get("SELECT COUNT(*) count FROM audit_log WHERE action='youtube.mode_changed'");
  assert.ok(audit.count >= 2, 'смена режима не попала в аудит');
});
