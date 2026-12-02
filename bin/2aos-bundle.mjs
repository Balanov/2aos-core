#!/usr/bin/env node
/**
 * Сборка клиентского бандла 2AOS: ядро + выбранные агенты + манифест установки.
 * Клиент скачивает ZIP, запускает install-скрипт и работает локально.
 *
 *   node bin/2aos.mjs bundle --agents chat-voice,invoice-ocr --tenant "ООО Ромашка" \
 *        --key a2os_xxx --trial-days 7 --out 2aos-client.zip
 */
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { zip } from '../src/agents/pptx.mjs';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, relative, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, nowIso } from '../src/util.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('--')) { out._.push(token); continue; }
    const key = token.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(resolve(ROOT, relativePath), 'utf8'));
}

/* .env студии клиенту не отдаём: в нём могут быть ключи и локальные настройки. */
function collect(directory, skip = new Set(['.git', 'node_modules', '.2aos', 'tests', '.tmp', '.tools', '.kimi', '.cache', 'references', 'website-source', 'tools', '.env', '2aos-client.json', 'youtube-config.json', 'leads.md', 'requests.md', 'logs', '.2aos-testbed', 'clients', 'knowledge'])) {
  const entries = {};
  for (const name of readdirSync(directory)) {
    if (skip.has(name)) continue;
    const path = resolve(directory, name);
    const stat = statSync(path);
    if (stat.isDirectory()) Object.assign(entries, collect(path, skip));
    else if (stat.isFile()) entries[relative(ROOT, path).replaceAll('\\', '/')] = readFileSync(path);
  }
  return entries;
}

/* Инструкция клиента — по тому агенту, который в комплекте. */
const CLIENT_READMES = [
  { slug: 'alarm-clock', file: 'client-kit/README-КЛИЕНТ-ALARM-CLOCK.md' },
  { slug: 'site-requests', file: 'client-kit/README-КЛИЕНТ-SITE-REQUESTS.md' },
  { slug: 'youtube-comments', file: 'client-kit/README-КЛИЕНТ-YOUTUBE.md' },
];

const MODEL_SETUP_PS = 'Write-Host "Готовлю локальную модель 2AOS — это нужно, чтобы агенты работали сразу..." ; node bin/2aos-setup.mjs --install-runtime --pull';
const NO_MODEL_PS = 'Write-Host "Локальная модель этому комплекту не нужна — пропускаю её загрузку."';
const MODEL_SETUP_SH = 'echo "Готовлю локальную модель 2AOS — это нужно, чтобы агенты работали сразу..." && node bin/2aos-setup.mjs --install-runtime --pull || echo "Локальная модель не поднялась: часть задач (перевод, зрение) потребует модели."';
const NO_MODEL_SH = 'echo "Локальная модель этому комплекту не нужна — пропускаю её загрузку."';
const INSTALL_SH = `#!/usr/bin/env bash
# Запуск 2AOS у клиента. Один шаг.
#   ./install.sh [ссылка-на-манифест]
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Нужен Node.js 24 или новее: https://nodejs.org"
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Нужен Node.js 24 или новее (сейчас $(node -v))"
  exit 1
fi

MANIFEST_URL="\${1:-}"
if [ -n "$MANIFEST_URL" ]; then
  echo "Получаю манифест запуска..."
  curl -fsSL "$MANIFEST_URL" -o 2aos-client.json
fi
if [ ! -f 2aos-client.json ]; then
  echo "Не найден манифест 2aos-client.json — запустите install.sh со ссылкой из CRM."
  exit 1
fi

export A2OS_ADMIN_KEY="$(node -p 'require("./2aos-client.json").apiKey')"
export A2OS_PORT="\${A2OS_PORT:-8787}"
export A2OS_HOST="\${A2OS_HOST:-127.0.0.1}"
# профиль клиента: товары, цены и правила агента
PROFILE_PATH="$(node -p 'require("./2aos-client.json").clientProfile || ""')"
if [ -n "$PROFILE_PATH" ]; then
  export A2OS_SITE_REQUESTS_PROFILE="$PROFILE_PATH"
  touch .env
  grep -q '^A2OS_SITE_REQUESTS_PROFILE=' .env || echo "A2OS_SITE_REQUESTS_PROFILE=$PROFILE_PATH" >> .env
fi
# адрес CRM: по нему ядро узнаёт про оплату и блокирует агентов, если срок вышел
ENT_URL="$(node -p 'const m=require("./2aos-client.json"); m.entitlementUrl || (m.token ? (m.feedback||"").replace(/\/api\/feedback\.php$/,"/api/client-manifest.php?token="+m.token) : "")')"
[ -n "$ENT_URL" ] && export A2OS_ENTITLEMENT_URL="$ENT_URL"

__MODEL_SETUP_SH__
echo ""
echo "Запускаю 2AOS на http://$A2OS_HOST:$A2OS_PORT ..."
node bin/2aos.mjs start &
CORE_PID=$!
trap 'kill $CORE_PID 2>/dev/null || true' EXIT

sleep 3
node bin/2aos-client-setup.mjs
echo
echo "Готово. Ядро работает: http://$A2OS_HOST:$A2OS_PORT"
echo "Открываю интерфейс установки: http://$A2OS_HOST:$A2OS_PORT/"
( sleep 2; open "http://$A2OS_HOST:$A2OS_PORT/" >/dev/null 2>&1 || xdg-open "http://$A2OS_HOST:$A2OS_PORT/" >/dev/null 2>&1 || true ) &
echo "Свою обратную связь можно отправлять прямо здесь: node bin/2aos-client.mjs feedback \\"не работает распознавание счетов\\""
`;

