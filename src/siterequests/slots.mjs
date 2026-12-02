/* Слоты заявки с сайта.

   Правила, которые нельзя нарушать:
   - агент не выдумывает данные: берёт поле из формы или то, что видно в тексте;
   - уточняет по одному вопросу за раз, иначе клиент перестаёт отвечать;
   - контакт, запрос и имя — обязательные: без них заявка не уходит менеджеру. */

export const REQUIRED_SLOTS = ['contact', 'need', 'name'];

/* Порядок уточнения: контакт важнее запроса, имя — в последнюю очередь. */
export const SLOT_ORDER = ['contact', 'need', 'name'];

export const SLOT_LABELS = {
  contact: 'контакт',
  need: 'запрос',
  name: 'имя',
  quantity: 'объём',
  delivery: 'срок',
  company: 'компания',
  page: 'страница',
};

export const SLOT_QUESTIONS = {
  contact: 'Оставьте, пожалуйста, телефон или Telegram — как с вами связаться?',
  need: 'Что именно нужно: какой товар и в каком объёме?',
  name: 'Как к вам обращаться?',
};

const PHONE = /(?:\+7|8)[\s(~-]*\d{3}[\s)~-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/;
const EMAIL = /[\w.+-]+@[\w.-]+\.[\wа-яА-Я]{2,}/u;
const HANDLE = /@([\w]{4,32})/u;
const NAME = /(?:меня зовут|моё имя|мое имя|зовут|имя)\s+([\p{L}][\p{L}'-]{1,40})/iu;
const QUANTITY = /(\d+)\s*(шт\.?|штук[аи]?|штуки|банок|банка|кг|литр[аов]?|упак[аов]?|коробк[аи]?|ящик[аи]?|мешк[аи]?|пакет[аов]?|доза|рулон|тюбик)/iu;
const DATE = /(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})/;
const RELATIVE = /сегодня|завтра|послезавтра|в ближайшее время|эта неделя|на этой неделе|в понедельник|во вторник|в среду|в четверг|в пятницу|в субботу|в воскресенье|в выходные/i;

const URGENT = /сроч|оптом|оплат|договор|сч[её]т|факс|контракт|возврат|жалоб|отмен|партн[её]рск|оптов/i;
const SPAM_WORDS = /быстр(ые|ая) деньги|ставьте лайк|seo-продвижен|реклам[ау] на сайте|крипт|заработок без вложен/i;
const OFF_TOPIC = /договор на оказание юридических услуг|адвокат|представительство в суде|медицинск(ая|ую) справк/i;

/** Нормализуем телефон в единый вид +7 XXX XXX-XX-XX. */
export function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 && (digits[0] === '8' || digits[0] === '7')) return '+7 ' + digits.slice(1, 4) + ' ' + digits.slice(4, 7) + '-' + digits.slice(7, 9) + '-' + digits.slice(9, 11);
  if (digits.length === 10) return '+7 ' + digits.slice(0, 3) + ' ' + digits.slice(3, 6) + '-' + digits.slice(6, 8) + '-' + digits.slice(8, 10);
  return String(raw || '').trim() || null;
}

/** Контакт из текста: телефон, email или Telegram. Ничего не придумываем. */
export function extractContact(text) {
  const source = String(text || '');
  const email = source.match(EMAIL)?.[0] || null;
  if (email) return { value: email, kind: 'email' };
  const phone = source.match(PHONE)?.[0] || null;
  if (phone) return { value: normalizePhone(phone), kind: 'phone' };
  const handle = source.match(HANDLE)?.[1] || null;
  if (handle) return { value: '@' + handle, kind: 'telegram' };
  return { value: null, kind: null };
}

/** Имя из текста — только когда клиент сам назвался. */
export function extractName(text) {
  const found = String(text || '').match(NAME)?.[1] || null;
  return found ? found.trim() : null;
}

