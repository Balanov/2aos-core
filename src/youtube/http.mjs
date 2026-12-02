/* Сетевой слой YouTube: только два адреса — token-сервер и сам API.
   Адреса обязаны быть в A2OS_ALLOWED_ENDPOINTS, иначе ядро их не выпустит. */
import { requestJson, assertAllowedUrl } from '../http.mjs';
import { YouTubeError, mapApiError } from './errors.mjs';

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const API_BASE = 'https://www.googleapis.com/youtube/v3';

/** Транспорт реального API: возвращает `{status, data}` даже для ошибочного ответа. */
export function createHttpTransport({ allowedEndpoints, timeoutMs = 30000 } = {}) {
  return async ({ url, method = 'GET', body, headers = {} }) => {
    try {
      const response = await requestJson(url, { method, body, headers, allowedEndpoints, timeoutMs });
      return { status: response.status, data: response.data };
    } catch (error) {
      /* requestJson прячет тело ошибки в details — достаём его, чтобы понять причину. */
      if (error && error.code === 'endpoint_error' && error.details) {
        return { status: error.details.status || 500, data: error.details.body };
      }
      throw error;
    }
  };
}

/** Обмен refresh-токена на access-токен: form-encoded, как требует OAuth 2.0. */
export async function postForm(url, fields, { allowedEndpoints, timeoutMs = 15000 } = {}) {
  assertAllowedUrl(url, allowedEndpoints);
  const body = new URLSearchParams(fields).toString();
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new YouTubeError('token_endpoint_unavailable', `Не удалось обратиться к серверу токенов: ${error.name}`);
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const reason = (data && data.error) || `HTTP ${response.status}`;
    /* invalid_grant и invalid_client — доступ не восстановить автоматически. */
    const code = reason === 'invalid_grant' ? 'token_expired' : reason === 'invalid_client' ? 'invalid_credentials' : 'token_request_failed';
    throw new YouTubeError(code, `Сервер токенов отклонил запрос: ${reason}`, { status: response.status, reason, apiMessage: (data && data.error_description) || '' });
  }
  require2(data && data.access_token, 'token_response_invalid');
  return data;
}

function require2(condition, code) {
  if (!condition) throw new YouTubeError(code, 'Сервер токенов не вернул access_token');
}

/** Проверка, что ошибка — это ошибка API, а не обрыв сети. */
export function isApiFailure(status, body) {
  if (status >= 200 && status < 300) return null;
  return mapApiError(status, body);
}
