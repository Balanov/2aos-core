"""Правки ядра: оплата→доступ (entitlements), опрос манифеста CRM, маршрут статуса."""
import io

# ───────────────────────── config.mjs ─────────────────────────
P = r'F:\2Aos\src\config.mjs'
cfg = io.open(P, encoding='utf-8').read()
old = "    publicBaseUrl: overrides.publicBaseUrl || process.env.A2OS_PUBLIC_BASE_URL || '',"
new = ("    publicBaseUrl: overrides.publicBaseUrl || process.env.A2OS_PUBLIC_BASE_URL || '',\n"
       "    entitlementUrl: overrides.entitlementUrl || process.env.A2OS_ENTITLEMENT_URL || '',\n"
       "    entitlementPollMs: Number(overrides.entitlementPollMs ?? process.env.A2OS_ENTITLEMENT_POLL_MS ?? 300000),")
if old in cfg and 'entitlementUrl' not in cfg:
    cfg = cfg.replace(old, new, 1)
    io.open(P, 'w', encoding='utf-8').write(cfg)
    print('config.mjs: entitlementUrl')
else:
    print('!! config.mjs: якорь не найден')

# ───────────────────────── app.mjs ─────────────────────────
P = r'F:\2Aos\src\app.mjs'
app = io.open(P, encoding='utf-8').read()

if "from './entitlements.mjs'" not in app:
    app = app.replace("import { Quality, loadSelfTests } from './quality.mjs';",
                      "import { Quality, loadSelfTests } from './quality.mjs';\nimport { evaluateEntitlement, refreshEntitlements } from './entitlements.mjs';", 1)

# маршрут статуса доступа
if "'/v1/entitlements'" not in app:
    old = """      if (path === '/v1/installations' && method === 'GET') return send(res, 200, { installations: store.all('SELECT * FROM installations WHERE tenant_id=? ORDER BY created_at DESC', tenantId) });"""
    new = """      if (path === '/v1/installations' && method === 'GET') return send(res, 200, { installations: store.all('SELECT * FROM installations WHERE tenant_id=? ORDER BY created_at DESC', tenantId) });
      if (path === '/v1/entitlements' && method === 'GET') {
        role('operator');
        const rows = store.all('SELECT * FROM installations WHERE tenant_id=? ORDER BY created_at DESC', tenantId);
        return send(res, 200, {
          entitlements: rows.map((row) => ({ ...evaluateEntitlement(row), status: row.status, trialDays: row.trial_ends_at ? Math.max(0, Math.ceil((new Date(row.trial_ends_at) - Date.now()) / 86400000)) : 0 })),
          checkedAt: nowIso(),
        });
      }"""
    if old in app:
        app = app.replace(old, new, 1)
        print('app.mjs: маршрут /v1/entitlements')
    else:
        print('!! app.mjs: якорь не найден')

# опрос манифеста CRM
if "entitlementTimer" not in app:
    old2 = """  const developerExchange = new DeveloperExchange(store), hostSystem = new HostSystem(config);"""
    new2 = """  const developerExchange = new DeveloperExchange(store), hostSystem = new HostSystem(config);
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
  }"""
    if old2 in app:
        app = app.replace(old2, new2, 1)
        print('app.mjs: опрос манифеста CRM')
    else:
        print('!! app.mjs: якорь опроса не найден')

io.open(P, 'w', encoding='utf-8').write(app)

# ───────────────────────── install.sh / ps1 ─────────────────────────
P = r'F:\2Aos\bin\2aos-bundle.mjs'
b = io.open(P, encoding='utf-8').read()
old3 = """export A2OS_ADMIN_KEY="$(node -p 'require("./2aos-client.json").apiKey')"
export A2OS_PORT="\\${A2OS_PORT:-8787}"
export A2OS_HOST="\\${A2OS_HOST:-127.0.0.1}\""""
new3 = """export A2OS_ADMIN_KEY="$(node -p 'require("./2aos-client.json").apiKey')"
export A2OS_PORT="\\${A2OS_PORT:-8787}"
export A2OS_HOST="\\${A2OS_HOST:-127.0.0.1}"
# адрес CRM: по нему ядро узнаёт про оплату и блокирует агентов, если срок вышел
ENT_URL="$(node -p 'const m=require("./2aos-client.json"); m.entitlementUrl || (m.token ? (m.feedback||"").replace(/\\/api\\/feedback\\.php$/,"/api/client-manifest.php?token="+m.token) : "")')"
[ -n "$ENT_URL" ] && export A2OS_ENTITLEMENT_URL="$ENT_URL\""""
if old3 in b:
    b = b.replace(old3, new3, 1)
    print('install.sh: адрес CRM для проверки оплаты')
else:
    print('!! install.sh: якорь не найден')

old4 = """$env:A2OS_ADMIN_KEY = (node -p 'require("./2aos-client.json").apiKey')"""
new4 = """$env:A2OS_ADMIN_KEY = (node -p 'require("./2aos-client.json").apiKey')
$entUrl = (node -p 'const m=require("./2aos-client.json"); m.entitlementUrl || (m.token ? (m.feedback||"").replace(/\\/api\\/feedback\\.php$/,"/api/client-manifest.php?token="+m.token) : "")')
if ($entUrl) { $env:A2OS_ENTITLEMENT_URL = $entUrl }"""
if old4 in b:
    b = b.replace(old4, new4, 1)
    print('install.ps1: адрес CRM для проверки оплаты')
else:
    print('!! install.ps1: якорь не найден')

io.open(P, 'w', encoding='utf-8').write(b)
print('готово')
