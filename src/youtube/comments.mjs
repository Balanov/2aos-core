/* Нормализация ответов YouTube в собственную форму комментария.
   Дальше по коду формат не меняется: {id, author, text, publishedAt, videoId, parentId}. */

/** Текст комментария из snippet. */
export function commentText(snippet = {}) {
  return String(snippet.textOriginal ?? snippet.textDisplay ?? '').trim();
}

export function authorName(snippet = {}) {
  return String(snippet.authorDisplayName ?? snippet.authorName ?? '').trim() || 'Аноним';
}

/** Комментарий верхнего уровня из commentThreads.list. */
export function fromThreadItem(item = {}) {
  const snippet = item.snippet || {};
  /* В реальном API текст лежит в snippet.topLevelComment.snippet, а не в snippet. */
  const top = snippet.topLevelComment?.snippet || {};
  const id = String(item.id || top.id || '');
  return {
    id,
    videoId: String(top.videoId || snippet.videoId || ''),
    author: authorName(top),
    authorChannelId: String(top.authorChannelId || ''),
    text: commentText(top),
    publishedAt: String(top.publishedAt || ''),
    updatedAt: String(top.updatedAt || ''),
    likeCount: Number(top.likeCount || 0),
    replyCount: Number(snippet.totalReplyCount || 0),
    parentId: null,
    isReply: false,
    /* Ответы канала уже есть в выдаче — их видно сразу, без лишнего запроса. */
    replies: (item.replies?.comments || []).map((reply) => fromReplyItem(reply, id)),
  };
}

/** Ответ в ветке из comments.list или из snippet.replies. */
export function fromReplyItem(item = {}, parentId = '') {
  const snippet = item.snippet || {};
  return {
    id: String(item.id || ''),
    videoId: String(snippet.videoId || ''),
    author: authorName(snippet),
    authorChannelId: String(snippet.authorChannelId || ''),
    text: commentText(snippet),
    publishedAt: String(snippet.publishedAt || ''),
    updatedAt: String(snippet.updatedAt || ''),
    likeCount: Number(snippet.likeCount || 0),
    replyCount: 0,
    parentId: String(snippet.parentId || parentId || ''),
    isReply: true,
    replies: [],
  };
}

/** Разбор страницы commentThreads.list в список комментариев. */
export function threadsToComments(data = {}) {
  return (data.items || []).map(fromThreadItem).filter((item) => item.id && item.text);
}

/** Разбор страницы comments.list (ответы) в список комментариев. */
export function repliesToComments(data = {}) {
  return (data.items || []).map((item) => fromReplyItem(item)).filter((item) => item.id && item.text);
}
