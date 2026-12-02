/* Тесты агента приёма заявок с сайта.

   Сценарий клиента: форма на сайте -> уточняющий вопрос -> заявка у менеджера в Telegram.
   Боевых доступов у студии нет, поэтому Telegram проверяется через коннектор memory. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { runAgent } from '../src/agents/index.mjs';
import { collectSlots, clarificationQuestion, extractContact, extractQuantity, detectSpam, missingSlots } from '../src/siterequests/slots.mjs';
import { readRequests } from '../src/siterequests/handoff.mjs';
import { startApi } from './helpers.mjs';

/* ---------- окружение ---------- */

function siteFixture(t, options = {}) {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(root, { recursive: true });
  const requestsFile = resolve(root, 'requests.md');
  const config = createConfig({
    dataDir: resolve(root, 'data'),
    masterKey: Buffer.alloc(32, 6).toString('base64'),
    adminKey: 'test-key',
    logLevel: 'silent',
    siteRequests: { requestsFile, maxClarificationRounds: 3, dailyLimit: 60, sessionTtlHours: 24, ...options },
  });
  const runtime = createRuntime(config);
  t.after(async () => {
    await runtime.orchestrator.shutdown();
    if (runtime.server.listening) await new Promise((done) => runtime.server.close(done));
    runtime.store.close();
    rmSync(root, { recursive: true, force: true });
  });
  /* Telegram менеджера: коннектор memory — отправка проходит, сеть не нужна. */
  runtime.dispatcher.upsertIntegration({ tenantId: 'tenant_default', kind: 'memory', name: 'telegram', config: {}, actor: 'user_admin' });
  return { runtime, requestsFile };
}

function context(runtime, requestsFile) {
  return {
    tenantId: 'tenant_default', actor: 'test', model: runtime.model, knowledge: runtime.knowledge,
    store: runtime.store, jobId: null, director: runtime.director,
    orchestrator: runtime.orchestrator, dispatcher: runtime.dispatcher, requestsFile,
  };
}

const CATALOG = [{ id: 'honey-lip', name: 'мёд липовый', unit: 'банка' }, { id: 'honey-lug', name: 'мёд луговой', unit: 'банка' }, { id: 'honey', name: 'мёд', unit: 'банка' }];

/* ---------- слоты ---------- */

test('контакт и объём вытаскиваются из текста, а не выдумываются', () => {
  assert.deepEqual(extractContact('Пишите +7 (900) 123-45-67'), { value: '+7 900 123-45-67', kind: 'phone' });
  assert.equal(extractContact('пишите на pochta@example.ru').kind, 'email');
  assert.equal(extractContact('мой телеграм @ivan_honey').value, '@ivan_honey');
  assert.equal(extractContact('хочу мёд').value, null);
  assert.equal(extractQuantity('нужно 20 банок').value, 20);
  assert.equal(extractQuantity('хочу оптом').source, 'оптом');
});

test('позиция опознаётся по каталогу, а не по догадке', () => {
  const { slots, sources } = collectSlots({ text: 'Нужно 20 банок мёда липового', catalog: CATALOG });
  assert.equal(slots.need, 'мёд липовый');
  assert.equal(sources.need, 'catalog');
  assert.equal(slots.quantity, 20);
});

test('вопрос задаётся один за раз, по самому важному слоту', () => {
  const question = clarificationQuestion({ need: 'мёд' });
  assert.equal(question.slot, 'contact');
  assert.ok(question.question.includes('телефон'));
  assert.deepEqual(missingSlots({ contact: '+7 900 123-45-67', need: 'мёд', name: 'Иван' }), []);
});

test('спам с формы распознаётся до передачи менеджеру', () => {
  assert.equal(detectSpam('Заработок быстро: кликни http://a.example http://b.example http://c.example').spam, true);
  assert.equal(detectSpam('Хочу заказать 20 банок мёда').spam, false);
});

/* ---------- диалог ---------- */

test('агент уточняет детали, а клиент отвечает по одному вопросу', async (t) => {
  const { runtime, requestsFile } = siteFixture(t);
  const first = await runAgent({
    slug: 'site-requests',
    input: { sessionId: 's1', message: 'Здравствуйте, хочу мёд оптом', catalog: CATALOG },
    context: context(runtime, requestsFile),
    store: runtime.store,
  });
  assert.equal(first.output.status, 'clarifying');
  assert.equal(first.output.missing.includes('contact'), true);
  assert.equal(first.output.question.includes('телефон'), true);
  assert.equal(first.output.handled === undefined, true);

  /* Клиент ответил — агент собрал заявку и передал менеджеру. */
  const second = await runAgent({
    slug: 'site-requests',
    input: { sessionId: 's1', message: 'Иван, +7 900 123-45-67', name: 'Иван' },
    context: context(runtime, requestsFile),
    store: runtime.store,
  });
  assert.equal(second.output.status, 'handed_off');
  assert.equal(second.output.request.contact, '+7 900 123-45-67');
  assert.equal(second.output.request.name, 'Иван');
  assert.equal(second.output.request.need, 'мёд');
  assert.deepEqual(second.output.missing, []);
});

