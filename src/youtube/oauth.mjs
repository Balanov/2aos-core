/* OAuth 2.0 для канала Заказчика.
   Токен живёт в зашифрованной интеграции, обновляется на лету и не попадает в логи.
   Истёкший refresh token — это отдельная ошибка (token_expired), а не «молчание». */
import { YouTubeError } from './errors.mjs';
import { TOKEN_URL, postForm } from './http.mjs';

const EXPIRY_MARGIN_MS = 60_000;
export const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube.force-ssl',
];

export class YouTubeAuth {
  /**
   * @param {object} options
   * @param {object} options.config конфигурация интеграции (расшифрованная)
   * @param {Set<string>} options.allowedEndpoints разрешённые адреса ядра
   */
  constructor({ config, allowedEndpoints, timeoutMs = 15000 } = {}) {
    this.config = config || {};
    this.allowedEndpoints = allowedEndpoints || new Set();
    this.timeoutMs = timeoutMs;
    this.cached = null;
  }

  get configured() {
    return Boolean(this.config.clientId && this.config.clientSecret && this.config.refreshToken);
  }

  /** Access-токен: из кэша, если он ещё жив, иначе — обмен refresh-токена. */
  async accessToken() {
    if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.token;
    if (!this.configured) {
      throw new YouTubeError('token_not_configured', 'YouTube не подключён: нужны clientId, clientSecret и refreshToken');
    }
    const data = await postForm(TOKEN_URL, {
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: this.config.refreshToken,
      grant_type: 'refresh_token',
    }, { allowedEndpoints: this.allowedEndpoints, timeoutMs: this.timeoutMs });
    const expiresIn = Number(data.expires_in) || 3600;
    this.cached = { token: data.access_token, expiresAt: Date.now() + expiresIn * 1000 - EXPIRY_MARGIN_MS };
    return this.cached.token;
  }

  /** Забыть кэш — например, после смены refresh-токена. */
  reset() { this.cached = null; }
}

/** Ссылка согласия Google: пользователь один раз нажимает «Разрешить». */
export function consentUrl({ clientId, redirectUri, scopes = OAUTH_SCOPES, state = '' }) {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  if (state) url.searchParams.set('state', state);
  return url.toString();
}

/** Обмен кода подтверждения на refresh-токен. */
export async function exchangeCode({ code, clientId, clientSecret, redirectUri, timeoutMs = 20000 }) {
  let response;
  try {
    response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new YouTubeError('token_endpoint_unavailable', 'Не удалось обратиться к серверу токенов: ' + error.name);
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const reason = (data && data.error) || ('HTTP ' + response.status);
    const code2 = reason === 'invalid_grant' ? 'token_expired' : reason === 'invalid_client' ? 'invalid_credentials' : 'token_request_failed';
    throw new YouTubeError(code2, 'Google не выдал токен: ' + ((data && data.error_description) || reason), { status: response.status, reason });
  }
  if (!data || !data.refresh_token) {
    throw new YouTubeError('token_request_failed', 'Google не вернул refresh token — повторите согласие с галкой «показывать приложениям…»');
  }
  return data;
}
