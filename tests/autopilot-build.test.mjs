import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, startApi } from './helpers.mjs';
import { buildCustomAgent } from '../src/autopilot.mjs';

test('сборщик агента под заказ: модель пишет промт, агент проверяем', async () => {
  const fakeModel = {
    complete: async () => ({
      objective: 'Разобрать ручной процесс счетов',
      prompt: 'Разбери наблюдение и верни план действий.',
      checklist: ['сверить суммы', 'отметить ручные правки'],
    }),
  };
  const scaffold = { slug: 'invoice-solution', name: 'Счета', inputSchema: { type: 'object' } };
  const built = await buildCustomAgent({ description: 'Счета вручную', scaffold, model: fakeModel });
  assert.equal(built.manifest.runtime.kind, 'declarative');
  assert.equal(built.manifest.runtime.steps[0].type, 'model');
  assert.equal(built.manifest.runtime.output, '{{steps.work.output}}');
  assert.ok(built.manifest.outputSchema.required.includes('summary'));
  assert.equal(built.checklist.length, 2);
});

test('без локальной модели автопилот честно отвечает, а не молчит', async (t) => {
  const runtime = fixture(t, { model: { enabled: false, autoEnable: false } }), api = await startApi(t, runtime);
  const res = await api('POST', '/v1/auto/build', { description: 'Счета вручную' });
  assert.equal(res.status, 503);
  assert.equal(res.data.code, 'model_unavailable');
});
