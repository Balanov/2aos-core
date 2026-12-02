/* Профиль клиента: товары, цены, правила и реплики.

   Профиль — это данные, а не код. Новый клиент подключается файлом:
   студия меняет список товаров, цены и города, а ядро остаётся прежним.

   Правила, которые нельзя нарушать:
   - цены из профиля — ориентир для менеджера, клиенту агент их не называет;
   - товар узнаётся по словам клиента, а не по предположению;
   - город и способ получения фиксируются, если клиент их назвал, и не выдумываются. */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findProduct } from './match.mjs';
import { normalizeText } from './text.mjs';
import { tokenize } from './match.mjs';

/** Реплики агента по умолчанию: клиент может переопределить любую. */
export const DEFAULT_REPLIES = {
  askContact: 'Оставьте, пожалуйста, телефон или Telegram — как с вами связаться?',
  askNeed: 'Что именно нужно: какой товар и в каком объёме?',
  askName: 'Как к вам обращаться?',
  askCity: 'В какой город доставим?',
  accepted: 'Заявка принята. Менеджер уже получил её и свяжется с вами сегодня.',
  acceptedIncomplete: 'Заявка принята. Менеджер свяжется с вами — уточним детали по телефону.',
  spam: 'Заявка не принята: сообщение похоже на рекламу. Напишите, пожалуйста, обычным текстом.',
};

const DEFAULT_RULES = {
  /* С какого объёма заявка считается оптовой: такой помечаем срочной. */
  bulkThreshold: 50,
  /* Слова, по которым заявку считают срочной. */
  urgentPhrases: [],
  /* Города, которые клиент называет: «в Тулу», «по Тульской области». */
  cities: [],
  /* Способы получения: ключ — как это назовёт менеджер, значение — слова клиента. */
  ways: {},
  /* Спрашивать город доставки, если клиент попросил доставку, а города не назвал. */
  askDeliveryCity: false,
  /* Сколько уточнений подряд разрешено: по умолчанию берётся из настроек ядра. */
  maxClarificationRounds: null,
  /* Дневной лимит заявок: страховка от лавины. */
  dailyLimit: null,
};

/**
 * Загрузить профиль клиента.
 * @param {{profile?: string|object|null}} options путь к файлу или сам профиль
 * @returns {object|null} нормализованный профиль или null, если клиента нет
 */
export function loadProfile({ profile } = {}) {
  if (!profile) return null;
  if (typeof profile === 'object') return normalizeProfile(profile);
  const file = resolve(String(profile));
  if (!existsSync(file)) throw new Error('Файл профиля клиента не найден: ' + file);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('Файл профиля клиента не читается (' + file + '): ' + error.message);
  }
  return normalizeProfile(raw, file);
}

/** Привести профиль к единому виду: без него ядро работает как обычно. */
export function normalizeProfile(raw, file = '') {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    schemaVersion: source.schemaVersion || '2aos.client-profile/v1',
    id: source.id || 'default',
    file,
    client: { name: '', city: '', phone: '', telegram: '', address: '', hours: '', ...(source.client || {}) },
    products: (Array.isArray(source.products) ? source.products : [])
      .filter((item) => item && item.name)
      .map((item) => ({
        id: item.id || item.name,
        name: item.name,
        unit: item.unit || 'шт',
        priceMinor: Number.isFinite(Number(item.priceMinor)) ? Number(item.priceMinor) : null,
        priceNote: item.priceNote || '',
        generic: item.generic === true,
        note: item.note || '',
      })),
    rules: { ...DEFAULT_RULES, ...(source.rules || {}) },
    replies: { ...DEFAULT_REPLIES, ...(source.replies || {}) },
    stopList: Array.isArray(source.stopList) ? source.stopList : [],
    faq: Array.isArray(source.faq) ? source.faq : [],
    pricesUpdatedAt: source.pricesUpdatedAt || '',
    selftests: Array.isArray(source.selftests) ? source.selftests : [],
  };
}

/** Каталог товаров клиента в том же виде, что ждёт агент (с ценой для менеджера). */
export function profileCatalog(profile) {
  if (!profile) return [];
  return profile.products.map((item) => ({
    id: item.id,
    name: item.name,
    unit: item.unit,
    priceMinor: item.priceMinor ?? null,
    priceNote: item.priceNote || '',
    generic: item.generic === true,
  }));
}

/** Товар, о котором пишет клиент. */
export function matchProduct(profile, text) {
  if (!profile) return null;
  return findProduct(profile.products, text);
}

/** Длина общего начала двух слов. */
function commonPrefix(left, right) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

/**
 * Город, названный клиентом.
 * Русские окончания отбрасываем сравнением по началу слова:
 * «в Тулу» и «по Тульской области» — это один город, а не два разных.
 */
export function matchCity(profile, text) {
  if (!profile) return null;
  const words = tokenize(text);
  if (!words.length) return null;
  let best = null;
  for (const city of profile.rules.cities || []) {
    const key = normalizeText(city).replace(/\s+/g, '');
    if (key.length < 3) continue;
    let overlap = 0;
    for (const word of words) overlap = Math.max(overlap, commonPrefix(word, key));
    if (overlap < 3) continue;
    /* Из двух совпадений побеждает более конкретное: «Тульская область» важнее, чем «Тула». */
    const better = !best || overlap > best.overlap || (overlap === best.overlap && key.length < best.key.length);
    if (better) best = { city, overlap, key };
  }
  return best?.city || null;
}

/** Способ получения: самовывоз или доставка — как это назвал клиент. */
export function matchWay(profile, text) {
  if (!profile) return null;
  const haystack = normalizeText(text);
  const ways = profile.rules.ways || {};
  for (const [label, phrases] of Object.entries(ways)) {
    for (const phrase of Array.isArray(phrases) ? phrases : [phrases]) {
      const needle = normalizeText(phrase);
      if (needle && haystack.includes(needle)) return label;
    }
  }
  return null;
}

/** Цена для менеджера: «890 ₽ (банка 0,5 л)». Клиенту агент цену не называет. */
export function priceHint(profile, product) {
  if (!profile || !product || !Number.isFinite(product.priceMinor)) return null;
  const money = (product.priceMinor / 100).toLocaleString('ru-RU') + ' ₽';
  return product.priceNote ? money + ' (' + product.priceNote + ')' : money;
}

/** Реплики агента: из профиля, иначе стандартные. */
export function profileReplies(profile) {
  return { ...DEFAULT_REPLIES, ...(profile?.replies || {}) };
}

/** Правила профиля с запасными значениями. */
export function profileRules(profile) {
  return { ...DEFAULT_RULES, ...(profile?.rules || {}) };
}

/** Слова профиля: по ним проверяем, что агент не обещает лишнего. */
export function profileStopList(profile) {
  return (profile?.stopList || []).map((item) => normalizeText(item)).filter(Boolean);
}
