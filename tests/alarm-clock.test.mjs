/* Тесты агента «Будильник на своём ПК».

   Сценарий клиента: фраза → будильник в базе → звонок → кнопки «стоп» и «отложить».
   Будильник проверяется и без звука: считается время, повтор и момент звонка. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { runAgent } from '../src/agents/index.mjs';
import { parseAlarmText, applyMeridiem, cleanLabel } from '../src/alarm/parse.mjs';
import { nextOccurrence } from '../src/alarm/store.mjs';
import { fixture, startApi } from './helpers.mjs';

/* ---------- окружение ---------- */

function alarmFixture(t) {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(root, { recursive: true });
  const config = createConfig({
    dataDir: resolve(root, 'data'),
    masterKey: Buffer.alloc(32, 9).toString('base64'),
    adminKey: 'test-key',
    logLevel: 'silent',
    alarmClock: { enabled: true, snoozeMinutes: 9, ringWindowMinutes: 15 },
  });
  const runtime = createRuntime(config);
  t.after(async () => {
    await runtime.orchestrator.shutdown();
    if (runtime.server.listening) await new Promise((done) => runtime.server.close(done));
    runtime.store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return runtime;
}

function context(runtime) {
  return {
    tenantId: 'tenant_default', actor: 'test', model: runtime.model, knowledge: runtime.knowledge,
    store: runtime.store, jobId: null, director: runtime.director,
    orchestrator: runtime.orchestrator, dispatcher: runtime.dispatcher,
  };
}

/* ---------- разбор фразы ---------- */

test('время читается из фразы, а не выдумывается', () => {
  const morning = parseAlarmText('буди в 7 утра');
  assert.equal(morning.hour, 7);
  assert.equal(morning.minute, 0);
  assert.equal(morning.timeLocal, '07:00');

  const evening = parseAlarmText('напомни в 7 вечера');
  assert.equal(evening.timeLocal, '19:00');

  const night = parseAlarmText('в 2 ночи');
  assert.equal(night.timeLocal, '02:00');

  const noon = parseAlarmText('в полдень');
  assert.equal(noon.timeLocal, '12:00');

  const midnight = parseAlarmText('в полночь');
  assert.equal(midnight.timeLocal, '00:00');

  const clock = parseAlarmText('в 18:30');
  assert.equal(clock.timeLocal, '18:30');
});

test('смысленное время отвергается, бессмысленное — не выдумывается', () => {
  assert.equal(parseAlarmText('поставь будильник').found, false);
  assert.equal(parseAlarmText('поставь будильник').reason, 'no_time');
  assert.equal(parseAlarmText('в 15 ночи').reason, 'invalid_time');
  assert.equal(applyMeridiem(15, 'night'), null);
  assert.equal(applyMeridiem(5, 'evening'), 17);
});

test('«через 10 минут» — это отсчёт, а не 00:10', () => {
  const relative = parseAlarmText('напомни через 10 минут');
  assert.equal(relative.mode, 'relative');
  assert.equal(relative.relativeMinutes, 10);
  assert.equal(relative.timeLocal, undefined);

  assert.equal(parseAlarmText('через 2 часа').relativeMinutes, 120);
  assert.equal(parseAlarmText('через полчаса').relativeMinutes, 30);
  assert.equal(parseAlarmText('через час').relativeMinutes, 60);
});

test('повтор читается явно: будни, выходные, конкретный день', () => {
  const weekdays = parseAlarmText('каждый будний день в 8 на работу');
  assert.equal(weekdays.repeat, 'weekdays');
  assert.deepEqual(weekdays.days, [1, 2, 3, 4, 5]);

  const weekends = parseAlarmText('по субботам и воскресеньям в 10');
  assert.equal(weekends.repeat, 'weekends');
  assert.deepEqual(weekends.days, [6, 7]);

  const monday = parseAlarmText('каждый понедельник в 9');
  assert.equal(monday.repeat, 'weekly');
  assert.deepEqual(monday.days, [1]);

  const daily = parseAlarmText('каждый день в 6');
  assert.equal(daily.repeat, 'daily');
});

test('название будильника — это остаток фразы без слов про время', () => {
  assert.equal(parseAlarmText('буди в 7 утра на работу').label, 'на работу');
  assert.equal(parseAlarmText('буди в 7 утра').label, 'Будильник');
  assert.equal(cleanLabel('буди на работу'), 'на работу');
  assert.equal(cleanLabel(''), 'Будильник');
});

/* ---------- момент звонка ---------- */

test('следующий момент звонка считается по правилу повтора', () => {
  const monday = new Date(2026, 11, 7, 9, 0, 0);
  const once = nextOccurrence({ timeLocal: '07:00', repeat: 'once' }, monday);
  assert.equal(once.getDate(), 8);
  assert.equal(once.getHours(), 7);

  /* 07:00 в понедельник уже прошло — ближайший дневной звонок во вторник. */
  const daily = nextOccurrence({ timeLocal: '07:00', repeat: 'daily' }, monday);
  assert.equal(daily.getDate(), 8);

  /* Понедельник 07:00 уже прошёл — следующий звонок в тот же день не переносится. */
  const later = new Date(2026, 11, 7, 10, 0, 0);
  const nextDay = nextOccurrence({ timeLocal: '07:00', repeat: 'daily' }, later);
  assert.equal(nextDay.getDate(), 8);

  const weekdays = nextOccurrence({ timeLocal: '07:00', repeat: 'weekdays' }, new Date(2026, 11, 12, 9, 0, 0));
  assert.equal(weekdays.getDay(), 1);
});

/* ---------- агент ---------- */

test('агент ставит будильник и кладёт его в базу', async (t) => {
  const runtime = alarmFixture(t);
  const execution = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'set', message: 'буди в 7 утра' },
    context: context(runtime),
    store: runtime.store,
  });
  assert.equal(execution.output.status, 'scheduled');
  assert.equal(execution.output.alarm.timeLocal, '07:00');
  assert.equal(execution.output.alarm.repeat, 'once');
  assert.ok(execution.output.alarm.nextAt);

  const rows = runtime.store.all("SELECT * FROM alarms WHERE tenant_id='tenant_default'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].time_local, '07:00');
});

