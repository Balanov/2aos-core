/* Передача заявки менеджеру.

   Куда уходит заявка:
   - строка в базе ядра (site_requests) — состояние и история диалога;
   - строка в таблице leads — единый список заявок, который уже читает CRM;
   - обычный файл requests.md рядом с агентом — его открывают без 2AOS;
   - карточка в Telegram — менеджеру, с кнопкой «Взять в работу».

   Если Telegram не подключён, заявка всё равно сохраняется: агент не теряет
   клиента из-за недоступного канала. */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalJson, id, nowIso } from '../util.mjs';
import { SLOT_LABELS } from './slots.mjs';

const HEADER = '# Заявки с сайта\n\nФайл создан агентом автоматически. Одна строка таблицы — одна заявка.\n';

function escapeCell(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

/** Деньги в рублях: 89000 -> «890 ₽». */
export function formatMoney(minor) {
  const value = Number(minor);
  if (!Number.isFinite(value)) return '';
  return (value / 100).toLocaleString('ru-RU') + ' ₽';
}

/** Строка заявки в таблице. */
export function formatRequestRow(request) {
  const cells = [
    escapeCell(request.createdAt || ''),
    escapeCell(request.name || ''),
    escapeCell(request.contact || ''),
    escapeCell(request.need || ''),
    escapeCell(request.quantity || ''),
    escapeCell(request.priority === 'high' ? 'срочная' : request.bulk ? 'оптовая' : 'обычная'),
    escapeCell(request.status || 'новая'),
    escapeCell([request.city, request.way].filter(Boolean).join(', ')),
  ];
  return '| ' + cells.join(' | ') + ' |';
}

function ensureFile(file) {
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true });
  const columns = '| Дата | Клиент | Контакт | Запрос | Объём | Приоритет | Статус | Доставка |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n';
  appendFileSync(file, HEADER + columns, 'utf8');
}

/** Дописать заявку в файл клиента. */
export function appendRequest(file, request) {
  if (!file) return null;
  ensureFile(file);
  appendFileSync(file, formatRequestRow(request) + '\n', 'utf8');
  return { file, request };
}

/** Прочитать заявки из файла — для проверки и отчёта. */
export function readRequests(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|') && !line.includes('---') && !line.includes('Дата |'))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}

/** Карточка заявки для менеджера: всё, что нужно, чтобы ответить клиенту. */
export function managerCard(request) {
  const lines = [
    'Новая заявка с сайта',
    request.priority === 'high' ? 'Срочная: да' : 'Клиент: ' + (request.name || 'не указано'),
  ];
  if (request.priority === 'high') lines.push('Клиент: ' + (request.name || 'не указано'));
  lines.push('Контакт: ' + (request.contact || 'не указан'));
  if (request.company) lines.push('Компания: ' + request.company);
  lines.push('Запрос: ' + (request.need || 'не указан'));
  if (request.quantity) lines.push('Объём: ' + request.quantity + (request.unit ? ' ' + request.unit : ''));
  if (request.size) lines.push('Фасовка: ' + request.size);
  if (request.bulk && request.priority !== 'high') lines.push('Оптовая заявка');
  if (request.genericItem) lines.push('Сорт не указан — уточните у клиента');
  if (request.priceMinor) {
    lines.push('Ориентир по прайсу: ' + formatMoney(request.priceMinor) + (request.priceNote ? ' (' + request.priceNote + ')' : '') + ' — уточните актуальную цену');
  }
  if (request.askedPrice) lines.push('Клиент спрашивает цену — ответьте лично');
  if (request.city) lines.push('Город доставки: ' + request.city);
  if (request.way) lines.push('Получение: ' + request.way);
  if (request.delivery) lines.push('Срок: ' + request.delivery);
  if (request.page) lines.push('Страница: ' + request.page);
  if (request.note) lines.push('Комментарий: ' + request.note);
  if (request.missing?.length) lines.push('Не хватает данных: ' + request.missing.map((key) => SLOT_LABELS[key] || key).join(', '));
  lines.push('ID заявки: ' + request.id);
  lines.push('Принято: ' + (request.createdAt || nowIso()));
  return lines.join('\n');
}

/** Кнопка менеджера: «Взять в работу». */
export function requestKeyboard(requestId) {
  return { inline_keyboard: [[{ text: 'Взять в работу', callback_data: 'sr:take:' + requestId }]] };
}

/** Заявка попадает в общий список лидов ядра. */
export function saveLead(store, tenantId, request) {
  const leadId = id('lead');
  const payload = canonicalJson({
    source: 'site',
    sessionId: request.sessionId || null,
    need: request.need || '',
    quantity: request.quantity ?? null,
    unit: request.unit ?? null,
    size: request.size || null,
    delivery: request.delivery || null,
    city: request.city || null,
    way: request.way || null,
    bulk: request.bulk === true,
    askedPrice: request.askedPrice === true,
    priceMinor: request.priceMinor ?? null,
    page: request.page || null,
    priority: request.priority || 'normal',
    requestId: request.id || null,
  });
  store.run(
    'INSERT INTO leads(id,tenant_id,kind,name,contact,email,company,payload_json,referral_code,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    leadId, tenantId, 'site-request', request.name || 'Клиент с сайта', request.contact || '', request.email || '',
    request.company || '', payload, null, nowIso(),
  );
  return leadId;
}

/** Найти интеграцию Telegram по имени, иначе по типу. */
export function resolveTelegram(store, tenantId, name = null) {
  if (name) {
    const row = store.get('SELECT * FROM integrations WHERE tenant_id=? AND name=? AND enabled=1', tenantId, name);
    if (row) return row;
  }
  return store.get("SELECT * FROM integrations WHERE tenant_id=? AND kind='telegram' AND enabled=1 ORDER BY created_at LIMIT 1", tenantId);
}

/**
 * Отправить менеджеру в Telegram: запись в outbox + вызов коннектора.
 * Идемпотентно по ключу — повторная отправка той же заявки не дублируется.
 */
export async function notifyManager({ store, dispatcher, tenantId, text, keyboard = null, idempotencyKey, chatId = null, integrationName = null }) {
  if (!dispatcher) return { delivered: false, reason: 'dispatcher_unavailable' };
  const integration = resolveTelegram(store, tenantId, integrationName);
  if (!integration) return { delivered: false, reason: 'integration_not_configured' };
  const existing = store.get('SELECT id,status FROM outbox WHERE tenant_id=? AND idempotency_key=?', tenantId, idempotencyKey);
  if (existing) return { delivered: true, idempotent: true, outboxId: existing.id, status: existing.status };
  const outboxId = id('outbox'), time = nowIso();
  const payload = { text, ...(chatId ? { chatId } : {}), ...(keyboard ? { replyMarkup: keyboard } : {}) };
  store.run(
    'INSERT INTO outbox(id,tenant_id,integration_id,operation,payload_json,idempotency_key,status,available_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    outboxId, tenantId, integration.id, 'message.send', canonicalJson(payload), idempotencyKey, 'pending', time, time, time,
  );
  try {
    const receipt = await dispatcher.dispatch({ outboxId, tenantId, operation: 'message.send', payload });
    return { delivered: true, outboxId, receipt };
  } catch (error) {
    store.run("UPDATE outbox SET status='failed',error=?,updated_at=? WHERE id=?", String(error.message).slice(0, 1000), nowIso(), outboxId);
    return { delivered: false, reason: String(error.message), outboxId };
  }
}
