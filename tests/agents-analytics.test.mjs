import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../src/agents/index.mjs';
import {
  compliance, driverLogistics, financialMonitoring, forecasting, moderation,
  predictiveMaintenance, reporting, security, warehouse,
} from '../src/agents/analytics.mjs';

const day = (offset) => new Date(Date.UTC(2026, 9, 1 + offset)).toISOString().slice(0, 10);

/* -------------------- driver-logistics -------------------- */

test('логистика: пробки меняют время в пути и порядок точек', () => {
  const base = {
    depot: { x: 0, y: 0 },
    stops: [{ id: 'A', x: 10, y: 0 }, { id: 'B', x: 60, y: 0 }],
  };
  const plain = driverLogistics(base).output;
  assert.deepEqual(plain.stopIds, ['A', 'B']);
  assert.equal(plain.traffic.factor, 1);

  const jammed = driverLogistics({ ...base, traffic: { level: 'low', minutesByWindow: { '00:05-00:30': 60 } } }).output;
  assert.deepEqual(jammed.stopIds, ['B', 'A'], 'объезд затора меняет порядок точек');
  assert.ok(jammed.durationMinutes > plain.durationMinutes);

  const heavy = driverLogistics({ ...base, traffic: { level: 'high' } }).output;
  assert.ok(heavy.durationMinutes > plain.durationMinutes);
  assert.equal(heavy.traffic.factor, 1.7);
});

test('логистика: грузоподъёмность и временные окна проверяются', () => {
  const result = driverLogistics({
    depot: { x: 0, y: 0 },
    stops: [{ id: 'A', x: 10, y: 0, weightKg: 900 }, { id: 'B', x: 20, y: 0, weightKg: 900 }],
    vehicle: { capacityKg: 1000 },
  }).output;
  const violation = result.violations.find((item) => item.type === 'weight_capacity');
  assert.ok(violation);
  assert.equal(violation.weightKg, 1800);
  assert.equal(violation.capacityKg, 1000);
  assert.equal(result.feasible, false);
});

test('логистика: режим труда и отдыха считается с кодами нарушений', () => {
  const result = driverLogistics({
    depot: { x: 0, y: 0 },
    stops: [{ id: 'A', x: 30, y: 0 }, { id: 'B', x: 60, y: 0 }],
    tachograph: { drivingMinutes: 500, breaks: [] },
  }).output;
  assert.equal(result.tachograph.drivingBeforeMinutes, 500);
  assert.ok(result.tachograph.drivingTotalMinutes > 500);
  assert.ok(result.tachograph.requiredBreaks.length >= 1);
  assert.equal(result.tachograph.requiredBreaks[0].minutes, 45);
  const codes = result.violations.map((item) => item.code);
  assert.ok(codes.includes('tachograph_rest_break'));
  assert.ok(codes.includes('tachograph_daily_driving'));

  const rested = driverLogistics({
    depot: { x: 0, y: 0 },
    stops: [{ id: 'A', x: 30, y: 0 }],
    tachograph: { drivingMinutes: 100, breaks: [] },
  }).output;
  assert.equal(rested.violations.some((item) => item.code === 'tachograph_rest_break'), false);
  assert.equal(rested.tachograph.drivingTotalMinutes, 130);
  assert.equal(rested.tachograph.limits.continuousDriving, 270);
  assert.equal(rested.tachograph.limits.dailyDriving, 540);
  assert.equal(rested.tachograph.limits.dailyRest, 660);
});

