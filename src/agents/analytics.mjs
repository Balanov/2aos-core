import { round } from '../util.mjs';
import { array, linearTrend, mean, modelSchema, number, result, route2opt, stddev, text } from './helpers.mjs';
import { validInn } from './documents.mjs';
import { sentiment } from './commerce.mjs';

/* ============================================================
   Общие помощники модуля analytics
   ============================================================ */

// Результат, пригодный и для синхронного чтения (.output), и для await.
function hybrid(payload, pending) {
  if (!pending) return payload;
  return {
    ...payload,
    then(onFulfilled, onRejected) {
      return pending.then(() => onFulfilled(payload), onRejected);
    },
  };
}

function parseDate(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const date = new Date(typeof value === 'number' ? value : String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

function dayDiff(from, to) {
  const a = parseDate(from), b = parseDate(to);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function isoDay(value) {
  const date = parseDate(value);
  return date ? date.toISOString().slice(0, 10) : null;
}

function addDays(value, days) {
  const date = parseDate(value);
  if (!date) return null;
  return isoDay(new Date(date.getTime() + days * 86400000));
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function sumBy(items, get) {
  return items.reduce((total, item) => total + (Number(get(item)) || 0), 0);
}

/* ============================================================
   1. driver-logistics
   ============================================================ */

const DRIVE_CONTINUOUS_LIMIT = 270;   // 4,5 ч непрерывного вождения
const BREAK_REQUIRED = 45;            // обязательный перерыв 45 мин
const DAILY_DRIVING_LIMIT = 540;      // суточная норма вождения 9 ч
const DAILY_DUTY_LIMIT = 600;         // максимум сменки 10 ч
const DAILY_REST = 660;               // отдых 11 ч между сменами

function parseClock(value) {
  if (Number.isFinite(value)) return value;
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function trafficWindows(traffic) {
  const raw = traffic?.minutesByWindow;
  const windows = [];
  const push = (from, to, minutes) => {
    const start = parseClock(from), end = parseClock(to);
    if (start === null || end === null || !Number.isFinite(Number(minutes))) return;
    windows.push({ from: start, to: end, minutes: Number(minutes) });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) if (item && typeof item === 'object') push(item.from, item.to, item.minutes);
  } else if (raw && typeof raw === 'object') {
    for (const [key, minutes] of Object.entries(raw)) {
      const [from, to] = String(key).split('-');
      push(from, to, minutes);
    }
  }
  return windows;
}

function trafficFactor(level) {
  if (level === undefined || level === null || level === '') return 1;
  if (typeof level === 'number') return level >= 1 ? level : round(1 + level * 0.7, 3);
  const map = { low: 1.1, medium: 1.3, high: 1.7, severe: 2, critical: 2 };
  return map[String(level).toLowerCase()] || 1;
}

function haversineKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.y - a.y), dLon = toRad(b.x - a.x);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.y)) * Math.cos(toRad(b.y)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function normalizeStop(raw, index) {
  const lat = raw.lat ?? raw.latitude;
  const lon = raw.lon ?? raw.lng ?? raw.longitude;
  const geo = Number.isFinite(lat) && Number.isFinite(lon);
  const weightKg = Number.isFinite(raw.weightKg) ? raw.weightKg : (Number.isFinite(raw.weight) ? raw.weight : null);
  const demand = Number.isFinite(raw.demand) ? raw.demand : (Number.isFinite(raw.quantity) ? raw.quantity : 0);
  return {
    id: String(raw.id ?? raw.stopId ?? `s${index + 1}`),
    name: raw.name ?? raw.address ?? null,
    geo,
    x: geo ? lon : (Number.isFinite(raw.x) ? raw.x : 0),
    y: geo ? lat : (Number.isFinite(raw.y) ? raw.y : 0),
    demand,
    weightKg,
    serviceMinutes: Number.isFinite(raw.serviceMinutes) ? raw.serviceMinutes : 0,
    timeWindowStart: raw.timeWindowStart ?? raw.windowStart ?? null,
    timeWindowEnd: raw.timeWindowEnd ?? raw.windowEnd ?? null,
    raw,
  };
}

function simulateRoute(order, ctx) {
  const { depot, distanceFn, factor, windows, startMinute, speedUnitsPerMinute, speedKmPerHour } = ctx;
  const legs = [];
  let current = depot, elapsed = 0, latePenalty = 0;
  for (const stop of order) {
    const legDistance = distanceFn(current, stop);
    const baseTravel = speedUnitsPerMinute
      ? legDistance / speedUnitsPerMinute
      : (legDistance / (speedKmPerHour || 60)) * 60;
    const clock = startMinute + elapsed;
    const delay = windows.filter((w) => clock >= w.from && clock < w.to).reduce((total, w) => total + w.minutes, 0);
    const travel = baseTravel * factor + delay;
    const arrival = elapsed + travel;
    const late = stop.timeWindowEnd !== null && stop.timeWindowEnd !== undefined && arrival > stop.timeWindowEnd;
    if (late) latePenalty += arrival - stop.timeWindowEnd;
    legs.push({
      stopId: stop.id,
      travelMinutes: round(travel, 2),
      arrivalMinute: round(arrival, 2),
      serviceMinutes: stop.serviceMinutes || 0,
      distanceKm: round(legDistance, 3),
      trafficDelayMinutes: round(delay, 2),
      late,
    });
    elapsed = arrival + (stop.serviceMinutes || 0);
    current = stop;
  }
  const backDistance = distanceFn(current, depot);
  const backMinutes = speedUnitsPerMinute ? backDistance / speedUnitsPerMinute : (backDistance / (speedKmPerHour || 60)) * 60;
  const distance = legs.reduce((total, leg) => total + leg.distanceKm, 0) + backDistance;
  return { legs, elapsed, distance, latePenalty, backMinutes: round(backMinutes, 2) };
}

function planTachograph(legs, tachograph, elapsed, startMinute = 0) {
  const drivingBefore = Number.isFinite(tachograph?.drivingMinutes) ? tachograph.drivingMinutes : 0;
  const scheduled = Array.isArray(tachograph?.breaks) ? tachograph.breaks : [];
  const scheduledMinutes = scheduled.reduce((total, item) => total + (Number.isFinite(item) ? item : (Number(item?.minutes) || 0)), 0);
  const required = [];
  // Непрерывное вождение на момент старта: уже накатано минус последние перерывы.
  let continuous = Math.max(0, drivingBefore - scheduledMinutes);
  if (continuous > DRIVE_CONTINUOUS_LIMIT) {
    required.push({ afterLeg: 'start', atMinute: 0, minutes: BREAK_REQUIRED, reason: 'continuous_driving_limit_before_start' });
    continuous = 0;
  }
  let driving = 0;
  for (const leg of legs) {
    const departure = round(leg.arrivalMinute - leg.travelMinutes, 2);
    let remaining = leg.travelMinutes;
    while (continuous + remaining > DRIVE_CONTINUOUS_LIMIT) {
      const chunk = Math.max(0, DRIVE_CONTINUOUS_LIMIT - continuous);
      remaining -= chunk;
      continuous = 0;
      required.push({ afterLeg: leg.stopId, atMinute: departure, minutes: BREAK_REQUIRED, reason: 'continuous_driving_limit' });
      if (chunk === 0) break;
    }
    continuous += remaining;
    driving += leg.travelMinutes;
  }
  const drivingTotal = drivingBefore + driving;
  const violations = [];
  if (required.length) {
    violations.push({
      type: 'rest_break_required',
      code: 'tachograph_rest_break',
      requiredBreaks: required.length,
      scheduledBreaks: scheduled.length,
      requiredMinutes: required.length * BREAK_REQUIRED,
      scheduledMinutes,
      detail: 'После 4,5 ч непрерывного вождения нужен перерыв 45 мин.',
    });
  }
  if (drivingTotal > DAILY_DRIVING_LIMIT) {
    violations.push({ type: 'driver_work_limit', code: 'tachograph_daily_driving', drivingMinutes: drivingTotal, limit: DAILY_DRIVING_LIMIT, detail: 'Суточная норма вождения 9 ч превышена.' });
  }
  if (elapsed > DAILY_DUTY_LIMIT) {
    violations.push({ type: 'driver_duty_limit', code: 'tachograph_daily_duty', elapsedMinutes: round(elapsed, 2), limit: DAILY_DUTY_LIMIT, detail: 'Время в сменке превышает 10 ч.' });
  }
  const restStart = tachograph?.lastRestEnd ?? null;
  if (restStart) {
    // Отдых с последнего отбоя: время до старта рейса плюс его длительность.
    const restClock = startMinuteOfDay(restStart);
    const restMinutes = elapsed + Math.max(0, startMinute - restClock);
    if (restMinutes > DAILY_REST) {
      violations.push({ type: 'daily_rest', code: 'tachograph_daily_rest', restMinutes: round(restMinutes, 2), limit: DAILY_REST, detail: 'Отдых 11 ч между сменами не обеспечен.' });
    }
  }
  return {
    drivingBeforeMinutes: drivingBefore,
    drivingDuringMinutes: round(driving, 2),
    drivingTotalMinutes: round(drivingTotal, 2),
    continuousDrivingMinutes: round(continuous, 2),
    requiredBreaks: required,
    scheduledBreaks: scheduled.length,
    scheduledBreakMinutes: scheduledMinutes,
    limits: { continuousDriving: DRIVE_CONTINUOUS_LIMIT, break: BREAK_REQUIRED, dailyDriving: DAILY_DRIVING_LIMIT, dailyDuty: DAILY_DUTY_LIMIT, dailyRest: DAILY_REST },
    lastRestEnd: restStart,
    violations,
  };
}

function startMinuteOfDay(value) {
  const date = parseDate(value);
  if (!date) return 0;
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

function planFuel(input, distanceKm, vehicle) {
  const norm = Number.isFinite(vehicle?.fuelNormLper100km) ? vehicle.fuelNormLper100km : null;
  const log = Array.isArray(input.fuelLog) ? input.fuelLog : [];
  const refuelPoints = [];
  let filled = 0, drained = 0;
  for (const [index, item] of log.entries()) {
    const liters = Number(item.liters ?? item.litres ?? 0);
    const kind = item.kind === 'drain' || liters < 0 ? 'drain' : 'fill';
    const amount = Math.abs(liters);
    if (kind === 'drain') drained += amount; else filled += amount;
    refuelPoints.push({
      at: item.at ?? null,
      liters: round(amount, 3),
      kind,
      amountMinor: Number.isFinite(item.amountMinor) ? item.amountMinor : null,
      pricePerLiterMinor: item.amountMinor && amount ? Math.round(item.amountMinor / amount) : null,
      note: item.note ?? null,
      index,
    });
  }
  const actual = filled - drained;
  const normLiters = norm === null ? null : round((distanceKm * norm) / 100, 3);
  const deviation = normLiters === null ? null : round(actual - normLiters, 3);
  const deviationRate = normLiters ? round(actual / normLiters - 1, 4) : null;
  const tolerance = Number.isFinite(input.fuelToleranceRate) ? input.fuelToleranceRate : 0.05;
  const overConsumption = deviationRate !== null && deviationRate > tolerance;
  const startFuel = Number.isFinite(vehicle?.startFuel) ? vehicle.startFuel : null;
  const fuelAtEnd = startFuel === null ? null : round(startFuel + actual - (normLiters ?? 0), 3);
  return {
    normLper100km: norm,
    distanceKm: round(distanceKm, 3),
    normLiters,
    refueledLiters: round(filled, 3),
    drainedLiters: round(drained, 3),
    actualLiters: round(actual, 3),
    deviationLiters: deviation,
    deviationRate,
    toleranceRate: tolerance,
    overConsumption,
    startFuel,
    fuelAtEnd,
    refuelPoints,
    note: norm === null ? 'Норматив расхода не задан, сверка невозможна.' : 'Сверка по нормативу и заправкам из журнала.',
  };
}

export function driverLogistics(input) {
  const depotRaw = input.depot || {};
  const rawStops = array(input.stops, 'stops', 5000);
  const stops = rawStops.map(normalizeStop);
  const geoDepot = Number.isFinite(depotRaw.lat) && Number.isFinite(depotRaw.lon ?? depotRaw.lng);
  const depot = geoDepot
    ? { x: depotRaw.lon ?? depotRaw.lng, y: depotRaw.lat, id: 'depot' }
    : { x: Number.isFinite(depotRaw.x) ? depotRaw.x : 0, y: Number.isFinite(depotRaw.y) ? depotRaw.y : 0, id: 'depot' };
  const geoMode = geoDepot && stops.every((stop) => stop.geo);
  const distanceFn = geoMode ? haversineKm : (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const vehicle = input.vehicle || {};
  const traffic = input.traffic || {};
  const factor = trafficFactor(traffic.level);
  const windows = trafficWindows(traffic);
  const startMinute = Number.isFinite(input.startMinute) ? input.startMinute : 0;
  const ctx = { depot, distanceFn, factor, windows, startMinute, speedUnitsPerMinute: input.speedUnitsPerMinute, speedKmPerHour: input.speedKmPerHour };

  const optimized = route2opt(stops, depot, distanceFn);
  let baselineDistance = 0, baselineCurrent = depot;
  for (const stop of stops) { baselineDistance += distanceFn(baselineCurrent, stop); baselineCurrent = stop; }
  if (stops.length) baselineDistance += distanceFn(stops.at(-1), depot);

  // Три кандидата порядка: ближайший+2-opt, по началу окна, по концу окна.
  const candidates = [optimized.route];
  const byStart = [...stops].sort((a, b) => (a.timeWindowStart ?? Infinity) - (b.timeWindowStart ?? Infinity));
  const byEnd = [...stops].sort((a, b) => (a.timeWindowEnd ?? Infinity) - (b.timeWindowEnd ?? Infinity));
  if (byStart.length) candidates.push(byStart);
  if (byEnd.length) candidates.push(byEnd);
  // Обратный (самый дальний — первым) порядок: его может выиграть объезд заторов.
  if (optimized.route.length > 1) candidates.push([...optimized.route].reverse());
  let best = null;
  for (const candidate of candidates) {
    const simulation = simulateRoute(candidate, ctx);
    const score = simulation.distance + simulation.latePenalty * 10 + simulation.elapsed;
    if (!best || score < best.score) best = { order: candidate, simulation, score };
  }
  const order = best.order;
  const simulation = best.simulation;
  const legs = simulation.legs;

  const violations = [];
  for (const leg of legs) {
    if (leg.late) {
      const stop = order.find((item) => item.id === leg.stopId);
      violations.push({ stopId: leg.stopId, type: 'late', code: 'time_window_late', arrival: leg.arrivalMinute, limit: stop.timeWindowEnd });
    }
  }
  const elapsed = simulation.elapsed;
  const maxWorkMinutes = input.maxWorkMinutes || 480;
  if (elapsed > maxWorkMinutes) violations.push({ type: 'driver_work_limit', elapsed, limit: maxWorkMinutes });
  const load = sumBy(stops, (stop) => stop.demand);
  const capacity = number(input.vehicleCapacity || load || 1, 'vehicleCapacity', 0.0001);
  if (load > capacity) violations.push({ type: 'capacity', load, capacity });
  const weightKg = sumBy(stops, (stop) => stop.weightKg);
  const capacityKg = Number.isFinite(vehicle.capacityKg) ? vehicle.capacityKg : null;
  if (capacityKg !== null && weightKg > capacityKg) violations.push({ type: 'weight_capacity', code: 'vehicle_capacity_kg', weightKg, capacityKg });

  const tachograph = planTachograph(legs, input.tachograph || {}, elapsed, startMinute);
  for (const item of tachograph.violations) violations.push(item);
  const distance = simulation.distance;
  const fuel = planFuel(input, distance, vehicle);
  if (fuel.fuelAtEnd !== null && fuel.fuelAtEnd < 0) violations.push({ type: 'fuel_shortage', code: 'fuel_shortage', fuelAtEnd: fuel.fuelAtEnd });

  const costPerKmMinor = input.costPerDistanceMinor || 0;
  const stages = legs.map((leg, index) => {
    const stop = order[index];
    return {
      index: index + 1,
      stopId: stop.id,
      to: stop.name || stop.id,
      arrivalMinute: leg.arrivalMinute,
      serviceMinutes: leg.serviceMinutes,
      distanceKm: leg.distanceKm,
      weightKg: stop.weightKg,
      demand: stop.demand,
      windowStart: stop.timeWindowStart,
      windowEnd: stop.timeWindowEnd,
      late: leg.late,
    };
  });
  const waybillDraft = {
    number: input.waybillNumber ?? null,
    date: isoDay(input.date ?? new Date()),
    status: 'draft',
    driver: input.driver ?? null,
    vehicle: { plate: vehicle.plate ?? null, capacityKg, fuelNormLper100km: vehicle.fuelNormLper100km ?? null },
    stages,
    totalDistanceKm: round(distance, 3),
    totalWeightKg: weightKg,
    totalDemand: load,
    totalDurationMinutes: round(elapsed + simulation.backMinutes, 2),
    fuel,
    signatures: { driver: null, dispatcher: null, mechanic: null },
    note: 'Черновик путевого листа: подписи и номера заполняются вручную.',
  };
  const idleMileage = {
    baselineDistanceKm: round(baselineDistance, 3),
    plannedDistanceKm: round(distance, 3),
    reductionKm: round(baselineDistance - distance, 3),
    reductionRate: baselineDistance ? round((baselineDistance - distance) / baselineDistance, 4) : 0,
    targetRange: [0.1, 0.2],
    meetsTarget: baselineDistance ? (baselineDistance - distance) / baselineDistance >= 0.1 : false,
    evidence: 'Расчёт по плану маршрута; фактический холостой пробег подтверждается телематикой.',
  };
  const output = {
    stopIds: order.map((stop) => stop.id),
    distance: round(distance, 3),
    durationMinutes: round(elapsed, 2),
    load,
    capacity,
    costMinor: Math.round(distance * costPerKmMinor),
    legs,
    violations,
    feasible: violations.length === 0,
    baselineDistance: round(baselineDistance, 3),
    improvementClaimed: false,
    vehicle: { capacityKg, fuelNormLper100km: vehicle.fuelNormLper100km ?? null, startFuel: vehicle.startFuel ?? null },
    weightKg,
    capacityKg,
    traffic: { level: traffic.level ?? null, factor, windows, delayMinutes: round(sumBy(legs, (leg) => leg.trafficDelayMinutes), 2), affectedStops: legs.filter((leg) => leg.trafficDelayMinutes > 0).map((leg) => leg.stopId) },
    tachograph,
    fuel,
    waybillDraft,
    idleMileage,
  };
  return result(output, {
    artifacts: [{ kind: 'logistics.waybill_draft', content: output }],
    effects: input.sendToDriver ? [{ type: 'logistics.dispatch', integration: input.integration || 'fleet', payload: output, consequential: true }] : [],
    usage: { unit: 'route', quantity: 1 },
  });
}

/* ============================================================
   2. forecasting
   ============================================================ */

function holt(values, alpha, beta) {
  let level = values[0], trend = values[1] - values[0], fitted = [level];
  for (let i = 1; i < values.length; i++) {
    const previous = level;
    level = alpha * values[i] + (1 - alpha) * (level + trend);
    trend = beta * (level - previous) + (1 - beta) * trend;
    fitted.push(level);
  }
  return { level, trend, fitted };
}

function mae(actual, predicted) {
  return mean(actual.map((value, index) => Math.abs(value - predicted[index])));
}

function centeredMovingAverage(values, period) {
  const size = period % 2 === 0 ? period + 1 : period;
  const half = Math.floor(size / 2);
  const out = new Array(values.length).fill(null);
  for (let i = half; i < values.length - half; i++) {
    let total = 0;
    for (let j = i - half; j <= i + half; j++) total += values[j];
    out[i] = total / size;
  }
  return out;
}

// Мультипликативный профиль сезонности: отношение факта к сглаженному тренду.
function seasonalProfile(values, period) {
  if (values.length < period * 2 || period < 2) return null;
  const trend = centeredMovingAverage(values, period);
  const sums = new Array(period).fill(0), counts = new Array(period).fill(0);
  values.forEach((value, index) => {
    const base = trend[index];
    if (!base) return;
    const bucket = index % period;
    sums[bucket] += value / base;
    counts[bucket] += 1;
  });
  if (!counts.some((count) => count > 0)) return null;
  const raw = sums.map((total, index) => (counts[index] ? total / counts[index] : 1));
  const average = mean(raw);
  const factors = raw.map((value) => (average ? value / average : 1));
  const normalized = mean(factors);
  return factors.map((value) => (normalized ? value / normalized : 1));
}

function calendarSeasonality(points, period) {
  // Профиль по календарю: день недели и месяц периода.
  const byWeekday = new Map(), byMonth = new Map();
  for (const point of points) {
    const date = parseDate(point.date);
    if (!date) continue;
    const weekday = date.getUTCDay(), month = date.getUTCMonth() + 1;
    if (!byWeekday.has(weekday)) byWeekday.set(weekday, []);
    byWeekday.get(weekday).push(point.value);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(point.value);
  }
  const overall = points.length ? mean(points.map((point) => point.value)) : 0;
  const ratio = (values) => (overall && values.length ? round(mean(values) / overall, 4) : 1);
  return {
    byWeekday: [...byWeekday.entries()].map(([weekday, values]) => ({ weekday, factor: ratio(values), samples: values.length })).sort((a, b) => a.weekday - b.weekday),
    byMonth: [...byMonth.entries()].map(([month, values]) => ({ month, factor: ratio(values), samples: values.length })).sort((a, b) => a.month - b.month),
  };
}

function fitSeries(values, horizon, seasonLength) {
  const holdout = Math.min(Math.max(1, Math.floor(values.length / 5)), 12);
  const train = values.slice(0, -holdout), test = values.slice(-holdout);
  let best = null;
  for (const alpha of [0.2, 0.4, 0.6, 0.8]) for (const beta of [0.05, 0.2, 0.4]) {
    const fit = holt(train, alpha, beta);
    const predicted = test.map((_, index) => Math.max(0, fit.level + (index + 1) * fit.trend));
    const error = mae(test, predicted);
    if (!best || error < best.error) best = { alpha, beta, error, predicted };
  }
  const final = holt(values, best.alpha, best.beta);
  const forecast = Array.from({ length: horizon }, (_, index) => Math.max(0, final.level + (index + 1) * final.trend));
  const baselinePredicted = test.map((_, index) => train[Math.max(0, train.length - (seasonLength || 1) + (index % (seasonLength || 1)))] ?? train.at(-1));
  const baselineMae = mae(test, baselinePredicted);
  return { forecast, best, holdout, baselineMae, level: final.level, trend: final.trend };
}

function trendBlock(values, points) {
  const trend = linearTrend(values);
  const dated = points.filter((point) => parseDate(point.date));
  let perDay = null;
  if (dated.length > 1) {
    const days = dayDiff(dated[0].date, dated.at(-1).date);
    perDay = days ? round(trend.slope / days, 6) : null;
  }
  const level = mean(values);
  const relative = level ? trend.slope / level : 0;
  return {
    slopePerPeriod: round(trend.slope, 6),
    slopePerDay: perDay,
    direction: Math.abs(relative) < 0.01 ? 'flat' : relative > 0 ? 'up' : 'down',
    changeRatePerPeriod: round(relative, 4),
    note: 'Тренд отделён от сезонности: сезонность мультипликативна, тренд аддитивен.',
  };
}

function buildPurchaseOrders(stock, dailyForecast, asOf, options = {}) {
  const orders = [];
  const safetyStock = Number.isFinite(options.safetyStock) ? options.safetyStock : 0;
  for (const item of stock || []) {
    const daily = Number.isFinite(dailyForecast[item.sku]) ? dailyForecast[item.sku] : options.defaultDailyForecast;
    if (!Number.isFinite(daily)) continue;
    const leadTime = Number.isFinite(item.leadTimeDays) ? item.leadTimeDays : 1;
    const onHand = Number.isFinite(item.onHand) ? item.onHand : 0;
    const expected = daily * leadTime;
    const need = expected + safetyStock - onHand;
    if (need <= 0) continue;
    const orderDate = addDays(asOf, 1);
    const quantity = Math.ceil(need);
    const priceMinor = Number.isFinite(item.priceMinor) ? item.priceMinor : null;
    orders.push({
      sku: item.sku,
      supplier: item.supplier ?? null,
      quantity,
      reorderPoint: round(expected + safetyStock, 2),
      expectedDemand: round(expected, 2),
      forecastDaily: round(daily, 3),
      onHand,
      leadTimeDays: leadTime,
      orderDate,
      expectedDeliveryDate: addDays(orderDate, leadTime),
      priceMinor,
      totalMinor: priceMinor === null ? null : quantity * priceMinor,
      reason: `прогноз ${round(daily, 2)}/день × срок поставки ${leadTime} дн. = ${round(expected, 2)}; остаток ${onHand}`,
    });
  }
  return orders;
}

function dropAlert(code, actual, expected, extra = {}) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || expected <= 0) return null;
  const dropRate = (expected - actual) / expected;
  if (dropRate < 0.05) return null;
  return {
    code,
    direction: 'down',
    dropRate: round(dropRate, 4),
    dropPercent: round(dropRate * 100, 2),
    actual: round(actual, 3),
    expected: round(expected, 3),
    severity: dropRate >= 0.2 ? 'high' : dropRate >= 0.1 ? 'medium' : 'low',
    ...extra,
  };
}

export function forecasting(input) {
  const horizon = number(input.horizon || 30, 'horizon', 1, 365);
  const useSeasonality = input.seasonal === true;
  const rawSeries = Array.isArray(input.series) ? input.series : null;

  if (rawSeries && rawSeries.length) {
    const points = rawSeries.map((row, index) => ({
      date: row.date ?? row.at ?? null,
      value: number(row.value ?? row.quantity ?? row.qty ?? 0, `series[${index}].value`, 0),
      sku: row.sku ?? '__all__',
    }));
    const dated = points.every((point) => parseDate(point.date));
    if (dated) points.sort((a, b) => parseDate(a.date) - parseDate(b.date));
    const skus = [...new Set(points.map((point) => point.sku))];
    const asOf = points.map((point) => point.date).filter(Boolean).at(-1) ?? input.asOf ?? null;
    const period = Number.isFinite(input.seasonLength) ? input.seasonLength : 7;
    const perSku = [];
    let totalForecast = new Array(horizon).fill(0), totalLower = new Array(horizon).fill(0), totalUpper = new Array(horizon).fill(0);
    const alerts = [];
    const dailyForecast = {};
    for (const sku of skus) {
      const skuPoints = points.filter((point) => point.sku === sku);
      const values = skuPoints.map((point) => point.value);
      const fit = fitSeries(values, horizon, period);
      const profile = seasonalProfile(values, period);
      const calendar = calendarSeasonality(skuPoints, period);
      const forecast = fit.forecast.map((value, index) => {
        if (!useSeasonality || !profile) return value;
        const factor = profile[(values.length + index) % profile.length];
        return value * factor;
      });
      const error = fit.best.error;
      const lower = forecast.map((value) => Math.max(0, value - 1.96 * error));
      const upper = forecast.map((value) => value + 1.96 * error);
      totalForecast = totalForecast.map((value, index) => value + forecast[index]);
      totalLower = totalLower.map((value, index) => value + lower[index]);
      totalUpper = totalUpper.map((value, index) => value + upper[index]);
      const trend = trendBlock(values, skuPoints);
      const recent = values.slice(-Math.min(7, Math.max(1, Math.floor(values.length / 4))));
      const expected = mean(recent);
      const actual = mean(values.slice(-Math.min(7, Math.max(1, Math.floor(values.length / 4)))));
      const predictedLevel = fit.level;
      const alert = dropAlert('sales_drop_vs_forecast', actual, predictedLevel, { sku, periodDays: recent.length });
      if (alert) alerts.push(alert);
      const drop = dropAlert('sales_drop_vs_baseline', actual, expected, { sku });
      if (drop && (!alert || drop.dropRate > alert.dropRate)) alerts.push(drop);
      dailyForecast[sku] = mean(forecast.slice(0, Math.min(7, forecast.length)));
      perSku.push({
        sku,
        forecast: forecast.map((value) => round(value, 3)),
        lower: lower.map((value) => round(value, 3)),
        upper: upper.map((value) => round(value, 3)),
        dailyForecast: round(dailyForecast[sku], 3),
        horizonTotal: round(sumBy(forecast, (value) => value), 3),
        method: 'holt_linear',
        seasonality: { applied: useSeasonality && !!profile, period, factors: profile ? profile.map((value) => round(value, 4)) : null, calendar },
        trend,
        backtest: { holdout: fit.holdout, mae: round(fit.best.error, 3), seasonalNaiveMae: round(fit.baselineMae, 3), beatsBaseline: fit.best.error <= fit.baselineMae },
      });
    }
    const weightedMae = mean(perSku.map((sku) => sku.backtest.mae));
    const weightedBaseline = mean(perSku.map((sku) => sku.backtest.seasonalNaiveMae));
    const purchaseOrders = buildPurchaseOrders(input.stock, dailyForecast, asOf, { defaultDailyForecast: mean(Object.values(dailyForecast)) });
    const output = {
      forecast: totalForecast.map((value) => round(value, 3)),
      lower: totalLower.map((value) => round(value, 3)),
      upper: totalUpper.map((value) => round(value, 3)),
      model: { kind: 'holt_linear', perSku: true, seasonality: useSeasonality },
      backtest: { holdout: perSku[0]?.backtest.holdout ?? 0, mae: round(weightedMae, 3), seasonalNaiveMae: round(weightedBaseline, 3), beatsBaseline: weightedMae <= weightedBaseline },
      caveat: 'Интервал основан на ошибке короткого backtest и не гарантирует будущий спрос.',
      skus: perSku,
      seasonality: { applied: useSeasonality, period, calendar: calendarSeasonality(points, period) },
      trend: trendBlock(points.map((point) => point.value), points),
      purchaseOrders,
      alerts,
      asOf: isoDay(asOf),
    };
    return result(output, {
      artifacts: [{ kind: 'forecast.series', content: output }, { kind: 'forecast.purchase_orders', content: purchaseOrders }],
      effects: input.createPurchaseOrders ? purchaseOrders.map((order) => ({ type: 'procurement.create_draft', integration: input.integration || 'erp', payload: order, consequential: true, idempotencyKey: `forecast:po:${order.sku}:${order.orderDate}` })) : [],
      usage: { unit: 'forecast', quantity: Math.max(1, perSku.length) },
    });
  }

  const values = array(input.values ?? [], 'values', 1_000_000);
  if (values.length < 4) {
    const empty = {
      forecast: [], lower: [], upper: [],
      model: { kind: 'holt_linear', alpha: null, beta: null },
      backtest: { holdout: 0, mae: null, seasonalNaiveMae: null, beatsBaseline: null },
      caveat: 'Недостаточно истории для прогноза: нужно не менее 4 наблюдений.',
      skus: [],
      seasonality: { applied: false, period: 7, factors: null, calendar: { byWeekday: [], byMonth: [] } },
      trend: { slopePerPeriod: 0, slopePerDay: null, direction: 'flat', changeRatePerPeriod: 0, note: 'Нет данных.' },
      purchaseOrders: [],
      alerts: [],
    };
    return result(empty, { artifacts: [{ kind: 'forecast.series', content: empty }], usage: { unit: 'forecast', quantity: 1 } });
  }
  values.forEach((value, i) => number(value, `values[${i}]`, 0));
  const seasonLength = input.seasonLength || 1;
  const fit = fitSeries(values, horizon, seasonLength);
  const baseForecast = fit.forecast;
  const profile = seasonalProfile(values, seasonLength > 1 ? seasonLength : 7);
  const calendar = calendarSeasonality(values.map((value, index) => ({ date: null, value })), 7);
  const forecast = useSeasonality && profile
    ? baseForecast.map((value, index) => value * profile[(values.length + index) % profile.length])
    : baseForecast;
  const error = fit.best.error;
  const output = {
    forecast: forecast.map((v) => round(v, 3)),
    lower: forecast.map((v) => round(Math.max(0, v - 1.96 * error), 3)),
    upper: forecast.map((v) => round(v + 1.96 * error, 3)),
    model: { kind: 'holt_linear', alpha: fit.best.alpha, beta: fit.best.beta },
    backtest: { holdout: fit.holdout, mae: round(fit.best.error, 3), seasonalNaiveMae: round(fit.baselineMae, 3), beatsBaseline: fit.best.error <= fit.baselineMae },
    caveat: 'Интервал основан на ошибке короткого backtest и не гарантирует будущий спрос.',
    skus: [],
    seasonality: {
      applied: useSeasonality,
      period: seasonLength > 1 ? seasonLength : 7,
      factors: profile ? profile.map((value) => round(value, 4)) : null,
      calendar,
      note: 'Профиль сезонности построен по циклу длиной period; при отсутствии календаря используется индексный цикл.',
    },
    trend: trendBlock(values, values.map((value, index) => ({ date: null, value }))),
    purchaseOrders: buildPurchaseOrders(input.stock, {}, input.asOf ?? null, { defaultDailyForecast: mean(forecast.slice(0, Math.min(7, forecast.length))) }),
    alerts: (() => {
      const recent = values.slice(-Math.min(7, Math.max(1, Math.floor(values.length / 4))));
      const actual = mean(recent);
      const expected = fit.level + (values.length - recent.length + 1) * fit.trend;
      const alert = dropAlert('sales_drop_vs_forecast', actual, expected, { periodDays: recent.length });
      return alert ? [alert] : [];
    })(),
  };
  return result(output, { artifacts: [{ kind: 'forecast.series', content: output }], usage: { unit: 'forecast', quantity: 1 } });
}

/* ============================================================
   3. reporting
   ============================================================ */

const PHRASING_SCHEMA = modelSchema({ phrasing: { type: 'string', minLength: 1 } });

const QUESTION_METRICS = [
  { code: 'revenue', patterns: [/выручк/i, /оборот/i, /revenue/i, /заработал/i, /деньг/i], label: 'Выручка', unit: '₽' },
  { code: 'quantity', patterns: [/количеств/i, /штук/i, /объ[её]м продаж/i, /quantity/i], label: 'Количество', unit: 'шт.' },
  { code: 'average_check', patterns: [/средн(ий|ний)\s*чек/i, /average\s*check/i], label: 'Средний чек', unit: '₽' },
  { code: 'growth', patterns: [/рост/i, /падени/i, /динамик/i, /изменени/i, /процент/i, /сравнени/i], label: 'Изменение к прошлому периоду', unit: '%' },
  { code: 'top', patterns: [/топ/i, /лидер/i, /кто прин[её]с/i, /лучш/i, /худш/i], label: 'Лидер выручки', unit: '₽' },
  { code: 'operations', patterns: [/операц/i, /чеков/i, /заказов/i, /строк/i], label: 'Операций', unit: 'шт.' },
];

function formatMoney(value) {
  if (!Number.isFinite(value)) return '—';
  return `${Math.round(value / 100).toLocaleString('ru-RU')} ₽`;
}

function numberWords(value) {
  if (!Number.isFinite(value)) return 'ноль';
  return Math.round(value).toLocaleString('ru-RU');
}

function buildNarrative(metrics) {
  const { totalRevenueMinor, totalQuantity, averageCheckMinor, growthRate, top, rows, anomalies, period } = metrics;
  const headline = growthRate === null
    ? `Выручка за ${period || 'период'}: ${formatMoney(totalRevenueMinor)}`
    : `Выручка за ${period || 'период'}: ${formatMoney(totalRevenueMinor)} (${growthRate >= 0 ? '+' : ''}${(growthRate * 100).toFixed(1)}% к прошлому периоду)`;
  const dynamics = growthRate === null
    ? ['Сравнение с прошлым периодом недоступно: нет базовой выручки.']
    : [`Динамика: ${growthRate >= 0 ? 'рост' : 'снижение'} на ${Math.abs(growthRate * 100).toFixed(1)}%.`];
  const leader = top[0]
    ? `Лидер — ${top[0].name}: ${formatMoney(top[0].revenueMinor)} (${(top[0].share * 100).toFixed(1)}% выручки).`
    : 'Лидер не определён: нет данных по категориям.';
  const concentration = top.length >= 2
    ? `Топ-2 категории дают ${(top.slice(0, 2).reduce((sum, item) => sum + item.share, 0) * 100).toFixed(1)}% выручки — концентрация ${top[0] && top[0].share > 0.6 ? 'высокая' : 'умеренная'}.`
    : 'Концентрация выручки не оценивается.';
  const anomalyLines = anomalies.length
    ? anomalies.slice(0, 3).map((item) => `Аномалия: ${item.label} = ${formatMoney(item.value)} (отклонение ${(item.deviationRate * 100).toFixed(0)}% от среднего).`)
    : ['Явных аномалий в строках не найдено.'];
  const actions = [];
  if (growthRate !== null && growthRate < 0) actions.push('Разобрать причины снижения по категориям и закрепить план возврата к базе.');
  if (top[0] && top[0].share > 0.6) actions.push('Снизить зависимость от одной категории: расширить линейку и каналы.');
  if (anomalies.length) actions.push('Проверить аномальные строки: возможны дубли или возвраты.');
  if (!actions.length) actions.push('Держать текущий план продаж и контролировать динамику ежедневно.');
  return {
    headline,
    metrics: [
      { label: 'Выручка', value: totalRevenueMinor, unit: '₽' },
      { label: 'Операций', value: rows.length, unit: 'шт.' },
      { label: 'Количество', value: totalQuantity, unit: 'шт.' },
      { label: 'Средний чек', value: averageCheckMinor, unit: '₽' },
      { label: 'Изменение к базе', value: growthRate === null ? null : round(growthRate * 100, 2), unit: '%' },
    ],
    sections: {
      top: [leader, concentration],
      dynamics,
      anomalies: anomalyLines,
    },
    conclusions: [
      headline,
      ...dynamics,
      leader,
      ...anomalyLines,
    ],
    actions,
    narrative: [headline, ...dynamics, leader, concentration, ...anomalyLines, 'Что делать: ' + actions.join(' ')].join(' '),
  };
}

function buildVoiceText(narrative, metrics) {
  const parts = [];
  parts.push(narrative.headline.replace(/₽/g, 'рублей'));
  parts.push(`Операций: ${numberWords(metrics.rows.length)}.`);
  parts.push(`Средний чек: ${formatMoney(metrics.averageCheckMinor).replace('₽', 'рублей')}.`);
  if (metrics.growthRate !== null) parts.push(`Изменение к прошлому периоду: ${metrics.growthRate >= 0 ? 'рост' : 'снижение'} на ${Math.abs(metrics.growthRate * 100).toFixed(1)} процента.`);
  if (metrics.top[0]) parts.push(`Лидер: ${metrics.top[0].name}, доля ${(metrics.top[0].share * 100).toFixed(0)} процентов.`);
  parts.push('Рекомендация: ' + narrative.actions[0]);
  return parts.join(' [пауза] ');
}

function answerQuestion(question, metrics) {
  const lower = String(question).toLowerCase();
  const metric = QUESTION_METRICS.find((item) => item.patterns.some((pattern) => pattern.test(lower)));
  const isWhy = /почему|причин|из-за чего|отчего/.test(lower);
  const isHowMuch = /сколько|как много|какой объ[её]м|итого/.test(lower);
  const values = {
    revenue: metrics.totalRevenueMinor,
    quantity: metrics.totalQuantity,
    average_check: metrics.averageCheckMinor,
    growth: metrics.growthRate === null ? null : round(metrics.growthRate * 100, 2),
    top: metrics.top[0]?.revenueMinor ?? null,
    operations: metrics.rows.length,
  };
  const chosen = metric ? metric.code : (isHowMuch ? 'revenue' : 'revenue');
  const value = values[chosen] ?? null;
  const unit = chosen === 'growth' ? '%' : chosen === 'quantity' || chosen === 'operations' ? 'шт.' : '₽';
  const facts = [
    { label: 'Выручка', value: metrics.totalRevenueMinor, unit: '₽' },
    { label: 'Операций', value: metrics.rows.length, unit: 'шт.' },
    { label: 'Изменение к базе', value: metrics.growthRate === null ? null : round(metrics.growthRate * 100, 2), unit: '%' },
  ];
  if (metrics.top[0]) facts.push({ label: `Лидер: ${metrics.top[0].name}`, value: metrics.top[0].revenueMinor, unit: '₽' });
  let explanation;
  if (isWhy) {
    const direction = metrics.growthRate === null ? 'нет базы для сравнения' : metrics.growthRate >= 0 ? 'выросла' : 'снизилась';
    explanation = metrics.growthRate === null
      ? `Причину изменения определить нельзя: нет выручки прошлого периода. Опора — лидер ${metrics.top[0]?.name || 'не определён'}.`
      : `Выручка ${direction} на ${Math.abs(metrics.growthRate * 100).toFixed(1)}%. Основной вклад: ${metrics.top[0]?.name || 'нет данных'} (${metrics.top[0] ? (metrics.top[0].share * 100).toFixed(1) : '0'}% выручки).`;
  } else if (chosen === 'top') {
    explanation = metrics.top[0]
      ? `Лидер — ${metrics.top[0].name}: ${formatMoney(metrics.top[0].revenueMinor)}, доля ${(metrics.top[0].share * 100).toFixed(1)}%.`
      : 'Данных по категориям нет.';
  } else if (chosen === 'growth') {
    explanation = metrics.growthRate === null
      ? 'Сравнение с прошлым периодом недоступно: нет базовой выручки.'
      : `Выручка ${metrics.growthRate >= 0 ? 'выросла' : 'снизилась'} на ${Math.abs(metrics.growthRate * 100).toFixed(1)}%.`;
  } else {
    explanation = `${metrics.label || 'Показатель'}: ${chosen === 'quantity' || chosen === 'operations' ? numberWords(value) : formatMoney(value)} за ${metrics.period || 'период'}.`;
  }
  return {
    question: String(question),
    metric: chosen,
    value,
    unit,
    explanation,
    facts,
    modelPhrasing: null,
    modelUsed: false,
    deterministic: true,
    note: 'Числа рассчитаны детерминированно; модель может переформулировать текст, но не значения.',
  };
}

export function reporting(input, context) {
  const rows = array(input.rows ?? [], 'rows', 1_000_000);
  const revenueKey = input.revenueKey || 'revenueMinor';
  const quantityKey = input.quantityKey || 'quantity';
  const revenueOf = (row) => {
    if (row[revenueKey] !== undefined) return Number(row[revenueKey]) || 0;
    if (row.metric !== undefined && row.value !== undefined) return Number(row.value) || 0;
    return 0;
  };
  const totalRevenue = rows.reduce((sum, row) => sum + revenueOf(row), 0);
  const totalQuantity = rows.reduce((sum, row) => sum + (Number(row[quantityKey]) || 0), 0);
  const groups = {};
  for (const row of rows) {
    const key = row[input.groupBy || 'category'] || row.metric || 'other';
    groups[key] = (groups[key] || 0) + revenueOf(row);
  }
  const top = Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, value]) => ({ name, revenueMinor: value, share: totalRevenue ? round(value / totalRevenue, 4) : 0 }));
  const previousRevenue = input.previousPeriodRevenueMinor;
  const growth = Number.isFinite(previousRevenue) && previousRevenue !== 0 ? round((totalRevenue - previousRevenue) / Math.abs(previousRevenue), 4) : null;
  const summary = `Выручка: ${(totalRevenue / 100).toFixed(2)} ₽. Операций: ${rows.length}. Количество: ${totalQuantity}.${growth === null ? ' Сравнение с прошлым периодом: недостаточно данных.' : ` Изменение к прошлому периоду: ${(growth * 100).toFixed(1)}%.`} Топ-5: ${top.map((item) => item.name).join(', ') || 'нет данных'}.`;

  const values = rows.map((row) => revenueOf(row));
  const average = values.length ? mean(values) : 0;
  const deviation = values.length ? stddev(values) : 0;
  const anomalies = values.map((value, index) => ({
    index,
    label: rows[index]?.[input.groupBy || 'category'] || rows[index]?.metric || `строка ${index + 1}`,
    value,
    deviationRate: average ? round((value - average) / average, 4) : 0,
  })).filter((item) => deviation > 0 && Math.abs(item.deviationRate) >= 0.5);

  const metrics = { totalRevenueMinor: totalRevenue, totalQuantity, averageCheckMinor: totalQuantity ? Math.round(totalRevenue / totalQuantity) : null, growthRate: growth, top, rows, anomalies, period: input.period || null };
  const narrative = buildNarrative(metrics);
  const voiceText = buildVoiceText(narrative, metrics);
  const answer = input.question ? answerQuestion(input.question, metrics) : null;
  const schedule = input.schedule || null;
  const scheduleRecipients = Array.isArray(schedule?.recipients) ? schedule.recipients : [];

  const output = {
    totalRevenueMinor: totalRevenue,
    totalQuantity,
    averageCheckMinor: totalQuantity ? Math.round(totalRevenue / totalQuantity) : null,
    growthRate: growth,
    top,
    summary,
    evidence: { rowCount: rows.length, period: input.period || null },
    report: narrative,
    narrative: narrative.narrative,
    anomalies,
    voiceText,
    voiceRequested: input.voice === true,
    answer,
    schedule: schedule ? { recipients: scheduleRecipients, cron: schedule.cron ?? null, enabled: scheduleRecipients.length > 0 && !!schedule.cron } : null,
  };

  const effects = [];
  if (scheduleRecipients.length) {
    effects.push({
      type: 'email.send_report',
      integration: 'smtp',
      payload: { recipients: scheduleRecipients, cron: schedule.cron ?? null, schedule, report: narrative, voiceText },
      consequential: true,
      idempotencyKey: `email:report:${schedule.cron || 'manual'}`,
    });
  } else if (input.recipients?.length) {
    effects.push({ type: 'email.send_report', integration: 'smtp', payload: { recipients: input.recipients, summary }, consequential: true });
  }

  let pending = null;
  if (answer && input.useModel !== false && context?.model?.complete) {
    pending = context.model.complete({
      system: 'Сформулируй короткий ответ руководителю на русском языке по данным отчёта. Числа не меняй и не выдумывай.',
      prompt: JSON.stringify({ question: answer.question, metric: answer.metric, value: answer.value, unit: answer.unit, facts: answer.facts, explanation: answer.explanation }),
      schema: PHRASING_SCHEMA,
    }).then((response) => {
      if (response?.phrasing) { answer.modelPhrasing = response.phrasing; answer.modelUsed = true; }
    }).catch(() => {
      answer.modelUsed = false;
      answer.modelError = 'Модель недоступна: использован детерминированный ответ.';
    });
  }
  const payload = result(output, {
    artifacts: [{ kind: 'report.management', content: { summary, top, growthRate: growth, report: narrative, answer, voiceText } }],
    effects,
    usage: { unit: 'report', quantity: 1 },
  });
  return hybrid(payload, pending);
}


