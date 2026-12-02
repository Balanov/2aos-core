#!/usr/bin/env node
/* Подключение YouTube-канала и Telegram-бота к установленному ядру.
   Запускается установщиком после старта ядра. Ничего не спрашивает:
   всё берёт из youtube-config.json рядом с этим файлом. */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.A2OS_PORT || '8787';
const BASE = 'http://127.0.0.1:' + PORT;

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

const lines = [];
const say = (text) => { lines.push(text); console.log(text); };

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
    say('НЕ НАЙДЕН A2OS_ADMIN_KEY — ядро не настроено. Запустите install-youtube.ps1.');
    process.exitCode = 2;
    return;
  }
  if (!await waitForCore()) {
    say('Ядро не отвечает на ' + BASE + ' — проверьте запуск.');
    process.exitCode = 2;
    return;
  }
  say('Ядро отвечает: ' + BASE);

  const configPath = resolve(ROOT, 'youtube-config.json');
  if (!existsSync(configPath)) {
    say('Нет файла youtube-config.json — канал не подключён.');
    say('Скопируйте youtube-config.example.json в youtube-config.json и впишите данные канала.');
    process.exitCode = 3;
    return;
  }
  let config = {};
  try {
    /* Блокнот Windows добавляет BOM — JSON.parse его не терпит. */
    config = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  }
  catch (error) { say('youtube-config.json не читается: ' + error.message); process.exitCode = 3; return; }

  /* 1. YouTube-канал. */
  if (config.youtube && config.youtube.clientId) {
    const integration = await call('/v1/integrations', 'POST', {
      kind: 'youtube',
      name: 'youtube',
      config: {
        clientId: config.youtube.clientId,
        clientSecret: config.youtube.clientSecret,
        refreshToken: config.youtube.refreshToken,
        channelId: config.youtube.channelId || '',
        channelName: config.youtube.channelName || '',
        videoIds: Array.isArray(config.youtube.videoIds) ? config.youtube.videoIds : [],
        style: config.youtube.style || {},
        mock: config.youtube.mock === true,
      },
    });
    say('YouTube подключён: интеграция ' + integration.id);
    const check = await call('/v1/integrations/' + integration.id + '/test', 'POST', {});
    say(check.ok ? 'Проверка доступа к YouTube: ок' : 'Проверка доступа к YouTube: ' + (check.reason || 'ошибка'));
  } else {
    say('В youtube-config.json нет раздела youtube — канал не подключён.');
  }

  /* 2. Telegram-бот. */
  if (config.telegram && config.telegram.token) {
    const integration = await call('/v1/integrations', 'POST', {
      kind: 'telegram',
      name: 'telegram',
      config: { token: config.telegram.token, chatId: config.telegram.chatId || '' },
    });
    say('Telegram подключён: интеграция ' + integration.id);
  } else {
    say('В youtube-config.json нет раздела telegram — уведомления придут только в отчёт.');
  }

  /* 3. Агент устанавливается как бесплатный. */
  try {
    const quote = await call('/v1/installations/quote', 'POST', { agentSlug: 'youtube-comments', trialDays: 0, monthlyMinor: 0 });
    await call('/v1/approvals/' + quote.approvalId + '/approve', 'POST', { digest: quote.digest });
    say('Агент youtube-comments подключён.');
  } catch (error) {
    say('Не удалось подключить агента: ' + error.message);
  }

  /* 4. Расписание опроса: раз в 5 минут (внутри агента своя каденция по роликам). */
  const schedules = await call('/v1/schedules', 'GET');
  const existing = (schedules.schedules || []).find((item) => item.agent_slug === 'youtube-comments');
  if (existing) {
    say('Расписание опроса уже есть (каждые ' + existing.interval_seconds + ' с).');
  } else {
    const created = await call('/v1/schedules', 'POST', { agentSlug: 'youtube-comments', type: 'run', payload: {}, intervalSeconds: 300 });
    say('Расписание опроса создано: каждые 5 минут, id ' + created.scheduleId);
  }

  /* 5. Стартовый режим — «Наблюдение»: сначала смотрим, потом отвечаем. */
  const mode = config.mode || 'observation';
  await call('/v1/youtube/mode', 'POST', { mode });
  say('Режим работы: ' + mode);

  const status = await call('/v1/youtube/status', 'GET');
  say('Квота: ' + status.quota.used + '/' + status.quota.limit + ', осталось ' + status.quota.remaining);
  say('Готово. Управление — в Telegram-боте: /mode, /report, /quota, /status.');
}

main().catch((error) => {
  console.error('Настройка не завершилась:', error.message);
  process.exitCode = 1;
});
