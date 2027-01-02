/**
 * Configuration loading and validation.
 *
 * All runtime configuration comes from environment variables. The schema below
 * is the single source of truth: every key is typed, defaulted or required,
 * and validated together so that a misconfigured deployment fails fast with a
 * complete list of problems. Secret values are never echoed in error messages.
 */

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'];

/** @type {Record<string, object>} */
export const CONFIG_SCHEMA = {
  NODE_ENV: { type: 'enum', values: ['development', 'test', 'production'], default: 'development' },
  HOST: { type: 'string', default: '0.0.0.0' },
  PORT: { type: 'int', min: 0, max: 65535, default: 3000 },
  PUBLIC_BASE_URL: { type: 'url', protocols: ['http:', 'https:'], default: 'http://localhost:3000' },
  LOG_LEVEL: { type: 'enum', values: LOG_LEVELS, default: 'info' },
  TRUST_PROXY: { type: 'bool', default: false },
  // How many proxies (load balancer, CDN) are in front; the client address is read from the part of X-Forwarded-For they wrote.
  TRUST_PROXY_HOPS: { type: 'int', min: 1, max: 10, default: 1 },

  DATABASE_URL: { type: 'url', protocols: ['postgres:', 'postgresql:'], required: true, secret: true },
  DATABASE_SSL: { type: 'enum', values: ['disable', 'require', 'verify-full'], default: 'disable' },
  DATABASE_POOL_MAX: { type: 'int', min: 1, max: 200, default: 10 },
  DATABASE_STATEMENT_TIMEOUT_MS: { type: 'int', min: 100, max: 600_000, default: 30_000 },
  MIGRATION_DATABASE_URL: { type: 'url', protocols: ['postgres:', 'postgresql:'], secret: true },

  HTTP_BODY_LIMIT_BYTES: { type: 'int', min: 1024, max: 50 * 1024 * 1024, default: 1024 * 1024 },
  RATE_LIMIT_WINDOW_MS: { type: 'int', min: 1000, max: 3_600_000, default: 60_000 },
  RATE_LIMIT_MAX: { type: 'int', min: 1, max: 1_000_000, default: 300 },
  SHUTDOWN_TIMEOUT_MS: { type: 'int', min: 1000, max: 120_000, default: 15_000 },

  SESSION_IDLE_TIMEOUT_MINUTES: { type: 'int', min: 5, max: 7 * 24 * 60, default: 120 },
  SESSION_ABSOLUTE_TIMEOUT_HOURS: { type: 'int', min: 1, max: 90 * 24, default: 168 },
  // scrypt cost parameter for new password hashes. Must be a power of two.
  PASSWORD_SCRYPT_N: { type: 'int', min: 1024, max: 1_048_576, default: 32_768 },

  // Two-step verification (ADR-0032). The key encrypts authenticator secrets: 32 random bytes, base64.
  MFA_ENCRYPTION_KEY: { type: 'string', secret: true },
  MFA_ISSUER: { type: 'string', default: 'AwardWise' },
  // AwardWise staff need it for any staff power. Only tests and local development may turn this off.
  MFA_REQUIRE_STAFF: { type: 'bool', default: true },

  // Encryption of stored data (ADR-0034): payroll uploads. 32 random bytes, base64. Previous keys
  // (comma-separated) still decrypt, until `platform-admin encrypt-stored-data` has re-encrypted.
  DATA_ENCRYPTION_KEY: { type: 'string', secret: true },
  DATA_ENCRYPTION_PREVIOUS_KEYS: { type: 'list', secret: true, default: [] },

  STORAGE_DRIVER: { type: 'enum', values: ['filesystem'], default: 'filesystem' },
  STORAGE_PATH: { type: 'string', default: './var/storage' },
  SOURCE_DOCUMENT_MAX_BYTES: { type: 'int', min: 1024, max: 200 * 1024 * 1024, default: 25 * 1024 * 1024 },
  // Synthetic (fabricated) knowledgebase fixtures. Must be false in production.
  KB_ALLOW_SYNTHETIC: { type: 'bool', default: true },
  // Personal evidence files (Milestone 007): PDF, PNG, JPEG or plain text.
  EVIDENCE_MAX_BYTES: { type: 'int', min: 1024, max: 50 * 1024 * 1024, default: 10 * 1024 * 1024 },

  // Source ingestion (Milestone 004). Hosts that feeds may retrieve from; empty means none.
  INGEST_ALLOWED_HOSTS: { type: 'list', default: [] },
  // Allow plain-http targets (local fixtures only). Must be false in production.
  INGEST_ALLOW_INSECURE_HTTP: { type: 'bool', default: false },
  INGEST_FETCH_TIMEOUT_MS: { type: 'int', min: 1000, max: 600_000, default: 60_000 },
  INGEST_MAX_REDIRECTS: { type: 'int', min: 0, max: 10, default: 3 },
  INGEST_SCHEDULER_INTERVAL_MS: { type: 'int', min: 1000, max: 3_600_000, default: 60_000 },
  // Extraction validation (Milestone 005): a rate rising by more than this many percent
  // quarantines the extraction for a human decision. A review trigger, not a legal rule.
  INGEST_RATE_REVIEW_PERCENT: { type: 'int', min: 1, max: 1000, default: 10 },
  // FWC Modern Awards Pay Database API. The key is a secret: never logged or stored.
  FWC_MAPD_BASE_URL: { type: 'url', protocols: ['https:', 'http:'], default: 'https://api.fwc.gov.au' },
  FWC_MAPD_SUBSCRIPTION_KEY: { type: 'string', secret: true },
  // Pause between consecutive MAPD requests in one check (the API blocks heavy use; ADR-0015).
  MAPD_REQUEST_INTERVAL_MS: { type: 'int', min: 0, max: 60_000, default: 1000 },
  // At most this many MAPD requests in one check: the API blocked a key after about 160 (ADR-0015).
  MAPD_MAX_REQUESTS_PER_CHECK: { type: 'int', min: 1, max: 10_000, default: 150 },
  // AI assistance (ADR-0018, ADR-0025): classification suggestions only, never decisions or calculations.
  // openai_compatible: any server with the OpenAI Chat Completions API (OpenAI, Ollama, LM Studio, vLLM, ...).
  AI_PROVIDER: { type: 'enum', values: ['none', 'openai_compatible'], default: 'none' },
  // e.g. https://api.openai.com/v1 or http://localhost:11434/v1 (the part before /chat/completions).
  AI_BASE_URL: { type: 'url', protocols: ['https:', 'http:'] },
  AI_MODEL: { type: 'string' },
  // Optional: local servers usually need none. Sent only as a bearer token; never logged.
  AI_API_KEY: { type: 'string', secret: true },
  AI_TIMEOUT_MS: { type: 'int', min: 1000, max: 300_000, default: 60_000 },
  // json_object asks for JSON mode; set none for servers that reject response_format.
  AI_RESPONSE_FORMAT: { type: 'enum', values: ['json_object', 'none'], default: 'json_object' },
  // The local Evidence Desk investigation service (ADR-0019). Unset: runs are recorded as not_configured.
  INVESTIGATION_SERVICE_URL: { type: 'url', protocols: ['http:', 'https:'] },
  INVESTIGATION_SERVICE_TOKEN: { type: 'string', secret: true },
  INVESTIGATION_SERVICE_TIMEOUT_MS: { type: 'int', min: 1000, max: 120_000, default: 15_000 },
  INVESTIGATION_POLL_INTERVAL_MS: { type: 'int', min: 500, max: 600_000, default: 5000 },
  INVESTIGATION_MAX_POLLS: { type: 'int', min: 1, max: 100_000, default: 720 },
  // Payroll providers (ADR-0037). Each provider is offered once its adapter is tested and its API client is set here.
  PAYROLL_PROVIDER_TIMEOUT_MS: { type: 'int', min: 1000, max: 120_000, default: 20_000 },
  // A stand-in provider for development and tests (a loopback address); never in production.
  PAYROLL_STAND_IN_URL: { type: 'url', protocols: ['http:', 'https:'] },
  PAYROLL_STAND_IN_CLIENT_ID: { type: 'string' },
  PAYROLL_STAND_IN_CLIENT_SECRET: { type: 'string', secret: true },

  // Email delivery (ADR-0013): disabled | file (development: .eml files) | smtp.
  MAIL_DRIVER: { type: 'enum', values: ['disabled', 'file', 'smtp'], default: 'disabled' },
  // "Display Name <address>" or a bare address; required unless MAIL_DRIVER=disabled.
  MAIL_FROM: { type: 'string' },
  MAIL_FILE_PATH: { type: 'string', default: './var/mail' },
  MAIL_SMTP_HOST: { type: 'string' },
  MAIL_SMTP_PORT: { type: 'int', min: 1, max: 65535, default: 587 },
  // starttls (port 587) | implicit (port 465) | none (local mail catchers only; never with credentials)
  MAIL_SMTP_TLS: { type: 'enum', values: ['starttls', 'implicit', 'none'], default: 'starttls' },
  MAIL_SMTP_USER: { type: 'string' },
  MAIL_SMTP_PASSWORD: { type: 'string', secret: true },
  MAIL_SMTP_TIMEOUT_MS: { type: 'int', min: 1000, max: 300_000, default: 30_000 },

  // Monitoring (ADR-0031). GET /health/checks answers only with this token; unset, it is off.
  MONITOR_TOKEN: { type: 'string', secret: true },
  // A worker that has not checked in for this long is counted as stopped (they check in every 30 s).
  MONITOR_WORKER_STALE_SECONDS: { type: 'int', min: 60, max: 3600, default: 120 },
  // A job or event waiting longer than this past its time is a problem.
  MONITOR_QUEUE_DELAY_MINUTES: { type: 'int', min: 1, max: 1440, default: 15 },
  // An open error report seen within this many hours is a problem.
  MONITOR_ERROR_WINDOW_HOURS: { type: 'int', min: 1, max: 720, default: 24 },

  // Backups (ADR-0030). Used by scripts/backup.js; the API reads only the retention, to tell people.
  BACKUP_PATH: { type: 'string', default: './var/backups' },
  // 32 random bytes, base64: npm run backup -- key. Losing it loses the backups.
  BACKUP_ENCRYPTION_KEY: { type: 'string', secret: true },
  BACKUP_RETENTION_DAYS: { type: 'int', min: 1, max: 3650, default: 30 },
  // "backup status" fails when the newest backup is older than this.
  BACKUP_MAX_AGE_HOURS: { type: 'int', min: 1, max: 8760, default: 26 },
  // Where pg_dump and pg_restore are: a folder, or a running PostgreSQL container. Neither: the PATH.
  PG_TOOLS_PATH: { type: 'string' },
  PG_TOOLS_CONTAINER: { type: 'string' },
  RESTORE_DATABASE_URL: { type: 'url', protocols: ['postgres:', 'postgresql:'], secret: true },
  RESTORE_APP_DATABASE_URL: { type: 'url', protocols: ['postgres:', 'postgresql:'], secret: true },
  RESTORE_STORAGE_PATH: { type: 'string' },

  WORKER_ID: { type: 'string' },
  // 'notify' carries notification and email jobs (ADR-0013).
  WORKER_QUEUES: { type: 'list', default: ['default', 'notify', 'investigate', 'compliance', 'rules'] },
  WORKER_CONCURRENCY: { type: 'int', min: 1, max: 64, default: 4 },
  WORKER_POLL_INTERVAL_MS: { type: 'int', min: 50, max: 60_000, default: 1000 },
  WORKER_LOCK_TIMEOUT_MS: { type: 'int', min: 5_000, max: 3_600_000, default: 300_000 },
};

