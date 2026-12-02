/* Режимы работы и лимиты агента.
   Режим переключается из Telegram-бота в любой момент, без перезапуска.
   Автоматический переход «Автоответ -> Черновик» — по триггерам из ТЗ. */

export const MODES = ['observation', 'draft', 'auto', 'pause'];

export const MODE_LABELS = {
  observation: 'Наблюдение',
  draft: 'Черновик',
  auto: 'Автоответ',
  pause: 'Пауза',
};

export const DEFAULT_SETTINGS = {
  mode: 'observation',
  /* Свежий ролик (до 72 часов) — опрос чаще, старый — не чаще раза в 30 минут. */
  freshWindowHours: 72,
  freshIntervalMinutes: 10,
  oldIntervalMinutes: 30,
  /* Пауза между опросами роликов в пределах окна — чтобы не совпадали все запросы. */
  intervalJitterMinutes: 5,
  /* Не больше N ответов в час: иначе YouTube считает это спамом. */
  maxRepliesPerHour: 8,
  /* Порог остатка квоты, ниже которого автосогласование отключается. */
  minQuotaPercent: 0.15,
  /* Столько ошибок вставки подряд — и мы уходим в «Черновик». */
  maxConsecutiveInsertErrors: 3,
  /* Порог для алерта владельцу об остатке квоты. */
  quotaAlertPercent: 0.8,
  /* Окно для проверки, не повторяем ли мы один и тот же ответ. */
  recentReplyWindowHours: 24,
  /* Уведомлять о лидах в режиме «Наблюдение»: по умолчанию тихо, только в отчёте. */
  leadNotifyInObservation: false,
};

export class YouTubeSettings {
  constructor({ store, state, tenantId, defaults = {} } = {}) {
    this.store = store;
    this.state = state;
    this.tenantId = tenantId;
    this.defaults = { ...DEFAULT_SETTINGS, ...defaults };
  }

  /** Текущие настройки: значения из состояния плюс значения по умолчанию. */
  all() {
    const stored = this.state.get('settings', {}) || {};
    return { ...this.defaults, ...stored };
  }

  set(patch) {
    const stored = this.state.get('settings', {}) || {};
    const merged = { ...stored, ...patch };
    this.state.set('settings', merged);
    return { ...this.defaults, ...merged };
  }

  mode() {
    const mode = this.state.get('mode', this.defaults.mode);
    return MODES.includes(mode) ? mode : this.defaults.mode;
  }

  setMode(mode) {
    if (!MODES.includes(mode)) throw new Error('Неизвестный режим: ' + mode);
    this.state.set('mode', mode);
    this.store.audit({ tenantId: this.tenantId, actor: 'youtube', action: 'youtube.mode_changed', entityType: 'youtube', entityId: 'mode', payload: { mode } });
    return mode;
  }

  /** Ручное уведомление о смене режима — в отчёте видно, что переключал человек. */
  markManualModeChange() {
    this.state.set('modeChangedBy', 'human');
  }

  modeChangedBy() {
    return this.state.get('modeChangedBy', 'system');
  }
}
