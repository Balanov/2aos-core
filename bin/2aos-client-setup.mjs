#!/usr/bin/env node
/**
 * Установка под ключ: обмен с CRM → подключение агентов из договора → самопроверка.
 * Запускается установщиком, выводит понятный отчёт для клиента.
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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

const line = (text) => console.log(text);

async function exchange() {
  line('[1/3] Подтверждаю установку в CRM...');
  const result = await call('/v1/client/exchange', 'POST', {
    token: manifest.token,
    apiKey: manifest.apiKey,
    entitlementUrl: manifest.entitlementUrl,
  });
  if (result.agents && result.agents.length) manifest.agents = result.agents;
  line('      CRM подтвердил. Агентов в договоре: ' + manifest.agents.length);
  return result;
}

async function applyAgents() {
  line('[2/3] Подключаю агентов из договора...');
  const failed = [];
  for (const agent of manifest.agents) {
    try {
      const quote = await call('/v1/installations/quote', 'POST', { agentSlug: agent.slug, trialDays: agent.trialDays ?? 7 });
      await call('/v1/approvals/' + quote.approvalId + '/approve', 'POST', { digest: quote.digest });
      const free = Number(agent.monthlyMinor) === 0;
      line('      ✓ ' + agent.name + (free ? ' · бесплатно, доступ навсегда' : ' · пробный период ' + (agent.trialDays ?? 7) + ' дн.'));
    } catch (error) {
      failed.push(agent.name + ': ' + error.message);
      line('      ✗ ' + agent.name + ' — ' + error.message);
    }
  }
  const installations = await call('/v1/installations');
  line('      установлено агентов: ' + (installations.installations || []).length);
  return failed;
}

async function verify() {
  line('[3/3] Проверяю, что агенты работают...');
  const report = await call('/v1/setup/verify', 'POST');
  for (const item of report.results || []) {
    line('      ' + (item.ok ? '✓' : '✗') + ' ' + item.slug + ' — ' + (item.ok ? ('кейсов ' + item.passed + '/' + item.total) : (item.error || 'нужна проверка')));
  }
  line('');
  line('Готово: ' + report.ready + ' из ' + report.total + ' агентов работают.');
  return report;
}

try {
  await exchange();
  await applyAgents();
  const report = await verify();
  line('');
  line('Откройте в браузере: ' + base + '/');
  process.exitCode = report.ready === report.total ? 0 : 1;
} catch (error) {
  console.error('Установка не завершилась:', error.message);
  process.exitCode = 2;
}
