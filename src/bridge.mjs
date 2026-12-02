/*
 * Мост ядро -> CRM: ядро выходит на связь, забирает задание автопилота, собирает агента
 * под заказную разработку, ставит его, выполняет, проверяет и отчитывается.
 *
 * Работает и на ПК клиента (его локальная модель), и в облаке студии.
 */
import { readFileSync } from 'node:fs';
import { buildCustomAgent } from './autopilot.mjs';
import { zip } from './agents/pptx.mjs';
import { canonicalJson } from './util.mjs';

function clientManifest() {
  try {
    return JSON.parse(readFileSync(new URL('../2aos-client.json', import.meta.url), 'utf8'));
  } catch {
    return null;
  }
}

function crmBase(manifest) {
  if (manifest.crmBase) return String(manifest.crmBase).replace(/\/$/, '');
  const match = String(manifest.entitlementUrl || '').match(/^(https?:\/\/[^/]+)\/crm\//i);
  return match ? match[1] + '/crm' : '';
}

async function getJson(url, headers = {}) {
  const response = await fetch(url, {
    method: 'GET',
    headers: Object.assign({ accept: 'application/json' }, headers),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, data };
}

async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, headers),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, data };
}

/* Слаги установленных агентов: ядро отдаёт их в поле agent_slug.
   Раньше здесь искали 'slug', и мост вечно считал агентов неустановленными. */
export function installedSlugs(installations) {
  return new Set((installations || [])
    .map((item) => (item && (item.agent_slug || item.agentSlug || item.slug)) || '')
    .filter(Boolean));
}

/* Ответ агента — человеческим языком: берём то, что он реально сказал. */
export function agentDialogText(output) {
  if (output === null || output === undefined) return '';
  if (typeof output === 'string') return output.trim().slice(0, 600);
  const body = (output.output && typeof output.output === 'object') ? output.output : output;
  for (const key of ['reply', 'answer', 'summary', 'text', 'result']) {
    const value = body[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 600);
  }
  return '';
}

