import { canonicalJson, id, nowIso, optionalString, require, requiredString } from './util.mjs';
import { runAgent } from './agents/index.mjs';
import { loadProfile } from './siterequests/profile.mjs';

/**
 * Контур качества: обратная связь клиента → цепочка «5 почему» → доработка → проверка.
 *
 * Принципы:
 *  • ядро не выдумывает причины: цепочка заполняется по шагам, каждый уровень —
 *    отдельный подтверждённый ответ (от клиента, оператора или студии);
 *  • задача не закрывается без корневой причины, описания фикса и результата
 *    самопроверки агента (self-check по эталонным кейсам);
 *  • каждое действие попадает в hash-chain аудита.
 */

export const WHY_LEVELS = [
  { key: 'symptom', label: 'Симптом', question: 'Что именно видит пользователь?' },
  { key: 'immediate', label: 'Непосредственная причина', question: 'Почему это произошло в момент обращения?' },
  { key: 'systemic', label: 'Системная причина', question: 'Почему система или агент это допустили?' },
  { key: 'process', label: 'Причина в процессе', question: 'Почему это не было поймано раньше?' },
  { key: 'root', label: 'Корневая причина и контрмера', question: 'Что именно нужно изменить, чтобы это не повторилось?' },
];

const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const TASK_STATUS = ['open', 'diagnosed', 'fixing', 'fixed', 'verified', 'rejected'];

function levelIndex(key) {
  const index = WHY_LEVELS.findIndex((level) => level.key === key);
  return index < 0 ? 0 : index;
}

function evaluateAssertion(output, assertion) {
  const left = String(assertion.path || '').split('.').reduce((value, key) => (value == null ? undefined : value[key]), output);
  const right = assertion.value;
  switch (assertion.operator || 'not_empty') {
    case 'exists': return left !== undefined && left !== null;
    case 'equals': return canonicalJson(left) === canonicalJson(right);
    case 'not_equals': return canonicalJson(left) !== canonicalJson(right);
    case 'not_empty': return Array.isArray(left) ? left.length > 0 : Boolean(left && (left.length === undefined || left.length > 0));
    case 'contains': return Array.isArray(left) ? left.some((item) => canonicalJson(item) === canonicalJson(right)) : String(left || '').includes(String(right));
    case 'greater_than': return Number(left) > Number(right);
    case 'less_than': return Number(left) < Number(right);
    default: return false;
  }
}

export class Quality {
  constructor({ store, catalog, model, knowledge, director }) {
    this.store = store;
    this.director = director || null;
    this.catalog = catalog;
    this.model = model;
    this.knowledge = knowledge;
  }

  agent(slug) {
    return this.catalog.find((item) => item.slug === slug) || null;
  }

