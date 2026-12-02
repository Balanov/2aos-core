/* Входящий Telegram-бот: панель управления агентом.
   Команды: /mode, /report, /quota, /status, /help.
   Кнопки под черновиком: опубликовать, отклонить, править.
   Доступ — только по разрешённым Telegram ID. */
import { canonicalJson, id, nowIso } from '../util.mjs';
import { decryptJson } from '../security.mjs';
import { requestJson } from '../http.mjs';
import { deliverNow, draftKeyboard, resolveIntegration } from './effects.mjs';
import { QuotaLedger } from './quota.mjs';
import { MODE_LABELS, MODES } from './settings.mjs';
import { buildReport, reportText, buildStatus, statusText } from './report.mjs';

const BUTTONS = {
  publish: 'Опубликовать',
  reject: 'Отклонить',
  edit: 'Правка',
};

export class TelegramBot {
  constructor({ store, config, dispatcher, orchestrator, service, logger = console } = {}) {
    this.store = store;
    this.config = config;
    this.dispatcher = dispatcher;
    this.orchestrator = orchestrator;
    this.service = service;
    this.logger = logger;
    this.timer = null;
    this.running = false;
    this.offset = 0;
    this.pendingEdits = new Map();
  }

  /** Настройки бота берутся из зашифрованной интеграции Telegram. */
  /** Интеграция Telegram: и по имени, и по типу — коннектор может быть назван как угодно. */
  telegramIntegration() {
    return this.store.get("SELECT * FROM integrations WHERE name='telegram' AND enabled=1 ORDER BY created_at LIMIT 1")
      || this.store.get("SELECT * FROM integrations WHERE kind='telegram' AND enabled=1 ORDER BY created_at LIMIT 1")
      || null;
  }

  telegram() {
    const integration = this.telegramIntegration();
    if (!integration) return null;
    return { integration, config: decryptJson(integration.config_encrypted, this.config.masterKey) };
  }

  /** Арендатор, которому принадлежит интеграция Telegram. */
  tenantId() {
    const integration = this.telegramIntegration();
    return integration ? integration.tenant_id : 'tenant_default';
  }

  /** Разрешённые пользователи: явный список или чат по умолчанию. */
  allowed(userId) {
    const telegram = this.telegram();
    if (!telegram) return false;
    const allowed = this.config.youtube?.botAllowedIds || [];
    if (allowed.length) return allowed.map(String).includes(String(userId));
    return String(userId) === String(telegram.config.chatId || '');
  }

  api(method, payload) {
    const telegram = this.telegram();
    if (!telegram) return Promise.resolve(null);
    const base = telegram.config.baseUrl || 'https://api.telegram.org';
    return requestJson(`${base}/bot${telegram.config.token}/${method}`, {
      method: 'POST',
      body: payload,
      allowedEndpoints: this.config.allowedEndpoints,
      timeoutMs: 30000,
    }).then((response) => response.data).catch(() => null);
  }

  async start() {
    if (this.running) return { started: false, reason: 'already_running' };
    if (!this.telegram()) return { started: false, reason: 'telegram_not_configured' };
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try { await this.tick(); } catch (error) { this.logger.error?.('[telegram] ' + error.message); }
      if (this.running) {
        this.timer = setTimeout(loop, Math.max(2, this.config.youtube?.botPollSeconds || 5) * 1000);
        if (this.timer.unref) this.timer.unref();
      }
    };
    loop();
    return { started: true };
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Один проход long-poll. */
  async tick() {
    const data = await this.api('getUpdates', { offset: this.offset || undefined, timeout: 0 });
    if (!data || !Array.isArray(data.result)) return;
    for (const update of data.result) {
      this.offset = (update.update_id || 0) + 1;
      try { await this.handleUpdate(update); } catch (error) { this.logger.error?.('[telegram] ' + error.message); }
    }
  }

  async handleUpdate(update) {
    if (update.callback_query) return this.handleCallback(update.callback_query);
    if (update.message) return this.handleMessage(update.message);
  }

