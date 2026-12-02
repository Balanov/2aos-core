#!/usr/bin/env node
/* Подключение агента приёма заявок с сайта: Telegram-бот менеджера и проверка агента.
   Ничего не спрашивает в терминале: настройки берутся из site-requests-config.json
   или из переменных окружения. */
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.A2OS_PORT || '8787';
const BASE = 'http://127.0.0.1:' + PORT;
const AGENT = 'site-requests';

function readEnv(name, fallback = '') {
  const file = resolve(ROOT, '.env');
  if (!existsSync(file)) return fallback;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(new RegExp('^' + name + '=(.*)$'));
    if (match) return match[1].trim();
  }
  return fallback;
}

const KEY = process.env.A2OS_ADMIN_KEY || readEnv('A2OS_ADMIN_KEY');
const configFile = resolve(ROOT, 'site-requests-config.json');
const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};
const token = process.env.TELEGRAM_TOKEN || config.telegramToken || '';
const chatId = process.env.TELEGRAM_CHAT_ID || config.telegramChatId || '';

/* Профиль клиента: товары, цены, города и правила. Подключается один раз в .env. */
function findProfile() {
  const candidates = [
    readEnv('A2OS_SITE_REQUESTS_PROFILE'),
    config.profile || '',
    'clients/tula-honey/profile.json',
  ].filter(Boolean);
  for (const candidate of candidates) {
    const file = resolve(ROOT, candidate);
    if (existsSync(file)) return { path: candidate, file };
  }
  return null;
}

/* Записываем профиль в .env: ядро читает его при каждом старте. */
function saveProfile(path) {
  const envPath = resolve(ROOT, '.env');
  const lines = existsSync(envPath) ? readFileSync(envPath, 'utf8').split(/\r?\n/) : [];
  if (lines.some((line) => line.startsWith('A2OS_SITE_REQUESTS_PROFILE='))) return false;
  lines.push('A2OS_SITE_REQUESTS_PROFILE=' + path);
  writeFileSync(envPath, lines.join('\n').replace(/\n+$/, '') + '\n', 'utf8');
  return true;
}

const say = (text) => console.log(text);

async function call(path, method = 'GET', body) {
  const response = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new Error((data && (data.message || data.error)) || ('HTTP ' + response.status));
  return data;
}

async function waitForCore() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await fetch(BASE + '/health/ready');
      if (response.ok) return true;
    } catch { /* ядро ещё поднимается */ }
    await new Promise((done) => setTimeout(done, 500));
  }
  return false;
}

async function main() {
  if (!KEY) {
    say('Нет ключа A2OS_ADMIN_KEY в .env. Сначала установите ядро.');
    process.exitCode = 2;
    return;
  }
  if (!await waitForCore()) {
    say('Ядро не отвечает на ' + BASE + ' — проверьте, что оно запущено.');
    process.exitCode = 2;
    return;
  }
  if (!token) {
    say('Не задан токен Telegram-бота. Скопируйте site-requests-config.example.json в site-requests-config.json и впишите токен и чат менеджера.');
    process.exitCode = 2;
    return;
  }
  const integration = await call('/v1/integrations', 'POST', { kind: 'telegram', name: 'telegram', config: { token, chatId } });
  say('Telegram подключён: ' + integration.id);

  /* Профиль клиента: без него агент не знает товаров и цен. */
  const profile = findProfile();
  if (profile) {
    const saved = saveProfile(profile.path);
    say('Профиль клиента: ' + profile.path + (saved ? ' (сохранён в .env)' : ' (уже подключён)'));
    if (saved) say('Перезапустите ядро, чтобы профиль заработал.');
  } else {
    say('Профиль клиента не найден: агент будет принимать заявки без знания товаров и цен.');
  }

  const check = await call('/v1/agents/' + AGENT + '/selfcheck', 'POST', {});
  say('Самопроверка агента: ' + check.passed + '/' + check.total + (check.ok ? ' — все кейсы пройдены' : ' — есть непрошедшие кейсы'));

  const test = await call('/v1/site-requests', 'POST', { sessionId: 'setup-check-' + Date.now(), message: 'Проверка подключения: нужна информация по заказу', name: 'Проверка' });
  say('Тестовая заявка: статус ' + test.status + (test.question ? ' — вопрос клиенту: ' + test.question : ''));
  say('Если Telegram подключён, менеджер сейчас получит карточку заявки.');
}

main().catch((error) => {
  say('Не получилось: ' + error.message);
  process.exitCode = 1;
});
