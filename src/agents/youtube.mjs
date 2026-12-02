/* Агент «Ответы на комментарии YouTube».
   Конвейер: опрос -> классификация -> стоп-лист -> база знаний -> черновик ->
   режим (наблюдение/черновик/автоответ/пауза) -> публикация или согласование ->
   лид в файл и уведомление -> метрики.

   Правила, которые нельзя нарушать:
   - нет подтверждённого источника — ответ не отправляется, вопрос уходит человеку;
   - негатив и жалобы не обрабатываются автоматически;
   - один ответ в ветке, пока зритель не написал снова;
   - не больше N ответов в час и никаких одинаковых шаблонов. */
import { canonicalJson, id, nowIso, sha256 } from '../util.mjs';
import { result } from './helpers.mjs';
import { classifyComment, classifyPrompt, CLASSIFY_SCHEMA, LEAD_TYPES } from '../youtube/classify.mjs';
import { checkStopList } from '../youtube/stoplist.mjs';
import { writeReply, DEFAULT_STYLE } from '../youtube/writer.mjs';
import { appendLead, commentUrl } from '../youtube/leads.mjs';
import { searchKnowledge, loadKnowledge } from '../youtube/knowledge.mjs';
import { deliverNow, draftKeyboard, leadKeyboard } from '../youtube/effects.mjs';
import { resolveVideos, isDue, fetchNewComments } from '../youtube/poller.mjs';
import { QuotaLedger } from '../youtube/quota.mjs';
import { MODE_LABELS } from '../youtube/settings.mjs';

const REPLY_TYPES = ['question_price', 'question_service'];

/** Метрика агента: попадает в отчёт и в историю ядра. */
function recordMetric(store, tenantId, name, value, evidence = {}) {
  store.run(
    'INSERT INTO metrics(id,tenant_id,installation_id,agent_slug,name,value,evidence_json,observed_at) VALUES (?,?,?,?,?,?,?,?)',
    id('metric'), tenantId, null, 'youtube-comments', name, value, canonicalJson(evidence), nowIso(),
  );
}

/** Загрузка базы знаний из папки установки: один раз, пока файлы не менялись. */
function ensureKnowledge({ context, service, state, tenantId }) {
  const { store, knowledge } = context;
  const folder = service.config.youtube?.knowledgeDir || '';
  const fingerprint = sha256(folder + '|' + (service.config.youtube?.leadsFile || ''));
  const loaded = state.get('knowledgeLoaded', null);
  if (loaded && loaded.fingerprint === fingerprint && Date.now() - loaded.at < 3600_000) return loaded;
  const result = loadKnowledge({ store, knowledge, knowledgeDir: folder, tenantId, actor: 'youtube' });
  state.set('stopList', result.stopList);
  state.set('knowledgeLoaded', { fingerprint, at: Date.now(), files: result.files });
  return result;
}

/** Проверка триггеров автоперехода «Автоответ -> Черновик». */
async function evaluateGuards({ context, service, settings, state, integration }) {
  const { store, tenantId, model } = context;
  const config = settings.all();
  const reasons = [];

  const quota = new QuotaLedger({ store, limit: config.quotaLimit });
  const quotaView = quota.summary(tenantId);
  if (quotaView.percent >= 1 - (config.minQuotaPercent ?? 0.15)) reasons.push('quota_low');

  const insertErrors = Number(state.get('insertErrors', 0));
  if (insertErrors >= (config.maxConsecutiveInsertErrors ?? 3)) reasons.push('insert_errors');

  let modelAvailable = true;
  try {
    const health = await model.health();
    modelAvailable = Boolean(health?.available);
  } catch { modelAvailable = false; }
  if (!modelAvailable) reasons.push('model_unavailable');

  let tokenOk = true;
  try {
    const client = service.clientFor(tenantId, integration.config);
    await client.auth.accessToken();
  } catch (error) {
    if (error.code === 'token_expired' || error.code === 'invalid_credentials') {
      tokenOk = false;
      reasons.push('token_expired');
    }
  }

  const downgraded = reasons.length > 0 && settings.mode() === 'auto';
  if (downgraded) {
    settings.setMode('draft');
    state.set('modeDowngradeReason', reasons.join(','));
    state.set('modeDowngradeAt', nowIso());
    store.audit({ tenantId, actor: 'youtube-agent', action: 'youtube.mode_downgraded', entityType: 'youtube', entityId: 'mode', payload: { reasons } });
    await notifyOwner(context, 'Режим переключён на «Черновик»: ' + reasons.join(', '), { quota: quotaView });
  }
  return { reasons, downgraded, quota: quotaView, modelAvailable, tokenOk, insertErrors };
}