const INSTALL_PS1 = `# Запуск 2AOS у клиента (Windows). Один шаг.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Нужен Node.js 24 или новее: https://nodejs.org"
  exit 1
}
$major = [int]((node -p 'process.versions.node.split(".")[0]'))
if ($major -lt 24) { Write-Host "Нужен Node.js 24 или новее (сейчас $(node -v))"; exit 1 }

$manifestUrl = $args[0]
if ($manifestUrl) {
  Write-Host "Получаю манифест запуска..."
  Invoke-WebRequest -Uri $manifestUrl -OutFile "$PSScriptRoot/2aos-client.json"
}
if (-not (Test-Path "$PSScriptRoot/2aos-client.json")) {
  Write-Host "Не найден манифест 2aos-client.json — запустите install.ps1 со ссылкой из CRM."
  exit 1
}
$clientManifest = Get-Content (Join-Path $PSScriptRoot '2aos-client.json') -Raw | ConvertFrom-Json
$env:A2OS_ADMIN_KEY = $clientManifest.apiKey
# Ключ клиента сохраняем в .env: иначе панель после перезагрузки не увидит ядро.
$envPath = Join-Path $PSScriptRoot '.env'
$envLines = @()
if (Test-Path $envPath) { $envLines = @(Get-Content $envPath) }
if (-not ($envLines | Where-Object { $_ -match '^A2OS_ADMIN_KEY=' })) { $envLines += 'A2OS_ADMIN_KEY=' + $clientManifest.apiKey }
[System.IO.File]::WriteAllLines($envPath, $envLines)
$entUrl = $clientManifest.entitlementUrl
if (-not $entUrl -and $clientManifest.token -and $clientManifest.feedback) {
    $entUrl = $clientManifest.feedback -replace '/api/feedback\.php$', '/api/client-manifest.php?token=' + $clientManifest.token
}
if ($entUrl) { $env:A2OS_ENTITLEMENT_URL = $entUrl }
$env:A2OS_PORT = if ($env:A2OS_PORT) { $env:A2OS_PORT } else { '8787' }
$env:A2OS_HOST = if ($env:A2OS_HOST) { $env:A2OS_HOST } else { '127.0.0.1' }
# профиль клиента: товары, цены и правила агента
if ($clientManifest.clientProfile) {
    $env:A2OS_SITE_REQUESTS_PROFILE = $clientManifest.clientProfile
    if (-not ($envLines | Where-Object { $_ -match '^A2OS_SITE_REQUESTS_PROFILE=' })) { $envLines += 'A2OS_SITE_REQUESTS_PROFILE=' + $clientManifest.clientProfile }
    [System.IO.File]::WriteAllLines($envPath, $envLines)
    Write-Host "[OK] Профиль клиента подключён: $($clientManifest.clientProfile)"
}

__MODEL_SETUP__
Write-Host ""
Write-Host "Запускаю 2AOS на http://$env:A2OS_HOST:$env:A2OS_PORT ..."
$job = Start-Process -FilePath 'node' -ArgumentList 'bin/2aos.mjs','start' -PassThru -NoNewWindow
Start-Sleep -Seconds 3
node bin/2aos-client-setup.mjs
Write-Host ""
Write-Host "Готово. Ядро работает: http://$env:A2OS_HOST:$env:A2OS_PORT"
Write-Host "Остановить: Stop-Process -Id $($job.Id)"
Start-Process "http://$($env:A2OS_HOST):$($env:A2OS_PORT)/"

`;

