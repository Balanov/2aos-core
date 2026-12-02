/* Учёт квоты YouTube Data API.
   Квота считается на проект Google Cloud и сбрасывается в 00:00 по Pacific Time —
   поэтому день считаем в PT, а не в локальном времени машины.
   Локальный учёт — оценка расхода: он не заменяет консоль Google, но не даёт
   уйти в quotaExceeded вслепую. */

export const UNIT_READ = 1;
export const UNIT_WRITE = 50;

/** Строка дня в Pacific Time: YYYY-MM-DD. */
export function quotaDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

export class QuotaLedger {
  /**
   * @param {object} options
   * @param {object} options.store хранилище ядра
   * @param {number} [options.limit] суточный лимит юнитов на проект
   */
  constructor({ store, limit = 10000 } = {}) {
    this.store = store;
    this.limit = limit;
  }

  /** Израсходовано сегодня. */
  used(tenantId, day = quotaDay()) {
    const row = this.store.get('SELECT units FROM youtube_quota WHERE tenant_id=? AND day=?', tenantId, day);
    return row ? row.units : 0;
  }

  /** Записать потраченные юниты. */
  record(tenantId, units, day = quotaDay()) {
    this.store.run(
      'INSERT INTO youtube_quota(tenant_id,day,units,requests,updated_at) VALUES (?,?,?,1,?) ON CONFLICT(tenant_id,day) DO UPDATE SET units=units+excluded.units, requests=requests+1, updated_at=excluded.updated_at',
      tenantId, day, units, new Date().toISOString(),
    );
    return this.used(tenantId, day);
  }

  remaining(tenantId, day = quotaDay()) {
    return Math.max(0, this.limit - this.used(tenantId, day));
  }

  /** Доля израсходованной квоты: 0..1. */
  percent(tenantId, day = quotaDay()) {
    if (!this.limit) return 0;
    return this.used(tenantId, day) / this.limit;
  }

  /** Хватит ли квоты на операцию. */
  canSpend(tenantId, units) {
    return this.remaining(tenantId) >= units;
  }

  /** Сводка для отчёта и алертов. */
  summary(tenantId, day = quotaDay()) {
    const used = this.used(tenantId, day);
    return {
      day,
      limit: this.limit,
      used,
      remaining: Math.max(0, this.limit - used),
      percent: this.limit ? Math.round((used / this.limit) * 1000) / 1000 : 0,
    };
  }
}