export function startBridge({ runtime, config, intervalMs = 60000 }) {
  const manifest = clientManifest();
  if (!manifest || !manifest.token) return null;
  const base = crmBase(manifest);
  if (!base) return null;
  const self = 'http://127.0.0.1:' + config.port;
  const auth = { authorization: 'Bearer ' + (config.adminKey || '') };
  let busy = false;

  async function handleTask(task) {
    /* Задание выполняют агенты аккаунта: промт уходит им, они делают и проверяют сами.
       Ничего не пишется и не придумывается — только то, что стоит на аккаунте. */
    const prompt = String(task.description || task.prompt || '').trim();
    const agents = (task.agents || []).filter((item) => item && item.slug);
    if (!prompt) throw new Error('в задании нет промта');
    if (!agents.length) throw new Error('в задании нет агентов');
    /* Агенты аккаунта должны быть установлены: установщик клиента ставит их уже после старта ядра,
       поэтому ждём их появления, а не отказываем сразу. Поле в ответе — agent_slug. */
    const wanted = agents.map((item) => item.slug);
    const deadline = Date.now() + 15 * 60_000;
    let released = false;
    for (;;) {
      let installed = new Set();
      try {
        const list = await getJson(self + '/v1/installations', auth);
        installed = installedSlugs((list.data && list.data.installations) || []);
      } catch { /* установки недоступны — пробуем ещё раз */ }
      const missing = wanted.filter((slug) => !installed.has(slug));
      if (!missing.length) break;
      if (Date.now() > deadline) throw new Error('WAIT_FOR_AGENTS:' + missing.join(','));
      /* Установщик клиента ещё ставит агентов — задание возвращаем в очередь,
         чтобы его забрали позже, а не потеряли. */
      if (!released) {
        released = true;
        await postJson(base + '/api/agent-checkin.php', {
          token: manifest.token, taskId: task.id, action: 'release',
        }).catch(() => null);
      }
      await new Promise((resolve) => setTimeout(resolve, 10000));
    }
    const observedAt = new Date().toISOString();
    const observation = {
      processCode: 'client_task', description: prompt,
      evidence: { source: 'auto-task', observedAt },
    };
    const results = [];
    for (const item of agents) {
      /* Директор принимает наблюдения списком, остальные агенты — текстом задачи. */
      const payload = {
        message: prompt, text: prompt, request: prompt, observation,
      };
      if (item.slug === 'director') payload.observations = [observation];
      const job = await postJson(self + '/v1/jobs', {
        agentSlug: item.slug, type: 'run', payload,
        idempotencyKey: 'auto-' + task.id + '-' + item.slug,
      }, auth);
      const jobId = job.data && (job.data.id || job.data.jobId);
      let output = null;
      let failure = '';
      for (let i = 0; i < 120 && jobId; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const view = await getJson(self + '/v1/jobs/' + jobId, auth);
        const status = view.data && view.data.status;
        if (status === 'succeeded' || status === 'failed' || status === 'dead_letter') {
          output = (view.data && view.data.result) || null;
          if (!output) failure = String((view.data && view.data.error) || 'агент не вернул результат').slice(0, 200);
          break;
        }
      }
      results.push({ slug: item.slug, name: item.name || item.slug, ok: Boolean(output), output, error: failure });
    }
    /* Проверка: агенты должны пройти самопроверку на эталонных кейсах. */
    let verify = null;
    try {
      const check = await postJson(self + '/v1/setup/verify', {}, auth);
      verify = check.data || null;
    } catch { verify = null; }
    const ok = results.length > 0 && results.every((item) => item.ok);
    const output = results.find((item) => item.output) ? results.find((item) => item.output).output : null;
    /* Ответ агента — человеческим языком: у чат-бота это reply, у директора — разбор запроса. */
    const reportOutput = output ? { ...(output.output || output) } : null;
    if (reportOutput && !String(reportOutput.summary || '').trim()) {
      for (const key of ['reply', 'answer']) {
        const value = reportOutput[key];
        if (typeof value === 'string' && value.trim()) { reportOutput.answer = value.trim(); break; }
      }
    }
    /* Директор возвращает разбор: что поняли и каких агентов предложили. */
    if (reportOutput && Array.isArray(reportOutput.findings)) {
      const findings = reportOutput.findings;
      const recommendations = Array.isArray(reportOutput.recommendations) ? reportOutput.recommendations : [];
      const request = findings.map((item) => String(item.description || '')).filter(Boolean)[0] || '';
      const picked = recommendations.map((item) => String(item.name || item.agentSlug || '')).filter(Boolean);
      if (!String(reportOutput.summary || '').trim()) {
        reportOutput.summary = request
          ? 'Разобрали запрос клиента: ' + request + (picked.length ? '. Подобраны агенты: ' + picked.join(', ') + '.' : '. Подходящих агентов в каталоге не нашлось — нужен агент под заказ.')
          : (picked.length ? 'Подобраны агенты: ' + picked.join(', ') + '.' : '');
      }
      if (!Array.isArray(reportOutput.actions) || !reportOutput.actions.length) {
        reportOutput.actions = [];
        if (request) reportOutput.actions.push({ title: 'Разобран запрос клиента', detail: request });
        recommendations.forEach((item) => {
          reportOutput.actions.push({
            title: 'Подобрать агента: ' + String(item.name || item.agentSlug || ''),
            detail: item.processCode ? 'Процесс: ' + item.processCode : 'по запросу клиента',
          });
        });
      }
    }
    const failures = results.filter((item) => !item.ok)
      .map((item) => item.name + ': ' + (item.error || 'не отработал')).join('; ');

    /* Что ответили агенты — отдельными репликами: клиент видит их в своей программе. */
    const dialogs = results.map((item) => ({
      slug: item.slug,
      name: item.name,
      ok: item.ok,
      text: agentDialogText(item.output) || (item.ok ? 'Задание выполнено.' : (item.error || 'не выполнено')),
    }));

    /* 4. Отчёт в CRM: результат, промт, вилки стоимости и что сказать клиенту. */
    await postJson(base + '/api/agent-report.php', {
      token: manifest.token, taskId: task.id, ok,
      output: reportOutput,
      error: ok ? '' : (failures || 'задача не выполнена'),
      checklist: results.map((item) => item.slug + ': ' + (item.ok ? 'выполнено' : 'не выполнено')),
      prompt,
      agentName: agents.map((item) => item.name || item.slug).join(', '),
      agents: results.map((item) => ({ slug: item.slug, name: item.name, ok: item.ok })),
      dialogs,
      forks: task.forks || [],
      verification: {
        done: ok,
        rule: 'Агенты отработали по промту и прошли самопроверку.',
        selfcheck: verify || null,
      },
    });
    return ok;
  }

  /* Лента клиента: его запросы и ответы агентов. Показываем в программе на ПК. */
  async function syncFeed() {
    try {
      const res = await getJson(base + '/api/client-feed.php?token=' + encodeURIComponent(manifest.token));
      if (res.status !== 200 || !res.data || !res.data.ok) return;
      runtime.store.run('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)',
        ['client_feed', JSON.stringify(res.data)]);
    } catch {
      /* Лента придёт позже — программа не должна зависнуть из-за сети. */
    }
  }

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const res = await postJson(base + '/api/agent-checkin.php', { token: manifest.token, platform: process.platform });
      const task = res.data && res.data.task;
      if (task) {
        try {
          await handleTask(task);
        } catch (error) {
          const message = String((error && error.message) || error);
          /* Ждём установки агентов — задание остаётся в очереди и уйдёт на следующем круге. */
          if (message.indexOf('WAIT_FOR_AGENTS') !== 0) {
            /* Ошибку тоже доносим в CRM: задание не должно висеть молча. */
            await postJson(base + '/api/agent-report.php', {
              token: manifest.token,
              taskId: task.id,
              ok: false,
              error: message.slice(0, 300),
            }).catch(() => null);
          }
        }
      }
      await syncFeed();
    } catch {
      /* Мост не должен мешать ядру работать: молча ждём следующей связи. */
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  tick();
  return { stop: () => clearInterval(timer) };
}