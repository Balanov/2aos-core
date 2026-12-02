import test from 'node:test';
import assert from 'node:assert/strict';
import { installedSlugs } from '../src/bridge.mjs';

/* Мост сверяет установленных агентов с заданием. Ядро отдаёт их в поле agent_slug —
   если искать 'slug', задание навсегда остаётся в очереди и клиент не получает результат. */
test('установленные агенты читаются из agent_slug', () => {
  const slugs = installedSlugs([
    { agent_slug: 'chat-voice', status: 'trial' },
    { agent_slug: 'accounting', status: 'active' },
  ]);
  assert.deepEqual([...slugs].sort(), ['accounting', 'chat-voice']);
});

test('пустой список установок даёт пустое множество', () => {
  assert.equal(installedSlugs([]).size, 0);
  assert.equal(installedSlugs(null).size, 0);
});

test('старые и новые названия поля поддерживаются', () => {
  assert.deepEqual([...installedSlugs([{ slug: 'director' }])], ['director']);
  assert.deepEqual([...installedSlugs([{ agentSlug: 'legal' }])], ['legal']);
});
