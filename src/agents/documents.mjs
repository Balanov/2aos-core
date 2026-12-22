import { extractDocument } from '../documents.mjs';
import { terms } from '../knowledge.mjs';
import { digest, nowIso, round } from '../util.mjs';
import { array, modelSchema, number, result, text } from './helpers.mjs';

// Формат российского ИНН: 10 или 12 цифр. У налоговых номеров других стран своей
// контрольной суммы нет — для них проверка не применяется.
function russianInn(inn) {
  return /^\d{10}(?:\d{2})?$/.test(inn);
}
export function validInn(inn) {
  if (!/^\d{10}(?:\d{2})?$/.test(inn)) return false;
  const digits = [...inn].map(Number);
  const checksum = (weights) => weights.reduce((sum, weight, index) => sum + weight * digits[index], 0) % 11 % 10;
  if (digits.length === 10) return checksum([2, 4, 10, 3, 5, 9, 4, 6, 8]) === digits[9];
  return checksum([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === digits[10] && checksum([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === digits[11];
}
function amount(value) {
  if (value === undefined || value === null) return null;
  // Арабские и английские счета пишут суммы как "14,197.52": запятая отделяет разряды,
  // точка — копейки. Знак десятичной дроби — самый правый из разделителей.
  const cleaned = String(value).replace(/[\s\u00a0\u066c]|₽/g, '').replace(/\u066b/g, '.');
  const comma = cleaned.lastIndexOf(',');
  const dot = cleaned.lastIndexOf('.');
  const normalized = comma >= 0 && dot >= 0
    ? (comma > dot ? cleaned.replace(/\./g, '').replace(',', '.') : cleaned.replace(/,/g, ''))
    : cleaned.replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : null;
}
function field(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1].trim();
  }
  return null;
}

/* ---------- общие утилиты нормализации и поиска по смыслу ---------- */

// Синонимы моста «русский ↔ английский»: ищем по всем языкам документов.
const SYNONYMS = {
  'счет': ['счёт', 'invoice', 'счет-фактура', 'bill'],
  'счёт': ['счет', 'invoice', 'счет-фактура', 'bill'],
  'накладная': ['накладную', 'товарная накладная', 'waybill', 'delivery note'],
  'оплата': ['оплату', 'оплачен', 'платеж', 'платёж', 'payment', 'поступление'],
  'платеж': ['платёж', 'оплата', 'payment'],
  'платёж': ['платеж', 'оплата', 'payment'],
  'возврат': ['возмещение', 'refund', 'reverse charge'],
  'договор': ['контракт', 'договора', 'contract', 'agreement'],
  'контракт': ['договор', 'contract'],
  'соглашение': ['договор', 'contract', 'agreement'],
  'приложение': ['дополнение', 'annex', 'addendum'],
  'акт': ['акт-приемки', 'acceptance act'],
  'выписка': ['statement', 'банковская выписка'],
  'остаток': ['остатки', 'balance', 'остаток на конец'],
  'оборотно-сальдовая': ['оборотно сальдовая ведомость', 'balance sheet'],
  'документ': ['документа', 'document'],
  'регламент': ['инструкция', 'регламенты', 'regulation', 'procedure'],
  'инструкция': ['регламент', 'инструкции', 'instruction', 'manual'],
  'политика': ['учетная политика', 'policy'],
  'процедура': ['процесс', 'procedure'],
  'процесс': ['процедура', 'process'],
  'контрагент': ['поставщик', 'покупатель', 'counterparty', 'supplier'],
  'поставщик': ['контрагент', 'supplier'],
  'покупатель': ['контрагент', 'customer'],
  'клиент': ['заказчик', 'client', 'customer'],
  'заказ': ['заявка', 'order'],
  'заявка': ['заказ', 'application', 'request'],
  'отгрузка': ['отгрузку', 'поставка', 'shipment', 'dispatch'],
  'ндс': ['vat', 'налог на добавленную стоимость'],
  'услуга': ['услуги', 'service', 'работы'],
  'товар': ['товары', 'goods', 'product'],
  'срок': ['сроки', 'deadline', 'due date'],
  'цена': ['цены', 'price', 'cost'],
  'тариф': ['цена', 'price', 'tariff'],
  'штраф': ['неустойка', 'penalty'],
  'неустойка': ['штраф', 'пеня', 'penalty'],
  'претензия': ['claim', 'рекламация'],
  'ответственность': ['ответственности', 'liability'],
  'согласование': ['approval', 'согласования'],
  'смета': ['estimate', 'расчет стоимости'],
  'отчет': ['отчёт', 'report'],
  'отчёт': ['отчет', 'report'],
  'архив': ['archive', 'архива']
};

const LANGUAGE_ALIASES = {
  'русский': 'ru', 'russian': 'ru', 'ru': 'ru',
  'английский': 'en', 'english': 'en', 'en': 'en',
  'немецкий': 'de', 'german': 'de', 'de': 'de',
  'французский': 'fr', 'french': 'fr', 'fr': 'fr',
  'испанский': 'es', 'spanish': 'es', 'es': 'es',
  'итальянский': 'it', 'italian': 'it', 'it': 'it',
  'португальский': 'pt', 'portuguese': 'pt', 'pt': 'pt',
  'польский': 'pl', 'polish': 'pl', 'pl': 'pl',
  'украинский': 'uk', 'ukrainian': 'uk', 'uk': 'uk',
  'чешский': 'cs', 'czech': 'cs', 'cs': 'cs',
  'турецкий': 'tr', 'turkish': 'tr', 'tr': 'tr',
  'китайский': 'zh', 'chinese': 'zh', 'zh': 'zh',
  'японский': 'ja', 'japanese': 'ja', 'ja': 'ja',
  'корейский': 'ko', 'korean': 'ko', 'ko': 'ko',
  'арабский': 'ar', 'arabic': 'ar', 'ar': 'ar',
  'иврит': 'he', 'hebrew': 'he', 'he': 'he',
  'персидский': 'fa', 'farsi': 'fa', 'fa': 'fa',
  'хинди': 'hi', 'hindi': 'hi', 'hi': 'hi',
  'индонезийский': 'id', 'indonesian': 'id', 'id': 'id',
  'вьетнамский': 'vi', 'vietnamese': 'vi', 'vi': 'vi',
  'тайский': 'th', 'thai': 'th', 'th': 'th',
  'нидерландский': 'nl', 'dutch': 'nl', 'nl': 'nl',
  'шведский': 'sv', 'swedish': 'sv', 'sv': 'sv',
  'датский': 'da', 'danish': 'da', 'da': 'da',
  'норвежский': 'no', 'norwegian': 'no', 'nb': 'nb', 'no': 'nb',
  'финский': 'fi', 'finnish': 'fi', 'fi': 'fi',
  'румынский': 'ro', 'romanian': 'ro', 'ro': 'ro',
  'венгерский': 'hu', 'hungarian': 'hu', 'hu': 'hu',
  'греческий': 'el', 'greek': 'el', 'el': 'el',
  'болгарский': 'bg', 'bulgarian': 'bg', 'bg': 'bg',
  'сербский': 'sr', 'serbian': 'sr', 'sr': 'sr',
  'хорватский': 'hr', 'croatian': 'hr', 'hr': 'hr',
  'словацкий': 'sk', 'slovak': 'sk', 'sk': 'sk',
  'словенский': 'sl', 'slovenian': 'sl', 'sl': 'sl',
  'литовский': 'lt', 'lithuanian': 'lt', 'lt': 'lt',
  'латвийский': 'lv', 'latvian': 'lv', 'lv': 'lv',
  'эстонский': 'et', 'estonian': 'et', 'et': 'et',
  'малайский': 'ms', 'malay': 'ms', 'ms': 'ms',
  'тагальский': 'tl', 'tagalog': 'tl', 'tl': 'tl'
};
// Языки, которые локальная модель обычно не тянет: уводим в коннектор-переводчик.
const RARE_LANGUAGES = new Set(['sw', 'ta', 'te', 'ur', 'bn', 'mr', 'gu', 'kn', 'ml', 'pa', 'si', 'ne', 'my', 'km', 'lo', 'am', 'ka', 'hy', 'az', 'kk', 'uz', 'ky', 'tg', 'tk', 'so', 'ha', 'yo', 'ig', 'zu', 'xh', 'st', 'sn', 'ny', 'rw', 'mg', 'mi', 'fil', 'ceb', 'jv', 'su', 'yue', 'nan', 'hak', 'gan', 'ckb', 'chr', 'nah', 'gsw', 'arn', 'br', 'kw', 'se', 'smn', 'sma', 'tt', 'ba', 'cv', 'sah', 'os', 'ce', 'ab', 'av', 'udm', 'koi', 'tyv', 'mai', 'mni', 'sat', 'kok']);
const SUPPORTED_LANGUAGES = new Set(['ru', 'en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'uk', 'cs', 'tr', 'zh', 'ja', 'ko', 'ar', 'he', 'fa', 'hi', 'id', 'vi', 'th', 'sv', 'da', 'nb', 'fi', 'ro', 'hu', 'el', 'bg', 'sr', 'hr', 'sk', 'sl', 'lt', 'lv', 'et', 'ms', 'tl']);

const LANGUAGE_FORMATS = {
  ru: { date: 'DD.MM.YYYY', number: '1 234,56', currency: '1 234,56 ₽', currencyCode: 'RUB', firstDayOfWeek: 1 },
  en: { date: 'MM/DD/YYYY', number: '1,234.56', currency: '$1,234.56', currencyCode: 'USD', firstDayOfWeek: 0 },
  de: { date: 'DD.MM.YYYY', number: '1.234,56', currency: '1.234,56 €', currencyCode: 'EUR', firstDayOfWeek: 1 },
  fr: { date: 'DD/MM/YYYY', number: '1 234,56', currency: '1 234,56 €', currencyCode: 'EUR', firstDayOfWeek: 1 },
  es: { date: 'DD/MM/YYYY', number: '1.234,56', currency: '1.234,56 €', currencyCode: 'EUR', firstDayOfWeek: 1 },
  it: { date: 'DD/MM/YYYY', number: '1.234,56', currency: '1.234,56 €', currencyCode: 'EUR', firstDayOfWeek: 1 },
  pt: { date: 'DD/MM/YYYY', number: '1.234,56', currency: '1.234,56 €', currencyCode: 'EUR', firstDayOfWeek: 1 },
  pl: { date: 'DD.MM.YYYY', number: '1 234,56', currency: '1 234,56 zł', currencyCode: 'PLN', firstDayOfWeek: 1 },
  uk: { date: 'DD.MM.YYYY', number: '1 234,56', currency: '1 234,56 ₴', currencyCode: 'UAH', firstDayOfWeek: 1 },
  zh: { date: 'YYYY-MM-DD', number: '1,234.56', currency: '¥1,234.56', currencyCode: 'CNY', firstDayOfWeek: 1 },
  ja: { date: 'YYYY/MM/DD', number: '1,234.56', currency: '¥1,234.56', currencyCode: 'JPY', firstDayOfWeek: 0 },
  ko: { date: 'YYYY.MM.DD', number: '1,234.56', currency: '₩1,234.56', currencyCode: 'KRW', firstDayOfWeek: 0 },
  tr: { date: 'DD.MM.YYYY', number: '1.234,56', currency: '1.234,56 ₺', currencyCode: 'TRY', firstDayOfWeek: 1 },
  ar: { date: 'DD/MM/YYYY', number: '1,234.56', currency: '1,234.56', currencyCode: 'SAR', firstDayOfWeek: 6 },
  he: { date: 'DD.MM.YYYY', number: '1,234.56', currency: '1,234.56', currencyCode: 'ILS', firstDayOfWeek: 0 }
};

function normalizeToken(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, '');
}
function tokenize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) || [];
}
function detectLanguage(value) {
  const source = String(value ?? '');
  const cyrillic = (source.match(/[\u0400-\u04FF]/g) || []).length;
  const latin = (source.match(/[A-Za-z]/g) || []).length;
  if (cyrillic && cyrillic >= latin) return 'ru';
  if (latin) return 'en';
  return 'unknown';
}
function expandWithSynonyms(tokens) {
  const expanded = new Set(tokens);
  for (const token of tokens) for (const synonym of SYNONYMS[token] || []) expanded.add(normalizeToken(synonym));
  return [...expanded].filter(Boolean);
}
function normalizeQuery(raw) {
  const tokens = [...new Set(tokenize(raw))];
  const expanded = expandWithSynonyms(tokens);
  return {
    tokens,
    expandedTerms: expanded,
    expandedQuery: expanded.join(' '),
    language: detectLanguage(raw)
  };
}
function knowledgeSearch(context, query, limit = 5) {
  if (!context?.knowledge?.search) return { available: false, hits: [], reason: 'knowledge_unavailable' };
  try {
    return { available: true, hits: context.knowledge.search(context.tenantId, query, limit) || [] };
  } catch (error) {
    return { available: true, hits: [], reason: error.code || 'search_failed' };
  }
}
function mergeHits(groups) {
  const merged = new Map();
  for (const group of groups) {
    for (const hit of group) {
      const key = hit.chunkId || `${hit.documentId}:${hit.ordinal}`;
      const current = merged.get(key);
      if (current) {
        current.score = round(current.score + hit.score, 4);
        continue;
      }
      merged.set(key, { ...hit });
    }
  }
  return [...merged.values()].sort((a, b) => b.score - a.score);
}
function searchSemantic(context, normalized, limit = 8) {
  const queries = [normalized.tokens.join(' '), normalized.expandedQuery].filter((query) => query.trim().length > 1);
  const groups = queries.map((query) => knowledgeSearch(context, query, limit).hits);
  return mergeHits(groups);
}
function quoteFor(content, queryTokens, max = 320) {
  const source = String(content ?? '');
  const lower = source.toLowerCase();
  let index = -1;
  for (const token of queryTokens) {
    const found = lower.indexOf(token);
    if (found >= 0 && (index < 0 || found < index)) index = found;
  }
  if (index < 0) return source.slice(0, max);
  const start = Math.max(0, index - 80);
  return (start > 0 ? '…' : '') + source.slice(start, start + max).trim() + (start + max < source.length ? '…' : '');
}
function resolveLanguage(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  const code = LANGUAGE_ALIASES[raw] ?? raw.split(/[-_]/)[0];
  if (SUPPORTED_LANGUAGES.has(code)) return { code, rare: false, raw };
  return { code, rare: true, raw };
}

/* ---------------------------- 1. invoice-ocr ---------------------------- */

// Счёт на арабском: подписи полей. Подписи записаны без лигатур ламе-алье —
// в PDF «الإجمالي» извлекается как «اإلجمالي», порядок букв меняется.
const INVOICE_LABELS = {
  arabic: {
    number: [/رقم\s+الفاتورة/, /فاتورة/],
    // pdftotext при извлечении арабского PDF портит буквы: خ→ك (التاريخ→التاريك), ع→غ (المجموع→المجموغ).
    // Принимаем обе формы: иначе подпись не находится и поле уходит в аномалию.
    date: [/التاري[خك]/],
    inn: [/الرقم\s+الضرب[يى]/],
    total: [/المبلغ\s+[^ \n]*جمالي/, /المجمو[عغ]/, /جمالي/]
  },
  legacy: {
    number: [/(?:сч[её]т(?:\s+на\s+оплату)?|invoice)/i],
    date: [/(?:от|дата)/i],
    inn: [/ИНН/i],
    total: [/(?:итого|сумма\s+итого|всего)/i]
  }
};

// Значение поля рядом с подписью: номер счёта, дата, налоговый номер, сумма.
const INVOICE_VALUES = {
  number: /(?=[^\s]*\d)[A-Za-z0-9][A-Za-z0-9._\/-]{0,29}[A-Za-z0-9/_-]/g,
  date: /\d{1,4}[.\/-]\d{1,2}[.\/-]\d{2,4}/g,
  inn: /\d{10,15}/g,
  total: /\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,]\d{2})?|\d[\d.,]{0,15}[.,]\d{2}/g
};

