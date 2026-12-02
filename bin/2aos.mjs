#!/usr/bin/env node
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { zip } from '../src/agents/pptx.mjs';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { canonicalJson, sha256Prefixed } from '../src/util.mjs';
import { createPrivateKey, sign } from 'node:crypto';

const envFile = process.env.A2OS_ENV_FILE || '.env';
if (existsSync(envFile)) process.loadEnvFile(envFile);
const [command = 'start', ...args] = process.argv.slice(2);
if (command === 'start') {
  const config = createConfig(), runtime = createRuntime(config);
  /* Журнал в файл: сервис работает без окна, клиенту нужен обычный текстовый файл. */
  if (config.logFile) {
    try {
      mkdirSync(dirname(config.logFile), { recursive: true });
      if (existsSync(config.logFile) && statSync(config.logFile).size > 5_000_000) {
        writeFileSync(config.logFile + '.1', readFileSync(config.logFile, 'utf8'));
        writeFileSync(config.logFile, '');
      }
      const originalLog = console.log.bind(console);
      const originalError = console.error.bind(console);
      const stamp = () => new Date().toISOString();
      console.log = (...args) => {
        try { appendFileSync(config.logFile, stamp() + ' INFO  ' + args.map((item) => typeof item === 'string' ? item : JSON.stringify(item)).join(' ') + '\n'); } catch { }
        originalLog(...args);
      };
      console.error = (...args) => {
        try { appendFileSync(config.logFile, stamp() + ' ERROR ' + args.map((item) => typeof item === 'string' ? item : JSON.stringify(item)).join(' ') + '\n'); } catch { }
        originalError(...args);
      };
    } catch { /* журнал не критичен: работаем без него */ }
  }
  runtime.orchestrator.start();
  runtime.server.listen(config.port, config.host, () => {
    console.log(`2AOS Core listening on http://${config.host}:${config.port}`);
    console.log(`OpenAPI: http://${config.host}:${config.port}/openapi.json`);
    if (runtime.store.bootstrapCredentials?.apiKey) console.log(`Bootstrap owner API key (shown once): ${runtime.store.bootstrapCredentials.apiKey}`);
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    for (const client of runtime.hostClients.values()) await client.stop();
    await runtime.orchestrator.shutdown();
    runtime.server.close(() => { runtime.store.close(); process.exit(0); });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
} else if (command === 'verify') {
  const runtime = createRuntime(createConfig());
  console.log(JSON.stringify(runtime.store.verifyAudit('tenant_default'), null, 2));
  runtime.store.close();
} else if (command === 'catalog') {
  const runtime = createRuntime(createConfig());
  console.log(JSON.stringify(runtime.catalog.map((agent) => ({ slug: agent.slug, name: agent.name, price: agent.pricing })), null, 2));
  runtime.store.close();
} else if (command === 'pack') {
  const directory = resolve(args[0] || '.');
  const entries = {};
  for (const file of walk(directory)) entries[relative(directory, file).replaceAll('\\', '/')] = readFileSync(file);
  if (!entries['manifest.json']) throw new Error('manifest.json is required at package root');
  const output = resolve(args[1] || `${JSON.parse(entries['manifest.json'].toString()).slug || 'agent'}.zip`);
  writeFileSync(output, zip(entries));
  console.log(output);
} else if (command === 'sign') {
  const [privateKeyPath, manifestPath] = args;
  if (!privateKeyPath || !manifestPath) throw new Error('Usage: 2aos sign <private-key.pem> <manifest.json>');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  delete manifest.signature;
  const digest = sha256Prefixed(canonicalJson(manifest));
  const keyText = readFileSync(privateKeyPath);
  const key = privateKeyPath.endsWith('.der') ? createPrivateKey({ key: keyText, format: 'der', type: 'pkcs8' }) : createPrivateKey(keyText);
  manifest.signature = sign(null, Buffer.from(digest), key).toString('base64');
  writeFileSync(manifestPath, `${canonicalJson(manifest)}\n`);
  console.log(digest);
} else if (command === 'bundle') {
  const { buildBundle } = await import('./2aos-bundle.mjs');
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) options[key] = true;
    else { options[key] = next; i++; }
  }
  const result = buildBundle(options);
  console.log(result.output);
  console.log(JSON.stringify(result.manifest, null, 2));
} else if (command === 'selftest') {
  const runtime = createRuntime(createConfig());
  const slug = args[0];
  if (!slug) {
    console.log(JSON.stringify(runtime.quality.list({ tenantId: 'tenant_default' }).map((task) => ({ agent: task.agentSlug, status: task.status })), null, 2));
  } else {
    const report = await runtime.quality.selfcheck({ tenantId: 'tenant_default', actor: 'cli', agentSlug: slug });
    console.log(JSON.stringify(report, null, 2));
  }
  runtime.store.close();
} else {
  console.log('Usage: 2aos [start|verify|catalog|pack <dir> [output.zip]|sign <private-key.pem> <manifest.json>|bundle --agents a,b|selftest <slug>]');
}
function* walk(directory) {
  for (const name of readdirSync(directory)) {
    const path = resolve(directory, name), stat = statSync(path);
    if (stat.isDirectory()) yield* walk(path);
    else if (stat.isFile()) yield path;
  }
}
