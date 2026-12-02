import { readFileSync } from 'node:fs';

// Канонический контракт входов: 24 агента, 90 полей.
const catalog = JSON.parse(readFileSync(new URL('../../catalog/inputs.json', import.meta.url), 'utf8'));

export const INPUT_SPECS = Object.freeze(
  Object.fromEntries(Object.entries(catalog.agents || {}).map(([slug, spec]) => [slug, Object.freeze({
    label: spec.label || slug,
    fields: Object.freeze((spec.fields || []).map((field) => Object.freeze({ ...field }))),
  })])),
);

// Служебные ключи, которые UI отправляет без структуры.
const SERVICE_KEYS = ['text', 'message', 'query', 'request'];

// Поля, где единица данных — текст (отзывы, сообщения), а не число.
const TEXT_LIKE = new Set(['reviews', 'messages', 'items', 'answers']);

// Список чисел в тексте: "10, 20, 30" или "10 20 30".
const NUMERIC_LIST = /^-?\d+(?:\.\d+)?(?:\s*[,;\n]\s*-?\d+(?:\.\d+)?)*$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Первый непустой текст из служебных ключей.
function serviceText(raw) {
  for (const key of SERVICE_KEYS) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

// Число без NaN: null/undefined/пустая строка и нечисловой текст не считаются данными.
function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return null;
  const parsed = Number(typeof value === 'number' ? value : String(value).trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function toText(value, raw, fallbackToService = true) {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallbackToService ? serviceText(raw) : '';
}

function toNumber(value) {
  return finiteNumber(value) ?? 0;
}

function toBoolean(value) {
  if (value === true) return true;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return false;
}

// Отзыв или сообщение: оборачиваем в {text}, остальные массивы — в {value}.
function wrapText(name, value) {
  return TEXT_LIKE.has(name) ? [{ text: value }] : [{ value }];
}

function toArray(name, value, raw) {
  if (Array.isArray(value)) return value;
  if (isPlainObject(value)) return [{ ...value }];
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
      if (isPlainObject(parsed)) return [parsed];
    } catch {
      // Не JSON: ниже пробуем список чисел, иначе трактуем как текст.
    }
    if (NUMERIC_LIST.test(trimmed)) {
      return trimmed.split(/\s*[,;\n]\s*/).map((item) => Number(item));
    }
    return wrapText(name, trimmed);
  }
  /* Текст подставляем в массив только там, где элемент сам по себе текст
     (отзывы, сообщения). В структурированные массивы (операции, слоты, серия)
     текст не подставляем: выдуманный элемент хуже пустого массива. */
  const fallback = TEXT_LIKE.has(name) ? serviceText(raw) : '';
  return fallback ? wrapText(name, fallback) : [];
}

function toObject(value) {
  if (isPlainObject(value) || Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value.trim());
      if (isPlainObject(parsed) || Array.isArray(parsed)) return parsed;
    } catch {
      // Не JSON — пустой объект.
    }
  }
  return {};
}

// Файл/картинка: файл из UI или любой прикреплённый документ.
function toFile(value, raw) {
  if (typeof value === 'string' && value.trim()) return value;
  if (isPlainObject(value)) return value;
  const fallback = raw.image ?? raw.document ?? raw.file;
  if (typeof fallback === 'string' && fallback.trim()) return fallback;
  if (isPlainObject(fallback)) return fallback;
  return '';
}

function normalizeField(field, raw) {
  const value = raw[field.name];
  /* Необязательный объект, который не передан, остаётся НЕПЕРЕДАННЫМ:
     агенты используют такие поля как переключатель режима (например, ingest у RAG),
     и пустой объект переводил бы их в другую ветку. */
  if (field.type === 'object' && !field.required && value === undefined && !raw[field.name]) return undefined;
  switch (field.type) {
    case 'number': return toNumber(value);
    case 'boolean': return toBoolean(value);
    case 'array': return toArray(field.name, value, raw);
    case 'object': return toObject(value);
    case 'image':
    case 'file': return toFile(value, raw);
    case 'select': return toText(value, raw, false);
    case 'text':
    case 'textarea':
    /* Текст клиента подставляется в пустое поле только если поле это допускает:
       у агента приёма заявок заполнять «контакт» текстом заявки нельзя. */
    default: return toText(value, raw, field.fallback !== false);
  }
}

