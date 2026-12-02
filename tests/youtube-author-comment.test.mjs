/* Тест подготовки комментария автора под новый ролик (ТЗ, раздел 2.2). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { prepareAuthorComments } from '../src/youtube/author-comment.mjs';

test('агент готовит 2-3 варианта комментария автора', async (t) => {
  const model = {
    async complete({ prompt, schema }) {
      assert.ok(String(prompt).includes('РОЛИК:'));
      return {
        variants: [
          { kind: 'question', text: 'А вы бы какой мотор взяли для города?' },
          { kind: 'poll', text: 'Что для вас важнее при подборе: цена или состояние?' },
          { kind: 'lead', text: 'Нужна помощь с подбором — напишите нам в Telegram, разберём задачу.' },
        ],
      };
    },
  };
  const prepared = await prepareAuthorComments({
    model,
    video: { id: 'vid_new', title: 'Как выбрать первый автомобиль' },
    summary: 'Разбираем, на что смотреть при выборе первого авто.',
    citations: [{ sourceUri: 'faq.md', content: 'Подбор под ключ — от 30 000 рублей.' }],
  });
  assert.equal(prepared.variants.length, 3);
  assert.ok(prepared.variants.every((variant) => variant.text.length > 0));
  assert.ok(prepared.variants.some((variant) => variant.kind === 'question'));
  assert.ok(prepared.variants.some((variant) => variant.kind === 'lead'));
});

test('без локальной модели варианты не готовятся, но агент об этом говорит', async () => {
  await assert.rejects(
    () => prepareAuthorComments({ model: null, video: { id: 'v', title: 'Ролик' } }),
    (error) => error.code === 'model_unavailable',
  );
});

test('через API варианты уходят владельцу в Telegram', async (t) => {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(resolve(root, 'knowledge'), { recursive: true });
  const config = createConfig({
    dataDir: resolve(root, 'data'),
    masterKey: Buffer.alloc(32, 31).toString('base64'),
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
  runtime.dispatcher.upsertIntegration({ tenantId: 'tenant_default', kind: 'memory', name: 'telegram', config: { chatId: '7' }, actor: 'user_admin' });
  await new Promise((done) => runtime.server.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + runtime.server.address().port;

  /* Модель в рантайме подменяем на заглушку: проверяем маршрут и доставку владельцу. */
  runtime.model.complete = async () => ({
    variants: [
      { kind: 'question', text: 'А вы бы какой мотор взяли?' },
      { kind: 'info', text: 'Разбор — в описании под роликом.' },
    ],
  });

  const response = await fetch(base + '/v1/youtube/author-comment', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
    body: JSON.stringify({ videoId: 'vid_new', title: 'Как выбрать первый автомобиль' }),
  });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.variants.length, 2);
  const message = runtime.store.get("SELECT payload_json FROM outbox WHERE operation='message.send' LIMIT 1");
  assert.ok(message, 'варианты не отправлены владельцу');
  assert.ok(JSON.parse(message.payload_json).text.includes('закрепите'));
});
