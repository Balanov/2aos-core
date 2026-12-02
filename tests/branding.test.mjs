import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

/* Клиент не должен видеть названия сторонних движков и моделей —
   всё, что попадает к человеку, держим нашим брендом. */
const FORBIDDEN = /ollama|qwen|llama|gemma|mistral|deepseek|openai|gpt[-\s]?4|claude|anthropic|gemini|lm\s*studio|bge[-\s]?m3|moondream|minicpm|internvl|voxtral|nomic|deepseek/i;

const FILES = [
  'ui/index.html',
  'bin/2aos-setup.mjs',
  'bin/2aos-bundle.mjs',
  'bin/2aos-client-setup.mjs',
  'README.md',
];

test('в клиентских файлах ядра нет названий сторонних движков и моделей', () => {
  const bad = [];
  for (const file of FILES) {
    const hit = readFileSync(resolve(file), 'utf8').match(FORBIDDEN);
    if (hit) bad.push(file + ' :: ' + hit[0]);
  }
  for (const name of readdirSync(resolve('docs'))) {
    if (!name.endsWith('.md')) continue;
    const hit = readFileSync(resolve('docs', name), 'utf8').match(FORBIDDEN);
    if (hit) bad.push('docs/' + name + ' :: ' + hit[0]);
  }
  assert.deepEqual(bad, []);
});

test('в каталоге агентов нет названий сторонних движков и моделей', () => {
  const catalog = JSON.parse(readFileSync(resolve('catalog/agents.json'), 'utf8'));
  const bad = [];
  for (const agent of catalog) {
    const blob = [agent.name, agent.cluster, ...(agent.description || [])].join(' ');
    const hit = blob.match(FORBIDDEN);
    if (hit) bad.push(agent.slug + ' :: ' + hit[0]);
  }
  assert.deepEqual(bad, []);
});

test('подписи рантайма и моделей — наш бренд', async () => {
  const { RUNTIMES } = await import('../src/setup/models.mjs');
  const { brandModel, BRAND_RUNTIME } = await import('../src/branding.mjs');
  for (const runtime of RUNTIMES) {
    assert.equal(runtime.label.match(FORBIDDEN), null, 'подпись рантайма: ' + runtime.label);
    assert.match(runtime.label, /2AOS/);
  }
  assert.equal(BRAND_RUNTIME.match(FORBIDDEN), null);
  assert.match(brandModel('qwen3:8b'), /2AOS/);
  assert.match(brandModel('qwen3-vl:8b-instruct-q4_K_M'), /зрение/);
  assert.equal(brandModel('qwen3:8b').match(FORBIDDEN), null);
  assert.equal(brandModel('gemma3:27b-qat:latest').match(FORBIDDEN), null);
  assert.equal(brandModel(''), '');
});

test('API не отдаёт клиенту названия движков', async () => {
  const { modelView } = await import('../src/app.mjs');
  const view = modelView({ enabled: true, available: true, name: 'qwen3:8b', visionName: 'qwen3-vl:8b' });
  assert.equal(JSON.stringify(view).match(FORBIDDEN), null);
  assert.match(view.label, /2AOS/);
});
