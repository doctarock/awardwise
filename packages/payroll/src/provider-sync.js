/**
 * Payroll provider connections (ADR-0037): signing in to the provider, keeping
 * its tokens encrypted, and syncing pay runs, read-only.
 *
 * A sync runs in the worker, for the person who asked, so no request waits on
 * the provider and no transaction stays open while it answers:
 *   1. check that the person can still manage payroll in the organisation;
 *   2. refresh the access token if it is about to expire;
 *   3. ask the provider what it provides, list its pay runs, and read the new
 *      or changed ones, keeping every response exactly as received;
 *   4. in one transaction, record the sync run with those responses, and put
 *      the provider's rows through the same checks and writes as a CSV file:
 *      all or nothing, pay codes flagged, employees matched.
 */
import { withTransaction } from '#platform/db.js';
import { AppError, ConflictError, ValidationError } from '#platform/errors.js';
import { decrypt, encrypt } from '#platform/encryption.js';
import { enqueueJob, PermanentJobError } from '#platform/jobs.js';
import { getMembership } from '#organisations/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import { discoverCapabilities } from './connectors.js';
import { planPayrollImport } from './csv-import.js';
import { activeOnly, analysePlan, lockConnection, storeRawPayload, writePlan } from './service.js';
import { providerFor } from './providers/index.js';
import { createProviderApi, ProviderRequestError } from './providers/http.js';
import { authoriseUrl, exchangeCode, newPkce, newState, organisationOfState, redirectUriFor, refreshTokens, sha256 } from './providers/oauth.js';

export const PROVIDER_SYNC_JOB = 'payroll.provider_sync';
/** At most this many pay runs are read in one sync; the next sync reads the rest. */
export const MAX_PAY_RUNS_PER_SYNC = 26;
const REFRESH_MARGIN_MS = 60_000;

export class ProviderFailedError extends AppError {
  constructor(message) {
    super('provider_failed', message, { status: 502, expose: true });
  }
}
class KeyRequiredError extends AppError {
  constructor() {
    super('encryption_key_missing', 'Connecting a payroll provider needs DATA_ENCRYPTION_KEY on this server: its tokens are stored encrypted.', { status: 503, expose: true });
  }
}
const INVALID_SIGN_IN = 'This sign-in to the provider has expired or was already used. Start again from the connection.';

const tokenContext = (organisationId, connectionId, which) => `payroll-token:${organisationId}:${connectionId}:${which}`;
const verifierContext = (organisationId, stateHash) => `payroll-oauth:${organisationId}:${stateHash.toString('hex')}`;
const requireKeys = (keys) => {
  if (!keys) throw new KeyRequiredError();
  return keys;
};
const asProviderError = (err) => (err instanceof ProviderRequestError ? new ProviderFailedError(err.message) : err);

async function providerConnection(c, organisationId, connectionId, config) {
  const conn = activeOnly(await lockConnection(c, organisationId, connectionId));
  if (conn.provider === 'csv') throw new ConflictError('A CSV connection takes files; it does not sign in to a provider.');
  const p = providerFor(conn.provider, config);
  if (!p) throw new ConflictError('This provider is not available on this server.');
  return { conn, ...p };
}

/** Start signing in to the provider: returns the address to send the person to. */
export async function startAuthorisation(c, organisationId, connectionId, { config, keys, userId }) {
  const { endpoints } = await providerConnection(c, organisationId, connectionId, config);
  requireKeys(keys);
  await c.query('DELETE FROM payroll.oauth_states WHERE organisation_id = $1 AND connection_id = $2 AND (expires_at <= now() OR user_id = $3)', [organisationId, connectionId, userId]);
  const { state, stateHash } = newState(organisationId);
  const { verifier, challenge } = newPkce();
  const { ciphertext, keyId } = encrypt(Buffer.from(verifier), verifierContext(organisationId, stateHash), keys);
  await c.query(
    'INSERT INTO payroll.oauth_states (organisation_id, connection_id, user_id, state_hash, key_id, code_verifier_ciphertext) VALUES ($1, $2, $3, $4, $5, $6)',
    [organisationId, connectionId, userId, stateHash, keyId, ciphertext],
  );
  return { url: authoriseUrl(endpoints, { redirectUri: redirectUriFor(config), state, challenge }) };
}