  async handleMessage(message) {
    const userId = message.from?.id;
    if (!this.allowed(userId)) return;
    const chatId = message.chat?.id;
    const text = String(message.text || '').trim();

    /* Правка черновика: ждём новый текст от того же человека. */
    const pending = this.pendingEdits.get(String(userId));
    if (pending && text && !text.startsWith('/')) {
      this.pendingEdits.delete(String(userId));
      await this.applyEdit(pending.approvalId, text);
      return;
    }

    if (!text.startsWith('/')) return;
    const [command, ...args] = text.split(/\s+/);
    const tenantId = this.tenantId();
    const { settings } = this.service.settings(tenantId);

    if (command === '/mode') {
      const requested = (args[0] || '').toLowerCase();
      if (requested && MODES.includes(requested)) {
        settings.setMode(requested);
        settings.markManualModeChange();
        await this.send(chatId, 'Режим: ' + MODE_LABELS[requested]);
        return;
      }
      await this.send(chatId, 'Текущий режим: ' + MODE_LABELS[settings.mode()] + '\nДоступные: ' + MODES.join(', '), {
        inline_keyboard: [
          { text: 'Наблюдение', callback_data: 'yt:mode:observation' },
          { text: 'Черновик', callback_data: 'yt:mode:draft' },
          { text: 'Автоответ', callback_data: 'yt:mode:auto' },
          { text: 'Пауза', callback_data: 'yt:mode:pause' },
        ],
      });
      return;
    }
    if (command === '/requests') {
      await this.send(chatId, this.requests(tenantId));
      return;
    }
    if (command === '/report') {
      await this.send(chatId, this.report(tenantId));
      return;
    }
    if (command === '/quota') {
      const quota = new QuotaLedger({ store: this.store, limit: this.config.youtube?.quotaLimit || 10000 });
      const view = quota.summary(tenantId);
      await this.send(chatId, [
        'Квота YouTube за ' + view.day,
        'Израсходовано: ' + view.used + ' из ' + view.limit + ' (' + Math.round(view.percent * 100) + '%)',
        'Осталось: ' + view.remaining,
      ].join('\n'));
      return;
    }
    if (command === '/status') {
      await this.send(chatId, this.status(tenantId));
      return;
    }
    await this.send(chatId, [
      'Команды:',
      '/mode — текущий режим и переключение',
      '/report — отчёт за день',
      '/quota — остаток квоты',
      '/status — состояние агента',
    ].join('\n'));
  }

  async handleCallback(query) {
    const userId = query.from?.id;
    if (!this.allowed(userId)) return;
    const data = String(query.data || '');
    const tenantId = this.tenantId();
    const { state, settings } = this.service.settings(tenantId);
    const parts = data.split(':');

    if (parts[1] === 'mode') {
      const mode = parts[2];
      if (MODES.includes(mode)) {
        settings.setMode(mode);
        settings.markManualModeChange();
        await this.answer(query, 'Режим: ' + MODE_LABELS[mode]);
        await this.send(query.message?.chat?.id, 'Режим переключён: ' + MODE_LABELS[mode]);
      }
      return;
    }

    if (parts[1] === 'take') {
      const requestId = parts[2];
      const row = this.store.get('SELECT id,status FROM site_requests WHERE id=? AND tenant_id=?', requestId, tenantId);
      if (!row) { await this.answer(query, 'Заявка не найдена'); return; }
      this.store.run("UPDATE site_requests SET status='in_work',updated_at=? WHERE id=? AND tenant_id=?", nowIso(), requestId, tenantId);
      await this.answer(query, 'Заявка взята в работу');
      await this.send(query.message?.chat?.id, 'Заявка ' + requestId + ' взята в работу.');
      return;
    }

    if (parts[1] === 'lead') {
      const leadId = parts[2];
      this.store.run("UPDATE youtube_leads SET status='в работе' WHERE tenant_id=? AND id=?", tenantId, leadId);
      await this.answer(query, 'Лид взят в работу');
      return;
    }

    const approvalId = parts[2];
    const action = parts[1];

    if (action === 'approve') {
      const digest = parts.slice(3).join(':');
      try {
        const result = await this.orchestrator.approve({ tenantId, approvalId, expectedDigest: digest, actor: 'telegram:' + userId });
        this.store.run("UPDATE youtube_drafts SET status='published',updated_at=? WHERE tenant_id=? AND approval_id=?", nowIso(), tenantId, approvalId);
        const draft = this.store.get('SELECT comment_id FROM youtube_drafts WHERE tenant_id=? AND approval_id=?', tenantId, approvalId);
        if (draft) this.store.run("UPDATE youtube_comments SET status='published',updated_at=? WHERE tenant_id=? AND parent_id=?", nowIso(), tenantId, draft.comment_id);
        await this.answer(query, 'Ответ опубликован');
        await this.send(query.message?.chat?.id, 'Ответ опубликован. ID ответа: ' + (result?.result?.commentId || '—'));
      } catch (error) {
        await this.answer(query, 'Не удалось опубликовать: ' + error.message);
      }
      return;
    }

    if (action === 'reject') {
      try {
        await this.orchestrator.reject({ tenantId, approvalId, actor: 'telegram:' + userId, reason: 'Отклонено владельцем' });
        this.store.run("UPDATE youtube_drafts SET status='rejected',updated_at=? WHERE tenant_id=? AND approval_id=?", nowIso(), tenantId, approvalId);
        await this.answer(query, 'Ответ отклонён');
      } catch (error) {
        await this.answer(query, 'Не удалось отклонить: ' + error.message);
      }
      return;
    }

    if (action === 'edit') {
      this.pendingEdits.set(String(userId), { approvalId, chatId: query.message?.chat?.id });
      await this.answer(query, 'Пришлите новый текст ответа');
      await this.send(query.message?.chat?.id, 'Пришлите новый текст ответа одним сообщением.');
    }
  }

