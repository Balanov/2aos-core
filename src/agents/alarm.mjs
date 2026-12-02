/* Агент «Будильник на своём ПК».

   Сценарий клиента: говорит, когда вставать — агент разбирает фразу, ставит
   будильник в ядре и планирует звонок. Компьютер клиента забирает список
   и звонит в нужный момент.

   Правила, которые нельзя нарушать:
   - время не выдумывается: непонятное время — это вопрос, а не будильник;
   - будильник ставится на компьютере клиента: время считается по его местному времени;
   - проверочный прогон (самопроверка) не трогает данные клиента и не будит его;
   - повтор не теряется: «по будням» звенит каждый рабочий день. */
import { canonicalJson, id, nowIso, require } from '../util.mjs';
import { result } from './helpers.mjs';
import { parseAlarmText } from '../alarm/parse.mjs';
import { cancelAlarm, dueAlarms, getAlarm, listAlarms, nextOccurrence, saveAlarm, updateAlarm } from '../alarm/store.mjs';

const DEFAULT_SETTINGS = {
  enabled: true,
  /* Сколько минут откладывать, когда клиент нажал «ещё 10 минут». */
  snoozeMinutes: 9,
  /* Звонок не длится дольше этого времени: иначе будильник звонит часами. */
  ringWindowMinutes: 15,
  defaultSound: 'default',
};

/** Настройки агента: из конфигурации ядра, с запасными значениями. */
export function alarmClockSettings(context = {}) {
  const config = context.store?.config?.alarmClock || {};
  return { ...DEFAULT_SETTINGS, ...config };
}

