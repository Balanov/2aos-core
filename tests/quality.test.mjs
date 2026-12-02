import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';

/* У каждого прогона своя база: накопленное состояние прошлых прогонов
   не имеет права влиять на результат проверки. */
function runtime(dataDir) {
  const dir = dataDir + '-' + randomUUID();
  return { rt: createRuntime(createConfig({ dataDir: dir })), dir };
}

test('feedback creates a task and asks the next "why"', () => {
  const { rt, dir } = runtime('F:/2Aos/.tmp/test-quality-feedback');
  const created = rt.quality.submit({
    tenantId: 'tenant_default', actor: 'user_admin', agentSlug: 'chat-voice',
    symptom: 'Агент не записывает клиента в CRM', severity: 'high',
  });
  assert.ok(created.taskId);
  assert.equal(created.nextQuestion.includes('произошло'), true);

  const task = rt.quality.task('tenant_default', created.taskId);
  assert.equal(task.status, 'open');
  assert.equal(task.chain[0].answer, 'Агент не записывает клиента в CRM');
  assert.equal(task.complete, false);
  rt.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('chain of five whys advances one level at a time and requires a fix', () => {
  const { rt, dir } = runtime('F:/2Aos/.tmp/test-quality-chain');
  const created = rt.quality.submit({
    tenantId: 'tenant_default', actor: 'user_admin', agentSlug: 'chat-voice',
    symptom: 'Не работает запись в CRM',
  });
  const answers = [
    'Нет токена доступа к CRM',
    'Установщик не спрашивает реквизиты интеграции',
    'Интеграции проверяются только вручную',
    'Нужно добавить шаг проверки интеграций при установке',
  ];
  let state = created;
  for (const answer of answers) state = rt.quality.answer({ tenantId: 'tenant_default', actor: 'user_admin', taskId: created.taskId, answer });
  assert.equal(state.status, 'diagnosed');
  assert.equal(state.nextQuestion, null);

  const task = rt.quality.task('tenant_default', created.taskId);
  assert.equal(task.complete, true);
  assert.equal(task.chain.length, 5);
  assert.equal(task.chain.at(-1).answer, answers.at(-1));

  // без проверки задача не закрывается
  assert.throws(() => rt.quality.resolve({
    tenantId: 'tenant_default', actor: 'user_admin', taskId: created.taskId,
    rootCause: 'нет проверки интеграций', fix: { description: 'добавлена проверка' },
  }), /verification/);

  const closed = rt.quality.resolve({
    tenantId: 'tenant_default', actor: 'user_admin', taskId: created.taskId,
    rootCause: 'нет проверки интеграций', fix: { description: 'добавлена проверка интеграций при установке' },
    verification: { ok: true, note: 'self-check пройден' },
  });
  assert.equal(closed.status, 'verified');
  rt.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('self-check runs the fixtures of an agent', async () => {
  const { rt, dir } = runtime('F:/2Aos/.tmp/test-quality-selfcheck');
  const report = await rt.quality.selfcheck({ tenantId: 'tenant_default', actor: 'cli', agentSlug: 'chat-voice' });
  assert.equal(report.ok, true);
  assert.ok(report.total >= 3);
  assert.ok(report.cases.every((item) => item.passed));
  rt.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('every catalog agent with fixtures passes its self-check', async () => {
  const { rt, dir } = runtime('F:/2Aos/.tmp/test-quality-all');
  const fixtures = JSON.parse(readFileSync('catalog/selftests.json', 'utf8'));
  const broken = [];
  const skipped = [];
  for (const slug of Object.keys(fixtures)) {
    const report = await rt.quality.selfcheck({ tenantId: 'tenant_default', actor: 'cli', agentSlug: slug });
    /* Кейс, требующий локальную модель, без модели НЕ выполнен — агент не считается проверенным.
       Но это и не поломка: такие агенты перечислены отдельно. */
    if (report.skipped > 0) { skipped.push(slug); continue; }
    if (!report.ok) broken.push(slug);
  }
  assert.deepEqual(broken, []);
  const expectedSkip = Object.entries(fixtures)
    .filter(([, cases]) => cases.some((item) => item.requiresModel))
    .map(([slug]) => slug).sort();
  /* Если локальная модель в этой машине есть — кейсы выполняются, и пропусков быть не должно.
     Если модели нет — пропускаются именно те агенты, чей кейс требует модель. */
  const health = await rt.model.health();
  if (health.available) {
    assert.deepEqual(skipped, []);
  } else {
    assert.deepEqual(skipped.sort(), expectedSkip);
  }
  rt.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('improvement list keeps the most severe feedback first', () => {
  const { rt, dir } = runtime('F:/2Aos/.tmp/test-quality-list');
  rt.quality.submit({ tenantId: 'tenant_default', actor: 'u', agentSlug: 'chat-voice', symptom: 'мелочь', severity: 'low' });
  rt.quality.submit({ tenantId: 'tenant_default', actor: 'u', agentSlug: 'chat-voice', symptom: 'критично', severity: 'critical' });
  const tasks = rt.quality.list({ tenantId: 'tenant_default' });
  assert.equal(tasks[0].severity, 'critical');
  rt.store.close();
  rmSync(dir, { recursive: true, force: true });
});
