import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, startApi } from './helpers.mjs';

test('автопилот: текст договора -> агенты, манифест, вилки и план проверки', async (t) => {
  const runtime = fixture(t), api = await startApi(t, runtime);
  const res = await api('POST', '/v1/auto/design', {
    description: 'Счета выставляем вручную, бухгалтер тратит 20 часов в неделю',
    source: 'crm-contract',
  });
  assert.equal(res.status, 200);
  assert.ok(res.data.agents.length >= 1, 'агенты не подобраны');
  assert.equal(res.data.agents[0].slug, 'invoice-ocr');
  assert.ok(res.data.agents[0].monthlyMinor > 0, 'нет цены агента');
  assert.equal(res.data.forks.length, 3, 'вилок должно быть три');
  assert.equal(res.data.forks[0].months, 1);
  assert.ok(res.data.forks[1].totalMinor > res.data.forks[0].totalMinor);
  assert.equal(res.data.manifest.slug, 'invoice-solution');
  assert.equal(res.data.manifest.pricing.monthlyMinor, res.data.agents[0].monthlyMinor);
  assert.ok(res.data.verification.acceptance.length >= 5);
  assert.equal(res.data.limitation, null);
});

test('автопилот: непонятный процесс честно признаёт ограничение', async (t) => {
  const runtime = fixture(t), api = await startApi(t, runtime);
  const res = await api('POST', '/v1/auto/design', { description: 'хочу просто посмотреть цены' });
  assert.equal(res.status, 200);
  assert.equal(res.data.agents.length, 0);
  assert.ok(String(res.data.limitation).length > 0);
});
