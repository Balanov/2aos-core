import { HttpError } from './util.mjs';

/**
 * Право на работу агента: пробный период → оплаченные месяцы → блокировка.
 *
 * Источник истины — CRM: она присылает состояние (paidUntil, monthsPaid, nextPaymentAt)
 * в манифесте запуска. Ядро обновляет его по расписанию и проверяет перед каждым job.
 * Правило: агент работает, если сейчас пробный период или оплаченный период.
 * Иначе — блокировка с понятным клиенту сообщением.
 */

export const ENTITLEMENT_STATES = ['trial', 'active', 'blocked'];

export function parseConfig(installation) {
  try {
    return JSON.parse(installation.config_json || '{}') || {};
  } catch {
    return {};
  }
}

export function evaluateEntitlement(installation, now = new Date()) {
  const config = parseConfig(installation);
  const entitlement = config.entitlement || {};
  // CRM — источник истины по пробному периоду и оплате: её срок важнее локального.
  const crmTrialEndsAt = entitlement.trialEndsAt ? new Date(entitlement.trialEndsAt) : null;
  const localTrialEndsAt = installation.trial_ends_at ? new Date(installation.trial_ends_at) : null;
  const trialEndsAt = crmTrialEndsAt || localTrialEndsAt;
  const paidUntil = entitlement.paidUntil ? new Date(entitlement.paidUntil) : null;
  const monthsPaid = Number(entitlement.monthsPaid || 0);
  const nextPaymentAt = entitlement.nextPaymentAt || null;
  const paused = installation.status === 'paused' || installation.status === 'disabled';

  const crmState = entitlement.state || null;
  let state = 'active';
  let reason = 'Доступ оплачен.';
  if (paused) {
    state = 'blocked';
    reason = 'Подписка приостановлена.';
  } else if (crmState === 'blocked') {
    state = 'blocked';
    reason = entitlement.reason || 'Оплата не поступила: доступ закрыт до оплаты.';
  } else if (crmState === 'active' && (!paidUntil || now <= paidUntil)) {
    /* CRM — источник истины: сказала «active», значит доступ есть.
       Без paidUntil — это бесплатный продукт (например, ИИ-директор за 0 ₽). */
    state = 'active';
    reason = paidUntil ? `Оплачено до ${paidUntil.toISOString().slice(0, 10)}.` : 'Доступ оплачен.';
  } else if (crmState === 'trial' && trialEndsAt && now <= trialEndsAt) {
    state = 'trial';
    reason = `Бесплатный пробный период до ${trialEndsAt.toISOString().slice(0, 10)}.`;
  } else if (paidUntil && now <= paidUntil) {
    state = 'active';
    reason = `Оплачено до ${paidUntil.toISOString().slice(0, 10)}.`;
  } else if (trialEndsAt && now <= trialEndsAt) {
    state = 'trial';
    reason = `Бесплатный пробный период до ${trialEndsAt.toISOString().slice(0, 10)}.`;
  } else if (!crmState && installation.status === 'active') {
    /* Агент установлен как оплаченный (пробный период 0), а CRM ещё не прислала состояние.
       Пока CRM молчит, работает локальная установка — иначе оплаченный агент был бы заблокирован. */
    state = 'active';
    reason = 'Доступ оплачен.';
  } else {
    state = 'blocked';
    const paid = paidUntil ? paidUntil.toISOString().slice(0, 10) : '—';
    reason = `Оплата не поступила: пробный период закончился, оплачено до ${paid}. Нужен счёт на продление.`;
  }
  return {
    state, blocked: state === 'blocked', reason,
    trialEndsAt: trialEndsAt ? trialEndsAt.toISOString() : null,
    paidUntil: paidUntil ? paidUntil.toISOString() : null,
    monthsPaid, nextPaymentAt,
    agentSlug: installation.agent_slug,
    version: installation.version,
  };
}

/** Обновление состояния установок из манифеста CRM. */
export async function refreshEntitlements({ store, url, timeoutMs = 8000 }) {
  if (!url) return { updated: 0, reason: 'no_url' };
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('CRM manifest http ' + response.status);
  const payload = await response.json();
  const items = payload.agents || payload.installations || [];
  let updated = 0;
  for (const item of items) {
    const slug = item.slug || item.agentSlug;
    const installation = item.tenantId
      ? store.get('SELECT * FROM installations WHERE tenant_id=? AND agent_slug=?', item.tenantId, slug)
      : store.get('SELECT * FROM installations WHERE agent_slug=? ORDER BY created_at DESC LIMIT 1', slug);
    if (!installation) continue;
    const config = parseConfig(installation);
    config.entitlement = {
      paidUntil: item.paidUntil || null,
      monthsPaid: Number(item.monthsPaid || 0),
      nextPaymentAt: item.nextPaymentAt || null,
      trialEndsAt: item.trialEndsAt || null,
      trialDaysLeft: item.trialDaysLeft != null ? Number(item.trialDaysLeft) : null,
      state: item.state || null,
      reason: item.reason || null,
      updatedAt: new Date().toISOString(),
    };
    store.run('UPDATE installations SET config_json=? WHERE id=?', JSON.stringify(config), installation.id);
    updated++;
  }
  return { updated, state: payload.state || null };
}

/** Проверка перед запуском: если доступ не оплачен — задача не выполняется. */
export function assertEntitled(store, tenantId, agentSlug) {
  const installation = store.get('SELECT * FROM installations WHERE tenant_id=? AND agent_slug=?', tenantId, agentSlug);
  if (!installation) return null;
  const entitlement = evaluateEntitlement(installation);
  if (entitlement.blocked) {
    throw new HttpError(402, 'subscription_blocked', entitlement.reason, { entitlement });
  }
  return entitlement;
}
