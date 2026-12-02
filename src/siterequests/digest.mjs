/* Сводка за день: сколько заявок пришло, сколько ушло менеджеру.

   Заказчику нужен отчёт без Excel: одна карточка в Telegram в конце дня. */
import { requestsForDay } from './dialog.mjs';

/** Считаем день: пришло, передано, ждут уточнения, отклонено. */
export function buildDigest({ store, tenantId, day }) {
  const rows = requestsForDay(store, tenantId, day);
  const byStatus = { new: 0, handed_off: 0, clarifying: 0, rejected: 0, in_work: 0 };
  const needs = new Map();
  for (const row of rows) {
    const status = row.status || 'new';
    byStatus[status] = (byStatus[status] || 0) + 1;
    /* Отклонённый спам в «что просят» не попадает. */
    if (status === 'rejected') continue;
    const need = (row.need || 'не указан').trim();
    needs.set(need, (needs.get(need) || 0) + 1);
  }
  const topNeeds = [...needs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));
  const urgent = rows.filter((row) => row.priority === 'high').length;
  return {
    day,
    total: rows.length,
    handedOff: byStatus.handed_off || 0,
    waiting: byStatus.clarifying || 0,
    rejected: byStatus.rejected || 0,
    inWork: byStatus.in_work || 0,
    urgent,
    topNeeds,
    items: rows.filter((row) => (row.status || 'new') !== 'rejected').slice(0, 10).map((row) => ({
      id: row.id,
      at: row.created_at,
      name: row.name,
      contact: row.contact,
      need: row.need,
      quantity: row.quantity,
      priority: row.priority,
      status: row.status,
    })),
  };
}

/** Текст сводки для Telegram и для отчёта в CRM. */
export function digestText(digest) {
  const lines = [
    'Заявки с сайта за ' + digest.day,
    'Всего: ' + digest.total,
    'Передано менеджеру: ' + digest.handedOff,
    'Ждут уточнения: ' + digest.waiting,
    'В работе: ' + digest.inWork,
    'Отклонено (спам): ' + digest.rejected,
    'Срочных: ' + digest.urgent,
  ];
  if (digest.topNeeds.length) {
    lines.push('Что просят:');
    for (const item of digest.topNeeds) lines.push('— ' + item.name + ' (' + item.count + ')');
  }
  if (digest.items.length) {
    lines.push('Заявки:');
    for (const item of digest.items) {
      lines.push('— ' + (item.at || '').slice(11, 16) + ' ' + (item.name || 'без имени') + ' | ' + (item.contact || 'без контакта') + ' | ' + (item.need || 'не указан'));
    }
  }
  return lines.join('\n');
}