/** Число из ввода: пустое и мусорное значение — это «не задано». */
function num(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Метрика агента: попадает в отчёт и в историю ядра. */
function recordMetric(store, tenantId, name, value, evidence = {}) {
  store.run(
    'INSERT INTO metrics(id,tenant_id,installation_id,agent_slug,name,value,evidence_json,observed_at) VALUES (?,?,?,?,?,?,?,?)',
    id('metric'), tenantId, null, 'alarm-clock', name, value, canonicalJson(evidence), nowIso(),
  );
}

/** Планирует звонок в ядре: задача встаёт в очередь на нужное время. */
function scheduleWake(context, tenantId, alarm, nextAt, actor) {
  if (!context.orchestrator || !alarm?.id || !nextAt) return { scheduled: false, reason: 'no_scheduler' };
  try {
    context.orchestrator.enqueue({
      tenantId,
      agentSlug: 'alarm-clock',
      type: 'fire',
      payload: { alarmId: alarm.id },
      idempotencyKey: 'alarm:' + alarm.id + ':' + nextAt,
      runAt: nextAt,
      actor: actor || 'alarm-clock',
    });
    return { scheduled: true, runAt: nextAt };
  } catch (error) {
    /* Ядро не сможет разбудить само — звонок всё равно увидит окно клиента. */
    return { scheduled: false, reason: error.message };
  }
}

/** Человеческое время: «07:30». */
function localTime(date) {
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}

/** Человеческое время повтора: «каждый будний день». */
function repeatLabel(repeat, days = []) {
  if (repeat === 'daily') return 'каждый день';
  if (repeat === 'weekdays') return 'по будням';
  if (repeat === 'weekends') return 'по выходным';
  if (repeat === 'weekly') {
    const names = { 1: 'понедельникам', 2: 'вторникам', 3: 'средам', 4: 'четвергам', 5: 'пятницам', 6: 'субботам', 7: 'воскресеньям' };
    return 'по ' + days.map((day) => names[day] || day).join(', ');
  }
  return 'один раз';
}

/**
 * Агент: поставить будильник, показать список, отменить, отложить, звенить.
 */
export async function alarmClock(input, context) {
  const { store, tenantId } = context;
  const settings = alarmClockSettings(context);
  const verification = context.verification === true;
  const action = String(input.action || 'set').toLowerCase().trim();

  if (settings.enabled === false) {
    return result({ status: 'disabled', reason: 'Будильник выключен в настройках ядра' }, { usage: { unit: 'run', quantity: 1 } });
  }

  /* --- что звонит прямо сейчас --- */
  if (action === 'due') {
    const alarms = dueAlarms(store, tenantId, new Date(), { windowMinutes: settings.ringWindowMinutes });
    return result({ status: 'due', alarms, count: alarms.length }, { usage: { unit: 'run', quantity: 1 } });
  }

  /* --- список будильников --- */
  if (action === 'list') {
    const alarms = listAlarms(store, tenantId);
    return result({
      status: 'listed',
      alarms,
      count: alarms.length,
      message: alarms.length
        ? 'Будильников: ' + alarms.length + '. Первый — на ' + alarms[0].timeLocal + '.'
        : 'Будильников пока нет.',
    }, { usage: { unit: 'run', quantity: 1 } });
  }

  /* --- звонок: ядро договорилось, что пора --- */
  if (action === 'fire') {
    const alarmId = String(input.alarmId || '');
    const alarm = getAlarm(store, tenantId, alarmId);
    if (!alarm) return result({ status: 'unknown_alarm', alarmId }, { usage: { unit: 'run', quantity: 1 } });
    if (alarm.status !== 'active') return result({ status: 'skipped', alarm }, { usage: { unit: 'run', quantity: 1 } });
    const now = new Date();
    /* Повторяющийся будильник сразу планирует следующий звонок. */
    const next = alarm.repeat === 'once'
      ? null
      : nextOccurrence({ timeLocal: alarm.timeLocal, repeat: alarm.repeat, days: alarm.days }, now);
    const updated = updateAlarm(store, tenantId, alarmId, {
      ringedAt: now.toISOString(),
      nextAt: next ? next.toISOString() : alarm.nextAt,
    });
    const scheduled = next ? scheduleWake(context, tenantId, updated, next.toISOString(), context.actor) : { scheduled: false, reason: 'one_shot' };
    if (!verification) recordMetric(store, tenantId, 'alarms_rung', 1, { alarmId });
    return result({
      status: 'fired',
      ring: true,
      alarm: updated,
      nextAt: next ? next.toISOString() : null,
      scheduled,
      message: 'Будильник «' + updated.label + '» звонит: ' + updated.timeLocal + '.',
    }, { usage: { unit: 'alarm', quantity: 1 } });
  }

  /* --- отмена --- */
  if (action === 'cancel') {
    const alarmId = String(input.alarmId || '');
    require(alarmId, 422, 'validation_error', 'alarmId is required to cancel an alarm');
    const alarm = getAlarm(store, tenantId, alarmId);
    require(alarm, 404, 'alarm_not_found', 'Будильник не найден');
    if (verification) {
      return result({ status: 'cancelled', alarm: { ...alarm, status: 'cancelled' }, message: 'Будильник отменён.' }, { usage: { unit: 'run', quantity: 1 } });
    }
    const closed = cancelAlarm(store, tenantId, alarmId);
    return result({ status: 'cancelled', alarm: closed, message: 'Будильник «' + closed.label + '» отменён.' }, { usage: { unit: 'run', quantity: 1 } });
  }

  /* --- отложить --- */
  if (action === 'snooze') {
    const alarmId = String(input.alarmId || '');
    require(alarmId, 422, 'validation_error', 'alarmId is required to snooze an alarm');
    const alarm = getAlarm(store, tenantId, alarmId);
    require(alarm, 404, 'alarm_not_found', 'Будильник не найден');
    const minutes = num(input.minutes) ?? num(input.snoozeMinutes) ?? settings.snoozeMinutes;
    require(minutes > 0 && minutes <= 240, 422, 'validation_error', 'Отложить можно от 1 до 240 минут');
    const next = new Date(Date.now() + minutes * 60_000);
    if (verification) {
      return result({ status: 'snoozed', alarm: { ...alarm, nextAt: next.toISOString() }, nextAt: next.toISOString(), message: 'Отложено на ' + minutes + ' мин.' }, { usage: { unit: 'run', quantity: 1 } });
    }
    const updated = updateAlarm(store, tenantId, alarmId, { status: 'active', ringedAt: null, nextAt: next.toISOString() });
    const scheduled = scheduleWake(context, tenantId, updated, next.toISOString(), context.actor);
    return result({
      status: 'snoozed',
      alarm: updated,
      nextAt: next.toISOString(),
      scheduled,
      message: 'Отложено на ' + minutes + ' мин — позвонит в ' + localTime(next) + '.',
    }, { usage: { unit: 'run', quantity: 1 } });
  }

  /* --- будильник выключили кнопкой «стоп» --- */
  if (action === 'dismiss' || action === 'stop') {
    const alarmId = String(input.alarmId || '');
    require(alarmId, 422, 'validation_error', 'alarmId is required to dismiss an alarm');
    const alarm = getAlarm(store, tenantId, alarmId);
    require(alarm, 404, 'alarm_not_found', 'Будильник не найден');
    if (verification) {
      return result({ status: 'dismissed', alarm: { ...alarm, status: 'dismissed' }, message: 'Будильник выключен.' }, { usage: { unit: 'run', quantity: 1 } });
    }
    /* Повторяющийся будильник не пропадает: он ждёт следующего дня. */
    const repeat = alarm.repeat !== 'once'
      ? nextOccurrence({ timeLocal: alarm.timeLocal, repeat: alarm.repeat, days: alarm.days }, new Date())
      : null;
    const updated = updateAlarm(store, tenantId, alarmId, {
      status: repeat ? 'active' : 'dismissed',
      ringedAt: null,
      nextAt: repeat ? repeat.toISOString() : null,
    });
    const scheduled = repeat ? scheduleWake(context, tenantId, updated, repeat.toISOString(), context.actor) : { scheduled: false, reason: 'one_shot' };
    return result({
      status: 'dismissed',
      alarm: updated,
      nextAt: repeat ? repeat.toISOString() : null,
      scheduled,
      message: repeat
        ? 'Выключено. Следующий звонок — ' + localTime(repeat) + '.'
        : 'Выключено. Будильник снят.',
    }, { usage: { unit: 'run', quantity: 1 } });
  }

  /* --- поставить будильник --- */
  const message = String(input.message || input.text || '').trim();
  const parsed = parseAlarmText(message);

  const explicitHour = num(input.hour);
  const explicitMinute = num(input.minute);
  const hour = explicitHour !== null ? explicitHour : (parsed.hour ?? null);
  const minute = explicitMinute !== null ? explicitMinute : (parsed.minute ?? 0);

  const repeat = typeof input.repeat === 'string' && input.repeat ? input.repeat : parsed.repeat;
  const days = Array.isArray(input.days) && input.days.length ? input.days.map(Number).filter((day) => day >= 1 && day <= 7) : parsed.days;
  const label = String(input.label || '').trim() || parsed.label || 'Будильник';

  /* Относительное время: «через 10 минут» — это отсчёт от сейчас, а не 00:10. */
  const relative = parsed.mode === 'relative' && explicitHour === null;

  if (hour === null && !relative) {
    return result({
      status: 'needs_time',
      action: 'set',
      question: 'На какое время поставить будильник?',
      message: 'Не понял время. Скажите, например: «в 7 утра», «в 18:30» или «через 10 минут».',
      repeat,
      days,
      label,
    }, { usage: { unit: 'run', quantity: 1 } });
  }

  if (!relative && (hour < 0 || hour > 23 || minute < 0 || minute > 59)) {
    return result({
      status: 'invalid_time',
      action: 'set',
      question: 'На какое время поставить будильник?',
      message: 'Час должен быть от 0 до 23, минуты — от 0 до 59.',
      label,
    }, { usage: { unit: 'run', quantity: 1 } });
  }

  const now = new Date();
  const timeLocal = relative ? localTime(new Date(now.getTime() + parsed.relativeMinutes * 60_000)) : String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
  const nextAt = relative
    ? new Date(now.getTime() + parsed.relativeMinutes * 60_000)
    : nextOccurrence({ timeLocal, repeat, days }, now, parsed.dayOffset);

  if (verification) {
    /* Самопроверка: показываем, что было бы сделано, и ничего не трогаем. */
    return result({
      status: 'scheduled',
      action: 'set',
      alarm: {
        id: null,
        label,
        timeLocal,
        hour: Number(timeLocal.split(':')[0]),
        minute: Number(timeLocal.split(':')[1]),
        repeat,
        days,
        status: 'active',
        nextAt: nextAt.toISOString(),
      },
      scheduled: { scheduled: false, reason: 'verification' },
      message: 'Будильник «' + label + '» на ' + timeLocal + ' (' + repeatLabel(repeat, days) + ').',
    }, { usage: { unit: 'run', quantity: 1 } });
  }

  const alarm = saveAlarm(store, tenantId, {
    label,
    timeLocal,
    repeat,
    days,
    nextAt: nextAt.toISOString(),
    snoozeMinutes: settings.snoozeMinutes,
    sound: String(input.sound || '') || settings.defaultSound,
    source: 'agent',
    actor: context.actor,
  });
  const scheduled = scheduleWake(context, tenantId, alarm, alarm.nextAt, context.actor);
  recordMetric(store, tenantId, 'alarms_set', 1, { timeLocal, repeat, label });

  return result({
    status: 'scheduled',
    action: 'set',
    alarm,
    alarms: listAlarms(store, tenantId),
    scheduled,
    message: 'Будильник «' + label + '» на ' + timeLocal + ' (' + repeatLabel(repeat, days) + '). Позвонит в ' + localTime(nextAt) + '.',
  }, {
    artifacts: [{ kind: 'alarm.scheduled', content: alarm, metadata: { agentSlug: 'alarm-clock', alarmId: alarm.id } }],
    usage: { unit: 'alarm', quantity: 1 },
  });
}
