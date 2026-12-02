import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

function bool(value, fallback = false) {
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function list(value) {
  return (Array.isArray(value) ? value : String(value || '').split(',')).map((item) => String(item).trim()).filter(Boolean);
}

function masterKey(dataDir, supplied) {
  const value = supplied || process.env.A2OS_MASTER_KEY;
  if (value) {
    const key = Buffer.from(value, 'base64');
    if (key.length !== 32) throw new Error('A2OS_MASTER_KEY must be base64-encoded 32 bytes');
    return key;
  }
  const path = resolve(dataDir, '.master-key');
  if (existsSync(path)) return readFileSync(path);
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600 });
  chmodSync(path, 0o600);
  return key;
}

export function createConfig(overrides = {}) {
  const dataDir = resolve(overrides.dataDir || process.env.A2OS_DATA_DIR || '.2aos');
  mkdirSync(dataDir, { recursive: true });
  for (const dir of ['uploads', 'packages', 'artifacts', 'tmp']) mkdirSync(resolve(dataDir, dir), { recursive: true });
  const allowedEndpoints = new Set(list(overrides.allowedEndpoints || process.env.A2OS_ALLOWED_ENDPOINTS || 'http://127.0.0.1:11434,http://localhost:11434'));
  const hostAllowedRoots = list(overrides.hostAllowedRoots || process.env.A2OS_HOST_ALLOWED_ROOTS);
  const configuredHostRoots = list(overrides.hostRoots || process.env.A2OS_HOST_ROOTS);
  return {
    dataDir,
    host: overrides.host || process.env.A2OS_HOST || '127.0.0.1',
    port: Number(overrides.port ?? process.env.A2OS_PORT ?? 8787),
    bodyLimit: Number(overrides.bodyLimit ?? process.env.A2OS_BODY_LIMIT ?? 30_000_000),
    workerConcurrency: Number(overrides.workerConcurrency ?? process.env.A2OS_WORKERS ?? 4),
    leaseMs: Number(overrides.leaseMs ?? 60_000),
    exportMinTenants: Number(overrides.exportMinTenants ?? process.env.A2OS_EXPORT_MIN_TENANTS ?? 5),
    developmentPackages: overrides.developmentPackages ?? bool(process.env.A2OS_DEVELOPMENT_PACKAGES, true),
    telemetry: false,
    model: {
      kind: overrides.model?.kind || process.env.A2OS_MODEL_KIND || 'ollama',
      baseUrl: overrides.model?.baseUrl || process.env.A2OS_MODEL_URL || 'http://127.0.0.1:11434',
      name: overrides.model?.name || process.env.A2OS_MODEL_NAME || 'qwen3:4b',
      visionName: overrides.model?.visionName || process.env.A2OS_VISION_MODEL || '',
      /* Локальная модель на холодную загрузку отвечает долго — ждём щедро. */
      timeoutMs: Number(overrides.model?.timeoutMs ?? 300_000),
      enabled: overrides.model?.enabled ?? bool(process.env.A2OS_MODEL_ENABLED, false),
      // если переменной нет — рантайм сам включает найденную локальную модель
      autoEnable: overrides.model?.autoEnable ?? (process.env.A2OS_MODEL_ENABLED === undefined)
    },
    registryPublicKey: overrides.registryPublicKey || process.env.A2OS_REGISTRY_PUBLIC_KEY || '',
    adminKey: overrides.adminKey || process.env.A2OS_ADMIN_KEY || '',
    masterKey: masterKey(dataDir, overrides.masterKey),
    allowedEndpoints,
    hostAllowedRoots,
    hostRoots: configuredHostRoots.length ? configuredHostRoots : hostAllowedRoots,
    hostScanIntervalMs: Number(overrides.hostScanIntervalMs ?? process.env.A2OS_HOST_SCAN_INTERVAL_MS ?? 5000),
    publicBaseUrl: overrides.publicBaseUrl || process.env.A2OS_PUBLIC_BASE_URL || '',
    entitlementUrl: overrides.entitlementUrl || process.env.A2OS_ENTITLEMENT_URL || '',
    entitlementPollMs: Number(overrides.entitlementPollMs ?? process.env.A2OS_ENTITLEMENT_POLL_MS ?? 300000),
    logLevel: overrides.logLevel || process.env.A2OS_LOG_LEVEL || 'info',
    /* Журнал работы ядра — обычный файл в корне установки, его можно открыть блокнотом. */
    logFile: overrides.logFile || process.env.A2OS_LOG_FILE || resolve(process.cwd(), 'logs', 'agent.log'),
    /* YouTube-агент: папка базы знаний и файл лидов лежат в корне установки,
       чтобы Заказчик видел их обычными файлами, без 2AOS. */
    youtube: {
      enabled: overrides.youtube?.enabled ?? bool(process.env.A2OS_YOUTUBE_ENABLED, true),
      knowledgeDir: overrides.youtube?.knowledgeDir || process.env.A2OS_YOUTUBE_KNOWLEDGE_DIR || resolve(process.cwd(), 'knowledge'),
      leadsFile: overrides.youtube?.leadsFile || process.env.A2OS_YOUTUBE_LEADS_FILE || resolve(process.cwd(), 'leads.md'),
      quotaLimit: Number(overrides.youtube?.quotaLimit ?? process.env.A2OS_YOUTUBE_QUOTA_LIMIT ?? 10000),
      botEnabled: overrides.youtube?.botEnabled ?? bool(process.env.A2OS_TELEGRAM_BOT_ENABLED, false),
      botPollSeconds: Number(overrides.youtube?.botPollSeconds ?? process.env.A2OS_TELEGRAM_BOT_POLL_SECONDS ?? 5),
      botAllowedIds: list(overrides.youtube?.botAllowedIds || process.env.A2OS_TELEGRAM_ALLOWED_IDS),
    },
    /* Агент приёма заявок с сайта: файл заявок лежит в корне установки,
       чтобы Заказчик видел заявки обычным файлом, без 2AOS. */
    siteRequests: {
      enabled: overrides.siteRequests?.enabled ?? bool(process.env.A2OS_SITE_REQUESTS_ENABLED, true),
      requestsFile: overrides.siteRequests?.requestsFile || process.env.A2OS_SITE_REQUESTS_FILE || resolve(process.cwd(), 'requests.md'),
      maxClarificationRounds: Number(overrides.siteRequests?.maxClarificationRounds ?? process.env.A2OS_SITE_REQUESTS_MAX_ROUNDS ?? 3),
      dailyLimit: Number(overrides.siteRequests?.dailyLimit ?? process.env.A2OS_SITE_REQUESTS_DAILY_LIMIT ?? 60),
      sessionTtlHours: Number(overrides.siteRequests?.sessionTtlHours ?? process.env.A2OS_SITE_REQUESTS_SESSION_TTL_HOURS ?? 24),
      managerChatId: overrides.siteRequests?.managerChatId || process.env.A2OS_SITE_REQUESTS_MANAGER_CHAT_ID || '',
      integrationName: overrides.siteRequests?.integrationName || process.env.A2OS_SITE_REQUESTS_INTEGRATION_NAME || 'telegram',
      /* Профиль клиента: файл с товарами, ценами, городами и правилами. Пусто — работаем без него. */
      profile: overrides.siteRequests?.profile || process.env.A2OS_SITE_REQUESTS_PROFILE || '',
      botEnabled: overrides.siteRequests?.botEnabled ?? bool(process.env.A2OS_SITE_REQUESTS_BOT_ENABLED, false),
    },
    /* Будильник на своём ПК: агент разбирает фразу и ставит звонок,
       окно на компьютере клиента забирает список и звонит в нужный момент. */
    alarmClock: {
      enabled: overrides.alarmClock?.enabled ?? bool(process.env.A2OS_ALARM_CLOCK_ENABLED, true),
      snoozeMinutes: Number(overrides.alarmClock?.snoozeMinutes ?? process.env.A2OS_ALARM_CLOCK_SNOOZE_MINUTES ?? 9),
      ringWindowMinutes: Number(overrides.alarmClock?.ringWindowMinutes ?? process.env.A2OS_ALARM_CLOCK_RING_WINDOW_MINUTES ?? 15),
      defaultSound: overrides.alarmClock?.defaultSound || process.env.A2OS_ALARM_CLOCK_SOUND || 'default',
    }
  };
}
