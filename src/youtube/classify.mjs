/* Классификация комментария по шести типам из ТЗ.
   Сначала правила — они детерминированы и не тратят модель; модель нужна только там,
   где правила не дали уверенного ответа.

   Важно: в JavaScript \b не работает с кириллицей (\w — это только латиница),
   поэтому границы слов заданы явно: буква, цифра или подчёркивание с обеих сторон. */

export const COMMENT_TYPES = ['question_price', 'question_service', 'opinion', 'praise', 'criticism', 'spam'];

/** Типы, которые ведут к лиду. */
export const LEAD_TYPES = new Set(['question_price']);

/** Граница слова с учётом кириллицы. */
const WORD = '[a-zA-Zа-яё0-9]';
const wrap = (body) => new RegExp(`(?<!${WORD})(?:${body})(?!${WORD})`, 'iu');

/** Темы, которые не обсуждаем и не обещаем — уходят владельцу. */
export const RESTRICTED_TOPICS = [
  { id: 'guarantee', label: 'гарантии', pattern: wrap('гарант\[а-яёa-z0-9]*') },
  { id: 'deadline', label: 'сроки поставки', pattern: wrap('срок\[а-яёa-z0-9]*|когда\\s+(будет|постав|привез)') },
  { id: 'credit', label: 'кредит и лизинг', pattern: wrap('кредит\[а-яёa-z0-9]*|лизинг\[а-яёa-z0-9]*|рассрочк\[а-яёa-z0-9]*') },
  { id: 'policy', label: 'политика', pattern: wrap('политик\[а-яёa-z0-9]*|выборы') },
  { id: 'competitor', label: 'конкуренты', pattern: wrap('конкурент\[а-яёa-z0-9]*|альтернатив\[а-яёa-z0-9]*') },
];

/* Вопрос о цене, наличии или заказе — это лид. */
const PRICE_PATTERNS = [
  wrap('сколько\\s+(стоит|вам|вы)'),
  wrap('какая\\s+(цена|стоимость)'),
  wrap('по\\s+цене'),
  wrap('в\\s+наличии'),
  wrap('есть\\s+ли'),
  wrap('прайс'),
  wrap('скидк\[а-яёa-z0-9]*'),
  wrap('под\\s+заказ'),
  wrap('бюджет'),
  wrap('цен[аы]\\s*[?.!]'),
].map((pattern) => pattern);

/* Вопрос или просьба про машину и услугу. */
const SERVICE_PATTERNS = [
  wrap('машин[аеуы]?|автомобил\[а-яёa-z0-9]*|мотор\[а-яёa-z0-9]*|двигател\[а-яёa-z0-9]*|подбор\[а-яёa-z0-9]*|запис\[а-яёa-z0-9]*|доставк\[а-яёa-z0-9]*|сервис\[а-яёa-z0-9]*|обслуживани\[а-яёa-z0-9]*|тонировк\[а-яёa-z0-9]*|комплектац\[а-яёa-z0-9]*|пробег\[а-яёa-z0-9]*|шины?|страховк\[а-яёa-z0-9]*|диагностик\[а-яёa-z0-9]*|сцеплен\[а-яёa-z0-9]*|коробк\[а-яёa-z0-9]*|дизел\[а-яёa-z0-9]*|бензин\[а-яёa-z0-9]*|автосервис\[а-яёa-z0-9]*|работ\[а-яёa-z0-9]*'),
].map((pattern) => pattern);

/* Просьба сделать или рассказать — тоже про услугу. */
const REQUEST_PATTERN = wrap('сделайте|выложите|расскажите|покажите|нужна|нужен|хочу\\s+(узнать|спросить)');

const PRAISE_PATTERN = wrap('класс\[а-яёa-z0-9]*|супер\[а-яёa-z0-9]*|огонь|круто\[а-яёa-z0-9]*|спасибо|люблю|красав\[а-яёa-z0-9]*|респект|молодц\[а-яёa-z0-9]*|великолеп\[а-яёa-z0-9]*|здорово|топ|полезн\[а-яёa-z0-9]*');

const CRITICISM_PATTERN = wrap('плох\[а-яёa-z0-9]*|ужас\[а-яёa-z0-9]*|дорого|неадекват\[а-яёa-z0-9]*|отстой|разочаров\[а-яёa-z0-9]*|не работает|работает\\s+не|беда|минус|жалко|не совету\[а-яёa-z0-9]*|хуже|не понрав\[а-яёa-z0-9]*|обман\[а-яёa-z0-9]*|развод\[а-яёa-z0-9]*|нифига|не возьм\[а-яёa-z0-9]*|бесполезн\[а-яёa-z0-9]*');

