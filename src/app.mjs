import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { hashApiKey } from './security.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Store } from './db.mjs';
import { LocalModel } from './models.mjs';
import { KnowledgeBase } from './knowledge.mjs';
import { Billing } from './billing.mjs';
import { Director } from './director.mjs';
import { brandModel } from './branding.mjs';
import { designSolution, inferNiche, buildCustomAgent } from './autopilot.mjs';
import { runAgent, runDeclarative } from './agents/index.mjs';
import { startBridge } from './bridge.mjs';
import { PrivacyGateway } from './privacy.mjs';
import { ConnectorDispatcher } from './connectors.mjs';
import { Orchestrator } from './orchestrator.mjs';
import { canonicalJson, HttpError, id, nowIso, optionalString, parseJson, require, requiredString } from './util.mjs';
import { parseAgentPackage } from './packages.mjs';
import { openApi } from './openapi.mjs';
import { assertAllowedUrl } from './http.mjs';
import { DeveloperExchange } from './developer.mjs';
import { HostClient } from './host/client.mjs';
import { HostSystem } from './host/system.mjs';
import { Quality, loadSelfTests } from './quality.mjs';
import { evaluateEntitlement, refreshEntitlements } from './entitlements.mjs';
import { INPUT_SPECS } from './agents/inputs.mjs';
import { YouTubeService } from './youtube/service.mjs';
import { TelegramBot } from './youtube/telegram-bot.mjs';
import { buildReport, buildStatus } from './youtube/report.mjs';
import { MODES, MODE_LABELS } from './youtube/settings.mjs';
import { listKnowledgeFiles, loadKnowledge } from './youtube/knowledge.mjs';
import { consentUrl, exchangeCode } from './youtube/oauth.mjs';
import { randomUUID } from 'node:crypto';

const catalog = JSON.parse(readFileSync(new URL('../catalog/agents.json', import.meta.url), 'utf8'));
const packages = JSON.parse(readFileSync(new URL('../catalog/packages.json', import.meta.url), 'utf8'));
let selftests = {};
try { selftests = loadSelfTests(readFileSync(new URL('../catalog/selftests.json', import.meta.url), 'utf8')); } catch { selftests = {}; }
const ROLE = { viewer: 10, partner: 20, developer: 30, operator: 50, admin: 80, owner: 100 };

/* Ожидающие подтверждения Google: живут 15 минут в памяти процесса. */
const oauthPending = new Map();
const OAUTH_TTL_MS = 15 * 60_000;

/* Наружу отдаём только брендированные подписи: клиент не должен видеть
   названия сторонних движков и моделей (см. src/branding.mjs). */
/* Обращение клиента уходит в CRM — иначе студия его не увидит.
   Локальная запись в ядре остаётся в любом случае, даже если CRM недоступен. */
async function forwardFeedback({ agentSlug, symptom, severity, context }) {
  let manifest = null;
  try {
    manifest = JSON.parse(readFileSync(new URL('../2aos-client.json', import.meta.url), 'utf8'));
  } catch {
    return { ok: false, reason: 'нет манифеста клиента' };
  }
  const url = String(manifest.feedback || '');
  const token = String(manifest.token || '');
  if (!url || !token) return { ok: false, reason: 'CRM не указан в манифесте' };
  const agent = (manifest.agents || []).find((item) => item.slug === agentSlug);
  const body = {
    action: 'submit',
    token,
    installation_id: manifest.installationId || null,
    contract_id: manifest.contractId || null,
    client_id: manifest.clientId || null,
    partner_id: manifest.partnerId || null,
    agent_slug: agentSlug,
    agent_name: (agent && agent.name) || agentSlug,
    symptom: String(symptom || ''),
    severity: String(severity || 'medium'),
    email: String(manifest.clientEmail || ''),
    name: String(manifest.clientName || (manifest.tenant && manifest.tenant.name) || ''),
    context: { ...(context || {}), channel: 'core' },
  };
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok !== true) {
      return { ok: false, reason: (data && data.message) || ('HTTP ' + response.status) };
    }
    return { ok: true, id: data.id || null };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

export function modelView(health) {
  return {
    enabled: Boolean(health?.enabled),
    available: Boolean(health?.available),
    label: brandModel(health?.name),
    visionLabel: brandModel(health?.visionName),
    reason: health?.reason || null,
  };
}

