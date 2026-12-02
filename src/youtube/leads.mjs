/* Лиды из комментариев.
   По требованию Заказчика лид — обычный файл в корне установки на его ПК:
   leads.md читается без 2AOS, его можно приложить к заявке или отправить менеджеру. */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const HEADER = '# Лиды из комментариев YouTube\n\nФайл создан агентом автоматически. Одна строка таблицы — один лид.\n';

/** Ссылка на комментарий в YouTube. */
export function commentUrl(videoId, commentId) {
  return 'https://www.youtube.com/watch?v=' + videoId + '&lc=' + commentId;
}

function escapeCell(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

/** Строка лида в таблице. */
export function formatLeadRow(lead) {
  const cells = [
    escapeCell(lead.createdAt || ''),
    escapeCell(lead.author || ''),
    escapeCell(lead.type || ''),
    escapeCell(lead.videoTitle || lead.videoId || ''),
    escapeCell(lead.text || ''),
    escapeCell(lead.url || ''),
    escapeCell(lead.status || 'новый'),
  ];
  return '| ' + cells.join(' | ') + ' |';
}

/** Заголовок таблицы создаётся один раз. */
function ensureFile(file) {
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true });
  const columns = '| Дата | Автор | Тип | Ролик | Комментарий | Ссылка | Статус |\n| --- | --- | --- | --- | --- | --- | --- |\n';
  appendFileSync(file, HEADER + columns, 'utf8');
}

/**
 * Дописать лида в файл. Возвращает путь и данные лида.
 * @param {string} file путь к leads.md
 * @param {object} lead
 */
export function appendLead(file, lead) {
  ensureFile(file);
  appendFileSync(file, formatLeadRow(lead) + '\n', 'utf8');
  return { file, lead };
}

/** Прочитать лиды из файла — для отчёта и проверки. */
export function readLeads(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|') && !line.includes('---') && !line.includes('Дата |'))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}
