import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { runAgent } from '../src/agents/index.mjs';

const catalog = JSON.parse(readFileSync(new URL('../catalog/agents.json', import.meta.url), 'utf8'));
const selftests = JSON.parse(readFileSync(new URL('../catalog/selftests.json', import.meta.url), 'utf8'));
const promises = JSON.parse(readFileSync(new URL('../catalog/promises.json', import.meta.url), 'utf8'));

test('каталог честен про прайс: verified соответствует фактическим needs', async (t) => {
  const config = createConfig({ dataDir: '.tmp/test-advertised', masterKey: Buffer.alloc(32, 7).toString('base64'), adminKey: 'test', logLevel: 'silent' });
  const runtime = createRuntime(config);
  t.after(() => { runtime.store.close(); });
  /* Флаги каталога отражают состояние с локальной моделью (её ставит установщик).
     В среде без модели кейсы с моделью не выполняются — сверять их здесь нельзя. */
  const health = await runtime.model.health();
  const modelAvailable = Boolean(health.available);
  for (const agent of catalog) {
    const spec = promises[agent.slug];
    if (!spec) continue;
    const requiresModel = (selftests[agent.slug] || []).some((item) => item.requiresModel);
    if (!modelAvailable && requiresModel) continue;
    assert.ok(agent.advertised, 'у агента ' + agent.slug + ' нет отметки advertised');
    assert.equal(agent.advertised.promises, spec.promises.length, 'число обещаний разошлось: ' + agent.slug);
    const needs = new Set();
    let ran = 0;
    for (const fixture of selftests[agent.slug] || []) {
      try {
        const output = await runAgent({ slug: agent.slug, input: fixture.input || {}, context: { tenantId: 'tenant_default', actor: 'test', model: runtime.model, knowledge: runtime.knowledge, store: runtime.store, director: runtime.director }, store: runtime.store });
        const value = output?.output ?? output ?? {};
        ran += 1;
        for (const item of value.needs || []) needs.add(typeof item === 'string' ? item : item.type || JSON.stringify(item));
      } catch (error) {
        needs.add('error:' + error.message.slice(0, 40));
      }
    }
    const expected = ran > 0 && needs.size === 0;
    assert.equal(agent.advertised.verified, expected, 'статус verified разошёлся у ' + agent.slug);
  }
});

test('все 25 позиций прайса покрыты обещаниями', () => {
  const sold = Object.keys(promises);
  assert.equal(sold.length, 25);
  for (const slug of sold) {
    const agent = catalog.find((item) => item.slug === slug);
    assert.ok(agent && agent.advertised, 'агент без сверки: ' + slug);
  }
});