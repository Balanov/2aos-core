/* Опрос комментариев: какие ролики смотрим, как часто и что считать новым.
   Каденция из ТЗ: свежий ролик (до 72 часов) — чаще, старый — не чаще раза в 30 минут. */
import { nowIso } from '../util.mjs';
import { threadsToComments } from './comments.mjs';

const VIDEOS_CACHE_MS = 3600_000;

/** Список роликов канала: из настройки или из плейлиста загрузок. */
export async function resolveVideos({ client, integrationConfig, state, settings }) {
  const configured = Array.isArray(integrationConfig.videoIds) ? integrationConfig.videoIds.filter(Boolean) : [];
  const cached = state.get('videos', null);
  /* Кэш привязан к каналу: сменили канал — список роликов обновляем. */
  const cacheChannel = cached && cached.channelId ? cached.channelId : '';
  if (cached && cached.at && Date.now() - cached.at < VIDEOS_CACHE_MS && !configured.length
      && (!cacheChannel || cacheChannel === (integrationConfig.channelId || ''))) {
    return cached.items;
  }

  let items = [];
  let channelId = integrationConfig.channelId || '';
  let channelTitle = integrationConfig.channelName || '';
  /* Канал не указан — определяем по токену: это всегда аккаунт владельца. */
  if (!configured.length && !channelId) {
    try {
      const response = await client.channelsList({});
      const channel = (response.items || [])[0];
      if (channel) {
        channelId = channel.id || '';
        channelTitle = channel.snippet?.title || '';
      }
    } catch { /* канал определить не удалось — вернём пустой список */ }
  }
  if (!configured.length && channelId) {
    const playlistId = client.uploadsPlaylistId(channelId);
    if (playlistId) {
      const page = await client.listPlaylistItems({ playlistId, maxResults: 50 });
      items = (page.items || []).map((entry) => {
        const snippet = entry.snippet || {};
        return {
          id: snippet.resourceId?.videoId || snippet.videoId || '',
          title: snippet.title || '',
          publishedAt: snippet.publishedAt || '',
        };
      }).filter((video) => video.id);
      if (items.length) {
        state.set('channel', { id: channelId, title: channelTitle, at: Date.now() });
        return items;
      }
    }
    return [];
  }
  if (configured.length) {
    /* Ролики заданы вручную: подтягиваем названия из плейлиста, если он доступен. */
    const playlistId = client.uploadsPlaylistId(integrationConfig.channelId);
    const titles = new Map();
    if (playlistId) {
      try {
        const page = await client.listPlaylistItems({ playlistId, maxResults: 50 });
        for (const entry of page.items || []) {
          const snippet = entry.snippet || {};
          const videoId = snippet.resourceId?.videoId || snippet.videoId;
          if (videoId) titles.set(videoId, snippet.title || videoId);
        }
      } catch { /* плейлист недоступен — работаем с идентификаторами */ }
    }
    items = configured.map((videoId) => ({ id: videoId, title: titles.get(videoId) || videoId, publishedAt: '' }));
  } else if (integrationConfig.channelId) {
    const playlistId = client.uploadsPlaylistId(integrationConfig.channelId);
    if (!playlistId) return [];
    const page = await client.listPlaylistItems({ playlistId, maxResults: 50 });
    items = (page.items || []).map((entry) => {
      const snippet = entry.snippet || {};
      return {
        id: snippet.resourceId?.videoId || snippet.videoId || '',
        title: snippet.title || '',
        publishedAt: snippet.publishedAt || '',
      };
    }).filter((video) => video.id);
  }
  state.set('videos', { at: Date.now(), channelId: integrationConfig.channelId || '', items });
  return items;
}

/** Возраст ролика в часах. */
export function videoAgeHours(video, now = Date.now()) {
  const published = Date.parse(video.publishedAt || '');
  if (!Number.isFinite(published)) return Infinity;
  return (now - published) / 3600_000;
}

/** Интервал опроса для ролика с учётом возраста и разброса. */
export function pollIntervalMinutes(video, settings, now = Date.now()) {
  const base = videoAgeHours(video, now) < (settings.freshWindowHours ?? 72)
    ? (settings.freshIntervalMinutes ?? 10)
    : (settings.oldIntervalMinutes ?? 30);
  const jitter = Number(settings.intervalJitterMinutes ?? 5);
  if (!jitter) return base;
  /* Разброс по идентификатору ролика: запросы не должны совпадать по времени. */
  let hash = 0;
  const id = String(video.id || '');
  for (let index = 0; index < id.length; index++) hash = (hash * 31 + id.charCodeAt(index)) % 100003;
  return base + (hash % jitter);
}

/** Пора ли опрашивать этот ролик. */
export function isDue({ state, video, settings, now = Date.now() }) {
  const last = state.get('poll:' + video.id, null);
  const intervalMs = pollIntervalMinutes(video, settings, now) * 60_000;
  if (!last) return true;
  return now - Date.parse(last.at || 0) >= intervalMs;
}

/**
 * Комментарии ролика, которых мы ещё не видели.
 * Курсор lastSeenCommentId хранится на ролик — как требует ТЗ.
 */
export async function fetchNewComments({ client, video, state, tenantId, store, limit = 100, includeObserved = false }) {
  const page = await client.listCommentThreads({ videoId: video.id, maxResults: limit });
  const all = threadsToComments(page || {});
  const cursor = state.get('lastSeen:' + video.id, null);
  /* Разобранные в «Наблюдении» комментарии берём снова, когда режим разрешает действовать. */
  const known = new Set(
    store.all(
      "SELECT comment_id FROM youtube_comments WHERE tenant_id=? AND video_id=?" + (includeObserved ? " AND status<>'observed'" : ''),
      tenantId, video.id,
    ).map((row) => row.comment_id),
  );
  const fresh = all.filter((comment) => !known.has(comment.id) && (!cursor || Date.parse(comment.publishedAt || 0) >= Date.parse(cursor.at || 0) - 60000));
  /* Курсор двигаем по самому свежему комментарию. */
  const newest = all[all.length - 1];
  if (newest) {
    state.set('lastSeen:' + video.id, { id: newest.id, at: newest.publishedAt || nowIso() });
  }
  state.set('poll:' + video.id, { at: nowIso() });
  return { fresh, total: all.length, replies: all.flatMap((comment) => comment.replies || []) };
}
