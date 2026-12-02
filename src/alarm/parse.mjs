/* Разбор будильника из обычной речи.

   Клиент говорит по-русски: «буди в 7 утра», «через 10 минут», «по будням в 8»,
   «каждый понедельник в 9», «завтра в 7 вечера». Здесь фраза превращается
   в конкретное время, правило повтора и название будильника.

   Правила, которые нельзя нарушать:
   - время не выдумывается: если времени в фразе нет — агент спрашивает, а не ставит;
   - «полдень» — 12:00, «полночь» — 00:00, «в 5 вечера» — 17:00, «в 2 ночи» — 02:00;
   - «через 10 минут» — это десять минут от сейчас, а не 00:10;
   - повтор читается явно: «по будням» — дни 1-5, «каждый понедельник» — конкретный день;
   - слова про время вырезаются из фразы, остаток становится названием будильника.

   Особенность разбора: в JavaScript \b не работает с кириллицей (русские буквы
   не считаются символами слова), поэтому границы слов заданы явно. */

const WEEKDAYS = [
  { iso: 1, words: ['понедельник', 'понедельника', 'понедельнику', 'понедельникам'] },
  { iso: 2, words: ['вторник', 'вторника', 'вторнику', 'вторникам'] },
  { iso: 3, words: ['среда', 'среду', 'среды', 'средам'] },
  { iso: 4, words: ['четверг', 'четверга', 'четвергу', 'четвергам'] },
  { iso: 5, words: ['пятница', 'пятницу', 'пятницы', 'пятницам'] },
  { iso: 6, words: ['суббота', 'субботу', 'субботы', 'субботам'] },
  { iso: 7, words: ['воскресенье', 'воскресенья', 'воскресенью', 'воскресеньям'] },
];

const MERIDIEM = {
  утро: 'morning', утром: 'morning', утра: 'morning',
  день: 'day', днем: 'day', дня: 'day', дню: 'day',
  вечер: 'evening', вечером: 'evening', вечера: 'evening',
  ночь: 'night', ночью: 'night', ночи: 'night',
};

const MERIDIEM_WORDS = 'утро|утром|утра|день|днем|дня|дню|вечер|вечером|вечера|ночь|ночью|ночи';
const PREPOSITION = '(?:в\\s+|во\\s+|на\\s+|к\\s+)?';

/** Граница слова, понятная для кириллицы. */
function word(source) {
  return new RegExp('(?<![0-9a-zа-я])(?:' + source + ')(?![0-9a-zа-я])', 'i');
}

const REPEAT_RULES = [
  {
    repeat: 'weekdays',
    days: [1, 2, 3, 4, 5],
    pattern: word('по\\s+будням|в\\s+будни|каждый\\s+рабочий\\s+день|каждый\\s+будний\\s+день|рабочие\\s+дни'),
  },
  {
    repeat: 'weekends',
    days: [6, 7],
    pattern: word('по\\s+выходным|в\\s+выходные|каждый\\s+выходной|выходные'),
  },
  {
    repeat: 'daily',
    days: [1, 2, 3, 4, 5, 6, 7],
    pattern: word('каждый\\s+день|ежедневно|каждое\\s+утро|каждое\\s+вечер|каждые\\s+сутки'),
  },
];

const DAY_OFFSETS = [
  { pattern: word('послезавтра'), offset: 2 },
  { pattern: word('завтра'), offset: 1 },
  { pattern: word('сегодня'), offset: 0 },
];

/* Слова, которые не являются названием будильника. */
const NOISE = new Set([
  'буди', 'будильник', 'будильника', 'будильнику', 'будильники',
  'поставь', 'поставим', 'поставить', 'постави', 'поставите',
  'напомни', 'напомним', 'напомнить', 'напоминание',
  'включи', 'включите', 'включить', 'звонок', 'звени',
  'мне', 'меня', 'пожалуйста', 'спасибо',
  'каждый', 'каждая', 'каждое', 'каждую', 'каждые',
  'через', 'и', 'а', 'также', 'плюс',
  'час', 'часа', 'часов', 'минут', 'минуты', 'минуту', 'полчаса',
  'рабочий', 'рабочие', 'рабочего', 'будний', 'будняя', 'выходной',
  'утро', 'утром', 'утра', 'день', 'днем', 'дня', 'дню',
  'вечер', 'вечером', 'вечера', 'ночь', 'ночью', 'ночи',
  'полдень', 'полночь',
]);