/* ============================================================
   4. security
   ============================================================ */

export function security(input) {
  const events = array(input.events, 'events', 1_000_000);
  const globalBaseline = input.baseline || {};
  const baselines = input.baselines || {};
  const eventTimes = events.map((event) => parseDate(event.at ?? event.time ?? event.timestamp));
  const dated = eventTimes.filter(Boolean);
  const anchor = parseDate(input.windowAnchor) ?? (dated.length ? new Date(Math.max(...dated.map((date) => date.getTime()))) : null);
  const windowStartAbs = parseDate(input.windowStart);
  const windowEndAbs = parseDate(input.windowEnd);
  const windowMinutes = Number.isFinite(input.windowMinutes) ? input.windowMinutes : null;
  const scoped = events.filter((event, index) => {
    const at = eventTimes[index];
    if (!at) return true;
    if (windowStartAbs && at < windowStartAbs) return false;
    if (windowEndAbs && at > windowEndAbs) return false;
    if (windowMinutes && anchor && at.getTime() < anchor.getTime() - windowMinutes * 60000) return false;
    return true;
  });
  const baselineFor = (actor) => baselines[actor] || baselines['*'] || globalBaseline.perActor?.[actor] || globalBaseline || {};
  const incidents = [];
  const volumeFlagged = new Set();
  const runningCount = new Map();
  for (const [index, event] of scoped.entries()) {
    const actor = event.actor ?? event.user ?? event.subject ?? null;
    const baseline = baselineFor(actor);
    const devices = baseline.devices ?? baseline.knownDevices ?? null;
    const ips = baseline.ips ?? null;
    const geos = baseline.geos ?? baseline.knownGeos ?? baseline.countries ?? null;
    const workHours = baseline.workHours ?? null;
    const maxBytes = baseline.maxBytes ?? null;
    const maxFailedLogins = baseline.maxFailedLogins ?? null;
    const knownTypes = baseline.knownTypes ?? null;
    const maxEvents = baseline.maxEvents ?? baseline.maxEventsPerWindow ?? null;
    const device = event.device ?? event.deviceId ?? null;
    const ip = event.ip ?? event.ipAddress ?? null;
    const geo = event.geo ?? event.country ?? event.location ?? null;
    const bytes = Number.isFinite(event.bytes) ? event.bytes : (Number.isFinite(event.downloadsBytes) ? event.downloadsBytes : null);
    const at = eventTimes[index];
    const hour = Number.isFinite(event.hour) ? event.hour : (at ? at.getUTCHours() : null);
    const seen = (runningCount.get(actor) || 0) + 1;
    runningCount.set(actor, seen);
    const reasons = [];
    const facts = [];
    if (device && devices && !devices.includes(device)) {
      reasons.push('new_device');
      facts.push({ code: 'new_device', label: 'Новое устройство', value: device, baseline: devices });
    }
    if (ip && ips && !ips.includes(ip)) {
      reasons.push('new_ip');
      facts.push({ code: 'new_ip', label: 'Новый IP-адрес', value: ip, baseline: ips });
    }
    if (geo && geos && !geos.includes(geo)) {
      reasons.push('new_geo');
      facts.push({ code: 'new_geo', label: 'Новая география входа', value: geo, baseline: geos });
    }
    if (bytes !== null && Number.isFinite(maxBytes) && bytes > maxBytes) {
      reasons.push('download_above_baseline');
      facts.push({ code: 'download_above_baseline', label: 'Объём скачивания выше базового', value: bytes, limit: maxBytes });
    }
    if (hour !== null && workHours && (hour < workHours[0] || hour > workHours[1])) {
      reasons.push('outside_work_hours');
      facts.push({ code: 'outside_work_hours', label: 'Действие вне рабочего окна', value: hour, window: workHours });
    }
    if ((event.failedLogins || 0) >= (maxFailedLogins || 5)) {
      reasons.push('brute_force_threshold');
      facts.push({ code: 'brute_force_threshold', label: 'Превышен порог неудачных входов', value: event.failedLogins || 0, limit: maxFailedLogins || 5 });
    }
    if (knownTypes && event.type && !knownTypes.includes(event.type)) {
      reasons.push('unusual_operation_type');
      facts.push({ code: 'unusual_operation_type', label: 'Нетипичная операция', value: event.type, baseline: knownTypes });
    }
    if (event.ok === false) {
      reasons.push('failed_auth');
      facts.push({ code: 'failed_auth', label: 'Неуспешная операция', value: event.type ?? 'unknown' });
    }
    if (Number.isFinite(maxEvents) && seen > maxEvents && !volumeFlagged.has(actor)) {
      volumeFlagged.add(actor);
      reasons.push('unusual_operation_volume');
      facts.push({ code: 'unusual_operation_volume', label: 'Объём операций выше базового', value: seen, limit: maxEvents });
    }
    if (!reasons.length) continue;
    const critical = (reasons.includes('brute_force_threshold') && reasons.includes('download_above_baseline'))
      || (Number.isFinite(maxEvents) && seen > maxEvents * 3);
    const severity = critical ? 'critical' : (reasons.includes('download_above_baseline') || reasons.includes('brute_force_threshold') || reasons.includes('unusual_operation_volume') ? 'high' : 'medium');
    const explanation = `Актор ${actor ?? 'неизвестен'}: ${facts.map((fact) => fact.label).join('; ')}.`;
    incidents.push({
      index,
      actor,
      reasons,
      severity,
      event,
      recommendedAction: severity === 'critical' || severity === 'high' ? 'quarantine_and_review' : 'review',
      codes: reasons,
      facts,
      explanation,
      at: at ? at.toISOString() : null,
    });
  }

  // Связка событий одного актора в один инцидент.
  const groups = [];
  const byActor = new Map();
  for (const incident of incidents) {
    const key = incident.actor ?? '__unknown__';
    if (!byActor.has(key)) byActor.set(key, []);
    byActor.get(key).push(incident);
  }
  const rank = { low: 0, medium: 1, high: 2, critical: 3 };
  for (const [actor, items] of byActor.entries()) {
    const codes = [...new Set(items.flatMap((item) => item.reasons))];
    const severity = items.reduce((best, item) => (rank[item.severity] > rank[best] ? item.severity : best), 'low');
    groups.push({
      actor: actor === '__unknown__' ? null : actor,
      eventIndices: items.map((item) => item.index),
      codes,
      severity,
      facts: items.flatMap((item) => item.facts),
      explanation: `Связанные события актора ${actor === '__unknown__' ? 'неизвестен' : actor}: ${codes.join(' + ')}.`,
      recommendedAction: severity === 'critical' || severity === 'high' ? 'quarantine_and_review' : 'review',
    });
  }
  groups.sort((a, b) => rank[b.severity] - rank[a.severity]);

  const effects = [];
  if (input.quarantine === true) {
    for (const incident of incidents.filter((item) => item.severity === 'high' || item.severity === 'critical')) {
      effects.push({
        type: 'security.quarantine',
        integration: input.integration || 'siem',
        payload: incident,
        consequential: true,
        idempotencyKey: `security:${incident.actor}:${incident.index}`,
      });
    }
  }
  if (input.notify !== false) {
    for (const group of groups.filter((item) => item.severity === 'high' || item.severity === 'critical')) {
      effects.push({
        type: 'security.notify',
        integration: input.notifyIntegration || input.integration || 'siem',
        payload: { actor: group.actor, severity: group.severity, codes: group.codes, facts: group.facts, explanation: group.explanation },
        consequential: true,
        idempotencyKey: `security:notify:${group.actor ?? 'unknown'}:${group.codes.join('+')}`,
      });
    }
  }
  const output = {
    events: events.length,
    incidents,
    monitoringOnly: input.quarantine !== true,
    window: {
      anchor: anchor ? anchor.toISOString() : null,
      minutes: windowMinutes,
      from: windowStartAbs ? windowStartAbs.toISOString() : (anchor && windowMinutes ? new Date(anchor.getTime() - windowMinutes * 60000).toISOString() : null),
      to: windowEndAbs ? windowEndAbs.toISOString() : (anchor ? anchor.toISOString() : null),
      windowedEvents: scoped.length,
    },
    groups,
    needs: [{ type: 'siem.collect', integration: input.integration || 'siem', note: 'Для непрерывного потока нужен источник событий SIEM; агент обрабатывает переданный пакет.' }],
  };
  return result(output, { effects, usage: { unit: 'event', quantity: Math.max(1, events.length) } });
}