async function saveTokens(c, organisationId, connectionId, keys, tokens, tenant) {
  const access = encrypt(Buffer.from(tokens.accessToken), tokenContext(organisationId, connectionId, 'access'), keys);
  const refresh = tokens.refreshToken ? encrypt(Buffer.from(tokens.refreshToken), tokenContext(organisationId, connectionId, 'refresh'), keys).ciphertext : null;
  await c.query(
    `INSERT INTO payroll.provider_tokens (organisation_id, connection_id, key_id, access_token_ciphertext, refresh_token_ciphertext, access_expires_at, scope, external_tenant_id, external_tenant_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (connection_id) DO UPDATE SET key_id = EXCLUDED.key_id, access_token_ciphertext = EXCLUDED.access_token_ciphertext,
       refresh_token_ciphertext = coalesce(EXCLUDED.refresh_token_ciphertext, payroll.provider_tokens.refresh_token_ciphertext),
       access_expires_at = EXCLUDED.access_expires_at, scope = coalesce(EXCLUDED.scope, payroll.provider_tokens.scope),
       external_tenant_id = coalesce(EXCLUDED.external_tenant_id, payroll.provider_tokens.external_tenant_id),
       external_tenant_name = coalesce(EXCLUDED.external_tenant_name, payroll.provider_tokens.external_tenant_name)`,
    [organisationId, connectionId, access.keyId, access.ciphertext, refresh, tokens.expiresAt, tokens.scope, tenant?.id ?? null, tenant?.name ?? null],
  );
}

/**
 * The person is back from the provider with a code: exchange it, keep the
 * tokens encrypted, and queue the first sync.
 */
export async function completeAuthorisation(c, organisationId, { code, state }, { config, keys, userId, fetchImpl = fetch }) {
  requireKeys(keys);
  if (organisationOfState(state) !== organisationId) throw new ValidationError(INVALID_SIGN_IN, [{ field: 'state', message: 'cannot be used' }]);
  const stateHash = sha256(state);
  // Claimed by deleting it: a state works once. Row security shows only the person's own.
  const row = (await c.query('DELETE FROM payroll.oauth_states WHERE organisation_id = $1 AND state_hash = $2 RETURNING *', [organisationId, stateHash])).rows[0];
  if (!row || row.expires_at <= new Date() || row.user_id !== userId) throw new ValidationError(INVALID_SIGN_IN, [{ field: 'state', message: 'cannot be used' }]);
  const { conn, adapter, endpoints } = await providerConnection(c, organisationId, row.connection_id, config);
  const verifier = decrypt(row.code_verifier_ciphertext, row.key_id, verifierContext(organisationId, stateHash), keys).toString();
  const timeoutMs = config.PAYROLL_PROVIDER_TIMEOUT_MS;
  let tokens;
  let tenant;
  try {
    tokens = await exchangeCode(endpoints, { code, redirectUri: redirectUriFor(config), verifier }, { timeoutMs, fetchImpl });
    tenant = await adapter.tenant(createProviderApi({ apiBase: endpoints.apiBase, accessToken: tokens.accessToken, timeoutMs, fetchImpl, allowLoopbackHttp: endpoints.allowLoopbackHttp }));
  } catch (err) {
    throw asProviderError(err);
  }
  await saveTokens(c, organisationId, conn.id, keys, tokens, tenant);
  await queueSync(c, organisationId, conn.id, userId);
  return { connectionId: conn.id, tenant };
}

async function queueSync(c, organisationId, connectionId, userId) {
  // At most one queued sync per connection a minute.
  const { job, created } = await enqueueJob(c, {
    type: PROVIDER_SYNC_JOB, queue: 'default', organisationId, maxAttempts: 3,
    idempotencyKey: `${connectionId}:${Math.floor(Date.now() / 60000)}`, payload: { organisationId, connectionId, userId },
  });
  return { jobId: job.id, queued: created };
}

/** Ask for a sync (and discovery) of a signed-in provider connection. */
export async function requestSync(c, organisationId, connectionId, { config, userId }) {
  const { conn } = await providerConnection(c, organisationId, connectionId, config);
  const t = (await c.query('SELECT 1 FROM payroll.provider_tokens WHERE organisation_id = $1 AND connection_id = $2', [organisationId, conn.id])).rows[0];
  if (!t) throw new ConflictError('Sign in to the provider first.');
  return queueSync(c, organisationId, conn.id, userId);
}

// ------------------------------------------------------------------ the sync itself

/** Canonical CSV of provider rows: every field quoted, nothing changed, so the CSV checks apply unaltered. */
function canonicalCsv(kind, rows, payRunsById) {
  const q = (v) => (v === null || v === undefined ? '' : `"${String(v).replace(/"/g, '""')}"`);
  const time = (v) => (typeof v === 'string' && v.includes('T') ? v.split('T')[1].slice(0, 5) : v);
  const header = kind === 'pay_lines'
    ? ['payRunId', 'periodStart', 'periodEnd', 'paymentDate', 'employeeId', 'employeeName', 'payCode', 'payCodeName', 'description', 'units', 'rate', 'amount']
    : ['payRunId', 'periodStart', 'periodEnd', 'paymentDate', 'employeeId', 'employeeName', 'start', 'end', 'breaks'];
  const lines = rows.map((r) => {
    const run = payRunsById.get(r.payRunId);
    const common = [r.payRunId, run.periodStart, run.periodEnd, run.paymentDate, r.employeeId, r.employeeName];
    const rest = kind === 'pay_lines'
      ? [r.payCode, r.payCodeName, r.description, r.units, r.rate, r.amount]
      : [r.start, r.end, (r.breaks ?? []).map((b) => `${time(b.start)}-${time(b.end)}`).join('; ')];
    return [...common, ...rest].map(q).join(',');
  });
  return [header.join(','), ...lines].join('\r\n');
}