// История прогноза: из точек выбираем только числа, остальное не выдумываем.
function numericSeries(series) {
  if (!Array.isArray(series)) return [];
  return series.map((item) => {
    if (typeof item === 'number') return Number.isFinite(item) ? item : null;
    if (isPlainObject(item)) {
      for (const key of ['value', 'amount', 'y']) {
        const parsed = finiteNumber(item[key]);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  }).filter((value) => value !== null);
}

// Требования вакансии в формате агента: [{skill}].
function vacancyRequirements(vacancy) {
  const skills = Array.isArray(vacancy) ? vacancy : vacancy?.skills;
  if (!Array.isArray(skills)) return [];
  return skills.map((skill) => {
    if (typeof skill === 'string') return { skill };
    if (isPlainObject(skill)) return skill;
    return { skill: String(skill ?? '') };
  }).filter((item) => item.skill);
}

// Спека и доменные агенты расходятся в именах полей: переносим значение спеки
// под именем, которое читает агент. Данные не выдумываются, только копируются.
const ALIASES = {
  'content-generation': (out) => {
    if (out.channels === undefined && out.channel) out.channels = [out.channel];
  },
  'forecasting': (out) => {
    if (out.values === undefined) out.values = numericSeries(out.series);
  },
  'moderation': (out) => {
    if (out.messages === undefined) out.messages = Array.isArray(out.items) ? out.items : [];
  },
  'compliance': (out) => {
    if (out.policies === undefined) {
      out.policies = Array.isArray(out.policy) ? out.policy : (isPlainObject(out.policy) && Object.keys(out.policy).length ? [out.policy] : []);
    }
  },
  'vision-quality': (out) => {
    if (out.images === undefined) {
      out.images = Array.isArray(out.batch) && out.batch.length ? out.batch : (out.image ? [out.image] : []);
    }
  },
  'construction-bim': (out) => {
    if (out.images === undefined) out.images = out.image ? [out.image] : [];
  },
  'recruiting': (out) => {
    if (out.requirements === undefined) out.requirements = vacancyRequirements(out.vacancy);
  },
  'application-scoring': (out) => {
    if (out.inn === undefined && isPlainObject(out.application)) out.inn = out.application.inn;
  },
  'reporting': (out) => {
    if (out.recipients === undefined) out.recipients = out.schedule?.recipients || [];
  },
};

/**
 * Нормализованная спека входа агента для UI.
 * @param {string} slug
 * @returns {{slug: string, label: string, fields: Array<{name: string, type: string, required: boolean, hint: string, options?: string[]}>}|null}
 */
export function describeInput(slug) {
  const spec = INPUT_SPECS[slug];
  if (!spec) return null;
  return {
    slug,
    label: spec.label,
    fields: spec.fields.map((field) => {
      const described = {
        name: field.name,
        type: field.type || 'text',
        required: field.required === true,
        hint: field.hint || '',
      };
      if (Array.isArray(field.options)) described.options = [...field.options];
      return described;
    }),
  };
}

/**
 * Превращает сырой ввод клиента в вход, пригодный для доменной логики агента.
 * Никогда не бросает: недостающие данные заменяются пустыми значениями по типу.
 * @param {string} slug
 * @param {object} raw
 * @returns {object}
 */
export function adaptInput(slug, raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const spec = INPUT_SPECS[slug];
  if (!spec) return { ...source };
  const names = new Set(spec.fields.map((field) => field.name));
  const out = {};
  // Доменные ключи вне спеки (publish, integration, values...) сохраняем как есть.
  for (const [key, value] of Object.entries(source)) {
    if (!names.has(key)) out[key] = value;
  }
  for (const field of spec.fields) out[field.name] = normalizeField(field, source);
  const alias = ALIASES[slug];
  if (alias) alias(out, source);
  return out;
}
