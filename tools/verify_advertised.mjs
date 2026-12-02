#!/usr/bin/env node
// Сверка обещаний прайса с кодом: какие пункты закрыты, а что требует внешнего сервиса.
import { readFileSync, writeFileSync } from 'node:fs';
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { runAgent } from '../src/agents/index.mjs';

const catalogPath = new URL('../catalog/agents.json', import.meta.url);
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
const selftests = JSON.parse(readFileSync(new URL('../catalog/selftests.json', import.meta.url), 'utf8'));
const promises = JSON.parse(readFileSync(new URL('../catalog/promises.json', import.meta.url), 'utf8'));

const config = createConfig({ dataDir: process.env.A2OS_DATA_DIR || '.tmp/verify-advertised', masterKey: Buffer.alloc(32, 7).toString('base64'), adminKey: 'verify', logLevel: 'silent' });
const runtime = createRuntime(config);

const results = [];
for (const agent of catalog) {
  const fixtures = selftests[agent.slug] || [];
  const spec = promises[agent.slug];
  if (!spec) continue;
  const needs = new Set();
  let ran = 0;
  for (const fixture of fixtures) {
    try {
      const output = await runAgent({ slug: agent.slug, input: fixture.input || {}, context: { tenantId: 'tenant_default', actor: 'verify', model: runtime.model, knowledge: runtime.knowledge, store: runtime.store, director: runtime.director }, store: runtime.store });
      const value = output?.output ?? output ?? {};
      ran += 1;
      for (const item of value.needs || []) needs.add(item);
    } catch (error) {
      needs.add('error:' + error.message.slice(0, 60));
    }
  }
  const list = [...needs];
  agent.advertised = {
    verified: ran > 0 && list.length === 0,
    codeComplete: ran > 0,
    promises: spec.promises.length,
    needsConnectors: list,
    checkedAt: new Date().toISOString(),
  };
  results.push({ slug: agent.slug, ran, needs: list });
}

writeFileSync(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
console.log(JSON.stringify({ checked: results.length, verified: results.filter((r) => r.needs.length === 0).length, needs: results.filter((r) => r.needs.length > 0) }, null, 1));
runtime.store.close();