const CLIENT_CLI = `#!/usr/bin/env node
/** Клиентский помощник: применяет манифест установки и отправляет обратную связь. */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(resolve(ROOT, '2aos-client.json'), 'utf8'));
const base = process.env.A2OS_CLIENT_BASE || 'http://127.0.0.1:' + (process.env.A2OS_PORT || '8787');
const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + manifest.apiKey };

async function call(path, method = 'GET', body) {
  const response = await fetch(base + path, { method, headers: auth, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new Error((data && (data.message || data.error)) || ('HTTP ' + response.status));
  return data;
}

const command = process.argv[2] || 'apply';

async function exchange() {
  try {
    const result = await call('/v1/client/exchange', 'POST', { token: manifest.token, apiKey: manifest.apiKey, entitlementUrl: manifest.entitlementUrl });
    if (result.agents && result.agents.length) manifest.agents = result.agents;
    console.log('CRM подтвердил установку, агентов в договоре:', manifest.agents.length);
  } catch (error) {
    console.log('CRM не подтвердил установку (' + error.message + ') — продолжаю с ключом из манифеста.');
  }
}

if (command === 'apply') {
  await exchange();
  for (const agent of manifest.agents) {
    try {
      const quote = await call('/v1/installations/quote', 'POST', { agentSlug: agent.slug, trialDays: agent.trialDays });
      await call('/v1/approvals/' + quote.approvalId + '/approve', 'POST', { digest: quote.digest });
      console.log('подключён:', agent.name, '· пробный период', agent.trialDays, 'дн.');
    } catch (error) {
      console.log('не удалось подключить', agent.name + ':', error.message);
    }
  }
  const installations = await call('/v1/installations');
  console.log('установлено агентов:', (installations.installations || []).length);
  console.log('пробный период заканчивается:', (installations.installations || [])[0]?.trial_ends_at || '—');
} else if (command === 'feedback') {
  const symptom = process.argv.slice(3).join(' ') || 'не работает';
  const agent = manifest.agents[0]?.slug;
  const result = await call('/v1/feedback', 'POST', { agentSlug: agent, symptom, source: 'client', channel: 'cli' });
  console.log('принято. Задача студии:', result.taskId);
  console.log('следующий вопрос:', result.nextQuestion || '—');
} else if (command === 'status') {
  const installations = await call('/v1/installations');
  console.log(JSON.stringify(installations, null, 2));
} else {
  console.log('Использование: 2aos-client.mjs apply | feedback <текст> | status');
}
`;

const README_CLIENT = `# 2AOS — запуск у клиента

Этот комплект собран для вас: ядро 2AOS и выбранные агенты.

## Что сделать

1. Установите Node.js 24 или новее: https://nodejs.org
2. Распакуйте архив в отдельную папку.
3. Запустите:
   - Linux/macOS: \`./install.sh\`
   - Windows: \`.\`install.ps1\` (или \`powershell -ExecutionPolicy Bypass -File install.ps1\`)

Скрипт сам поднимет ядро, подключит выбранных агентов с бесплатным пробным периодом и покажет, когда он закончится.

Агенты в комплекте:
${'```'}
${'{{#agents}}'}
- {{name}} — пробный период {{trialDays}} дн.
${'{{/agents}}'}
${'```'}

## Обратная связь

Если что-то работает не так, сообщите прямо здесь:

\`\`\`bash
node bin/2aos-client.mjs feedback "не распознаёт сумму в счёте"
\`\`\`

Разбор ведётся по методу «5 почему»: студия найдёт причину, исправит агента и проверит исправление на эталонных примерах. Ваша задача — честно сказать, что не так: это самая ценная информация для доработки.

## Данные

Всё работает локально: ваши документы, переписка и клиенты не покидают компьютер. Наружу уходят только обезличенные сигналы спроса — и только если вы их разрешили.
`;

function renderReadme(agents) {
  const list = agents.map((agent) => `- ${agent.name} — пробный период ${agent.trialDays} дн.`).join('\n');
  return `# 2AOS — запуск у клиента

Этот комплект собран для вас: ядро 2AOS и выбранные агенты.

## Что сделать

1. Установите Node.js 24 или новее: https://nodejs.org
2. Распакуйте архив в отдельную папку.
3. Запустите:
   - Linux/macOS: \`./install.sh\`
   - Windows: \`powershell -ExecutionPolicy Bypass -File install.ps1\`

Скрипт сам поднимет ядро, подключит выбранных агентов с бесплатным пробным периодом и покажет, когда он закончится.

Агенты в комплекте:
${list}

## Обратная связь

Если что-то работает не так, сообщите прямо здесь:

\`\`\`bash
node bin/2aos-client.mjs feedback "не распознаёт сумму в счёте"
\`\`\`

Разбор ведётся по методу «5 почему»: студия найдёт причину, исправит агента и проверит исправление на эталонных примерах. Ваша задача — честно сказать, что не так: это самая ценная информация для доработки.

## Данные

Всё работает локально: ваши документы, переписка и клиенты не покидают компьютер. Наружу уходят только обезличенные сигналы спроса — и только если вы их разрешили.
`;
}

