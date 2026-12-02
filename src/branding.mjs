/* Брендинг: клиент не должен видеть названия сторонних движков и моделей.
   Внутренние идентификаторы нужны для обращения к локальному рантайму,
   наружу выдаём только наши подписи. */

export const BRAND_RUNTIME = 'Локальный рантайм 2AOS';
export const BRAND_COMPATIBLE_RUNTIME = 'Совместимый рантайм 2AOS';

/* Подпись модели для клиента: наш бренд и размер, без названия движка. */
export function brandModel(name) {
  if (!name) return '';
  const id = String(name);
  const size = (id.match(/(\d+(?:[.,]\d+)?)\s*b\b/i) || [])[1];
  const vision = /(vl|vision|moondream|llava|internvl)/i.test(id);
  const base = 'Модель 2AOS' + (size ? ' ' + size.replace(',', '.') + 'B' : '');
  return vision ? base + ' (зрение)' : base;
}
