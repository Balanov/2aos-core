/* Хранение будильников в ядре.

   Будильник — это запись в базе: когда звонить, как часто, жив ли он.
   Ядро считает момент звонка сам (next_at), а окно на компьютере клиента
   забирает список и звонит.

   Правила, которые нельзя нарушать:
   - время звонка считается по местному времени компьютера клиента;
   - будильник не удаляется, а помечается отменённым: так видна история;
   - «перезвонить» откладывает звонок и не теряет само правило повтора. */
import { canonicalJson, id, nowIso } from '../util.mjs';
import { isoWeekday, repeatDays } from './parse.mjs';

export const ALARM_STATUSES = ['active', 'dismissed', 'cancelled'];
export const REPEAT_KINDS = ['once', 'daily', 'weekdays', 'weekends', 'weekly'];

/** Следующий момент звонка: сегодня или в ближайший подходящий день. */
export function nextOccurrence({ timeLocal, repeat = 'once', days = [] }, from = new Date(), dayOffset = 0) {
  const [hour, minute] = String(timeLocal || '00:00').split(':').map((value) => Number(value) || 0);
  const candidate = new Date(from);
  candidate.setHours(hour, minute, 0, 0);
  if (dayOffset > 0) candidate.setDate(candidate.getDate() + dayOffset);
  if (repeat === 'once') {
    if (candidate.getTime() <= from.getTime()) candidate.setDate(candidate.getDate() + 1);
    return candidate;
  }
  const allowed = repeatDays(repeat, days);
  for (let step = 0; step < 15; step++) {
    if (allowed.includes(isoWeekday(candidate)) && candidate.getTime() > from.getTime()) return candidate;
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate;
}

/** Строка в базу → объект для UI и ответа агента. */
export function toAlarm(row) {
  if (!row) return null;
  let days = [];
  try { days = JSON.parse(row.repeat_days_json || '[]'); } catch { days = []; }
  let payload = {};
  try { payload = JSON.parse(row.payload_json || '{}'); } catch { payload = {}; }
  return {
    id: row.id,
    label: row.label,
    timeLocal: row.time_local,
    hour: Number(String(row.time_local || '00:00').split(':')[0]) || 0,
    minute: Number(String(row.time_local || '00:00').split(':')[1]) || 0,
    repeat: row.repeat_kind,
    days,
    status: row.status,
    enabled: row.enabled === 1,
    nextAt: row.next_at,
    ringedAt: row.ringed_at,
    snoozeMinutes: row.snooze_minutes,
    sound: row.sound,
    source: row.source,
    payload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Создаёт будильник. */
export function saveAlarm(store, tenantId, alarm) {
  const alarmId = id('alarm');
  const time = nowIso();
  store.run(
    'INSERT INTO alarms(id,tenant_id,label,time_local,repeat_kind,repeat_days_json,status,enabled,next_at,ringed_at,snooze_minutes,sound,source,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    alarmId, tenantId, alarm.label || 'Будильник', alarm.timeLocal, alarm.repeat || 'once',
    canonicalJson(alarm.days || []), 'active', 1, alarm.nextAt, null,
    alarm.snoozeMinutes || 9, alarm.sound || 'default', alarm.source || 'agent',
    canonicalJson(alarm.payload || {}), time, time,
  );
  store.audit({ tenantId, actor: alarm.actor || 'alarm-clock', action: 'alarm.created', entityType: 'alarm', entityId: alarmId, payload: { timeLocal: alarm.timeLocal, repeat: alarm.repeat, nextAt: alarm.nextAt } });
  return toAlarm(store.get('SELECT * FROM alarms WHERE id=?', alarmId));
}

/** Точечное обновление будильника. */
export function updateAlarm(store, tenantId, alarmId, patch) {
  const row = store.get('SELECT * FROM alarms WHERE id=? AND tenant_id=?', alarmId, tenantId);
  if (!row) return null;
  const current = toAlarm(row);
  const next = { ...current, ...patch };
  store.run(
    'UPDATE alarms SET label=?,time_local=?,repeat_kind=?,repeat_days_json=?,status=?,enabled=?,next_at=?,ringed_at=?,snooze_minutes=?,sound=?,payload_json=?,updated_at=? WHERE id=? AND tenant_id=?',
    next.label, next.timeLocal, next.repeat, canonicalJson(next.days || []), next.status,
    next.enabled ? 1 : 0, next.nextAt, next.ringedAt || null, next.snoozeMinutes,
    next.sound, canonicalJson(next.payload || {}), nowIso(), alarmId, tenantId,
  );
  return toAlarm(store.get('SELECT * FROM alarms WHERE id=?', alarmId));
}

/** Все будильники клиента. */
export function listAlarms(store, tenantId, { includeClosed = false } = {}) {
  const rows = store.all('SELECT * FROM alarms WHERE tenant_id=? ORDER BY time_local, created_at', tenantId);
  return rows.map(toAlarm).filter((alarm) => includeClosed || alarm.status === 'active');
}

/** Один будильник. */
export function getAlarm(store, tenantId, alarmId) {
  return toAlarm(store.get('SELECT * FROM alarms WHERE id=? AND tenant_id=?', alarmId, tenantId));
}

/** Отмена будильника: запись остаётся, но больше не звонит. */
export function cancelAlarm(store, tenantId, alarmId) {
  const alarm = updateAlarm(store, tenantId, alarmId, { status: 'cancelled', nextAt: null, ringedAt: null });
  if (alarm) store.audit({ tenantId, actor: 'alarm-clock', action: 'alarm.cancelled', entityType: 'alarm', entityId: alarmId, payload: {} });
  return alarm;
}

/**
 * Что должно звонить прямо сейчас.
 * Будильник подходит, если момент звонка наступил (ядро успело разбудить
 * клиента) или если он только что прозвонил и его ещё не отключили.
 */
export function dueAlarms(store, tenantId, now = new Date(), { windowMinutes = 15 } = {}) {
  const nowMs = now.getTime();
  const windowMs = windowMinutes * 60_000;
  return store.all('SELECT * FROM alarms WHERE tenant_id=? AND status=?', tenantId, 'active')
    .map(toAlarm)
    .filter((alarm) => {
      if (!alarm.nextAt) return false;
      const nextMs = Date.parse(alarm.nextAt);
      if (!Number.isFinite(nextMs)) return false;
      if (nextMs <= nowMs) return true;
      if (alarm.ringedAt) {
        const ringedMs = Date.parse(alarm.ringedAt);
        if (Number.isFinite(ringedMs) && nowMs - ringedMs <= windowMs) return true;
      }
      return false;
    });
}