/** Кто уже отвечал в этой ветке. */
function alreadyAnswered({ store, tenantId, comment }) {
  const row = store.get(
    "SELECT id FROM youtube_comments WHERE tenant_id=? AND parent_id=? AND status IN ('published','pending','sent') LIMIT 1",
    tenantId, comment.id,
  );
  if (row) return true;
  /* Ответ самого канала в ветке тоже закрывает тему. */
  return (comment.replies || []).some((reply) => reply.author && reply.author === comment.channelName);
}

/** Сколько ответов агента ушло за последний час. */
function repliesLastHour(store, tenantId) {
  const since = new Date(Date.now() - 3600_000).toISOString();
  /* Считаем только наши ответы: строка исходного комментария тоже помечена published. */
  const row = store.get(
    "SELECT COUNT(*) count FROM youtube_comments WHERE tenant_id=? AND type='our_reply' AND status='published' AND created_at>=?",
    tenantId, since,
  );
  return row ? row.count : 0;
}

/** Публикация ответа: напрямую в «Автоответе» или через согласование в «Черновике». */
async function publishReply({ context, comment, video, reply, mode }) {
  const { store, tenantId, orchestrator } = context;
  const effect = {
    type: 'youtube.comment.insert',
    integration: 'youtube',
    payload: {
      parentId: comment.id,
      textOriginal: reply,
      videoId: video.id,
      author: comment.author || '',
    },
    consequential: true,
    idempotencyKey: 'yt-reply:' + comment.id,
  };
  return orchestrator.prepareEffect({
    job: { id: context.jobId || null, tenant_id: tenantId, agent_slug: 'youtube-comments', epoch: store.epoch() },
    effect,
    autonomous: mode === 'auto',
    actor: 'youtube-agent',
  });
}

/** Сообщение владельцу: человеку, а не подписчикам канала. */
async function notifyOwner(context, text, extra = {}) {
  const { store, dispatcher, tenantId } = context;
  return deliverNow({
    store,
    dispatcher,
    tenantId,
    kind: 'telegram',
    name: 'telegram',
    operation: 'message.send',
    payload: { text: text + (extra.detail ? '\n' + extra.detail : ''), ...extra.payload },
    idempotencyKey: extra.idempotencyKey || ('yt-note:' + id('note')),
  });
}

