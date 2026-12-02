/* Черновик ответа канала.
   Два пути: встроенный (работает всегда) и декларативный агент из маркетплейса
   (тон и правила канала меняются без правки кода). Оба обязаны вернуть цитату
   на источник: без подтверждённого факта ответ не отправляется. */
import { require } from '../util.mjs';

/** Схема ответа: ответ, источники, флаг «нужен человек». */
export const REPLY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'sources', 'needsHuman'],
  properties: {
    reply: { type: 'string', maxLength: 4000 },
    sources: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 2000 } },
    needsHuman: { type: 'boolean' },
    reason: { type: 'string', maxLength: 500 },
  },
};

/** Стиль канала: на «ты» или на «вы», с юмором или без, задаёт встречный вопрос. */
export const DEFAULT_STYLE = {
  address: 'вы',
  humor: false,
  askQuestion: true,
  maxSentences: 3,
};

function stylePrompt(style) {
  const address = style.address === 'ты' ? 'на «ты»' : 'на «вы»';
  const humor = style.humor ? 'с лёгким юмором' : 'без шуток';
  const question = style.askQuestion ? 'задай один уточняющий вопрос' : 'не задавай вопрос';
  const maxSentences = Number(style.maxSentences) || 3;
  return [
    `Ты отвечаешь в комментариях от имени канала — ${address}, ${humor}, ${question}.`,
    `Ответ — от 1 до ${maxSentences} предложений, без воды, как живой человек в чате.`,
    'Опирайся только на приведённые фрагменты базы знаний. Не выдумывай цены, сроки, гарантии и факты.',
    'Если в приведённых фрагментах нет ответа на вопрос — верни needsHuman: true и пустой reply.',
    'В sources перечисли только те источники, на которые опираешься.',
  ].join(' ');
}

/** Промт для модели: комментарий, ролик, цитаты базы знаний. */
export function buildReplyPrompt({ comment, video, citations, style }) {
  const sources = citations.length
    ? citations.map((citation, index) => [`[${index + 1}] ${citation.sourceUri}`, citation.content].join('\n')).join('\n\n')
    : '(в базе знаний нет подтверждающего фрагмента)';
  return [
    'КОММЕНТАРИЙ ЗРИТЕЛЯ: ' + comment.text,
    'АВТОР: ' + (comment.author || 'Аноним'),
    video && video.title ? 'РОЛИК: ' + video.title : '',
    'ФРАГМЕНТЫ БАЗЫ ЗНАНИЙ:',
    sources,
  ].filter(Boolean).join('\n');
}

/**
 * Встроенный черновик через локальную модель.
 * @param {object} options
 * @param {object} options.model локальная модель ядра
 */
export async function writeReplyNative({ model, comment, video, citations, style = DEFAULT_STYLE, reason = '' } = {}) {
  if (!citations || !citations.length) {
    return { reply: '', sources: [], needsHuman: true, reason: 'no_evidence' };
  }
  require(model && typeof model.complete === 'function', 503, 'model_unavailable', 'Локальная модель недоступна: черновик ответа писать нечем');
  const answer = await model.complete({
    system: stylePrompt(style),
    prompt: buildReplyPrompt({ comment, video, citations, style }),
    schema: REPLY_SCHEMA,
    temperature: 0.4,
  });
  const reply = String(answer.reply || '').trim();
  const sources = Array.isArray(answer.sources) ? answer.sources.map((item) => String(item)).filter(Boolean) : [];
  if (!reply) return { reply: '', sources, needsHuman: true, reason: reason || 'empty_reply' };
  /* Без ссылки на источник ответ нарушает правило ТЗ — уходит человеку. */
  if (!sources.length) return { reply: '', sources, needsHuman: true, reason: 'no_source' };
  return { reply, sources, needsHuman: answer.needsHuman === true, reason: answer.reason || reason || '' };
}

/**
 * Декларативный черновик: манифест youtube-reply-writer из маркетплейса.
 * Если агент не установлен, возвращается null — вызывающий код берёт встроенный путь.
 */
export async function writeReplyDeclarative({ store, tenantId, model, comment, video, citations, style = DEFAULT_STYLE } = {}) {
  const version = store.get(
    "SELECT * FROM agent_versions WHERE tenant_id=? AND slug='youtube-reply-writer' AND status='active' ORDER BY created_at DESC LIMIT 1",
    tenantId,
  );
  if (!version) return null;
  const manifest = JSON.parse(version.manifest_json);
  const { runDeclarative } = await import('../agents/index.mjs');
  const input = {
    comment: { id: comment.id, author: comment.author || '', text: comment.text },
    video: { id: video?.id || '', title: video?.title || '' },
    citations: citations.map((citation) => ({ sourceUri: citation.sourceUri, content: citation.content })),
    style: { address: style.address, humor: style.humor === true, askQuestion: style.askQuestion === true, maxSentences: style.maxSentences },
  };
  const execution = await runDeclarative(manifest, input, { model });
  const output = execution.output || {};
  const reply = String(output.reply || '').trim();
  const sources = Array.isArray(output.sources) ? output.sources.map(String).filter(Boolean) : [];
  if (!reply || !sources.length) {
    return { reply: '', sources, needsHuman: true, reason: output.reason || 'no_source' };
  }
  return { reply, sources, needsHuman: output.needsHuman === true, reason: output.reason || '' };
}

/**
 * Черновик с выбором пути: установленный декларативный агент важнее встроенного.
 * Ошибка декларативного пути не роняет публикацию — уходим во встроенный.
 */
export async function writeReply({ store, tenantId, model, comment, video, citations, style = DEFAULT_STYLE, logger } = {}) {
  if (store && tenantId) {
    try {
      const result = await writeReplyDeclarative({ store, tenantId, model, comment, video, citations, style });
      if (result) return { ...result, writer: 'declarative' };
    } catch (error) {
      /* Проверка «есть источник» — это не сбой: агент решил, что публиковать нечего.
         Откат на встроенный путь здесь означал бы, что ответ уйдёт без источника. */
      if (error.code === 'agent_assertion_failed') {
        return { reply: '', sources: [], needsHuman: true, reason: 'no_source', writer: 'declarative' };
      }
      if (logger) logger.warn('Декларативный черновик не сработал, беру встроенный: ' + error.message);
    }
  }
  const result = await writeReplyNative({ model, comment, video, citations, style });
  return { ...result, writer: 'native' };
}