test('заявка уходит менеджеру в Telegram вместе с деталями', async (t) => {
  const { runtime, requestsFile } = siteFixture(t);
  await runAgent({
    slug: 'site-requests',
    input: { sessionId: 's2', message: 'Нужно 20 банок мёда липового', name: 'Иван Петров', contact: '+7 900 123-45-67', quantity: 20, catalog: CATALOG },
    context: context(runtime, requestsFile),
    store: runtime.store,
  });
  const note = runtime.store.get("SELECT payload_json FROM outbox WHERE operation='message.send' ORDER BY created_at DESC LIMIT 1");
  assert.ok(note, 'менеджеру не отправили заявку');
  const payload = JSON.parse(note.payload_json);
  assert.ok(payload.text.includes('Новая заявка с сайта'));
  assert.ok(payload.text.includes('Иван Петров'));
  assert.ok(payload.text.includes('+7 900 123-45-67'));
  assert.ok(payload.text.includes('мёд липовый'));
  assert.ok(payload.replyMarkup.inline_keyboard[0][0].callback_data.startsWith('sr:take:'));
});

test('заявка сохраняется в обычный файл для клиента', async (t) => {
  const { runtime, requestsFile } = siteFixture(t);
  await runAgent({
    slug: 'site-requests',
    input: { sessionId: 's3', message: 'Нужно 20 банок мёда липового', name: 'Иван Петров', contact: '+7 900 123-45-67', quantity: 20, catalog: CATALOG },
    context: context(runtime, requestsFile),
    store: runtime.store,
  });
  const rows = readRequests(requestsFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0][1], 'Иван Петров');
  assert.ok(readFileSync(requestsFile, 'utf8').includes('мёд липовый'));
});

test('без Telegram заявка всё равно сохранена — клиент не теряется', async (t) => {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(root, { recursive: true });
  const config = createConfig({ dataDir: resolve(root, 'data'), masterKey: Buffer.alloc(32, 8).toString('base64'), adminKey: 'k', logLevel: 'silent', siteRequests: { requestsFile: resolve(root, 'requests.md') } });
  const runtime = createRuntime(config);
  t.after(() => { runtime.store.close(); rmSync(root, { recursive: true, force: true }); });
  const output = (await runAgent({
    slug: 'site-requests',
    input: { sessionId: 's4', message: 'Нужно 20 банок мёда', name: 'Иван', contact: '+7 900 123-45-67' },
    context: context(runtime, resolve(root, 'requests.md')),
    store: runtime.store,
  })).output;
  assert.equal(output.status, 'handed_off');
  assert.equal(output.delivery.delivered, false);
  assert.equal(output.needs.includes('telegram'), true);
  assert.equal(readRequests(resolve(root, 'requests.md')).length, 1);
});

test('спам не доходит до менеджера', async (t) => {
  const { runtime, requestsFile } = siteFixture(t);
  const output = (await runAgent({
    slug: 'site-requests',
    input: { sessionId: 's5', message: 'Заработок быстро: кликни http://a.example http://b.example http://c.example' },
    context: context(runtime, requestsFile),
    store: runtime.store,
  })).output;
  assert.equal(output.status, 'rejected');
  assert.equal(runtime.store.get("SELECT COUNT(*) count FROM outbox WHERE operation='message.send'").count, 0);
});

test('сводка за день считает заявки и отдаёт текст менеджеру', async (t) => {
  const { runtime, requestsFile } = siteFixture(t);
  await runAgent({
    slug: 'site-requests',
    input: { sessionId: 's6', message: 'Нужно 20 банок мёда', name: 'Иван', contact: '+7 900 123-45-67' },
    context: context(runtime, requestsFile),
    store: runtime.store,
  });
  const digest = (await runAgent({
    slug: 'site-requests',
    input: { digestOnly: true },
    context: context(runtime, requestsFile),
    store: runtime.store,
  })).output;
  assert.equal(digest.status, 'digest');
  assert.equal(digest.digest.total, 1);
  assert.equal(digest.digest.handedOff, 1);
  assert.ok(digest.text.includes('Заявки с сайта'));
});

/* ---------- самопроверка и пределы ---------- */