test('непонятное время — вопрос, а не будильник', async (t) => {
  const runtime = alarmFixture(t);
  const execution = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'set', message: 'поставь будильник' },
    context: context(runtime),
    store: runtime.store,
  });
  assert.equal(execution.output.status, 'needs_time');
  assert.ok(execution.output.question);
  assert.equal(runtime.store.all('SELECT * FROM alarms').length, 0);
});

test('список, отмена и отложка работают на одном будильнике', async (t) => {
  const runtime = alarmFixture(t);
  const set = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'set', message: 'каждый будний день в 8 на работу' },
    context: context(runtime),
    store: runtime.store,
  });
  const alarmId = set.output.alarm.id;
  assert.equal(set.output.alarm.repeat, 'weekdays');

  const list = await runAgent({ slug: 'alarm-clock', input: { action: 'list' }, context: context(runtime), store: runtime.store });
  assert.equal(list.output.count, 1);

  const snooze = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'snooze', alarmId, minutes: 10 },
    context: context(runtime),
    store: runtime.store,
  });
  assert.equal(snooze.output.status, 'snoozed');
  assert.ok(Date.parse(snooze.output.nextAt) > Date.now());

  const cancel = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'cancel', alarmId },
    context: context(runtime),
    store: runtime.store,
  });
  assert.equal(cancel.output.status, 'cancelled');
  const after = await runAgent({ slug: 'alarm-clock', input: { action: 'list' }, context: context(runtime), store: runtime.store });
  assert.equal(after.output.count, 0);
});

test('повторный будильник после звонка ждёт следующего дня, а не пропадает', async (t) => {
  const runtime = alarmFixture(t);
  const set = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'set', message: 'каждый день в 6' },
    context: context(runtime),
    store: runtime.store,
  });
  const alarmId = set.output.alarm.id;

  const fired = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'fire', alarmId },
    context: context(runtime),
    store: runtime.store,
  });
  assert.equal(fired.output.status, 'fired');
  assert.equal(fired.output.ring, true);
  assert.ok(fired.output.nextAt, 'повторный будильник должен планировать следующий звонок');

  const dismissed = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'dismiss', alarmId },
    context: context(runtime),
    store: runtime.store,
  });
  assert.equal(dismissed.output.status, 'dismissed');
  assert.equal(dismissed.output.alarm.status, 'active');
});

test('проверочный прогон не трогает данные клиента', async (t) => {
  const runtime = alarmFixture(t);
  const verification = { ...context(runtime), verification: true };
  const execution = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'set', message: 'буди в 7 утра' },
    context: verification,
    store: runtime.store,
  });
  assert.equal(execution.output.status, 'scheduled');
  assert.equal(execution.output.alarm.timeLocal, '07:00');
  assert.equal(runtime.store.all('SELECT * FROM alarms').length, 0, 'самопроверка не должна оставлять будильники');
});

test('агент выключен настройкой ядра — и не ставит будильник', async (t) => {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(root, { recursive: true });
  const config = createConfig({
    dataDir: resolve(root, 'data'),
    masterKey: Buffer.alloc(32, 10).toString('base64'),
    adminKey: 'k',
    logLevel: 'silent',
    alarmClock: { enabled: false },
  });
  const runtime = createRuntime(config);
  t.after(async () => {
    await runtime.orchestrator.shutdown();
    runtime.store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const execution = await runAgent({
    slug: 'alarm-clock',
    input: { action: 'set', message: 'буди в 7 утра' },
    context: context(runtime),
    store: runtime.store,
  });
  assert.equal(execution.output.status, 'disabled');
});

test('HTTP: самопроверка агента, будильник и панель работают через API', async (t) => {
  const runtime = fixture(t);
  const api = await startApi(t, runtime);

  /* Самопроверка агента по HTTP: клиентский установщик идёт именно сюда. */
  const check = await api('POST', '/v1/agents/alarm-clock/selfcheck', {});
  assert.equal(check.status, 200);
  assert.equal(check.data.ok, true);
  assert.equal(check.data.total, 5);

  const set = await api('POST', '/v1/alarms', { message: 'буди в 7 утра' });
  assert.equal(set.status, 200);
  assert.equal(set.data.alarm.timeLocal, '07:00');

  const list = await api('GET', '/v1/alarms');
  assert.equal(list.data.count, 1);

  const due = await api('GET', '/v1/alarms/due');
  assert.equal(due.status, 200);

  /* Панель будильника: окно на компьютере клиента. */
  const page = await fetch('http://127.0.0.1:' + runtime.server.address().port + '/alarm-clock');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('Будильник'));
  assert.equal(html.includes('__API_KEY__'), false, 'ключ должен быть подставлен, а не оставлен шаблоном');
});
