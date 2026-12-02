/* Состояние YouTube-агента: режим, курсors опроса, счётчики ошибок.
   Всё лежит в SQLite рядом с остальным состоянием ядра — переживает перезапуск. */
import { canonicalJson, nowIso } from '../util.mjs';

export class YouTubeState {
  constructor({ store, tenantId }) {
    this.store = store;
    this.tenantId = tenantId;
  }

  get(key, fallback = null) {
    const row = this.store.get('SELECT value FROM youtube_state WHERE tenant_id=? AND key=?', this.tenantId, key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return row.value; }
  }

  set(key, value) {
    this.store.run(
      'INSERT INTO youtube_state(tenant_id,key,value,updated_at) VALUES (?,?,?,?) ON CONFLICT(tenant_id,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
      this.tenantId, key, canonicalJson(value), nowIso(),
    );
    return value;
  }

  remove(key) {
    this.store.run('DELETE FROM youtube_state WHERE tenant_id=? AND key=?', this.tenantId, key);
  }

  /** Счётчик с увеличением: используется для ошибок вставки и лимитов в час. */
  bump(key, amount = 1) {
    const next = Number(this.get(key, 0)) + amount;
    this.set(key, next);
    return next;
  }

  reset(key) { this.set(key, 0); }
}