/**
 * Record one sync: the responses, then each kind of row through the CSV
 * checks. Any problem fails the whole run, which keeps what was received.
 */
export async function applyProviderSync(c, organisationId, connectionId, { capabilities, payRuns, details, received, keys }) {
  activeOnly(await lockConnection(c, organisationId, connectionId));
  await c.query('UPDATE payroll.connections SET capabilities = $3::jsonb, capabilities_discovered_at = now() WHERE organisation_id = $1 AND id = $2',
    [organisationId, connectionId, JSON.stringify(capabilities)]);
  const run = (await c.query("INSERT INTO payroll.sync_runs (organisation_id, connection_id, kind) VALUES ($1, $2, 'provider_sync') RETURNING id", [organisationId, connectionId])).rows[0];
  const payloadIds = [];
  for (const [ordinal, r] of received.entries()) {
    payloadIds.push((await storeRawPayload(c, keys, { organisationId, syncRunId: run.id, ordinal, source: r.source, mediaType: r.mediaType, body: r.body })).id);
  }

  const payRunsById = new Map(payRuns.map((r) => [r.externalId, r]));
  const problems = [];
  const plans = [];
  for (const kind of ['pay_lines', 'timesheets']) {
    if (capabilities[kind]?.available !== true) continue;
    const rows = details.flatMap((d) => (kind === 'pay_lines' ? d.lines : d.timesheets).map((row) => ({ ...row, payRunId: d.payRun.externalId })));
    if (rows.length === 0) continue;
    const plan = planPayrollImport(canonicalCsv(kind, rows, payRunsById), { kind });
    const a = await analysePlan(c, organisationId, connectionId, kind, plan);
    const refOf = (line) => rows[line - 2]?.ref ?? null;
    for (const p of a.problems) problems.push({ severity: 'error', kind, ref: p.line >= 2 ? refOf(p.line) : null, field: p.field, message: p.message });
    plans.push({ kind, plan, a, rows });
  }

  if (problems.length) {
    await c.query("UPDATE payroll.sync_runs SET status = 'failed', problems = $3::jsonb, error = $4 WHERE organisation_id = $1 AND id = $2",
      [organisationId, run.id, JSON.stringify(problems.slice(0, 500)), 'The provider\'s data has problems; nothing was imported. What it sent is kept with this sync.']);
    return { syncRunId: run.id, status: 'failed', problems };
  }
  const counts = { payRuns: payRuns.length, requests: received.length };
  const warnings = [];
  for (const { kind, plan, rows } of plans) {
    // Looked at again just before writing: the kind before may have added pay runs, codes and matches.
    const a = await analysePlan(c, organisationId, connectionId, kind, plan);
    await writePlan(c, organisationId, connectionId, run.id, kind, plan, a, (row) => {
      const src = rows[row.line - 2];
      return { payloadId: payloadIds[src.payload], ref: src.ref.slice(0, 200) };
    });
    counts[kind] = a.counts;
    warnings.push(...a.warnings);
  }
  await c.query("UPDATE payroll.sync_runs SET status = 'succeeded', counts = $3::jsonb, problems = $4::jsonb WHERE organisation_id = $1 AND id = $2",
    [organisationId, run.id, JSON.stringify(counts), JSON.stringify([...new Set(warnings)].map((message) => ({ severity: 'warning', message })))]);
  return { syncRunId: run.id, status: 'succeeded', counts };
}

async function recordFailure(tx, organisationId, connectionId, message) {
  return tx(async (c) => {
    const run = (await c.query("INSERT INTO payroll.sync_runs (organisation_id, connection_id, kind) VALUES ($1, $2, 'provider_sync') RETURNING id", [organisationId, connectionId])).rows[0];
    await c.query("UPDATE payroll.sync_runs SET status = 'failed', error = $3 WHERE organisation_id = $1 AND id = $2", [organisationId, run.id, String(message).slice(0, 4000)]);
    return { syncRunId: run.id, status: 'failed', error: message };
  });
}

