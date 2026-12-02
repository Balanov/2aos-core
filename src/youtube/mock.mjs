/* Поддельный YouTube API: нужен, пока у студии нет боевого OAuth.
   Даёт полный конвейер — комментарий, ветка ответов, вставка, модерация — и позволяет
   прогнать сценарии отказа: quotaExceeded, истёкший токен, heldForReview.
   На боевом канале тот же код работает без mock: подменяется только транспорт. */

const HOUR = 3600_000;

function ago(ms, now) { return new Date(now - ms).toISOString(); }

/** Ролики: один свежий (для быстрого ответа), один старый (редкий опрос). */
export function mockVideos(now = Date.now()) {
  return [
    {
      id: 'vid_auto_1',
      title: 'Как выбрать первый автомобиль',
      publishedAt: ago(3 * HOUR, now),
    },
    {
      id: 'vid_service_2',
      title: 'Обслуживание: что делать на 100 000 км',
      publishedAt: ago(6 * 24 * HOUR, now),
    },
  ];
}

/** Комментарии: все шесть типов из ТЗ + ветка ответов. */
export function mockComments(now = Date.now()) {
  return [
    { id: 'c1', videoId: 'vid_auto_1', author: 'Игорь', text: 'Сколько стоит подбор и сопровождение?', publishedAt: ago(20 * 60000, now), likes: 3 },
    { id: 'c2', videoId: 'vid_auto_1', author: 'Марина', text: 'Какой мотор лучше для города — 1.6 или 2.0?', publishedAt: ago(35 * 60000, now), likes: 1 },
    { id: 'c3', videoId: 'vid_auto_1', author: 'Пётр', text: 'Мне кажется, подбор дороже, чем сама машина', publishedAt: ago(50 * 60000, now), likes: 0 },
    { id: 'c4', videoId: 'vid_auto_1', author: 'Оля', text: 'Классное видео, спасибо!', publishedAt: ago(70 * 60000, now), likes: 5 },
    { id: 'c5', videoId: 'vid_auto_1', author: 'Дмитрий', text: 'Цены неадекватные, нифига не возьму', publishedAt: ago(90 * 60000, now), likes: 0 },
    { id: 'c6', videoId: 'vid_auto_1', author: 'Реклама', text: 'Заработок быстро: кликни ссылку http://spam.example http://a.example http://b.example', publishedAt: ago(110 * 60000, now), likes: 0 },
    { id: 'c7', videoId: 'vid_auto_1', author: 'Гость', text: 'Ты идиот, нечего тут умничать', publishedAt: ago(130 * 60000, now), likes: 0 },
    { id: 'c8', videoId: 'vid_auto_1', author: 'Сергей', text: 'Есть в наличии Кабриолет 2024?', publishedAt: ago(160 * 60000, now), likes: 2 },
    { id: 'c9', videoId: 'vid_auto_1', author: 'Лена', text: 'А вы бы какой мотор взяли?', publishedAt: ago(190 * 60000, now), likes: 1 },
    { id: 'c10', videoId: 'vid_auto_1', author: 'Артём', text: 'Сделайте видео про тонировку стёкол, пожалуйста', publishedAt: ago(220 * 60000, now), likes: 4 },
    { id: 'c11', videoId: 'vid_auto_1', author: 'Виктор', text: 'Сколько стоит доставка в другой город?', publishedAt: ago(250 * 60000, now), likes: 0 },
    { id: 'c12', videoId: 'vid_auto_1', author: 'Ксюша', text: 'Отличный подбор, респект', publishedAt: ago(280 * 60000, now), likes: 2 },
    { id: 'c13', videoId: 'vid_service_2', author: 'Роман', text: 'А что по гарантии на обслуживание?', publishedAt: ago(2 * 24 * HOUR, now), likes: 1 },
    { id: 'c14', videoId: 'vid_service_2', author: 'Настя', text: 'Спасибо, полезно!', publishedAt: ago(3 * 24 * HOUR, now), likes: 3 },
    { id: 'c15', videoId: 'vid_service_2', author: 'Дима', text: 'А вы берёте в работу удалённо?', publishedAt: ago(4 * 24 * HOUR, now), likes: 0 },
    { id: 'c16', videoId: 'vid_service_2', author: 'Анна', text: 'Сколько стоит диагностика перед покупкой?', publishedAt: ago(5 * 24 * HOUR, now), likes: 1 },
  ];
}

/** Ответы в ветках: один от канала (значит, повторно отвечать нельзя), один от зрителя. */
export function mockReplies(now = Date.now()) {
  return [
    { id: 'r1', parentId: 'c2', videoId: 'vid_auto_1', author: 'Автор канала', text: 'Мы сами ездим на 1.6, для города самое то.', publishedAt: ago(30 * 60000, now) },
    { id: 'r2', parentId: 'c2', videoId: 'vid_auto_1', author: 'Марина', text: 'Спасибо, взял 1.6', publishedAt: ago(25 * 60000, now) },
  ];
}

function apiError(status, reason, message) {
  return {
    status,
    data: { error: { code: status, message, errors: [{ domain: 'youtube.quota', reason, message }] } },
  };
}