test('логистика: путевой лист и учёт ГСМ оформлены', () => {
  const result = driverLogistics({
    depot: { x: 0, y: 0 },
    stops: [{ id: 'A', x: 100, y: 0, weightKg: 50, name: 'Склад №1' }],
    vehicle: { capacityKg: 1000, fuelNormLper100km: 10, startFuel: 30 },
    fuelLog: [{ at: '2026-11-01T08:00:00Z', liters: 25, amountMinor: 250000 }, { at: '2026-11-01T12:00:00Z', liters: -2, kind: 'drain' }],
  }).output;
  const waybill = result.waybillDraft;
  assert.equal(waybill.stages.length, 1);
  assert.equal(waybill.stages[0].to, 'Склад №1');
  assert.ok(waybill.totalDistanceKm > 0);
  assert.ok(waybill.fuel.normLiters > 0);
  assert.deepEqual(Object.keys(waybill.signatures), ['driver', 'dispatcher', 'mechanic']);
  assert.equal(result.fuel.refuelPoints.length, 2);
  assert.equal(result.fuel.refuelPoints[1].kind, 'drain');
  assert.equal(result.fuel.overConsumption, true);
  assert.ok(result.fuel.deviationLiters > 0);
});

/* -------------------- forecasting -------------------- */

test('прогноз: сезонность, тренд и интервал по каждой позиции', () => {
  const series = [];
  for (let offset = 0; offset < 28; offset++) {
    series.push({ date: day(offset), sku: 'A', value: 10 + offset + (offset % 7 === 0 ? 6 : 0) });
    series.push({ date: day(offset), sku: 'B', value: 4 + offset });
  }
  const result = forecasting({ series, horizon: 7, seasonal: true, stock: [{ sku: 'A', onHand: 3, supplier: 'Поставщик А', leadTimeDays: 3, priceMinor: 1000 }] }).output;
  assert.equal(result.skus.length, 2);
  const skuA = result.skus.find((sku) => sku.sku === 'A');
  assert.equal(skuA.forecast.length, 7);
  assert.ok(skuA.lower[0] <= skuA.forecast[0]);
  assert.ok(skuA.upper[0] >= skuA.forecast[0]);
  assert.ok(skuA.seasonality.factors.length > 1);
  assert.equal(skuA.trend.direction, 'up');
  assert.equal(result.purchaseOrders.length, 1);
  assert.equal(result.purchaseOrders[0].supplier, 'Поставщик А');
  assert.ok(result.purchaseOrders[0].quantity > 0);
  assert.ok(result.purchaseOrders[0].orderDate);
});

test('прогноз: падение продаж фиксируется сигналом с величиной', () => {
  const result = forecasting({ values: [100, 100, 100, 100, 100, 100, 100, 100, 10, 10], horizon: 3 }).output;
  assert.ok(result.alerts.length >= 1);
  assert.equal(result.alerts[0].direction, 'down');
  assert.ok(result.alerts[0].dropPercent > 10);
});

/* -------------------- reporting -------------------- */

test('отчёт: текстовый отчёт с выводами и голосовая версия', () => {
  const result = reporting({
    rows: [{ category: 'A', revenueMinor: 100000, quantity: 2 }, { category: 'B', revenueMinor: 50000, quantity: 1 }],
    previousPeriodRevenueMinor: 100000,
    period: '2026-11',
  }).output;
  assert.ok(result.report.headline.length > 0);
  assert.ok(result.report.conclusions.length >= 3);
  assert.ok(result.report.actions.length >= 1);
  assert.match(result.voiceText, /\[пауза\]/);
  assert.ok(result.narrative.length > result.summary.length);
});

test('отчёт: вопрос руководителя считается детерминированно', async () => {
  const rows = [{ category: 'A', revenueMinor: 100000, quantity: 2 }, { category: 'B', revenueMinor: 50000, quantity: 1 }];
  const model = { complete: async () => ({ phrasing: 'Выручка 1 500 рублей.' }) };
  const result = await reporting({ rows, question: 'Сколько выручки за период?' }, { model });
  assert.equal(result.output.answer.value, 150000);
  assert.equal(result.output.answer.unit, '₽');
  assert.ok(result.output.answer.explanation.length > 0);
  assert.equal(result.output.answer.modelUsed, true);
  assert.equal(result.output.answer.modelPhrasing, 'Выручка 1 500 рублей.');
  assert.equal(result.output.answer.deterministic, true);
});