/** The worker's job handler. */
export function createProviderSyncHandler({ config, keys, catalogFor, fetchImpl = fetch }) {
  return async ({ job, pool, log }) => {
    const { organisationId, connectionId, userId } = job.payload ?? {};
    if (!organisationId || !connectionId || !userId) throw new PermanentJobError('The sync job names no connection.');
    const tx = (fn) => withTransaction(pool, fn, { settings: { 'app.user_id': userId, 'app.organisation_id': organisationId } });
    const catalog = await catalogFor(pool);

    const state = await tx(async (c) => {
      const m = await getMembership(c, organisationId, userId);
      const inContext = (await c.query('SELECT app.current_organisation_id() AS id')).rows[0].id;
      if (!m || m.status !== 'active' || !inContext || !catalog.has(m.role_key, P.PAYROLL_MANAGE)) return { skipped: 'the person who asked can no longer manage payroll in this organisation' };
      const conn = (await c.query('SELECT id, provider, status FROM payroll.connections WHERE organisation_id = $1 AND id = $2', [organisationId, connectionId])).rows[0];
      if (!conn || conn.status !== 'active') return { skipped: 'the connection is disconnected' };
      const t = (await c.query('SELECT * FROM payroll.provider_tokens WHERE organisation_id = $1 AND connection_id = $2', [organisationId, connectionId])).rows[0];
      if (!t) return { skipped: 'the connection is not signed in to the provider' };
      const lastSync = (await c.query("SELECT max(started_at) AS at FROM payroll.sync_runs WHERE organisation_id = $1 AND connection_id = $2 AND kind = 'provider_sync' AND status = 'succeeded'", [organisationId, connectionId])).rows[0].at;
      const known = new Set((await c.query('SELECT external_id FROM payroll.pay_runs WHERE organisation_id = $1 AND connection_id = $2', [organisationId, connectionId])).rows.map((r) => r.external_id));
      return { conn, t, lastSync, known };
    });
    if (state.skipped) {
      log.info('payroll sync skipped', { connectionId, reason: state.skipped });
      return state;
    }
    const p = providerFor(state.conn.provider, config);
    if (!p) return recordFailure(tx, organisationId, connectionId, 'This provider is not available on this server.');
    const { adapter, endpoints } = p;
    const timeoutMs = config.PAYROLL_PROVIDER_TIMEOUT_MS;

    try {
      // Tokens: refreshed shortly before they expire, and the new ones kept at once.
      const { t } = state;
      let accessToken = decrypt(t.access_token_ciphertext, t.key_id, tokenContext(organisationId, connectionId, 'access'), keys).toString();
      if (t.access_expires_at && t.access_expires_at.getTime() - Date.now() < REFRESH_MARGIN_MS) {
        if (!t.refresh_token_ciphertext) throw new ProviderRequestError('The provider\'s sign-in has expired; sign in to the provider again.', { permanent: true });
        const refreshToken = decrypt(t.refresh_token_ciphertext, t.key_id, tokenContext(organisationId, connectionId, 'refresh'), keys).toString();
        const fresh = await refreshTokens(endpoints, { refreshToken }, { timeoutMs, fetchImpl });
        await tx((c) => saveTokens(c, organisationId, connectionId, keys, fresh, null));
        accessToken = fresh.accessToken;
      }

      const api = createProviderApi({ apiBase: endpoints.apiBase, accessToken, timeoutMs, fetchImpl, allowLoopbackHttp: endpoints.allowLoopbackHttp });
      const { capabilities, error } = await discoverCapabilities({ provider: adapter.provider, declares: adapter.declares, notes: adapter.notes, discover: () => adapter.discover(api) });
      if (error) throw new ProviderRequestError(error);
      const listed = capabilities.pay_runs.available ? await adapter.listPayRuns(api) : [];
      // New pay runs, and those the provider changed since the last sync.
      const wanted = listed.filter((r) => r.externalId && r.periodStart && r.periodEnd
        && (!state.known.has(r.externalId) || !state.lastSync || (r.updatedAt && Date.parse(r.updatedAt) > state.lastSync.getTime())));
      const chosen = wanted.slice(0, MAX_PAY_RUNS_PER_SYNC);
      const details = [];
      for (const payRun of chosen) details.push({ payRun, ...(await adapter.readPayRun(api, payRun)) });
      const result = await tx((c) => applyProviderSync(c, organisationId, connectionId, { capabilities, payRuns: chosen, details, received: api.received, keys }));
      log.info('payroll sync finished', { connectionId, status: result.status, payRuns: chosen.length, more: wanted.length > chosen.length });
      return { ...result, more: wanted.length > chosen.length };
    } catch (err) {
      if (!(err instanceof ProviderRequestError)) throw err;
      return recordFailure(tx, organisationId, connectionId, err.message);
    }
  };
}
