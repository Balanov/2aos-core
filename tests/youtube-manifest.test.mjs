/* Тест декларативного манифеста: пакет ставится по общему пути и перехватывает черновик. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { canonicalJson } from '../src/util.mjs';
import { zip } from '../src/agents/pptx.mjs';

function fixture(t) {
  const root = resolve('.tmp', randomUUID());
  mkdirSync(resolve(root, 'knowledge'), { recursive: true });
  writeFileSync(resolve(root, 'knowledge', 'company.md'), '# Услуги\nПодбор автомобиля под ключ, от 30 000 рублей.', 'utf8');
  const config = createConfig({
    dataDir: resolve(root, 'data'),
    masterKey: Buffer.alloc(32, 21).toString('base64'),
    adminKey: 'test-key', logLevel: 'silent', developmentPackages: true,
    youtube: { knowledgeDir: resolve(root, 'knowledge'), leadsFile: resolve(root, 'leads.md'), quotaLimit: 10000, botEnabled: false },
  });
  const runtime = createRuntime(config);
  t.after(async () => {
    await runtime.orchestrator.shutdown();
    if (runtime.server.listening) await new Promise((done) => runtime.server.close(done));
    runtime.store.close();
    rmSync(root, { recursive: true, force: true });
  });
  runtime.dispatcher.upsertIntegration({
    tenantId: 'tenant_default', kind: 'youtube', name: 'youtube',
    config: { mock: true, channelId: 'UC_mock_channel_1', channelName: 'Канал', videoIds: ['vid_auto_1'] },
    actor: 'user_admin',
  });
  runtime.dispatcher.upsertIntegration({ tenantId: 'tenant_default', kind: 'memory', name: 'telegram', config: { chatId: '1' }, actor: 'user_admin' });
  return { runtime, root, leadsFile: resolve(root, 'leads.md') };
}

test('манифест youtube-reply-writer проходит проверку и ставится пакетом', async (t) => {
  const manifest = JSON.parse(readFileSync(resolve('packages/youtube-reply-writer/manifest.json'), 'utf8'));
  const { requireManifest } = await import('../src/schema.mjs');
  requireManifest(manifest);
  assert.equal(manifest.slug, 'youtube-reply-writer');
  assert.ok(manifest.permissions.includes('model.text'));
  assert.ok(manifest.runtime.steps.some((step) => step.type === 'assert'), 'в манифесте нужна проверка наличия источника');

  const { runtime } = fixture(t);
  const buffer = zip({ 'manifest.json': canonicalJson(manifest) });
  const uploaded = await import('../src/packages.mjs').then((module) => module.parseAgentPackage(buffer, runtime.store.config));
  assert.equal(uploaded.manifest.slug, 'youtube-reply-writer');
});

test('установленный декларативный агент пишет черновик вместо встроенного', async (t) => {
  const { runtime, leadsFile } = fixture(t);
  const manifest = JSON.parse(readFileSync(resolve('packages/youtube-reply-writer/manifest.json'), 'utf8'));
  const versionId = 'agent_version_declarative';
  runtime.store.run(
    'INSERT INTO agent_versions(id,tenant_id,slug,version,developer_id,manifest_json,digest,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    versionId, 'tenant_default', manifest.slug, manifest.version, 'user_admin', canonicalJson(manifest), 'digest-test', 'active', new Date().toISOString(),
  );

  runtime.youtube.settings('tenant_default').settings.setMode('draft');
  const stub = {
    async health() { return { available: true, enabled: true, name: 'stub' }; },
    async resolve() { return { enabled: true, name: 'stub', models: ['stub'] }; },
    async complete({ prompt }) {
      if (String(prompt).includes('Определи тип комментария')) return { type: 'opinion', reason: 'заглушка' };
      /* Декларативный манифест присылает разметку стиля — по ней и отличаем путь. */
      if (String(prompt).includes('СТИЛЬ:')) return { reply: 'Ответ декларативного агента', sources: ['company.md'], needsHuman: false };
      return { reply: 'Ответ встроенного агента', sources: ['company.md'], needsHuman: false };
    },
  };
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  await youtubeComments({ maxVideos: 1, maxComments: 3 }, {
    tenantId: 'tenant_default', actor: 'test', model: stub, knowledge: runtime.knowledge,
    store: runtime.store, jobId: null, director: runtime.director,
    orchestrator: runtime.orchestrator, dispatcher: runtime.dispatcher, youtube: runtime.youtube, leadsFile,
  });
  const draft = runtime.store.get('SELECT text FROM youtube_drafts LIMIT 1');
  assert.ok(draft, 'черновик не создан');
  assert.equal(draft.text, 'Ответ декларативного агента');
});

test('без источника декларативный агент не выпускает ответ', async (t) => {
  const { runtime, leadsFile } = fixture(t);
  const manifest = JSON.parse(readFileSync(resolve('packages/youtube-reply-writer/manifest.json'), 'utf8'));
  runtime.store.run(
    'INSERT INTO agent_versions(id,tenant_id,slug,version,developer_id,manifest_json,digest,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    'agent_version_no_source', 'tenant_default', manifest.slug, manifest.version, 'user_admin', canonicalJson(manifest), 'digest-test', 'active', new Date().toISOString(),
  );
  runtime.youtube.settings('tenant_default').settings.setMode('draft');
  const stub = {
    async health() { return { available: true, enabled: true, name: 'stub' }; },
    async resolve() { return { enabled: true, name: 'stub', models: ['stub'] }; },
    async complete({ prompt }) {
      if (String(prompt).includes('Определи тип комментария')) return { type: 'opinion', reason: 'заглушка' };
      /* Нет источников — проверка в манифесте должна остановить публикацию. */
      if (String(prompt).includes('СТИЛЬ:')) return { reply: 'Ответ без источника', sources: [], needsHuman: false };
      return { reply: 'Ответ встроенного агента', sources: ['company.md'], needsHuman: false };
    },
  };
  const { youtubeComments } = await import('../src/agents/youtube.mjs');
  const output = (await youtubeComments({ maxVideos: 1, maxComments: 3 }, {
    tenantId: 'tenant_default', actor: 'test', model: stub, knowledge: runtime.knowledge,
    store: runtime.store, jobId: null, director: runtime.director,
    orchestrator: runtime.orchestrator, dispatcher: runtime.dispatcher, youtube: runtime.youtube, leadsFile,
  })).output;
  assert.equal(output.drafts, 0, 'черновик без источника не должен был появиться');
  assert.equal(runtime.store.get("SELECT COUNT(*) count FROM approvals WHERE action='youtube.comment.insert'").count, 0);
});