/**
 * Транспорт-подделка.
 * @param {object} options
 * @param {string} [options.scenario] normal | quota_exceeded | insert_error | held_for_review
 */
export function createMockTransport({ scenario = 'normal', now = Date.now() } = {}) {
  const state = { comments: mockComments(now), replies: mockReplies(now), inserted: [], moderated: [], counter: 0 };
  const videos = mockVideos(now);

  const transport = async ({ url, method = 'GET', body }) => {
    state.counter += 1;
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/youtube\/v3/, '');
    const params = parsed.searchParams;

    if (scenario === 'quota_exceeded' && state.counter > 2) {
      return apiError(403, 'quotaExceeded', 'Quota exceeded for quota group');
    }

    if (path === '/commentThreads' && method === 'GET') {
      const videoId = params.get('videoId');
      const items = state.comments
        .filter((comment) => !videoId || comment.videoId === videoId)
        .map((comment) => ({
          id: comment.id,
          snippet: {
            videoId: comment.videoId,
            totalReplyCount: state.replies.filter((reply) => reply.parentId === comment.id).length,
            topLevelComment: {
              id: comment.id,
              snippet: {
                videoId: comment.videoId,
                authorDisplayName: comment.author,
                textOriginal: comment.text,
                textDisplay: comment.text,
                publishedAt: comment.publishedAt,
                updatedAt: comment.publishedAt,
                likeCount: comment.likes || 0,
              },
            },
          },
          replies: { comments: state.replies.filter((reply) => reply.parentId === comment.id).map((reply) => ({
            id: reply.id,
            snippet: {
              videoId: reply.videoId,
              parentId: reply.parentId,
              authorDisplayName: reply.author,
              textOriginal: reply.text,
              textDisplay: reply.text,
              publishedAt: reply.publishedAt,
              updatedAt: reply.publishedAt,
              likeCount: 0,
            },
          })) },
        }));
      return { status: 200, data: { items, nextPageToken: undefined, pageInfo: { totalResults: items.length } } };
    }

    if (path === '/comments' && method === 'GET') {
      const parentId = params.get('parentId');
      const items = state.replies.filter((reply) => !parentId || reply.parentId === parentId).map((reply) => ({
        id: reply.id,
        snippet: {
          videoId: reply.videoId,
          parentId: reply.parentId,
          authorDisplayName: reply.author,
          textOriginal: reply.text,
          textDisplay: reply.text,
          publishedAt: reply.publishedAt,
          updatedAt: reply.publishedAt,
          likeCount: 0,
        },
      }));
      return { status: 200, data: { items, pageInfo: { totalResults: items.length } } };
    }

    if (path === '/comments' && method === 'POST') {
      if (scenario === 'insert_error') {
        return apiError(500, 'internalError', 'Backend Error');
      }
      const snippet = (body && body.snippet) || {};
      const id = 'ins_' + state.inserted.length + '_' + state.counter;
      const inserted = {
        id,
        videoId: 'vid_auto_1',
        parentId: String(snippet.parentId || ''),
        author: 'Автор канала',
        text: String(snippet.textOriginal || ''),
        publishedAt: new Date(now).toISOString(),
        isHeldForReview: scenario === 'held_for_review',
      };
      state.inserted.push(inserted);
      state.replies.push({ id, parentId: inserted.parentId, videoId: inserted.videoId, author: inserted.author, text: inserted.text, publishedAt: inserted.publishedAt });
      return {
        status: 200,
        data: {
          id,
          snippet: { videoId: inserted.videoId, parentId: inserted.parentId, authorDisplayName: inserted.author, textOriginal: inserted.text, publishedAt: inserted.publishedAt },
        },
      };
    }

    if (path === '/comments/setModerationStatus' && method === 'POST') {
      state.moderated.push({ id: params.get('id'), status: params.get('status') });
      return { status: 200, data: { id: params.get('id'), status: params.get('status') } };
    }

    if (path === '/playlistItems' && method === 'GET') {
      return {
        status: 200,
        data: {
          items: videos.map((video) => ({
            id: 'pl_' + video.id,
            snippet: { videoId: video.id, title: video.title, publishedAt: video.publishedAt, resourceId: { videoId: video.id } },
          })),
          pageInfo: { totalResults: videos.length },
        },
      };
    }

    if (path === '/channels' && method === 'GET') {
      if (!params.get('id') && !params.get('mine') && !params.get('managedByMe')) {
        return apiError(400, 'invalidParameter', 'No filter selected. Expected one of: id, managedByMe, forUsername, forHandle, mine');
      }
      return {
        status: 200,
        data: {
          items: [{
            id: 'UC_mock_channel_1',
            snippet: { title: 'Канал студии', description: 'Подбор автомобилей под ключ' },
            contentDetails: { relatedPlaylists: { uploads: 'UU_mock_channel_1' } },
          }],
        },
      };
    }

    return apiError(404, 'notFound', `Mock: нет обработчика для ${method} ${path}`);
  };

  transport.state = state;
  transport.videos = videos;
  return transport;
}
