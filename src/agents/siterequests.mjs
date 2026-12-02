/* Агент «Приём заявок с сайта».

   Сценарий: клиент оставил заявку на сайте. Агент сам уточняет недостающие
   детали (по одному вопросу за раз), а когда всё известно — передаёт заявку
   менеджеру в Telegram и сохраняет её в ядре и в обычном файле.

   Правила, которые нельзя нарушать:
   - данные не выдумываются: имя, контакт и запрос берутся из формы или из текста;
   - уточнение — один вопрос за раз, не больше maxClarificationRounds попыток;
   - заявка уходит менеджеру только когда известны контакт, запрос и имя;
   - спам с формы менеджеру не передаётся;
   - недоступный Telegram не причина потерять заявку: она сохранена в ядре и в файле;
   - проверочный прогон (самопроверка) не читает и не меняет данные клиента. */
import { canonicalJson, id, nowIso, require } from '../util.mjs';
import { result } from './helpers.mjs';
import { collectSlots, clarificationQuestion, detectOffTopic, detectPriority, detectSpam, missingSlots } from '../siterequests/slots.mjs';
import { appendTurn, loadDialog, requestsForDay, saveDialog } from '../siterequests/dialog.mjs';
import { appendRequest, managerCard, notifyManager, requestKeyboard, saveLead } from '../siterequests/handoff.mjs';
import { buildDigest, digestText } from '../siterequests/digest.mjs';

/* Надёжность источника: значение из формы или каталога сильнее догадки из текста. */
function sourceStrength(source, key = '') {
  if (['form', 'catalog', 'phone', 'email', 'telegram'].includes(source)) return 3;
  /* Свободный текст ответа — самое слабое основание для запроса. */
  if (key === 'need' && source === 'text') return 1;
  return 2;
}

/* Поля, которые свободный текст может только заполнить, но не переписать. */
const FILL_ONLY = new Set(['need']);

const DEFAULT_SETTINGS = {
  enabled: true,
  maxClarificationRounds: 3,
  dailyLimit: 60,
  /* Сколько живёт незакрытый диалог: не ответил клиент за сутки — придёт новая заявка. */
  sessionTtlHours: 24,
  requestsFile: '',
  managerChatId: '',
  integrationName: 'telegram',
};

/** Настройки агента: из конфигурации ядра, с запасными значениями. */
export function siteRequestSettings(context = {}) {
  const config = context.store?.config?.siteRequests || {};
  return { ...DEFAULT_SETTINGS, ...config };
}

/** Метрика агента: попадает в отчёт и в историю ядра. */
function recordMetric(store, tenantId, name, value, evidence = {}) {
  store.run(
    'INSERT INTO metrics(id,tenant_id,installation_id,agent_slug,name,value,evidence_json,observed_at) VALUES (?,?,?,?,?,?,?,?)',
    id('metric'), tenantId, null, 'site-requests', name, value, canonicalJson(evidence), nowIso(),
  );
}

/** Сегодняшний день по UTC — так же считаются и заявки в сводке. */
function today() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Агент: принять заявку с сайта, уточнить детали, передать менеджеру.
 */