/* Остатки вроде «в», если время всё же вырезалось вместе со словом. */
const PREPOSITIONS = new Set(['в', 'во', 'на', 'к', 'и', 'а']);

/** Нормализация: нижний регистр, «ё» → «е», пунктуация → пробелы. */
export function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^0-9a-zа-я:.\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Вырезает первое совпадение regex из текста и возвращает остаток. */
function cut(text, pattern) {
  const match = pattern.exec(text);
  if (!match) return { text, match: null };
  return {
    text: (text.slice(0, match.index) + ' ' + text.slice(match.index + match[0].length)).replace(/\s+/g, ' ').trim(),
    match,
  };
}

/**
 * Час суток по слову: «утра» — 7, «вечера» — 17, «ночи» — 2.
 * Возвращает null, если сочетание бессмысленно («в 15 ночи»).
 */
export function applyMeridiem(hour, meridiem) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  switch (meridiem) {
    case 'morning':
      if (hour === 12) return 12;
      if (hour === 0) return 0;
      return hour >= 1 && hour <= 11 ? hour : null;
    case 'day':
      if (hour === 0) return 0;
      if (hour === 12) return 12;
      if (hour >= 13 && hour <= 16) return hour;
      return hour >= 1 && hour <= 11 ? hour + 12 : null;
    case 'evening':
      if (hour === 0) return 0;
      if (hour === 12) return 12;
      if (hour >= 17 && hour <= 23) return hour;
      return hour >= 1 && hour <= 11 ? hour + 12 : null;
    case 'night':
      if (hour === 0) return 0;
      if (hour === 23) return 23;
      if (hour === 12) return 0;
      return hour >= 1 && hour <= 4 ? hour : null;
    default:
      return null;
  }
}

/**
 * Разбирает фразу клиента.
 * @returns {{found: boolean, mode?: 'absolute'|'relative', hour?: number, minute?: number, timeLocal?: string, relativeMinutes?: number, repeat?: string, days?: number[], dayOffset?: number, label?: string, reason?: string}}
 */