export function createRuntime(config) {
  const store = new Store(config), model = new LocalModel(config), knowledge = new KnowledgeBase(store, model), billing = new Billing(store, catalog), director = new Director(store, catalog, billing), privacy = new PrivacyGateway(store), youtube = new YouTubeService({ store, config }), dispatcher = new ConnectorDispatcher(store, { youtube }), orchestrator = new Orchestrator({ store, billing, model, knowledge, dispatcher, entitlementUrl: config.entitlementUrl, director, youtube });
  const developerExchange = new DeveloperExchange(store), hostSystem = new HostSystem(config);
  /* Состояние оплаты приходит из CRM: пробный период → оплаченные месяцы → блокировка. */
  let entitlementTimer = null;
  if (config.entitlementUrl) {
    const pull = async () => {
      try { await refreshEntitlements({ store, url: config.entitlementUrl }); }
      catch (error) { /* останется прежнее состояние до следующей попытки */ }
    };
    pull();
    entitlementTimer = setInterval(pull, Math.max(30000, config.entitlementPollMs));
    entitlementTimer.unref();
  }
  const quality = new Quality({ store, catalog, model, knowledge, director }).loadSelfTests(selftests);
  const rateLimits = new Map(), hostClients = new Map();

  /* Telegram-панель: режимы, черновики, отчёт и алерты. Бот включается настройкой. */
  const telegramBot = new TelegramBot({ store, config, dispatcher, orchestrator, service: youtube });

  const youtubeStatus = (tenantId) => buildStatus({ store, service: youtube, quotaLimit: config.youtube?.quotaLimit || 10000, tenantId });
  const youtubeReport = (tenantId) => buildReport({ store, service: youtube, quotaLimit: config.youtube?.quotaLimit || 10000, tenantId });

  async function handler(req, res) {
    const requestId = id('req'), started = Date.now();
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-request-id', requestId);
    try {
      const url = new URL(req.url, 'http://local');
      const path = url.pathname.replace(/\/$/, '') || '/';
      const method = req.method;
      if (method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      // Локальный интерфейс установки (Figma-флоу) и манифест клиента
      /* Панель агента YouTube: простая страница без маркетплейса. */
      /* Панель будильника на ПК клиента: окно, которое звонит в нужный момент. */
      if ((path === '/alarm-clock' || path === '/alarm') && method === 'GET') {
        try {
          const { readFileSync } = await import('node:fs');
          const html = readFileSync(new URL('../ui/alarm-clock.html', import.meta.url), 'utf8').replace('__API_KEY__', config.adminKey || '');
          res.setHeader('content-type', 'text/html; charset=utf-8');
          return res.end(html);
        } catch {
          return send(res, 404, { ok: false, message: 'ui_not_found' });
        }
      }
      if ((path === '/youtube' || path === '/agent') && method === 'GET') {
        try {
          const { readFileSync } = await import('node:fs');
          const html = readFileSync(new URL('../ui/youtube.html', import.meta.url), 'utf8').replace('__API_KEY__', config.adminKey || '');
          res.setHeader('content-type', 'text/html; charset=utf-8');
          return res.end(html);
        } catch {
          return send(res, 404, { ok: false, message: 'ui_not_found' });
        }
      }
      if ((path === '/' || path === '/ui' || path === '/ui/index.html') && method === 'GET') {
        try {
          const { readFileSync } = await import('node:fs');
          /* Если агент установлен — клиент сразу видит свою страницу, а не каталог. */
          const installed = store.get("SELECT id FROM installations WHERE tenant_id='tenant_default' AND agent_slug='youtube-comments'");
          const file = installed ? '../ui/youtube.html' : '../ui/index.html';
          const html = readFileSync(new URL(file, import.meta.url), 'utf8').replace('__API_KEY__', config.adminKey || '');
          res.setHeader('content-type', 'text/html; charset=utf-8');
          return res.end(html);
        } catch {
          return send(res, 404, { ok: false, message: 'ui_not_found' });
        }
      }
      if (path === '/client-manifest.json' && method === 'GET') {
        try {
          const { readFileSync } = await import('node:fs');
          const raw = readFileSync(new URL('../2aos-client.json', import.meta.url), 'utf8');
          res.setHeader('content-type', 'application/json; charset=utf-8');
          return res.end(raw);
        } catch {
          return send(res, 404, { ok: false, message: 'manifest_not_found' });
        }
      }
      if (path === '/health/live' && method === 'GET') return send(res, 200, { status: 'ok', uptimeSeconds: process.uptime() });
      if (path === '/health/ready' && method === 'GET') {
        store.get('SELECT 1 ok');
        return send(res, 200, { status: 'ready', database: 'ok', model: modelView(await model.health()), telemetry: false });
      }
      if (path === '/openapi.json' && method === 'GET') return send(res, 200, openApi(config.publicBaseUrl || `http://${config.host}:${config.port}`));
      if (path === '/.well-known/2aos.json' && method === 'GET') return send(res, 200, developerExchange.card(config.publicBaseUrl || `http://${config.host}:${config.port}`));
      if (path === '/llms.txt' && method === 'GET') { res.setHeader('content-type', 'text/plain; charset=utf-8'); return send(res, 200, developerExchange.llmsText(config.publicBaseUrl || `http://${config.host}:${config.port}`)); }
      if (path === '/v1/catalog/public' && method === 'GET') return send(res, 200, { agents: catalog.map(publicAgent), packages });
      /* Контракт входов агентов: UI рисует по нему форму, чтобы агент получил свои поля. */
      if (path === '/v1/inputs' && method === 'GET') return send(res, 200, { agents: INPUT_SPECS });
      if (path === '/v1/leads' && method === 'POST') {
        rateLimit(rateLimits, req.socket.remoteAddress || 'local');
        const body = await bodyJson(req, config.bodyLimit);
        const leadId = id('lead');
        const name = requiredString(body.name, 'name', 300), contact = requiredString(body.contact, 'contact', 500);
        store.run('INSERT INTO leads(id,tenant_id,kind,name,contact,email,company,payload_json,referral_code,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', leadId, 'tenant_default', optionalString(body.form_type, 'form_type', 100) || 'website', name, contact, optionalString(body.email, 'email', 320), optionalString(body.company, 'company', 500), canonicalJson(body), optionalString(body.referral_code, 'referral_code', 100) || null, nowIso());
        return send(res, 201, { success: true, id: leadId, message: 'Заявка сохранена. Региональный центр свяжется с вами.' });
      }
      /* Заявка с сайта: агент уточняет детали и передаёт менеджеру в Telegram.
         Форма на сайте шлёт сюда каждое сообщение диалога и держит sessionId. */
      if (path === '/v1/site-requests' && method === 'POST') {
        rateLimit(rateLimits, req.socket.remoteAddress || 'local');
        const body = await bodyJson(req, config.bodyLimit);
        const sessionId = optionalString(body.sessionId, 'sessionId', 120) || ('site_' + id('s'));
        const execution = await runAgent({
          slug: 'site-requests',
          input: {
            sessionId,
            message: optionalString(body.message, 'message', 5000),
            name: optionalString(body.name, 'name', 300),
            contact: optionalString(body.contact, 'contact', 500),
            email: optionalString(body.email, 'email', 320),
            company: optionalString(body.company, 'company', 500),
            need: optionalString(body.need, 'need', 500),
            quantity: Number(body.quantity) || 0,
            page: optionalString(body.page, 'page', 500),
            catalog: Array.isArray(body.catalog) ? body.catalog : [],
          },
          context: { tenantId: 'tenant_default', actor: 'site-form', model, knowledge, store, dispatcher, jobId: null, director, orchestrator },
          store,
        });
        const output = execution.output || {};
        return send(res, 200, {
          ok: true,
          status: output.status,
          sessionId,
          requestId: output.requestId || null,
          question: output.question || null,
          reply: output.reply || '',
          missing: output.missing || [],
        });
      }
      // Обмен клиента с CRM: ядро само подтверждает токен у CRM и заводит арендатора.
      if (path === '/v1/client/exchange' && method === 'POST') {
        const payload = await bodyJson(req, config.bodyLimit);
        const token = requiredString(payload.token, 'token', 200);
        const apiKey = requiredString(payload.apiKey, 'apiKey', 200);
        const entitlementUrl = payload.entitlementUrl || config.entitlementUrl;
        require(entitlementUrl, 422, 'entitlement_url_required', 'CRM manifest URL is required');
        let manifest = null;
        try {
          const response = await fetch(entitlementUrl, { headers: { accept: 'application/json' } });
          manifest = await response.json();
        } catch (error) {
          return send(res, 502, { ok: false, message: 'CRM unreachable: ' + error.message });
        }
        require(manifest && manifest.token === token && manifest.apiKey === apiKey, 401, 'client_verification_failed', 'CRM did not confirm this installation');
        const client = manifest.client || {};
        const tenantId = 'tenant_client_' + createHash('sha256').update(token).digest('hex').slice(0, 12);
        const userId = tenantId + '_owner';
        const time = nowIso();
        if (!store.get('SELECT id FROM tenants WHERE id=?', tenantId)) {
          store.run('INSERT INTO tenants(id,name,region,created_at) VALUES (?,?,?,?)', tenantId, client.name || client.company || 'Клиент', client.region || '', time);
          store.run('INSERT INTO users(id,tenant_id,email,name,role,created_at) VALUES (?,?,?,?,?,?)', userId, tenantId, client.email || (token + '@client.local'), client.name || client.company || 'Клиент', 'owner', time);
        }
        if (!store.get('SELECT id FROM api_keys WHERE hash=? AND revoked_at IS NULL', hashApiKey(apiKey))) {
          store.createApiKey({ tenantId, userId, name: 'Клиентский ключ (CRM)', role: 'owner', key: apiKey });
        }
        return send(res, 200, {
          ok: true,
          tenantId,
          apiKey,
          agents: manifest.agents || [],
          entitlement: manifest.entitlement || null,
          client: manifest.client || null,
        });
      }
      /* Callback Google: приходит из браузера без ключа — поэтому он открыт.
         Одноразовый state защищает от подделки: без него код подтверждения не принимается. */
      /* Callback Google: обмен кода на refresh-токен и подключение канала. */
      if (path === '/v1/youtube/oauth/callback' && method === 'GET') {
        const code = String(url.searchParams.get('code') || '');
        const state = String(url.searchParams.get('state') || '');
        const pending = oauthPending.get(state) || null;
        const redirect = (target) => {
          res.writeHead(302, { location: target });
          return res.end();
        };
        if (!pending) return redirect('/youtube?oauth=unknown');
        if (Date.now() - pending.createdAt > OAUTH_TTL_MS) { oauthPending.delete(state); return redirect('/youtube?oauth=expired'); }
        if (!code) { oauthPending.delete(state); return redirect('/youtube?oauth=denied'); }
        const tenantId = pending.tenantId;
        try {
          const token = await exchangeCode({
            code,
            clientId: pending.clientId,
            clientSecret: pending.clientSecret,
            redirectUri: 'http://127.0.0.1:' + config.port + '/v1/youtube/oauth/callback',
          });
          dispatcher.upsertIntegration({
            tenantId, kind: 'youtube', name: 'youtube',
            config: {
              clientId: pending.clientId,
              clientSecret: pending.clientSecret,
              refreshToken: token.refresh_token,
              channelId: pending.channelId,
              channelName: pending.channelName,
              videoIds: [],
              style: {},
            },
            actor: 'oauth',
          });
          if (pending.telegramToken) {
            dispatcher.upsertIntegration({
              tenantId, kind: 'telegram', name: 'telegram',
              config: { token: pending.telegramToken, chatId: pending.telegramChatId },
              actor: 'oauth',
            });
          }
          oauthPending.delete(state);
          store.audit({ tenantId, actor: 'oauth', action: 'youtube.channel_connected', entityType: 'youtube', entityId: 'youtube', payload: { channelId: pending.channelId } });
          return redirect('/youtube?oauth=ok');
        } catch (error) {
          oauthPending.delete(state);
          store.audit({ tenantId, actor: 'oauth', action: 'youtube.channel_connect_failed', entityType: 'youtube', entityId: 'youtube', payload: { error: error.message } });
          return redirect('/youtube?oauth=error');
        }
      }
      const auth = store.authenticate(req.headers.authorization);
      require(auth, 401, 'unauthorized', 'Valid bearer API key is required');
      const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await bodyJson(req, config.bodyLimit) : {};
      const actor = auth.user_id, tenantId = auth.tenant_id;
      const role = (minimum) => require(ROLE[auth.role] >= ROLE[minimum], 403, 'forbidden', `Requires ${minimum} role`);
      const match = (pattern) => matchPath(path, pattern);

      if (path === '/v1/me' && method === 'GET') return send(res, 200, { tenantId, userId: actor, role: auth.role, email: auth.email, name: auth.name });
      if (path === '/v1/tenants' && method === 'POST') {
        role('owner');
        const newTenantId = id('tenant'), newUserId = id('user'), time = nowIso();
        store.run('INSERT INTO tenants(id,name,region,created_at) VALUES (?,?,?,?)', newTenantId, requiredString(body.name, 'name', 300), optionalString(body.region, 'region', 200), time);
        store.run('INSERT INTO users(id,tenant_id,email,name,role,created_at) VALUES (?,?,?,?,?,?)', newUserId, newTenantId, requiredString(body.email, 'email', 320), requiredString(body.adminName, 'adminName', 300), 'owner', time);
        const apiKey = store.createApiKey({ tenantId: newTenantId, userId: newUserId, name: 'Owner API key', role: 'owner' });
        return send(res, 201, { tenantId: newTenantId, userId: newUserId, apiKey: apiKey.key, warning: 'Save API key now; only its hash is stored' });
      }
      if (path === '/v1/catalog' && method === 'GET') return send(res, 200, { agents: catalog.map(publicAgent), custom: store.all("SELECT id,slug,version,status,digest,created_at FROM agent_versions WHERE status='active'") });
      if (path === '/v1/packages' && method === 'GET') return send(res, 200, { packages });
      /* Автопилот: текст договора или черновика -> готовое решение для клиента. */
      if (path === '/v1/auto/design' && method === 'POST') {
        role('operator');
        const description = String(body.description || '').trim();
        require(description, 422, 'validation_error', 'Описание задачи обязательно');
        const observation = {
          processCode: 'client_request',
          description,
          evidence: { source: String(body.source || 'crm-contract'), observedAt: new Date().toISOString() },
        };
        const analysis = director.analyze({ tenantId, observations: [observation], actor });
        /* Ниша выводится из разбора текста: invoice-ocr -> invoice. */
        const inferred = inferNiche((analysis.recommendations || []).map((item) => item.agentSlug));
        const niche = String(body.niche || '').trim() || inferred || 'custom';
        const task = developerExchange.taskTemplate(niche);
        const scaffold = developerExchange.scaffold(niche);
        return send(res, 200, Object.assign({ ok: true }, designSolution({ description, analysis, task, scaffold, catalog })));
      }
      /* Автопилот: собрать агента под заказную разработку, выполнить и проверить. */
      if (path === '/v1/auto/build' && method === 'POST') {
        role('operator');
        const description = String(body.description || '').trim();
        require(description, 422, 'validation_error', 'Описание задачи обязательно');
        const niche = String(body.niche || '').trim() || 'custom';
        const scaffold = developerExchange.scaffold(niche);
        let built = null;
        try {
          built = await buildCustomAgent({ description, scaffold, model });
        } catch (error) {
          if (error && error.status === 503) {
            return send(res, 503, { ok: false, code: 'model_unavailable', message: 'Локальная модель недоступна — собирать агента под заказ пока нечем' });
          }
          throw error;
        }
        const observation = {
          processCode: 'client_request',
          description,
          evidence: { source: String(body.source || 'crm-contract'), observedAt: new Date().toISOString() },
        };
        let run = { ok: false };
        try {
          const execution = await runDeclarative(built.manifest, { observation }, { tenantId, actor, model, knowledge, store });
          run = { ok: true, output: execution.output };
        } catch (error) {
          run = { ok: false, error: error.message };
        }
        return send(res, 200, {
          ok: run.ok,
          manifest: built.manifest,
          objective: built.objective,
          checklist: built.checklist,
          run,
          verification: {
            done: run.ok,
            rule: 'Задание выполнено, когда агент отработал на переданном наблюдении, а ответ прошёл свою схему.',
          },
        });
      }
      if (path === '/v1/objects' && method === 'POST') { role('operator'); return send(res, 201, director.upsertObject({ tenantId, kind: body.kind, externalId: body.externalId, data: body.data, provenance: body.provenance, actor })); }
      if (path === '/v1/director/analyze' && method === 'POST') { role('operator'); return send(res, 200, director.analyze({ tenantId, observations: body.observations, actor })); }
      if (path === '/v1/installations/quote' && method === 'POST') { role('operator'); return send(res, 201, billing.quote({ tenantId, agentSlug: body.agentSlug, trialDays: body.trialDays ?? 7, monthlyMinor: body.monthlyMinor, unitPriceMinor: body.unitPriceMinor, actor })); }
      if (path === '/v1/packages/quote' && method === 'POST') { role('operator'); return send(res, 201, billing.packageQuote({ tenantId, packageSlug: body.packageSlug, packages, trialDays: body.trialDays ?? 7, actor })); }
      if (path === '/v1/installations' && method === 'GET') return send(res, 200, { installations: store.all('SELECT * FROM installations WHERE tenant_id=? ORDER BY created_at DESC', tenantId) });
      /* Будильник на ПК клиента: агент ставит звонок, окно на компьютере забирает список. */
      const runAlarm = async (input) => {
        const execution = await runAgent({
          slug: 'alarm-clock',
          input,
          context: { tenantId, actor, model, knowledge, store, dispatcher, jobId: null, director, orchestrator },
          store,
        });
        return execution.output || {};
      };
      const alarmBody = (body) => ({
        action: optionalString(body.action, 'action', 40) || '',
        message: optionalString(body.message, 'message', 2000) || '',
        hour: body.hour === undefined || body.hour === null || body.hour === '' ? '' : body.hour,
        minute: body.minute === undefined || body.minute === null || body.minute === '' ? '' : body.minute,
        label: optionalString(body.label, 'label', 200) || '',
        repeat: optionalString(body.repeat, 'repeat', 40) || '',
        days: Array.isArray(body.days) ? body.days : [],
        alarmId: optionalString(body.alarmId, 'alarmId', 120) || '',
        minutes: body.minutes === undefined || body.minutes === null || body.minutes === '' ? '' : body.minutes,
      });
      if (path === '/v1/alarms' && method === 'GET') {
        role('viewer');
        const output = await runAlarm({ action: 'list' });
        return send(res, 200, { ok: true, alarms: output.alarms || [], count: output.count || 0, message: output.message || '' });
      }
      if (path === '/v1/alarms/due' && method === 'GET') {
        role('viewer');
        const output = await runAlarm({ action: 'due' });
        return send(res, 200, { ok: true, alarms: output.alarms || [], count: output.count || 0 });
      }
      if (path === '/v1/alarms' && method === 'POST') {
        role('operator');
        const output = await runAlarm(alarmBody(body));
        return send(res, 200, {
          ok: true,
          status: output.status || '',
          alarm: output.alarm || null,
          alarms: output.alarms || [],
          question: output.question || null,
          message: output.message || '',
        });
      }
      const alarmSnooze = match('/v1/alarms/:id/snooze');
      if (alarmSnooze && method === 'POST') {
        role('operator');
        const output = await runAlarm({ action: 'snooze', alarmId: alarmSnooze.id, minutes: body.minutes });
        return send(res, 200, { ok: true, status: output.status || '', alarm: output.alarm || null, message: output.message || '' });
      }
      const alarmDismiss = match('/v1/alarms/:id/dismiss');
      if (alarmDismiss && method === 'POST') {
        role('operator');
        const output = await runAlarm({ action: 'dismiss', alarmId: alarmDismiss.id });
        return send(res, 200, { ok: true, status: output.status || '', alarm: output.alarm || null, message: output.message || '' });
      }
      const alarmCancel = match('/v1/alarms/:id/cancel');
      if (alarmCancel && method === 'POST') {
        role('operator');
        const output = await runAlarm({ action: 'cancel', alarmId: alarmCancel.id });
        return send(res, 200, { ok: true, status: output.status || '', alarm: output.alarm || null, message: output.message || '' });
      }

      if (path === '/v1/entitlements' && method === 'GET') {
        role('operator');
        const rows = store.all('SELECT * FROM installations WHERE tenant_id=? ORDER BY created_at DESC', tenantId);
        return send(res, 200, {
          entitlements: rows.map((row) => ({ ...evaluateEntitlement(row), status: row.status, trialDays: row.trial_ends_at ? Math.max(0, Math.ceil((new Date(row.trial_ends_at) - Date.now()) / 86400000)) : 0 })),
          checkedAt: nowIso(),
        });
      }

      /* ---- контур качества: обратная связь → 5 почему → фикс → проверка ---- */
      if (path === '/v1/feedback' && method === 'POST') {
        role('operator');
        const severity = body.severity || 'medium';
        const record = quality.submit({
          tenantId, actor,
          agentSlug: body.agentSlug, symptom: body.symptom, severity,
          context: body.context || {}, source: body.source || 'client', channel: body.channel || '',
        });
        /* Дублируем обращение в CRM: студия разбирает его там. */
        const delivery = await forwardFeedback({
          agentSlug: body.agentSlug, symptom: body.symptom, severity, context: body.context || {},
        });
        return send(res, 201, { ...record, delivery: { ok: delivery.ok, id: delivery.id || null, reason: delivery.reason || null } });
      }
      if (path === '/v1/feedback' && method === 'GET') {
        role('operator');
        return send(res, 200, { feedback: quality.feedbackList({ tenantId, status: body.status || undefined }) });
      }
      if (path === '/v1/improvements' && method === 'GET') {
        role('operator');
        return send(res, 200, { tasks: quality.list({ tenantId, status: body.status || undefined, agentSlug: body.agentSlug || undefined }) });
      }
      const improvementAnswer = match('/v1/improvements/:id/answer');
      if (improvementAnswer && method === 'POST') {
        role('operator');
        return send(res, 200, quality.answer({ tenantId, actor, taskId: improvementAnswer.id, answer: body.answer, source: body.source || 'studio' }));
      }
      const improvementResolve = match('/v1/improvements/:id/resolve');
      if (improvementResolve && method === 'POST') {
        role('operator');
        return send(res, 200, quality.resolve({
          tenantId, actor, taskId: improvementResolve.id,
          rootCause: body.rootCause, fix: body.fix || {}, verification: body.verification || {},
        }));
      }
      const selfcheckAgent = match('/v1/agents/:slug/selfcheck');
      if (selfcheckAgent && method === 'POST') {
        role('operator');
        return send(res, 200, await quality.selfcheck({ tenantId, actor, agentSlug: selfcheckAgent.slug }));
      }
      if (path === '/v1/feed' && method === 'GET') {
      const row = store.get('SELECT value FROM meta WHERE key=?', 'client_feed');
      let feed = null;
      try { feed = row ? JSON.parse(row.value) : null; } catch (e) { feed = null; }
      return send(res, 200, { ok: true, feed: feed || { requests: [], task: null } });
    }
    if (path === '/v1/setup/state' && method === 'GET') {
        role('operator');
        const installations = store.all('SELECT * FROM installations WHERE tenant_id=? ORDER BY created_at DESC', tenantId);
        const health = await model.health({ refresh: true });
        return send(res, 200, {
          model: { ...modelView(health), baseUrl: config.model.baseUrl, kind: 'local' },
          agents: installations.map((row) => ({ slug: row.agent_slug, status: row.status, trialEndsAt: row.trial_ends_at })),
          checkedAt: new Date().toISOString(),
        });
      }
      if (path === '/v1/setup/sync' && method === 'POST') {
        role('operator');
        const result = await refreshEntitlements({ store, url: config.entitlementUrl });
        const installations = store.all('SELECT * FROM installations WHERE tenant_id=? ORDER BY created_at DESC', tenantId);
        return send(res, 200, {
          synced: result.updated || 0,
          state: result.state || null,
          entitlements: installations.map((row) => evaluateEntitlement(row)),
        });
      }
      if (path === '/v1/setup/verify' && method === 'POST') {
        role('operator');
        const installations = store.all('SELECT * FROM installations WHERE tenant_id=? ORDER BY created_at DESC', tenantId);
        const results = [];
        for (const row of installations) {
          try {
            const report = await quality.selfcheck({ tenantId, actor, agentSlug: row.agent_slug });
            results.push({
              slug: row.agent_slug,
              ok: report.ok,
              total: report.total,
              passed: report.passed,
              skipped: report.skipped,
              needsModel: report.cases.some((item) => item.skipped),
            });
          } catch (error) {
            results.push({ slug: row.agent_slug, ok: false, error: error.message });
          }
        }
        return send(res, 200, {
          total: results.length,
          ready: results.filter((item) => item.ok).length,
          modelReady: (await model.health()).available === true,
          results,
        });
      }
      if (path === '/v1/jobs' && method === 'POST') { role('operator'); return send(res, 202, orchestrator.enqueue({ tenantId, agentSlug: body.agentSlug, type: body.type, payload: body.payload || {}, idempotencyKey: body.idempotencyKey, priority: body.priority, dependsOn: body.dependsOn || [], maxAttempts: body.maxAttempts, runAt: body.runAt, actor, autonomous: body.autonomous === true })); }
      let m;
      if ((m = match('/v1/jobs/:id')) && method === 'GET') return send(res, 200, jobView(store.get('SELECT * FROM jobs WHERE id=? AND tenant_id=?', m.id, tenantId)));
      if (path === '/v1/jobs/drain' && method === 'POST') { role('admin'); return send(res, 200, { results: await orchestrator.drain(body.concurrency || config.workerConcurrency, body.maxJobs || 1000) }); }
      if (path === '/v1/pools' && method === 'POST') { role('operator'); return send(res, 201, orchestrator.createPool({ tenantId, name: requiredString(body.name, 'name', 300), description: body.description, mode: body.mode || 'approval', members: body.members || [], actor })); }
      if ((m = match('/v1/pools/:id/messages')) && method === 'POST') { role('operator'); return send(res, 202, orchestrator.poolMessage({ tenantId, poolId: m.id, body: body.body, channel: body.channel || 'api', externalId: body.externalId || null, inputs: body.inputs || {}, eventId: body.eventId, actor })); }
      if ((m = match('/v1/conversations/:id/messages')) && method === 'GET') return send(res, 200, { messages: store.all('SELECT * FROM messages WHERE conversation_id=? AND tenant_id=? ORDER BY created_at', m.id, tenantId) });
      if (path === '/v1/approvals' && method === 'GET') return send(res, 200, { approvals: store.all('SELECT * FROM approvals WHERE tenant_id=? ORDER BY created_at DESC LIMIT 500', tenantId) });
      if ((m = match('/v1/approvals/:id/approve')) && method === 'POST') { role('operator'); return send(res, 200, await orchestrator.approve({ tenantId, approvalId: m.id, expectedDigest: body.digest, actor })); }
      if ((m = match('/v1/approvals/:id/reject')) && method === 'POST') { role('operator'); return send(res, 200, orchestrator.reject({ tenantId, approvalId: m.id, reason: body.reason, actor })); }
      if (path === '/v1/stop' && method === 'POST') { role('admin'); return send(res, 200, orchestrator.stop(tenantId, body.reason, actor)); }
      if (path === '/v1/integrations' && method === 'POST') { role('admin'); return send(res, 201, dispatcher.upsertIntegration({ tenantId, kind: body.kind, name: body.name, config: body.config, actor })); }
      if ((m = match('/v1/integrations/:id/test')) && method === 'POST') { role('admin'); return send(res, 200, await dispatcher.test(m.id, tenantId)); }
      if (path === '/v1/packages/upload' && method === 'POST') { role('developer'); return send(res, 201, uploadPackage(Buffer.from(requiredString(body.zipBase64, 'zipBase64', 100000000), 'base64'))); }
      if (path === '/v1/packages/import' && method === 'POST') {
        role('developer');
        const parsed = assertAllowedUrl(requiredString(body.url, 'url', 2000), config.allowedEndpoints);
        const response = await fetch(parsed, { redirect: 'error', signal: AbortSignal.timeout(60000) });
        require(response.ok, 502, 'package_download_failed', `Package URL returned ${response.status}`);
        const buffer = Buffer.from(await response.arrayBuffer());
        require(buffer.length <= 100000000, 422, 'zip_limit', 'Package download exceeds limit');
        return send(res, 201, uploadPackage(buffer));
      }
      if (path === '/v1/agent-versions' && method === 'GET') { role('developer'); return send(res, 200, { versions: store.all(auth.role === 'developer' ? 'SELECT id,slug,version,status,digest,created_at FROM agent_versions WHERE developer_id=?' : 'SELECT id,slug,version,status,digest,created_at FROM agent_versions', ...(auth.role === 'developer' ? [actor] : [])) }); }
      if ((m = match('/v1/agent-versions/:id/moderate')) && method === 'POST') {
        role('admin'); require(['active', 'rejected', 'disabled'].includes(body.status), 422, 'validation_error', 'Invalid moderation status');
        const version = store.get('SELECT * FROM agent_versions WHERE id=?', m.id); require(version, 404, 'version_not_found', 'Agent version not found');
        store.run('UPDATE agent_versions SET status=?,moderation_reason=?,moderated_at=? WHERE id=?', body.status, body.reason || null, nowIso(), m.id);
        store.audit({ tenantId: version.tenant_id, actor, action: 'agent.moderated', entityType: 'agent_version', entityId: m.id, payload: { status: body.status, reason: body.reason } });
        return send(res, 200, { id: m.id, status: body.status });
      }
      if (path === '/v1/developer/dashboard' && method === 'GET') { role('developer'); return send(res, 200, billing.developerDashboard(tenantId, actor)); }
      if (path === '/v1/partners' && method === 'POST') {
        role('admin'); const partnerId = id('partner');
        store.run('INSERT INTO partners(id,tenant_id,owner_user_id,name,code,region,commission_bps,created_at) VALUES (?,?,?,?,?,?,?,?)', partnerId, tenantId, actor, requiredString(body.name, 'name', 300), requiredString(body.code, 'code', 100), optionalString(body.region, 'region', 200), body.commissionBps ?? 3000, nowIso());
        if (body.referredTenantId) store.run('INSERT INTO referrals(id,partner_id,referred_tenant_id,source,created_at) VALUES (?,?,?,?,?)', id('referral'), partnerId, body.referredTenantId, body.source || '', nowIso());
        return send(res, 201, { partnerId });
      }
      if ((m = match('/v1/partners/:id/dashboard')) && method === 'GET') { role('partner'); return send(res, 200, billing.partnerDashboard(tenantId, m.id)); }
      if (path === '/v1/privacy/consent' && method === 'POST') { role('admin'); privacy.setConsent(tenantId, body.enabled === true, actor); return send(res, 200, { enabled: body.enabled === true }); }
      if (path === '/v1/privacy/signals' && method === 'POST') { role('operator'); return send(res, 201, privacy.createSignal({ tenantId, niche: body.niche, payload: body.payload, actor })); }
      if (path === '/v1/market/export' && method === 'POST') { role('admin'); return send(res, 200, privacy.buildExport(body.niche)); }
      if (path === '/v1/market/overview' && method === 'GET') return send(res, 200, { market: privacy.overview(url.searchParams.get('niche')) });
      if (path === '/v1/knowledge/documents' && method === 'POST') { role('operator'); return send(res, 201, knowledge.ingest({ tenantId, title: body.title, sourceUri: body.sourceUri, text: body.text, actor })); }
      if (path === '/v1/knowledge/query' && method === 'POST') return send(res, 200, await knowledge.answer({ tenantId, query: body.query, useModel: body.useModel === true }));
      if (path === '/v1/schedules' && method === 'POST') { role('operator'); return send(res, 201, orchestrator.schedule({ tenantId, agentSlug: body.agentSlug, type: body.type, payload: body.payload || {}, intervalSeconds: body.intervalSeconds, actor })); }
      /* Управление YouTube-агентом: режим, отчёт, состояние, ручной опрос. */
      if (path === '/v1/schedules' && method === 'GET') { role('viewer'); return send(res, 200, { schedules: store.all('SELECT id,agent_slug,type,interval_seconds,enabled,last_run_at,next_run_at FROM schedules WHERE tenant_id=? ORDER BY created_at', tenantId) }); }
      if (path === '/v1/site-requests/digest' && method === 'POST') {
        role('operator');
        const execution = await runAgent({
          slug: 'site-requests',
          input: { digestOnly: true },
          context: { tenantId, actor, model, knowledge, store, dispatcher, jobId: null, director, orchestrator },
          store,
        });
        const output = execution.output || {};
        return send(res, 200, { ok: true, digest: output.digest || null, text: output.text || '', delivery: output.delivery || null });
      }
      if (path === '/v1/site-requests' && method === 'GET') { role('viewer'); return send(res, 200, { requests: store.all("SELECT id,session_id,status,name,contact,need,quantity,priority,created_at FROM site_requests WHERE tenant_id=? ORDER BY created_at DESC LIMIT 50", tenantId) }); }
      if (path === '/v1/youtube/status' && method === 'GET') { role('viewer'); return send(res, 200, youtubeStatus(tenantId)); }
      if (path === '/v1/youtube/mode' && method === 'GET') { role('viewer'); return send(res, 200, { mode: youtubeStatus(tenantId).mode, modeLabel: youtubeStatus(tenantId).modeLabel }); }
      if (path === '/v1/youtube/mode' && method === 'POST') {
        role('operator');
        const mode = requiredString(body.mode, 'mode', 20);
        require(MODES.includes(mode), 422, 'validation_error', `Неизвестный режим: ${mode}. Доступны: ${MODES.join(', ')}`);
        const { settings } = youtube.settings(tenantId);
        settings.setMode(mode);
        settings.markManualModeChange();
        return send(res, 200, { mode, modeLabel: MODE_LABELS[mode] });
      }
      if (path === '/v1/youtube/report' && method === 'GET') { role('viewer'); return send(res, 200, youtubeReport(tenantId)); }
      /* OAuth прямо в панели: клиент нажимает «Разрешить» в Google — и канал подключён. */
      if (path === '/v1/youtube/oauth/start' && method === 'POST') {
        role('admin');
        const clientId = String(body.clientId || '').trim();
        const clientSecret = String(body.clientSecret || '').trim();
        require(clientId && clientSecret, 422, 'validation_error', 'Нужны Client ID и Client Secret');
        const state = randomUUID();
        const pending = {
          tenantId,
          clientId, clientSecret, state,
          channelId: String(body.channelId || '').trim(),
          channelName: String(body.channelName || '').trim(),
          telegramToken: String(body.telegramToken || '').trim(),
          telegramChatId: String(body.telegramChatId || '').trim(),
          createdAt: Date.now(),
        };
        for (const [key, value] of oauthPending) if (Date.now() - value.createdAt > OAUTH_TTL_MS) oauthPending.delete(key);
        oauthPending.set(state, pending);
        const redirectUri = 'http://127.0.0.1:' + config.port + '/v1/youtube/oauth/callback';
        return send(res, 200, {
          state,
          url: consentUrl({ clientId, redirectUri, state }),
          redirectUri,
          note: 'Откроется страница Google. Нажмите «Разрешить» — это единственное действие.',
        });
      }
      /* Подключение канала прямо из панели: клиенту не нужно править файлы. */
      if (path === '/v1/youtube/connect' && method === 'POST') {
        role('admin');
        const youtubeConfig = {
          clientId: String(body.clientId || '').trim(),
          clientSecret: String(body.clientSecret || '').trim(),
          refreshToken: String(body.refreshToken || '').trim(),
          channelId: String(body.channelId || '').trim(),
          channelName: String(body.channelName || '').trim(),
          videoIds: Array.isArray(body.videoIds) ? body.videoIds : [],
          style: body.style && typeof body.style === 'object' ? body.style : {},
          mock: body.mock === true,
        };
        require(youtubeConfig.clientId && youtubeConfig.clientSecret && youtubeConfig.refreshToken, 422, 'validation_error', 'Нужны clientId, clientSecret и refreshToken');
        dispatcher.upsertIntegration({ tenantId, kind: 'youtube', name: 'youtube', config: youtubeConfig, actor });
        let telegramOk = false;
        if (body.telegramToken) {
          dispatcher.upsertIntegration({ tenantId, kind: 'telegram', name: 'telegram', config: { token: String(body.telegramToken).trim(), chatId: String(body.telegramChatId || '').trim() }, actor });
          telegramOk = true;
        }
        const integrationId = dispatcher.resolveIntegrationId(tenantId, 'youtube');
        const check = integrationId ? await dispatcher.test(integrationId, tenantId).catch((error) => ({ ok: false, reason: error.message })) : { ok: false, reason: 'integration_not_found' };
        return send(res, 200, { ok: true, telegram: telegramOk, youtube: youtubeConfig.channelId || 'подключён', check });
      }
      /* База знаний: чтение и сохранение файлов из браузера. */
      if (path === '/v1/youtube/knowledge' && method === 'GET') {
        role('viewer');
        const dir = config.youtube?.knowledgeDir || '';
        const files = listKnowledgeFiles(dir).map((file) => ({
          name: file.split(/[\\/]/).pop(),
          content: readFileSync(file, 'utf8'),
        }));
        return send(res, 200, { files, dir });
      }
      if (path === '/v1/youtube/knowledge' && method === 'POST') {
        role('operator');
        const name = String(body.name || '').trim();
        require(/^[a-zA-Z0-9а-яА-ЯёЁ_.-]{1,60}\.md$/.test(name), 422, 'validation_error', 'Имя файла: буквы, цифры, дефис, .md');
        const dir = config.youtube?.knowledgeDir || '';
        require(dir, 422, 'knowledge_dir_missing', 'Папка базы знаний не настроена');
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, name), String(body.content || ''), 'utf8');
        const result = loadKnowledge({ store, knowledge, knowledgeDir: dir, tenantId, actor });
        return send(res, 200, { ok: true, ingested: result.ingested, skipped: result.skipped });
      }
      /* Комментарий автора под новым роликом: 2-3 варианта, владелец выбирает и закрепляет вручную. */
      if (path === '/v1/youtube/author-comment' && method === 'POST') {
        role('operator');
        const { prepareAuthorComments } = await import('./youtube/author-comment.mjs');
        const { searchKnowledge } = await import('./youtube/knowledge.mjs');
        const citations = searchKnowledge({ knowledge, tenantId, query: String(body.title || body.summary || ''), limit: 3 });
        const prepared = await prepareAuthorComments({
          model,
          video: { id: body.videoId || '', title: body.title || '' },
          summary: body.summary || '',
          citations,
          service: body.service || '',
        });
        await telegramBot.send(null, [
          'Комментарий автора под новым роликом — выберите вариант и закрепите его вручную:',
          ...prepared.variants.map((variant, index) => (index + 1) + '. [' + variant.kindLabel + '] ' + variant.text),
        ].join('\n'));
        return send(res, 200, prepared);
      }
      if (path === '/v1/youtube/poll' && method === 'POST') {
        role('operator');
        const job = orchestrator.enqueue({ tenantId, agentSlug: 'youtube-comments', type: 'run', payload: body.payload || {}, idempotencyKey: 'yt-poll:' + id('k'), actor });
        return send(res, 202, { jobId: job.id, status: job.status });
      }
      if (path === '/v1/usage' && method === 'POST') { role('admin'); return send(res, 201, billing.recordUsage({ tenantId, agentSlug: body.agentSlug, unit: body.unit || 'run', quantity: body.quantity || 1, idempotencyKey: body.idempotencyKey, unitPriceMinor: body.unitPriceMinor })); }
      if ((m = match('/v1/invoices/:slug')) && method === 'POST') { role('admin'); return send(res, 201, billing.issueInvoice({ tenantId, agentSlug: m.slug, period: body.period, actor })); }
      if ((m = match('/v1/invoices/:id/paid')) && method === 'POST') { role('admin'); return send(res, 200, billing.markPaid({ tenantId, invoiceId: m.id, externalReceipt: body.externalReceipt, actor })); }
      if (path === '/v1/metrics' && method === 'POST') { role('operator'); const metricId = id('metric'); store.run('INSERT INTO metrics(id,tenant_id,installation_id,agent_slug,name,value,evidence_json,observed_at) VALUES (?,?,?,?,?,?,?,?)', metricId, tenantId, body.installationId || null, requiredString(body.agentSlug, 'agentSlug', 100), requiredString(body.name, 'name', 100), body.value, canonicalJson(body.evidence || {}), body.observedAt || nowIso()); return send(res, 201, { metricId }); }
      if ((m = match('/v1/director/efficiency/:slug')) && method === 'GET') return send(res, 200, director.efficiency(tenantId, m.slug));
      if (path === '/v1/audit/verify' && method === 'GET') return send(res, 200, store.verifyAudit(tenantId));
      if (path === '/v1/artifacts' && method === 'GET') return send(res, 200, { artifacts: store.all('SELECT id,job_id,kind,uri,metadata_json,created_at FROM artifacts WHERE tenant_id=? ORDER BY created_at DESC LIMIT 500', tenantId) });
      if ((m = match('/v1/artifacts/:id')) && method === 'GET') { const artifact = store.get('SELECT * FROM artifacts WHERE id=? AND tenant_id=?', m.id, tenantId); require(artifact, 404, 'artifact_not_found', 'Artifact not found'); return send(res, 200, { ...artifact, content: parseJson(artifact.content_json), metadata: parseJson(artifact.metadata_json, {}) }); }
      if (path === '/v1/developer/opportunities' && method === 'GET') { role('developer'); return send(res, 200, { opportunities: developerExchange.opportunities(url.searchParams.get('niche')) }); }
      if ((m = match('/v1/developer/briefs/:niche')) && method === 'GET') { role('developer'); return send(res, 200, developerExchange.brief(m.niche)); }
      if ((m = match('/v1/developer/scaffold/:niche')) && method === 'GET') { role('developer'); return send(res, 200, { manifest: developerExchange.scaffold(m.niche) }); }
      if (path === '/v1/director/submissions' && method === 'GET') { role('operator'); return send(res, 200, { submissions: store.all("SELECT id,tenant_id,slug,version,developer_id,status,digest,created_at FROM agent_versions WHERE status IN ('moderation','active') ORDER BY created_at DESC") }); }
      if ((m = match('/v1/director/submissions/:id/accept')) && method === 'POST') {
        role('admin');
        const version = store.get('SELECT * FROM agent_versions WHERE id=?', m.id);
        require(version, 404, 'version_not_found', 'Submission not found');
        store.run("UPDATE agent_versions SET status='active',moderated_at=?,moderation_reason=NULL WHERE id=?", nowIso(), m.id);
        store.audit({ tenantId: version.tenant_id, actor, action: 'agent.moderated', entityType: 'agent_version', entityId: m.id, payload: { status: 'active', via: 'director' } });
        return send(res, 200, billing.quote({ tenantId, agentSlug: version.slug, actor, trialDays: body.trialDays ?? 7 }));
      }
      if (path === '/v1/host/discover' && method === 'POST') { role('operator'); const result = await hostFor(body.roots, body.policy).discover(); return send(res, 200, result); }
      if (path === '/v1/host/inventory' && method === 'GET') { role('viewer'); const latest = hostFor().latest(); return send(res, 200, { ...latest, files: latest.files.slice(0, Number(url.searchParams.get('limit') || 1000)) }); }
      if (path === '/v1/host/watch/start' && method === 'POST') { role('operator'); await hostFor(body.roots, body.policy).start(); return send(res, 202, { watching: true, intervalMs: config.hostScanIntervalMs }); }
      if (path === '/v1/host/watch/stop' && method === 'POST') { role('operator'); await hostFor().stop(); return send(res, 200, { watching: false }); }
      if (path === '/v1/host/changes' && method === 'GET') { role('viewer'); return send(res, 200, { changes: hostFor().changes() }); }
      if (path === '/v1/host/profiles' && method === 'GET') { role('admin'); return send(res, 200, { profiles: hostSystem.profiles() }); }
      if (path === '/v1/host/profiles' && method === 'POST') { role('owner'); const profile = hostSystem.registerProfile(body); store.audit({ tenantId, actor, action: 'host.profile_registered', entityType: 'host_profile', entityId: body.name, payload: { mutation: body.mutation === true, executable: body.executable, args: body.args } }); return send(res, 201, { profile }); }
      if ((m = match('/v1/host/system/:profile')) && method === 'POST') {
        role('operator');
        const profile = hostSystem.profiles()[m.profile];
        require(profile && !profile.mutation, 403, 'approval_required', 'Mutating profiles require host.command approval');
        return send(res, 200, await hostSystem.execute(m.profile, { input: body.input || '' }));
      }
      if (path === '/v1/host/effects' && method === 'POST') {
        role('admin');
        const result = await orchestrator.prepareEffect({ job: { id: null, tenant_id: tenantId, agent_slug: 'host-system', epoch: store.epoch() }, effect: { type: 'host.command', integration: body.integration || 'host-shell', payload: { profile: body.profile, input: body.input || '' }, consequential: true, idempotencyKey: body.idempotencyKey }, autonomous: body.autonomous === true, actor });
        return send(res, 202, result);
      }
      throw new HttpError(404, 'not_found', 'API route not found');

      function hostFor(roots = config.hostRoots, policy = {}) {
        const key = `${tenantId}:${(roots || config.hostRoots).join('|')}`;
        if (!hostClients.has(key)) hostClients.set(key, new HostClient({ store, knowledge, director, tenantId, roots: roots || config.hostRoots, policy, intervalMs: config.hostScanIntervalMs }));
        return hostClients.get(key);
      }

      function uploadPackage(buffer) {
        const parsed = parseAgentPackage(buffer, config), versionId = id('agent_version');
        store.run('INSERT INTO agent_versions(id,tenant_id,slug,version,developer_id,manifest_json,digest,signature,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', versionId, tenantId, parsed.manifest.slug, parsed.manifest.version, actor, canonicalJson(parsed.manifest), parsed.digest, parsed.manifest.signature || null, 'moderation', nowIso());
        store.audit({ tenantId, actor, action: 'agent.package_uploaded', entityType: 'agent_version', entityId: versionId, payload: { slug: parsed.manifest.slug, version: parsed.manifest.version, digest: parsed.digest } });
        return { id: versionId, slug: parsed.manifest.slug, version: parsed.manifest.version, digest: parsed.digest, status: 'moderation' };
      }
    } catch (error) {
      const status = error.status || 500;
      send(res, status, { error: { code: error.code || 'internal_error', message: status === 500 ? 'Internal server error' : error.message, ...(error.details ? { details: error.details } : {}), requestId } });
      if (status === 500 && config.logLevel !== 'silent') console.error(`[${requestId}]`, error);
    } finally {
      if (config.logLevel === 'debug') console.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
    }
  }

  const server = createServer(handler);
  const runtime = { store, model, knowledge, billing, director, privacy, dispatcher, orchestrator, developerExchange, hostSystem, quality, hostClients, handler, server, catalog, packages, youtube, telegramBot };
  /* Мост в CRM: ядро забирает задания автопилота, когда клиентский ПК на связи. */
  runtime.bridge = startBridge({ runtime, config });
  /* Бот запускается только если его явно включили: иначе клиент без бота не должен получать опросы. */
  if (config.youtube?.botEnabled || config.siteRequests?.botEnabled) telegramBot.start();
  return runtime;
}