function parseValue(key, spec, raw, problems) {
  const label = spec.secret ? `${key} (secret)` : key;
  switch (spec.type) {
    case 'string':
      return raw;
    case 'int': {
      if (!/^-?\d+$/.test(raw)) {
        problems.push(`${label} must be an integer`);
        return undefined;
      }
      const n = Number(raw);
      if (spec.min !== undefined && n < spec.min) problems.push(`${label} must be >= ${spec.min}`);
      if (spec.max !== undefined && n > spec.max) problems.push(`${label} must be <= ${spec.max}`);
      return n;
    }
    case 'bool': {
      const v = raw.toLowerCase();
      if (['true', '1', 'yes'].includes(v)) return true;
      if (['false', '0', 'no'].includes(v)) return false;
      problems.push(`${label} must be a boolean (true/false)`);
      return undefined;
    }
    case 'enum':
      if (!spec.values.includes(raw)) {
        problems.push(`${label} must be one of: ${spec.values.join(', ')}`);
        return undefined;
      }
      return raw;
    case 'list':
      return raw.split(',').map((s) => s.trim()).filter(Boolean);
    case 'url': {
      let url;
      try {
        url = new URL(raw);
      } catch {
        problems.push(`${label} must be a valid URL`);
        return undefined;
      }
      if (spec.protocols && !spec.protocols.includes(url.protocol)) {
        problems.push(`${label} must use one of: ${spec.protocols.join(', ')}`);
        return undefined;
      }
      return raw;
    }
    default:
      throw new Error(`Unknown config type ${spec.type} for ${key}`);
  }
}