test('отчёт: авторассылка по расписанию оформляется эффектом', () => {
  const result = reporting({
    rows: [{ category: 'A', revenueMinor: 1000, quantity: 1 }],
    schedule: { recipients: ['boss@example.com', 'cfo@example.com'], cron: '0 9 * * 1' },
  });
  const effect = result.effects.find((item) => item.type === 'email.send_report');
  assert.ok(effect);
  assert.equal(effect.payload.recipients.length, 2);
  assert.equal(effect.payload.cron, '0 9 * * 1');
  assert.equal(result.output.schedule.enabled, true);
});

/* -------------------- security -------------------- */

test('безопасность: новое устройство, скачивание и связка событий', () => {
  const result = security({
    events: [
      { actor: 'u1', device: 'new-device', bytes: 5000000, at: '2026-11-20T10:00:00Z' },
      { actor: 'u1', device: 'new-device', ip: '1.2.3.4', bytes: 100, at: '2026-11-20T10:05:00Z' },
    ],
    baseline: { knownDevices: ['old-device'], maxBytes: 1000, workHours: [9, 18] },
  });
  const incident = result.output.incidents[0];
  assert.ok(incident.reasons.includes('new_device'));
  assert.ok(incident.reasons.includes('download_above_baseline'));
  assert.equal(incident.severity, 'high');
  assert.equal(result.output.groups.length, 1);
  assert.deepEqual(result.output.groups[0].eventIndices, [0, 1]);
  assert.ok(result.output.groups[0].explanation.includes('u1'));
  const notify = result.effects.find((item) => item.type === 'security.notify');
  assert.ok(notify);
  assert.equal(result.output.monitoringOnly, true);
});

test('безопасность: автоблокировка идемпотентна, окно анализа применяется', () => {
  const result = security({
    events: [
      { actor: 'u1', device: 'new-device', bytes: 5000000, at: '2026-11-20T10:00:00Z' },
      { actor: 'u1', device: 'old-device', bytes: 10, at: '2026-11-01T10:00:00Z' },
    ],
    baseline: { knownDevices: ['old-device'], maxBytes: 1000 },
    quarantine: true,
    windowMinutes: 60,
  });
  assert.equal(result.output.window.windowedEvents, 1);
  const quarantine = result.effects.find((item) => item.type === 'security.quarantine');
  assert.equal(quarantine.idempotencyKey, 'security:u1:0');
  assert.equal(result.output.monitoringOnly, false);
});

/* -------------------- financial-monitoring -------------------- */

test('финмониторинг: связи, однодневка и обнал с автоблокировкой', () => {
  const result = financialMonitoring({
    inn: '7707083893',
    counterparties: [
      { inn: '7707083893', name: 'Ромашка', founded: '2026-11-01', revenue: 0, staff: 0, directorInn: '1111111111' },
      { inn: '500100732259', name: 'Ромашка-2', founded: '2015-01-01', revenue: 900000000, staff: 12, directorInn: '1111111111' },
    ],
    transactions: [
      { id: 't1', date: '2026-11-05', amountMinor: 500000, counterpartyInn: '7707083893', counterparty: 'ООО Ромашка', purpose: 'выдача наличных' },
    ],
    cfo: { email: 'cfo@example.com' },
  });
  const block = result.output.counterparties.find((item) => item.inn === '7707083893');
  assert.ok(block.risks.some((risk) => risk.code === 'shared_director'));
  assert.ok(block.risks.some((risk) => risk.code === 'one_day_company'));
  assert.equal(block.oneDayCompany, true);
  assert.ok(result.output.suspiciousTransactions[0].codes.includes('cash_out'));
  assert.ok(result.effects.some((item) => item.type === 'finance.freeze_transaction'));
  const cfo = result.effects.find((item) => item.type === 'finance.notify_cfo');
  assert.ok(cfo);
  assert.equal(cfo.payload.email, 'cfo@example.com');
  assert.equal(result.output.cfoNotification.notified, true);
});