export function parseAlarmText(text) {
  let work = normalize(text);
  const result = { found: false, repeat: 'once', days: [], dayOffset: 0, label: '' };
  if (!work) return { ...result, reason: 'empty' };

  /* 1. Повтор: «по будням», «каждый день», «по выходным». */
  for (const rule of REPEAT_RULES) {
    const step = cut(work, rule.pattern);
    if (step.match) {
      work = step.text;
      result.repeat = rule.repeat;
      result.days = [...rule.days];
    }
  }

  /* 2. Конкретные дни недели: «каждый понедельник», «по вторникам». */
  if (result.repeat === 'once') {
    const days = [];
    for (const day of WEEKDAYS) {
      for (const name of day.words) {
        const step = cut(work, word(name));
        if (step.match) {
          work = step.text;
          if (!days.includes(day.iso)) days.push(day.iso);
          break;
        }
      }
    }
    if (days.length) {
      const sorted = days.sort((a, b) => a - b);
      result.repeat = sorted.join(',') === '1,2,3,4,5' ? 'weekdays' : sorted.join(',') === '6,7' ? 'weekends' : 'weekly';
      result.days = sorted;
    }
  }

  /* 3. Сдвиг по дню: «завтра», «послезавтра». */
  for (const item of DAY_OFFSETS) {
    const step = cut(work, item.pattern);
    if (step.match) {
      work = step.text;
      result.dayOffset = item.offset;
      break;
    }
  }

  /* 4. Время. Порядок важен: «через 2 часа» — это отсчёт, а не 02:00. */
  const noon = cut(work, new RegExp('(?:^|\\s)' + PREPOSITION + '(?:полдень|полночь)', 'i'));
  if (noon.match) {
    const atMidnight = /полночь/.test(noon.match[0]);
    return absolute(result, noon.text, atMidnight ? 0 : 12, 0);
  }

  const relative = cut(work, new RegExp(
    '(?:^|\\s)через\\s+(?:(\\d+)\\s*(полчаса|пол-часа|минут(?:а|ы)?|мин(?:ут)?|час(?:а|ов)?)|(\\d+)\\s*(минут(?:а|ы)?|мин(?:ут)?)|(полчаса)|(минуту)|(час))',
    'i',
  ));
  if (relative.match) {
    const amount = relative.match[1] || relative.match[3];
    const unit = relative.match[2] || relative.match[4] || relative.match[5] || relative.match[6] || relative.match[7];
    const count = amount ? Number(amount) : 1;
    const minutes = unit && unit.startsWith('пол') ? 30
      : unit && unit.startsWith('мин') ? count
      : count * 60;
    return {
      ...result,
      found: true,
      mode: 'relative',
      relativeMinutes: minutes,
      repeat: 'once',
      days: [],
      dayOffset: 0,
      label: cleanLabel(relative.text),
    };
  }

  let hour = null;
  let minute = 0;
  let meridiem = null;

  const clock = cut(work, new RegExp(
    '(?:^|\\s)' + PREPOSITION + '(\\d{1,2})\\s*[:.]\\s*(\\d{2})(?:\\s*(' + MERIDIEM_WORDS + '))?',
    'i',
  ));
  if (clock.match) {
    hour = Number(clock.match[1]);
    minute = Number(clock.match[2]);
    meridiem = clock.match[3] ? MERIDIEM[clock.match[3].toLowerCase()] : null;
    work = clock.text;
  }

  if (hour === null) {
    const withMeridiem = cut(work, new RegExp(
      '(?:^|\\s)' + PREPOSITION + '(\\d{1,2})\\s*(' + MERIDIEM_WORDS + ')',
      'i',
    ));
    if (withMeridiem.match) {
      hour = Number(withMeridiem.match[1]);
      meridiem = MERIDIEM[withMeridiem.match[2].toLowerCase()];
      work = withMeridiem.text;
    }
  }

  if (hour === null) {
    const plain = cut(work, /(?:^|\s)(?:в|во|на|к)\s+(\d{1,2})(?!\d)(?:\s*час(?:ов|а)?)?/);
    if (plain.match) {
      hour = Number(plain.match[1]);
      work = plain.text;
    }
  }

  if (hour === null) {
    const bare = cut(work, /(?:^|\s)(\d{1,2})\s*час(?:ов|а)?/);
    if (bare.match) {
      hour = Number(bare.match[1]);
      work = bare.text;
    }
  }

  if (hour === null) return { ...result, reason: 'no_time' };

  if (meridiem) {
    const adjusted = applyMeridiem(hour, meridiem);
    if (adjusted === null) return { ...result, reason: 'invalid_time' };
    hour = adjusted;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return { ...result, reason: 'invalid_time' };

  return absolute(result, work, hour, minute);
}

/** Абсолютное время: собирает ответ и название из остатка фразы. */
function absolute(result, rest, hour, minute) {
  return {
    ...result,
    found: true,
    mode: 'absolute',
    hour,
    minute,
    timeLocal: String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0'),
    label: cleanLabel(rest),
  };
}

/** Убирает из остатка фразы служебные слова и лишние пробелы. */
export function cleanLabel(text) {
  const words = normalize(text).split(' ').filter(Boolean);
  const kept = words.filter((word) => !NOISE.has(word));
  if (!kept.length || kept.every((word) => PREPOSITIONS.has(word))) return 'Будильник';
  return kept.join(' ').trim();
}

/** Дни недели ISO (1 = понедельник) для даты. */
export function isoWeekday(date) {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

/** Правило повтора → список дней ISO. */
export function repeatDays(repeat, days = []) {
  if (repeat === 'daily') return [1, 2, 3, 4, 5, 6, 7];
  if (repeat === 'weekdays') return [1, 2, 3, 4, 5];
  if (repeat === 'weekends') return [6, 7];
  return Array.isArray(days) && days.length ? [...days].sort((a, b) => a - b) : [];
}