// Значение рядом с подписью: справа (обычный порядок) или слева (RTL-вёрстка).
// pdftotext в арабских таблицах отдаёт значение левее подписи, поэтому ищем в обе стороны.
function nearValue(lines, labels, value) {
  for (const label of labels) {
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const found = line.match(label);
      if (!found) continue;
      const labelStart = found.index;
      const labelEnd = labelStart + found[0].length;
      let best = null;
      for (const candidate of line.matchAll(value)) {
        const start = candidate.index;
        const end = start + candidate[0].length;
        if (start < labelEnd && end > labelStart) continue;
        const gap = start >= labelEnd ? start - labelEnd : labelStart - end;
        if (!best || gap < best.gap) best = { gap, text: candidate[0] };
      }
      if (best) return best.text.trim();
      // Значение вынесено на следующую строку под подписью.
      for (let next = index + 1; next < lines.length; next += 1) {
        const alone = lines[next].trim();
        if (!alone) continue;
        const matched = alone.match(new RegExp('^[:\\s]*(' + value.source + ')$'));
        if (matched) return matched[1].trim();
        break;
      }
    }
  }
  return null;
}

export function parseInvoice(source) {
  // Управляющие символы bidi (LRE/RLE/PDF) из PDF ломают разбор подписей.
  const normalized = source.replace(/\r/g, '').replace(/[\t ]+/g, ' ').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  const lines = normalized.split('\n');
  const invoiceNumber = nearValue(lines, INVOICE_LABELS.arabic.number, INVOICE_VALUES.number)
    ?? field(normalized, [/(?:сч[её]т(?:\s+на\s+оплату)?|invoice)\s*(?:№|#|n)?\s*([A-ZА-Я0-9/_-]+)/i])
    ?? nearValue(lines, INVOICE_LABELS.legacy.number, INVOICE_VALUES.number);
  const date = nearValue(lines, INVOICE_LABELS.arabic.date, INVOICE_VALUES.date)
    ?? field(normalized, [/(?:от|дата)\s*(\d{2}[./-]\d{2}[./-]\d{4})/i, /\b(\d{2}[./-]\d{2}[./-]\d{4})\b/])
    ?? nearValue(lines, INVOICE_LABELS.legacy.date, INVOICE_VALUES.date);
  const taxFromArabic = nearValue(lines, INVOICE_LABELS.arabic.inn, INVOICE_VALUES.inn);
  const taxFromLegacy = [...normalized.matchAll(/ИНН\s*(?:[:№#]\s*)?(\d{10}(?:\d{2})?)/gi)].map((match) => match[1]);
  const taxFromRtl = nearValue(lines, INVOICE_LABELS.legacy.inn, INVOICE_VALUES.inn);
  const innCandidates = [...new Set([
    ...[taxFromArabic].filter(Boolean),
    ...taxFromLegacy,
    ...(taxFromArabic || taxFromLegacy.length ? [] : [taxFromRtl].filter(Boolean))
  ])];
  const totalMinor = amount(
    nearValue(lines, INVOICE_LABELS.arabic.total, INVOICE_VALUES.total)
    ?? field(normalized, [/(?:итого\s+к\s+оплате|всего\s+к\s+оплате|итого|сумма\s+итого)\s*:?[ \n]*([\d\s]+[.,]\d{2})/i])
    ?? nearValue(lines, INVOICE_LABELS.legacy.total, INVOICE_VALUES.total)
  );
  const netMinor = amount(field(normalized, [/(?:без\s+ндс|сумма\s+без\s+ндс|подытог)\s*:?[ \n]*([\d\s]+[.,]\d{2})/i]));
  const vatMinor = amount(field(normalized, [/(?:^|\n)\s*(?:ндс(?:\s+\d+%)?|в\s+т\.ч\.\s+ндс)\s*:?[ \n]*([\d\s]+[.,]\d{2})/i]));
  const dueDate = field(normalized, [/(?:оплатить\s+до|крайний\s+срок|до\s+оплаты|подлежит\s+оплате\s+до)[^\d]{0,20}(\d{2}[./-]\d{2}[./-]\d{4})/i]);
  const counterpartyName = field(normalized, [/(?:поставщик|исполнитель|заказчик|покупатель|получатель)\s*[:—-]?\s*([^\n]{2,80})/i]);
  const anomalies = [];
  for (const inn of innCandidates) if (russianInn(inn) && !validInn(inn)) anomalies.push({ code: 'invalid_inn_checksum', value: inn });
  if (netMinor !== null && vatMinor !== null && totalMinor !== null && netMinor + vatMinor !== totalMinor) anomalies.push({ code: 'total_mismatch', expectedMinor: netMinor + vatMinor, actualMinor: totalMinor });
  if (!invoiceNumber) anomalies.push({ code: 'invoice_number_missing' });
  if (totalMinor === null) anomalies.push({ code: 'total_missing' });
  if (!innCandidates.length) anomalies.push({ code: 'inn_missing' });
  const found = [invoiceNumber, date, totalMinor, innCandidates.length].filter(Boolean).length;
  return {
    fields: { invoiceNumber, date, innCandidates: [...new Set(innCandidates)], netMinor, vatMinor, totalMinor, currency: 'RUB', dueDate, counterpartyName },
    anomalies, needsReview: anomalies.length > 0,
    extractionConfidence: round(found / 4, 2),
    contentDigest: digest(source),
    method: 'deterministic_text_extraction'
  };
}

const LEDGER_KINDS = [
  { code: 'order', pattern: /заказ|заявк|order/i },
  { code: 'shipment', pattern: /отгруз|отправ|поставк|shipment|delivery|накладн/i },
  { code: 'payment', pattern: /оплат|плат[её]ж|поступ|payment/i },
  { code: 'invoice', pattern: /сч[её]т|invoice|фактур/i }
];
function ledgerKind(doc) {
  const value = String(doc ?? '');
  for (const kind of LEDGER_KINDS) if (kind.pattern.test(value)) return kind.code;
  return 'unknown';
}
function toIsoDate(value) {
  const source = String(value ?? '').trim();
  let match = source.match(/^(\d{2})[./-](\d{2})[./-](\d{4})$/);
  if (match) return `${match[3]}-${match[2]}-${match[1]}`;
  match = source.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : source || null;
}
function daysBetween(from, to) {
  const left = Date.parse(from), right = Date.parse(to);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return null;
  return Math.round((right - left) / 86400000);
}

// Сверка заказа, отгрузки и оплаты: конкретные расхождения с кодом и суммой.
export function reconcileLedger(parsed, ledger) {
  const rows = (ledger || []).map((row, index) => {
    const sumMinor = Number.isFinite(row?.sumMinor) ? row.sumMinor : Number.isFinite(row?.amountMinor) ? row.amountMinor : null;
    return {
      index,
      kind: ledgerKind(row?.doc ?? row?.type ?? row?.kind),
      doc: row?.doc ?? null,
      date: row?.date ?? null,
      dueDate: row?.dueDate ?? null,
      sumMinor,
      inn: row?.inn ?? null
    };
  });
  const byKind = { order: [], shipment: [], payment: [], invoice: [], unknown: [] };
  for (const row of rows) byKind[row.kind].push(row);
  const sum = (list) => list.reduce((total, row) => total + (row.sumMinor ?? 0), 0);
  const orderSumMinor = sum(byKind.order);
  const shipmentSumMinor = sum(byKind.shipment);
  const paymentSumMinor = sum(byKind.payment);
  const totalMinor = parsed?.fields?.totalMinor ?? null;
  const discrepancies = [];
  if (totalMinor !== null && orderSumMinor > 0 && orderSumMinor !== totalMinor) {
    discrepancies.push({ code: 'amount_mismatch', severity: 'high', message: 'Сумма заказа не совпадает со счётом.', expectedMinor: totalMinor, actualMinor: orderSumMinor, amountMinor: Math.abs(orderSumMinor - totalMinor) });
  }
  if (orderSumMinor > 0 && !byKind.shipment.length) {
    discrepancies.push({ code: 'missing_shipment', severity: 'high', message: 'По заказу нет отгрузки.', amountMinor: orderSumMinor, expectedMinor: orderSumMinor, actualMinor: 0 });
  }
  if ((orderSumMinor > 0 || shipmentSumMinor > 0) && !byKind.payment.length) {
    discrepancies.push({ code: 'missing_payment', severity: 'high', message: 'Оплата по заказу не зафиксирована.', amountMinor: orderSumMinor || shipmentSumMinor, expectedMinor: orderSumMinor || shipmentSumMinor, actualMinor: 0 });
  }
  if (totalMinor !== null && paymentSumMinor > totalMinor) {
    discrepancies.push({ code: 'overpayment', severity: 'medium', message: 'Переплата: оплата больше счёта.', expectedMinor: totalMinor, actualMinor: paymentSumMinor, amountMinor: paymentSumMinor - totalMinor });
  }
  if (totalMinor !== null && paymentSumMinor > 0 && paymentSumMinor < totalMinor) {
    discrepancies.push({ code: 'underpayment', severity: 'medium', message: 'Недоплата: оплата меньше счёта.', expectedMinor: totalMinor, actualMinor: paymentSumMinor, amountMinor: totalMinor - paymentSumMinor });
  }
  const dueDate = parsed?.fields?.dueDate ?? byKind.order.find((row) => row.dueDate)?.dueDate ?? null;
  const paymentDates = byKind.payment.map((row) => row.date).filter(Boolean).sort();
  const lastPaymentDate = paymentDates.length ? paymentDates[paymentDates.length - 1] : null;
  if (dueDate && lastPaymentDate) {
    const late = daysBetween(dueDate, lastPaymentDate);
    if (late !== null && late > 0) {
      discrepancies.push({ code: 'payment_overdue', severity: 'medium', message: `Просрочка оплаты: ${late} дн. после срока.`, amountMinor: paymentSumMinor, dueDate, paidAt: lastPaymentDate, daysLate: late });
    }
  }
  const invoiceInn = parsed?.fields?.innCandidates?.[0] ?? null;
  const ledgerInns = [...new Set(rows.map((row) => row.inn).filter(Boolean))];
  const conflictingInns = invoiceInn ? ledgerInns.filter((value) => value !== invoiceInn) : [];
  if (invoiceInn && conflictingInns.length) {
    discrepancies.push({ code: 'counterparty_mismatch', severity: 'high', message: 'Контрагент в реестре отличается от контрагента счёта.', expected: invoiceInn, actual: conflictingInns[0], conflictingInns, amountMinor: null });
  }
  if (totalMinor === null) {
    discrepancies.push({ code: 'invoice_total_missing', severity: 'high', message: 'Итоговая сумма счёта не распознана — сверка сумм невозможна.', amountMinor: null });
  }
  return {
    rows,
    orderSumMinor,
    shipmentSumMinor,
    paymentSumMinor,
    invoiceTotalMinor: totalMinor,
    dueDate,
    invoiceInn,
    ledgerInns,
    sumsEqual: totalMinor !== null && paymentSumMinor === totalMinor,
    discrepancies,
    discrepancyCount: discrepancies.length,
    byKind: Object.fromEntries(Object.entries(byKind).map(([kind, list]) => [kind, list.length]))
  };
}

// План проводок и выгрузки реквизитов в 1С/ERP.
function buildErpPayload(parsed, rows, reconciliation) {
  const fields = parsed.fields;
  const postings = [];
  if (fields.totalMinor !== null) {
    postings.push({
      debit: '62',
      credit: '90.01',
      amountMinor: fields.netMinor ?? fields.totalMinor,
      vatMinor: fields.vatMinor ?? 0,
      basis: `Счёт ${fields.invoiceNumber || 'без номера'} от ${fields.date || 'без даты'}`,
      note: 'Направление проводки (выставленный или полученный счёт) подтверждает бухгалтер.',
      requiresAccountantConfirmation: true
    });
  }
  for (const row of rows.filter((item) => item.kind === 'payment' && item.sumMinor !== null)) {
    postings.push({
      debit: '60',
      credit: '51',
      amountMinor: row.sumMinor,
      basis: `Оплата по счёту ${fields.invoiceNumber || '—'} от ${row.date || '—'}`,
      requiresAccountantConfirmation: true
    });
  }
  const vatRatePercent = fields.netMinor && fields.vatMinor !== null ? round((fields.vatMinor / fields.netMinor) * 100, 2) : null;
  return {
    documentType: 'invoice',
    documentNumber: fields.invoiceNumber,
    documentDate: fields.date,
    dueDate: fields.dueDate,
    counterparty: { inn: fields.innCandidates?.[0] ?? null, name: fields.counterpartyName ?? null },
    currency: fields.currency,
    totals: { netMinor: fields.netMinor, vatMinor: fields.vatMinor, totalMinor: fields.totalMinor, vatRatePercent },
    postings,
    ledger: rows.map((row) => ({ kind: row.kind, doc: row.doc, date: row.date, sumMinor: row.sumMinor, inn: row.inn })),
    reconciliation: reconciliation ? {
      orderSumMinor: reconciliation.orderSumMinor,
      shipmentSumMinor: reconciliation.shipmentSumMinor,
      paymentSumMinor: reconciliation.paymentSumMinor,
      sumsEqual: reconciliation.sumsEqual,
      discrepancies: reconciliation.discrepancies
    } : null,
    sourceDigest: parsed.contentDigest,
    generatedAt: nowIso()
  };
}

// Архив: складываем документ в базу знаний и ищем по смыслу.
function archiveIngest(input, context, parsed, source) {
  if (input.archive === false) return { archived: false, reason: 'disabled' };
  if (!context?.knowledge?.ingest || !context.tenantId) return { archived: false, reason: 'knowledge_unavailable', needs: ['knowledge:archive'] };
  const sourceUri = `invoice:${parsed.fields.invoiceNumber || parsed.contentDigest.slice(0, 16)}`;
  try {
    const ingested = context.knowledge.ingest({
      tenantId: context.tenantId,
      title: `Счёт ${parsed.fields.invoiceNumber || 'без номера'}`,
      sourceUri,
      text: source,
      actor: context.actor
    });
    return { archived: true, sourceUri, documentId: ingested.documentId, version: ingested.version };
  } catch (error) {
    return { archived: false, reason: error.code || 'ingest_failed', needs: ['knowledge:archive'] };
  }
}
function archiveSearch(input, context) {
  const query = text(input.archiveQuery, 'archiveQuery', 10000);
  const normalized = normalizeQuery(query);
  const hits = searchSemantic(context, normalized, 10);
  const matches = hits.map((hit) => ({
    chunkId: hit.chunkId,
    documentId: hit.documentId,
    title: hit.title,
    sourceUri: hit.sourceUri,
    version: hit.version,
    ordinal: hit.ordinal,
    score: hit.score,
    excerpt: quoteFor(hit.content, normalized.tokens)
  }));
  return result({
    mode: 'archive_search',
    archiveQuery: query,
    normalizedQuery: normalized.tokens.join(' '),
    expandedQuery: normalized.expandedQuery,
    queryLanguage: normalized.language,
    matches,
    matchCount: matches.length,
    archiveAvailable: Boolean(context?.knowledge?.search),
    needs: matches.length ? [] : ['knowledge:archive']
  }, {
    artifacts: [{ kind: 'invoice.archive_search', content: { query, matches }, metadata: { matchCount: matches.length } }],
    usage: { unit: 'document', quantity: 1 }
  });
}

export async function invoiceOcr(input, context) {
  if (input.archiveQuery) return archiveSearch(input, context);
  let source = input.text, extraction = null;
  if (!source && input.document) {
    extraction = await extractDocument({ filename: input.document.filename, buffer: Buffer.from(input.document.base64, 'base64'), model: context.model, vision: input.useVision });
    source = extraction.text;
  }
  text(source, 'text or document');
  const parsed = parseInvoice(source);
  const output = { ...parsed, ...(extraction ? { ocr: { method: extraction.method, contentType: extraction.contentType } } : {}) };
  const ledger = input.ledger ? array(input.ledger, 'ledger', 10000) : [];
  const reconciliation = ledger.length ? reconcileLedger(parsed, ledger) : null;
  const erpPayload = buildErpPayload(parsed, reconciliation ? reconciliation.rows : [], reconciliation);
  const archive = archiveIngest(input, context, parsed, source);
  const needs = [...(archive.needs || [])];
  const effects = [
    { type: 'crm.update_invoice', integration: 'crm', payload: { invoiceNumber: parsed.fields.invoiceNumber, totalMinor: parsed.fields.totalMinor, counterpartyInn: parsed.fields.innCandidates?.[0] ?? null, currency: parsed.fields.currency, discrepancies: reconciliation ? reconciliation.discrepancies.map((item) => item.code) : [] }, consequential: true },
    { type: 'erp.post_document', integration: 'erp', payload: erpPayload, consequential: true }
  ];
  return result({
    ...output,
    mode: 'extraction',
    reconciliation,
    erpPayload,
    archive,
    needs,
    discrepancyCount: reconciliation?.discrepancies.length ?? 0
  }, {
    artifacts: [
      { kind: 'invoice.normalized', content: output, metadata: { sourceDigest: parsed.contentDigest } },
      { kind: 'invoice.erp_payload', content: erpPayload, metadata: { sourceDigest: parsed.contentDigest, discrepancies: reconciliation?.discrepancies.length ?? 0 } }
    ],
    effects,
    usage: { unit: 'document', quantity: 1 }
  });
}

/* ------------------------------- 2. rpa -------------------------------- */

const TRANSFORMS = {
  upper: (value) => String(value).toUpperCase(),
  lower: (value) => String(value).toLowerCase(),
  trim: (value) => String(value).trim(),
  string: (value) => String(value),
  number: (value) => toNumber(value),
  abs: (value) => Math.abs(toNumber(value) ?? 0),
  currency: (value) => toNumber(value),
  date_iso: (value) => toIsoDate(value)
};
function toNumber(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const normalized = String(value).replace(/[^\d.,\-]/g, '').replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}
function normalizeMapping(mapping) {
  if (!mapping || typeof mapping !== 'object') return [];
  const source = Array.isArray(mapping) ? mapping : (mapping.fields ?? mapping);
  const entries = [];
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item || typeof item !== 'object' || typeof item.target !== 'string') continue;
      entries.push({ target: item.target, from: item.from ?? item.source ?? item.target, transform: item.transform ?? null, default: item.default, required: item.required === true });
    }
    return entries;
  }
  for (const [target, rule] of Object.entries(source)) {
    if (typeof rule === 'string') entries.push({ target, from: rule, transform: null, default: undefined, required: false });
    else if (rule && typeof rule === 'object') entries.push({ target, from: rule.from ?? rule.source ?? target, transform: rule.transform ?? null, default: rule.default, required: rule.required === true });
  }
  return entries;
}
function defaultMapping(rows, keyName) {
  const names = new Set();
  for (const row of rows) for (const name of Object.keys(row || {})) if (name !== keyName) names.add(name);
  return [...names].map((name) => ({ target: name, from: name, transform: null, default: undefined, required: false }));
}
function applyMapping(row, mapping) {
  const fields = {};
  const skipped = [];
  for (const entry of mapping) {
    const raw = entry.from === '*' ? row : row?.[entry.from];
    let value = raw;
    if (value === undefined || value === null || value === '') {
      if (entry.default !== undefined) value = entry.default;
      else if (entry.required) { skipped.push({ field: entry.target, source: entry.from, reason: 'source_field_missing' }); continue; }
      else continue;
    }
    if (entry.transform) {
      const transform = TRANSFORMS[entry.transform];
      if (!transform) { skipped.push({ field: entry.target, source: entry.from, reason: 'unknown_transform' }); continue; }
      const converted = transform(value);
      if (converted === null || converted === undefined || (typeof converted === 'number' && !Number.isFinite(converted))) {
        skipped.push({ field: entry.target, source: entry.from, reason: 'transform_failed' });
        continue;
      }
      value = converted;
    }
    fields[entry.target] = value;
  }
  return { fields, skipped };
}
function detectSumFields(rows) {
  const names = new Set();
  for (const row of rows) {
    for (const [name, value] of Object.entries(row || {})) {
      if (!/(sum|amount|total|price|major|qty|quantity|value)/i.test(name)) continue;
      if (Number.isFinite(value) || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(String(value).replace(/\s/g, '').replace(',', '.'))))) names.add(name);
    }
  }
  return [...names];
}
function rowSum(row, fields) {
  if (!row) return 0;
  return fields.reduce((total, name) => {
    const value = row[name];
    if (Number.isFinite(value)) return total + value;
    const parsed = Number(String(value ?? '').replace(/\s/g, '').replace(',', '.'));
    return total + (Number.isFinite(parsed) ? parsed : 0);
  }, 0);
}

// Исполнитель переносов: маппинг, реестр переноса, триггеры, сверка реестров.
export function rpa(input, context) {
  const left = array(input.left, 'left');
  const right = array(input.right ?? [], 'right');
  text(input.key, 'key', 100);
  const index = new Map(right.map((row, i) => [String(row[input.key]), i]));
  const matched = [], missingRight = [], conflicts = [];
  for (const [i, row] of left.entries()) {
    const key = String(row[input.key]);
    if (!index.has(key)) { missingRight.push({ leftIndex: i, key }); continue; }
    const other = right[index.get(key)];
    const differences = Object.keys(row).filter((field) => JSON.stringify(row[field]) !== JSON.stringify(other[field])).map((field) => ({ field, left: row[field], right: other[field] }));
    if (differences.length) conflicts.push({ key, differences });
    else matched.push(key);
  }
  const matchedKeys = new Set(matched);
  const missingLeft = right.filter((row) => !matchedKeys.has(String(row[input.key])) && !conflicts.some((c) => c.key === String(row[input.key]))).map((row) => String(row[input.key]));

  // Реестр переноса: что переносим, что конфликтует, что пропускаем.
  const mapping = normalizeMapping(input.mapping);
  const effectiveMapping = mapping.length ? mapping : defaultMapping(left, input.key);
  const transferred = [], transferConflicts = [], skipped = [];
  for (const [i, row] of left.entries()) {
    const key = String(row[input.key]);
    const applied = applyMapping(row, effectiveMapping);
    if (applied.skipped.length) { skipped.push({ key, index: i, reasons: applied.skipped }); continue; }
    const other = index.has(key) ? right[index.get(key)] : null;
    if (other) {
      const differences = Object.entries(applied.fields)
        .filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(other[field]))
        .map(([field, value]) => ({ field, source: value, target: other[field] }));
      if (differences.length) { transferConflicts.push({ key, index: i, differences }); continue; }
    }
    transferred.push({ key, index: i, action: other ? 'update' : 'create', fields: applied.fields });
  }
  const dryRun = input.transfer !== true;
  const effects = input.paymentDraft ? [{ type: 'bank.payment_draft', integration: input.integration || 'bank', payload: input.paymentDraft, consequential: true }] : [];
  const needs = [];

  // Триггер на событие: пришёл счёт → платёжное поручение.
  const trigger = input.trigger && typeof input.trigger === 'object' ? input.trigger : null;
  let triggerState = null;
  if (trigger && typeof trigger.type === 'string') {
    const payload = trigger.payload && typeof trigger.payload === 'object' ? trigger.payload : {};
    triggerState = { type: trigger.type, handled: false, effect: null, needs: [] };
    if (trigger.type === 'invoice_received' || trigger.type === 'payment_requested') {
      const draft = input.paymentDraft || payload.paymentDraft || payload.payment_order || null;
      if (draft) {
        const effect = { type: 'bank.payment_draft', integration: 'bank', payload: { ...payload, ...draft }, consequential: true };
        const existing = effects.find((item) => item.type === effect.type);
        if (existing) existing.payload = { ...existing.payload, ...effect.payload };
        else effects.push(effect);
        triggerState.handled = true;
        triggerState.effect = effect.type;
      } else {
        triggerState.needs.push('rpa:payment_draft');
        needs.push('rpa:payment_draft');
      }
    } else if (trigger.type === 'invoice_confirmed' || trigger.type === 'document_signed') {
      const effect = { type: 'erp.post_document', integration: 'erp', payload: { ...payload }, consequential: true };
      effects.push(effect);
      triggerState.handled = true;
      triggerState.effect = effect.type;
    } else {
      triggerState.needs.push(`trigger:${trigger.type}`);
      needs.push(`trigger:${trigger.type}`);
    }
  }

  // Реальный перенос — только по явному transfer: true.
  if (!dryRun && transferred.length) {
    effects.push({
      type: 'rpa.transfer_records',
      integration: input.target || 'erp',
      payload: { records: transferred.map((row) => ({ key: row.key, action: row.action, fields: row.fields })), count: transferred.length },
      consequential: true
    });
  }

  // Отчёт и сверка реестров.
  const sumFields = detectSumFields([...left, ...right]);
  const keys = [...new Set([...left.map((row) => String(row[input.key])), ...right.map((row) => String(row[input.key]))])];
  const byKey = keys.map((key) => {
    const leftRow = left.find((row) => String(row[input.key]) === key);
    const rightRow = right.find((row) => String(row[input.key]) === key);
    const leftSum = sumFields.length ? rowSum(leftRow, sumFields) : null;
    const rightSum = sumFields.length ? rowSum(rightRow, sumFields) : null;
    const status = !leftRow ? 'missing_left' : !rightRow ? 'missing_right' : leftSum !== null && rightSum !== null && leftSum !== rightSum ? 'amount_mismatch' : 'equal';
    return { key, leftSum, rightSum, difference: leftSum !== null && rightSum !== null ? round(leftSum - rightSum, 2) : null, status };
  });
  const leftTotal = sumFields.length ? round(left.reduce((total, row) => total + rowSum(row, sumFields), 0), 2) : null;
  const rightTotal = sumFields.length ? round(right.reduce((total, row) => total + rowSum(row, sumFields), 0), 2) : null;
  const reconciliation = {
    sumFields,
    unit: sumFields.some((name) => /minor/i.test(name)) ? 'minor' : 'units',
    leftRows: left.length,
    rightRows: right.length,
    matchedRows: matched.length,
    leftTotal,
    rightTotal,
    delta: leftTotal !== null && rightTotal !== null ? round(leftTotal - rightTotal, 2) : null,
    balanced: leftTotal !== null && rightTotal !== null ? leftTotal === rightTotal : null,
    byKey,
    discrepancyCount: byKey.filter((row) => row.status !== 'equal').length,
    summary: sumFields.length
      ? `Сверено ${keys.length} записей по полям ${sumFields.join(', ')}; расхождений: ${byKey.filter((row) => row.status !== 'equal').length}.`
      : `Сверено ${keys.length} записей; числовые суммы в реестрах не обнаружены.`
  };

  return result({
    matched: matched.length,
    missingRight,
    missingLeft,
    conflicts,
    balancesEqual: !missingRight.length && !missingLeft.length && !conflicts.length,
    transfer: {
      dryRun,
      applied: !dryRun && transferred.length > 0,
      target: input.target || 'erp',
      mapping: effectiveMapping.map((entry) => ({ target: entry.target, from: entry.from, transform: entry.transform ?? null })),
      transferred,
      conflicts: transferConflicts,
      skipped,
      counts: { transferred: transferred.length, conflicts: transferConflicts.length, skipped: skipped.length, total: left.length }
    },
    reconciliation,
    trigger: triggerState,
    needs
  }, { effects, usage: { unit: 'operation', quantity: Math.max(left.length, right.length, 1) } });
}

/* --------------------------- 3. knowledge-rag --------------------------- */

// Связи между понятиями: термин → документы → связанные термины.
function extractConcepts(citations, queryTokens, limit = 10) {
  const excluded = new Set(queryTokens.map(normalizeToken));
  const stats = new Map();
  for (const citation of citations) {
    const tokens = terms(citation.content || '').map(normalizeToken);
    const unique = [...new Set(tokens)];
    for (const token of unique) {
      if (excluded.has(token) || token.length < 3) continue;
      if (!stats.has(token)) stats.set(token, { term: token, documents: new Set(), mentions: 0, co: new Map() });
      const entry = stats.get(token);
      entry.documents.add(citation.sourceUri || citation.documentId || citation.chunkId);
      entry.mentions += tokens.filter((item) => item === token).length;
      for (const other of unique) {
        if (other === token || excluded.has(other) || other.length < 3) continue;
        entry.co.set(other, (entry.co.get(other) || 0) + 1);
      }
    }
  }
  return [...stats.values()]
    .map((entry) => ({
      term: entry.term,
      documentCount: entry.documents.size,
      documents: [...entry.documents].slice(0, 5),
      mentions: entry.mentions,
      relatedTerms: [...entry.co.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([term]) => term),
      score: round(entry.documents.size + Math.log1p(entry.mentions), 3)
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export async function knowledgeRag(input, context) {
  const ingest = input.ingest && typeof input.ingest === 'object' && typeof input.ingest.text === 'string' && input.ingest.text.trim() ? input.ingest : null;
  if (ingest) return result(context.knowledge.ingest({ tenantId: context.tenantId, title: ingest.title || 'Document', sourceUri: ingest.sourceUri, text: text(ingest.text, 'ingest.text', 10000000), actor: context.actor }), { usage: { unit: 'document', quantity: 1 } });
  const query = text(input.query, 'query', 100000);
  const normalized = normalizeQuery(query);
  const search = knowledgeSearch(context, normalized.expandedQuery, 8);
  const needs = [];
  let citations = search.hits.map((hit) => ({ chunkId: hit.chunkId, documentId: hit.documentId, title: hit.title, sourceUri: hit.sourceUri, version: hit.version, ordinal: hit.ordinal, content: hit.content, score: hit.score }));
  let answer;
  let mode = 'extractive';
  if (!citations.length) {
    answer = 'В локальной базе знаний нет подтверждающего фрагмента.';
    if (!search.available) needs.push('knowledge:base');
  } else if (input.useModel === true) {
    const schema = modelSchema({ answer: { type: 'string', minLength: 1, maxLength: 10000 }, chunkIds: { type: 'array', maxItems: 8, items: { type: 'string' } } });
    const generated = await context.model.complete({
      system: 'Отвечай на языке вопроса пользователя, опираясь только на приведённые фрагменты. Если данных недостаточно — прямо скажи об этом. Верни JSON.',
      prompt: JSON.stringify({ query, language: normalized.language, excerpts: citations.map((citation) => ({ chunkId: citation.chunkId, content: citation.content })) }),
      schema
    });
    const cited = (generated.chunkIds || []).filter((chunkId) => citations.some((citation) => citation.chunkId === chunkId));
    if (!cited.length) {
      answer = 'В локальной базе знаний нет подтверждающего фрагмента.';
      needs.push('model:citation_mismatch');
    } else {
      answer = generated.answer;
      mode = 'local_model_with_citations';
      citations = citations.filter((citation) => cited.includes(citation.chunkId));
    }
  } else {
    answer = citations.map((citation) => citation.content).join('\n\n');
  }
  const relatedConcepts = extractConcepts(citations, normalized.tokens);
  const sources = citations.map((citation) => ({
    title: citation.title,
    sourceUri: citation.sourceUri,
    chunkId: citation.chunkId,
    quote: quoteFor(citation.content, normalized.tokens),
    score: citation.score
  }));
  return result({
    answer,
    citations,
    grounded: citations.length > 0,
    mode,
    normalizedQuery: normalized.tokens.join(' '),
    expandedQuery: normalized.expandedQuery,
    queryLanguage: normalized.language,
    answerLanguage: normalized.language,
    queryVariants: normalized.expandedTerms.slice(0, 12),
    relatedConcepts,
    sources,
    needs
  }, { usage: { unit: 'query', quantity: 1 } });
}

/* ---------------------------- 4. accounting ----------------------------- */

const STATEMENT_DATE = /(\d{2}[.\-/]\d{2}[.\-/]\d{4})|(\d{4}-\d{2}-\d{2})/;
const STATEMENT_AMOUNT = /(-?\+?\d[\d\s\u00a0]*[.,]\d{2})/;
const STATEMENT_AMOUNT_WHOLE = /(-?\d[\d\s\u00a0]{3,})/;
const COUNTERPARTY_PATTERN = /(ООО|ИП|АО|ПАО|ОАО|ЗАО|ГУП|МУП|ФГУП|ФНС|УФК|НКО)\s*[«"]?([^«»",;\n]{2,60})/iu;
const COUNTERPARTY_STOP = new Set(['по', 'от', 'за', 'для', 'на', 'в', 'счёт', 'счет', '№', 'договор', 'договора', 'договору', 'услуг', 'услуги', 'услугу', 'товар', 'товаров', 'работ', 'работы', 'соглашению', 'счету']);
function toMinor(value) {
  if (value === undefined || value === null) return null;
  const normalized = String(value).replace(/[^\d.,\-]/g, '').replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : null;
}
function extractCounterparty(purpose) {
  const source = String(purpose ?? '');
  const legal = source.match(COUNTERPARTY_PATTERN);
  if (!legal) {
    const quoted = source.match(/«([^»]{2,60})»/);
    return quoted ? quoted[1].trim() : null;
  }
  const name = [];
  for (const word of legal[2].split(/\s+/).filter(Boolean)) {
    if (name.length >= 3) break;
    if (COUNTERPARTY_STOP.has(word.toLowerCase().replace(/[.,]$/, ''))) break;
    name.push(word);
  }
  const cleaned = name.join(' ').replace(/[«»".,]+$/, '').trim();
  return cleaned ? `${legal[1]} ${cleaned}`.trim() : null;
}

// Разбор текстовой банковской выписки: дата, сумма, назначение, контрагент.
export function parseStatementText(raw) {
  const transactions = [];
  const issues = [];
  let openingBalanceMinor = null;
  let closingBalanceMinor = null;
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const balanceMatch = trimmed.match(/остаток\s+(на\s+начало|на\s+конец|входящий|исходящий)[^0-9-]{0,12}(-?[\d\s\u00a0]*[.,]\d{2})/i);
    if (balanceMatch) {
      const value = toMinor(balanceMatch[2]);
      if (/начало|входящий/i.test(balanceMatch[1])) openingBalanceMinor = value;
      else closingBalanceMinor = value;
      continue;
    }
    if (/выписка|statement|банк|сч[её]т\s*за\s+период/i.test(trimmed) && !STATEMENT_DATE.test(trimmed)) continue;
    const dateMatch = trimmed.match(STATEMENT_DATE);
    if (!dateMatch) { issues.push({ line: trimmed.slice(0, 160), reason: 'date_not_found' }); continue; }
    const date = toIsoDate(dateMatch[1] || dateMatch[2]);
    const rest = trimmed.slice(dateMatch.index + dateMatch[0].length);
    let amountMatch = rest.match(STATEMENT_AMOUNT);
    if (!amountMatch) amountMatch = rest.match(STATEMENT_AMOUNT_WHOLE);
    if (!amountMatch) { issues.push({ line: trimmed.slice(0, 160), reason: 'amount_not_found' }); continue; }
    let amountMinor = toMinor(amountMatch[1]);
    const head = rest.slice(0, amountMatch.index).trim();
    const tail = rest.slice(amountMatch.index + amountMatch[0].length).trim();
    const purpose = [head, tail].filter(Boolean).join(' ');
    if (/расход|дебет|debit|списан|выдача|оплата\s+по/i.test(purpose) && amountMinor > 0) amountMinor = -amountMinor;
    if (/приход|кредит|credit|зачислен|поступлен/i.test(purpose) && amountMinor < 0) amountMinor = Math.abs(amountMinor);
    const accounts = purpose.match(/дт\.?\s*(\d{2,3})\s*кт\.?\s*(\d{2,3})/i);
    transactions.push({
      date,
      amountMinor,
      counterparty: extractCounterparty(purpose),
      purpose: purpose || null,
      debitAccount: accounts ? accounts[1] : undefined,
      creditAccount: accounts ? accounts[2] : undefined
    });
  }
  return { transactions, issues, openingBalanceMinor, closingBalanceMinor };
}
function parseTransactions(raw) {
  if (typeof raw === 'string') {
    const parsed = parseStatementText(raw);
    return { ...parsed, source: 'text_statement' };
  }
  return { transactions: array(raw, 'transactions', 100000), issues: [], openingBalanceMinor: null, closingBalanceMinor: null, source: 'array' };
}
function extractVat(purpose, amountMinor) {
  const source = String(purpose ?? '');
  const explicit = source.match(/(?:в\s*т\.?\s*ч\.?|ндс)\s*:?\s*([\d\s\u00a0]*[.,]\d{2})/i);
  if (explicit) return { vatMinor: toMinor(explicit[1]) ?? 0, ratePercent: null, source: 'explicit' };
  const rate = source.match(/ндс[^0-9%]{0,10}(\d{1,2})\s*%/i);
  if (rate) {
    const percent = Number(rate[1]);
    if (percent > 0 && percent < 100) return { vatMinor: Math.round(Math.abs(amountMinor) * percent / (100 + percent)), ratePercent: percent, source: 'rate' };
  }
  return { vatMinor: 0, ratePercent: null, source: 'none' };
}
function findSequenceGaps(transactions) {
  const groups = new Map();
  for (const [index, transaction] of transactions.entries()) {
    const raw = transaction.number ?? transaction.docNumber ?? transaction.numberDoc ?? transaction.doc;
    if (raw === undefined || raw === null) continue;
    const match = String(raw).match(/^(\D*)(\d+)$/);
    if (!match) continue;
    const prefix = match[1];
    const value = Number(match[2]);
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push({ index, value });
  }
  const gaps = [];
  for (const [prefix, items] of groups) {
    items.sort((a, b) => a.value - b.value);
    for (let i = 1; i < items.length; i++) {
      const diff = items[i].value - items[i - 1].value;
      if (diff > 1) gaps.push({ prefix, from: items[i - 1].value, to: items[i].value, missing: diff - 1, index: items[i].index });
    }
  }
  return gaps;
}
const POSTING_RATIONALE = {
  '51|62': 'Поступление от покупателя: Дт 51 «Расчётный счёт» — Кт 62 «Расчёты с покупателями».',
  '60|51': 'Оплата поставщику: Дт 60 «Расчёты с поставщиками» — Кт 51 «Расчётный счёт».',
  '51|60': 'Возврат поставщику: Дт 51 «Расчётный счёт» — Кт 60 «Расчёты с поставщиками».',
  '51|62.01': 'Аванс от покупателя: Дт 51 «Расчётный счёт» — Кт 62 «Расчёты с покупателями».'
};

export function accounting(input, context) {
  const parsed = parseTransactions(input.transactions);
  const transactions = parsed.transactions;
  const policy = input.policy && typeof input.policy === 'object' ? input.policy : {};
  const seen = new Map(), duplicates = [], suspicious = [];
  const windowDays = Number.isFinite(policy.duplicatesWindowDays) ? policy.duplicatesWindowDays : 0;
  const windowIndex = new Map();
  const suspiciousLimitMinor = Number.isFinite(policy.suspiciousLimitMinor) ? policy.suspiciousLimitMinor : 10_000_000_000;
  for (const [index, transaction] of transactions.entries()) {
    number(transaction.amountMinor, `transactions[${index}].amountMinor`);
    const key = [transaction.date, transaction.amountMinor, transaction.counterparty || '', transaction.purpose || ''].join('|');
    if (seen.has(key)) duplicates.push({ firstIndex: seen.get(key), duplicateIndex: index, key, code: 'exact_duplicate', windowDays: 0 });
    else seen.set(key, index);
    if (windowDays > 0) {
      const windowKey = [transaction.amountMinor, transaction.counterparty || '', transaction.purpose || ''].join('|');
      const previous = windowIndex.get(windowKey) || [];
      const match = previous.find((item) => {
        const days = daysBetween(toIsoDate(item.date), toIsoDate(transaction.date));
        return days === null ? false : Math.abs(days) <= windowDays;
      });
      if (match && !duplicates.some((item) => item.duplicateIndex === index)) duplicates.push({ firstIndex: match.index, duplicateIndex: index, key, code: 'window_duplicate', windowDays });
      previous.push({ index, date: transaction.date });
      windowIndex.set(windowKey, previous);
    }
    const purpose = transaction.purpose || '';
    const absolute = Math.abs(transaction.amountMinor);
    if (/налич|обнал|крипт|срочно.*перевод/i.test(purpose)) suspicious.push({ index, reason: 'rule_review', transaction });
    else if (absolute >= suspiciousLimitMinor && transaction.amountMinor % 1_000_000_000 === 0) suspicious.push({ index, reason: 'round_large_sum', transaction });
    else if (absolute > suspiciousLimitMinor) suspicious.push({ index, reason: 'limit_exceeded', transaction });
  }

  // Проводки с обоснованием по каждой операции.
  const proposedEntries = transactions.map((transaction, index) => {
    const debit = transaction.debitAccount || (transaction.amountMinor >= 0 ? '51' : '60');
    const credit = transaction.creditAccount || (transaction.amountMinor >= 0 ? '62' : '51');
    const duplicate = duplicates.some((item) => item.duplicateIndex === index);
    const isSuspicious = suspicious.some((item) => item.index === index);
    const rationale = POSTING_RATIONALE[`${debit}|${credit}`] || `Дт ${debit} — Кт ${credit}: типовая проводка по операции «${transaction.purpose || 'без назначения'}».`;
    return {
      index,
      debit,
      credit,
      amountMinor: Math.abs(transaction.amountMinor),
      status: duplicate ? 'duplicate_review' : 'draft',
      basis: transaction.purpose || null,
      rationale,
      accountsInferred: !transaction.debitAccount && !transaction.creditAccount,
      requiresAccountantReview: duplicate || isSuspicious
    };
  });

  // Нестыковки: остатки, лимиты, пропущенные проводки.
  const mismatches = [];
  const totalMinor = transactions.reduce((sum, transaction) => sum + transaction.amountMinor, 0);
  const expectedOpeningMinor = Number.isFinite(policy.openingBalanceMinor) ? policy.openingBalanceMinor : parsed.openingBalanceMinor;
  const expectedClosingMinor = Number.isFinite(policy.closingBalanceMinor) ? policy.closingBalanceMinor : parsed.closingBalanceMinor;
  if (expectedOpeningMinor !== null && expectedClosingMinor !== null) {
    const computed = expectedOpeningMinor + totalMinor;
    if (computed !== expectedClosingMinor) mismatches.push({ code: 'closing_balance_mismatch', severity: 'high', expectedMinor: expectedClosingMinor, actualMinor: computed, differenceMinor: computed - expectedClosingMinor });
  }
  if (parsed.openingBalanceMinor !== null && expectedOpeningMinor !== null && parsed.openingBalanceMinor !== expectedOpeningMinor) {
    mismatches.push({ code: 'opening_balance_mismatch', severity: 'high', expectedMinor: expectedOpeningMinor, actualMinor: parsed.openingBalanceMinor, differenceMinor: parsed.openingBalanceMinor - expectedOpeningMinor });
  }
  if (Number.isFinite(policy.limitMinor) && Math.abs(totalMinor) > policy.limitMinor) {
    mismatches.push({ code: 'limit_exceeded', severity: 'high', limitMinor: policy.limitMinor, actualMinor: totalMinor, differenceMinor: Math.abs(totalMinor) - policy.limitMinor });
  }
  const byDate = new Map();
  for (const transaction of transactions) {
    const date = toIsoDate(transaction.date) || 'unknown';
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(transaction);
  }
  const dailyBalances = [];
  let running = expectedOpeningMinor ?? 0;
  for (const [date, rows] of [...byDate.entries()].sort()) {
    const turnoverMinor = rows.reduce((sum, transaction) => sum + transaction.amountMinor, 0);
    const openingMinor = running;
    running = openingMinor + turnoverMinor;
    dailyBalances.push({ date, operations: rows.length, openingMinor, turnoverMinor, closingMinor: running });
    if (Number.isFinite(policy.dailyLimitMinor) && Math.abs(turnoverMinor) > policy.dailyLimitMinor) {
      mismatches.push({ code: 'daily_limit_exceeded', severity: 'high', date, limitMinor: policy.dailyLimitMinor, actualMinor: turnoverMinor });
    }
  }
  for (const gap of findSequenceGaps(transactions)) {
    mismatches.push({ code: 'missing_entry', severity: 'high', ...gap, message: `Пропущены проводки ${gap.prefix}${gap.from + 1}–${gap.prefix}${gap.to - 1}.` });
  }
  for (const [index, transaction] of transactions.entries()) {
    if (!transaction.counterparty) mismatches.push({ code: 'counterparty_missing', severity: 'low', index, message: 'Не указан контрагент — проводку нельзя отнести к расчётам.' });
    if (!transaction.date) mismatches.push({ code: 'date_missing', severity: 'medium', index, message: 'Не указана дата операции.' });
  }

  // Данные для налоговой отчётности.
  const byCounterparty = new Map();
  const byPeriod = new Map();
  const byVatRate = new Map();
  let inflowMinor = 0, outflowMinor = 0, vatTotalMinor = 0;
  for (const transaction of transactions) {
    const vat = extractVat(transaction.purpose, transaction.amountMinor);
    const counterparty = transaction.counterparty || 'не указан';
    const period = (toIsoDate(transaction.date) || 'неизвестно').slice(0, 7);
    const amount = transaction.amountMinor;
    if (amount >= 0) inflowMinor += amount; else outflowMinor += amount;
    vatTotalMinor += vat.vatMinor;
    if (!byCounterparty.has(counterparty)) byCounterparty.set(counterparty, { counterparty, operations: 0, totalMinor: 0, vatMinor: 0 });
    const counterpartyRow = byCounterparty.get(counterparty);
    counterpartyRow.operations += 1;
    counterpartyRow.totalMinor += amount;
    counterpartyRow.vatMinor += vat.vatMinor;
    if (!byPeriod.has(period)) byPeriod.set(period, { period, operations: 0, totalMinor: 0, vatMinor: 0 });
    const periodRow = byPeriod.get(period);
    periodRow.operations += 1;
    periodRow.totalMinor += amount;
    periodRow.vatMinor += vat.vatMinor;
    const rateKey = vat.ratePercent ?? 'не указан';
    if (!byVatRate.has(rateKey)) byVatRate.set(rateKey, { ratePercent: vat.ratePercent, operations: 0, totalMinor: 0, vatMinor: 0 });
    const vatRow = byVatRate.get(rateKey);
    vatRow.operations += 1;
    vatRow.totalMinor += amount;
    vatRow.vatMinor += vat.vatMinor;
  }
  const counterpartyRows = [...byCounterparty.values()].sort((a, b) => b.totalMinor - a.totalMinor);
  const periodRows = [...byPeriod.values()].sort((a, b) => a.period.localeCompare(b.period));
  const vatRows = [...byVatRate.values()];
  const counterpartyTotalMinor = counterpartyRows.reduce((sum, row) => sum + row.totalMinor, 0);
  const periodTotalMinor = periodRows.reduce((sum, row) => sum + row.totalMinor, 0);
  const flags = [];
  if (counterpartyTotalMinor !== totalMinor || periodTotalMinor !== totalMinor) flags.push('control_sum_mismatch');
  if (counterpartyRows.some((row) => row.counterparty === 'не указан')) flags.push('counterparty_missing');
  if (mismatches.length) flags.push('reconciliation_mismatch');
  if (suspicious.length) flags.push('suspicious_operations');
  if (duplicates.length) flags.push('duplicate_operations');
  if (vatRows.every((row) => row.vatMinor === 0)) flags.push('vat_not_detected');
  const taxData = {
    operations: transactions.length,
    totals: { inflowMinor, outflowMinor, netMinor: totalMinor, vatMinor: vatTotalMinor },
    byCounterparty: counterpartyRows.map((row) => ({ ...row, share: totalMinor ? round(row.totalMinor / totalMinor, 3) : null })),
    byPeriod: periodRows,
    byVatRate: vatRows,
    controlSums: {
      transactionsTotalMinor: totalMinor,
      byCounterpartyTotalMinor: counterpartyTotalMinor,
      byPeriodTotalMinor: periodTotalMinor,
      balanced: counterpartyTotalMinor === totalMinor && periodTotalMinor === totalMinor
    },
    flags,
    declarationReady: flags.length === 0
  };

  return result({
    count: transactions.length,
    totalMinor,
    duplicates,
    suspicious,
    proposedEntries,
    mismatches,
    dailyBalances,
    source: parsed.source,
    parseIssues: parsed.issues,
    balances: { openingMinor: expectedOpeningMinor ?? null, closingMinor: expectedClosingMinor ?? (dailyBalances.length ? dailyBalances[dailyBalances.length - 1].closingMinor : null) },
    taxData,
    humanReviewRequired: suspicious.length > 0 || duplicates.length > 0 || mismatches.length > 0
  }, {
    artifacts: [
      { kind: 'accounting.reconciliation', content: { duplicates, suspicious, proposedEntries, mismatches, dailyBalances } },
      { kind: 'accounting.tax_data', content: taxData, metadata: { operations: transactions.length, declarationReady: taxData.declarationReady } }
    ],
    usage: { unit: 'transaction', quantity: Math.max(1, transactions.length) }
  });
}

/* ---------------------------- 5. translator ----------------------------- */

const PLACEHOLDER_PATTERN = /\{\{[^}]+\}\}|\{[a-zA-Z0-9_.\-]+\}|%[sdv]|%[0-9]+\$[sdv]|\$\{[^}]+\}|\[\d+\]/g;
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function languageFormats(code) {
  return LANGUAGE_FORMATS[code] || { date: 'YYYY-MM-DD', number: '1,234.56', currency: '1,234.56', currencyCode: 'EUR', firstDayOfWeek: 1 };
}

// Перевод с сохранением терминологии: глоссарий защищаем от перевода.
async function translatePlain(context, { source, targetLanguage, glossary }) {
  const protectedItems = [];
  let protectedText = source;
  for (const [term, translation] of Object.entries(glossary).sort((a, b) => b[0].length - a[0].length)) {
    protectedText = protectedText.replace(new RegExp(escapeRegExp(term), 'giu'), () => {
      const placeholder = `${protectedItems.length}`;
      protectedItems.push({ placeholder, translation });
      return placeholder;
    });
  }
  const translated = await context.model.complete({ system: 'Translate faithfully. Preserve markup, placeholders, numbers and meaning. Do not add explanations.', prompt: `Target language: ${targetLanguage}\n\n${protectedText}`, schema: modelSchema({ translation: { type: 'string', minLength: 1 } }) });
  let translation = translated.translation;
  for (const item of protectedItems) translation = translation.replaceAll(item.placeholder, item.translation);
  return { translation, glossaryApplied: protectedItems.length };
}

// Автоадаптация интерфейсов: строки, плейсхолдеры, форматы по языку.
async function localizeStrings(context, { strings, targetLanguage, glossary, formats }) {
  const prepared = strings.map((item) => {
    const original = String(item.text ?? '');
    const placeholders = [...new Set(original.match(PLACEHOLDER_PATTERN) || [])];
    let protectedText = original;
    const protectedItems = [];
    for (const [term, translation] of Object.entries(glossary).sort((a, b) => b[0].length - a[0].length)) {
      protectedText = protectedText.replace(new RegExp(escapeRegExp(term), 'giu'), () => {
        const placeholder = `⟦${protectedItems.length}⟧`;
        protectedItems.push({ placeholder, translation });
        return placeholder;
      });
    }
    for (const placeholder of placeholders) protectedText = protectedText.replaceAll(placeholder, `⟦P${placeholder}⟧`);
    return { key: item.key, text: original, protectedText, protectedItems, placeholders };
  });
  const schema = modelSchema({
    translations: {
      type: 'array', minItems: 1, maxItems: 500,
      items: {
        type: 'object', additionalProperties: false, required: ['key', 'text'],
        properties: { key: { type: 'string', minLength: 1 }, text: { type: 'string', minLength: 1 } }
      }
    }
  });
  const generated = await context.model.complete({
    system: 'You are a UI localization engine. Translate every string into the target language. Keep placeholders like {name}, %s and ${var} exactly as they are. Keep terminology consistent with the glossary. Do not add explanations. Return strict JSON.',
    prompt: JSON.stringify({ task: 'ui_localization', targetLanguage, locale: formats, glossary, strings: prepared.map((item) => ({ key: item.key, text: item.protectedText })) }),
    schema
  });
  const byKey = new Map((generated.translations || []).map((row) => [row.key, row.text]));
  const rows = [];
  const missingKeys = [];
  let glossaryApplied = 0;
  for (const item of prepared) {
    const raw = byKey.get(item.key);
    if (raw === undefined || raw === null || raw === '') { missingKeys.push(item.key); continue; }
    let value = String(raw);
    for (const protectedItem of item.protectedItems) {
      if (value.includes(protectedItem.placeholder)) glossaryApplied += 1;
      value = value.replaceAll(protectedItem.placeholder, protectedItem.translation);
    }
    const placeholderIssues = [];
    for (const placeholder of item.placeholders) {
      const sentinel = `⟦P${placeholder}⟧`;
      if (value.includes(sentinel)) value = value.replaceAll(sentinel, placeholder);
      else if (!value.includes(placeholder)) { placeholderIssues.push(placeholder); value = `${value} ${placeholder}`.trim(); }
    }
    rows.push({ key: item.key, text: item.text, translation: value, placeholders: item.placeholders, placeholderIssues });
  }
  return { strings: rows, missingKeys, glossaryApplied };
}

// Локализация в CI/CD: файлы проекта, готовый пакет переводов, missingKeys.
async function localizeProject(context, { project, targetLanguage, glossary, formats }) {
  const files = Array.isArray(project.files) ? project.files : [];
  const results = [];
  const missingKeys = [];
  const needs = [];
  let glossaryApplied = 0;
  for (const file of files.slice(0, 50)) {
    const path = file?.path ?? null;
    const strings = Array.isArray(file?.strings) ? file.strings.filter((item) => item && typeof item.key === 'string') : [];
    if (!strings.length) {
      results.push({ path, status: 'needs_source_strings', strings: [], missingKeys: [], needs: ['project:file-content'] });
      needs.push('project:file-content');
      continue;
    }
    const localized = await localizeStrings(context, { strings, targetLanguage, glossary, formats });
    glossaryApplied += localized.glossaryApplied;
    for (const key of localized.missingKeys) missingKeys.push(path ? `${path}:${key}` : key);
    results.push({
      path,
      status: localized.missingKeys.length ? 'incomplete' : 'localized',
      strings: localized.strings.map((item) => ({ key: item.key, text: item.text, translation: item.translation })),
      missingKeys: localized.missingKeys
    });
  }
  return {
    files: results,
    glossaryApplied,
    needs,
    summary: {
      repo: project.repo ?? null,
      branch: project.branch ?? null,
      files: results.length,
      translatedFiles: results.filter((item) => item.status === 'localized').length,
      missingKeys,
      ready: results.length > 0 && missingKeys.length === 0 && results.every((item) => item.status === 'localized')
    }
  };
}

export async function translator(input, context) {
  const targetLanguage = text(input.targetLanguage, 'targetLanguage', 80);
  const language = resolveLanguage(targetLanguage);
  const glossary = input.glossary && typeof input.glossary === 'object' ? input.glossary : {};
  const formats = languageFormats(language.code);
  const needs = [];
  const effects = [];
  const artifacts = [];
  const uiStrings = Array.isArray(input.uiStrings) ? input.uiStrings.filter((item) => item && typeof item.key === 'string' && typeof item.text === 'string') : [];
  const project = input.project && typeof input.project === 'object' ? input.project : null;
  const output = {
    sourceLanguage: input.sourceLanguage || 'auto',
    targetLanguage,
    languageCode: language.code,
    languageSupport: language.rare ? 'rare' : 'supported',
    localeFormats: formats,
    translation: '',
    glossaryApplied: 0,
    requiresReview: input.requiresReview !== false,
    needs
  };

  // Редкий или неизвестный язык: честно уводим в коннектор-переводчик.
  if (language.rare) {
    needs.push('model:rare-language');
    effects.push({
      type: 'translate.request',
      integration: 'translate',
      payload: { sourceLanguage: output.sourceLanguage, targetLanguage, text: input.text ?? null, uiStrings: input.uiStrings ?? null, project: input.project ?? null },
      consequential: true
    });
    output.translationStatus = 'routed_to_connector';
    output.humanReviewRequired = true;
    return result(output, { effects, usage: { unit: 'character', quantity: String(input.text ?? '').length } });
  }

  if (!uiStrings.length && !project) {
    const source = text(input.text, 'text', 2000000);
    const plain = await translatePlain(context, { source, targetLanguage, glossary });
    output.translation = plain.translation;
    output.glossaryApplied = plain.glossaryApplied;
    return result(output, { effects, usage: { unit: 'character', quantity: source.length } });
  }

  if (uiStrings.length) {
    const localized = await localizeStrings(context, { strings: uiStrings, targetLanguage, glossary, formats });
    output.glossaryApplied += localized.glossaryApplied;
    output.uiStrings = localized.strings;
    output.missingKeys = localized.missingKeys;
    output.localizationFile = {
      locale: language.code,
      format: 'json',
      formats,
      strings: Object.fromEntries(localized.strings.map((item) => [item.key, item.translation])),
      missingKeys: localized.missingKeys,
      generatedAt: nowIso()
    };
    artifacts.push({ kind: 'translator.localization_file', content: output.localizationFile, metadata: { locale: language.code, count: localized.strings.length } });
  }

  if (project) {
    if (!Array.isArray(project.files) || !project.files.length) {
      // Файлы не переданы — локализовать нечего, отмечаем потребность.
      needs.push('project:files');
      output.project = { repo: project.repo ?? null, branch: project.branch ?? null, files: 0, translatedFiles: 0, missingKeys: [], ready: false };
    } else {
      const prepared = await localizeProject(context, { project, targetLanguage, glossary, formats });
      output.glossaryApplied += prepared.glossaryApplied;
      output.project = prepared.summary;
      needs.push(...prepared.needs);
      artifacts.push({ kind: 'translator.project_localization', content: prepared.files, metadata: { repo: project.repo ?? null, branch: project.branch ?? null } });
      effects.push({
        type: 'ci.localize',
        integration: 'ci',
        payload: {
          repo: project.repo ?? null,
          branch: project.branch ?? null,
          files: prepared.files.map((item) => ({ path: item.path, status: item.status, missingKeys: item.missingKeys, strings: item.strings })),
          missingKeys: prepared.summary.missingKeys
        },
        consequential: true
      });
    }
  }

  if (input.text) {
    const plain = await translatePlain(context, { source: String(input.text), targetLanguage, glossary });
    output.translation = plain.translation;
    output.glossaryApplied += plain.glossaryApplied;
  }
  output.humanReviewRequired = Boolean(output.missingKeys?.length || project && !output.project?.ready);
  return result(output, { artifacts, effects, usage: { unit: 'character', quantity: String(input.text ?? '').length } });
}

/* -------------------------------- 6. legal ------------------------------ */

const LEGAL_RULES = [
  {
    code: 'unilateral_change', severity: 'high',
    pattern: /в\s+одностороннем\s+порядке[^\n.]{0,160}(?:измен|расторг|повыш|отказ)/giu,
    recommendation: 'Ограничить односторонние изменения существенных условий и предусмотреть срок уведомления.',
    clause: 'Изменение цены и иных существенных условий допускается только по письменному соглашению Сторон. Исполнитель уведомляет Заказчика не позднее 10 (десяти) календарных дней до вступления изменений в силу; при отсутствии мотивированного письменного возражения Заказчика в течение 5 (пяти) рабочих дней с даты получения уведомления изменения считаются согласованными.'
  },
  {
    code: 'unlimited_liability', severity: 'high',
    pattern: /(?:полную\s+ответственность|все\s+убытки[^\n.]{0,100}(?:в\s+том\s+числе)?[^\n.]{0,100}упущенн)/giu,
    recommendation: 'Согласовать предел ответственности и исключения для умысла/нарушения закона.',
    clause: 'Стороны ограничивают взаимную ответственность размером фактически причинённого убытка. Не подлежат возмещению упущенная выгода, косвенные убытки и неполученная прибыль. Ограничение ответственности не применяется к умыслу, противоправным действиям, нарушению конфиденциальности и требованиям третьих лиц.'
  },
  {
    code: 'penalty', severity: 'medium',
    pattern: /(?:неустойк|штраф|пен[яи])[^\n.]{0,160}/giu,
    recommendation: 'Проверить базу, ставку, потолок неустойки и соотношение с убытками.',
    clause: 'За нарушение сроков оказания Услуг Исполнитель уплачивает Заказчику неустойку в размере 0,1 % (ноль целых одна десятая процента) от стоимости неоказанных в срок Услуг за каждый день просрочки, но не более 10 % (десяти процентов) от стоимости Услуг. Уплата неустойки не освобождает Стороны от надлежащего исполнения обязательств.'
  },
  {
    code: 'personal_data', severity: 'high',
    pattern: /(?:персональн\w*\s+данн|трансграничн\w*\s+передач)[^\n.]{0,200}/giu,
    recommendation: 'Проверить цели, сроки, согласия, локализацию и обязанности обработчика.',
    clause: 'Стороны обязуются обрабатывать персональные данные исключительно в целях исполнения настоящего Договора, в объёме, необходимом для достижения этих целей, и обеспечить локализацию баз персональных данных на территории Российской Федерации. Срок обработки — до полного исполнения обязательств и 3 (трёх) лет после их исполнения, если иной срок не установлен законодательством.'
  },
  {
    code: 'automatic_renewal', severity: 'medium',
    pattern: /(?:автоматически\s+продлева|автопродлен|пролонгац)[^\n.]{0,160}/giu,
    recommendation: 'Добавить срок и порядок отказа от продления.',
    clause: 'Договор действует до 31.12.20__ года. Если ни одна из Сторон не направит другой Стороне письменный отказ от продления за 30 (тридцать) календарных дней до окончания срока действия, Договор считается продлённым на тот же срок на тех же условиях. Отказ от продления направляется в письменной форме с подтверждением получения.'
  }
];

function normalizeComparable(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Проверка контрагента: контрольная сумма ИНН, связанные лица, риск-флаги.
function checkCounterparty(counterparty, source) {
  const inn = String(counterparty.inn ?? '').trim();
  const name = String(counterparty.name ?? '').trim();
  const flags = [];
  const checks = [];
  if (!inn) {
    flags.push({ code: 'counterparty_inn_missing', severity: 'high', message: 'ИНН контрагента не задан — проверку по ИНН выполнить нельзя.' });
  } else if (!validInn(inn)) {
    flags.push({ code: 'invalid_inn_checksum', severity: 'high', message: 'Контрольная сумма ИНН не сходится — реквизиты указаны с ошибкой.' });
  } else {
    checks.push({ code: 'inn_checksum_valid', severity: 'info', message: 'Контрольная сумма ИНН сходится.' });
  }
  const contractInns = [...new Set([...String(source ?? '').matchAll(/\b(\d{10}(?:\d{2})?)\b/g)].map((match) => match[1]))];
  const relatedParties = inn ? contractInns.filter((value) => value !== inn) : contractInns;
  if (inn && contractInns.includes(inn)) checks.push({ code: 'counterparty_inn_in_contract', severity: 'info', message: 'ИНН контрагента встречается в тексте договора.' });
  if (relatedParties.length) flags.push({ code: 'related_parties_detected', severity: 'medium', message: 'В тексте есть другие ИНН — возможны связанные лица, требуется проверка аффилированности.', parties: relatedParties });
  if (name && !normalizeComparable(source).includes(normalizeComparable(name))) {
    flags.push({ code: 'counterparty_name_not_in_contract', severity: 'medium', message: 'Наименование контрагента в тексте договора не найдено.' });
  }
  return {
    inn: inn || null,
    name: name || null,
    flags,
    checks,
    relatedParties,
    decision: !inn ? 'block_draft' : !validInn(inn) ? 'block_draft' : 'review_required',
    requiredVerification: ['выписка из ЕГРЮЛ', 'сведения о банкротстве и задолженности', 'аффилированность и связанные лица', 'полномочия подписанта']
  };
}

// Поиск аналогичной практики: локальный корпус, иначе — коннектор.
function searchPractice(context, practice) {
  const query = String(practice.query ?? '').trim();
  const jurisdiction = practice.jurisdiction ?? null;
  const since = practice.since ?? null;
  const needs = [];
  const effects = [];
  const matches = [];
  if (query && context?.knowledge?.search) {
    const search = knowledgeSearch(context, query, 5);
    for (const hit of search.hits) {
      const years = [...String(hit.content ?? '').matchAll(/\b(19|20)\d{2}\b/g)].map((match) => Number(match[0]));
      if (since && years.length && Math.max(...years) < Number(since)) continue;
      matches.push({
        title: hit.title,
        sourceUri: hit.sourceUri,
        chunkId: hit.chunkId,
        score: hit.score,
        excerpt: quoteFor(hit.content, tokenize(query)),
        year: years.length ? Math.max(...years) : null
      });
    }
  }
  if (!matches.length) {
    needs.push('practice:connector');
    effects.push({ type: 'practice.search', integration: 'practice', payload: { query, jurisdiction, since }, consequential: true });
  }
  return { query, jurisdiction, since, localMatches: matches, needs, effects };
}

export function legal(input, context) {
  const source = text(input.text, 'text', 5000000);
  const findings = [];
  for (const rule of LEGAL_RULES) for (const match of source.matchAll(rule.pattern)) findings.push({ code: rule.code, severity: rule.severity, excerpt: match[0], offset: match.index, recommendation: rule.recommendation });
  const output = {
    findings,
    riskCount: findings.length,
    highestSeverity: findings.some((f) => f.severity === 'high') ? 'high' : findings.length ? 'medium' : 'unknown',
    humanReviewRequired: true,
    disclaimer: 'Предварительный анализ правил, а не юридическое заключение. Проверка юристом обязательна.'
  };

  // Готовые формулировки для замены рискованных условий.
  output.clauses = findings.map((finding) => {
    const rule = LEGAL_RULES.find((item) => item.code === finding.code);
    return {
      code: finding.code,
      severity: finding.severity,
      issue: finding.excerpt,
      clause: rule?.clause ?? null,
      rationale: finding.recommendation,
      requiresLawyerReview: true
    };
  });
  output.notLegalAdvice = true;

  const needs = [];
  const effects = [];

  // Проверка контрагента.
  if (input.counterparty && typeof input.counterparty === 'object') {
    const counterparty = checkCounterparty(input.counterparty, source);
    counterparty.needs = ['registry:egrul'];
    needs.push('registry:egrul');
    effects.push({ type: 'registry.check', integration: 'registry', payload: { inn: counterparty.inn, name: counterparty.name }, consequential: true });
    output.counterparty = counterparty;
  }

  // Аналогичная практика.
  if (input.practice && typeof input.practice === 'object') {
    const practice = searchPractice(context, input.practice);
    needs.push(...practice.needs);
    effects.push(...practice.effects);
    output.practice = practice;
  }

  output.needs = needs;
  return result(output, {
    artifacts: [{ kind: 'legal.review', content: output }],
    effects,
    usage: { unit: 'document', quantity: 1 }
  });
}
