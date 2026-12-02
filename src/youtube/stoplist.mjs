/* Стоп-лист: что агент не имеет права обещать и о чём не говорить.
   Загружается из файла knowledge/stop-list.md, но проверка всегда детерминированная —
   модель не может «переубедить» правило. */

/** Разбор стоп-листа из markdown. */
export function parseStopList(text) {
  const phrases = [];
  const topics = [];
  let section = '';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = line.match(/^#{1,6}\s*(.+)$/);
    if (heading) {
      const title = heading[1].toLowerCase();
      section = /фраз|обещан|слов|нельзя/.test(title) ? 'phrases' : /тем[аыеу]|запрет|не обсуж|смысл/.test(title) ? 'topics' : '';
      continue;
    }
    const bullet = line.match(/^[-*+]\s+(.*)$/);
    if (!bullet) continue;
    const value = bullet[1].replace(/^`|`$/g, '').trim();
    if (!value || value.startsWith('<!--')) continue;
    if (section === 'topics') topics.push(value);
    else phrases.push(value);
  }
  return { phrases, topics };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

/** Проверка готового ответа: обещания вне базы и запрещённые темы. */
export function checkStopList(reply, list = { phrases: [], topics: [] }) {
  const text = String(reply || '').toLowerCase();
  const hits = [];
  for (const phrase of list.phrases || []) {
    if (!phrase) continue;
    const needle = phrase.toLowerCase();
    if (text.includes(needle)) hits.push({ kind: 'phrase', value: phrase });
    else {
      /* Фраза может быть шаблонной — ищем по её буквенной основе. */
      const core = needle.replace(/[^a-zа-я0-9 ]/gi, '').trim();
      if (core.length >= 6 && text.includes(core)) hits.push({ kind: 'phrase', value: phrase });
    }
  }
  for (const topic of list.topics || []) {
    const core = topic.toLowerCase().replace(/[^a-zа-я0-9 ]/gi, '').trim();
    if (core.length >= 4 && text.includes(core)) hits.push({ kind: 'topic', value: topic });
  }
  return { ok: hits.length === 0, hits };
}

/** Стоп-лист по умолчанию: то, что нельзя обещать даже при полной базе знаний. */
export const DEFAULT_STOP_LIST = {
  phrases: [
    'гарантия 100',
    'лучшая цена',
    'точная цена',
    'доставка за 1 день',
    'мы гарантируем',
  ],
  topics: ['политик', 'конкурент', 'выборы'],
};
