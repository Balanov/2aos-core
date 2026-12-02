/* Состояние диалога с клиентом по заявке с сайта.

   Заявка живёт в строке site_requests: там же собранные слоты, статус и
   номер клиента. История реплик — в site_request_turns, чтобы не потерять
   контекст, когда клиент отвечает на уточняющий вопрос отдельным сообщением. */
import { canonicalJson, id, nowIso } from '../util.mjs';

/** Читаем заявку клиента вместе с её историей. */
export function loadDialog(store, tenantId, sessionId) {
  const row = store.get('SELECT * FROM site_requests WHERE tenant_id=? AND session_id=?', tenantId, sessionId);
  if (!row) return null;
  const turns = store.all('SELECT role,text,created_at FROM site_request_turns WHERE tenant_id=? AND session_id=? ORDER BY created_at', tenantId, sessionId)
    .map((turn) => ({ role: turn.role, text: turn.text, at: turn.created_at }));
  return {
    requestId: row.id,
    sessionId: row.session_id,
    status: row.status,
    slots: JSON.parse(row.payload_json || '{}').slots || {},
    sources: JSON.parse(row.payload_json || '{}').sources || {},
    history: JSON.parse(row.payload_json || '{}').history || [],
    rounds: Number(JSON.parse(row.payload_json || '{}').rounds || 0),
    turns,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Создаём или обновляем заявку клиента. */
export function saveDialog(store, tenantId, sessionId, patch = {}) {
  const time = nowIso();
  const existing = store.get('SELECT id FROM site_requests WHERE tenant_id=? AND session_id=?', tenantId, sessionId);
  const requestId = existing?.id || id('sreq');
  const payload = canonicalJson({
    slots: patch.slots || {},
    sources: patch.sources || {},
    history: patch.history || [],
    rounds: patch.rounds || 0,
    ...(patch.extra || {}),
  });
  if (existing) {
    store.run(
      'UPDATE site_requests SET status=?,name=?,contact=?,email=?,company=?,need=?,quantity=?,priority=?,page=?,payload_json=?,updated_at=? WHERE id=?',
      patch.status || 'clarifying', patch.slots?.name || '', patch.slots?.contact || '', patch.slots?.email || '',
      patch.slots?.company || '', patch.slots?.need || '', Number.isFinite(patch.slots?.quantity) ? patch.slots.quantity : null,
      patch.priority || 'normal', patch.slots?.page || '', payload, time, requestId,
    );
  } else {
    store.run(
      'INSERT INTO site_requests(id,tenant_id,session_id,status,name,contact,email,company,need,quantity,priority,page,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      requestId, tenantId, sessionId, patch.status || 'clarifying', patch.slots?.name || '', patch.slots?.contact || '',
      patch.slots?.email || '', patch.slots?.company || '', patch.slots?.need || '',
      Number.isFinite(patch.slots?.quantity) ? patch.slots.quantity : null, patch.priority || 'normal',
      patch.slots?.page || '', payload, time, time,
    );
  }
  return requestId;
}

/** Одна реплика в истории диалога. */
export function appendTurn(store, tenantId, sessionId, role, text) {
  const body = String(text || '').trim();
  if (!body) return null;
  const turnId = id('turn');
  store.run(
    'INSERT INTO site_request_turns(id,tenant_id,session_id,role,text,created_at) VALUES (?,?,?,?,?,?)',
    turnId, tenantId, sessionId, role, body, nowIso(),
  );
  return turnId;
}

/** Все заявки за день — для сводки менеджеру. */
export function requestsForDay(store, tenantId, day) {
  return store.all(
    'SELECT * FROM site_requests WHERE tenant_id=? AND substr(created_at,1,10)=? ORDER BY created_at DESC',
    tenantId, day,
  );
}

/** Заявки, которые ждут менеджера. */
export function pendingRequests(store, tenantId, limit = 20) {
  return store.all(
    "SELECT * FROM site_requests WHERE tenant_id=? AND status IN ('new','handed_off') ORDER BY created_at DESC LIMIT ?",
    tenantId, limit,
  );
}