/** Запись лида: файл в корне установки + уведомление менеджеру. */
async function recordLead({ context, comment, video, classification, mode, config }) {
  const { store, tenantId } = context;
  const url = commentUrl(video.id, comment.id);
  const lead = {
    id: id('lead'),
    createdAt: nowIso(),
    author: comment.author || '',
    type: classification.type,
    videoId: video.id,
    videoTitle: video.title || video.id,
    text: comment.text,
    url,
    status: 'новый',
  };
  store.run(
    'INSERT INTO youtube_leads(id,tenant_id,comment_id,author,text,url,video_id,type,created_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,comment_id) DO NOTHING',
    lead.id, tenantId, comment.id, lead.author, lead.text, url, video.id, classification.type, lead.createdAt,
  );
  /* Файл лидов живёт рядом с установленным агентом — его читает сам Заказчик. */
  /* Файл лидов живёт рядом с установленным агентом — его читает сам Заказчик. */
  if (context.leadsFile) appendLead(context.leadsFile, lead);
  const notify = mode === 'draft' || mode === 'auto' || config.leadNotifyInObservation === true;
  if (notify) {
    await deliverNow({
      store,
      dispatcher: context.dispatcher,
      tenantId,
      kind: 'telegram',
      name: 'telegram',
      operation: 'message.send',
      payload: {
        text: [
          'Новый лид из комментария',
          'Автор: ' + lead.author,
          'Комментарий: ' + lead.text,
          'Ролик: ' + lead.videoTitle,
          'Ссылка: ' + url,
        ].join('\n'),
        replyMarkup: leadKeyboard(lead.id),
      },
      idempotencyKey: 'yt-lead:' + comment.id,
    });
  }
  return lead;
}