function matchPath(path, pattern) {
  const expected = pattern.split('/').filter(Boolean), actual = path.split('/').filter(Boolean);
  if (expected.length !== actual.length) return null;
  const params = {};
  for (let i = 0; i < expected.length; i++) {
    if (expected[i].startsWith(':')) params[expected[i].slice(1)] = decodeURIComponent(actual[i]);
    else if (expected[i] !== actual[i]) return null;
  }
  return params;
}
async function bodyJson(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new HttpError(413, 'body_too_large', 'Request body exceeds limit'); chunks.push(chunk); }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON'); }
}
function send(res, status, data) { if (res.writableEnded) return; res.writeHead(status); res.end(JSON.stringify(data ?? {})); }
function rateLimit(store, key) { const now = Date.now(), record = store.get(key) || []; const recent = record.filter((time) => now - time < 600000); require(recent.length < 20, 429, 'rate_limited', 'Too many leads from this address'); recent.push(now); store.set(key, recent); }
function publicAgent(agent) { return { slug: agent.slug, name: agent.name, cluster: agent.cluster, description: agent.description, pricing: agent.pricing, launchDays: agent.launchDays, hardware: agent.hardware, advertised: { verified: false } }; }
function jobView(job) { require(job, 404, 'job_not_found', 'Job not found'); return { ...job, payload: parseJson(job.payload_json), result: parseJson(job.result_json), dependsOn: parseJson(job.depends_on_json, []) }; }
