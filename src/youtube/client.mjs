/* Клиент YouTube Data API v3: ровно четыре операции, которые нужны агенту.
   Стоимость операции фиксирована документацией YouTube и списывается в локальный учёт:
   чтение — 1 юнит, запись — 50 юнитов. */
import { YouTubeError, mapApiError } from './errors.mjs';
import { API_BASE } from './http.mjs';
import { UNIT_READ, UNIT_WRITE } from './quota.mjs';

export class YouTubeClient {
  /**
   * @param {object} options
   * @param {object} options.auth доступ к access-токену
   * @param {object} options.quota учёт квоты
   * @param {Function} options.transport функция ({url, method, body, headers}) -> {status, data}
   * @param {string} options.tenantId
   */
  constructor({ auth, quota, transport, tenantId } = {}) {
    this.auth = auth;
    this.quota = quota;
    this.transport = transport;
    this.tenantId = tenantId;
  }

  /** Базовый вызов API: авторизация, лимит юнитов, разбор ошибок. */
  async call({ path, method = 'GET', params = {}, body, units = UNIT_READ }) {
    if (this.quota && !this.quota.canSpend(this.tenantId, units)) {
      throw new YouTubeError('quota_exceeded', 'Дневная квота YouTube исчерпана по локальному учёту', {
        used: this.quota.used(this.tenantId), limit: this.quota.limit,
      });
    }
    const url = new URL(path.startsWith('http') ? path : API_BASE + path);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    const token = await this.auth.accessToken();
    const response = await this.transport({
      url: url.toString(),
      method,
      body,
      headers: { authorization: `Bearer ${token}` },
    });
    if (this.quota) this.quota.record(this.tenantId, units);
    const status = response.status;
    if (status < 200 || status >= 300) {
      throw mapApiError(status, response.data);
    }
    return response.data;
  }

  /** Комментарии верхнего уровня под роликом. Стоит 1 юнит. */
  listCommentThreads({ videoId, maxResults = 100, pageToken = '' } = {}) {
    return this.call({
      path: '/commentThreads',
      params: { part: 'snippet,replies', videoId, order: 'time', maxResults, pageToken },
      units: UNIT_READ,
    });
  }

  /** Ответы внутри ветки. Стоит 1 юнит. */
  listReplies({ parentId, maxResults = 100 } = {}) {
    return this.call({
      path: '/comments',
      params: { part: 'snippet', parentId, maxResults },
      units: UNIT_READ,
    });
  }

  /** Вставить ответ от имени канала. Стоит 50 юнитов. */
  insertComment({ parentId, textOriginal } = {}) {
    return this.call({
      path: '/comments',
      method: 'POST',
      params: { part: 'snippet' },
      body: { snippet: { parentId, textOriginal } },
      units: UNIT_WRITE,
    });
  }

  /** Скрыть или вернуть комментарий на проверку. Стоит 50 юнитов. */
  setModerationStatus({ commentId, status = 'held' } = {}) {
    return this.call({
      path: '/comments/setModerationStatus',
      method: 'POST',
      params: { id: commentId, status },
      units: UNIT_WRITE,
    });
  }

  /** Плейлист загрузок канала: UU + channelId без префикса UC. */
  uploadsPlaylistId(channelId) {
    const id = String(channelId || '');
    if (!id.startsWith('UC')) return null;
    return 'UU' + id.slice(2);
  }

  /** Ролики канала по плейлисту загрузок. Стоит 1 юнит за страницу. */
  listPlaylistItems({ playlistId, maxResults = 50, pageToken = '' } = {}) {
    return this.call({
      path: '/playlistItems',
      params: { part: 'snippet', playlistId, maxResults, pageToken },
      units: UNIT_READ,
    });
  }

  /** Сведения о канале: проверка, что токен видит нужный канал. Стоит 1 юнит. */
  channelsList({ channelId } = {}) {
    /* В API параметр называется mine (forMine не существует — API отвечает 400). */
    return this.call({
      path: '/channels',
      params: { part: 'snippet,contentDetails', id: channelId || undefined, mine: channelId ? undefined : 'true' },
      units: UNIT_READ,
    });
  }
}
