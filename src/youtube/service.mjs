/* Сервисный слой YouTube: связывает коннектор, квоту, состояние и настройки.
   Один экземпляр на ядро; конкретный канал выбирается по интеграции арендатора. */
import { canonicalJson, sha256 } from '../util.mjs';
import { decryptJson } from '../security.mjs';
import { YouTubeAuth } from './oauth.mjs';
import { YouTubeClient } from './client.mjs';
import { QuotaLedger } from './quota.mjs';
import { YouTubeState } from './state.mjs';
import { YouTubeSettings } from './settings.mjs';
import { createHttpTransport } from './http.mjs';
import { createMockTransport } from './mock.mjs';

export class YouTubeService {
  constructor({ store, config } = {}) {
    this.store = store;
    this.config = config;
    this.clients = new Map();
  }

  /** Настройки YouTube-агента для арендатора. */
  settings(tenantId) {
    const state = new YouTubeState({ store: this.store, tenantId });
    return { state, settings: new YouTubeSettings({ store: this.store, state, tenantId }) };
  }

  /** Подключённая интеграция YouTube арендатора (расшифрованная). */
  integration(tenantId) {
    const row = this.store.get(
      "SELECT * FROM integrations WHERE tenant_id=? AND kind='youtube' AND enabled=1 ORDER BY created_at LIMIT 1",
      tenantId,
    );
    if (!row) return null;
    return { integration: row, config: decryptJson(row.config_encrypted, this.config.masterKey) };
  }

  /** Клиент под конкретную интеграцию. Кэш по хэшу конфигурации. */
  clientFor(tenantId, integrationConfig) {
    const key = sha256(canonicalJson(integrationConfig || {}));
    if (this.clients.has(key)) return this.clients.get(key);
    /* В тестовом режиме доступа к Google нет: токен не нужен. */
    const auth = integrationConfig?.mock
      ? { accessToken: async () => 'mock-token', configured: true, reset() {} }
      : new YouTubeAuth({ config: integrationConfig, allowedEndpoints: this.config.allowedEndpoints });
    const quota = new QuotaLedger({ store: this.store, limit: this.config.youtube?.quotaLimit || 10000 });
    const transport = integrationConfig?.mock
      ? createMockTransport({ scenario: integrationConfig.mockScenario || 'normal' })
      : createHttpTransport({ allowedEndpoints: this.config.allowedEndpoints });
    const client = new YouTubeClient({ auth, quota, transport, tenantId });
    this.clients.set(key, client);
    return client;
  }

  /**
   * Исполнение операции из очереди outbox.
   * @param {object} options
   * @param {string} options.operation youtube.comment.insert | youtube.comment.moderate
   */
  async dispatch({ operation, payload, config: integrationConfig, tenantId }) {
    const client = this.clientFor(tenantId, integrationConfig);
    if (operation === 'youtube.comment.insert') {
      const response = await client.insertComment({ parentId: payload.parentId, textOriginal: payload.textOriginal });
      const snippet = response?.snippet || {};
      return {
        provider: 'youtube',
        accepted: true,
        commentId: response?.id || null,
        /* YouTube может принять ответ и отправить его на проверку — это не ошибка. */
        heldForReview: response?.isHeldForReview === true,
        publishedAt: snippet.publishedAt || null,
        videoId: snippet.videoId || payload.videoId || null,
      };
    }
    if (operation === 'youtube.comment.moderate' || operation === 'youtube.comment.hide') {
      const status = payload.status || 'held';
      await client.setModerationStatus({ commentId: payload.commentId, status });
      return { provider: 'youtube', accepted: true, commentId: payload.commentId, status };
    }
    throw Object.assign(new Error('Unsupported YouTube operation: ' + operation), { status: 422, code: 'unsupported_operation' });
  }
}