/** Обработка одного комментария. */
async function handleComment({ context, comment, video, integration, settings, state, summary }) {
  const { store, tenantId, knowledge, model } = context;
  const config = settings.all();
  const mode = settings.mode();

  const known = store.get('SELECT status FROM youtube_comments WHERE tenant_id=? AND comment_id=?', tenantId, comment.id);
  /* Разобранное в «Наблюдении» пересматриваем, когда режим разрешает действовать. */
  if (known && known.status !== 'observed') return;

  /* Имя канала нужно, чтобы узнать: ответил ли уже сам канал в этой ветке. */
  comment.channelName = integration.config.channelName || '';

  let classification = classifyComment(comment.text);
  /* Неоднозначный комментарий уточняем моделью — правила оставляют за собой только явные случаи. */
  if (classification.confidence < 0.5) {
    try {
      const answer = await model.complete({
        system: 'Определи тип комментария. Выбери ровно один вариант из списка. Не выдумывай.',
        prompt: classifyPrompt(comment.text),
        schema: CLASSIFY_SCHEMA,
      });
      classification = { ...classification, type: answer.type, confidence: 0.6, reason: answer.reason || 'model' };
    } catch (error) {
      classification.reason += '|model_failed';
    }
  }

  store.run(
    'INSERT INTO youtube_comments(id,tenant_id,video_id,comment_id,parent_id,author,text,type,published_at,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,comment_id) DO UPDATE SET status=excluded.status,type=excluded.type,updated_at=excluded.updated_at',
    id('ytc'), tenantId, video.id, comment.id, comment.parentId || null, comment.author || '', comment.text,
    classification.type, comment.publishedAt || nowIso(), 'seen', nowIso(), nowIso(),
  );
  summary.comments += 1;
  recordMetric(store, tenantId, 'comments_seen', 1, { videoId: video.id, type: classification.type });

  /* Спам и оскорбления — скрываем, а не отвечаем. */
  if (classification.type === 'spam') {
    await hideComment({ context, comment, video, mode });
    store.run("UPDATE youtube_comments SET status='hidden',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.hidden += 1;
    return;
  }

  /* Негатив и жалобы — только владельцу. */
  if (classification.type === 'criticism' || classification.needsHuman) {
    await notifyOwner(context, 'Комментарий требует вашего ответа', {
      detail: [
        'Автор: ' + (comment.author || 'Аноним'),
        'Текст: ' + comment.text,
        'Ролик: ' + (video.title || video.id),
        'Ссылка: ' + commentUrl(video.id, comment.id),
        'Причина: ' + classification.reason,
      ].join('\n'),
      idempotencyKey: 'yt-escalate:' + comment.id,
    });
    store.run("UPDATE youtube_comments SET status='escalated',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.escalations += 1;
    return;
  }

  /* Отвечаем только на вопросы о цене, наличии и услуге — так бережём квоту и не спорим. */
  if (!REPLY_TYPES.includes(classification.type)) {
    store.run("UPDATE youtube_comments SET status='ignored',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    return;
  }

  if (alreadyAnswered({ store, tenantId, comment })) {
    store.run("UPDATE youtube_comments SET status='skipped_answered',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    return;
  }

  const hourLimit = Number(config.maxRepliesPerHour ?? 8);
  if (repliesLastHour(store, tenantId) >= hourLimit) {
    store.run("UPDATE youtube_comments SET status='skipped_limit',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.skipped += 1;
    return;
  }

  /* База знаний: без цитаты ответ не отправляется. */
  const citations = searchKnowledge({ knowledge, tenantId, query: comment.text, limit: 4 });
  if (!citations.length) {
    await notifyOwner(context, 'Нет ответа в базе знаний — нужен человек', {
      detail: [
        'Автор: ' + (comment.author || 'Аноним'),
        'Вопрос: ' + comment.text,
        'Ссылка: ' + commentUrl(video.id, comment.id),
      ].join('\n'),
      idempotencyKey: 'yt-noevidence:' + comment.id,
    });
    store.run("UPDATE youtube_comments SET status='needs_human',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.escalations += 1;
    return;
  }

  const style = { ...DEFAULT_STYLE, ...(integration.config.style || {}) };
  const draft = await writeReply({
    store, tenantId, model, comment, video, citations, style,
    logger: { warn: (message) => store.audit({ tenantId, actor: 'youtube-agent', action: 'youtube.writer_fallback', entityType: 'youtube', entityId: comment.id, payload: { message } }) },
  });
  if (draft.needsHuman || !draft.reply) {
    await notifyOwner(context, 'Черновик не удалось — нужен человек', {
      detail: [
        'Автор: ' + (comment.author || 'Аноним'),
        'Вопрос: ' + comment.text,
        'Причина: ' + (draft.reason || 'unknown'),
      ].join('\n'),
      idempotencyKey: 'yt-nodraft:' + comment.id,
    });
    store.run("UPDATE youtube_comments SET status='needs_human',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.escalations += 1;
    return;
  }

  /* Стоп-лист проверяется на готовом тексте, до отправки. */
  const stopList = state.get('stopList', null) || { phrases: [], topics: [] };
  const stop = checkStopList(draft.reply, stopList);
  if (!stop.ok) {
    await notifyOwner(context, 'Ответ заблокирован стоп-листом', {
      detail: [
        'Черновик: ' + draft.reply,
        'Сработало: ' + stop.hits.map((hit) => hit.value).join(', '),
      ].join('\n'),
      idempotencyKey: 'yt-stoplist:' + comment.id,
    });
    store.run("UPDATE youtube_comments SET status='blocked_stoplist',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.escalations += 1;
    return;
  }

  /* Режим «Наблюдение»: читаем, классифицируем, пишем в лог — ничего не публикуем. */
  if (mode === 'observation') {
    store.run("UPDATE youtube_comments SET status='observed',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    if (LEAD_TYPES.has(classification.type)) {
      await recordLead({ context, comment, video, classification, mode, config });
      summary.leads += 1;
    }
    summary.drafts += 1;
    return;
  }

  /* Публикуем или отправляем на согласование. */
  let prepared;
  try {
    prepared = await publishReply({ context, comment, video, reply: draft.reply, mode });
  } catch (error) {
    const code = error.code || 'youtube_error';
    state.bump('insertErrors');
    await notifyOwner(context, 'Ответ не опубликован: ' + (error.message || code), {
      detail: 'Комментарий: ' + comment.text,
      idempotencyKey: 'yt-insertfail:' + comment.id + ':' + Date.now(),
    });
    store.run("UPDATE youtube_comments SET status='insert_failed',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.errors.push({ commentId: comment.id, code, message: error.message });
    return;
  }
  state.set('insertErrors', 0);

  const isPending = prepared.status === 'waiting_approval';
  /* Свои ответы тоже записываем: по ним видно, что ветка уже закрыта. */
  store.run(
    'INSERT INTO youtube_comments(id,tenant_id,video_id,comment_id,parent_id,author,text,type,published_at,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,comment_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at',
    id('ytr'), tenantId, video.id, 'reply:' + comment.id, comment.id, comment.channelName || 'Канал', draft.reply, 'our_reply', nowIso(),
    isPending ? 'pending' : 'published', nowIso(), nowIso(),
  );
  store.run(
    'INSERT INTO youtube_drafts(id,tenant_id,comment_id,video_id,text,sources_json,type,status,approval_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,comment_id) DO UPDATE SET text=excluded.text,sources_json=excluded.sources_json,status=excluded.status,approval_id=excluded.approval_id,updated_at=excluded.updated_at',
    id('ytd'), tenantId, comment.id, video.id, draft.reply, canonicalJson(draft.sources), classification.type,
    isPending ? 'pending' : 'published', prepared.approvalId || null, nowIso(), nowIso(),
  );

  if (isPending) {
    await deliverNow({
      store,
      dispatcher: context.dispatcher,
      tenantId,
      kind: 'telegram',
      name: 'telegram',
      operation: 'message.send',
      payload: {
        text: [
          'Черновик ответа — жду вашего решения',
          'Автор: ' + (comment.author || 'Аноним'),
          'Комментарий: ' + comment.text,
          'Ролик: ' + (video.title || video.id),
          'Ответ: ' + draft.reply,
          'Источники: ' + (draft.sources.join(', ') || 'нет'),
        ].join('\n'),
        replyMarkup: draftKeyboard(prepared.approvalId, prepared.digest),
      },
      idempotencyKey: 'yt-draft:' + comment.id,
    });
    store.run("UPDATE youtube_comments SET status='pending',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.drafts += 1;
  } else {
    store.run("UPDATE youtube_comments SET status='published',updated_at=? WHERE tenant_id=? AND comment_id=?", nowIso(), tenantId, comment.id);
    summary.replies += 1;
    recordMetric(store, tenantId, 'replies_published', 1, { videoId: video.id, commentId: comment.id });
    await notifyOwner(context, 'Ответ опубликован', {
      detail: [
        'Автор: ' + (comment.author || 'Аноним'),
        'Комментарий: ' + comment.text,
        'Ответ: ' + draft.reply,
        'Ссылка: ' + commentUrl(video.id, comment.id),
      ].join('\n'),
      idempotencyKey: 'yt-published:' + comment.id,
    });
  }

  if (LEAD_TYPES.has(classification.type)) {
    await recordLead({ context, comment, video, classification, mode, config });
    summary.leads += 1;
  }
}

/** Скрыть спам-комментарий. */
async function hideComment({ context, comment, video, mode }) {
  const { store, tenantId, orchestrator } = context;
  const effect = {
    type: 'youtube.comment.moderate',
    integration: 'youtube',
    payload: { commentId: comment.id, status: 'held', videoId: video.id },
    consequential: true,
    idempotencyKey: 'yt-hide:' + comment.id,
  };
  try {
    await orchestrator.prepareEffect({
      job: { id: context.jobId || null, tenant_id: tenantId, agent_slug: 'youtube-comments', epoch: store.epoch() },
      effect,
      autonomous: mode === 'auto',
      actor: 'youtube-agent',
    });
  } catch (error) {
    store.audit({ tenantId, actor: 'youtube-agent', action: 'youtube.hide_failed', entityType: 'youtube', entityId: comment.id, payload: { error: error.message } });
  }
}

/**
 * Агент: опрос комментариев и работа с ними.
 * Запускается по расписанию (каждые несколько минут) и вручную.
 */
export async function youtubeComments(input, context) {
  const { store, tenantId } = context;

  /* Режим проверки классификатора: без YouTube, без модели — эталонные примеры из ТЗ. */
  if (input.classifyOnly === true || (input.text && !context.youtube)) {
    const text = String(input.text || '');
    if (!text.trim()) return result({ type: 'opinion', isLead: false, confidence: 0, reason: 'empty', needsHuman: false }, { usage: { unit: 'run', quantity: 1 } });
    const classification = classifyComment(text);
    return result({ ...classification, text }, { usage: { unit: 'run', quantity: 1 } });
  }
  const service = context.youtube;
  const { state, settings } = service.settings(tenantId);
  const config = settings.all();

  const summary = {
    mode: settings.mode(),
    modeLabel: MODE_LABELS[settings.mode()],
    videos: [],
    comments: 0,
    replies: 0,
    drafts: 0,
    leads: 0,
    hidden: 0,
    escalations: 0,
    skipped: 0,
    errors: [],
    status: 'ok',
  };

  /* Агент можно выключить, не отключая интеграцию: флаг в настройках ядра. */
  if (context.store.config?.youtube?.enabled === false) {
    return result({ ...summary, status: 'disabled', reason: 'YouTube-агент выключен в настройках ядра' }, { usage: { unit: 'run', quantity: 1 } });
  }

  const integration = service.integration(tenantId);
  if (!integration) {
    return result({
      ...summary,
      status: 'not_configured',
      reason: 'YouTube не подключён: нет интеграции kind=youtube',
    }, { usage: { unit: 'run', quantity: 1 } });
  }

  const guard = await evaluateGuards({ context, service, settings, state, integration });
  summary.mode = settings.mode();
  summary.modeLabel = MODE_LABELS[settings.mode()];
  summary.guard = guard;

  if (settings.mode() === 'pause') {
    return result({ ...summary, status: 'paused' }, { usage: { unit: 'run', quantity: 1 } });
  }

  /* База знаний: подгружаем файлы клиента и запоминаем стоп-лист. */
  summary.knowledge = ensureKnowledge({ context, service, state, tenantId });

  const client = service.clientFor(tenantId, integration.config);
  let videos = [];
  try {
    videos = await resolveVideos({ client, integrationConfig: integration.config, state, settings });
  } catch (error) {
    summary.status = 'error';
    summary.errors.push({ stage: 'videos', code: error.code || 'youtube_error', message: error.message });
    await notifyOwner(context, 'Не удалось получить список роликов: ' + error.message, { idempotencyKey: 'yt-err-videos:' + Date.now() });
    return result(summary, { usage: { unit: 'run', quantity: 1 } });
  }

  const maxVideos = Number(input.maxVideos) || 50;
  /* Кнопка «проверить сейчас» опрашивает вне очереди. */
  const force = input.force === true;
  for (const video of videos.slice(0, maxVideos)) {
    if (!force && !isDue({ state, video, settings })) continue;
    summary.videos.push({ id: video.id, title: video.title });
    let fetched;
    try {
      fetched = await fetchNewComments({ client, video, state, tenantId, store, includeObserved: settings.mode() !== 'observation' });
    } catch (error) {
      summary.errors.push({ stage: 'fetch', videoId: video.id, code: error.code || 'youtube_error', message: error.message });
      await notifyOwner(context, 'Опрос комментариев не удался: ' + error.message, {
        detail: 'Ролик: ' + (video.title || video.id),
        idempotencyKey: 'yt-err-fetch:' + video.id + ':' + Date.now(),
      });
      continue;
    }
    const maxComments = Number(input.maxComments) || 50;
    for (const comment of fetched.fresh.slice(0, maxComments)) {
      try {
        await handleComment({ context, comment, video, integration, settings, state, summary });
      } catch (error) {
        summary.errors.push({ stage: 'handle', commentId: comment.id, code: error.code || 'youtube_error', message: error.message });
      }
    }
  }

  recordMetric(store, tenantId, 'poll_runs', 1, { comments: summary.comments, replies: summary.replies, leads: summary.leads });
  return result(summary, { usage: { unit: 'comment', quantity: Math.max(1, summary.comments) } });
}