test('самопроверка агента повторяется и не трогает данные клиента', async (t) => {
  const { runtime, requestsFile } = siteFixture(t);
  const first = await runtime.quality.selfcheck({ tenantId: 'tenant_default', actor: 'test', agentSlug: 'site-requests' });
  const second = await runtime.quality.selfcheck({ tenantId: 'tenant_default', actor: 'test', agentSlug: 'site-requests' });
  assert.equal(first.ok, true, 'первый прогон самопроверки');
  assert.equal(second.ok, true, 'повторный прогон самопроверки');
  assert.equal(first.skipped, 0);
  assert.deepEqual(first.cases.map((item) => item.passed), second.cases.map((item) => item.passed));
  /* Данные клиента не тронуты: ни лидов, ни заявок, ни файла, ни сообщений менеджеру. */
  assert.equal(runtime.store.get("SELECT COUNT(*) count FROM leads WHERE kind='site-request'").count, 0);
  assert.equal(runtime.store.get('SELECT COUNT(*) count FROM site_requests').count, 0);
  assert.equal(runtime.store.get("SELECT COUNT(*) count FROM outbox WHERE operation='message.send'").count, 0);
  assert.equal(existsSync(requestsFile), false);
});

test('дневной лимит останавливает поток заявок', async (t) => {
  const { runtime, requestsFile } = siteFixture(t, { dailyLimit: 1 });
  const ctx = context(runtime, requestsFile);
  const first = await runAgent({
    slug: 'site-requests',
    input: { sessionId: 'limit-1', message: 'Нужно 20 банок мёда', name: 'Иван', contact: '+7 900 123-45-67' },
    context: ctx,
    store: runtime.store,
  });
  assert.equal(first.output.status, 'handed_off');
  const second = await runAgent({
    slug: 'site-requests',
    input: { sessionId: 'limit-2', message: 'Нужно 20 банок мёда', name: 'Пётр', contact: '+7 900 222-33-44' },
    context: ctx,
    store: runtime.store,
  });
  assert.equal(second.output.status, 'limit_reached');
  assert.equal(second.output.receivedToday, 1);
});

test('диалог, который давно не двигался, начинается заново', async (t) => {
  const { runtime, requestsFile } = siteFixture(t, { sessionTtlHours: 1 });
  const ctx = context(runtime, requestsFile);
  for (const text of ['Хочу мёд', 'Иван', 'Меня зовут Иван']) {
    await runAgent({ slug: 'site-requests', input: { sessionId: 'ttl-1', message: text }, context: ctx, store: runtime.store });
  }
  /* Три уточнения израсходованы — дальше заявка ушла бы менеджеру. */
  const exhausted = await runAgent({ slug: 'site-requests', input: { sessionId: 'ttl-1', message: 'Ещё подскажите' }, context: ctx, store: runtime.store });
  assert.equal(exhausted.output.status, 'handed_off');
  /* Клиент вернулся через сутки — это новая заявка, а не продолжение старой. */
  runtime.store.run("UPDATE site_requests SET updated_at=? WHERE session_id='ttl-1'", new Date(Date.now() - 2 * 3600_000).toISOString());
  const fresh = await runAgent({ slug: 'site-requests', input: { sessionId: 'ttl-1', message: 'Здравствуйте, хочу мёд' }, context: ctx, store: runtime.store });
  assert.equal(fresh.output.status, 'clarifying');
  assert.equal(fresh.output.round, 1);
});

/* ---------- HTTP ---------- */

test('форма на сайте получает уточняющий вопрос и передаёт заявку', async (t) => {
  const { runtime } = siteFixture(t);
  const api = await startApi(t, runtime);
  const first = await api('POST', '/v1/site-requests', { sessionId: 'web-1', message: 'Хочу мёд оптом', name: 'Иван', catalog: CATALOG }, null);
  assert.equal(first.status, 200);
  assert.equal(first.data.status, 'clarifying');
  assert.ok(first.data.question.includes('телефон'));

  const second = await api('POST', '/v1/site-requests', { sessionId: 'web-1', message: '+7 900 123-45-67', name: 'Иван' }, null);
  assert.equal(second.status, 200);
  assert.equal(second.data.status, 'handed_off');
  assert.ok(second.data.requestId);
});

/* ---------- правила подбора ---------- */

test('директор подбирает агента приёма заявок для процесса с сайта', async (t) => {
  const { runtime } = siteFixture(t);
  const analysis = runtime.director.analyze({
    tenantId: 'tenant_default',
    observations: [{
      processCode: 'site-requests',
      description: 'Заявки с сайта приходят на почту, детали уточняет менеджер',
      evidence: { source: 'site-form', observedAt: '2026-12-02' },
      monthlyCostMinor: 1800000,
      manualMinutesPerMonth: 600,
      errorRate: 0.05,
    }],
    actor: 'test',
  });
  assert.equal(analysis.recommendations[0].agentSlug, 'site-requests');
  assert.equal(analysis.findings[0].pilot.metric, 'qualified_lead_rate');
});

/* ---------- профиль клиента ---------- */

const CLIENT_PROFILE = resolve('clients/tula-honey/profile.json');