export async function siteRequests(input, context) {
  const { store, tenantId } = context;
  const settings = siteRequestSettings(context);

  /* Режим доставки: auto — по умолчанию, never — без уведомлений менеджеру. */
  const deliver = String(input.deliver || 'auto').toLowerCase() !== 'never';
  /* Проверочный прогон: состояние клиента не читаем, не меняем и не засоряем. */
  const verification = context.verification === true;
  const persist = (fn, ...args) => (verification ? null : fn(...args));

  if (settings.enabled === false) {
    return result({ status: 'disabled', reason: 'Агент приёма заявок выключен в настройках ядра' }, { usage: { unit: 'run', quantity: 1 } });
  }

  /* Сводка за день: отдельный запуск, без новой заявки. */
  if (input.digestOnly === true) {
    const digest = buildDigest({ store, tenantId, day: today() });
    let delivery = { delivered: false, reason: verification ? 'verification' : 'not_requested' };
    if (deliver && !verification) {
      delivery = await notifyManager({
        store, dispatcher: context.dispatcher, tenantId, text: digestText(digest),
        idempotencyKey: 'sr-digest:' + tenantId + ':' + digest.day,
        chatId: settings.managerChatId || null,
        integrationName: settings.integrationName,
      });
    }
    return result({ status: 'digest', digest, text: digestText(digest), delivery }, { usage: { unit: 'run', quantity: 1 } });
  }

  const sessionId = String(input.sessionId || '').trim();
  require(sessionId, 422, 'validation_error', 'sessionId is required');
  const text = String(input.message || '').trim();
  const catalog = Array.isArray(input.catalog) ? input.catalog : [];

  let dialog = verification ? null : loadDialog(store, tenantId, sessionId);
  /* Диалог, который давно не двигался, — это новая заявка, а не продолжение старой:
     счётчик уточнений начинается заново, прежние слоты не наследуются. */
  if (dialog && settings.sessionTtlHours > 0) {
    const last = Date.parse(dialog.updatedAt || '');
    if (Number.isFinite(last) && Date.now() - last > settings.sessionTtlHours * 3600_000) dialog = null;
  }

  /* Новые данные дополняют прошлые: пустое поле не затирает уже названное,
     и размытый текст ответа на уточняющий вопрос не вытесняет то, что уже понято. */
  const fresh = collectSlots({ input, text, catalog });
  const slots = { ...(dialog?.slots || {}) };
  const sources = { ...(dialog?.sources || {}) };
  for (const [key, value] of Object.entries(fresh.slots)) {
    if (value === undefined || value === null || value === '') continue;
    const strength = sourceStrength(fresh.sources[key], key);
    const previous = slots[key];
    const filled = previous !== undefined && previous !== null && previous !== '';
    if (filled) {
      const oldStrength = sourceStrength(sources[key], key);
      const stronger = strength > oldStrength;
      const sameGround = strength === oldStrength && !FILL_ONLY.has(key);
      if (!stronger && !sameGround) continue;
    }
    slots[key] = value;
    sources[key] = fresh.sources[key] || sources[key];
  }

  /* Спам с формы: ни в ядро, ни менеджеру. */
  const spam = detectSpam(text);
  if (spam.spam) {
    persist(saveDialog, store, tenantId, sessionId, { status: 'rejected', slots, sources, rounds: (dialog?.rounds || 0) + 1, extra: { reason: spam.reason } });
    persist(appendTurn, store, tenantId, sessionId, 'client', text);
    persist(recordMetric, store, tenantId, 'requests_rejected', 1, { sessionId, reason: spam.reason });
    return result({
      status: 'rejected',
      reason: spam.reason,
      reply: 'Заявка не принята: сообщение похоже на рекламу. Напишите, пожалуйста, обычным текстом.',
      requestId: null,
    }, { usage: { unit: 'request', quantity: 1 } });
  }

  /* Дневной лимит: страховка от лавины заявок и от повторной отправки формы. */
  const todayRows = requestsForDay(store, tenantId, today());
  if (!verification && settings.dailyLimit > 0 && todayRows.length >= settings.dailyLimit) {
    return result({
      status: 'limit_reached',
      reason: 'Достигнут дневной лимит заявок (' + settings.dailyLimit + '). Разберите их вручную.',
      receivedToday: todayRows.length,
      reply: 'Заявок сегодня уже много — мы свяжемся с вами чуть позже.',
    }, { usage: { unit: 'run', quantity: 1 } });
  }

  const rounds = (dialog?.rounds || 0) + 1;
  const missing = missingSlots(slots);
  const clarification = clarificationQuestion(slots);

  /* Не хватает данных — задаём один вопрос и ждём ответа клиента. */
  if (missing.length && rounds <= settings.maxClarificationRounds) {
    persist(appendTurn, store, tenantId, sessionId, 'client', text);
    const requestId = verification
      ? id('sreq')
      : saveDialog(store, tenantId, sessionId, { status: 'clarifying', slots, sources, rounds, extra: { missing } });
    persist(appendTurn, store, tenantId, sessionId, 'agent', clarification.question);
    persist(recordMetric, store, tenantId, 'requests_clarifying', 1, { sessionId, missing });
    return result({
      status: 'clarifying',
      requestId,
      sessionId,
      missing,
      question: clarification.question,
      reply: clarification.question,
      slots,
      round: rounds,
      delivered: false,
    }, {
      artifacts: [{ kind: 'site_request.draft', content: { sessionId, slots, missing, round: rounds }, metadata: { requestId } }],
      usage: { unit: 'request', quantity: 1 },
    });
  }

  /* Всё известно — передаём заявку менеджеру. */
  const priority = detectPriority(text, slots);
  const offTopic = detectOffTopic(text);
  const request = {
    id: dialog?.requestId || id('sreq'),
    sessionId,
    name: slots.name || '',
    contact: slots.contact || '',
    email: slots.email || '',
    company: slots.company || '',
    need: slots.need || '',
    quantity: Number.isFinite(slots.quantity) ? slots.quantity : null,
    unit: slots.unit || null,
    delivery: slots.delivery || '',
    page: slots.page || '',
    priority: offTopic ? 'high' : priority,
    missing,
    note: text,
    createdAt: nowIso(),
  };

  persist(appendTurn, store, tenantId, sessionId, 'client', text);
  const requestId = verification
    ? request.id
    : saveDialog(store, tenantId, sessionId, { status: 'handed_off', slots, sources, rounds, priority: request.priority, extra: { missing } });
  request.id = requestId;
  persist(appendTurn, store, tenantId, sessionId, 'agent', 'Заявка передана менеджеру.');
  persist(saveLead, store, tenantId, request);
  const file = persist(appendRequest, settings.requestsFile || context.requestsFile || '', request);

  let delivery = { delivered: false, reason: verification ? 'verification' : 'not_requested' };
  if (deliver && !verification) {
    delivery = await notifyManager({
      store,
      dispatcher: context.dispatcher,
      tenantId,
      text: managerCard(request),
      keyboard: requestKeyboard(requestId),
      idempotencyKey: 'sr-handoff:' + requestId,
      chatId: settings.managerChatId || null,
      integrationName: settings.integrationName,
    });
  }

  persist(recordMetric, store, tenantId, 'requests_handed_off', 1, { sessionId, priority: request.priority });
  persist(recordMetric, store, tenantId, 'requests_received', 1, { sessionId });

  const needs = [];
  if (!delivery.delivered && deliver && !verification) needs.push('telegram');

  const reply = missing.length
    ? 'Заявка принята. Менеджер свяжется с вами — уточним детали по телефону.'
    : 'Заявка принята. Менеджер уже получил её и свяжется с вами сегодня.';

  return result({
    status: 'handed_off',
    handedOff: true,
    requestId,
    sessionId,
    reply,
    request,
    slots,
    missing,
    delivery,
    file: file?.file || null,
    needs,
  }, {
    artifacts: [{ kind: 'site_request.lead', content: request, metadata: { requestId, sessionId } }],
    usage: { unit: 'request', quantity: 1 },
  });
}