const ABUSE_PATTERN = wrap('идиот|тупой|дурак|дебил|ублюд|ненавиж|заткн|мудак|урод|долбоч\[а-яёa-z0-9]*');

const SPAM_PATTERN = wrap('заработок\[а-яёa-z0-9]*|кликни|подпишись|реклам\[а-яёa-z0-9]*|казино|ставк\[а-яёa-z0-9]*|крипт\[а-яёa-z0-9]*');

const QUESTION_MARK = /[?]/;
/* Вопросительное слово должно стоять в начале, а не где попало: «дороже, чем машина» — не вопрос. */
const LEADING_QUESTION = new RegExp('^(?:какой|какая|какие|чем|где|когда|как|можно|нужно|есть|подскажите|подскажи)(?![a-zA-Zа-яё0-9])', 'iu');

/** Спам, оскорбления и ссылки — по ТЗ скрываем, а не отвечаем. */
export function isSpam(text) {
  const value = String(text || '');
  const links = value.match(/https?:\/\//gi)?.length || 0;
  if (links >= 3) return { spam: true, reason: 'links' };
  if (SPAM_PATTERN.test(value)) return { spam: true, reason: 'spam_phrase' };
  if (ABUSE_PATTERN.test(value)) return { spam: true, reason: 'abuse' };
  return { spam: false, reason: null };
}

/** Тема, которую не обсуждаем. */
export function restrictedTopic(text) {
  const value = String(text || '');
  for (const topic of RESTRICTED_TOPICS) {
    if (topic.pattern.test(value)) return topic;
  }
  return null;
}

/**
 * Правиловая классификация.
 * @param {string} text
 * @returns {{type: string, isLead: boolean, confidence: number, reason: string, needsHuman: boolean}}
 */
export function classifyComment(text) {
  const value = String(text || '').trim();
  if (!value) return { type: 'opinion', isLead: false, confidence: 0, reason: 'empty', needsHuman: false };

  const spam = isSpam(value);
  if (spam.spam) {
    return { type: 'spam', isLead: false, confidence: 0.95, reason: spam.reason, needsHuman: false };
  }

  const topic = restrictedTopic(value);
  const hasQuestion = QUESTION_MARK.test(value);

  /* Запрещённая тема (гарантии, сроки, кредит, политика, конкуренты) — сразу к человеку. */
  if (topic) {
    return { type: 'opinion', isLead: false, confidence: 0.4, reason: 'restricted:' + topic.id, needsHuman: true };
  }

  if (PRICE_PATTERNS.some((pattern) => pattern.test(value))) {
    return { type: 'question_price', isLead: true, confidence: 0.85, reason: 'price_or_availability', needsHuman: false };
  }
  if (SERVICE_PATTERNS.some((pattern) => pattern.test(value)) && (hasQuestion || LEADING_QUESTION.test(value))) {
    return { type: 'question_service', isLead: false, confidence: 0.8, reason: 'service_question', needsHuman: false };
  }
  if (REQUEST_PATTERN.test(value)) {
    return { type: 'question_service', isLead: false, confidence: 0.6, reason: 'request', needsHuman: false };
  }
  if (CRITICISM_PATTERN.test(value)) {
    return { type: 'criticism', isLead: false, confidence: 0.8, reason: 'negative', needsHuman: true };
  }
  if (PRAISE_PATTERN.test(value)) {
    return { type: 'praise', isLead: false, confidence: 0.75, reason: 'praise', needsHuman: false };
  }
  if (hasQuestion) {
    return { type: 'question_service', isLead: false, confidence: 0.5, reason: 'unclear_question', needsHuman: true };
  }
  return { type: 'opinion', isLead: false, confidence: 0.45, reason: 'statement', needsHuman: false };
}

/**
 * Схема ответа модели для неоднозначных комментариев.
 * Модель выбирает один из шести типов — не выдумывает новых.
 */
export const CLASSIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['type', 'reason'],
  properties: {
    type: { type: 'string', enum: COMMENT_TYPES },
    reason: { type: 'string', maxLength: 200 },
  },
};

/** Промт для модели: только выбор типа, никаких выдуманных фактов. */
export function classifyPrompt(text) {
  return [
    'Определи тип комментария зрителя. Варианты:',
    'question_price — спрашивает про цену, наличие, скидку, прайс, под заказ (это потенциальный клиент).',
    'question_service — спрашивает про машину, услугу, подбор, запись, доставку, сервис.',
    'opinion — мнение или обсуждение.',
    'praise — похвала.',
    'criticism — критика или негатив.',
    'spam — спам, оскорбления, реклама, ссылки.',
    'КОММЕНТАРИЙ: ' + text,
  ].join('\n');
}
