/* База знаний клиента: markdown-файлы из корня установки.
   Файлы загружаются в RAG-хранилище ядра, поэтому каждый ответ агента может
   сослаться на конкретный источник. Без источника ответ не отправляется. */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sha256 } from '../util.mjs';
import { DEFAULT_STOP_LIST, parseStopList } from './stoplist.mjs';

/** Список markdown-файлов в папке знаний (рекурсивно). */
export function listKnowledgeFiles(dir) {
  if (!dir || !existsSync(dir)) return [];
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) files.push(path);
    }
  };
  walk(dir);
  return files.sort();
}

/** Объединение стоп-листа из файла с правилами по умолчанию. */
export function mergeStopList(parsed) {
  return {
    phrases: [...new Set([...(DEFAULT_STOP_LIST.phrases || []), ...(parsed.phrases || [])])],
    topics: [...new Set([...(DEFAULT_STOP_LIST.topics || []), ...(parsed.topics || [])])],
  };
}

/**
 * Загрузить папку знаний в хранилище ядра.
 * Документ с неизменимым содержимым повторно не версионируется.
 * @returns {{ingested: Array, skipped: Array, stopList: object, files: number}}
 */
export function loadKnowledge({ store, knowledge, knowledgeDir, tenantId, actor = 'youtube' } = {}) {
  const files = listKnowledgeFiles(knowledgeDir);
  const ingested = [];
  const skipped = [];
  let stopList = DEFAULT_STOP_LIST;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const sourceUri = relative(knowledgeDir, file).replaceAll('\\', '/');
    if (sourceUri.toLowerCase() === 'stop-list.md') {
      stopList = mergeStopList(parseStopList(text));
    }
    const hash = sha256(text);
    const latest = store.get(
      'SELECT content_hash FROM knowledge_documents WHERE tenant_id=? AND source_uri=? ORDER BY version DESC LIMIT 1',
      tenantId, sourceUri,
    );
    if (latest && latest.content_hash === hash) {
      skipped.push(sourceUri);
      continue;
    }
    knowledge.ingest({ tenantId, title: sourceUri, sourceUri, text, actor });
    ingested.push(sourceUri);
  }
  return { ingested, skipped, stopList, files: files.length };
}

/** Поиск по базе знаний с цитатами. */
export function searchKnowledge({ knowledge, tenantId, query, limit = 4 }) {
  const citations = knowledge.search(tenantId, query, limit);
  return citations.map((citation) => ({
    chunkId: citation.chunkId,
    title: citation.title,
    sourceUri: citation.sourceUri,
    content: citation.content,
    score: citation.score,
  }));
}
