import { round } from '../util.mjs';
import { array, mean, modelSchema, number, result, text, xml } from './helpers.mjs';
import { validInn } from './documents.mjs';
import { createPptx } from './pptx.mjs';

const NEGATIVE = /плохо|ужас|отврат|не\s+работ|слом|обман|мошен|жалоб|проблем|дорого|долго|хам|гряз|брак|просроч|негатив/i;
const POSITIVE = /отличн|хорош|спасибо|быстро|качествен|рекоменд|удобн|прекрас|замечател|довол/i;
const TOXIC = /идиот|тупой|дебил|ублюд|ненавиж|смерт|убью|урод/i;

/* ---------------- общие помощники ---------------- */

// Опциональное число: поле может не прийти — берём дефолт, без 422.
function optionalNumber(value, fallback = null) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

// Дата в ключе YYYY-MM-DD из ISO или ДД.ММ.ГГГГ.
function dateKey(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = raw.match(/^(\d{2})[./-](\d{2})[./-](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return null;
}

function toTimestamp(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const direct = Date.parse(raw);
  if (Number.isFinite(direct)) return direct;
  const key = dateKey(raw);
  if (key) {
    const parsed = Date.parse(`${key}T00:00:00Z`);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function truncateTo(value, limit) {
  const raw = String(value ?? '');
  if (!Number.isFinite(limit) || limit <= 0 || raw.length <= limit) return { text: raw, truncated: false };
  return { text: `${raw.slice(0, Math.max(1, limit - 1)).trimEnd()}…`, truncated: true };
}

function words(value) {
  return String(value ?? '').trim().split(/\s+/).filter(Boolean);
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

export function sentiment(text) {
  const negative = NEGATIVE.test(text), positive = POSITIVE.test(text);
  if (negative && !positive) return { label: 'negative', score: -0.75 };
  if (positive && !negative) return { label: 'positive', score: 0.75 };
  if (negative && positive) return { label: 'mixed', score: 0 };
  return { label: 'neutral', score: 0 };
}

/* ---------------- chat-voice ---------------- */

const CHAT_CHANNELS = ['whatsapp', 'telegram', 'site', 'phone'];
const CHAT_CHANNEL_MODES = {
  whatsapp: { replyMode: 'text', maxReplyLength: 1000 },
  telegram: { replyMode: 'text', maxReplyLength: 4096 },
  site: { replyMode: 'text', maxReplyLength: 2000 },
  phone: { replyMode: 'voice_script', maxReplyLength: 300 },
};
const HANDOFF_PATTERN = /оператор|человек|директор|юрист|жалоба|начальник|экстрен|авар/i;
// Сложный вопрос — только его отдаём оператору вместе с историей.
const COMPLEX_PATTERN = /договор|юридическ|возврат\s+денег|компенсац|судебн|претензи|конфликт|не\s+подключ|сбой|ошибка\s+при\s+оплате/i;

// История сжимается: роли + последние реплики, без полного лога.
function compressHistory(history, limit = 8) {
  const turns = (Array.isArray(history) ? history : [])
    .map((item) => ({ role: String(item?.role ?? 'client'), text: String(item?.text ?? '').trim(), at: item?.at ?? null }))
    .filter((turn) => turn.text);
  const kept = turns.slice(-limit);
  const transcript = kept.map((turn) => `${/bot|agent|оператор/i.test(turn.role) ? 'бот' : 'клиент'}: ${turn.text}`).join(' | ');
  return {
    total: turns.length,
    kept: kept.length,
    transcript: transcript.length > 1200 ? `${transcript.slice(0, 1199)}…` : transcript,
  };
}

function slotAt(slot) {
  return slot?.at ?? slot?.startAt ?? null;
}

function slotSpecialist(slot) {
  return slot?.specialist ?? slot?.specialty ?? null;
}

// Свободный слот: по названной дате, иначе самый ранний.
function pickSlot(slots, appointment) {
  const available = (Array.isArray(slots) ? slots : []).filter((slot) => slot && slotAt(slot) && slot.available !== false);
  if (!available.length) return null;
  const wantedDate = appointment ? dateKey(appointment[1]) : null;
  const wantedTime = appointment ? appointment[2] : null;
  if (wantedDate) {
    const sameDay = available.filter((slot) => dateKey(slotAt(slot)) === wantedDate);
    if (!sameDay.length) return null;
    if (wantedTime) {
      const exact = sameDay.find((slot) => String(slotAt(slot)).includes(wantedTime));
      if (exact) return exact;
    }
    return sameDay[0];
  }
  return [...available].sort((a, b) => String(slotAt(a)).localeCompare(String(slotAt(b))))[0];
}

export function chatVoice(input) {
  const message = text(input.message, 'message', 100000);
  const rawChannel = String(input.channel ?? '').trim().toLowerCase();
  const channel = CHAT_CHANNELS.includes(rawChannel) ? rawChannel : null;
  const history = input.history ?? [];
  const slots = input.slots ?? [];
  const catalog = input.catalog ?? [];
  const compressed = compressHistory(history);
  const mode = CHAT_CHANNEL_MODES[channel] ?? { replyMode: 'text', maxReplyLength: 2000 };

  const handoff = HANDOFF_PATTERN.test(message) || COMPLEX_PATTERN.test(message);
  const contact = message.match(/(?:\+7|8)[\s(~-]*\d{3}[\s)~-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/)?.[0] || message.match(/[\w.+-]+@[\w.-]+\.[A-Za-zА-Яа-я]{2,}/u)?.[0] || null;
  const name = message.match(/(?:меня\s+зовут|мо[её]\s+имя)\s+([\p{L}-]{2,50})/iu)?.[1] || null;
  const appointment = message.match(/(\d{2}[./-]\d{2}[./-]\d{4})(?:\s+(?:в\s+)?(\d{2}:\d{2}))?/u);
  const intent = /заказ|купить|оплат|сч[её]т/i.test(message) ? 'order' : /запис|запиш|распис|при[её]м|встреч|время/i.test(message) ? 'appointment' : /цен|стоим|тариф/i.test(message) ? 'pricing' : /проблем|ошибка|не\s+работ/i.test(message) ? 'support' : 'inquiry';
  const quantity = Number(message.match(/(\d+)\s*(?:штук|шт\.?|единиц\w*|pcs)/i)?.[1] ?? 0) || null;
  const item = catalog.find((entry) => entry?.name && message.toLowerCase().includes(String(entry.name).toLowerCase())) ?? null;
  const handoffReason = /оператор|человек|директор/i.test(message) ? 'запрос оператора'
    : /жалоб/i.test(message) ? 'жалоба клиента'
      : /экстрен|авар/i.test(message) ? 'экстренный случай'
        : 'сложный вопрос вне шаблона';

  let nextState = 'awaiting_confirmation';
  let clarification = null;
  let booking = null;
  let order = null;

  if (handoff) {
    nextState = 'human_handoff';
  } else if (intent === 'appointment') {
    if (!contact) {
      nextState = 'collect_contact';
      clarification = { state: 'collect_contact', missing: ['contact'], question: 'Уточните, пожалуйста, телефон или email для подтверждения.' };
    } else {
      const slot = pickSlot(slots, appointment);
      if (slot) {
        booking = {
          slotId: slot.id ?? null,
          at: slotAt(slot),
          specialist: slotSpecialist(slot),
          source: appointment ? 'requested_time' : 'auto_slot',
          confirmed: false,
        };
        nextState = 'booked';
      } else {
        nextState = 'collect_time';
        clarification = {
          state: 'collect_time',
          missing: ['time'],
          question: slots.length
            ? `Уточните, пожалуйста, время визита. Свободно: ${slots.map(slotAt).filter(Boolean).join(', ')}.`
            : 'Уточните, пожалуйста, удобное время визита.',
          availableSlots: slots.map((slot) => ({ at: slotAt(slot), specialist: slotSpecialist(slot) })),
        };
      }
    }
  } else if (intent === 'order') {
    if (!contact) {
      nextState = 'collect_contact';
      clarification = { state: 'collect_contact', missing: ['contact'], question: 'Уточните, пожалуйста, телефон или email для подтверждения.' };
    } else if (catalog.length && !item) {
      nextState = 'collect_order';
      clarification = {
        state: 'collect_order',
        missing: ['item'],
        question: `Какую позицию заказываете? Доступно: ${catalog.map((entry) => entry?.name).filter(Boolean).join(', ')}.`,
        catalog: catalog.map((entry) => ({ id: entry?.id ?? null, name: entry?.name ?? null, priceMinor: entry?.priceMinor ?? null })),
      };
    } else {
      const amountMinor = item && Number.isFinite(item.priceMinor) ? item.priceMinor * (quantity || 1) : null;
      order = { itemId: item?.id ?? null, itemName: item?.name ?? null, quantity: quantity || 1, amountMinor, status: 'draft' };
      nextState = 'awaiting_confirmation';
    }
  }

  const lead = {
    intent,
    name,
    contact,
    appointmentAt: appointment ? `${appointment[1]} ${appointment[2] || ''}`.trim() : null,
    source: input.channel ?? 'api',
    status: handoff ? 'handoff' : clarification ? 'needs_details' : 'qualified_draft',
    bookedAt: booking?.at ?? null,
    channel: channel ?? rawChannel ?? null,
  };

  let reply = handoff
    ? 'Передаю диалог оператору вместе с историей. Срочные угрозы жизни — обратитесь в экстренную службу.'
    : booking
      ? `Записал на ${booking.at}${booking.specialist ? ` (${booking.specialist})` : ''}. Подтвердите, пожалуйста, запись.`
      : order
        ? `Принял заказ${order.itemName ? `: ${order.itemName}` : ''}${order.amountMinor ? ` на сумму ${order.amountMinor / 100} ₽` : ''}. Проверьте данные и подтвердите оформление.`
        : clarification
          ? clarification.question
          : intent === 'pricing'
            ? 'Подготовил запрос точной стоимости; подтвердите параметры перед оформлением.'
            : 'Принял. Проверьте данные и подтвердите следующее действие.';
  if (reply.length > mode.maxReplyLength) reply = truncateTo(reply, mode.maxReplyLength).text;

  const effects = [];
  if (booking) effects.push({ type: 'calendar.book', integration: input.integration ?? 'calendar', payload: { lead, slot: booking, note: message }, consequential: true });
  if (contact) effects.push({ type: 'crm.update_lead', integration: input.crmIntegration ?? 'crm', payload: { lead, order, appointment: booking, channel, note: message }, consequential: true });

  const needs = [];
  if (channel === 'phone') needs.push('telephony');
  if (rawChannel && !channel) needs.push('channel_adapter');

  return result({
    reply,
    lead,
    nextState,
    handoff,
    historyPreserved: true,
    channel,
    channelSupported: Boolean(channel),
    channelsSupported: CHAT_CHANNELS,
    replyMode: mode.replyMode,
    voiceScript: channel === 'phone' ? reply : null,
    intent,
    clarification,
    booking,
    order,
    history: compressed,
    handoffReason: handoff ? handoffReason : null,
    operator: handoff
      ? { reason: handoffReason, channel, lead, historySummary: compressed.transcript, historyTurns: compressed.total, message }
      : null,
    needs,
  }, { effects, usage: { unit: 'dialog', quantity: 1 } });
}

/* ---------------- reputation ---------------- */

const REVIEW_THEMES = ['доставка', 'цена', 'качество', 'поддержка', 'сроки', 'сервис', 'оплата', 'возврат', 'упаковка'];
const RESPONSE_TEMPLATES = {
  negative: 'Спасибо за обратную связь. Нам жаль, что возникла такая ситуация. Уточните, пожалуйста, детали, чтобы мы могли проверить случай и предложить решение.',
  crisis: 'Приносим извинения за неудобства. Ситуация взята в работу, ответственный менеджер свяжется с вами в ближайшее рабочее время.',
  positive: 'Спасибо за ваш отзыв и за то, что поделились опытом!',
  neutral: 'Спасибо, что оставили отзыв. Нам важна обратная связь — она помогает нам стать лучше.',
  mixed: 'Спасибо за развёрнутый отзыв. Мы учли замечания и уже дорабатываем сервис в этих точках.',
};

function countBy(items, keyFn, limit = 10) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (key === null || key === undefined || key === '') continue;
    const row = map.get(key) ?? { key, count: 0, negative: 0, positive: 0 };
    row.count += 1;
    if (item.tone?.label === 'negative') row.negative += 1;
    if (item.tone?.label === 'positive') row.positive += 1;
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || b.negative - a.negative).slice(0, limit);
}

export function reputation(input) {
  const reviews = array(input.reviews, 'reviews', 50000);
  const sources = input.sources ?? [];
  const crisisThreshold = optionalNumber(input.crisisThreshold, 0.3);
  const items = reviews.map((review, index) => {
    text(review.text, `reviews[${index}].text`, 200000);
    const tone = sentiment(review.text);
    const lower = review.text.toLowerCase();
    const topics = [...new Set(REVIEW_THEMES.filter((topic) => lower.includes(topic)))];
    const toxic = TOXIC.test(review.text);
    const source = review.source ?? review.platform ?? null;
    const rating = Number.isFinite(review.rating) ? review.rating : null;
    const critical = toxic || (rating !== null && rating <= 1);
    const responseDraft = tone.label === 'negative'
      ? (critical ? RESPONSE_TEMPLATES.crisis : RESPONSE_TEMPLATES.negative)
      : tone.label === 'positive' ? RESPONSE_TEMPLATES.positive : tone.label === 'mixed' ? RESPONSE_TEMPLATES.mixed : RESPONSE_TEMPLATES.neutral;
    return {
      ...review,
      tone,
      topics,
      responseDraft,
      source,
      author: review.author ?? null,
      rating,
      toxic,
      critical,
    };
  });
  const counts = Object.groupBy(items, (item) => item.tone.label);
  const averageRating = reviews.filter((r) => Number.isFinite(r.rating)).map((r) => r.rating);
  const negative = counts.negative?.length || 0;
  const negativeShare = items.length ? negative / items.length : 0;
  const crisis = items.length > 0 && negativeShare >= crisisThreshold;

  // Площадки: где данные уже есть, а где автосбор требует коннектора.
  const sourceRows = (Array.isArray(sources) ? sources : []).map((entry) => {
    const name = String(entry?.source ?? entry?.name ?? '').trim();
    const known = name ? items.filter((item) => item.source && String(item.source).toLowerCase() === name.toLowerCase()) : [];
    const ratings = known.filter((item) => item.rating !== null).map((item) => item.rating);
    return {
      source: name || null,
      url: entry?.url ?? null,
      status: !name ? 'invalid' : known.length ? 'collected' : 'awaiting_connector',
      reviewCount: known.length,
      negativeCount: known.filter((item) => item.tone.label === 'negative').length,
      averageRating: ratings.length ? round(mean(ratings), 2) : null,
      reason: !name
        ? 'площадка не указана'
        : known.length
          ? 'отзывы получены'
          : 'в выгрузке нет отзывов — автосбор возможен только через подключённый коннектор площадки',
    };
  });
  const sourcesUnavailable = sourceRows.filter((row) => row.status === 'awaiting_connector');

  const byTopic = countBy(items.flatMap((item) => item.topics.map((topic) => ({ topic, tone: item.tone }))), (entry) => entry.topic);
  const bySource = countBy(items, (item) => item.source);
  const byAuthor = countBy(items, (item) => item.author);
  const crisisTopics = [...new Set(items.filter((item) => item.critical).flatMap((item) => item.topics))];

  const effects = [];
  // Автосбор: предлагаем коннектору забрать отзывы с площадок, откуда их ещё нет.
  for (const row of sourcesUnavailable) {
    effects.push({ type: 'reviews.collect', integration: input.reviewsIntegration ?? 'reviews', payload: { source: row.source, url: row.url }, consequential: false });
  }
  // Публикация ответов — только по явному согласию.
  for (const item of items.filter((entry) => input.publish === true)) {
    effects.push({ type: 'review.publish_response', integration: item.platform || input.integration || 'reviews', payload: { reviewId: item.id, text: item.responseDraft }, consequential: true });
  }
  // Мгновенное уведомление о негативе — отдельным эффектом.
  const criticalItems = items.filter((item) => item.critical);
  let notification = null;
  if (crisis || criticalItems.length) {
    const text = [
      `Негативных отзывов: ${negative} из ${items.length} (${Math.round(negativeShare * 100)}%) при пороге ${Math.round(crisisThreshold * 100)}%.`,
      criticalItems.length ? `Критичных (оценка 1 или токсичные): ${criticalItems.length}.` : null,
      crisisTopics.length ? `Кризисные темы: ${crisisTopics.join(', ')}.` : null,
      `Шаблон ответа: ${RESPONSE_TEMPLATES.crisis}`,
    ].filter(Boolean).join(' ');
    notification = { type: 'message.send', integration: input.notificationIntegration ?? 'telegram', payload: { kind: 'reputation_crisis', text, reviewIds: criticalItems.map((item) => item.id) }, consequential: true };
    effects.push(notification);
  }

  return result({
    reviews: items,
    summary: {
      total: items.length,
      negative,
      neutral: counts.neutral?.length || 0,
      positive: counts.positive?.length || 0,
      mixed: counts.mixed?.length || 0,
      averageRating: averageRating.length ? round(mean(averageRating), 2) : null,
      negativeShare: round(negativeShare, 4),
      crisis,
      crisisThreshold,
      criticalCount: criticalItems.length,
      crisisTopics,
      bySource,
      byTopic,
    },
    escalation: items.filter((item) => item.tone.label === 'negative' && item.rating <= 2).map((item) => item.id),
    dailyDigest: {
      date: input.date ?? todayIso(),
      total: items.length,
      tones: { positive: counts.positive?.length || 0, neutral: counts.neutral?.length || 0, mixed: counts.mixed?.length || 0, negative },
      sources: sourceRows,
      topTopics: byTopic,
      crisisTopics,
      negativeShare: round(negativeShare, 4),
      crisis,
    },
    sources: sourceRows,
    sourcesUnavailable,
    statistics: {
      bySource,
      byAuthor,
      byTopic,
      mostComplained: {
        topic: byTopic.find((row) => row.negative > 0)?.key ?? null,
        author: byAuthor.find((row) => row.negative > 0)?.key ?? null,
        source: bySource.find((row) => row.negative > 0)?.key ?? null,
      },
    },
    responseTemplates: RESPONSE_TEMPLATES,
    notification,
    needs: sourcesUnavailable.length ? ['reviews'] : [],
  }, { effects, usage: { unit: 'review', quantity: Math.max(1, reviews.length) } });
}

/* ---------------- application-scoring ---------------- */

const RISK_LABELS = {
  invalid_inn: 'ИНН не проходит проверку',
  inn_missing: 'ИНН не передан',
  bankruptcy: 'Процедура банкротства',
  disqualified: 'Дисквалификация руководителя',
  tax_debt: 'Задолженность по налогам',
  enforcement: 'Исполнительные производства',
  lawsuits: 'Активные судебные дела',
  registry_data_missing: 'Нет данных реестра',
  registry_status_not_active: 'Неактивный статус в реестре',
  short_lived_company: 'Свежее юрлицо',
  no_staff: 'Нет сотрудников',
  revenue_mismatch: 'Расхождение выручки с реестром',
  high_debt: 'Высокая долговая нагрузка',
  low_income: 'Низкий доход или ликвидность',
  long_term: 'Длинный срок',
  no_collateral: 'Без залога',
  purpose_missing: 'Не указана цель',
  document_expired: 'Документ просрочен',
  document_expiring_soon: 'Документ скоро истекает',
  document_not_yet_valid: 'Документ ещё не действует',
  document_invalid_date: 'Некорректная дата документа',
  document_amount_mismatch: 'Сумма документов не совпадает с заявкой',
  duplicate_document: 'Дубликат документа',
  missing_document: 'Нет обязательного документа',
};

function pushReason(reasons, code, weight, explanation, evidence = null) {
  reasons.push({ code, weight, label: RISK_LABELS[code] ?? code, explanation, evidence });
}

// Проверка пакета документов: типы, сроки, суммы, дубли, просрочка.
function checkDocuments(documents, application, options) {
  const asOf = options.asOf ?? Date.now();
  const rows = [];
  const seen = new Map();
  const requiredTypes = Array.isArray(options.requiredDocuments) ? options.requiredDocuments : [];
  const seenTypes = new Set();

  for (const [index, doc] of (Array.isArray(documents) ? documents : []).entries()) {
    if (!doc || typeof doc !== 'object') { rows.push({ index, type: null, status: 'invalid', issues: ['document_invalid'] }); continue; }
    const type = doc.type ?? doc.kind ?? doc.name ?? null;
    const number = doc.number ?? doc.id ?? null;
    const issues = [];
    const issuedAt = toTimestamp(doc.issuedAt ?? doc.date ?? doc.dateFrom);
    const expiresAt = toTimestamp(doc.expiresAt ?? doc.validUntil ?? doc.to);
    if (doc.expiresAt !== undefined && doc.expiresAt !== null && !expiresAt) issues.push('document_invalid_date');
    if (expiresAt !== null) {
      if (expiresAt < asOf) issues.push('document_expired');
      else if (expiresAt - asOf <= 30 * 24 * 3600 * 1000) issues.push('document_expiring_soon');
    }
    if (issuedAt !== null && issuedAt > asOf) issues.push('document_not_yet_valid');
    const key = `${String(type ?? '').toLowerCase()}|${String(number ?? '').toLowerCase()}`;
    if (number && seen.has(key)) issues.push('duplicate_document');
    else seen.set(key, index);
    if (type) seenTypes.add(String(type).toLowerCase());
    rows.push({
      index,
      type,
      number,
      issuedAt: doc.issuedAt ?? doc.date ?? null,
      expiresAt: doc.expiresAt ?? doc.validUntil ?? null,
      amountMinor: Number.isFinite(doc.amountMinor) ? doc.amountMinor : null,
      status: issues.length ? 'issues' : 'ok',
      issues,
    });
  }

  const missingRequired = requiredTypes.filter((type) => !seenTypes.has(String(type).toLowerCase()));
  const documentSum = rows.reduce((sum, row) => sum + (Number.isFinite(row.amountMinor) ? row.amountMinor : 0), 0);
  const requested = Number.isFinite(application.amountMinor) ? application.amountMinor : null;
  const amountMismatch = requested !== null && rows.some((row) => Number.isFinite(row.amountMinor)) && documentSum !== requested;

  return { rows, missingRequired, documentSum, requested, amountMismatch };
}

export function applicationScoring(input) {
  const application = input.application ?? {};
  const registry = input.registry ?? {};
  const financials = input.financials ?? {};
  const inn = String(input.inn ?? application.inn ?? '').trim();
  const reasons = [];
  const documents = checkDocuments(application.documents ?? [], application, {
    asOf: input.asOf ? (toTimestamp(input.asOf) ?? Date.now()) : Date.now(),
    requiredDocuments: input.requiredDocuments ?? [],
  });

  if (!inn) pushReason(reasons, 'inn_missing', 60, 'ИНН не передан — проверку по заявителю выполнить нельзя.');
  else if (!validInn(inn)) pushReason(reasons, 'invalid_inn', 100, 'ИНН не проходит проверку контрольного разряда.', { inn });
  if (registry.bankruptcy) pushReason(reasons, 'bankruptcy', 100, 'В реестре есть признаки банкротства.', { source: 'registry' });
  if (registry.disqualified) pushReason(reasons, 'disqualified', 90, 'Руководитель дисквалифицирован.', { source: 'registry' });
  if ((registry.taxDebtMinor ?? 0) > 0) pushReason(reasons, 'tax_debt', 35, 'Есть налоговая задолженность.', { taxDebtMinor: registry.taxDebtMinor });
  if ((registry.enforcementCount ?? 0) > 0) pushReason(reasons, 'enforcement', 30, 'Открыты исполнительные производства.', { enforcementCount: registry.enforcementCount });
  if ((registry.activeLawsuitsCount ?? 0) > 3) pushReason(reasons, 'lawsuits', 15, 'Много активных судебных дел.', { activeLawsuitsCount: registry.activeLawsuitsCount });
  if (!Object.keys(registry).length) pushReason(reasons, 'registry_data_missing', 20, 'Данные реестра не переданы — часть проверок не выполнена.');

  // Реестр: дата регистрации, выручка, сотрудники, статус.
  const foundedAt = toTimestamp(registry.founded ?? registry.registrationDate);
  const ageMonths = foundedAt ? Math.max(0, Math.round((Date.now() - foundedAt) / (30 * 24 * 3600 * 1000))) : null;
  const shortLivedMonths = optionalNumber(input.shortLivedMonths, 12);
  const isNewCompany = ageMonths !== null && ageMonths < shortLivedMonths;
  if (isNewCompany) pushReason(reasons, 'short_lived_company', 25, `Компания работает ${ageMonths} мес. — риск однодневки.`, { ageMonths });
  if (registry.status && !/active|ok|действ|operating|работает/i.test(String(registry.status))) {
    pushReason(reasons, 'registry_status_not_active', 40, `Статус в реестре: ${registry.status}.`, { status: registry.status });
  }
  if (Number.isFinite(registry.staff) && registry.staff <= 0) pushReason(reasons, 'no_staff', 20, 'В реестре нет сотрудников.', { staff: registry.staff });

  // Финансы и параметры заявки.
  const revenue = Number.isFinite(application.revenue) ? application.revenue : Number.isFinite(financials.incomeMonthlyMinor) ? financials.incomeMonthlyMinor : null;
  const liabilities = Number.isFinite(application.liabilities) ? application.liabilities : Number.isFinite(financials.existingDebtMinor) ? financials.existingDebtMinor : null;
  if (revenue !== null && liabilities !== null && revenue > 0) {
    const load = liabilities / revenue;
    if (load > 6) pushReason(reasons, 'high_debt', 25, `Обязательства в ${round(load, 1)} раза выше дохода.`, { debtToIncome: round(load, 2) });
    else if (load > 3) pushReason(reasons, 'high_debt', 15, `Обязательства в ${round(load, 1)} раза выше дохода.`, { debtToIncome: round(load, 2) });
  }
  if (Number.isFinite(financials.debtToEquity) && financials.debtToEquity > 3) pushReason(reasons, 'high_debt', 25, 'Доля долга в структуре баланса выше 3.', { debtToEquity: financials.debtToEquity });
  if (Number.isFinite(financials.currentRatio) && financials.currentRatio < 1) pushReason(reasons, 'low_income', 25, 'Текущая ликвидность ниже 1 — оборотные средства не покрыты.', { currentRatio: financials.currentRatio });
  const minRevenueMinor = optionalNumber(input.minRevenueMinor, 30000);
  if (revenue !== null && revenue < minRevenueMinor) pushReason(reasons, 'low_income', 20, `Доход ${revenue} ниже минимума ${minRevenueMinor}.`, { revenue });
  const maxTermMonths = optionalNumber(input.maxTermMonths, 36);
  if (Number.isFinite(application.termMonths) && application.termMonths > maxTermMonths) {
    pushReason(reasons, 'long_term', 15, `Срок ${application.termMonths} мес. длиннее допустимых ${maxTermMonths}.`, { termMonths: application.termMonths });
  }
  if (Number.isFinite(application.amountMinor) && application.amountMinor > 0 && !application.collateral) {
    pushReason(reasons, 'no_collateral', 10, 'Заявка без залога — риск выше.', { amountMinor: application.amountMinor });
  }
  if (!application.purpose) pushReason(reasons, 'purpose_missing', 10, 'Цель финансирования не указана.');

  if (Number.isFinite(registry.revenue) && revenue !== null && registry.revenue > 0) {
    const diff = Math.abs(registry.revenue - revenue) / Math.max(registry.revenue, revenue);
    if (diff > 0.5) pushReason(reasons, 'revenue_mismatch', 20, 'Выручка заявки расходится с реестровой более чем на 50%.', { registryRevenue: registry.revenue, applicationRevenue: revenue });
  }

  // Документы.
  const documentIssues = documents.rows.flatMap((row) => row.issues);
  if (documents.missingRequired.length) {
    pushReason(reasons, 'missing_document', 25, `Нет обязательных документов: ${documents.missingRequired.join(', ')}.`, { missing: documents.missingRequired });
  }
  if (documentIssues.includes('duplicate_document')) pushReason(reasons, 'duplicate_document', 20, 'В пакете есть дубликаты документов.');
  if (documentIssues.includes('document_expired')) pushReason(reasons, 'document_expired', 40, 'Часть документов просрочена.');
  if (documentIssues.includes('document_not_yet_valid')) pushReason(reasons, 'document_not_yet_valid', 20, 'Часть документов ещё не вступила в силу.');
  if (documentIssues.includes('document_invalid_date')) pushReason(reasons, 'document_invalid_date', 15, 'В документах некорректные даты.');
  if (documentIssues.includes('document_expiring_soon')) pushReason(reasons, 'document_expiring_soon', 10, 'Часть документов скоро истекает.');
  if (documents.amountMismatch) {
    pushReason(reasons, 'document_amount_mismatch', 20, `Сумма документов ${documents.documentSum} не совпадает с заявкой ${documents.requested}.`, { documentSum: documents.documentSum, requested: documents.requested });
  }

  const score = Math.max(0, 100 - reasons.reduce((sum, reason) => sum + reason.weight, 0));
  const decision = reasons.some((r) => r.weight >= 90) ? 'reject' : score >= 75 ? 'approve_draft' : 'manual_review';
  const outcome = decision === 'reject' ? 'reject' : decision === 'approve_draft' ? 'approve' : 'review';
  const decisionReason = decision === 'reject'
    ? 'Стоп-фактор: ' + reasons.filter((r) => r.weight >= 90).map((r) => r.code).join(', ')
    : decision === 'approve_draft'
      ? 'Стоп-факторов нет, балл выше порога одобрения.'
      : 'Нужна ручная проверка: ' + (reasons.slice(0, 3).map((r) => r.code).join(', ') || 'недостаточно данных');

  // Рекомендации по снижению просрочки и невозврата.
  const recommendations = [];
  if (Number.isFinite(application.termMonths) && application.termMonths > maxTermMonths) recommendations.push({ code: 'shorten_term', title: 'Сократить срок', action: `Уменьшить срок до ${maxTermMonths} мес. — снижает вероятность просрочки.`, impact: 'высокий' });
  if (Number.isFinite(application.amountMinor) && application.amountMinor > 0) recommendations.push({ code: 'reduce_amount', title: 'Снизить сумму', action: 'Разбить сумму на транши или уменьшить её до уровня обслуживания.', impact: 'высокий' });
  if (!application.collateral && Number.isFinite(application.amountMinor)) recommendations.push({ code: 'add_collateral', title: 'Добавить залог', action: 'Обеспечение залогом снижает риск невозврата.', impact: 'средний' });
  recommendations.push({ code: 'advance_payment', title: 'Аванс и график', action: 'Ввести аванс и ежемесячный график платежей с автосписанием.', impact: 'средний' });
  if (!application.purpose) recommendations.push({ code: 'specify_purpose', title: 'Уточнить цель', action: 'Зафиксировать цель финансирования — без неё скоринг неполон.', impact: 'низкий' });

  const effects = [];
  if (!Object.keys(registry).length) {
    effects.push({ type: 'registry.lookup', integration: input.registryIntegration ?? 'registry', payload: { inn }, consequential: false });
  }
  effects.push({ type: 'crm.update_application', integration: input.integration || 'crm', payload: { inn, score, decision, outcome, reasons: reasons.map((r) => r.code) }, consequential: true });

  const riskGroups = { registry: [], financial: [], documents: [] };
  const documentCodes = ['document_expired', 'document_expiring_soon', 'document_not_yet_valid', 'document_invalid_date', 'document_amount_mismatch', 'duplicate_document', 'missing_document'];
  const financialCodes = ['high_debt', 'low_income', 'long_term', 'no_collateral', 'purpose_missing'];
  for (const reason of reasons) {
    if (documentCodes.includes(reason.code)) riskGroups.documents.push(reason.code);
    else if (financialCodes.includes(reason.code)) riskGroups.financial.push(reason.code);
    else riskGroups.registry.push(reason.code);
  }

  return result({
    inn,
    score,
    decision,
    reasons,
    evidence: registry.evidence || null,
    policy: { approveAt: 75, hardStopWeight: 90 },
    humanReviewRequired: decision !== 'approve_draft',
    disclaimer: 'Скоринг по переданным данным и политике, а не гарантия возврата/надёжности.',
    outcome,
    decisionReason,
    riskFactors: reasons.map((reason) => ({ code: reason.code, label: reason.label, weight: reason.weight, explanation: reason.explanation, evidence: reason.evidence })),
    riskGroups,
    documentCheck: {
      checked: documents.rows.length,
      passed: documents.rows.filter((row) => row.status === 'ok').length,
      failed: documents.rows.filter((row) => row.status !== 'ok').length,
      documents: documents.rows,
      missingRequired: documents.missingRequired,
      rejectionCodes: [...new Set(documentIssues.concat(documents.missingRequired.length ? ['missing_document'] : []))],
      documentSumMinor: documents.documentSum,
      requestedAmountMinor: documents.requested,
    },
    registryAssessment: {
      founded: registry.founded ?? null,
      ageMonths,
      isNewCompany,
      revenue: registry.revenue ?? null,
      staff: registry.staff ?? null,
      status: registry.status ?? null,
      verdict: isNewCompany ? 'риск однодневки' : 'данные реестра обработаны',
    },
    recommendations,
    needs: Object.keys(registry).length ? [] : ['registry'],
  }, { effects, usage: { unit: 'application', quantity: 1 } });
}

/* ---------------- content-generation ---------------- */

const FORMAT_PLANS = {
  post: { label: 'пост', blocks: ['hook', 'body', 'cta'], targetLength: 600 },
  article: { label: 'статья', blocks: ['title', 'lead', 'sections', 'conclusion', 'cta'], targetLength: 2500 },
  product: { label: 'описание товара', blocks: ['title', 'features', 'price', 'cta'], targetLength: 900 },
  banner: { label: 'баннер', blocks: ['headline', 'subline', 'cta'], targetLength: 120 },
  email: { label: 'письмо', blocks: ['subject', 'preheader', 'body', 'cta'], targetLength: 1200 },
};

const DEFAULT_CTA = {
  post: 'Подробнее — в описании.',
  article: 'Читайте полностью по ссылке.',
  product: 'Оформить заказ.',
  banner: 'Подробнее',
  email: 'Ответьте на письмо — подберём решение.',
};

// Скелет черновика без выдуманных фактов: только то, что есть во входных данных.
function buildDraft(format, topic, styleProfile, facts) {
  const cta = styleProfile.cta ?? DEFAULT_CTA[format] ?? DEFAULT_CTA.post;
  const emoji = styleProfile.emoji === true ? '✨ ' : Array.isArray(styleProfile.emoji) && styleProfile.emoji.length ? `${styleProfile.emoji[0]} ` : '';
  const voice = styleProfile.voice ?? 'neutral';
  const tone = styleProfile.tone ?? 'professional';
  const factsText = Array.isArray(facts) && facts.length ? facts.join('; ') : null;
  const blocks = [];
  let text = '';

  if (format === 'article') {
    blocks.push({ role: 'title', text: `${emoji}${topic}` });
    blocks.push({ role: 'lead', text: `${voice === 'expert' ? 'Разбираем' : 'Рассказываем'} тему «${topic}» (${tone}).` });
    for (const heading of ['Что это значит на практике', 'Как это работает', 'Что важно учесть']) {
      blocks.push({ role: 'section', heading, text: factsText ? `${heading}: ${factsText}` : `${heading} — раздел готовится по вашему материалу.` });
    }
    blocks.push({ role: 'conclusion', text: `Итог по теме «${topic}» — коротко о главном.` });
    blocks.push({ role: 'cta', text: cta });
    text = blocks.map((block) => block.heading ? `${block.heading}\n${block.text}` : block.text).join('\n\n');
  } else if (format === 'product') {
    blocks.push({ role: 'title', text: `${emoji}${topic}` });
    blocks.push({ role: 'features', text: factsText ?? 'Характеристики возьмите из каталога — в исходных данных их нет.' });
    blocks.push({ role: 'cta', text: cta });
    text = blocks.map((block) => block.text).join('\n\n');
  } else if (format === 'banner') {
    blocks.push({ role: 'headline', text: `${emoji}${topic}`.slice(0, 60) });
    blocks.push({ role: 'subline', text: factsText ?? 'Коротко о главном' });
    blocks.push({ role: 'cta', text: cta });
    text = blocks.map((block) => block.text).join(' | ');
  } else if (format === 'email') {
    blocks.push({ role: 'subject', text: `${emoji}${topic}` });
    blocks.push({ role: 'preheader', text: factsText ?? 'Коротко о главном' });
    blocks.push({ role: 'body', text: factsText ?? `Материал по теме «${topic}» — заполните из вашего источника.` });
    blocks.push({ role: 'cta', text: cta });
    text = blocks.map((block) => block.text).join('\n\n');
  } else {
    blocks.push({ role: 'hook', text: `${emoji}${topic}` });
    blocks.push({ role: 'body', text: factsText ?? `Пара коротких фактов о теме «${topic}» — добавьте из своего источника.` });
    blocks.push({ role: 'cta', text: cta });
    text = blocks.map((block) => block.text).join('\n\n');
  }

  return { blocks, text };
}

function applyStyle(draft, format, styleProfile) {
  const limit = Number.isFinite(styleProfile.maxLength) ? styleProfile.maxLength : null;
  const limited = limit ? truncateTo(draft.text, limit) : { text: draft.text, truncated: false };
  return {
    ...draft,
    text: limited.text,
    truncated: limited.truncated,
    limitRespected: limit ? limited.text.length <= limit : true,
    maxLength: limit,
    structure: draft.blocks,
    length: limited.text.length,
    format,
    style: {
      voice: styleProfile.voice ?? null,
      tone: styleProfile.tone ?? null,
      emoji: styleProfile.emoji ?? false,
      cta: styleProfile.cta ?? null,
      maxLength: limit,
    },
  };
}

function imageGenerator(context) {
  const ctx = context ?? {};
  if (typeof ctx.imageGenerator === 'function') return ctx.imageGenerator;
  if (typeof ctx.images?.generate === 'function') return ctx.images.generate.bind(ctx.images);
  if (typeof ctx.model?.generateImage === 'function') return ctx.model.generateImage.bind(ctx.model);
  return null;
}

export async function contentGeneration(input, context) {
  const topic = text(input.topic, 'topic', 100000);
  const legacyChannels = input.channels ?? [];
  const format = input.channel ?? null;
  const styleProfile = input.styleProfile ?? {};
  const count = Math.max(1, Math.min(50, Math.trunc(optionalNumber(input.count, 1))));
  const media = input.media ?? [];
  const facts = input.facts ?? [];
  const targets = legacyChannels.length
    ? legacyChannels.map((channel) => ({ channel, format: format ?? 'post' }))
    : Array.from({ length: count }, () => ({ channel: format ?? 'post', format: format ?? 'post' }));

  let items = [];
  let modelUsed = false;
  let modelError = null;

  if (input.template) {
    // Детерминированный шаблон — без модели.
    items = targets.map((target, index) => {
      const body = String(input.template).replaceAll('{topic}', topic);
      return applyStyle({ text: body, blocks: [{ role: 'body', text: body }] }, target.format, styleProfile);
    }).map((item, index) => ({ ...item, channel: targets[index].channel }));
  } else if (typeof context?.model?.complete === 'function') {
    try {
      const generated = await context.model.complete({
        system: 'Create factual marketing drafts. Never invent cases, discounts or performance claims. Return JSON.',
        prompt: JSON.stringify({ topic, channels: targets.map((target) => target.channel), format, tone: styleProfile.tone ?? input.tone ?? 'professional', voice: styleProfile.voice ?? null, cta: styleProfile.cta ?? null, maxLength: styleProfile.maxLength ?? null, facts }),
        schema: modelSchema({ items: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['channel', 'text'], properties: { channel: { type: 'string' }, text: { type: 'string', minLength: 1 }, media: { type: 'array', items: { type: 'string' } } } } } }),
      });
      modelUsed = true;
      items = generated.items.map((entry, index) => applyStyle({
        text: entry.text,
        blocks: [{ role: 'body', text: entry.text }],
        media: entry.media ?? [],
      }, targets[index]?.format ?? format ?? 'post', styleProfile)).map((item, index) => ({ ...item, channel: entry.channel ?? targets[index]?.channel ?? format ?? 'post' }));
    } catch (error) {
      modelError = error.message;
    }
  }

  if (!items.length) {
    // Модель недоступна или не ответила — детерминированный скелет без выдуманных фактов.
    items = targets.map((target) => applyStyle(buildDraft(target.format, topic, styleProfile, facts), target.format, styleProfile))
      .map((item, index) => ({ ...item, channel: targets[index].channel }));
  }

  // Баннеры: полное задание для дизайнера/генератора, без выдуманных картинок.
  const generator = imageGenerator(context);
  const banners = [];
  for (const entry of media) {
    const width = Number.isFinite(entry?.width) ? entry.width : 1200;
    const height = Number.isFinite(entry?.height) ? entry.height : 628;
    const prompt = entry?.prompt ?? `Рекламный баннер ${width}x${height} на тему «${topic}»: крупный заголовок, контрастный фон, минимум текста, без логотипов и лиц.`;
    const banner = {
      kind: entry?.kind ?? 'banner',
      width,
      height,
      aspectRatio: width && height ? round(width / height, 3) : null,
      textBlocks: [
        { role: 'headline', text: entry?.text ?? topic, maxChars: 60 },
        { role: 'subline', text: styleProfile.cta ?? 'Коротко о главном', maxChars: 90 },
      ],
      visualHierarchy: ['headline', 'subline', 'cta'],
      cta: styleProfile.cta ?? DEFAULT_CTA.banner,
      imagePrompt: prompt,
      imageGeneration: 'нужен генератор',
      image: null,
    };
    if (generator) {
      try {
        const produced = await generator({ prompt, width, height });
        if (produced) { banner.image = produced; banner.imageGeneration = 'сгенерировано'; }
      } catch {
        banner.imageGeneration = 'нужен генератор';
      }
    }
    banners.push(banner);
  }

  const effects = [];
  if (input.schedule) {
    for (const item of items) {
      effects.push({ type: 'content.schedule', integration: input.scheduleIntegration ?? input.integration ?? item.channel, payload: { ...item, publishAt: input.schedule }, consequential: true });
    }
  }
  for (const banner of banners.filter((entry) => entry.imageGeneration === 'нужен генератор')) {
    effects.push({ type: 'image.generate', integration: input.imageIntegration ?? 'image', payload: { prompt: banner.imagePrompt, width: banner.width, height: banner.height }, consequential: true });
  }

  const totalCharacters = items.reduce((sum, item) => sum + item.text.length, 0);
  const needs = [];
  if (!modelUsed && !input.template) needs.push('model');
  if (banners.some((entry) => entry.imageGeneration === 'нужен генератор')) needs.push('imageGenerator');

  return result({
    items,
    status: 'draft',
    reviewRequired: true,
    format,
    formatPlan: format ? FORMAT_PLANS[format] ?? null : null,
    styleProfile: { voice: styleProfile.voice ?? null, tone: styleProfile.tone ?? null, emoji: styleProfile.emoji ?? false, maxLength: styleProfile.maxLength ?? null, cta: styleProfile.cta ?? null },
    styleApplied: items.every((item) => item.limitRespected),
    batch: {
      requested: count,
      produced: items.length,
      totalCharacters,
      averageLength: items.length ? Math.round(totalCharacters / items.length) : 0,
      channels: [...new Set(items.map((item) => item.channel))],
      formats: [...new Set(items.map((item) => item.format))],
    },
    banners,
    imageGeneration: banners.length ? (banners.every((entry) => entry.imageGeneration === 'сгенерировано') ? 'сгенерировано' : 'нужен генератор') : null,
    modelUsed,
    modelError,
    needs,
  }, { effects, usage: { unit: 'post', quantity: items.length } });
}

/* ---------------- email-marketing (без изменений) ---------------- */

function renderTemplate(template, contact) {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => String(contact[key] ?? ''));
}
export function emailMarketing(input) {
  const contacts = array(input.contacts, 'contacts', 100000);
  const template = text(input.template, 'template', 500000);
  const segment = input.segment || {};
  const selected = contacts.filter((contact) => contact.consentAt && !contact.optedOutAt && (!segment.tag || (contact.tags || []).includes(segment.tag)) && /^[^\s]+@[^\s]+\.[^\s]+$/.test(contact.email));
  const excluded = contacts.length - selected.length;
  requireLimit(selected.length, 500);
  const messages = selected.map((contact) => ({ to: contact.email, subject: renderTemplate(input.subject || 'Сообщение', contact), text: renderTemplate(template, contact), unsubscribeRequired: true }));
  const effects = input.enqueue ? messages.map((message) => ({ type: 'email.send', integration: input.integration || 'smtp', payload: message, consequential: true, idempotencyKey: `email:${input.campaignId}:${message.to}` })) : [];
  return result({ selected: selected.length, excluded, messages, consentPolicy: 'consent required; opted out and invalid addresses excluded', status: input.enqueue ? 'awaiting_approval' : 'preview' }, { effects, usage: { unit: 'email', quantity: Math.max(1, messages.length) } });
}

function requireLimit(value, max) {
  if (value > max) throw Object.assign(new Error(`Batch exceeds ${max} recipients`), { status: 422, code: 'batch_limit' });
}

/* ---------------- presentation (без изменений) ---------------- */

export async function presentation(input) {
  const title = text(input.title, 'title', 500);
  const source = text(input.text, 'text', 1000000);
  const brand = input.brand || {};
  const paragraphs = source.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const slides = paragraphs.slice(0, 30).map((paragraph, index) => {
    const lines = paragraph.split('\n').map((x) => x.trim()).filter(Boolean);
    return { title: index === 0 ? title : lines[0].slice(0, 120), bullets: (index === 0 ? lines : lines.slice(1)).flatMap((line) => line.split(/(?<=[.!?])\s+/)).slice(0, 7) };
  });
  if (!slides.length) slides.push({ title, bullets: [] });
  const pptx = createPptx({ title, slides, brand });
  const html = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>${xml(title)}</title><style>body{font-family:Arial,sans-serif;background:#eef2fb;color:#202738}section{width:1120px;min-height:560px;margin:30px auto;padding:64px;background:white;border-top:12px solid #${String(brand.color || '4453E1').replace('#', '')}}h1{font-size:44px}li{font-size:28px;margin:20px 0}</style>${slides.map((slide) => `<section><h1>${xml(slide.title)}</h1><ul>${slide.bullets.map((b) => `<li>${xml(b)}</li>`).join('')}</ul></section>`).join('')}</html>`;
  return result({ title, slideCount: slides.length, slides, editable: true }, { artifacts: [{ kind: 'presentation.pptx', base64: pptx.toString('base64'), metadata: { filename: `${title.replace(/[^a-zA-Zа-яА-Я0-9_-]/giu, '_')}.pptx`, editable: true } }, { kind: 'presentation.html', content: html }], usage: { unit: 'presentation', quantity: 1 } });
}

/* ---------------- recruiting ---------------- */

const PROTECTED = /пол|женщин|мужчин|возраст|националь|религ|инвалид|беремен|семейн|дет[ейи]/i;
const FILLERS = ['эм', 'э', 'ну', 'как бы', 'типа', 'короче', 'в общем', 'то есть', 'как будто', 'вроде'];
const CONFIDENT = ['точно', 'гарантирую', 'обязательно', 'сделаю', 'готов', 'умею', 'уверен', 'внедрял', 'запустил'];
const UNCERTAIN = ['наверное', 'возможно', 'может быть', 'не уверен', 'кажется', 'примерно', 'если честно', 'не помню', 'сложно сказать'];
const HAPPY = ['рад', 'приятно', 'нравится', 'интересно', 'люблю', 'хорошо'];
const STRESSED = ['устал', 'тяжело', 'разочаров', 'злюсь', 'не нравится', 'стресс', 'выгоре', 'надоело'];
const SENIORITY_LEVEL = { junior: 'easy', intern: 'easy', middle: 'medium', mid: 'medium', senior: 'hard', lead: 'hard', head: 'hard' };

function vacancyCompetencies(vacancy) {
  const list = [];
  for (const entry of vacancy.skills ?? []) {
    if (typeof entry === 'string') list.push({ name: entry, level: null, mustHave: false });
    else if (entry?.name || entry?.skill) list.push({ name: entry.name ?? entry.skill, level: entry.level ?? null, mustHave: Boolean(entry.mustHave) });
  }
  for (const entry of vacancy.mustHave ?? []) {
    const name = typeof entry === 'string' ? entry : entry?.name ?? entry?.skill;
    if (name) list.push({ name, level: 'must_have', mustHave: true });
  }
  return list;
}

function buildInterviewQuestions(vacancy) {
  const difficulty = SENIORITY_LEVEL[String(vacancy.seniority ?? '').toLowerCase()] ?? 'medium';
  const competencies = vacancyCompetencies(vacancy);
  const questions = [];
  for (const [index, competency] of competencies.entries()) {
    questions.push({
      id: `q${index + 1}-applied`,
      competency: competency.name,
      level: competency.level === 'must_have' ? difficulty : competency.level ?? difficulty,
      type: 'applied',
      text: `Расскажите о задачах, где вы использовали ${competency.name}. Что делали лично вы и как измеряли результат?`,
      whatToListenFor: ['конкретная задача', 'личная роль', 'измеримый результат'],
    });
    questions.push({
      id: `q${index + 1}-case`,
      competency: competency.name,
      level: competency.level === 'must_have' ? difficulty : competency.level ?? difficulty,
      type: 'case',
      text: `Опишите, как бы вы подошли к новой задаче, требующей ${competency.name}. Что проверяете в первую очередь?`,
      whatToListenFor: ['порядок шагов', 'критерии качества', 'риски'],
    });
  }
  return { difficulty, competencies: competencies.map((competency) => competency.name), questions };
}

// Анализ речи: темп, паузы, слова-паразиты, уверенность, эмоции, доля полезных ответов.
function analyzeSpeech(transcript, competencies) {
  const raw = Array.isArray(transcript)
    ? transcript
    : (typeof transcript === 'string' && transcript.trim() ? [{ role: 'candidate', text: transcript }] : []);
  const segments = raw.map((item, index) => {
    const text = String(item?.text ?? '').trim();
    const wordCount = words(text).length;
    const start = toTimestamp(item?.at ?? item?.startedAt ?? item?.timestamp);
    const duration = Number.isFinite(item?.durationSeconds) ? item.durationSeconds : (Number.isFinite(item?.seconds) ? item.seconds : null);
    return { index, role: String(item?.role ?? 'candidate'), text, wordCount, start, duration };
  });

  const timed = segments.map((segment, index) => {
    const next = segments[index + 1];
    const explicit = Number.isFinite(segment.duration);
    const derived = !explicit && segment.start !== null && next?.start != null ? (next.start - segment.start) / 1000 : null;
    const seconds = explicit ? segment.duration : derived;
    const wpm = seconds && seconds > 0 ? round(segment.wordCount / (seconds / 60), 1) : null;
    return {
      index: segment.index,
      role: segment.role,
      words: segment.wordCount,
      seconds: seconds === null ? null : round(seconds, 1),
      wpm,
      secondsSource: explicit ? 'explicit' : derived === null ? null : 'next_turn',
    };
  });

  // Пауза — интервал между концом предыдущей реплики и началом следующей.
  const pauses = [];
  for (let index = 1; index < segments.length; index += 1) {
    const previous = segments[index - 1], current = segments[index];
    if (previous.start === null || current.start === null) continue;
    if (!Number.isFinite(previous.duration)) continue;
    const gap = (current.start - (previous.start + previous.duration * 1000)) / 1000;
    if (gap >= 2) pauses.push({ afterSegment: previous.index, seconds: round(gap, 1) });
  }

  const candidateText = segments.filter((segment) => segment.role !== 'interviewer').map((segment) => segment.text).join(' ');
  const wordList = words(candidateText);
  const fillerHits = [];
  let fillerCount = 0;
  for (const filler of FILLERS) {
    const pattern = new RegExp('(?<![\\p{L}])' + filler.replace(/ /g, '\\s+') + '(?![\\p{L}])', 'giu');
    const matches = candidateText.match(pattern) ?? [];
    if (matches.length) { fillerCount += matches.length; fillerHits.push({ word: filler, count: matches.length }); }
  }
  const lowerCandidate = candidateText.toLowerCase();
  const confidentHits = CONFIDENT.filter((marker) => lowerCandidate.includes(marker));
  const uncertainHits = UNCERTAIN.filter((marker) => lowerCandidate.includes(marker));
  const happyHits = HAPPY.filter((marker) => lowerCandidate.includes(marker));
  const stressedHits = STRESSED.filter((marker) => lowerCandidate.includes(marker));
  const confidenceScore = confidentHits.length - uncertainHits.length;
  const emotionScore = happyHits.length - stressedHits.length;

  const answers = segments.filter((segment) => segment.role !== 'interviewer');
  const useful = answers.filter((segment) => {
    if (segment.wordCount < 8) return false;
    if (!competencies.length) return true;
    const lower = segment.text.toLowerCase();
    return competencies.some((competency) => lower.includes(String(competency).toLowerCase()));
  });
  const knownWpm = timed.filter((entry) => entry.wpm !== null);

  const findings = [];
  if (fillerCount) findings.push(`Слова-паразиты: ${fillerCount} (${wordList.length ? round((fillerCount / wordList.length) * 100, 1) : 0}% слов).`);
  if (pauses.length) findings.push(`Длинных пауз (более 2 с): ${pauses.length}.`);
  if (confidenceScore < 0) findings.push('Лексика неуверенная: ' + uncertainHits.join(', '));
  if (confidenceScore > 0) findings.push('Лексика уверенная: ' + confidentHits.join(', '));
  if (emotionScore < 0) findings.push('Негативный эмоциональный фон: ' + stressedHits.join(', '));
  if (emotionScore > 0) findings.push('Позитивный эмоциональный фон: ' + happyHits.join(', '));

  return {
    segmentCount: segments.length,
    totalWords: wordList.length,
    wpm: timed,
    averageWpm: knownWpm.length ? round(mean(knownWpm.map((entry) => entry.wpm)), 1) : null,
    timingAvailable: knownWpm.length > 0,
    pauses,
    fillerWords: { count: fillerCount, perHundredWords: wordList.length ? round((fillerCount / wordList.length) * 100, 1) : 0, top: fillerHits.sort((a, b) => b.count - a.count) },
    confidence: { score: confidenceScore, signals: { confident: confidentHits, uncertain: uncertainHits } },
    emotionalTone: { label: emotionScore > 0 ? 'positive' : emotionScore < 0 ? 'negative' : 'neutral', score: emotionScore, signals: { positive: happyHits, negative: stressedHits } },
    usefulAnswerShare: answers.length ? round(useful.length / answers.length, 3) : null,
    usefulAnswerDefinition: 'ответ кандидата от 8 слов, содержащий компетенцию из вакансии',
    findings,
    conclusion: findings.length ? findings.join(' ') : 'Явных сигналов по речи не обнаружено — данных мало.',
    humanReviewRequired: true,
  };
}

// Ответ новичку: по данным онбординга либо честно "уточните у HR".
function onboardingAnswer(question, data) {
  const lower = question.toLowerCase();
  if (/документ|справк|полис|принести/.test(lower)) {
    const missing = data.missingDocuments;
    return {
      text: missing.length
        ? `Принесите, пожалуйста: ${missing.join(', ')}. Статус остальных документов — в чек-листе онбординга.`
        : 'Все документы по чек-листу уже получены.',
      resolved: true,
    };
  }
  if (/когда|начал|начин|старт|первый день|выход/.test(lower)) {
    return data.startAt
      ? { text: `Начало работы — ${data.startAt}.`, resolved: true }
      : { text: 'Дата начала в данных онбординга не указана — уточните у руководителя.', resolved: false };
  }
  if (/доступ|систем|аккаунт|парол|вход в/.test(lower)) return { text: 'Данных о выданных доступах в системе нет — уточните у наставника или IT.', resolved: false };
  if (/оборудован|техник|рабочее мест|ноутбук/.test(lower)) return { text: 'Информации об оборудовании нет — уточните у наставника.', resolved: false };
  if (/график|расписан|время работы/.test(lower)) return { text: 'График в данных не указан — уточните у руководителя.', resolved: false };
  if (/зарплат|оклад|вознагражд|преми/.test(lower)) return { text: 'Условия оплаты в данных не указаны — уточните у HR.', resolved: false };
  if (/задач|обязанност|должност|роль/.test(lower)) {
    return data.role
      ? { text: `Роль: ${data.role}. Подробное описание задач в данных нет — уточните у руководителя.`, resolved: false }
      : { text: 'Роль в данных не указана — уточните у руководителя.', resolved: false };
  }
  return { text: 'Ответа в данных онбординга нет — уточните у HR или наставника.', resolved: false };
}

export function recruiting(input) {
  const requirements = input.requirements ?? [];
  const resumes = array(input.resumes, 'resumes', 10000);
  const vacancy = input.vacancy ?? {};
  const interview = input.interview ?? {};
  const onboarding = input.onboarding ?? {};

  // Навыки: требования из входа + компетенции вакансии.
  const specs = [];
  const pushSpec = (skill, weight, mustHave) => {
    if (!skill) return;
    const name = String(skill).trim();
    if (!name) return;
    const existing = specs.find((spec) => spec.skill.toLowerCase() === name.toLowerCase());
    if (existing) { existing.weight = Math.max(existing.weight, weight); existing.mustHave = existing.mustHave || mustHave; return; }
    specs.push({ skill: name, weight, mustHave });
  };
  for (const requirement of requirements) pushSpec(requirement?.skill, requirement?.weight || 1, Boolean(requirement?.mustHave));
  for (const entry of vacancy.skills ?? []) pushSpec(typeof entry === 'string' ? entry : entry?.name ?? entry?.skill, typeof entry === 'object' && entry?.weight ? entry.weight : 1, Boolean(typeof entry === 'object' && entry?.mustHave));
  for (const entry of vacancy.mustHave ?? []) pushSpec(typeof entry === 'string' ? entry : entry?.name ?? entry?.skill, 1, true);

  const totalWeight = specs.reduce((sum, spec) => sum + (spec.weight || 1), 0);
  const candidates = resumes.map((resume, index) => {
    const source = text(resume.text, `resumes[${index}].text`, 1000000);
    const lower = source.toLowerCase();
    const skills = specs.map((spec) => ({ skill: spec.skill, matched: lower.includes(spec.skill.toLowerCase()), weight: spec.weight || 1, mustHave: spec.mustHave }));
    const score = Math.round(100 * skills.filter((s) => s.matched).reduce((sum, s) => sum + s.weight, 0) / Math.max(totalWeight, 1));
    const protectedAttributesFound = PROTECTED.test(source);
    const reasons = skills.map((skill) => ({
      criterion: skill.skill,
      status: skill.matched ? 'matched' : 'missing',
      weight: skill.weight,
      mustHave: skill.mustHave,
      detail: skill.matched
        ? `Признак «${skill.skill}» найден в резюме.`
        : `Признак «${skill.skill}» в резюме не найден — уточнить на интервью.`,
    }));
    const matchedMustHave = skills.filter((skill) => skill.matched && skill.mustHave).map((skill) => skill.skill);
    const missingMustHave = skills.filter((skill) => !skill.matched && skill.mustHave).map((skill) => skill.skill);
    return {
      id: resume.id ?? index,
      score,
      matched: skills.filter((s) => s.matched).map((s) => s.skill),
      missing: skills.filter((s) => !s.matched).map((s) => s.skill),
      interviewQuestions: skills.filter((s) => !s.matched).map((s) => `Уточните опыт работы с ${s.skill}.`),
      protectedAttributesExcludedFromScore: protectedAttributesFound,
      decision: 'ranked_for_human_review',
      reasons,
      mustHave: { matched: matchedMustHave, missing: missingMustHave },
      fit: score >= 75 ? 'strong' : score >= 40 ? 'partial' : 'weak',
    };
  }).sort((a, b) => b.score - a.score);

  const plan = buildInterviewQuestions(vacancy);
  const speech = interview.transcript ? analyzeSpeech(interview.transcript, plan.competencies) : null;

  // Онбординг: чек-лист документов, ответы новичку, план первой недели.
  const docs = onboarding.docs ?? [];
  const checklist = docs.map((doc) => {
    if (typeof doc === 'string') return { document: doc, required: true, status: 'todo', source: 'onboarding.docs' };
    const received = Boolean(doc?.provided) || doc?.status === 'received' || doc?.status === 'получен';
    return { document: doc?.name ?? doc?.title ?? doc?.type ?? 'документ', required: doc?.required !== false, status: received ? 'received' : 'todo', source: 'onboarding.docs' };
  });
  const missingDocuments = checklist.filter((row) => row.required && row.status !== 'received').map((row) => row.document);
  const questions = onboarding.questions ?? [];
  const answers = questions.map((entry) => {
    const question = typeof entry === 'string' ? entry : entry?.question ?? '';
    const reply = onboardingAnswer(question, { missingDocuments, startAt: onboarding.startAt ?? null, role: onboarding.role ?? vacancy.title ?? null });
    return { question, answer: reply.text, resolved: reply.resolved };
  });
  const dayOne = [
    'Прийти к согласованному времени и оформить рабочее место.',
    'Сдать и проверить документы по чек-листу.',
    'Получить доступы к рабочим системам.',
    'Получить регламент и план первой недели.',
    'Назначить встречу с наставником и обсудить задачи.',
  ];
  const weekOne = [
    'Пройти вводный модуль по продукту и регламентам.',
    'Выполнить первое учебное задание.',
    'Разобрать задачи недели с наставником.',
    'Провести недельную сверку с руководителем.',
    'Согласовать план второго месяца.',
  ];

  return result({
    candidates,
    protectedCriteriaUsed: false,
    humanReviewRequired: true,
    vacancy: { title: vacancy.title ?? null, seniority: vacancy.seniority ?? null, mustHave: vacancy.mustHave ?? [] },
    interviewPlan: {
      difficulty: plan.difficulty,
      competencies: plan.competencies,
      questions: plan.questions,
      candidateQuestions: candidates.map((candidate) => ({ id: candidate.id, focus: candidate.missing })),
    },
    speech,
    onboarding: {
      role: onboarding.role ?? vacancy.title ?? null,
      startAt: onboarding.startAt ?? null,
      checklist,
      missingDocuments,
      answers,
      unresolvedQuestions: answers.filter((entry) => !entry.resolved).map((entry) => entry.question),
      dayOne: { items: dayOne, template: true },
      weekOne: { items: weekOne, template: true },
    },
    needs: Array.isArray(onboarding.docs) ? [] : ['onboarding_data'],
  }, { usage: { unit: 'resume', quantity: Math.max(1, resumes.length) } });
}

/* ---------------- tutoring ---------------- */

const LEVEL_TEST_PLAN = {
  basic: { multipleChoice: 3, short: 3, extended: 1 },
  middle: { multipleChoice: 3, short: 2, extended: 2 },
  advanced: { multipleChoice: 2, short: 2, extended: 3 },
};
const STOP_WORDS = new Set(['это', 'как', 'для', 'что', 'при', 'или', 'если', 'так', 'все', 'котор', 'также', 'очень', 'более', 'менее', 'тема', 'вопрос']);

function splitSentences(material) {
  return String(material ?? '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 15);
}

function keyTerms(sentence) {
  return words(sentence.toLowerCase())
    .map((word) => word.replace(/[^\p{L}\p{N}-]/gu, ''))
    .filter((word) => word.length >= 4 && !STOP_WORDS.has(word));
}

function buildTest(topic, level, material) {
  const plan = LEVEL_TEST_PLAN[level] ?? LEVEL_TEST_PLAN.middle;
  const sentences = splitSentences(material);
  const pool = [...new Set(sentences.flatMap(keyTerms))];
  const questions = [];
  let index = 0;

  for (const sentence of sentences) {
    if (questions.length >= plan.multipleChoice) break;
    const terms = keyTerms(sentence);
    if (!terms.length) continue;
    const answer = [...terms].sort((a, b) => b.length - a.length)[0];
    const distractors = pool.filter((term) => term !== answer).slice(0, 3);
    if (!distractors.length) continue;
    index += 1;
    questions.push({
      id: `mcq-${index}`,
      type: 'multiple_choice',
      level: level ?? 'middle',
      text: `Какое слово продолжает утверждение по теме «${topic || '—'}»?`,
      context: sentence,
      options: [answer, ...distractors],
      correctAnswer: answer,
      criteria: ['выбран верный термин из материала'],
      requiresTeacherCheck: false,
    });
  }

  for (const sentence of sentences) {
    if (questions.length >= plan.multipleChoice + plan.short) break;
    const terms = keyTerms(sentence);
    if (!terms.length) continue;
    index += 1;
    questions.push({
      id: `short-${index}`,
      type: 'short',
      level: level ?? 'middle',
      text: `Кратко объясните своими словами, что такое «${terms[0]}» в теме «${topic || '—'}».`,
      options: null,
      correctAnswer: null,
      criteria: ['раскрывает суть термина', 'пример из контекста темы'],
      referenceAnswer: sentence,
      requiresTeacherCheck: false,
    });
  }

  for (let number = 0; number < plan.extended; number += 1) {
    index += 1;
    const levelHint = level === 'advanced'
      ? 'Разберите, когда подход перестаёт работать и что выбрать вместо него.'
      : level === 'basic'
        ? 'Приведите простой пример и объясните его своими словами.'
        : 'Приведите пример и оцените результат.';
    questions.push({
      id: `ext-${index}`,
      type: 'extended',
      level: level ?? 'middle',
      text: `Развёрнутый ответ по теме «${topic || '—'}»: ${levelHint}`,
      options: null,
      correctAnswer: null,
      criteria: ['полнота раскрытия', 'корректность', 'пример', 'структура ответа'],
      referenceAnswer: sentences[number] ?? null,
      requiresTeacherCheck: !sentences.length,
    });
  }

  return {
    topic: topic ?? null,
    level: level ?? null,
    plan,
    questions,
    questionCount: questions.length,
    materialRequired: !sentences.length,
    needsMaterial: !sentences.length,
  };
}

// Проверка по критериям: балл, разбор по пунктам, обратная связь по каждому критерию.
function evaluateAgainstCriteria(candidateText, criteria) {
  const lower = String(candidateText ?? '').toLowerCase();
  const rows = criteria.map((criterion) => {
    const keywords = (criterion.keywords ?? []).filter(Boolean);
    const matched = keywords.filter((keyword) => lower.includes(String(keyword).toLowerCase()));
    const missed = keywords.filter((keyword) => !lower.includes(String(keyword).toLowerCase()));
    const maxPoints = criterion.points || 1;
    const points = Math.round(maxPoints * matched.length / Math.max(keywords.length, 1));
    return {
      criterion: criterion.name,
      points,
      maxPoints,
      matched,
      missed,
      feedback: matched.length
        ? (missed.length ? `Зафиксированы элементы ответа (${matched.join(', ')}); не раскрыто: ${missed.join(', ')}.` : 'Зафиксированы все ожидаемые элементы ответа.')
        : 'Требуется дополнить ответ по критерию.',
    };
  });
  const score = rows.reduce((sum, row) => sum + row.points, 0);
  const maximum = rows.reduce((sum, row) => sum + row.maxPoints, 0);
  return { criteria: rows, score, maximum, ratio: maximum ? score / maximum : 0 };
}

function nextStepFor(ratio, topic) {
  if (ratio >= 0.9) return { action: 'advance', nextTopic: null, reason: 'В данных нет последовательности тем — следующую тему назначает преподаватель.', practice: ['закрепить на своём примере'] };
  if (ratio >= 0.7) return { action: 'consolidate', nextTopic: topic ? `${topic} — закрепление на практике` : null, reason: 'Базовый уровень пройден, нужна практика.', practice: ['разобрать 2 задачи по теме', 'повторить слабые критерии'] };
  return { action: 'repeat', nextTopic: topic ? `${topic} — повторение базового блока` : null, reason: 'Есть незакрытые критерии — вернуться к основам.', practice: ['разобрать пример по каждому критерию', 'пройти блок заново на коротких заданиях'] };
}

export function tutoring(input) {
  const rubric = input.rubric ?? [];
  const answers = input.answers ?? [];
  const topic = input.topic ?? '';
  const level = input.level ?? null;
  const material = input.material ?? '';
  const essay = input.essay ?? '';

  // Если рубрики нет — выводим критерии из материала (иначе оценивать нечего).
  const effectiveRubric = rubric.length
    ? rubric
    : splitSentences(material).map((sentence, index) => {
      const terms = keyTerms(sentence).slice(0, 3);
      return { name: `Критерий ${index + 1}`, keywords: terms.length ? terms : [sentence.slice(0, 20)], points: 1 };
    });

  const evaluations = answers.map((answer) => {
    const answerText = answer.text ?? answer.answer ?? '';
    const checked = evaluateAgainstCriteria(answerText, effectiveRubric);
    const criteria = checked.criteria.map((row) => ({
      ...row,
      hint: row.missed.length ? `Подсказка: обратите внимание на ${row.missed.join(', ')}.` : null,
    }));
    const step = nextStepFor(checked.ratio, topic);
    return {
      learnerId: answer.learnerId,
      score: checked.score,
      maximum: checked.maximum,
      ratio: checked.ratio,
      criteria,
      nextTrack: checked.maximum && checked.score / checked.maximum < 0.7 ? 'foundations_and_additional_practice' : 'advanced_practice',
      humanReviewRequired: true,
      nextStep: step,
      breakdown: criteria.map((row) => `${row.criterion}: ${row.points}/${row.maxPoints}`),
    };
  });

  const essayEvaluation = essay
    ? (() => {
      const checked = evaluateAgainstCriteria(essay, effectiveRubric);
      const step = nextStepFor(checked.ratio, topic);
      return {
        score: checked.score,
        maximum: checked.maximum,
        ratio: checked.ratio,
        criteria: checked.criteria,
        feedback: checked.ratio >= 0.7 ? 'Эссе раскрывает тему — доработайте слабые критерии.' : 'Эссе пока не раскрывает тему — вернитесь к разбору критериев.',
        nextStep: step,
        humanReviewRequired: true,
      };
    })()
    : null;

  const test = topic || material ? buildTest(topic, level, material) : null;
  const averageRatio = evaluations.length ? round(mean(evaluations.map((row) => row.ratio)), 3) : (essayEvaluation ? essayEvaluation.ratio : null);
  const overallStep = nextStepFor(averageRatio ?? 0, topic);

  // Интерактивный тьютор: следующий вопрос по результату, подсказки, план занятий.
  const weakest = evaluations.length
    ? [...evaluations.flatMap((row) => row.criteria)].sort((a, b) => a.points / a.maxPoints - b.points / b.maxPoints)[0]
    : null;
  const nextQuestion = weakest
    ? {
      id: 'next',
      type: 'short',
      level: level ?? 'middle',
      text: `Разберите на примере критерий «${weakest.criterion}», который пока не закрыт.`,
      criteria: [weakest.criterion],
      basedOn: 'критерий с наименьшим баллом',
    }
    : test?.questions?.[0]
      ? { ...test.questions[0], basedOn: 'старт темы' }
      : null;
  const hints = nextQuestion
    ? [
      `Вернитесь к материалу по теме «${topic || '—'}» и найдите факт, который отвечает на вопрос.`,
      'Сформулируйте ответ по шагам: определение → пример → вывод.',
      'Проверьте ответ по критериям: ' + (nextQuestion.criteria ?? []).join(', '),
    ]
    : [];

  const plan = {
    sessions: [
      { order: 1, focus: `Теория: ${topic || 'тема'}`, minutes: 30, source: 'test.questions' },
      { order: 2, focus: weakest ? `Практика: ${weakest.criterion}` : 'Практика по теме', minutes: 40, source: 'evaluation' },
      { order: 3, focus: 'Разбор ошибок по критериям', minutes: 30, source: 'evaluation' },
      { order: 4, focus: 'Контрольный тест', minutes: 25, source: 'test' },
    ],
    adaptation: {
      level: level ?? null,
      basedOn: averageRatio === null ? 'нет проверенных ответов' : `средний результат ${Math.round(averageRatio * 100)}%`,
      weakestCriteria: weakest ? [weakest.criterion] : [],
      nextTopic: overallStep.nextTopic,
      action: overallStep.action,
    },
  };

  const needs = [];
  if (test?.needsMaterial) needs.push('material');

  return result({
    evaluations,
    status: 'draft_feedback',
    test,
    essayEvaluation,
    nextStep: overallStep,
    tutor: { nextQuestion, hints, plan },
    needs,
  }, { usage: { unit: 'assignment', quantity: Math.max(1, answers.length) } });
}

/* ---------------- clinic ---------------- */

const CLINIC_CHANNELS = ['site', 'telegram', 'phone'];
const CARD_FIELDS = [
  { key: 'name', label: 'ФИО', aliases: ['name', 'ФИО', 'имя', 'пациент', 'patientName'] },
  { key: 'age', label: 'Возраст', aliases: ['age', 'возраст'] },
  { key: 'sex', label: 'Пол', aliases: ['sex', 'пол'] },
  { key: 'complaints', label: 'Жалобы', aliases: ['symptoms', 'complaints', 'жалобы'] },
  { key: 'anamnesis', label: 'Анамнез', aliases: ['history', 'anamnesis', 'анамнез'] },
  { key: 'allergies', label: 'Аллергии', aliases: ['allergies', 'аллергии'] },
  { key: 'meds', label: 'Препараты', aliases: ['meds', 'medications', 'препараты', 'лекарства'] },
  { key: 'chronic', label: 'Хронические заболевания', aliases: ['chronic', 'chronicDiseases', 'хронические'] },
];
const DEFAULT_PROTOCOL_FIELDS = [
  { key: 'complaints', label: 'Жалобы' },
  { key: 'anamnesis', label: 'Анамнез' },
  { key: 'allergies', label: 'Аллергии' },
  { key: 'meds', label: 'Препараты' },
  { key: 'examination', label: 'Объективный статус' },
  { key: 'diagnosis', label: 'Диагноз' },
  { key: 'recommendations', label: 'Рекомендации' },
];

function pickField(source, aliases) {
  for (const alias of aliases) {
    const value = source?.[alias];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) return value.length ? value.join(', ') : '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }
  return '';
}

function normalizeProtocolTemplate(protocol) {
  const template = protocol?.template;
  if (Array.isArray(template)) {
    return template.map((entry) => typeof entry === 'string'
      ? { key: entry, label: entry }
      : { key: entry?.key ?? entry?.name ?? entry?.label ?? 'поле', label: entry?.label ?? entry?.name ?? entry?.key ?? 'поле', type: entry?.type ?? 'text' });
  }
  if (typeof template === 'string' && template.trim()) {
    const keys = [...template.matchAll(/\{\{\s*([^}]{1,60}?)\s*\}\}/g)].map((match) => match[1]);
    if (keys.length) return keys.map((key) => ({ key, label: key, type: 'text' }));
  }
  if (Array.isArray(protocol?.fields) && protocol.fields.length) {
    return protocol.fields.map((entry) => typeof entry === 'string'
      ? { key: entry, label: entry }
      : { key: entry?.key ?? entry?.name ?? entry?.label ?? 'поле', label: entry?.label ?? entry?.name ?? entry?.key ?? 'поле', type: entry?.type ?? 'text' });
  }
  return DEFAULT_PROTOCOL_FIELDS.map((field) => ({ ...field, type: 'text' }));
}

function protocolValue(key, label, card) {
  const alias = String(key ?? '').toLowerCase();
  const byKey = card.fields.find((field) => field.key === alias || field.label.toLowerCase() === alias);
  if (byKey) return byKey.value;
  const byLabel = CARD_FIELDS.find((field) => field.aliases.includes(alias) || field.label.toLowerCase() === alias);
  if (byLabel) return card.fields.find((field) => field.key === byLabel.key)?.value ?? '';
  return '';
}

function buildMedicalCard(patient) {
  const fields = CARD_FIELDS.map((field) => {
    const value = pickField(patient, field.aliases);
    return { key: field.key, label: field.label, value, status: value ? 'filled' : 'not_filled' };
  });
  const filled = fields.filter((field) => field.status === 'filled').length;
  return {
    fields,
    filled,
    total: fields.length,
    filledPercent: fields.length ? Math.round((filled / fields.length) * 100) : 0,
    missing: fields.filter((field) => field.status !== 'filled').map((field) => field.label),
    note: 'Незаполненные поля остаются незаполненными — домыслы не добавляются.',
  };
}

function buildProtocol(protocol, card) {
  const template = normalizeProtocolTemplate(protocol);
  const fields = template.map((field) => {
    const value = protocolValue(field.key, field.label, card);
    return { key: field.key, label: field.label, value: value || 'не заполнено', status: value ? 'filled' : 'not_filled' };
  });
  const filledCount = fields.filter((field) => field.status === 'filled').length;
  const draft = ['ПРОТОКОЛ ОСМОТРА', ...fields.map((field) => `${field.label}: ${field.value}`)].join('\n');
  return {
    template,
    fields,
    filledCount,
    totalCount: fields.length,
    completionPercent: fields.length ? Math.round((filledCount / fields.length) * 100) : 0,
    draft,
    diagnosisField: 'заполняет врач',
    diagnosisHintUsed: false,
  };
}

const IMAGE_SCHEMA = modelSchema({
  observations: { type: 'array', maxItems: 50, items: { type: 'object', additionalProperties: false, required: ['finding'], properties: { finding: { type: 'string', minLength: 1 }, area: { type: 'string' }, confidence: { type: 'number', minimum: 0, maximum: 1 } } } },
  quality: { enum: ['good', 'limited', 'unusable'] },
  summary: { type: 'string', minLength: 1 },
});

function normalizeImage(raw) {
  let value = null;
  if (typeof raw === 'string') value = raw;
  else if (raw && typeof raw === 'object') value = raw.base64 ?? raw.data ?? raw.content ?? raw.image ?? null;
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
  if (cleaned.length > 64 && /^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return cleaned;
  return null;
}

// Только описание наблюдаемого: без диагноза и медицинских советов.
async function analyzeClinicImage(rawImage, context) {
  const base64 = normalizeImage(rawImage);
  if (!base64) {
    return { status: 'invalid_image', observations: [], summary: 'Изображение нечитаемо — нужен файл PNG или JPEG.', quality: 'unusable', diagnosis: null, medicalAdviceProvided: false, requiresSpecialistReview: true };
  }
  const model = context?.model;
  if (!model || typeof model.complete !== 'function') {
    return { status: 'model_unavailable', observations: [], summary: 'Нужна локальная VLM для предварительного описания снимка.', quality: 'good', diagnosis: null, medicalAdviceProvided: false, requiresSpecialistReview: true };
  }
  try {
    const analysis = await model.complete({
      system: 'Describe only what is visible in the medical image. Never give a diagnosis, never give medical advice, never name a condition. Return strict JSON.',
      prompt: JSON.stringify({ task: 'preliminary_observation', scope: 'только наблюдаемое, без диагноза' }),
      images: [base64],
      vision: true,
      schema: IMAGE_SCHEMA,
    });
    return {
      status: 'ok',
      observations: analysis.observations ?? [],
      quality: analysis.quality ?? 'good',
      summary: analysis.summary ?? '',
      diagnosis: null,
      medicalAdviceProvided: false,
      requiresSpecialistReview: true,
    };
  } catch (error) {
    return { status: 'model_unavailable', observations: [], summary: 'Локальная модель недоступна: ' + error.message, quality: 'good', diagnosis: null, medicalAdviceProvided: false, requiresSpecialistReview: true };
  }
}

export function clinic(input, context) {
  const patient = input.patient ?? {};
  const slots = input.slots ?? [];
  const protocol = input.protocol ?? {};
  const rawChannel = String(input.channel ?? '').trim().toLowerCase();
  const channel = CLINIC_CHANNELS.includes(rawChannel) ? rawChannel : null;
  const request = input.request ?? [patient.symptoms, patient.complaints, patient.reason].filter(Boolean).join('; ');

  if (/сильн\w*\s+бол|кровотеч|не\s+могу\s+дышать|без\s+сознан|судорог|инсульт|инфаркт/i.test(String(request))) {
    return result({
      triage: 'emergency',
      reply: 'При угрожающих жизни симптомах немедленно обратитесь в экстренную службу. Запись к врачу не заменяет неотложную помощь.',
      diagnosis: null,
      medicalAdviceProvided: false,
      bookingChannel: channel ?? 'site',
      supportedChannels: CLINIC_CHANNELS,
      needs: [],
    }, { usage: { unit: 'request', quantity: 1 } });
  }

  const availableSlots = (Array.isArray(slots) ? slots : []).filter((slot) => slot && slotAt(slot) && slot.available !== false);
  const specialty = input.specialty ?? input.specialist ?? availableSlots.find((slot) => String(slotSpecialist(slot) ?? '') && String(request).toLowerCase().includes(String(slotSpecialist(slot)).toLowerCase()))?.specialty ?? null;
  const slot = availableSlots.find((candidate) => (!specialty || slotSpecialist(candidate) === specialty) && (!input.preferredAt || slotAt(candidate) === input.preferredAt));
  const at = slot ? slotAt(slot) : null;
  const reply = slot
    ? `Нашёл свободное время: ${at}. Подтвердите запись.`
    : 'Свободного времени по заданным параметрам нет; уточните другую дату или специалиста.';
  const card = buildMedicalCard(patient);
  const protocolDraft = buildProtocol(protocol, card);
  const effects = [];
  if (slot) {
    effects.push({
      type: 'clinic.book',
      integration: input.integration ?? 'mis',
      payload: { slotId: slot.id ?? null, patientReference: input.patientReference ?? patient.name ?? null, request, channel },
      consequential: true,
    });
    // Напоминание о приёме — отдельным эффектом.
    const reminderDate = at ? new Date(Date.parse(at) - (optionalNumber(input.reminderOffsetHours, 24) * 3600 * 1000)).toISOString() : null;
    if (reminderDate) {
      effects.push({
        type: 'clinic.reminder',
        integration: input.integration ?? 'mis',
        payload: {
          date: reminderDate,
          type: 'appointment',
          text: `Напоминание о приёме ${at}${slotSpecialist(slot) ? ` у ${slotSpecialist(slot)}` : ''}.`,
          patientReference: input.patientReference ?? patient.name ?? null,
          slotId: slot.id ?? null,
        },
        consequential: true,
      });
    }
  }

  const needs = [];
  if (rawChannel && !channel) needs.push('channel_adapter');

  const output = {
    triage: 'administrative',
    reply,
    selectedSlot: slot ?? null,
    diagnosis: null,
    medicalAdviceProvided: false,
    bookingChannel: channel ?? 'site',
    supportedChannels: CLINIC_CHANNELS,
    channelSupported: channel !== null,
    medicalCard: card,
    protocol: protocolDraft,
    reminders: effects.filter((effect) => effect.type === 'clinic.reminder').map((effect) => effect.payload),
    humanReviewRequired: true,
    needs,
  };

  // Снимок требует VLM: тогда ответ — промис (await работает в обоих случаях).
  if (input.image) {
    return analyzeClinicImage(input.image, context).then((imageAnalysis) => {
      const imageNeeds = imageAnalysis.status === 'ok' ? [] : imageAnalysis.status === 'invalid_image' ? ['imageFile'] : ['visionModel'];
      return result({ ...output, imageAnalysis, needs: [...needs, ...imageNeeds] }, { effects, usage: { unit: 'request', quantity: 1 } });
    });
  }
  return result(output, { effects, usage: { unit: 'request', quantity: 1 } });
}