test('профиль клиента: товар, город и цена-ориентир уходят менеджеру, клиенту цена не называется', async (t) => {
  const { runtime, requestsFile } = siteFixture(t, { profile: CLIENT_PROFILE });
  const output = (await runAgent({
    slug: 'site-requests',
    input: { sessionId: 'p1', message: 'Нужен мёд липовый 20 банок, привезите в Тулу', name: 'Иван Петров', contact: '+7 900 123-45-67' },
    context: context(runtime, requestsFile),
    store: runtime.store,
  })).output;
  assert.equal(output.status, 'handed_off');
  assert.equal(output.request.need, 'Мёд липовый');
  assert.equal(output.request.quantity, 20);
  assert.equal(output.request.city, 'Тула');
  assert.equal(output.request.way, 'доставка');
  assert.equal(output.request.priority, 'high');
  assert.equal(output.request.bulk, true);
  const note = runtime.store.get("SELECT payload_json FROM outbox WHERE operation='message.send' ORDER BY created_at DESC LIMIT 1");
  const card = JSON.parse(note.payload_json).text;
  assert.ok(card.includes('Ориентир по прайсу'), 'менеджеру не показали цену-ориентир');
  assert.ok(card.includes('890 ₽'), 'в карточке нет цены');
  assert.ok(card.includes('Город доставки: Тула'));
  assert.ok(card.includes('Получение: доставка'));
  /* Клиенту цену не называем: в ответе клиенту её быть не должно. */
  assert.equal(output.reply.includes('890'), false);
  assert.equal(output.reply.includes('₽'), false);
});

test('профиль клиента: вопрос о цене остаётся менеджеру', async (t) => {
  const { runtime, requestsFile } = siteFixture(t, { profile: CLIENT_PROFILE });
  const output = (await runAgent({
    slug: 'site-requests',
    input: { sessionId: 'p2', message: 'Сколько стоит гречичный мёд?' },
    context: context(runtime, requestsFile),
    store: runtime.store,
  })).output;
  assert.equal(output.status, 'clarifying');
  assert.equal(output.slots.askedPrice, true);
  assert.equal(output.slots.need, 'Мёд гречичный');
  assert.equal(output.reply.includes('950'), false);
  assert.equal(output.reply.includes('₽'), false);
});

test('без профиля город и способ получения не выдумываются', async (t) => {
  const { runtime, requestsFile } = siteFixture(t);
  const output = (await runAgent({
    slug: 'site-requests',
    input: { sessionId: 'p3', message: 'Нужен мёд, привезите в Тулу', name: 'Иван', contact: '+7 900 123-45-67' },
    context: context(runtime, requestsFile),
    store: runtime.store,
  })).output;
  assert.equal(output.status, 'handed_off');
  assert.equal(output.request.city, '');
  assert.equal(output.request.way, '');
});

test('«мед» и «мёд» — один и тот же товар', async (t) => {
  const { runtime, requestsFile } = siteFixture(t, { profile: CLIENT_PROFILE });
  const output = (await runAgent({
    slug: 'site-requests',
    input: { sessionId: 'p4', message: 'Нужен мед гречичный 3 банки, самовывоз', name: 'Иван', contact: '+7 900 123-45-67' },
    context: context(runtime, requestsFile),
    store: runtime.store,
  })).output;
  assert.equal(output.request.need, 'Мёд гречичный');
  assert.equal(output.request.way, 'самовывоз');
  assert.equal(output.request.city, '');
});

test('доставка без города: агент уточняет город, а не придумывает его', async (t) => {
  const { runtime, requestsFile } = siteFixture(t, { profile: CLIENT_PROFILE });
  const output = (await runAgent({
    slug: 'site-requests',
    input: { sessionId: 'p5', message: 'Нужен мёд гречичный, привезите', name: 'Иван', contact: '+7 900 123-45-67' },
    context: context(runtime, requestsFile),
    store: runtime.store,
  })).output;
  assert.equal(output.status, 'clarifying');
  assert.equal(output.missing.includes('city'), true);
  assert.ok(output.question.includes('город'));
});

test('самопроверка клиента: кейсы профиля выполняются и проходят', async (t) => {
  const { runtime } = siteFixture(t, { profile: CLIENT_PROFILE });
  const check = await runtime.quality.selfcheck({ tenantId: 'tenant_default', actor: 'test', agentSlug: 'site-requests' });
  assert.equal(check.ok, true, JSON.stringify(check.cases.filter((item) => !item.passed)));
  assert.equal(check.total, 9, 'ожидались 4 общих кейса и 5 клиентских');
  /* Проверка не трогает данные клиента. */
  assert.equal(runtime.store.get('SELECT COUNT(*) count FROM site_requests').count, 0);
  assert.equal(runtime.store.get("SELECT COUNT(*) count FROM outbox WHERE operation='message.send'").count, 0);
});