  /** Новая версия черновика с правкой: старый отзыв, создаётся новое согласование. */
  async applyEdit(approvalId, text) {
    const tenantId = this.tenantId();
    const approval = this.store.get('SELECT * FROM approvals WHERE id=? AND tenant_id=?', approvalId, tenantId);
    if (!approval) return this.send(null, 'Черновик не найден');
    const payload = JSON.parse(approval.payload_json || '{}');
    const effect = payload.effect || {};
    const parentId = effect.payload?.parentId || 'unknown';
    const attempt = Number(state_count(this.store, tenantId, parentId)) + 1;
    const nextEffect = {
      ...effect,
      payload: { ...effect.payload, textOriginal: text },
      idempotencyKey: 'yt-reply:' + parentId + ':v' + attempt,
    };
    try {
      await this.orchestrator.reject({ tenantId, approvalId, actor: 'telegram', reason: 'Заменён правкой' });
      const prepared = await this.orchestrator.prepareEffect({
        job: { id: null, tenant_id: tenantId, agent_slug: 'youtube-comments', epoch: this.store.epoch() },
        effect: nextEffect,
        autonomous: false,
        actor: 'telegram',
      });
      this.store.run(
        "UPDATE youtube_drafts SET text=?,status='pending',approval_id=?,updated_at=? WHERE tenant_id=? AND comment_id=?",
        text, prepared.approvalId, nowIso(), tenantId, parentId,
      );
      await this.send(null, 'Новый вариант готов к публикации:', {
        inline_keyboard: draftKeyboard(prepared.approvalId, prepared.digest).inline_keyboard,
      });
    } catch (error) {
      await this.send(null, 'Не удалось сохранить правку: ' + error.message);
    }
  }

  /** Ответить на callback: короткая надпись на кнопке. */
  async answer(query, text) {
    await this.api('answerCallbackQuery', { callback_query_id: query.id, text });
  }

  /** Отправить сообщение через коннектор Telegram: с доставкой в outbox и чеком. */
  async send(chatId, text, replyMarkup = null) {
    const telegram = this.telegram();
    if (!telegram) return { delivered: false, reason: 'telegram_not_configured' };
    const target = chatId || telegram.config.chatId;
    return deliverNow({
      store: this.store,
      dispatcher: this.dispatcher,
      tenantId: this.tenantId(),
      kind: 'telegram',
      name: 'telegram',
      operation: 'message.send',
      payload: { chatId: target, text, ...(replyMarkup ? { replyMarkup } : {}) },
      idempotencyKey: 'yt-bot:' + id('msg'),
    });
  }

  /** Отчёт за день. */
  report(tenantId) {
    const report = buildReport({ store: this.store, service: this.service, quotaLimit: this.config.youtube?.quotaLimit || 10000, tenantId });
    return reportText(report);
  }

  /** Заявки с сайта за сегодня: что пришло и что уже в работе. */
  requests(tenantId) {
    const day = new Date().toISOString().slice(0, 10);
    const rows = this.store.all('SELECT * FROM site_requests WHERE tenant_id=? AND substr(created_at,1,10)=? ORDER BY created_at DESC', tenantId, day);
    if (!rows.length) return 'Заявок с сайта за ' + day + ' пока нет.';
    const lines = ['Заявки с сайта за ' + day + ': ' + rows.length];
    for (const row of rows.slice(0, 15)) {
      lines.push('— ' + (row.created_at || '').slice(11, 16) + ' ' + (row.name || 'без имени') + ' | ' + (row.contact || 'без контакта') + ' | ' + (row.need || 'не указан') + ' | ' + (row.status || 'новая'));
    }
    return lines.join('\n');
  }

  /** Краткое состояние. */
  status(tenantId) {
    const status = buildStatus({ store: this.store, service: this.service, quotaLimit: this.config.youtube?.quotaLimit || 10000, tenantId });
    return statusText(status);
  }
}

/* Сколько правок уже было по комментарию: нумерация версий. */
function state_count(store, tenantId, parentId) {
  const row = store.get('SELECT COUNT(*) count FROM youtube_drafts WHERE tenant_id=? AND comment_id=?', tenantId, parentId);
  return row ? row.count : 0;
}
