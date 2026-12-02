#!/usr/bin/env node
/* Подключение будильника на ПК клиента: установка агента, самопроверка и проверка звонка.
   Ничего не спрашивает в терминале: всё берётся из .env и из самого ядра. */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.A2OS_PORT || '8787';
const BASE = 'http://127.0.0.1:' + PORT;
const AGENT = 'alarm-clock';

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

/* Агент должен быть установлен: без установки ядро не станет планировать звонок. */
async function ensureInstalled() {
  const installations = await call('/v1/installations');
  const found = (installations.installations || []).find((item) => item.agent_slug === AGENT);
  if (found) return { installed: true, installation: found };
  const quote = await call('/v1/installations/quote', 'POST', { agentSlug: AGENT, trialDays: 0 });
  const approved = await call('/v1/approvals/' + quote.approvalId + '/approve', 'POST', { digest: quote.digest });
  return { installed: true, installation: approved };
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
  say('Ядро отвечает: ' + BASE);

  const install = await ensureInstalled();
  say('Агент «' + AGENT + '» установлен: ' + (install.installation.status || 'ok'));

  const check = await call('/v1/agents/' + AGENT + '/selfcheck', 'POST', {});
  say('Самопроверка агента: ' + check.passed + '/' + check.total + (check.ok ? ' — все кейсы пройдены' : ' — есть непрошедшие кейсы'));

  /* Проверка живого пути: будильник через две минуты и сразу снимаем его. */
  const probe = await call('/v1/alarms', 'POST', { message: 'через 2 минуты проверка связи' });
  if (probe.alarm && probe.alarm.id) {
    say('Пробный будильник поставлен: ' + probe.alarm.timeLocal + ' (' + probe.alarm.label + ')');
    await call('/v1/alarms/' + probe.alarm.id + '/cancel', 'POST', {});
    say('Пробный будильник снят — рабочее место клиента чистое.');
  } else {
    say('Пробный будильник не поставился: ' + (probe.message || 'неизвестно'));
  }

  const alarms = await call('/v1/alarms');
  say('Активных будильников: ' + (alarms.count || 0));
  say('Панель будильника: ' + BASE + '/alarm-clock');
}

main().catch((error) => {
  say('Не получилось: ' + error.message);
  process.exitCode = 1;
});
