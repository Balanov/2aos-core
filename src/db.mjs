import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { canonicalJson, digest, id, nowIso, token, asRow, asRows } from './util.mjs';
import { hashApiKey } from './security.mjs';

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, region TEXT NOT NULL DEFAULT '', privacy_opt_in INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), email TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','admin','operator','viewer','developer','partner')), created_at TEXT NOT NULL, UNIQUE(tenant_id,email));
CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS agent_versions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), slug TEXT NOT NULL, version TEXT NOT NULL, developer_id TEXT REFERENCES users(id), manifest_json TEXT NOT NULL, digest TEXT NOT NULL, signature TEXT, status TEXT NOT NULL CHECK(status IN ('draft','moderation','active','rejected','disabled')), moderation_reason TEXT, created_at TEXT NOT NULL, moderated_at TEXT, UNIQUE(tenant_id,slug,version));
CREATE TABLE IF NOT EXISTS installations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), agent_slug TEXT NOT NULL, version TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('trial','active','paused','disabled')), config_json TEXT NOT NULL DEFAULT '{}', price_json TEXT NOT NULL, installed_by TEXT NOT NULL REFERENCES users(id), trial_ends_at TEXT, created_at TEXT NOT NULL, disabled_at TEXT, UNIQUE(tenant_id,agent_slug));
CREATE TABLE IF NOT EXISTS pools (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL CHECK(mode IN ('approval','autonomous')), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pool_members (pool_id TEXT NOT NULL REFERENCES pools(id) ON DELETE CASCADE, agent_slug TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', weight REAL NOT NULL DEFAULT 1, PRIMARY KEY(pool_id,agent_slug));
CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), pool_id TEXT REFERENCES pools(id), channel TEXT NOT NULL DEFAULT 'api', external_id TEXT, title TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tenant_id,channel,external_id));
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, sender_type TEXT NOT NULL, sender_id TEXT NOT NULL, body TEXT NOT NULL, structured_json TEXT NOT NULL DEFAULT '{}', epoch INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS business_objects (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), kind TEXT NOT NULL, external_id TEXT NOT NULL, version INTEGER NOT NULL, data_json TEXT NOT NULL, provenance_json TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id,kind,external_id));
CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), job_id TEXT, kind TEXT NOT NULL, uri TEXT, content_json TEXT NOT NULL, metadata_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), agent_slug TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','leased','waiting_dependencies','waiting_approval','succeeded','failed','dead_letter','cancelled')), priority INTEGER NOT NULL DEFAULT 100, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, run_at TEXT NOT NULL, lease_until TEXT, lease_owner TEXT, epoch INTEGER NOT NULL, depends_on_json TEXT NOT NULL DEFAULT '[]', result_json TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id,idempotency_key));
CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), job_id TEXT REFERENCES jobs(id), action TEXT NOT NULL, payload_json TEXT NOT NULL, payload_digest TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','expired','consumed')), requested_by TEXT NOT NULL, decided_by TEXT, reason TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT);
CREATE TABLE IF NOT EXISTS integrations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), kind TEXT NOT NULL, name TEXT NOT NULL, config_encrypted TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, UNIQUE(tenant_id,kind,name));
CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), integration_id TEXT REFERENCES integrations(id), operation TEXT NOT NULL, payload_json TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('draft','pending','sent','failed','cancelled')), approval_id TEXT REFERENCES approvals(id), provider_receipt_json TEXT, error TEXT, available_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id,idempotency_key));
CREATE TABLE IF NOT EXISTS audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL REFERENCES tenants(id), actor TEXT NOT NULL, action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_events (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), installation_id TEXT NOT NULL REFERENCES installations(id), job_id TEXT, unit TEXT NOT NULL, quantity INTEGER NOT NULL, unit_price_minor INTEGER NOT NULL, amount_minor INTEGER NOT NULL, idempotency_key TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tenant_id,idempotency_key));
CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), installation_id TEXT REFERENCES installations(id), period TEXT NOT NULL, amount_minor INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'RUB', status TEXT NOT NULL CHECK(status IN ('draft','issued','paid','void')), external_receipt TEXT, created_at TEXT NOT NULL, paid_at TEXT, UNIQUE(tenant_id,installation_id,period));
CREATE TABLE IF NOT EXISTS partners (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), owner_user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, region TEXT NOT NULL DEFAULT '', commission_bps INTEGER NOT NULL DEFAULT 3000, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS referrals (id TEXT PRIMARY KEY, partner_id TEXT NOT NULL REFERENCES partners(id), referred_tenant_id TEXT NOT NULL REFERENCES tenants(id), source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(partner_id,referred_tenant_id));
CREATE TABLE IF NOT EXISTS ledger_entries (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), partner_id TEXT REFERENCES partners(id), developer_id TEXT REFERENCES users(id), invoice_id TEXT REFERENCES invoices(id), kind TEXT NOT NULL, amount_minor INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'RUB', status TEXT NOT NULL CHECK(status IN ('pending','available','paid','void')), idempotency_key TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tenant_id,idempotency_key));
CREATE TABLE IF NOT EXISTS payout_accounts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), owner_user_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, details_encrypted TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS privacy_signals (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), niche TEXT NOT NULL, payload_json TEXT NOT NULL, consent_at TEXT NOT NULL, created_at TEXT NOT NULL, exported_at TEXT, export_id TEXT);
CREATE TABLE IF NOT EXISTS market_exports (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, tenant_count INTEGER NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leads (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), kind TEXT NOT NULL, name TEXT NOT NULL, contact TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL, referral_code TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS knowledge_documents (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), title TEXT NOT NULL, source_uri TEXT NOT NULL, version INTEGER NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tenant_id,source_uri,version));
CREATE TABLE IF NOT EXISTS knowledge_chunks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, content TEXT NOT NULL, tokens_json TEXT NOT NULL, UNIQUE(document_id,ordinal));
CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), agent_slug TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, interval_seconds INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_run_at TEXT, next_run_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS metrics (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), installation_id TEXT REFERENCES installations(id), agent_slug TEXT NOT NULL, name TEXT NOT NULL, value REAL NOT NULL, evidence_json TEXT NOT NULL DEFAULT '{}', observed_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), external_id TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]', consent_at TEXT, opted_out_at TEXT, created_at TEXT NOT NULL, UNIQUE(tenant_id,external_id));
CREATE TABLE IF NOT EXISTS inventory_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), sku TEXT NOT NULL, name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', reorder_point REAL NOT NULL DEFAULT 0, safety_stock REAL NOT NULL DEFAULT 0, lead_time_days REAL NOT NULL DEFAULT 1, created_at TEXT NOT NULL, UNIQUE(tenant_id,sku));
CREATE TABLE IF NOT EXISTS inventory_movements (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), item_id TEXT NOT NULL REFERENCES inventory_items(id), kind TEXT NOT NULL CHECK(kind IN ('receipt','issue','adjustment','count')), quantity REAL NOT NULL, reference TEXT NOT NULL, idempotency_key TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tenant_id,idempotency_key));
CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), agent_slug TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'client', severity TEXT NOT NULL DEFAULT 'medium' CHECK(severity IN ('low','medium','high','critical')), symptom TEXT NOT NULL, context_json TEXT NOT NULL DEFAULT '{}', channel TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','fixed','verified','closed')), created_by TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS improvement_tasks (id TEXT PRIMARY KEY, feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE, tenant_id TEXT NOT NULL REFERENCES tenants(id), agent_slug TEXT NOT NULL, chain_json TEXT NOT NULL DEFAULT '[]', level TEXT NOT NULL DEFAULT 'immediate', root_cause TEXT NOT NULL DEFAULT '', fix_json TEXT NOT NULL DEFAULT '{}', verification_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','diagnosed','fixing','fixed','verified','rejected')), owner TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS feedback_tenant_idx ON feedback(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS improvement_tasks_status_idx ON improvement_tasks(tenant_id, status, created_at DESC);
CREATE TABLE IF NOT EXISTS youtube_quota (tenant_id TEXT NOT NULL, day TEXT NOT NULL, units INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY(tenant_id, day));
CREATE TABLE IF NOT EXISTS youtube_state (tenant_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(tenant_id, key));
CREATE TABLE IF NOT EXISTS youtube_comments (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, video_id TEXT NOT NULL, comment_id TEXT NOT NULL, parent_id TEXT, author TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, type TEXT NOT NULL DEFAULT '', published_at TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'seen', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, comment_id));
CREATE TABLE IF NOT EXISTS youtube_leads (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, comment_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', video_id TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(tenant_id, comment_id));
CREATE TABLE IF NOT EXISTS youtube_drafts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, comment_id TEXT NOT NULL, video_id TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, sources_json TEXT NOT NULL DEFAULT '[]', type TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', approval_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, comment_id));
CREATE INDEX IF NOT EXISTS youtube_comments_video_idx ON youtube_comments(tenant_id, video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS youtube_comments_status_idx ON youtube_comments(tenant_id, status, created_at DESC);
CREATE TABLE IF NOT EXISTS site_requests (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', name TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '', need TEXT NOT NULL DEFAULT '', quantity REAL, priority TEXT NOT NULL DEFAULT 'normal', page TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, session_id));
CREATE TABLE IF NOT EXISTS site_request_turns (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS site_requests_created_idx ON site_requests(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS site_request_turns_session_idx ON site_request_turns(tenant_id, session_id, created_at);
CREATE TABLE IF NOT EXISTS alarms (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), label TEXT NOT NULL DEFAULT 'Будильник', time_local TEXT NOT NULL, repeat_kind TEXT NOT NULL DEFAULT 'once', repeat_days_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', enabled INTEGER NOT NULL DEFAULT 1, next_at TEXT, ringed_at TEXT, snooze_minutes INTEGER NOT NULL DEFAULT 9, sound TEXT NOT NULL DEFAULT 'default', source TEXT NOT NULL DEFAULT 'agent', payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS alarms_tenant_idx ON alarms(tenant_id, status, next_at);
INSERT OR IGNORE INTO meta(key,value) VALUES ('schema_version','1'),('epoch','1');
`;

export class Store {
  constructor(config) {
    this.config = config;
    this.db = new DatabaseSync(resolve(config.dataDir, '2aos.sqlite'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    const outboxColumns = this.all('PRAGMA table_info(outbox)').map((column) => column.name);
    if (!outboxColumns.includes('available_at')) this.db.exec('ALTER TABLE outbox ADD COLUMN available_at TEXT');
    this.txDepth = 0;
    this.bootstrapCredentials = this.bootstrap();
  }

  bootstrap() {
    if (this.get("SELECT id FROM api_keys WHERE revoked_at IS NULL LIMIT 1")) return null;
    const time = nowIso();
    const tenantId = 'tenant_default', userId = 'user_admin';
    this.db.prepare("INSERT OR IGNORE INTO tenants(id,name,created_at) VALUES (?,?,?)").run(tenantId, 'Default organization', time);
    this.db.prepare("INSERT OR IGNORE INTO users(id,tenant_id,email,name,role,created_at) VALUES (?,?,?,?,?,?)").run(userId, tenantId, 'admin@local', 'Local administrator', 'owner', time);
    const key = this.config.adminKey || `a2os_${token(24)}`;
    this.createApiKey({ tenantId, userId, name: 'Bootstrap owner', role: 'owner', key });
    return { apiKey: this.config.adminKey ? undefined : key, tenantId, userId };
  }

  close() { this.db.close(); }
  get(sql, ...params) { return asRow(this.db.prepare(sql).get(...params)); }
  all(sql, ...params) { return asRows(this.db.prepare(sql).all(...params)); }
  run(sql, ...params) { return this.db.prepare(sql).run(...params); }

  transaction(fn) {
    const savepoint = `tx_${this.txDepth}`;
    this.db.exec(this.txDepth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    this.txDepth++;
    try {
      const result = fn();
      this.txDepth--;
      this.db.exec(this.txDepth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      this.txDepth--;
      this.db.exec(this.txDepth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    }
  }

  createApiKey({ tenantId, userId, name, role, key = `a2os_${token(24)}` }) {
    const keyId = id('key');
    this.run('INSERT INTO api_keys(id,tenant_id,user_id,name,prefix,hash,role,created_at) VALUES (?,?,?,?,?,?,?,?)',
      keyId, tenantId, userId, name, key.slice(0, 12), hashApiKey(key), role, nowIso());
    return { id: keyId, key };
  }

  authenticate(header) {
    if (!header?.startsWith('Bearer ')) return null;
    const key = header.slice(7).trim();
    if (!key) return null;
    return this.get(`SELECT k.id key_id,k.tenant_id,k.user_id,k.role,u.email,u.name FROM api_keys k JOIN users u ON u.id=k.user_id WHERE k.hash=? AND k.revoked_at IS NULL`, hashApiKey(key));
  }

  audit({ tenantId, actor, action, entityType, entityId, payload = {} }) {
    const previous = this.get('SELECT hash FROM audit_log WHERE tenant_id=? ORDER BY seq DESC LIMIT 1', tenantId);
    const entry = { id: id('audit'), tenantId, actor, action, entityType, entityId, payload, previousHash: previous?.hash || 'GENESIS', createdAt: nowIso() };
    const hash = digest(entry);
    this.run(`INSERT INTO audit_log(id,tenant_id,actor,action,entity_type,entity_id,payload_json,prev_hash,hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      entry.id, tenantId, actor, action, entityType, entityId, canonicalJson(payload), entry.previousHash, hash, entry.createdAt);
    return { id: entry.id, hash };
  }

  verifyAudit(tenantId) {
    const rows = this.all('SELECT * FROM audit_log WHERE tenant_id=? ORDER BY seq', tenantId);
    let previousHash = 'GENESIS';
    for (const row of rows) {
      if (row.prev_hash !== previousHash) return { valid: false, at: row.seq, reason: 'broken previous hash' };
      const entry = { id: row.id, tenantId: row.tenant_id, actor: row.actor, action: row.action, entityType: row.entity_type, entityId: row.entity_id, payload: JSON.parse(row.payload_json), previousHash: row.prev_hash, createdAt: row.created_at };
      if (digest(entry) !== row.hash) return { valid: false, at: row.seq, reason: 'invalid entry hash' };
      previousHash = row.hash;
    }
    return { valid: true, entries: rows.length, head: previousHash };
  }

  epoch() { return Number(this.get("SELECT value FROM meta WHERE key='epoch'").value); }
  incrementEpoch() {
    this.run("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='epoch'");
    return this.epoch();
  }
}
