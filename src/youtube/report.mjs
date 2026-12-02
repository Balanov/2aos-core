/* Отчёт и состояние агента — одно место, чтобы и бот, и API показывали одно и то же. */
import { MODE_LABELS } from './settings.mjs';
import { QuotaLedger } from './quota.mjs';

function count(store, sql, ...args) {
  const row = store.get(sql, ...args);
  return row ? row.count : 0;
}

/** Отчёт за сутки: ответы, лиды, доля правок, остаток квоты. */
export function buildReport({ store, service, quotaLimit = 10000, tenantId }) {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { settings } = service.settings(tenantId);
  const seen = count(store, 'SELECT COUNT(*) count FROM youtube_comments WHERE tenant_id=? AND created_at>=?', tenantId, since);
  const published = count(store, "SELECT COUNT(*) count FROM youtube_comments WHERE tenant_id=? AND status='published' AND created_at>=?", tenantId, since);
  const pending = count(store, "SELECT COUNT(*) count FROM youtube_drafts WHERE tenant_id=? AND status='pending'", tenantId);
  const rejected = count(store, "SELECT COUNT(*) count FROM youtube_drafts WHERE tenant_id=? AND status='rejected'", tenantId);
  const leads = count(store, 'SELECT COUNT(*) count FROM youtube_leads WHERE tenant_id=? AND created_at>=?', tenantId, since);
  const hidden = count(store, "SELECT COUNT(*) count FROM youtube_comments WHERE tenant_id=? AND status='hidden' AND created_at>=?", tenantId, since);
  const escalated = count(store, "SELECT COUNT(*) count FROM youtube_comments WHERE tenant_id=? AND status='escalated' AND created_at>=?", tenantId, since);
  const quota = new QuotaLedger({ store, limit: quotaLimit }).summary(tenantId);
  const decided = published + rejected;
  return {
    day: quota.day,
    mode: settings.mode(),
    modeLabel: MODE_LABELS[settings.mode()],
    commentsSeen: seen,
    repliesPublished: published,
    draftsPending: pending,
    draftsRejected: rejected,
    editRate: decided ? Math.round((rejected / decided) * 100) : 0,
    leads,
    hidden,
    escalated,
    quota,
  };
}

/** Текст отчёта для Telegram. */
export function reportText(report) {
  return [
    'Отчёт за сутки',
    'Комментариев просмотрено: ' + report.commentsSeen,
    'Ответов опубликовано: ' + report.repliesPublished,
    'Черновиков ждут: ' + report.draftsPending,
    'Отклонено: ' + report.draftsRejected,
    'Доля правок: ' + report.editRate + '%',
    'Лидов: ' + report.leads,
    'Скрыто спама: ' + report.hidden,
    'Передано владельцу: ' + report.escalated,
    'Квота: ' + report.quota.used + '/' + report.quota.limit + ' (осталось ' + report.quota.remaining + ')',
    'Режим: ' + report.modeLabel,
  ].join('\n');
}

/** Состояние агента. */
export function buildStatus({ store, service, quotaLimit = 10000, tenantId }) {
  const { state, settings } = service.settings(tenantId);
  const integration = service.integration(tenantId);
  const quota = new QuotaLedger({ store, limit: quotaLimit }).summary(tenantId);
  return {
    mode: settings.mode(),
    modeLabel: MODE_LABELS[settings.mode()],
    modeChangedBy: settings.modeChangedBy(),
    downgradeReason: state.get('modeDowngradeReason', null),
    downgradeAt: state.get('modeDowngradeAt', null),
    connected: Boolean(integration),
    channelId: integration?.config?.channelId || null,
    mock: integration?.config?.mock === true,
    quota,
    insertErrors: Number(state.get('insertErrors', 0)),
  };
}

/** Текст состояния для Telegram. */
export function statusText(status) {
  return [
    'Состояние агента',
    'Режим: ' + status.modeLabel,
    'YouTube: ' + (status.connected ? 'подключён' : 'не подключён') + (status.mock ? ' (тестовый режим)' : ''),
    'Квота: ' + status.quota.used + '/' + status.quota.limit,
    'Причина переключения: ' + (status.downgradeReason || '—'),
    'Ошибок вставки подряд: ' + status.insertErrors,
  ].join('\n');
}
