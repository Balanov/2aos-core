/* Доставка сообщений в Telegram мимо очереди согласований.
   Уведомление о лиде или карточка черновика не должны ждать человеческого
   одобрения — они и есть то, чему человек должен ответить. */
import { canonicalJson, id, nowIso } from '../util.mjs';

/** Найти интеграцию по типу и (необязательно) имени. */
export function resolveIntegration(store, tenantId, kind, name = null) {
  /* Имя важнее типа: коннектор Telegram может быть назван как угодно, но искать надо по имени. */
  if (name) {
    const row = store.get('SELECT * FROM integrations WHERE tenant_id=? AND name=? AND enabled=1', tenantId, name);
    if (row) return row;
  }
  return store.get('SELECT * FROM integrations WHERE tenant_id=? AND kind=? AND enabled=1 ORDER BY created_at LIMIT 1', tenantId, kind);
}

/**
 * Отправить сейчас: запись в outbox + вызов коннектора.
 * Идемпотентно по ключу — повторная отправка того же сообщения не дублируется.
 */
export async function deliverNow({ store, dispatcher, tenantId, kind, name = null, operation = 'message.send', payload, idempotencyKey }) {
  const integration = resolveIntegration(store, tenantId, kind, name);
  if (!integration) return { delivered: false, reason: 'integration_not_configured', kind };
  const existing = store.get('SELECT id,status FROM outbox WHERE tenant_id=? AND idempotency_key=?', tenantId, idempotencyKey);
  if (existing) return { delivered: true, idempotent: true, outboxId: existing.id, status: existing.status };
  const outboxId = id('outbox'), time = nowIso();
  store.run(
    'INSERT INTO outbox(id,tenant_id,integration_id,operation,payload_json,idempotency_key,status,available_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    outboxId, tenantId, integration.id, operation, canonicalJson(payload), idempotencyKey, 'pending', time, time, time,
  );
  try {
    const receipt = await dispatcher.dispatch({ outboxId, tenantId, operation, payload });
    return { delivered: true, outboxId, receipt };
  } catch (error) {
    store.run("UPDATE outbox SET status='failed',error=?,updated_at=? WHERE id=?", String(error.message).slice(0, 1000), nowIso(), outboxId);
    return { delivered: false, reason: String(error.message), outboxId };
  }
}

/** Клавиатура «Опубликовать / Отклонить / Правка» для карточки черновика. */
export function draftKeyboard(approvalId, digest) {
  return {
    inline_keyboard: [[
      { text: 'Опубликовать', callback_data: 'yt:approve:' + approvalId + ':' + digest },
      { text: 'Отклонить', callback_data: 'yt:reject:' + approvalId },
      { text: 'Правка', callback_data: 'yt:edit:' + approvalId },
    ]],
  };
}

/** Клавиатура подтверждения лида — менеджеру достаточно одного нажатия. */
export function leadKeyboard(leadId) {
  return { inline_keyboard: [[{ text: 'Лид взят в работу', callback_data: 'yt:lead:' + leadId }]] };
}