/**
 * Load and validate configuration.
 * @param {Record<string, string|undefined>} env
 * @param {{ require?: string[], optional?: string[] }} [options]
 *   require: additional keys this process needs; optional: normally-required keys this process does not use
 */
export function loadConfig(env = process.env, options = {}) {
  const problems = [];
  const out = {};
  const required = new Set(options.require ?? []);
  const optional = new Set(options.optional ?? []);

  for (const [key, spec] of Object.entries(CONFIG_SCHEMA)) {
    const raw = env[key];
    if (raw === undefined || raw === '') {
      if ((spec.required && !optional.has(key)) || required.has(key)) {
        problems.push(`${key} is required`);
      } else {
        out[key] = spec.default;
      }
      continue;
    }
    out[key] = parseValue(key, spec, raw.trim(), problems);
  }

  // Cross-field rules.
  if (out.PASSWORD_SCRYPT_N && (out.PASSWORD_SCRYPT_N & (out.PASSWORD_SCRYPT_N - 1)) !== 0) {
    problems.push('PASSWORD_SCRYPT_N must be a power of two');
  }
  if (out.MAIL_DRIVER && out.MAIL_DRIVER !== 'disabled') {
    if (!out.MAIL_FROM) problems.push(`MAIL_FROM is required when MAIL_DRIVER=${out.MAIL_DRIVER}`);
    else if (!/^(?:[^<>\r\n]*<)?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/.test(out.MAIL_FROM)) problems.push('MAIL_FROM must be an email address, optionally as "Name <address>"');
  }
  if (out.MAIL_DRIVER === 'smtp') {
    if (!out.MAIL_SMTP_HOST) problems.push('MAIL_SMTP_HOST is required when MAIL_DRIVER=smtp');
    if (out.MAIL_SMTP_USER && !out.MAIL_SMTP_PASSWORD) problems.push('MAIL_SMTP_PASSWORD (secret) is required when MAIL_SMTP_USER is set');
    if (out.MAIL_SMTP_USER && out.MAIL_SMTP_TLS === 'none') problems.push('MAIL_SMTP_TLS must not be "none" when MAIL_SMTP_USER is set (credentials are never sent unencrypted)');
  }
  if (out.AI_PROVIDER === 'openai_compatible') {
    if (!out.AI_BASE_URL) problems.push('AI_BASE_URL is required when AI_PROVIDER=openai_compatible');
    if (!out.AI_MODEL) problems.push('AI_MODEL is required when AI_PROVIDER=openai_compatible');
    if (out.AI_BASE_URL) {
      const u = new URL(out.AI_BASE_URL);
      if (u.protocol === 'http:' && !isLocalHost(u.hostname)) {
        problems.push('AI_BASE_URL must use https unless it is on loopback or a private address (the prompt and key would travel unencrypted)');
      }
      if (u.username || u.password) problems.push('AI_BASE_URL must not contain credentials; use AI_API_KEY (secret)');
    }
  }
  // The investigation service receives facts about employees: local only (ADR-0019).
  if (out.MFA_ENCRYPTION_KEY !== undefined && !(/^[A-Za-z0-9+/]{43}=$/.test(out.MFA_ENCRYPTION_KEY) && Buffer.from(out.MFA_ENCRYPTION_KEY, 'base64').length === 32)) {
    problems.push('MFA_ENCRYPTION_KEY must be 32 random bytes in base64 (44 characters)');
  }
  for (const [name, values] of [['DATA_ENCRYPTION_KEY', out.DATA_ENCRYPTION_KEY === undefined ? [] : [out.DATA_ENCRYPTION_KEY]], ['DATA_ENCRYPTION_PREVIOUS_KEYS', out.DATA_ENCRYPTION_PREVIOUS_KEYS ?? []]]) {
    if (values.some((v) => !(/^[A-Za-z0-9+/]{43}=$/.test(v) && Buffer.from(v, 'base64').length === 32))) {
      problems.push(`${name} must be 32 random bytes in base64 (44 characters)`);
    }
  }
  if (out.DATA_ENCRYPTION_PREVIOUS_KEYS?.length && !out.DATA_ENCRYPTION_KEY) {
    problems.push('DATA_ENCRYPTION_PREVIOUS_KEYS needs DATA_ENCRYPTION_KEY');
  }
  if (out.MFA_ISSUER !== undefined && !/^[A-Za-z0-9 ._-]{1,40}$/.test(out.MFA_ISSUER)) {
    problems.push('MFA_ISSUER must be 1 to 40 letters, digits, spaces, dots, dashes or underscores');
  }
  if (out.MONITOR_TOKEN !== undefined && out.MONITOR_TOKEN.length < 32) {
    problems.push('MONITOR_TOKEN must be at least 32 characters');
  }
  if (out.INVESTIGATION_SERVICE_URL) {
    if (!out.INVESTIGATION_SERVICE_TOKEN || out.INVESTIGATION_SERVICE_TOKEN.length < 32) {
      problems.push('INVESTIGATION_SERVICE_TOKEN must be set (at least 32 characters) when INVESTIGATION_SERVICE_URL is set');
    }
    if (!isLocalHost(new URL(out.INVESTIGATION_SERVICE_URL).hostname)) {
      problems.push('INVESTIGATION_SERVICE_URL must be on loopback or a private address (employee facts stay on AwardWise infrastructure)');
    }
  }

  if (out.PAYROLL_STAND_IN_URL) {
    if (!out.PAYROLL_STAND_IN_CLIENT_ID || !out.PAYROLL_STAND_IN_CLIENT_SECRET) {
      problems.push('PAYROLL_STAND_IN_CLIENT_ID and PAYROLL_STAND_IN_CLIENT_SECRET (secret) are required when PAYROLL_STAND_IN_URL is set');
    }
    if (!isLocalHost(new URL(out.PAYROLL_STAND_IN_URL).hostname)) problems.push('PAYROLL_STAND_IN_URL must be on loopback or a private address');
  }

  if (out.NODE_ENV === 'production') {
    if (out.PAYROLL_STAND_IN_URL) problems.push('PAYROLL_STAND_IN_URL must not be set when NODE_ENV=production (it is a stand-in for tests)');
    if (!out.MFA_ENCRYPTION_KEY) problems.push('MFA_ENCRYPTION_KEY (secret) is required when NODE_ENV=production');
    if (!out.DATA_ENCRYPTION_KEY) problems.push('DATA_ENCRYPTION_KEY (secret) is required when NODE_ENV=production');
    if (!out.MFA_REQUIRE_STAFF) problems.push('MFA_REQUIRE_STAFF must be true when NODE_ENV=production');
    if (out.MAIL_DRIVER === 'file') {
      problems.push('MAIL_DRIVER must not be "file" when NODE_ENV=production (messages would be written to disk)');
    }
    if (out.MAIL_DRIVER === 'smtp' && out.MAIL_SMTP_TLS === 'none') {
      problems.push('MAIL_SMTP_TLS must not be "none" when NODE_ENV=production');
    }
    if (out.KB_ALLOW_SYNTHETIC) {
      problems.push('KB_ALLOW_SYNTHETIC must be false when NODE_ENV=production (no fabricated legal data in production)');
    }
    if (out.PASSWORD_SCRYPT_N < 32_768) {
      problems.push('PASSWORD_SCRYPT_N must be >= 32768 when NODE_ENV=production');
    }
    if (out.DATABASE_SSL === 'disable') {
      problems.push('DATABASE_SSL must not be "disable" when NODE_ENV=production');
    }
    if (out.PUBLIC_BASE_URL && !out.PUBLIC_BASE_URL.startsWith('https:')) {
      problems.push('PUBLIC_BASE_URL must use https when NODE_ENV=production');
    }
    if (out.INGEST_ALLOW_INSECURE_HTTP) {
      problems.push('INGEST_ALLOW_INSECURE_HTTP must be false when NODE_ENV=production');
    }
    if (out.FWC_MAPD_BASE_URL && !out.FWC_MAPD_BASE_URL.startsWith('https:')) {
      problems.push('FWC_MAPD_BASE_URL must use https when NODE_ENV=production');
    }
  }

  if (problems.length) throw new ConfigError(problems);
  return Object.freeze(out);
}

/** Remove the password component from a connection URL for safe display. */
export function redactUrl(value) {
  try {
    const url = new URL(value);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return '[invalid url]';
  }
}

/** Loopback or private (RFC 1918, unique-local, link-local) host names and addresses. */
export function isLocalHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
}