/* ============================================================
   5. financial-monitoring
   ============================================================ */

const RISK_WEIGHT = { critical: 100, high: 35, medium: 15, low: 5 };

export function financialMonitoring(input) {
  const transactions = array(input.transactions ?? [], 'transactions', 1_000_000);
  const counterparties = array(input.counterparties ?? [], 'counterparties', 10000);
  const registry = input.registry || {};
  const rawInn = input.inn ?? transactions[0]?.counterpartyInn ?? counterparties[0]?.inn ?? null;
  const inn = rawInn === null || rawInn === undefined ? null : text(String(rawInn), 'inn', 12);
  const largeAmountMinor = input.largeAmountMinor || 100_000_000;
  const turnoverThresholdMinor = input.turnoverThresholdMinor ?? 1_000_000;

  const risks = [];
  if (inn && !validInn(inn)) risks.push({ code: 'invalid_inn', severity: 'critical' });
  for (const key of ['bankruptcy', 'disqualified', 'rnp']) if (registry[key]) risks.push({ code: key, severity: 'critical' });
  if (registry.taxDebtMinor > 0) risks.push({ code: 'tax_debt', severity: 'high', amountMinor: registry.taxDebtMinor });
  if (registry.enforcementCount > 0) risks.push({ code: 'enforcement', severity: 'high', count: registry.enforcementCount });
  if (registry.activeLawsuitsCount > 0) risks.push({ code: 'lawsuits', severity: 'medium', count: registry.activeLawsuitsCount });

  // Связи: совпадение ИНН руководителя между контрагентами.
  const byDirector = new Map();
  for (const counterparty of counterparties) {
    const director = counterparty.directorInn ?? null;
    if (!director) continue;
    if (!byDirector.has(director)) byDirector.set(director, []);
    byDirector.get(director).push(counterparty);
  }
  const byInn = new Map(counterparties.map((counterparty) => [counterparty.inn, counterparty]));
  const turnover = new Map();
  for (const transaction of transactions) {
    const key = transaction.counterpartyInn ?? transaction.counterparty ?? null;
    turnover.set(key, (turnover.get(key) || 0) + Math.abs(Number(transaction.amountMinor) || 0));
  }

  const counterpartyBlocks = counterparties.map((counterparty) => {
    const counterpartyRisks = [];
    if (counterparty.inn && !validInn(String(counterparty.inn))) counterpartyRisks.push({ code: 'invalid_inn', severity: 'critical' });
    for (const key of ['bankruptcy', 'disqualified', 'rnp']) if (counterparty[key]) counterpartyRisks.push({ code: key, severity: 'critical' });
    if (counterparty.taxDebtMinor > 0) counterpartyRisks.push({ code: 'tax_debt', severity: 'high', amountMinor: counterparty.taxDebtMinor });
    if (counterparty.enforcementCount > 0) counterpartyRisks.push({ code: 'enforcement', severity: 'high', count: counterparty.enforcementCount });
    if (counterparty.activeLawsuitsCount > 0) counterpartyRisks.push({ code: 'lawsuits', severity: 'medium', count: counterparty.activeLawsuitsCount });
    const director = counterparty.directorInn ?? null;
    const peers = director ? (byDirector.get(director) || []) : [];
    if (peers.length > 1) {
      counterpartyRisks.push({
        code: 'shared_director',
        severity: 'high',
        directorInn: director,
        linkedInns: peers.map((peer) => peer.inn).filter((value) => value !== counterparty.inn),
        detail: 'Совпадает ИНН руководителя с другими контрагентами проверки.',
      });
    }
    const turnoverValue = turnover.get(counterparty.inn) || 0;
    const founded = counterparty.founded ?? null;
    const oneDay = [];
    for (const transaction of transactions.filter((item) => (item.counterpartyInn ?? item.counterparty) === counterparty.inn)) {
      const days = dayDiff(founded, transaction.date);
      if (days !== null && days >= 0 && days <= 30) {
        oneDay.push({ code: 'one_day_company', severity: 'high', transactionDate: transaction.date, daysSinceRegistration: days, detail: 'Операция прошла в первые 30 дней после регистрации.' });
      }
    }
    for (const item of oneDay) counterpartyRisks.push(item);
    if (turnoverValue > turnoverThresholdMinor && !Number.isFinite(counterparty.revenue)) {
      counterpartyRisks.push({ code: 'no_revenue_footprint', severity: 'medium', turnoverMinor: turnoverValue, detail: 'Оборот есть, а выручка в профиле не раскрыта.' });
    }
    if (turnoverValue > turnoverThresholdMinor && !Number.isFinite(counterparty.staff)) {
      counterpartyRisks.push({ code: 'no_staff', severity: 'medium', turnoverMinor: turnoverValue, detail: 'Оборот есть, а численность в профиле не раскрыта.' });
    }
    const penalty = counterpartyRisks.reduce((total, risk) => total + (RISK_WEIGHT[risk.severity] || 0), 0);
    return {
      inn: counterparty.inn ?? null,
      name: counterparty.name ?? null,
      founded: counterparty.founded ?? null,
      revenue: counterparty.revenue ?? null,
      staff: counterparty.staff ?? null,
      directorInn: director,
      turnoverMinor: turnoverValue,
      risks: counterpartyRisks,
      links: peers.filter((peer) => peer.inn !== counterparty.inn).map((peer) => ({ inn: peer.inn, name: peer.name ?? null, relation: 'same_director_inn' })),
      oneDayCompany: oneDay.length > 0,
      score: Math.max(0, 100 - penalty),
      humanReviewRequired: counterpartyRisks.length > 0,
    };
  });

  const flagged = transactions.map((transaction) => {
    const codes = [];
    const purpose = String(transaction.purpose || '');
    if (/обнал|снятие\s+налич|выдача\s+налич|cash\s?out|atm|чековая\s+транзакция/i.test(purpose)) {
      codes.push({ code: 'cash_out', severity: 'high', detail: 'Признак обнала в назначении платежа.' });
    }
    if (/крипт|bitcoin|btc\b|usdt|ethereum|eth\b|блокчейн|криптообмен|кошел[её]к/i.test(purpose)) {
      codes.push({ code: 'crypto', severity: 'high', detail: 'Признак операции с криптовалютой.' });
    }
    if (/возврат.*друг/i.test(purpose)) {
      codes.push({ code: 'refund_to_third_party', severity: 'high', detail: 'Возврат в пользу другого получателя.' });
    }
    if (transaction.isNewCounterparty && Math.abs(transaction.amountMinor) >= largeAmountMinor) {
      codes.push({ code: 'new_counterparty_large', severity: 'high', detail: 'Новый контрагент и крупная сумма.' });
    }
    const counterparty = byInn.get(transaction.counterpartyInn);
    if (counterparty) {
      const block = counterpartyBlocks.find((item) => item.inn === counterparty.inn);
      const critical = (block?.risks || []).filter((risk) => risk.severity === 'critical' || risk.code === 'one_day_company');
      for (const risk of critical) codes.push({ code: `counterparty_${risk.code}`, severity: risk.severity, detail: risk.detail || 'Риск по контрагенту.' });
    }
    return { transaction, codes };
  });

  // Возврат в тот же день и дробление платежа.
  const byDate = new Map();
  for (const item of flagged) {
    const date = item.transaction.date ?? null;
    if (!date) continue;
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(item);
  }
  for (const [date, items] of byDate.entries()) {
    for (const item of items) {
      const amount = Math.abs(item.transaction.amountMinor || 0);
      const counterparty = item.transaction.counterparty ?? null;
      const mirror = items.find((other) => other !== item
        && Math.abs(Math.abs(other.transaction.amountMinor || 0) - amount) < 1
        && (other.transaction.counterparty ?? null) !== counterparty);
      if (mirror) item.codes.push({ code: 'same_day_return', severity: 'high', detail: `Возврат на ту же сумму ${amount} в тот же день (${date}) другому контрагенту.` });
    }
    const groups = new Map();
    for (const item of items) {
      const key = item.transaction.counterpartyInn ?? item.transaction.counterparty ?? 'unknown';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    for (const [key, group] of groups.entries()) {
      const amounts = group.map((item) => Math.abs(item.transaction.amountMinor || 0));
      const total = amounts.reduce((sum, value) => sum + value, 0);
      if (group.length >= 3 && total >= largeAmountMinor && amounts.every((value) => value < largeAmountMinor)) {
        for (const item of group) item.codes.push({ code: 'split_payment', severity: 'high', detail: `Дробление: ${group.length} платежей на ${total} за ${date} (контрагент ${key}).` });
      }
    }
  }

  const suspicious = flagged.filter((item) => item.codes.length)
    .map((item) => ({ ...item.transaction, reason: 'transaction_rule', codes: item.codes.map((code) => code.code), ruleDetails: item.codes }));
  const counterpartyPenalty = counterpartyBlocks.reduce((total, block) => total + block.risks.reduce((sum, risk) => sum + (RISK_WEIGHT[risk.severity] || 0), 0), 0);
  const score = Math.max(0, 100 - risks.reduce((sum, risk) => sum + (RISK_WEIGHT[risk.severity] || 0), 0) - counterpartyPenalty - suspicious.length * 15);
  const decision = score >= 80 ? 'allow_draft' : score >= 50 ? 'manual_review' : 'block_draft';
  const cfoEmail = input.cfo?.email ?? null;
  const cfoRequired = suspicious.length > 0 || risks.some((risk) => risk.severity === 'critical');
  const effects = [];
  if (suspicious.length) {
    effects.push({
      type: 'finance.freeze_transaction',
      integration: input.integration || 'bank',
      payload: { inn, suspicious, decision, score },
      consequential: true,
      idempotencyKey: `finance:freeze:${inn ?? 'unknown'}:${suspicious.length}`,
    });
  }
  if (cfoEmail && cfoRequired) {
    effects.push({
      type: 'finance.notify_cfo',
      integration: input.emailIntegration || 'email',
      payload: {
        email: cfoEmail,
        inn,
        score,
        decision,
        risks,
        suspiciousTransactions: suspicious.map((item) => ({ id: item.id ?? null, amountMinor: item.amountMinor ?? null, counterparty: item.counterparty ?? null, codes: item.codes })),
        summary: `Подозрительных операций: ${suspicious.length}. Решение: ${decision}, риск-скор ${score}.`,
      },
      consequential: true,
      idempotencyKey: `finance:cfo:${inn ?? 'unknown'}:${suspicious.length}`,
    });
  }
  const output = {
    inn,
    score,
    decision,
    risks,
    suspiciousTransactions: suspicious,
    evidence: registry.evidence || null,
    registryObservedAt: registry.observedAt || null,
    humanReviewRequired: true,
    counterparties: counterpartyBlocks,
    cfoNotification: { email: cfoEmail, required: cfoRequired, notified: !!(cfoEmail && cfoRequired) },
    needs: [{ type: 'registry.check', integration: input.registryIntegration || 'registry', inns: counterparties.map((counterparty) => counterparty.inn).filter(Boolean), note: 'Связи, суды и долги берутся из внешнего реестра: передайте его данные в input.registry/array counterparty.' }],
    note: 'Данные реестра, судов и связей берутся из входа; агент не обращается к внешним источникам сам.',
  };
  return result(output, { effects, usage: { unit: 'counterparty', quantity: Math.max(1, counterparties.length || 1) } });
}

/* ============================================================
   6. compliance
   ============================================================ */

const LEAK_RULES = [
  { code: 'leak_credentials', severity: 'high', label: 'Утечка учётных данных', pattern: /парол[ьи]|passwd|password|api[-_ ]?key|токен|secret|логин|учётнw+ данные|доступы/i },
  { code: 'leak_personal_data', severity: 'high', label: 'Персональные данные', pattern: /паспорт| снилс|полисs*№|персональнw*s+данн|датаs+рожден|местоs+рожден|номерs+телефона/i },
  { code: 'leak_payment_details', severity: 'high', label: 'Платёжные реквизиты', pattern: /р\/с|расчетнw*s+счет|расчётнw*s+сч[её]т|номерs+сч[её]та|карт[а-я]*s*\d{4,}|iban|swift|bic/i },
];

export function compliance(input) {
  const messages = array(input.messages ?? [], 'messages', 1_000_000);
  const policies = input.policies ? array(input.policies, 'policies', 1000) : [];
  const calls = array(input.calls ?? [], 'calls', 100000);
  const documents = array(input.documents ?? [], 'documents', 100000);
  const policy = input.policy || {};
  const rules = [
    ...policies.map((item) => ({ name: item.name || 'Политика', forbidden: item.forbidden || [], required: item.required || [], leakMarkers: item.leakMarkers || [] })),
    ...(policy.forbidden || policy.required || policy.leakMarkers
      ? [{ name: policy.name || 'Регламент компании', forbidden: policy.forbidden || [], required: policy.required || [], leakMarkers: policy.leakMarkers || [] }]
      : []),
  ];
  const items = [
    ...messages.map((message, index) => ({ source: 'message', index, id: message.id ?? null, author: message.from ?? message.author ?? null, at: message.at ?? message.observedAt ?? null, text: String(message.text ?? '') })),
    ...calls.map((call, index) => ({ source: 'call', index, id: call.id ?? null, author: call.participant ?? call.author ?? null, at: call.at ?? null, text: String(call.transcript ?? '') })),
    ...documents.map((document, index) => ({ source: 'document', index, id: document.name ?? null, author: document.author ?? null, at: document.at ?? null, text: String(document.text ?? '') })),
  ];
  const violations = [];
  for (const item of items) {
    const haystack = item.text.toLowerCase();
    for (const rule of rules) {
      for (const phrase of rule.forbidden || []) {
        const index = haystack.indexOf(String(phrase).toLowerCase());
        if (index >= 0) {
          violations.push({
            messageIndex: item.index,
            policy: rule.name,
            type: 'forbidden',
            excerpt: item.text.slice(Math.max(0, index - 40), index + String(phrase).length + 40),
            observedAt: item.at,
            code: 'forbidden_phrase',
            phrase: String(phrase),
            author: item.author,
            at: item.at,
            source: item.source,
            itemId: item.id,
          });
        }
      }
      for (const phrase of rule.required || []) {
        if (!haystack.includes(String(phrase).toLowerCase())) {
          violations.push({
            messageIndex: item.index,
            policy: rule.name,
            type: 'required_missing',
            phrase: String(phrase),
            observedAt: item.at,
            code: 'required_missing',
            author: item.author,
            at: item.at,
            source: item.source,
            itemId: item.id,
          });
        }
      }
      for (const marker of rule.leakMarkers || []) {
        const needle = typeof marker === 'string' ? marker : (marker.value ?? marker.pattern ?? '');
        const code = typeof marker === 'string' ? 'leak_marker' : (marker.code ?? 'leak_marker');
        if (!needle) continue;
        const index = haystack.includes(String(needle).toLowerCase()) ? haystack.indexOf(String(needle).toLowerCase()) : -1;
        if (index >= 0) {
          violations.push({
            messageIndex: item.index,
            policy: rule.name,
            type: 'leak',
            excerpt: item.text.slice(Math.max(0, index - 40), index + String(needle).length + 40),
            observedAt: item.at,
            code,
            phrase: String(needle),
            author: item.author,
            at: item.at,
            source: item.source,
            itemId: item.id,
          });
        }
      }
    }
    for (const leak of LEAK_RULES) {
      const match = leak.pattern.exec(item.text);
      if (!match) continue;
      const index = match.index;
      violations.push({
        messageIndex: item.index,
        policy: 'Базовые правила защиты информации',
        type: 'leak',
        excerpt: item.text.slice(Math.max(0, index - 40), index + match[0].length + 40),
        observedAt: item.at,
        code: leak.code,
        severity: leak.severity,
        label: leak.label,
        author: item.author,
        at: item.at,
        source: item.source,
        itemId: item.id,
      });
    }
  }
  const byRule = {};
  const bySource = { message: 0, call: 0, document: 0 };
  const participants = new Set();
  let from = null, to = null;
  for (const violation of violations) {
    byRule[violation.code] = (byRule[violation.code] || 0) + 1;
    bySource[violation.source] = (bySource[violation.source] || 0) + 1;
    if (violation.author) participants.add(violation.author);
    const at = parseDate(violation.at);
    if (at) {
      const iso = at.toISOString();
      if (!from || iso < from) from = iso;
      if (!to || iso > to) to = iso;
    }
  }
  const regulatoryCodes = [...new Set(violations.map((violation) => violation.code))];
  const output = {
    checked: items.length,
    violations,
    auditReady: items.every((item) => !!item.at),
    evidencePreserved: true,
    checkedBySource: { message: messages.length, call: calls.length, document: documents.length },
    summary: { byRule, bySource, total: violations.length, participants: [...participants] },
    period: { from, to },
    participants: [...participants],
    regulatoryExport: {
      ready: items.length > 0 && items.every((item) => !!item.at),
      codes: regulatoryCodes,
      periodFrom: from,
      periodTo: to,
      records: violations.map((violation) => ({
        code: violation.code,
        policy: violation.policy,
        source: violation.source,
        author: violation.author,
        at: violation.at,
        excerpt: violation.excerpt,
      })),
      note: 'Выгрузка по периоду и нарушению: отфильтруйте records по periodFrom/periodTo и code.',
    },
  };
  return result(output, {
    artifacts: [
      { kind: 'compliance.audit', content: { violations, summary: output.summary, period: output.period, participants: output.participants } },
      { kind: 'compliance.regulatory_export', content: output.regulatoryExport },
    ],
    usage: { unit: 'message', quantity: Math.max(1, items.length) },
  });
}

/* ============================================================
   7. moderation
   ============================================================ */

const MEDIA_SCHEMA = modelSchema({
  category: { type: 'string', minLength: 1 },
  confidence: { type: 'number', minimum: 0, maximum: 1 },
  explanation: { type: 'string', minLength: 1 },
  prohibited: { type: 'boolean' },
});

function normalizeMedia(value) {
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return { usable: null, reason: 'media_reference_only' };
    const cleaned = value.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
    if (cleaned.length > 64 && /^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return { usable: cleaned, reason: null };
    return { usable: null, reason: 'media_not_base64' };
  }
  if (value && typeof value === 'object') {
    const raw = value.base64 ?? value.data ?? value.content ?? value.image ?? null;
    return raw ? normalizeMedia(raw) : { usable: null, reason: 'media_missing' };
  }
  return { usable: null, reason: 'media_missing' };
}

function mediaJob(item, context, policy) {
  return context.model.complete({
    system: 'You are a content moderation assistant for images and video frames. Report only what is visible, never invent content. Return strict JSON.',
    prompt: JSON.stringify({ task: 'media_moderation', blockedCategories: policy.blockedCategories || [], forbidden: policy.forbidden || [] }),
    images: item.mediaPayload,
    vision: true,
    schema: MEDIA_SCHEMA,
  }).then((response) => ({
    analyzed: true,
    category: response?.category ?? 'unknown',
    confidence: Number.isFinite(response?.confidence) ? response.confidence : 0,
    explanation: response?.explanation ?? '',
    prohibited: response?.prohibited === true,
  })).catch((error) => ({
    analyzed: false,
    reason: 'model_unavailable',
    detail: error?.message ?? 'Модель недоступна: медиа не проверено.',
  }));
}

export function moderation(input, context) {
  // items — каноническое поле контракта, messages — legacy-источник; берём непустой.
  const sourceItems = Array.isArray(input.items) && input.items.length ? input.items : (Array.isArray(input.messages) ? input.messages : []);
  const rawItems = array(sourceItems, 'items', 1_000_000);
  const policy = input.policy || {};
  const forbidden = policy.forbidden || [];
  const blockedCategories = policy.blockedCategories || [];
  const items = rawItems.map((item, index) => {
    const content = String(item.text ?? '');
    const urls = content.match(/https?:\/\//gi)?.length || 0;
    const spam = urls >= 3 || /(заработок.*быстро|кликни.*ссылк|бесплатно.*крипт|подпишись.*реклам)/i.test(content);
    const toxic = /идиот|тупой|дебил|ублюд|убью|ненавиж/i.test(content);
    const legalRisk = /(персональн\w*\s+данн|паспорт|карта\s*\d{12,}|угроз|шантаж)/i.test(content);
    const tone = sentiment(content);
    const lower = content.toLowerCase();
    const policyHits = forbidden.filter((phrase) => lower.includes(String(phrase).toLowerCase()));
    const categoryHits = blockedCategories.filter((category) => lower.includes(String(category).toLowerCase()));
    const reasons = [
      ...(spam ? ['spam'] : []),
      ...(toxic ? ['toxicity'] : []),
      ...(legalRisk ? ['legal_or_privacy_risk'] : []),
      ...(policyHits.length ? ['policy_violation'] : []),
      ...(categoryHits.length ? ['blocked_category'] : []),
    ];
    const image = item.image ? normalizeMedia(item.image) : null;
    const video = item.video ? normalizeMedia(item.video) : null;
    const mediaPayload = [];
    if (image?.usable) mediaPayload.push(image.usable);
    const frames = Array.isArray(item.video) ? item.video.map((frame) => normalizeMedia(frame)).filter((frame) => frame.usable).map((frame) => frame.usable) : [];
    for (const frame of frames) mediaPayload.push(frame);
    return {
      id: item.id ?? index,
      author: item.author ?? null,
      url: item.url ?? null,
      at: item.at ?? null,
      content,
      reasons,
      tone: tone.label,
      evidence: content.slice(0, 500),
      decision: reasons.length ? 'review_or_hide_draft' : 'allow',
      policyHits: policyHits.map((phrase) => String(phrase)),
      categoryHits: categoryHits.map((category) => String(category)),
      mediaPayload,
      media: {
        hasImage: !!item.image,
        hasVideo: !!item.video,
        analyzed: false,
        reason: item.image || item.video ? null : 'media_not_provided',
        category: null,
        confidence: null,
        explanation: null,
        prohibited: null,
      },
    };
  });

  const jobs = [];
  for (const item of items) {
    if (!item.mediaPayload.length) {
      item.media.reason = item.media.hasImage || item.media.hasVideo ? (item.media.hasVideo ? 'video_reference_only' : 'media_not_base64') : 'media_not_provided';
      continue;
    }
    if (!context?.model?.complete) {
      item.media.reason = 'model_unavailable';
      continue;
    }
    jobs.push(mediaJob(item, context, policy).then((result) => { item.media = { ...item.media, ...result }; }));
  }

  // Решение и статистика пересчитываются после ответа vision-модели.
  const derive = () => {
    for (const item of items) {
      const media = item.media;
      let action = 'allow';
      if (item.policyHits.length || item.categoryHits.length) action = 'block';
      else if (item.reasons.length) action = 'review';
      if (media.analyzed && media.prohibited) action = media.confidence >= 0.85 ? 'block' : (action === 'allow' ? 'review' : action);
      if (media.analyzed && !media.prohibited && action === 'allow' && media.confidence < 0.5) action = 'review';
      item.action = action;
      item.priority = action === 'allow' ? null : (item.reasons.includes('legal_or_privacy_risk') || item.reasons.includes('policy_violation') || item.reasons.includes('blocked_category') ? 'high' : item.reasons.includes('toxicity') ? 'medium' : 'low');
      item.queueReason = action === 'allow' ? null : (item.policyHits.length ? `запрещённая фраза: ${item.policyHits.join(', ')}` : item.categoryHits.length ? `запрещённая категория: ${item.categoryHits.join(', ')}` : item.reasons.includes('legal_or_privacy_risk') ? 'правовой или privacy-риск' : item.reasons.includes('toxicity') ? 'токсичность' : item.reasons.includes('spam') ? 'спам' : 'неуверенная модельная оценка медиа');
    }
    const queue = items.filter((item) => item.action === 'review').map((item) => ({ id: item.id, reasons: item.reasons, priority: item.priority, reason: item.queueReason, evidence: item.evidence, author: item.author, media: item.media }));
    const blocked = items.filter((item) => item.action === 'block').map((item) => ({ id: item.id, reasons: item.reasons, priority: item.priority, reason: item.queueReason, evidence: item.evidence, author: item.author, media: item.media }));
    const categories = {};
    for (const item of items) {
      for (const reason of item.reasons) categories[reason] = (categories[reason] || 0) + 1;
      if (item.media.analyzed && item.media.category) categories[`media:${item.media.category}`] = (categories[`media:${item.media.category}`] || 0) + 1;
    }
    const times = items.map((item) => parseDate(item.at)).filter(Boolean).map((date) => date.toISOString()).sort();
    return {
      queue,
      blocked,
      categories,
      times,
      effects: items.filter((item) => input.hide === true && (item.decision !== 'allow' || item.action !== 'allow'))
        .map((item) => ({ type: 'moderation.hide', integration: input.integration || 'community', payload: { id: item.id, reasons: item.reasons }, consequential: true, idempotencyKey: `moderation:${item.id}` })),
    };
  };

  const output = {
    items,
    summary: {},
    queue: [],
    blocked: [],
    mediaAnalyzed: 0,
    mediaMissing: 0,
    needs: items.some((item) => item.media.hasImage || item.media.hasVideo)
      ? [{ type: 'media.provide', integration: input.mediaIntegration || 'storage', note: 'Для проверки медиа передайте base64-кадры; по ссылке видео проверка невозможна.' }]
      : [],
  };
  const sync = () => {
    const state = derive();
    output.queue = state.queue;
    output.blocked = state.blocked;
    output.summary = {
      total: items.length,
      review: items.filter((item) => item.decision !== 'allow').length,
      allow: items.filter((item) => item.decision === 'allow').length,
      blocked: state.blocked.length,
      queued: state.queue.length,
      categories: state.categories,
      period: { from: state.times[0] ?? null, to: state.times.at(-1) ?? null },
    };
    output.mediaAnalyzed = items.filter((item) => item.media.analyzed).length;
    output.mediaMissing = items.filter((item) => !item.media.analyzed).length;
    return state;
  };
  const payload = result(output, { effects: sync().effects, usage: { unit: 'message', quantity: Math.max(1, items.length) } });
  const pending = jobs.length
    ? Promise.all(jobs).catch(() => {}).then(() => { payload.effects = sync().effects; })
    : null;
  return hybrid(payload, pending);
}


/* ============================================================
   8. warehouse
   ============================================================ */

const ABC_RANK = { A: 0, B: 1, C: 2 };

function velocityOf(item, abc) {
  if (item.velocity) return item.velocity;
  if (abc === 'A') return 'fast';
  if (abc === 'B') return 'medium';
  return 'slow';
}

function itemHeight(item) {
  if (Number.isFinite(item.heightMm)) return item.heightMm;
  if (Number.isFinite(item.height)) return item.height;
  if (Number.isFinite(item.size)) return item.size;
  if (item.size && Number.isFinite(item.size.height)) return item.size.height;
  return null;
}

export function warehouse(input) {
  const items = array(input.items, 'items', 1_000_000);
  const demandRows = array(input.demand ?? [], 'demand', 1_000_000);
  const pickOrders = array(input.pickOrders ?? [], 'pickOrders', 100000);
  const zones = array(input.zones ?? [], 'zones', 10000);
  const vehicles = array(input.vehicles ?? [], 'vehicles', 1000);

  const demandBySku = new Map();
  for (const row of demandRows) {
    const sku = row.sku;
    if (!sku) continue;
    if (!demandBySku.has(sku)) demandBySku.set(sku, new Map());
    const perDate = demandBySku.get(sku);
    const date = row.date ?? 'unknown';
    perDate.set(date, (perDate.get(date) || 0) + (Number(row.qty ?? row.quantity ?? 0) || 0));
  }

  const analyzed = items.map((item) => {
    const movements = item.movements || [];
    const stock = Number.isFinite(item.stock) ? item.stock : (Number.isFinite(item.onHand) ? item.onHand : movements.reduce((sum, m) => sum + (m.kind === 'receipt' ? m.quantity : m.kind === 'issue' ? -m.quantity : m.quantity), 0));
    const dailyDemand = item.dailyDemand || movements.filter((m) => m.kind === 'issue').map((m) => Math.abs(m.quantity));
    const fromSales = demandBySku.has(item.sku) ? [...demandBySku.get(item.sku).values()] : [];
    const demand = fromSales.length ? fromSales : dailyDemand;
    const dailyMean = demand.length ? mean(demand) : 0;
    const trend = demand.length > 1 ? linearTrend(demand) : { slope: 0, intercept: dailyMean };
    const forecastDaily = Number.isFinite(item.forecastDaily) ? item.forecastDaily : round(Math.max(0, dailyMean + (demand.length > 1 ? trend.slope : 0)), 3);
    const reorderPoint = item.reorderPoint ?? round(forecastDaily * (item.leadTimeDays || 1) + (item.safetyStock || 0), 3);
    const consumptionValue = (item.annualConsumption || dailyMean * 365) * (item.unitCostMinor || 0);
    const cv = demand.length > 1 && dailyMean ? stddev(demand) / dailyMean : 0;
    return {
      sku: item.sku,
      stock,
      dailyMean: round(dailyMean, 3),
      forecastDaily,
      reorderPoint: round(reorderPoint, 3),
      orderDraft: stock <= reorderPoint ? {
        sku: item.sku,
        quantity: Math.max(0, round(reorderPoint * 2 - stock, 3)),
        reorderPoint: round(reorderPoint, 3),
        expectedDemand: round(forecastDaily * (item.leadTimeDays || 1), 3),
        forecastDaily,
        supplier: item.supplier ?? null,
        leadTimeDays: item.leadTimeDays ?? 1,
        reason: `прогноз ${forecastDaily}/день × срок поставки ${item.leadTimeDays || 1} дн. = ${round(forecastDaily * (item.leadTimeDays || 1), 3)}; остаток ${stock}`,
      } : null,
      consumptionValueMinor: consumptionValue,
      xyz: cv <= 0.5 ? 'X' : cv <= 1 ? 'Y' : 'Z',
      daysWithoutMovement: item.daysWithoutMovement ?? null,
      weight: Number.isFinite(item.weight) ? item.weight : null,
      heightMm: itemHeight(item),
      name: item.name ?? null,
      abc: 'C',
      velocity: null,
    };
  });
  const sorted = [...analyzed].sort((a, b) => b.consumptionValueMinor - a.consumptionValueMinor);
  const total = sorted.reduce((sum, item) => sum + item.consumptionValueMinor, 0);
  // ABC по накопленной доле потребления: класс определяет доля, набранная ДО позиции.
  let before = 0;
  for (const item of sorted) {
    const share = total ? before / total : 0;
    item.abc = share < 0.8 ? 'A' : share < 0.95 ? 'B' : 'C';
    before += item.consumptionValueMinor;
    item.velocity = velocityOf(items.find((raw) => raw.sku === item.sku) || {}, item.abc);
  }

  // Размещение (slotting): A-классам — ближайшие зоны.
  const zoneCapacity = new Map(zones.map((zone) => [zone.id, zone.capacityItems ?? Infinity]));
  const zoneUsage = new Map(zones.map((zone) => [zone.id, 0]));
  const zoneByDistance = [...zones].sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
  const slotOrder = [...analyzed].sort((a, b) => (ABC_RANK[a.abc] - ABC_RANK[b.abc]) || (b.dailyMean - a.dailyMean));
  const slotting = [];
  for (const item of slotOrder) {
    let placed = null;
    for (const zone of zoneByDistance) {
      const used = zoneUsage.get(zone.id) || 0;
      if (used >= (zoneCapacity.get(zone.id) ?? Infinity)) continue;
      const limit = zone.heightLimit;
      const fits = item.heightMm === null || limit === undefined || limit === null || item.heightMm <= limit;
      if (!fits) continue;
      placed = zone;
      zoneUsage.set(zone.id, used + 1);
      break;
    }
    slotting.push({
      sku: item.sku,
      abc: item.abc,
      velocity: item.velocity,
      zone: placed ? placed.id : null,
      distance: placed ? (placed.distance ?? null) : null,
      heightLimit: placed ? (placed.heightLimit ?? null) : null,
      heightMm: item.heightMm,
      fits: !!placed,
      reason: placed
        ? `Класс ${item.abc}, скорость ${item.velocity}: зона ${placed.id} (дистанция ${placed.distance ?? '—'}).`
        : (item.heightMm !== null && zoneByDistance.length && zoneByDistance.every((zone) => zone.heightLimit !== undefined && zone.heightLimit !== null && item.heightMm > zone.heightLimit)
          ? 'Нет зоны с достаточной высотой для габаритов товара.'
          : 'Нет свободной зоны в радиусе.'),
    });
  }
  const slotBySku = new Map(slotting.map((slot) => [slot.sku, slot]));

  // Маршруты комплектации: жадно + 2-opt по позициям зон.
  const zoneById = new Map(zones.map((zone) => [zone.id, zone]));
  const depotPoint = { id: 'depot', x: 0, y: 0 };
  const twoDimensional = zones.length > 0 && zones.every((zone) => Number.isFinite(zone.x) && Number.isFinite(zone.y));
  const zoneDistance = (a, b) => {
    const za = zoneById.get(a.id) ?? a;
    const zb = zoneById.get(b.id) ?? b;
    if (twoDimensional) return Math.hypot(za.x - zb.x, za.y - zb.y);
    return Math.abs((za.distance ?? 0) - (zb.distance ?? 0));
  };
  const zonePoint = (zone) => ({ id: zone.id, x: twoDimensional ? zone.x : (zone.distance ?? 0), y: twoDimensional ? zone.y : 0 });
  const pickRoutes = pickOrders.map((order) => {
    const lines = Array.isArray(order.lines) ? order.lines : [];
    const picks = lines.map((line) => {
      const slot = slotBySku.get(line.sku);
      const zone = slot?.zone ? zoneById.get(slot.zone) : null;
      return { sku: line.sku, qty: line.qty ?? 0, zone: zone ? zone.id : null, distance: zone ? (zone.distance ?? 0) : null };
    });
    const usedZones = [...new Set(picks.map((pick) => pick.zone).filter(Boolean))];
    const points = usedZones.map((id) => zonePoint(zoneById.get(id)));
    const optimized = points.length ? route2opt(points, depotPoint, zoneDistance) : { route: [], distance: 0 };
    const naivePoints = usedZones.map((id) => zonePoint(zoneById.get(id)));
    let naiveDistance = 0, current = depotPoint;
    for (const point of naivePoints) { naiveDistance += zoneDistance(current, point); current = point; }
    naiveDistance += zoneDistance(current, depotPoint);
    const first = optimized.route[0];
    const emptyDistance = first ? zoneDistance(depotPoint, first) : 0;
    const naiveFirst = naivePoints[0];
    const naiveEmpty = naiveFirst ? zoneDistance(depotPoint, naiveFirst) : 0;
    return {
      orderId: order.orderId ?? order.id ?? null,
      zones: optimized.route.map((point) => point.id),
      picks,
      pickCount: picks.length,
      totalDistance: round(optimized.distance, 3),
      emptyDistance: round(emptyDistance, 3),
      loadedDistance: round(optimized.distance - emptyDistance, 3),
      naiveDistance: round(naiveDistance, 3),
      naiveEmptyDistance: round(naiveEmpty, 3),
      emptyReduction: round(naiveEmpty - emptyDistance, 3),
      estimatedMinutes: round(optimized.distance / (input.pickSpeedPerMinute ? 1 / input.pickSpeedPerMinute : 1) + picks.length * (input.pickMinutesPerLine ?? 1.5), 2),
      unit: 'ед. склада (как во входных зонах)',
      note: 'Холостой ход — путь от склада до первой точки без груза; маршрут оптимизирован жадно и 2-opt.',
    };
  });

  // Маршруты доставки: зоны → машины, оценка холостого пробега.
  const deliveryRoutes = [];
  if (zones.length) {
    const orderedZones = [...zones].sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
    if (vehicles.length) {
      vehicles.forEach((vehicle, index) => {
        const assigned = orderedZones.filter((_, position) => position % vehicles.length === index);
        if (!assigned.length) return;
        const points = assigned.map((zone) => zonePoint(zone));
        const route = route2opt(points, depotPoint, zoneDistance);
        const last = route.route.at(-1);
        deliveryRoutes.push({
          vehicleId: vehicle.id ?? `v${index + 1}`,
          zones: route.route.map((point) => point.id),
          totalDistance: round(route.distance, 3),
          emptyReturn: round(last ? zoneDistance(last, depotPoint) : 0, 3),
          capacityKg: vehicle.capacityKg ?? null,
          unit: 'ед. склада (как во входных зонах)',
        });
      });
    } else {
      const points = orderedZones.map((zone) => zonePoint(zone));
      const route = route2opt(points, depotPoint, zoneDistance);
      const last = route.route.at(-1);
      deliveryRoutes.push({
        vehicleId: null,
        zones: route.route.map((point) => point.id),
        totalDistance: round(route.distance, 3),
        emptyReturn: round(last ? zoneDistance(last, depotPoint) : 0, 3),
        capacityKg: null,
        unit: 'ед. склада (как во входных зонах)',
        note: 'Машины не заданы во входе: маршрут дан без назначения транспорта.',
      });
    }
  }

  const output = {
    items: analyzed,
    reorderDrafts: analyzed.filter((i) => i.orderDraft).map((i) => i.orderDraft),
    deadStock: analyzed.filter((i) => i.daysWithoutMovement >= 90).map((i) => i.sku),
    discrepancies: analyzed.filter((i) => i.stock < 0).map((i) => ({ sku: i.sku, stock: i.stock })),
    note: 'Закупки являются черновиками до согласования.',
    slotting,
    slottingSummary: {
      assigned: slotting.filter((slot) => slot.fits).length,
      unassigned: slotting.filter((slot) => !slot.fits).length,
      zonesUsed: slotting.filter((slot) => slot.fits).map((slot) => slot.zone).filter((value, index, all) => all.indexOf(value) === index).length,
      zonesTotal: zones.length,
    },
    pickRoutes,
    deliveryRoutes,
    forecast: analyzed.map((item) => ({ sku: item.sku, dailyMean: item.dailyMean, forecastDaily: item.forecastDaily, reorderPoint: item.reorderPoint, stock: item.stock, need: item.stock <= item.reorderPoint ? round(item.reorderPoint * 2 - item.stock, 3) : 0 })),
  };
  return result(output, {
    effects: input.createPurchaseOrders ? output.reorderDrafts.map((draft) => ({ type: 'procurement.create_draft', integration: input.integration || 'erp', payload: draft, consequential: true, idempotencyKey: `purchase:${draft.sku}:${draft.quantity}` })) : [],
    usage: { unit: 'sku', quantity: Math.max(1, items.length) },
  });
}

/* ============================================================
   9. predictive-maintenance
   ============================================================ */

const CRITICALITY_WEIGHT = { critical: 4, high: 3, medium: 2, low: 1 };
const DOWNTIME_HOURS = { critical: 48, high: 24, medium: 8, low: 4 };

function criticalityOf(asset) {
  const value = asset.criticality;
  if (typeof value === 'number') return value >= 4 ? 'critical' : value >= 3 ? 'high' : value >= 2 ? 'medium' : 'low';
  if (typeof value === 'string') {
    const key = value.toLowerCase();
    if (CRITICALITY_WEIGHT[key]) return key;
    if (/критич/.test(key)) return 'critical';
    if (/высок/.test(key)) return 'high';
    if (/средн/.test(key)) return 'medium';
    if (/низк/.test(key)) return 'low';
  }
  return 'medium';
}

export function predictiveMaintenance(input) {
  const rawAssets = input.assets ? array(input.assets, 'assets', 100000) : [];
  const rawReadings = array(input.readings ?? [], 'readings', 1_000_000);
  const history = array(input.history ?? [], 'history', 100000);
  const horizon = input.horizonDays || 14;
  const assets = rawAssets.map((asset) => ({ ...asset, id: asset.id ?? asset.assetId ?? null }));
  const knownIds = new Set(assets.map((asset) => asset.id).filter(Boolean));
  for (const id of new Set(rawReadings.map((reading) => reading.assetId).filter(Boolean))) {
    if (!knownIds.has(id)) { assets.push({ id, name: null, readings: [] }); knownIds.add(id); }
  }

  const reports = assets.map((asset) => {
    const own = asset.readings ? array(asset.readings, `asset ${asset.id} readings`, 1_000_000) : null;
    const readings = own ?? rawReadings.filter((reading) => reading.assetId === asset.id);
    if (own) number(readings.length, 'readings.length', 8);
    const values = readings.map((reading) => { const raw = Number(reading.value); return Number.isFinite(raw) ? raw : 0; });
    const dates = readings.map((reading) => parseDate(reading.at));
    const dated = dates.filter(Boolean);
    if (!values.length) {
      return { assetId: asset.id, risk: 'low', readings: 0, insufficientData: true, latest: null, workOrderDraft: null, note: 'Нет показаний датчика: прогноз невозможен.' };
    }
    const baseline = values.slice(0, -3), recent = values.slice(-3);
    const average = mean(baseline), deviation = stddev(baseline), latest = values.at(-1);
    const z = deviation ? (latest - average) / deviation : latest === average ? 0 : Infinity;
    const trend = linearTrend(values);
    const threshold = asset.threshold ?? average + 3 * Math.max(deviation, 1e-9);
    const predicted = trend.intercept + trend.slope * (values.length - 1 + horizon);
    const risk = Math.abs(z) >= 3 || (asset.threshold !== undefined && predicted >= asset.threshold) ? 'high' : Math.abs(z) >= 2 ? 'medium' : 'low';

    const spanDays = dated.length > 1 ? Math.max(1, Math.round((dated.at(-1).getTime() - dated[0].getTime()) / 86400000)) : null;
    const slopePerDay = spanDays ? round(trend.slope / (spanDays / Math.max(1, values.length - 1)), 6) : null;
    const remainingResource = round(threshold - latest, 4);
    const daysToThreshold = slopePerDay && slopePerDay > 0 ? round(Math.max(0, remainingResource / slopePerDay), 2) : (remainingResource <= 0 ? 0 : null);
    const criticality = criticalityOf(asset);
    const failures = history.filter((item) => item.assetId === asset.id);
    const historyCount = failures.length;
    const observedDays = spanDays || values.length;
    const failureRate = round(historyCount / Math.max(1, observedDays), 4);
    const proximity = daysToThreshold === null ? 0.05 : daysToThreshold <= 3 ? 0.45 : daysToThreshold <= 7 ? 0.3 : daysToThreshold <= 30 ? 0.15 : 0.05;
    const failureProbability = round(clamp01(0.05 + 0.08 * historyCount + proximity), 4);
    const sensorSeasonality = dated.length >= 14 ? calendarSeasonality(readings.map((reading, index) => ({ date: reading.at, value: reading.value })), 7) : null;
    const expectedDowntimeHours = DOWNTIME_HOURS[criticality] ?? 8;
    const rank = daysToThreshold === null ? (risk === 'high' ? 2 : risk === 'medium' ? 3 : 4) : (daysToThreshold <= 1 ? 0 : daysToThreshold <= 3 ? 1 : daysToThreshold <= 7 ? 2 : daysToThreshold <= 30 ? 3 : 4);
    const priorityRank = Math.min(3, Math.max(0, rank - (CRITICALITY_WEIGHT[criticality] >= 3 ? 1 : 0)));
    const priority = ['P1', 'P2', 'P3', 'P4'][priorityRank];
    const justification = {
      reason: daysToThreshold === null
        ? `Тренд не указывает на деградацию; риск по аномалии ${risk}.`
        : `До порога ${threshold} осталось ${daysToThreshold} дн. при критичности ${criticality}.`,
      factors: [
        { label: 'Критичность', value: criticality },
        { label: 'Дней до порога', value: daysToThreshold },
        { label: 'Вероятность отказа', value: failureProbability },
        { label: 'Ожидаемый простой, ч', value: expectedDowntimeHours },
        { label: 'Отказов в истории', value: historyCount },
        { label: 'Тренд в день', value: slopePerDay },
      ],
    };
    const plannedAt = addDays(input.today ?? new Date(), [0, 1, 3, 7][priorityRank] ?? 7);
    const report = {
      assetId: asset.id,
      latest,
      baselineMean: round(average, 4),
      baselineStdDev: round(deviation, 4),
      zScore: Number.isFinite(z) ? round(z, 3) : String(z),
      threshold,
      predictedAtHorizon: round(predicted, 4),
      risk,
      criticality,
      priority,
      priorityRank: priorityRank + 1,
      trendPerPeriod: round(trend.slope, 6),
      trendPerDay: slopePerDay,
      remainingResource,
      daysToThreshold,
      predictedFailureAt: daysToThreshold === null ? null : addDays(dated.at(-1) ?? input.today ?? new Date(), Math.ceil(daysToThreshold)),
      failureProbability,
      history: { count: historyCount, observedDays, ratePerDay: failureRate, lastFailureAt: failures.map((item) => item.at).filter(Boolean).sort().at(-1) ?? null },
      sensorSeasonality,
      expectedDowntimeHours,
      justification,
      workOrderDraft: risk === 'low' && priorityRank >= 3 ? null : {
        assetId: asset.id,
        priority: risk,
        priorityRank: priority,
        reason: justification.reason,
        justification,
        schedule: { plannedAt, window: criticality === 'critical' ? 'немедленно' : 'плановое ТО', technician: null },
        evidence: readings.slice(-10),
      },
    };
    return report;
  });

  const effects = reports.filter((report) => report.workOrderDraft && input.createWorkOrders).map((report) => ({
    type: 'maintenance.create_work_order',
    integration: input.integration || 'eAM'.toLowerCase(),
    payload: report.workOrderDraft,
    consequential: true,
    idempotencyKey: `maintenance:${report.assetId}:${report.latest}`,
  }));
  const queue = reports.filter((report) => report.workOrderDraft)
    .sort((a, b) => (a.priorityRank.localeCompare(b.priorityRank)) || (b.failureProbability - a.failureProbability))
    .map((report, index) => ({ position: index + 1, assetId: report.assetId, priority: report.priorityRank, justification: report.justification }));
  const output = {
    assets: reports,
    highRisk: reports.filter((report) => report.risk === 'high').length,
    limitation: 'Пороговая диагностика по истории; не подтверждает физическую поломку без осмотра.',
    queue,
    maintenancePlan: reports.filter((report) => report.workOrderDraft).map((report) => ({ assetId: report.assetId, priority: report.priorityRank, plannedAt: report.workOrderDraft.schedule.plannedAt, justification: report.justification })),
    formula: 'Вероятность отказа = 0,05 + 0,08 × отказов в истории + бонус близости к порогу; приоритет = срок до порога и критичность.',
    needs: [{ type: 'sensor.stream', integration: input.integration || 'iot', note: 'Для прогноза в реальном времени нужен поток показаний датчиков; агент обрабатывает переданные данные.' }],
  };
  return result(output, { effects, usage: { unit: 'reading', quantity: Math.max(1, assets.reduce((sum, asset) => sum + (asset.readings?.length ?? 0), 0) || rawReadings.length) } });
}
