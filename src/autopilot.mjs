/*
 * Автопилот: из текста договора или черновика — готовое решение для клиента.
 *
 * Шаги:
 *   1. Директор разбирает текст и называет нужных агентов с метрикой и ценой.
 *   2. Разработчик собирает из этого манифест агента и критерии приёмки.
 *   3. Считаются варианты с ценами (вилки), чтобы клиенту было из чего выбирать.
 *   4. Формируется план проверки: задание выполнено — значит можно отдавать клиенту.
 *
 * Без внешней модели работает детерминированно: подбор стандартных агентов из каталога.
 * С локальной моделью этот же шаг умеет дописывать агента под заказную разработку.
 */
import { require } from './util.mjs';

export const FORK_MONTHS = [1, 3, 12];

/** Ниша по первому рекомендованному агенту: invoice-ocr -> invoice. */
export function inferNiche(agentSlugs) {
  for (const slug of agentSlugs || []) {
    const base = String(slug).split('-')[0].trim();
    if (base) return base;
  }
  return 'custom';
}

/** Цены и названия рекомендованных агентов — из каталога, не выдумываются. */
export function priceRows(agents, catalog) {
  return (agents || []).map((item) => {
    const found = (catalog || []).find((entry) => entry.slug === item.agentSlug);
    return {
      slug: item.agentSlug,
      name: (found && found.name) || item.agentSlug,
      monthlyMinor: (found && found.pricing && found.pricing.monthlyMinor) || 0,
      setupMinor: (found && found.pricing && found.pricing.setupMinor) || 0,
      metric: (item.pilot && item.pilot.metric) || null,
    };
  });
}

/** Вилки по ценам: что клиенту предложить на выбор. */
export function buildForks(rows) {
  if (!rows.length) return [];
  const monthlySum = rows.reduce((sum, row) => sum + row.monthlyMinor, 0);
  const setupSum = rows.reduce((sum, row) => sum + row.setupMinor, 0);
  const first = rows[0];
  const forks = [
    {
      id: 'focus-1',
      title: 'Один процесс, 1 месяц',
      months: 1,
      agents: [first.slug],
      monthlyMinor: first.monthlyMinor,
      setupMinor: first.setupMinor,
      totalMinor: first.monthlyMinor + first.setupMinor,
      note: 'Быстрый старт на одном процессе: проверить эффект и решить, идти ли дальше.',
    },
  ];
  for (const months of FORK_MONTHS) {
    if (months === 1) continue;
    forks.push({
      id: 'kit-' + months,
      title: 'Комплект агентов, ' + months + (months === 12 ? ' мес.' : ' мес.'),
      months,
      agents: rows.map((row) => row.slug),
      monthlyMinor: monthlySum,
      setupMinor: setupSum,
      totalMinor: monthlySum * months + setupSum,
      note: months >= 12 ? 'Годовой пилот: вся цепочка процессов и замер эффекта.' : 'Все рекомендованные процессы на 3 месяца.',
    });
  }
  return forks;
}

/** Манифест агента: стандартный каркас + цена и название из каталога. */
export function buildManifest(scaffold, task, rows, description) {
  const slug = task.suggestedSlug || (scaffold && scaffold.slug) || 'custom-solution';
  const lead = rows[0];
  const name = lead ? lead.name : (scaffold && scaffold.name) || 'Агент по договору';
  return Object.assign({}, scaffold, {
    slug,
    name,
    description: String(description || '').slice(0, 300) || (scaffold && scaffold.description) || '',
    pricing: {
      currency: 'RUB',
      monthlyMinor: lead ? lead.monthlyMinor : ((scaffold && scaffold.pricing && scaffold.pricing.monthlyMinor) || 0),
      setupMinor: lead ? lead.setupMinor : 0,
    },
  });
}

/* Схема ответа агента под заказную разработку: что сделано, риски и что дальше. */
export const CUSTOM_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'actions', 'risks', 'nextSteps'],
  properties: {
    summary: { type: 'string' },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'detail'],
        properties: { title: { type: 'string' }, detail: { type: 'string' } },
      },
    },
    risks: { type: 'array', items: { type: 'string' } },
    nextSteps: { type: 'array', items: { type: 'string' } },
  },
};

/* Агент под заказную разработку: локальная модель пишет промт и схему, мы собираем
   декларативного агента, который сразу исполняется и проверяется. */
export async function buildCustomAgent({ description, scaffold, model }) {
  require(model, 503, 'model_unavailable', 'Локальная модель недоступна: собирать агента под заказ нечем');
  const answer = await model.complete({
    system: 'Ты проектировщик бизнес-агентов. Отвечай строго по схеме и пиши по-русски.',
    prompt: [
      'Составь исполнителя под задачу клиента.',
      'ЗАДАЧА: ' + String(description).slice(0, 1200),
      'Правила: опирайся только на переданные наблюдения, не выдумывай факты, цифры и факты о бизнесе;',
      'действий — от 2 до 5, рисков — от 0 до 3, следующих шагов — от 1 до 4.',
      'Промт должен быть инструкцией агенту: что делать с наблюдением и что вернуть.',
    ].join('\n'),
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['objective', 'prompt'],
      properties: {
        objective: { type: 'string' },
        prompt: { type: 'string' },
        checklist: { type: 'array', items: { type: 'string' } },
      },
    },
  });
  const manifest = {
    schemaVersion: '2aos.agent/v1',
    slug: (scaffold && scaffold.slug) || 'custom-solution',
    version: '1.0.0',
    name: (scaffold && scaffold.name) || 'Агент по задаче клиента',
    description: String(description).slice(0, 300),
    /* Модельный шаг требует явного разрешения — иначе пакет не пройдёт модерацию. */
    permissions: ['model.text'],
    inputSchema: (scaffold && scaffold.inputSchema) || { type: 'object', additionalProperties: true },
    outputSchema: CUSTOM_OUTPUT_SCHEMA,
    runtime: {
      kind: 'declarative',
      steps: [{
        id: 'work',
        type: 'model',
        system: 'Ты исполнитель задачи. Используй только переданные наблюдения и не выдумывай факты.',
        prompt: String(answer.prompt || ''),
        outputSchema: CUSTOM_OUTPUT_SCHEMA,
      }],
      output: '{{steps.work.output}}',
    },
    pricing: { currency: 'RUB', monthlyMinor: 0, setupMinor: 0 },
  };
  return { manifest, objective: String(answer.objective || ''), checklist: answer.checklist || [] };
}

/** План проверки: чем подтверждаем, что задание выполнено. */
export function verificationPlan(task) {
  return {
    endpoint: '/v1/setup/verify',
    command: 'node bin/2aos-client-setup.mjs',
    acceptance: (task && task.acceptance) || [],
    rule: 'Задание считается выполненным, когда все критерии приёмки пройдены и агент отвечает на эталонном кейсе.',
  };
}

/** Полный проект решения: от текста договора до вилок и плана проверки. */
export function designSolution({ description, analysis, task, scaffold, catalog }) {
  require(typeof description === 'string' && description.trim().length > 0, 422, 'validation_error', 'Описание задачи обязательно');
  const recommendations = (analysis && analysis.recommendations) || [];
  const rows = priceRows(recommendations, catalog);
  const niche = inferNiche(rows.map((row) => row.slug));
  return {
    niche,
    agents: rows,
    forks: buildForks(rows),
    manifest: buildManifest(scaffold, task, rows, description),
    task,
    verification: verificationPlan(task),
    limitation: rows.length ? null : 'Подходящих агентов в каталоге не нашлось — нужен агент под заказную разработку.',
  };
}