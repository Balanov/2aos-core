#!/usr/bin/env node
/* Получение доступа к каналу YouTube: один запуск вместо ручной возни с OAuth.
 *
 *   node client-kit\oauth-setup.mjs
 *
 * Что делает:
 *   1) берёт clientId и clientSecret из youtube-config.json (или спрашивает);
 *   2) открывает страницу согласия Google в вашем браузере;
 *   3) вы нажимаете «Разрешить» — это единственное действие, которое нужно вам;
 *   4) обменивает код на refresh token и подключает канал в агенте;
 *   5) проверяет доступ к вашему каналу.
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.A2OS_PORT || 8787);
const CALLBACK_PORT = 8765;
const REDIRECT = 'http://127.0.0.1:' + CALLBACK_PORT + '/oauth/callback';
const SCOPES = ['https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/youtube.force-ssl'];
const BASE = 'http://127.0.0.1:' + PORT;

function readEnvFile() {
  const file = resolve(ROOT, '.env');
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) out[match[1]] = match[2].trim();
  }
  return out;
}

async function api(path, method = 'GET', body) {
  const key = process.env.A2OS_ADMIN_KEY || readEnvFile().A2OS_ADMIN_KEY;
  const response = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new Error((data && (data.message || data.error?.message)) || ('HTTP ' + response.status));
  return data;
}

function readConfig() {
  const file = resolve(ROOT, 'youtube-config.json');
  if (!existsSync(file)) return {};
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
}

async function main() {
  const config = readConfig();
  const youtube = config.youtube || {};
  let clientId = youtube.clientId || '';
  let clientSecret = youtube.clientSecret || '';
  if (!clientId || !clientSecret) {
    console.log('В файле youtube-config.json нет clientId/clientSecret.');
    console.log('Скопируйте их из Google Cloud → API и сервисы → Учётные данные → OAuth client ID.');
    process.exitCode = 3;
    return;
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const code = url.searchParams.get('code');
    if (!code) { response.writeHead(400); response.end('no code'); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<h2>Готово</h2><p>Доступ получен. Можно закрыть окно.</p>');
    finish(code);
  });

  let finished = false;
  const finish = async (code) => {
    if (finished) return;
    finished = true;
    try {
      const token = await exchange(code, clientId, clientSecret);
      console.log('\n[OK] Токен получен, подключаю канал…');
      const result = await api('/v1/youtube/connect', 'POST', {
        clientId, clientSecret, refreshToken: token.refresh_token,
        channelId: youtube.channelId || '', channelName: youtube.channelName || '',
        telegramToken: (config.telegram || {}).token || '', telegramChatId: (config.telegram || {}).chatId || '',
      });
      console.log('[OK] Канал подключён. Проверка доступа: ' + (result.check && result.check.ok ? 'ок' : (result.check && result.check.reason) || 'не удалась'));
      console.log('Откройте панель: http://127.0.0.1:' + PORT + '/youtube');
    } catch (error) {
      console.error('[!] Не получилось: ' + error.message);
      process.exitCode = 1;
    } finally {
      server.close();
    }
  };

  await new Promise((done) => server.listen(CALLBACK_PORT, '127.0.0.1', done));
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=' + encodeURIComponent(clientId)
    + '&redirect_uri=' + encodeURIComponent(REDIRECT)
    + '&response_type=code&scope=' + encodeURIComponent(SCOPES.join(' '))
    + '&access_type=offline&prompt=consent&include_granted_scopes=true';
  console.log('Открываю страницу согласия Google. Нажмите «Разрешить» — и всё готово.');
  try {
    const { execFile } = await import('node:child_process');
    execFile('cmd', ['/c', 'start', '""', url], { windowsHide: true });
  } catch { console.log('Откройте вручную: ' + url); }
  console.log('Жду подтверждения… (окно браузера уже открыто)');
}

async function exchange(code, clientId, clientSecret) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    }).toString(),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.refresh_token) {
    throw new Error('обмен кода на токен не удался: ' + (data.error_description || data.error || ('HTTP ' + response.status)));
  }
  return data;
}

main();