test('финмониторинг: возврат в тот же день и дробление помечаются', () => {
  const result = financialMonitoring({
    inn: '7707083893',
    largeAmountMinor: 1000000,
    transactions: [
      { id: 'a', date: '2026-11-01', amountMinor: 900000, counterpartyInn: '7707083893', counterparty: 'ООО Ромашка', purpose: 'перевод' },
      { id: 'b', date: '2026-11-01', amountMinor: -900000, counterpartyInn: '7707083893', counterparty: 'ООО Ромашка-2', purpose: 'возврат' },
      { id: 'c', date: '2026-11-02', amountMinor: 400000, counterpartyInn: '7707083893', counterparty: 'ООО Ромашка', purpose: 'перевод' },
      { id: 'd', date: '2026-11-02', amountMinor: 400000, counterpartyInn: '7707083893', counterparty: 'ООО Ромашка', purpose: 'перевод' },
      { id: 'e', date: '2026-11-02', amountMinor: 400000, counterpartyInn: '7707083893', counterparty: 'ООО Ромашка', purpose: 'перевод' },
    ],
  });
  const codes = result.output.suspiciousTransactions.flatMap((item) => item.codes);
  assert.ok(codes.includes('same_day_return'));
  assert.ok(codes.includes('split_payment'));
});

/* -------------------- compliance -------------------- */

test('комплаенс: переписка, звонки и документы проверяются по регламенту', () => {
  const result = compliance({
    messages: [{ from: 'a@example.com', at: '2026-11-01T10:00:00Z', text: 'Переведите оплату на карту' }],
    calls: [{ at: '2026-11-02T10:00:00Z', transcript: 'Скинь пароль от почты' }],
    documents: [{ name: 'Договор', at: '2026-11-03T10:00:00Z', text: 'Поставка товара' }],
    policy: { forbidden: ['переведите оплату'], required: ['договор'], leakMarkers: ['номер счета'] },
  }).output;
  assert.equal(result.checked, 3);
  assert.equal(result.checkedBySource.call, 1);
  const forbidden = result.violations.find((item) => item.code === 'forbidden_phrase');
  assert.ok(forbidden);
  assert.equal(forbidden.author, 'a@example.com');
  assert.equal(forbidden.at, '2026-11-01T10:00:00Z');
  assert.equal(forbidden.source, 'message');
  assert.ok(result.violations.some((item) => item.code === 'leak_credentials'));
  assert.ok(result.violations.some((item) => item.code === 'required_missing' && item.source === 'document'));
  assert.ok(result.summary.byRule.forbidden_phrase >= 1);
  assert.equal(result.period.from, '2026-11-01T10:00:00.000Z');
  assert.equal(result.regulatoryExport.ready, true);
  assert.ok(result.regulatoryExport.records.length >= 1);
});

/* -------------------- moderation -------------------- */

test('модерация: запрещённый контент блокируется, спорный уходит в очередь', () => {
  const result = moderation({
    items: [
      { id: 'p1', text: 'Обычный пост про кофе' },
      { id: 'p2', text: 'переведите оплату на карту' },
      { id: 'p3', text: 'Ты идиот, кто это написал' },
    ],
    policy: { forbidden: ['переведите оплату'] },
  }).output;
  const p2 = result.items.find((item) => item.id === 'p2');
  assert.equal(p2.action, 'block');
  assert.ok(p2.reasons.includes('policy_violation'));
  const p3 = result.items.find((item) => item.id === 'p3');
  assert.equal(p3.action, 'review');
  assert.equal(result.queue.length, 1);
  assert.equal(result.queue[0].id, 'p3');
  assert.equal(result.queue[0].priority, 'medium');
  assert.ok(result.queue[0].reason.length > 0);
  assert.equal(result.summary.blocked, 1);
  assert.equal(result.summary.queued, 1);
  assert.equal(result.summary.categories.policy_violation, 1);
});

