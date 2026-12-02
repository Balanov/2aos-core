/* Ошибки YouTube Data API v3 в понятном виде.
   Причины из тела ответа API (`error.errors[].reason`) превращаются в код,
   по которому агент принимает решение: пауза, алерт владельцу или отказ. */

export const REASON_CODES = {
  quotaExceeded: 'quota_exceeded',
  dailyLimitExceeded: 'daily_limit_exceeded',
  insufficientPermissions: 'insufficient_permissions',
  forbidden: 'forbidden',
  channelSuspended: 'channel_suspended',
  accessNotConfigured: 'access_not_configured',
  youtubeSignupRequired: 'youtube_signup_required',
  commentsDisabled: 'comments_disabled',
  commentTextTooLong: 'comment_text_too_long',
  commentThreadNotFound: 'comment_not_found',
  invalidVideoId: 'invalid_video_id',
  rateLimitExceeded: 'rate_limit_exceeded',
  invalidCredentials: 'invalid_credentials',
  unauthorized: 'unauthorized',
};

/** Ошибка YouTube с машиночитаемым кодом: агенту и Telegram-алерту есть что показать. */
export class YouTubeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'YouTubeError';
    this.code = code;
    this.details = details;
  }
}

/** Причина из API -> наш код. Неизвестная причина не теряется, а остаётся в тексте. */
export function mapApiReason(reason, fallback = 'youtube_error') {
  return REASON_CODES[reason] || fallback;
}

/**
 * Разбор тела ошибки YouTube API.
 * `status` — HTTP-код, `body` — JSON, который вернул API.
 * @param {number} status
 * @param {object|null} body
 * @returns {YouTubeError}
 */
export function mapApiError(status, body) {
  const error = (body && body.error) || {};
  const first = Array.isArray(error.errors) && error.errors.length ? error.errors[0] : null;
  const reason = (first && first.reason) || '';
  const apiMessage = (first && first.message) || error.message || '';
  const code = mapApiReason(reason, status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'youtube_error');
  return new YouTubeError(code, apiMessage || `YouTube API вернул HTTP ${status}`, {
    status,
    reason: reason || null,
    domain: (first && first.domain) || null,
    apiMessage,
  });
}

/** Ошибки, из-за которых автоответ обязан уступить место человеку. */
export const BLOCKING_CODES = new Set([
  'quota_exceeded',
  'daily_limit_exceeded',
  'insufficient_permissions',
  'forbidden',
  'channel_suspended',
  'access_not_configured',
  'invalid_credentials',
  'unauthorized',
  'token_expired',
]);

/** Ошибки, при которых вставка не создалась: считаем подряд и переходим в «Черновик». */
export const INSERT_FAILED_CODES = new Set([
  'youtube_error',
  'rate_limit_exceeded',
  'comment_text_too_long',
  'comment_not_found',
]);

/** Понятная владельцу расшифровка кода — по ТЗ молчание недопустимо. */
export function explainCode(code, details = {}) {
  const table = {
    quota_exceeded: 'Квота YouTube исчерпана. Публикация приостановлена до сброса в 00:00 PT.',
    daily_limit_exceeded: 'Дневной лимит YouTube исчерпан. Ждём сброса квоты в 00:00 PT.',
    insufficient_permissions: 'Не хватает скоупа youtube.force-ssl. Переподключите канал с правом вставки комментариев.',
    forbidden: 'YouTube запретил операцию. Проверьте статус канала и права токена.',
    channel_suspended: 'Канал заблокирован или закрыт. Агент переведён в «Черновик».',
    access_not_configured: 'Проект Google Cloud не настроен на YouTube Data API v3.',
    invalid_credentials: 'Учётные данные YouTube отклонены. Токен требует переподключения.',
    unauthorized: 'Токен не авторизован или истёк.',
    token_expired: 'Refresh token истёк. Чаще всего причина — OAuth consent screen в статусе Testing.',
    comments_disabled: 'Комментарии под роликом отключены.',
    comment_text_too_long: 'Ответ длиннее лимита YouTube — сокращаем.',
    comment_not_found: 'Комментарий удалён или скрыт.',
    rate_limit_exceeded: 'YouTube временно ограничил частоту запросов.',
    invalid_video_id: 'Ролик не найден.',
  };
  const base = table[code] || `Ошибка YouTube: ${code}`;
  return details.reason ? `${base} (API: ${details.reason})` : base;
}
