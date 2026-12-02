/* Нормализация текста клиента.

   Одна функция на весь агент: иначе «мед» и «мёд» считаются разными словами,
   а заявка уходит менеджеру с товаром, которого клиент не просил. */

/** Нижний регистр, «ё» как «е», только буквы и цифры. */
export function normalizeWord(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Нормализованный текст с одинарными пробелами. */
export function normalizeText(value) {
  return normalizeWord(value).replace(/\s+/g, ' ');
}