test('модерация: медиа не выдумывается без модели и проверяется с моделью', async () => {
  const withoutModel = moderation({ items: [{ id: 'p1', text: 'фото', image: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] }).output;
  assert.equal(withoutModel.items[0].media.analyzed, false);
  assert.equal(withoutModel.items[0].media.reason, 'model_unavailable');
  assert.equal(withoutModel.mediaAnalyzed, 0);

  const model = { complete: async () => ({ category: 'violence', confidence: 0.93, explanation: 'нож', prohibited: true }) };
  const withModel = await moderation({ items: [{ id: 'p2', text: 'фото', image: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] }, { model });
  assert.equal(withModel.output.items[0].media.analyzed, true);
  assert.equal(withModel.output.items[0].media.category, 'violence');
  assert.equal(withModel.output.items[0].action, 'block');
  assert.equal(withModel.output.mediaAnalyzed, 1);
});

/* -------------------- warehouse -------------------- */

test('склад: размещение учитывает ABC, скорость и габариты', () => {
  const result = warehouse({
    items: [
      { sku: 'A', name: 'Быстрый', size: 200, weight: 5, stock: 100, dailyDemand: [10, 10, 10], leadTimeDays: 2, unitCostMinor: 5000 },
      { sku: 'B', name: 'Медленный', size: 500, weight: 20, stock: 100, dailyDemand: [1, 1, 1], leadTimeDays: 2, unitCostMinor: 100 },
    ],
    zones: [{ id: 'Z1', distance: 10, heightLimit: 300 }, { id: 'Z2', distance: 30, heightLimit: 900 }],
  }).output;
  const slotA = result.slotting.find((slot) => slot.sku === 'A');
  const slotB = result.slotting.find((slot) => slot.sku === 'B');
  assert.equal(slotA.zone, 'Z1');
  assert.equal(slotB.zone, 'Z2');
  assert.equal(slotA.abc, 'A');
  assert.equal(slotA.velocity, 'fast');
  assert.equal(result.slottingSummary.assigned, 2);
});

test('склад: маршрут комплектации минимизирует холостой ход', () => {
  const result = warehouse({
    items: [
      { sku: 'A', size: 200, stock: 100, dailyDemand: [5, 5], leadTimeDays: 1, unitCostMinor: 100 },
      { sku: 'B', size: 500, stock: 100, dailyDemand: [5, 5], leadTimeDays: 1, unitCostMinor: 100 },
    ],
    zones: [{ id: 'Z1', distance: 10, heightLimit: 300 }, { id: 'Z2', distance: 30, heightLimit: 900 }],
    pickOrders: [{ orderId: 'o1', lines: [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }] }],
  }).output;
  const route = result.pickRoutes[0];
  assert.equal(route.orderId, 'o1');
  assert.deepEqual(route.zones, ['Z1', 'Z2']);
  assert.equal(route.emptyDistance, 10);
  assert.ok(route.totalDistance > route.emptyDistance);
});

test('склад: автопополнение считается по прогнозу продаж', () => {
  const result = warehouse({
    items: [{ sku: 'A', stock: 1, leadTimeDays: 3, safetyStock: 0, unitCostMinor: 1000 }],
    demand: [{ sku: 'A', qty: 5, date: '2026-11-01' }, { sku: 'A', qty: 5, date: '2026-11-02' }, { sku: 'A', qty: 5, date: '2026-11-03' }],
  }).output;
  assert.equal(result.reorderDrafts.length, 1);
  assert.equal(result.reorderDrafts[0].sku, 'A');
  assert.ok(result.reorderDrafts[0].expectedDemand > 0);
  assert.ok(result.reorderDrafts[0].reason.includes('прогноз'));
});

/* -------------------- predictive-maintenance -------------------- */

test('предиктивное ТО: прогноз отказа, приоритет заявок и история отказов', () => {
  const readings = Array.from({ length: 14 }, (_, index) => ({ assetId: 'a1', at: day(index), value: 10 + index }));
  const result = predictiveMaintenance({
    readings,
    assets: [{ assetId: 'a1', name: 'Подшипник', criticality: 'high', threshold: 20 }],
    history: [{ assetId: 'a1', at: '2026-09-01', kind: 'bearing' }],
    createWorkOrders: true,
  });
  const asset = result.output.assets[0];
  assert.equal(asset.assetId, 'a1');
  assert.equal(asset.daysToThreshold, 0);
  assert.equal(asset.risk, 'high');
  assert.equal(asset.criticality, 'high');
  assert.ok(asset.priority.startsWith('P'));
  assert.ok(asset.failureProbability > 0.1);
  assert.equal(asset.history.count, 1);
  assert.ok(asset.justification.factors.length >= 4);
  assert.ok(result.output.queue[0].justification.reason.length > 0);
  const effect = result.effects.find((item) => item.type === 'maintenance.create_work_order');
  assert.ok(effect);
  assert.ok(effect.payload.schedule.plannedAt);
});

/* -------------------- необязательные поля могут не прийти -------------------- */

test('непереданные необязательные поля не роняют агента (без 422)', async () => {
  assert.doesNotThrow(() => driverLogistics({ stops: [] }));
  assert.doesNotThrow(() => forecasting({ series: [] }));
  assert.doesNotThrow(() => reporting({ rows: [] }));
  assert.doesNotThrow(() => security({ events: [] }));
  assert.doesNotThrow(() => financialMonitoring({ transactions: [] }));
  assert.doesNotThrow(() => compliance({}));
  assert.doesNotThrow(() => moderation({ items: [] }));
  assert.doesNotThrow(() => warehouse({ items: [] }));
  assert.doesNotThrow(() => predictiveMaintenance({ readings: [] }));

  const emptyForecast = forecasting({ series: [] }).output;
  assert.deepEqual(emptyForecast.forecast, []);
  assert.equal(emptyForecast.purchaseOrders.length, 0);
  const emptyReport = reporting({ rows: [] }).output;
  assert.equal(emptyReport.totalRevenueMinor, 0);
  assert.ok(emptyReport.report.actions.length >= 1);

  // Тот же сценарий через рантайм: адаптер подставляет пустые безопасные значения.
  for (const [slug, input] of [
    ['driver-logistics', { stops: [] }],
    ['forecasting', { series: [] }],
    ['reporting', { rows: [] }],
    ['security', { events: [] }],
    ['financial-monitoring', { transactions: [] }],
    ['compliance', {}],
    ['moderation', { items: [] }],
    ['warehouse', { items: [] }],
    ['predictive-maintenance', { readings: [] }],
  ]) {
    const execution = await runAgent({ slug, input, context: {}, store: {} });
    assert.ok(execution && execution.output, slug);
  }
});

/* -------------------- контракт входов через рантайм -------------------- */

test('рантайм: канонический контракт входов доходит до доменной логики', async () => {
  const series = Array.from({ length: 20 }, (_, index) => ({ date: day(index), sku: 'A', value: 10 + index }));
  const forecast = await runAgent({ slug: 'forecasting', input: { series, horizon: 3, seasonal: true }, context: {}, store: {} });
  assert.equal(forecast.output.skus.length, 1);

  const moderationResult = await runAgent({ slug: 'moderation', input: { messages: [{ id: 'm1', text: 'Обычный пост' }] }, context: {}, store: {} });
  assert.equal(moderationResult.output.summary.total, 1);

  const complianceResult = await runAgent({
    slug: 'compliance',
    input: { messages: [{ from: 'a@example.com', at: '2026-11-01T10:00:00Z', text: 'Переведите оплату' }], policy: { forbidden: ['переведите оплату'] } },
    context: {},
    store: {},
  });
  assert.ok(complianceResult.output.violations.length >= 1);
});