function buildBundle(options) {
  const agents = String(options.agents || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (!agents.length && !options.generic) throw new Error('Укажите агентов: --agents chat-voice,invoice-ocr');
  const catalog = readJson('catalog/agents.json');
  const chosen = agents.map((slug) => {
    const agent = catalog.find((item) => item.slug === slug);
    if (!agent) throw new Error('Неизвестный агент: ' + slug);
    return agent;
  });
  const trialDays = Number(options['trial-days'] || options.trialDays || 0);
  const generic = Boolean(options.generic);
  const manifest = {
    schemaVersion: '2aos.client-bundle/v1',
    createdAt: nowIso(),
    tenant: { name: String(options.tenant || 'Клиент'), region: String(options.region || '') },
    apiKey: String(options.key || ''),
    trialDays,
    agents: chosen.map((agent) => ({
      slug: agent.slug,
      name: agent.name,
      cluster: agent.cluster,
      trialDays: agent.launchDays || trialDays,
      launchDays: agent.launchDays,
      monthlyMinor: agent.pricing?.monthlyMinor ?? null,
      setupMinor: agent.pricing?.setupMinor ?? null,
      hardware: agent.hardware || '',
    })),
    feedback: { url: String(options['feedback-url'] || ''), channel: String(options['feedback-channel'] || 'crm') },
    /* Профиль клиента: товары, цены и правила. Подключается на старте ядра. */
    clientProfile: String(options.profile || '').replaceAll('\\', '/'),
    core: { version: '0.2.0', host: '127.0.0.1', port: 8787, node: '>=24' },
  };

  const entries = collect(ROOT);
  /* Профиль клиента кладём в комплект: без него агент работает, но не знает товаров и цен. */
  const profileOption = String(options.profile || '').trim();
  if (profileOption) {
    const profileFile = resolve(ROOT, profileOption);
    if (!existsSync(profileFile)) throw new Error('Профиль клиента не найден: ' + profileOption);
    const profileDir = dirname(profileFile);
    for (const name of readdirSync(profileDir)) {
      const path = resolve(profileDir, name);
      if (statSync(path).isFile()) entries[relative(ROOT, path).replaceAll('\\', '/')] = readFileSync(path);
    }
  }
  /* Локальная модель нужна только тем агентам, которые к ней обращаются. */
  const selftests = readJson('catalog/selftests.json');
  const needsModel = chosen.some((agent) => (selftests[agent.slug] || []).some((item) => item.requiresModel));
  if (!generic) entries['2aos-client.json'] = Buffer.from(`${canonicalJson(manifest)}\n`, 'utf8');
  entries['bin/2aos-client.mjs'] = Buffer.from(CLIENT_CLI, 'utf8');
  entries['install.sh'] = Buffer.from(INSTALL_SH.replace('__MODEL_SETUP_SH__', needsModel ? MODEL_SETUP_SH : NO_MODEL_SH), 'utf8');
  entries['install.ps1'] = Buffer.from(INSTALL_PS1.replace('__MODEL_SETUP__', needsModel ? MODEL_SETUP_PS : NO_MODEL_PS), 'utf8');
  entries['README-КЛИЕНТ.md'] = Buffer.from(renderReadme(manifest.agents), 'utf8');
  if (generic) {
    entries['README-КЛИЕНТ.md'] = Buffer.from(renderReadme([]), 'utf8')
      .toString('utf8').replace('Агенты в комплекте:', 'Агенты подключаются манифестом запуска из CRM.').replace(/\n- .*\n/g, '\n');
  }
  /* Клиенту нужен его README, а не разработческий. */
  delete entries['README.md'];
  /* Инструкция клиента — по агенту, который в комплекте. */
  const clientReadme = CLIENT_READMES.find((item) => agents.includes(item.slug)) || CLIENT_READMES[CLIENT_READMES.length - 1];
  delete entries['README.md'];
  try { entries['README.md'] = readFileSync(resolve(ROOT, clientReadme.file)); } catch { }
  delete entries['package-lock.json'];

  const output = resolve(options.out || '2aos-client.zip');
  writeFileSync(output, zip(entries));
  return { output, manifest, files: Object.keys(entries).length };
}

export { buildBundle };

if (process.argv[1] && process.argv[1].endsWith('2aos-bundle.mjs')) {
  const options = parseArgs(process.argv.slice(3));
  const result = buildBundle(options);
  console.log(result.output);
  console.log(JSON.stringify(result.manifest, null, 2));
}