  /* ---------------------- приём обратной связи ---------------------- */
  submit({ tenantId, actor, agentSlug, symptom, severity = 'medium', context = {}, source = 'client', channel = '' }) {
    require(agentSlug, 422, 'agent_required', 'agentSlug is required');
    require(this.agent(agentSlug), 404, 'agent_not_found', 'Unknown agent');
    require(symptom, 422, 'symptom_required', 'symptom is required');
    require(SEVERITIES.includes(severity), 422, 'invalid_severity', `severity must be one of ${SEVERITIES.join(', ')}`);
    const time = nowIso();
    const feedbackId = id('fb'), taskId = id('task');
    const chain = WHY_LEVELS.map((level, index) => ({
      key: level.key,
      label: level.label,
      question: level.question,
      answer: index === 0 ? symptom : '',
      source: index === 0 ? source : '',
      confirmedAt: index === 0 ? time : null,
    }));
    this.store.transaction(() => {
      this.store.run(
        'INSERT INTO feedback(id,tenant_id,agent_slug,source,severity,symptom,context_json,channel,status,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        feedbackId, tenantId, agentSlug, source, severity, symptom, canonicalJson(context), channel, 'open', actor, time);
      this.store.run(
        'INSERT INTO improvement_tasks(id,feedback_id,tenant_id,agent_slug,chain_json,level,root_cause,fix_json,verification_json,status,owner,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        taskId, feedbackId, tenantId, agentSlug, canonicalJson(chain), 'immediate', '', '{}', '{}', 'open', '', time, time);
      this.store.audit({ tenantId, actor, action: 'feedback.submitted', entityType: 'feedback', entityId: feedbackId, payload: { agentSlug, severity, symptom } });
    });
    const task = this.task(tenantId, taskId);
    return {
      feedbackId,
      taskId,
      status: task.status,
      chain: task.chain,
      nextQuestion: task.nextQuestion,
      message: 'Спасибо: разбор зарегистрирован. Студия берёт задачу в работу и вернётся с проверкой.',
    };
  }

  /* ------------------ ответ на следующий уровень «почему» ------------------ */
  answer({ tenantId, actor, taskId, answer, source = 'studio' }) {
    require(answer, 422, 'answer_required', 'answer is required');
    const task = this.task(tenantId, taskId);
    require(task, 404, 'task_not_found', 'Improvement task not found');
    const chain = task.chain.map((item) => ({ ...item }));
    const current = levelIndex(task.level);
    const target = chain[current];
    require(target, 422, 'chain_exhausted', 'Chain is already complete');
    target.answer = String(answer);
    target.source = source;
    target.confirmedAt = nowIso();
    const next = chain[current + 1];
    const status = next ? (current + 1 >= levelIndex('root') ? 'diagnosed' : 'open') : 'diagnosed';
    this.store.transaction(() => {
      this.store.run('UPDATE improvement_tasks SET chain_json=?,level=?,status=?,updated_at=? WHERE id=? AND tenant_id=?',
        canonicalJson(chain), next ? next.key : 'root', status, nowIso(), taskId, tenantId);
      this.store.audit({ tenantId, actor, action: 'improvement.why_answered', entityType: 'improvement_task', entityId: taskId, payload: { level: target.key, source } });
    });
    const updated = this.task(tenantId, taskId);
    return { taskId, status: updated.status, chain: updated.chain, nextQuestion: updated.nextQuestion };
  }

  /* -------------------- фикс + обязательная проверка -------------------- */
  resolve({ tenantId, actor, taskId, rootCause, fix, verification }) {
    const task = this.task(tenantId, taskId);
    require(task, 404, 'task_not_found', 'Improvement task not found');
    require(rootCause, 422, 'root_cause_required', 'rootCause is required');
    require(fix && (fix.description || fix.prompt || fix.manifest || fix.code), 422, 'fix_required', 'fix.description is required');
    require(verification && (verification.ok === true || verification.ok === false), 422, 'verification_required', 'verification result is required');
    const chain = task.chain.map((item) => ({ ...item }));
    const root = chain.find((item) => item.key === 'root');
    if (root && !root.answer) {
      root.answer = rootCause;
      root.source = 'studio';
      root.confirmedAt = nowIso();
    }
    const status = verification.ok ? 'verified' : 'fixing';
    this.store.transaction(() => {
      this.store.run('UPDATE improvement_tasks SET chain_json=?,root_cause=?,fix_json=?,verification_json=?,status=?,owner=?,updated_at=? WHERE id=? AND tenant_id=?',
        canonicalJson(chain), rootCause, canonicalJson(fix), canonicalJson(verification), status, actor, nowIso(), taskId, tenantId);
      this.store.run("UPDATE feedback SET status=? WHERE id=?", verification.ok ? 'verified' : 'fixed', task.feedbackId);
      this.store.audit({ tenantId, actor, action: verification.ok ? 'improvement.verified' : 'improvement.fixed', entityType: 'improvement_task', entityId: taskId, payload: { rootCause, ok: verification.ok } });
    });
    const updated = this.task(tenantId, taskId);
    return { taskId, status: updated.status, chain: updated.chain };
  }

  task(tenantId, taskId) {
    const row = this.store.get('SELECT * FROM improvement_tasks WHERE id=? AND tenant_id=?', taskId, tenantId);
    if (!row) return null;
    const chain = JSON.parse(row.chain_json || '[]');
    const current = levelIndex(row.level);
    const next = chain[current];
    return {
      id: row.id,
      feedbackId: row.feedback_id,
      agentSlug: row.agent_slug,
      chain,
      level: row.level,
      status: row.status,
      rootCause: row.root_cause,
      fix: JSON.parse(row.fix_json || '{}'),
      verification: JSON.parse(row.verification_json || '{}'),
      owner: row.owner,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextQuestion: next && !next.answer ? next.question : null,
      complete: chain.every((item) => Boolean(item.answer)),
    };
  }

  list({ tenantId, status, agentSlug }) {
    const rows = this.store.all(
      `SELECT t.*, f.severity, f.symptom, f.source FROM improvement_tasks t
       JOIN feedback f ON f.id = t.feedback_id
       WHERE t.tenant_id = ? ${status ? 'AND t.status = ?' : ''} ${agentSlug ? 'AND t.agent_slug = ?' : ''}
       ORDER BY CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, t.created_at DESC`,
      ...[tenantId, status, agentSlug].filter((value) => value !== undefined));
    return rows.map((row) => ({
      id: row.id,
      feedbackId: row.feedback_id,
      agentSlug: row.agent_slug,
      severity: row.severity,
      symptom: row.symptom,
      source: row.source,
      chain: JSON.parse(row.chain_json || '[]'),
      level: row.level,
      status: row.status,
      rootCause: row.root_cause,
      fix: JSON.parse(row.fix_json || '{}'),
      verification: JSON.parse(row.verification_json || '{}'),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  feedbackList({ tenantId, status }) {
    return this.store.all(
      `SELECT * FROM feedback WHERE tenant_id = ? ${status ? 'AND status = ?' : ''} ORDER BY created_at DESC`,
      ...[tenantId, status].filter((value) => value !== undefined)).map((row) => ({
        id: row.id, agentSlug: row.agent_slug, severity: row.severity, symptom: row.symptom,
        context: JSON.parse(row.context_json || '{}'), channel: row.channel, source: row.source,
        status: row.status, createdAt: row.created_at,
      }));
  }

  /* ------------------- самопроверка агента (эталонные кейсы) ------------------- */
  async selfcheck({ tenantId, actor, agentSlug }) {
    require(this.agent(agentSlug), 404, 'agent_not_found', 'Unknown agent');
    const fixtures = this.fixtures(agentSlug);
    require(fixtures.length, 404, 'no_selftests', 'No self-test fixtures for this agent');
    /* Модель считается готовой, когда она реально доступна. Конфиг может её включить,
       а локальный рантайм — не отвечать: тогда кейс честно пропускается, а не падает. */
    let modelReady = false;
    try {
      const health = await this.model.health();
      modelReady = Boolean(health?.available);
    } catch { modelReady = false; }
    const cases = [];
    for (const fixture of fixtures) {
      if (fixture.requiresModel && !modelReady) {
        /* Пропуск — это НЕ успех: кейс не выполнялся, значит проверенным его считать нельзя. */
        cases.push({ name: fixture.name || 'case', passed: false, skipped: true, reason: 'Требуется локальная модель — кейс не выполнен' });
        continue;
      }
      try {
        const execution = await runAgent({
          slug: agentSlug,
          input: fixture.input || {},
          context: { tenantId, actor, model: this.model, knowledge: this.knowledge, store: this.store, director: this.director, verification: true },
          store: this.store,
        });
        const output = execution?.output ?? execution;
        const assertions = fixture.expect || [];
        const failed = assertions.filter((assertion) => !evaluateAssertion(output, assertion));
        cases.push({
          name: fixture.name || 'case',
          passed: failed.length === 0,
          failed: failed.map((assertion) => ({ path: assertion.path, operator: assertion.operator || 'not_empty', expected: assertion.value })),
          output,
        });
      } catch (error) {
        cases.push({ name: fixture.name || 'case', passed: false, error: error.message });
      }
    }
    const passed = cases.filter((item) => item.passed && !item.skipped).length;
    const skipped = cases.filter((item) => item.skipped).length;
    const executed = cases.filter((item) => !item.skipped);
    const result = {
      agentSlug,
      total: cases.length,
      passed,
      skipped,
      executed: executed.length,
      /* ok — все кейсы выполнены и пройдены; verified — то же, но с явной проверкой модели. */
      ok: cases.every((item) => item.passed && !item.skipped),
      verified: executed.length > 0 && executed.every((item) => item.passed),
      modelReady,
      cases: cases.map((item) => ({ name: item.name, passed: item.passed, skipped: item.skipped || false, reason: item.reason || null, error: item.error || null, failed: item.failed || [] })),
      checkedAt: nowIso(),
    };
    this.store.audit({ tenantId, actor, action: 'agent.selfcheck', entityType: 'agent', entityId: agentSlug, payload: { passed, total: cases.length, ok: result.ok } });
    return result;
  }

  fixtures(agentSlug) {
    const all = this.selftests || {};
    const base = all[agentSlug] || [];
    /* Кейсы клиента лежат в его профиле: проверка идёт по тем же правилам ядра. */
    let profile = null;
    try {
      profile = loadProfile({ profile: this.store?.config?.siteRequests?.profile });
    } catch { profile = null; }
    const extra = (profile?.selftests || []).map((item) => ({ ...item, profile: profile.id }));
    return [...base, ...extra];
  }

  loadSelfTests(fixtures) {
    this.selftests = fixtures || {};
    return this;
  }
}

/** Загрузка эталонных кейсов из catalog/selftests.json. */
export function loadSelfTests(file) {
  try {
    return JSON.parse(file);
  } catch {
    return {};
  }
}