/** Корень слова: «мёд» и «мёда» должны совпасть. */
function stem(word) {
  const clean = String(word || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return clean.slice(0, Math.max(3, Math.min(4, clean.length)));
}

/** Все значимые слова названия позиции нашлись в тексте (по корню). */
function nameMatches(name, textWords) {
  const words = String(name || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3);
  if (!words.length) return false;
  return words.every((word) => {
    const target = stem(word);
    return textWords.some((candidate) => candidate.startsWith(target) || target.startsWith(stem(candidate)));
  });
}

/* Приветствие и «хочу/нужно» — служебные слова: в карточке менеджера им не место. */
const GREETINGS = /^(здравствуйте|здравствуй|добрый день|доброе утро|добрый вечер|привет|приветик|всем привет)\s*/i;
const REQUEST_WORDS = /^(хочу|хотел бы|хотела бы|нужно|нужен|нужна|надо|прошу|подскажите|скажите|можно|ищу|заказать|заказываю|интересует|нужны)\s+/i;

/** Текст клиента без вежливых слов — что менеджер увидит в карточке. */
export function cleanNeed(text) {
  let body = String(text || '').replace(/\s+/g, ' ').trim();
  body = body.replace(GREETINGS, '').replace(REQUEST_WORDS, '');
  return body.replace(/[.,;:!?]+$/, '').trim();
}

/** Что нужно: позиция из каталога или собственные слова клиента. */
export function extractNeed(text, catalog = []) {
  const source = String(text || '').toLowerCase();
  const textWords = source.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const items = (Array.isArray(catalog) ? catalog : []).filter((item) => item && item.name);
  for (const item of items) {
    const name = String(item.name).toLowerCase();
    if (name && (source.includes(name) || nameMatches(name, textWords))) {
      return { value: item.name, itemId: item.id ?? null, source: 'catalog' };
    }
  }
  const cleaned = cleanNeed(text);
  if (!cleaned) return { value: null, itemId: null, source: null };
  return { value: cleaned.slice(0, 200), itemId: null, source: 'text' };
}

/** Объём: число с единицей измерения или «оптом». */
export function extractQuantity(text) {
  const source = String(text || '');
  const found = source.match(QUANTITY);
  if (found) {
    const amount = Number(found[1]);
    if (Number.isFinite(amount) && amount > 0) return { value: amount, unit: found[2].toLowerCase(), source: 'text' };
  }
  if (/оптом/i.test(source)) return { value: null, unit: null, source: 'оптом' };
  return { value: null, unit: null, source: null };
}

/** Срок: дата или относительное время. */
export function extractDelivery(text) {
  const source = String(text || '');
  const date = source.match(DATE);
  if (date) {
    const [, day, month, year] = date;
    const iso = year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    return { value: iso, source: 'date' };
  }
  const relative = source.match(RELATIVE)?.[0] || null;
  return { value: relative, source: relative ? 'relative' : null };
}

/** Срочность заявки. */
export function detectPriority(text, slots = {}) {
  const source = String(text || '');
  if (URGENT.test(source)) return 'high';
  if (slots.quantity && Number(slots.quantity) >= 50) return 'high';
  return 'normal';
}

/** Откровенный спам с формы: заявку не передаём менеджеру. */
export function detectSpam(text) {
  const source = String(text || '');
  if (SPAM_WORDS.test(source)) return { spam: true, reason: 'спам или реклама' };
  const links = source.match(/https?:\/\/|www\./gi) || [];
  if (links.length >= 3) return { spam: true, reason: 'слишком много ссылок' };
  return { spam: false, reason: null };
}

/** Вопрос вне нашей компетенции — тоже к человеку, но с пометкой. */
export function detectOffTopic(text) {
  return OFF_TOPIC.test(String(text || ''));
}

/**
 * Собираем слоты из формы и текста.
 * Поле формы важнее текста: клиент сам написал — мы не переписываем.
 */
export function collectSlots({ input = {}, text = '', catalog = [] } = {}) {
  const slots = {};
  const sources = {};

  const contact = extractContact(text);
  const formContact = String(input.contact || '').trim();
  if (formContact) {
    slots.contact = formContact;
    sources.contact = 'form';
  } else if (contact.value) {
    slots.contact = contact.value;
    sources.contact = contact.kind;
  }

  const formName = String(input.name || '').trim();
  if (formName) {
    slots.name = formName;
    sources.name = 'form';
  } else {
    const name = extractName(text);
    if (name) { slots.name = name; sources.name = 'text'; }
  }

  const formNeed = String(input.need || '').trim();
  if (formNeed) {
    slots.need = formNeed;
    sources.need = 'form';
  } else {
    const need = extractNeed(text, catalog);
    if (need.value) { slots.need = need.value; sources.need = need.source; if (need.itemId) slots.itemId = need.itemId; }
  }

  const formQuantity = Number(input.quantity);
  if (Number.isFinite(formQuantity) && formQuantity > 0) {
    slots.quantity = formQuantity;
    sources.quantity = 'form';
  } else {
    const quantity = extractQuantity(text);
    if (quantity.value) { slots.quantity = quantity.value; slots.unit = quantity.unit; sources.quantity = 'text'; }
    else if (quantity.source) { sources.quantity = 'оптом'; slots.bulk = true; }
  }

  const delivery = extractDelivery(text);
  if (delivery.value) { slots.delivery = delivery.value; sources.delivery = delivery.source; }

  const company = String(input.company || '').trim();
  if (company) { slots.company = company; sources.company = 'form'; }

  const email = String(input.email || '').trim();
  if (email) { slots.email = email; sources.email = 'form'; }

  const page = String(input.page || '').trim();
  if (page) { slots.page = page; sources.page = 'form'; }

  return { slots, sources };
}

/** Какие обязательные слоты ещё пусты. */
export function missingSlots(slots = {}) {
  return REQUIRED_SLOTS.filter((key) => {
    const value = slots[key];
    return value === undefined || value === null || String(value).trim() === '';
  });
}

/** Текст уточняющего вопроса: один вопрос — одно поле. */
export function clarificationQuestion(slots = {}) {
  const missing = missingSlots(slots);
  const key = SLOT_ORDER.find((item) => missing.includes(item));
  if (!key) return null;
  /* Клиенту показываем только то, что имеет смысл повторять: страница и служебные поля — нет. */
  const visible = new Set(['name', 'contact', 'need', 'quantity', 'delivery', 'company']);
  const known = Object.entries(slots)
    .filter(([name, value]) => visible.has(name) && value !== undefined && value !== null && value !== '' && name !== key)
    .map(([name, value]) => (name === 'quantity'
      ? SLOT_LABELS[name] + ': ' + value + (slots.unit ? ' ' + slots.unit : '')
      : SLOT_LABELS[name] + ': ' + value));
  const question = SLOT_QUESTIONS[key];
  return {
    slot: key,
    question: known.length ? question + ' Уже известно — ' + known.join(', ') + '.' : question,
    known,
    missing,
  };
}
