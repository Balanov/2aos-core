/* Сопоставление слов и товаров.

   Правила, которые нельзя нарушать:
   - товар узнаётся только по словам, которые клиент написал сам;
   - «мёд» без указания сорта не превращается в «мёд липовый»: догадка здесь вредна;
   - «ё» и «е» считаются одной буквой: клиент пишет «мед», а в прайсе «Мёд». */
import { normalizeWord } from './text.mjs';

/** Корень слова: «мёд» и «мёда» должны совпасть. */
export function stem(word) {
  const clean = normalizeWord(word).replace(/\s+/g, '');
  return clean.slice(0, Math.max(3, Math.min(4, clean.length)));
}

/** Слова текста в нормализованном виде. */
export function tokenize(text) {
  return normalizeWord(text).split(/\s+/).filter(Boolean);
}

/** Значимые слова названия: длинные слова и числа. */
export function significantTokens(name) {
  return String(name || '').toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 3 || /\d/.test(word));
}

/** Все значимые слова названия позиции нашлись в тексте (по корню). */
export function nameMatches(name, textWords) {
  const words = significantTokens(name);
  if (!words.length) return false;
  return words.every((word) => {
    const target = stem(word);
    return textWords.some((candidate) => candidate.startsWith(target) || target.startsWith(stem(candidate)));
  });
}

/**
 * Лучший товар из каталога для текста клиента.
 * Выигрывает самый конкретный: «Мёд липовый» вместо общего «мёд».
 */
export function findProduct(products, text) {
  const words = tokenize(text);
  let best = null;
  for (const product of Array.isArray(products) ? products : []) {
    if (!product || !product.name) continue;
    if (!nameMatches(product.name, words)) continue;
    const score = significantTokens(product.name).length;
    if (!best || score > best.score) best = { product, score };
  }
  return best?.product || null;
}
