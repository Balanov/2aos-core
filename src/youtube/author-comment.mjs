/* Комментарий автора под новым роликом (ТЗ, раздел 2.2).
   Агент готовит 2-3 варианта: вопрос аудитории, опрос, допинформацию или ссылку на услугу.
   Закрепить выбранный вариант вручную нельзя — API YouTube этого не умеет,
   поэтому варианты уходят владельцу в Telegram. */
import { require } from '../util.mjs';

export const AUTHOR_COMMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['variants'],
  properties: {
    variants: {
      type: 'array',
      minItems: 2,
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'text'],
        properties: {
          kind: { type: 'string', enum: ['question', 'poll', 'info', 'lead'] },
          text: { type: 'string', minLength: 1, maxLength: 1000 },
        },
      },
    },
  },
};

const KINDS = {
  question: 'вопрос аудитории',
  poll: 'опрос мнений',
  info: 'допинформация по ролику',
  lead: 'призыв написать в Telegram по теме ролика',
};

/**
 * Подготовить варианты комментария автора.
 * @param {object} options
 * @param {object} options.model локальная модель ядра
 */
export async function prepareAuthorComments({ model, video, summary = '', citations = [], service = 'услуга студии' } = {}) {
  require(model && typeof model.complete === 'function', 503, 'model_unavailable', 'Локальная модель недоступна: варианты комментария подготовить нечем');
  const title = video?.title || 'новый ролик';
  const facts = citations.length
    ? citations.map((citation) => '[источник ' + citation.sourceUri + '] ' + citation.content).join('\n')
    : '(подтверждённых фактов из базы знаний нет — не обещай конкретных цен, сроков и условий)';
  const answer = await model.complete({
    system: [
      'Ты пишешь комментарий от имени автора канала под своим же роликом.',
      'Подготовь 2-3 коротких варианта: ' + Object.values(KINDS).join(', ') + '.',
      'Опорайся только на факты из базы знаний. Не выдумывай цены, сроки, гарантии и условия.',
      'Каждый вариант — 1-2 предложения, живым языком, без канцелярита и без эмодзи-гирлянд.',
    ].join(' '),
    prompt: [
      'РОЛИК: ' + title,
      summary ? 'КРАТКОЕ СОДЕРЖАНИЕ: ' + summary : '',
      'УСЛУГА: ' + service,
      'ФАКТЫ ИЗ БАЗЫ ЗНАНИЙ:',
      facts,
      'Какие виды вариантов подходят: ' + Object.entries(KINDS).map(([key, label]) => key + ' — ' + label).join('; ') + '.',
    ].filter(Boolean).join('\n'),
    schema: AUTHOR_COMMENT_SCHEMA,
    temperature: 0.7,
  });
  const variants = (answer.variants || []).map((variant) => ({
    kind: variant.kind,
    kindLabel: KINDS[variant.kind] || variant.kind,
    text: String(variant.text || '').trim(),
  })).filter((variant) => variant.text);
  require(variants.length >= 2, 502, 'invalid_model_response', 'Модель вернула меньше двух вариантов комментария');
  return { videoId: video?.id || null, title, variants };
}
