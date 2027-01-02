/**
 * Payroll data, read-only (Milestone 013, ADR-0028): connections, imports
 * (sync runs with their raw payloads), pay code mapping, employee matching,
 * canonical pay runs, and the assessment input built from a pay run.
 *
 * Imports are all or nothing, in one transaction, serialised per connection.
 * A later import of the same pay run (same identifier) moves the pay run to
 * the newer rows; the earlier rows, and the exact file they came from, stay.
 */
import { createHash } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { decrypt, encrypt } from '#platform/encryption.js';
import { add, dec, isNegative, isZero, sum, toFixed } from '#rules/decimal.js';
import { PAY_CATEGORIES } from '#compliance/reconcile.js';
import { planPayrollImport } from './csv-import.js';
import { catalogue, connectorFor, discoverCapabilities } from './connectors.js';

export const MAPPING_CATEGORIES = Object.freeze([...PAY_CATEGORIES, 'excluded']);
export const MAX_ASSESSMENT_DAYS = 62;
const SYNC_KIND = { pay_lines: 'pay_lines_csv', timesheets: 'timesheets_csv' };
const POINTER = { pay_lines: 'lines_sync_run_id', timesheets: 'timesheets_sync_run_id' };
const isoDate = (d) => (d === null || d === undefined ? null : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const days = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const money = (values) => toFixed(sum(values.map(dec)), 2);
const minutes = (a, b) => (Date.parse(`${b}:00Z`) - Date.parse(`${a}:00Z`)) / 60000;

export { catalogue };

// ------------------------------------------------------------------ connections

export const toConnectionDto = (c) => ({
  id: c.id, provider: c.provider, label: c.label, status: c.status,
  // Provider connections (ADR-0037): whether it is signed in to the provider, and as which of its accounts.
  authorisation: c.provider === 'csv' ? null : {
    signedIn: Boolean(c.token_authorised_at), providerAccount: c.token_tenant_name ?? null,
    authorisedBy: c.token_authorised_by ?? null, authorisedAt: c.token_authorised_at ?? null, refreshedAt: c.token_refreshed_at ?? null,
  },
  mappings: c.settings?.mappings ?? {},
  capabilities: c.capabilities ?? null, capabilitiesDiscoveredAt: c.capabilities_discovered_at,
  createdBy: c.created_by, createdAt: c.created_at, updatedAt: c.updated_at, disconnectedAt: c.disconnected_at,
  ...(c.unmapped_pay_codes !== undefined ? {
    attention: { unmappedPayCodes: Number(c.unmapped_pay_codes), unmatchedEmployees: Number(c.unmatched_employees) },
    lastSync: c.last_sync_at ? { at: c.last_sync_at, kind: c.last_sync_kind, status: c.last_sync_status } : null,
  } : {}),
});

const CONNECTION_SELECT = `
  SELECT c.*,
         (SELECT count(*) FROM payroll.pay_codes p WHERE p.organisation_id = c.organisation_id AND p.connection_id = c.id AND p.category IS NULL) AS unmapped_pay_codes,
         (SELECT count(*) FROM payroll.employee_matches m WHERE m.organisation_id = c.organisation_id AND m.connection_id = c.id AND m.employment_id IS NULL) AS unmatched_employees,
         s.started_at AS last_sync_at, s.kind AS last_sync_kind, s.status AS last_sync_status,
         t.authorised_at AS token_authorised_at, t.authorised_by AS token_authorised_by, t.refreshed_at AS token_refreshed_at, t.external_tenant_name AS token_tenant_name
    FROM payroll.connections c
    LEFT JOIN payroll.provider_tokens t ON t.organisation_id = c.organisation_id AND t.connection_id = c.id
    LEFT JOIN LATERAL (SELECT started_at, kind, status FROM payroll.sync_runs r
                        WHERE r.organisation_id = c.organisation_id AND r.connection_id = c.id ORDER BY started_at DESC LIMIT 1) s ON true`;

export async function createConnection(c, organisationId, { provider, label }, { config = {} } = {}) {
  const connector = connectorFor(provider, config);
  if (!connector) {
    const listed = catalogue(config).find((x) => x.provider === provider);
    const available = catalogue(config).filter((x) => x.availability === 'available').map((x) => x.provider).join(', ');
    throw new ValidationError('The request is invalid.', [{ field: 'provider', message: listed ? listed.reason : `is not a connector or provider; available here: ${available}` }]);
  }
  const taken = (await c.query('SELECT 1 FROM payroll.connections WHERE organisation_id = $1 AND lower(btrim(label)) = lower(btrim($2))', [organisationId, label])).rows[0];
  if (taken) throw new ConflictError('A payroll connection already has that name.');
  const row = (await c.query('INSERT INTO payroll.connections (organisation_id, provider, label) VALUES ($1, $2, $3) RETURNING id', [organisationId, provider, label.trim()])).rows[0];
  // A provider is asked what it provides once someone has signed in to it.
  if (provider === 'csv') await discover(c, organisationId, row.id);
  return getConnection(c, organisationId, row.id);
}

export async function listConnections(c, organisationId) {
  return (await c.query(`${CONNECTION_SELECT} WHERE c.organisation_id = $1 ORDER BY c.status, lower(c.label)`, [organisationId])).rows.map(toConnectionDto);
}

export async function getConnection(c, organisationId, id) {
  const row = (await c.query(`${CONNECTION_SELECT} WHERE c.organisation_id = $1 AND c.id = $2`, [organisationId, id])).rows[0];
  if (!row) throw new NotFoundError();
  return toConnectionDto(row);
}

export async function lockConnection(c, organisationId, id) {
  const row = (await c.query('SELECT * FROM payroll.connections WHERE organisation_id = $1 AND id = $2 FOR UPDATE', [organisationId, id])).rows[0];
  if (!row) throw new NotFoundError();
  return row;
}

export const activeOnly = (row) => {
  if (row.status !== 'active') throw new ConflictError('This connection is disconnected; its history is kept, but nothing more is imported.');
  return row;
};

export async function renameConnection(c, organisationId, id, { label }) {
  activeOnly(await lockConnection(c, organisationId, id));
  const taken = (await c.query('SELECT 1 FROM payroll.connections WHERE organisation_id = $1 AND id <> $2 AND lower(btrim(label)) = lower(btrim($3))', [organisationId, id, label])).rows[0];
  if (taken) throw new ConflictError('A payroll connection already has that name.');
  await c.query('UPDATE payroll.connections SET label = $3 WHERE organisation_id = $1 AND id = $2', [organisationId, id, label.trim()]);
  return getConnection(c, organisationId, id);
}

export async function disconnect(c, organisationId, id) {
  const row = await lockConnection(c, organisationId, id);
  if (row.status === 'active') await c.query("UPDATE payroll.connections SET status = 'disconnected' WHERE organisation_id = $1 AND id = $2", [organisationId, id]);
  // The provider's tokens go at once (ADR-0037); the history stays.
  await c.query('DELETE FROM payroll.provider_tokens WHERE organisation_id = $1 AND connection_id = $2', [organisationId, id]);
  await c.query('DELETE FROM payroll.oauth_states WHERE organisation_id = $1 AND connection_id = $2', [organisationId, id]);
  return getConnection(c, organisationId, id);
}

/** Ask the source what this connection can provide, and keep the answer on the connection. */
export async function discover(c, organisationId, id, deps = {}) {
  const row = activeOnly(await lockConnection(c, organisationId, id));
  if (row.provider !== 'csv') throw new ConflictError('A provider connection is asked what it provides when it syncs.');
  const connector = connectorFor(row.provider);
  const { capabilities, error } = await discoverCapabilities(connector, { settings: row.settings, ...deps });
  await c.query('UPDATE payroll.connections SET capabilities = $3::jsonb, capabilities_discovered_at = now() WHERE organisation_id = $1 AND id = $2',
    [organisationId, id, JSON.stringify(capabilities)]);
  return { capabilities, error };
}

// ------------------------------------------------------------------ imports

/**
 * What a plan would do to a connection: pay runs it replaces, new and unmapped
 * pay codes, employees matched now and left unmatched, and problems with pay
 * runs already known. Reads only.
 */
export async function analysePlan(c, organisationId, connectionId, kind, plan) {
  const problems = [...plan.problems];
  const warnings = [];

  // Pay runs already known: the same identifier must mean the same period.
  const known = new Map((await c.query(
    'SELECT id, external_id, period_start, period_end, payment_date, lines_sync_run_id, timesheets_sync_run_id FROM payroll.pay_runs WHERE organisation_id = $1 AND connection_id = $2 AND external_id = ANY($3)',
    [organisationId, connectionId, plan.payRuns.map((r) => r.externalId)])).rows.map((r) => [r.external_id, r]));
  const payRuns = plan.payRuns.map((r) => {
    const k = known.get(r.externalId);
    if (k && (isoDate(k.period_start) !== r.periodStart || isoDate(k.period_end) !== r.periodEnd)) {
      problems.push({ line: 0, field: 'payRunId', message: `pay run ${r.externalId} was imported before with the period ${isoDate(k.period_start)} to ${isoDate(k.period_end)}` });
    }
    if (days(r.periodStart, r.periodEnd) > MAX_ASSESSMENT_DAYS) warnings.push(`Pay run ${r.externalId} covers more than ${MAX_ASSESSMENT_DAYS} days, so it cannot be assessed as one period.`);
    return { ...r, replaces: Boolean(k?.[POINTER[kind]]) };
  });

  // Pay codes: new ones are unmapped until a person maps them.
  const codes = new Map((await c.query('SELECT id, code, name, category FROM payroll.pay_codes WHERE organisation_id = $1 AND connection_id = $2', [organisationId, connectionId])).rows.map((r) => [r.code, r]));
  const seenCodes = new Map();
  if (kind === 'pay_lines') for (const r of plan.rows) if (!seenCodes.has(r.payCode) || (!seenCodes.get(r.payCode) && r.payCodeName)) seenCodes.set(r.payCode, r.payCodeName);
  const newCodes = [...seenCodes.keys()].filter((code) => !codes.has(code));
  const unmappedCodes = [...seenCodes.keys()].filter((code) => !codes.get(code)?.category);

  // Employees: matched by employee number when exactly one employment of that employee overlaps their pay runs.
  const matches = new Map((await c.query('SELECT id, external_id, external_name, employment_id FROM payroll.employee_matches WHERE organisation_id = $1 AND connection_id = $2', [organisationId, connectionId])).rows.map((r) => [r.external_id, r]));
  const seenEmployees = new Map();
  const runsById = new Map(payRuns.map((r) => [r.externalId, r]));
  for (const r of plan.rows) {
    const e = seenEmployees.get(r.employeeId) ?? { name: null, periods: [] };
    e.name = e.name ?? r.employeeName;
    const run = runsById.get(r.payRunId);
    if (run && !e.periods.some((p) => p.periodStart === run.periodStart && p.periodEnd === run.periodEnd)) e.periods.push(run);
    seenEmployees.set(r.employeeId, e);
  }
  const toMatch = [...seenEmployees.keys()].filter((id) => !matches.get(id)?.employment_id);
  const autoMatched = await autoMatch(c, organisationId, toMatch.map((id) => ({ externalId: id, periods: seenEmployees.get(id).periods })));
  const unmatched = toMatch.filter((id) => !autoMatched.has(id)).map((id) => ({ externalId: id, name: seenEmployees.get(id).name }));

  const summary = {
    kind, rows: plan.rows.length, headers: plan.headers, mapping: plan.mapping,
    payRuns,
    ...(kind === 'pay_lines' ? { payCodes: { seen: seenCodes.size, new: newCodes, unmapped: unmappedCodes } } : {}),
    employees: { seen: seenEmployees.size, new: [...seenEmployees.keys()].filter((id) => !matches.has(id)).length, matchedNow: autoMatched.size, unmatched },
    warnings,
  };
  const counts = {
    rows: plan.rows.length, payRuns: payRuns.length, payRunsReplaced: payRuns.filter((r) => r.replaces).length,
    employees: seenEmployees.size, employeesUnmatched: unmatched.length,
    ...(kind === 'pay_lines' ? { payCodes: seenCodes.size, payCodesNew: newCodes.length, payCodesUnmapped: unmappedCodes.length } : {}),
  };
  return { problems, warnings, payRuns, known, codes, seenCodes, newCodes, matches, seenEmployees, autoMatched, summary, counts };
}

/**
 * Write a checked plan into a running sync run: new pay codes, matches, pay
 * runs (pointing at this run), then the rows. `sourceOf(row)` names the raw
 * payload and the place in it each row came from.
 */
export async function writePlan(c, organisationId, connectionId, runId, kind, plan, a, sourceOf) {
  for (const code of a.newCodes) {
    await c.query('INSERT INTO payroll.pay_codes (organisation_id, connection_id, code, name, first_seen_sync_run_id) VALUES ($1, $2, $3, $4, $5)',
      [organisationId, connectionId, code, a.seenCodes.get(code), runId]);
  }
  for (const [code, name] of a.seenCodes) {
    if (name && a.codes.has(code) && !a.codes.get(code).name) await c.query('UPDATE payroll.pay_codes SET name = $3 WHERE organisation_id = $1 AND id = $2', [organisationId, a.codes.get(code).id, name]);
  }
  for (const [externalId, e] of a.seenEmployees) {
    const m = a.matches.get(externalId);
    const employmentId = a.autoMatched.get(externalId) ?? null;
    if (!m) {
      await c.query('INSERT INTO payroll.employee_matches (organisation_id, connection_id, external_id, external_name, employment_id, match_method) VALUES ($1, $2, $3, $4, $5, $6)',
        [organisationId, connectionId, externalId, e.name, employmentId, employmentId ? 'employee_number' : null]);
    } else if (employmentId || (e.name && e.name !== m.external_name)) {
      await c.query(
        `UPDATE payroll.employee_matches SET external_name = coalesce($3, external_name),
                employment_id = coalesce($4, employment_id), match_method = CASE WHEN $4::uuid IS NOT NULL THEN 'employee_number' ELSE match_method END
          WHERE organisation_id = $1 AND id = $2`, [organisationId, m.id, e.name, employmentId]);
    }
  }

  const payRunIds = new Map();
  for (const r of a.payRuns) {
    // Another kind of this sync may have created it already.
    const k = a.known.get(r.externalId) ?? (await c.query('SELECT id FROM payroll.pay_runs WHERE organisation_id = $1 AND connection_id = $2 AND external_id = $3', [organisationId, connectionId, r.externalId])).rows[0];
    if (k) {
      await c.query(`UPDATE payroll.pay_runs SET ${POINTER[kind]} = $3, payment_date = coalesce($4, payment_date) WHERE organisation_id = $1 AND id = $2`,
        [organisationId, k.id, runId, r.paymentDate]);
      payRunIds.set(r.externalId, k.id);
    } else {
      const created = (await c.query(
        `INSERT INTO payroll.pay_runs (organisation_id, connection_id, external_id, period_start, period_end, payment_date, ${POINTER[kind]})
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [organisationId, connectionId, r.externalId, r.periodStart, r.periodEnd, r.paymentDate, runId])).rows[0];
      payRunIds.set(r.externalId, created.id);
    }
  }

  for (let i = 0; i < plan.rows.length; i += 1000) {
    const chunk = plan.rows.slice(i, i + 1000);
    const col = (f) => chunk.map(f);
    const src = chunk.map(sourceOf);
    if (kind === 'pay_lines') {
      await c.query(
        `INSERT INTO payroll.pay_lines (organisation_id, pay_run_id, sync_run_id, raw_payload_id, raw_ref, external_employee_id, pay_code, description, units, rate, amount)
         SELECT $1, t.p, $2, t.pl, t.r, t.e, t.c, t.d, t.u::numeric, t.rt::numeric, t.a::numeric
           FROM unnest($3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[]) AS t(p, pl, r, e, c, d, u, rt, a)`,
        [organisationId, runId, col((r) => payRunIds.get(r.payRunId)), src.map((x) => x.payloadId), src.map((x) => x.ref), col((r) => r.employeeId),
          col((r) => r.payCode), col((r) => r.description), col((r) => r.units), col((r) => r.rate), col((r) => r.amount)]);
    } else {
      await c.query(
        `INSERT INTO payroll.timesheet_entries (organisation_id, pay_run_id, sync_run_id, raw_payload_id, raw_ref, external_employee_id, starts_at, ends_at, breaks)
         SELECT $1, t.p, $2, t.pl, t.r, t.e, t.s::timestamp, t.f::timestamp, t.b::jsonb
           FROM unnest($3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[]) AS t(p, pl, r, e, s, f, b)`,
        [organisationId, runId, col((r) => payRunIds.get(r.payRunId)), src.map((x) => x.payloadId), src.map((x) => x.ref), col((r) => r.employeeId),
          col((r) => r.start), col((r) => r.end), col((r) => JSON.stringify(r.breaks))]);
    }
  }
}

/**
 * Import a CSV file into a connection (or check it, with dryRun).
 * @param {{ kind: 'pay_lines'|'timesheets', csv: string, filename?: string, mapping?: object, period?: object, dryRun?: boolean }} input
 * @param {{ keys?: ReturnType<typeof import('#platform/encryption.js').dataKeys> }} [opts]
 *   With keys, the file is stored encrypted (ADR-0034).
 */
export async function importCsv(c, organisationId, connectionId, input, { keys = null } = {}) {
  const conn = activeOnly(await lockConnection(c, organisationId, connectionId));
  if (conn.provider !== 'csv') throw new ConflictError('Files are imported into a CSV connection.');
  const capability = input.kind === 'pay_lines' ? 'pay_lines' : 'timesheets';
  if (conn.capabilities && conn.capabilities[capability]?.available !== true) throw new ConflictError(`This connection does not provide ${capability.replace('_', ' ')}.`);

  const plan = planPayrollImport(input.csv, { kind: input.kind, mapping: input.mapping ?? conn.settings?.mappings?.[input.kind] ?? null, period: input.period ?? null });
  const a = await analysePlan(c, organisationId, connectionId, input.kind, plan);
  if (input.dryRun) return { ...a.summary, valid: a.problems.length === 0, problems: a.problems, preview: plan.rows.slice(0, 10) };
  if (a.problems.length) {
    throw new ValidationError('The file has problems; nothing was imported.', a.problems.map((p) => ({ field: p.field ? `line ${p.line}: ${p.field}` : `line ${p.line}`, message: p.message })));
  }

  // Write: the run, the exact file, codes, matches, pay runs, rows; then finish the run.
  const run = (await c.query('INSERT INTO payroll.sync_runs (organisation_id, connection_id, kind) VALUES ($1, $2, $3) RETURNING id', [organisationId, connectionId, SYNC_KIND[input.kind]])).rows[0];
  const payload = await storeRawPayload(c, keys, {
    organisationId, syncRunId: run.id, ordinal: 0,
    source: (input.filename || `${input.kind}.csv`).slice(0, 500), mediaType: 'text/csv; charset=utf-8', body: Buffer.from(input.csv, 'utf8'),
  });
  await writePlan(c, organisationId, connectionId, run.id, input.kind, plan, a, (r) => ({ payloadId: payload.id, ref: `line ${r.line}` }));

  await c.query("UPDATE payroll.sync_runs SET status = 'succeeded', counts = $3::jsonb, problems = $4::jsonb WHERE organisation_id = $1 AND id = $2",
    [organisationId, run.id, JSON.stringify(a.counts), JSON.stringify(a.warnings.map((message) => ({ severity: 'warning', message })))]);
  // The mapping that worked is kept for the next file of this kind.
  await c.query("UPDATE payroll.connections SET settings = jsonb_set(settings, '{mappings}', coalesce(settings->'mappings', '{}'::jsonb) || jsonb_build_object($3::text, $4::jsonb)) WHERE organisation_id = $1 AND id = $2",
    [organisationId, connectionId, input.kind, JSON.stringify(plan.mapping)]);

  return { ...a.summary, valid: true, problems: [], syncRun: await getSyncRun(c, organisationId, run.id), rawPayload: { sha256: payload.sha256, byteSize: payload.byte_size } };
}

/** externalId → employmentId, for employee numbers that identify exactly one employment overlapping the employee's pay runs. */
async function autoMatch(c, organisationId, candidates) {
  const out = new Map();
  if (candidates.length === 0) return out;
  const rows = (await c.query(
    `SELECT lower(r.employee_number) AS number, e.id, e.start_date, e.end_date
       FROM workforce.employee_records r JOIN workforce.employments e ON e.organisation_id = r.organisation_id AND e.employee_record_id = r.id
      WHERE r.organisation_id = $1 AND lower(r.employee_number) = ANY($2)`,
    [organisationId, candidates.map((x) => x.externalId.toLowerCase())])).rows;
  for (const { externalId, periods } of candidates) {
    const options = rows.filter((r) => r.number === externalId.toLowerCase() && periods.some((p) =>
      isoDate(r.start_date) <= p.periodEnd && (!r.end_date || isoDate(r.end_date) >= p.periodStart)));
    if (options.length === 1) out.set(externalId, options[0].id);
  }
  return out;
}

// ------------------------------------------------------------------ sync history and raw payloads

const toSyncRunDto = (r) => ({
  id: r.id, connectionId: r.connection_id, kind: r.kind, status: r.status, requestedBy: r.requested_by,
  startedAt: r.started_at, finishedAt: r.finished_at, counts: r.counts, problems: r.problems, error: r.error,
  ...(r.payloads ? { payloads: r.payloads } : {}),
});

export async function listSyncRuns(c, organisationId, { connectionId } = {}) {
  const params = [organisationId];
  let where = 'organisation_id = $1';
  if (connectionId) { params.push(connectionId); where += ' AND connection_id = $2'; }
  return (await c.query(`SELECT * FROM payroll.sync_runs WHERE ${where} ORDER BY started_at DESC LIMIT 200`, params)).rows.map(toSyncRunDto);
}

export async function getSyncRun(c, organisationId, id) {
  const r = (await c.query('SELECT * FROM payroll.sync_runs WHERE organisation_id = $1 AND id = $2', [organisationId, id])).rows[0];
  if (!r) throw new NotFoundError();
  r.payloads = (await c.query(
    'SELECT ordinal, source, media_type, byte_size, sha256, received_at FROM payroll.raw_payloads WHERE organisation_id = $1 AND sync_run_id = $2 ORDER BY ordinal',
    [organisationId, id])).rows.map((p) => ({ ordinal: p.ordinal, source: p.source, mediaType: p.media_type, byteSize: p.byte_size, sha256: p.sha256, receivedAt: p.received_at }));
  return toSyncRunDto(r);
}

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const rawPayloadContext = (organisationId, syncRunId, ordinal) => `payroll-upload:${organisationId}:${syncRunId}:${ordinal}`;

/** Store what a sync run received: encrypted when there is a key (ADR-0034), hashed either way. */
export async function storeRawPayload(c, keys, { organisationId, syncRunId, ordinal, source, mediaType, body }) {
  if (!keys) {
    return (await c.query(
      'INSERT INTO payroll.raw_payloads (organisation_id, sync_run_id, ordinal, source, media_type, body) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, sha256, byte_size',
      [organisationId, syncRunId, ordinal, source, mediaType, body])).rows[0];
  }
  const { ciphertext, keyId } = encrypt(body, rawPayloadContext(organisationId, syncRunId, ordinal), keys);
  return (await c.query(
    `INSERT INTO payroll.raw_payloads (organisation_id, sync_run_id, ordinal, source, media_type, body_ciphertext, key_id, byte_size, sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, sha256, byte_size`,
    [organisationId, syncRunId, ordinal, source, mediaType, ciphertext, keyId, body.length, sha256Hex(body)])).rows[0];
}

/** The bytes of a stored payload row, decrypted and checked against the recorded hash. */
export function rawPayloadBody(row, keys) {
  const body = row.body ?? decrypt(row.body_ciphertext, row.key_id, rawPayloadContext(row.organisation_id, row.sync_run_id, row.ordinal), keys);
  if (sha256Hex(body) !== row.sha256) throw new Error('A stored payroll upload does not match its recorded hash.');
  return body;
}

/** The exact bytes a sync run received. */
export async function getRawPayload(c, organisationId, syncRunId, ordinal, { keys = null } = {}) {
  const p = (await c.query(
    'SELECT organisation_id, sync_run_id, ordinal, source, media_type, body, body_ciphertext, key_id, sha256 FROM payroll.raw_payloads WHERE organisation_id = $1 AND sync_run_id = $2 AND ordinal = $3',
    [organisationId, syncRunId, ordinal])).rows[0];
  if (!p) throw new NotFoundError();
  return { source: p.source, mediaType: p.media_type, body: rawPayloadBody(p, keys), sha256: p.sha256 };
}

// ------------------------------------------------------------------ pay codes and employee matches

const toPayCodeDto = (p) => ({
  id: p.id, connectionId: p.connection_id, code: p.code, name: p.name, category: p.category,
  status: p.category === null ? 'unmapped' : p.category === 'excluded' ? 'excluded' : 'mapped',
  firstSeenAt: p.first_seen_at, mappedBy: p.mapped_by, mappedAt: p.mapped_at,
});

export async function listPayCodes(c, organisationId, connectionId, { status } = {}) {
  const filter = { unmapped: 'AND category IS NULL', mapped: "AND category IS NOT NULL AND category <> 'excluded'", excluded: "AND category = 'excluded'" }[status] ?? '';
  return (await c.query(`SELECT * FROM payroll.pay_codes WHERE organisation_id = $1 AND connection_id = $2 ${filter} ORDER BY category IS NOT NULL, code`,
    [organisationId, connectionId])).rows.map(toPayCodeDto);
}

/** A person maps a pay code to an assessment pay category, or to excluded; null unmaps it. */
export async function mapPayCode(c, organisationId, id, category) {
  const p = (await c.query(
    `SELECT p.id FROM payroll.pay_codes p JOIN payroll.connections c ON c.organisation_id = p.organisation_id AND c.id = p.connection_id
      WHERE p.organisation_id = $1 AND p.id = $2 AND c.status = 'active' FOR UPDATE OF p`, [organisationId, id])).rows[0];
  if (!p) throw new NotFoundError();
  return toPayCodeDto((await c.query('UPDATE payroll.pay_codes SET category = $3 WHERE organisation_id = $1 AND id = $2 RETURNING *', [organisationId, id, category])).rows[0]);
}

const toMatchDto = (m) => ({
  id: m.id, connectionId: m.connection_id, externalId: m.external_id, externalName: m.external_name,
  employmentId: m.employment_id, matchMethod: m.match_method, matchedBy: m.matched_by, matchedAt: m.matched_at, firstSeenAt: m.first_seen_at,
  employee: m.employee_id ? { id: m.employee_id, givenName: m.given_name, familyName: m.family_name, preferredName: m.preferred_name, employeeNumber: m.employee_number } : null,
});
const MATCH_SELECT = `
  SELECT m.*, r.id AS employee_id, r.given_name, r.family_name, r.preferred_name, r.employee_number
    FROM payroll.employee_matches m
    LEFT JOIN workforce.employments e ON e.organisation_id = m.organisation_id AND e.id = m.employment_id
    LEFT JOIN workforce.employee_records r ON r.organisation_id = e.organisation_id AND r.id = e.employee_record_id`;

export async function listEmployeeMatches(c, organisationId, connectionId, { status } = {}) {
  const filter = { unmatched: 'AND m.employment_id IS NULL', matched: 'AND m.employment_id IS NOT NULL' }[status] ?? '';
  return (await c.query(`${MATCH_SELECT} WHERE m.organisation_id = $1 AND m.connection_id = $2 ${filter} ORDER BY m.employment_id IS NOT NULL, m.external_id`,
    [organisationId, connectionId])).rows.map(toMatchDto);
}

/** A person matches an external employee to an employment (or clears the match with null). */
export async function matchEmployee(c, organisationId, id, employmentId) {
  const m = (await c.query(
    `SELECT m.id FROM payroll.employee_matches m JOIN payroll.connections c ON c.organisation_id = m.organisation_id AND c.id = m.connection_id
      WHERE m.organisation_id = $1 AND m.id = $2 AND c.status = 'active' FOR UPDATE OF m`, [organisationId, id])).rows[0];
  if (!m) throw new NotFoundError();
  if (employmentId) {
    const e = (await c.query('SELECT 1 FROM workforce.employments WHERE organisation_id = $1 AND id = $2', [organisationId, employmentId])).rows[0];
    if (!e) throw new ValidationError('The request is invalid.', [{ field: 'employmentId', message: 'is not an employment of this organisation' }]);
  }
  await c.query("UPDATE payroll.employee_matches SET employment_id = $3, match_method = CASE WHEN $3::uuid IS NULL THEN NULL ELSE 'person' END WHERE organisation_id = $1 AND id = $2",
    [organisationId, id, employmentId]);
  return toMatchDto((await c.query(`${MATCH_SELECT} WHERE m.organisation_id = $1 AND m.id = $2`, [organisationId, id])).rows[0]);
}

// ------------------------------------------------------------------ pay runs

const toPayRunDto = (r) => ({
  id: r.id, connectionId: r.connection_id, connectionLabel: r.connection_label ?? undefined, externalId: r.external_id,
  periodStart: isoDate(r.period_start), periodEnd: isoDate(r.period_end), paymentDate: isoDate(r.payment_date),
  linesSyncRunId: r.lines_sync_run_id, timesheetsSyncRunId: r.timesheets_sync_run_id, createdAt: r.created_at, updatedAt: r.updated_at,
  ...(r.employees !== undefined ? { employees: Number(r.employees), total: r.total ?? '0.00', shifts: Number(r.shifts) } : {}),
});

export async function listPayRuns(c, organisationId, { connectionId } = {}) {
  const params = [organisationId];
  let where = 'p.organisation_id = $1';
  if (connectionId) { params.push(connectionId); where += ' AND p.connection_id = $2'; }
  return (await c.query(
    `SELECT p.*, c.label AS connection_label,
            (SELECT count(DISTINCT external_employee_id) FROM payroll.pay_lines l WHERE l.organisation_id = p.organisation_id AND l.pay_run_id = p.id AND l.sync_run_id = p.lines_sync_run_id) AS employees,
            (SELECT sum(amount) FROM payroll.pay_lines l WHERE l.organisation_id = p.organisation_id AND l.pay_run_id = p.id AND l.sync_run_id = p.lines_sync_run_id) AS total,
            (SELECT count(*) FROM payroll.timesheet_entries t WHERE t.organisation_id = p.organisation_id AND t.pay_run_id = p.id AND t.sync_run_id = p.timesheets_sync_run_id) AS shifts
       FROM payroll.pay_runs p JOIN payroll.connections c ON c.organisation_id = p.organisation_id AND c.id = p.connection_id
      WHERE ${where} ORDER BY p.period_start DESC, p.external_id LIMIT 200`, params)).rows.map(toPayRunDto);
}

/** The pay run's current lines and timesheet entries, with each line's pay code mapping. */
async function currentRows(c, organisationId, run) {
  const lines = run.lines_sync_run_id ? (await c.query(
    `SELECT l.*, pc.category, pc.name AS pay_code_name FROM payroll.pay_lines l
       LEFT JOIN payroll.pay_codes pc ON pc.organisation_id = l.organisation_id AND pc.connection_id = $3 AND pc.code = l.pay_code
      WHERE l.organisation_id = $1 AND l.pay_run_id = $2 AND l.sync_run_id = $4 ORDER BY l.external_employee_id, l.raw_ref`,
    [organisationId, run.id, run.connection_id, run.lines_sync_run_id])).rows : [];
  const entries = run.timesheets_sync_run_id ? (await c.query(
    `SELECT t.*, to_char(t.starts_at, 'YYYY-MM-DD"T"HH24:MI') AS start_local, to_char(t.ends_at, 'YYYY-MM-DD"T"HH24:MI') AS end_local
       FROM payroll.timesheet_entries t WHERE t.organisation_id = $1 AND t.pay_run_id = $2 AND t.sync_run_id = $3 ORDER BY t.external_employee_id, t.starts_at`,
    [organisationId, run.id, run.timesheets_sync_run_id])).rows : [];
  return { lines, entries };
}

async function loadPayRun(c, organisationId, id) {
  const run = (await c.query(
    'SELECT p.*, c.label AS connection_label FROM payroll.pay_runs p JOIN payroll.connections c ON c.organisation_id = p.organisation_id AND c.id = p.connection_id WHERE p.organisation_id = $1 AND p.id = $2',
    [organisationId, id])).rows[0];
  if (!run) throw new NotFoundError();
  return run;
}

/** Why a matched employee's pay run cannot be assessed yet (empty when it can). */
function blockersFor(run, { lines, match }) {
  const blockers = [];
  if (!match?.employment_id) blockers.push({ code: 'unmatched', text: 'This employee is not matched to an employment.' });
  const unmapped = [...new Set(lines.filter((l) => !l.category).map((l) => l.pay_code))];
  if (unmapped.length) blockers.push({ code: 'unmapped_pay_codes', text: `Pay codes not mapped yet: ${unmapped.join(', ')}.`, payCodes: unmapped });
  if (days(isoDate(run.period_start), isoDate(run.period_end)) > MAX_ASSESSMENT_DAYS) blockers.push({ code: 'period_too_long', text: `The pay run covers more than ${MAX_ASSESSMENT_DAYS} days.` });
  const byCode = new Map();
  for (const l of lines.filter((x) => x.category && x.category !== 'excluded')) byCode.set(l.pay_code, add(byCode.get(l.pay_code) ?? dec('0'), dec(l.amount)));
  const negative = [...byCode].filter(([, v]) => isNegative(v)).map(([k]) => k);
  if (negative.length) blockers.push({ code: 'negative_pay_code', text: `These pay codes total less than zero for the period: ${negative.join(', ')}.` });
  return blockers;
}

/** A pay run, per employee: match, pay by category, shifts and hours, and whether it can be assessed. */
export async function getPayRun(c, organisationId, id, { canReadCompliance = false } = {}) {
  const run = await loadPayRun(c, organisationId, id);
  const { lines, entries } = await currentRows(c, organisationId, run);
  const externals = [...new Set([...lines, ...entries].map((r) => r.external_employee_id))].sort();
  const matches = new Map((await c.query(`${MATCH_SELECT} WHERE m.organisation_id = $1 AND m.connection_id = $2 AND m.external_id = ANY($3)`,
    [organisationId, run.connection_id, externals])).rows.map((m) => [m.external_id, m]));
  const sources = (await c.query(
    'SELECT r.id, r.kind, r.started_at, w.source, w.sha256 FROM payroll.sync_runs r JOIN payroll.raw_payloads w ON w.organisation_id = r.organisation_id AND w.sync_run_id = r.id WHERE r.organisation_id = $1 AND r.id = ANY($2) ORDER BY r.started_at, w.ordinal',
    [organisationId, [run.lines_sync_run_id, run.timesheets_sync_run_id].filter(Boolean)])).rows
    .map((s) => ({ syncRunId: s.id, kind: s.kind, importedAt: s.started_at, source: s.source, sha256: s.sha256 }));
  const assessments = canReadCompliance ? (await c.query(
    "SELECT id, employment_id, overall_category, status, created_at FROM compliance.assessments WHERE organisation_id = $1 AND input->'source'->>'payRunId' = $2 ORDER BY created_at DESC",
    [organisationId, id])).rows : [];

  const employees = externals.map((externalId) => {
    const mine = lines.filter((l) => l.external_employee_id === externalId);
    const shifts = entries.filter((t) => t.external_employee_id === externalId);
    const match = matches.get(externalId) ?? null;
    const byCategory = {};
    for (const l of mine) {
      const k = l.category ?? 'unmapped';
      byCategory[k] = toFixed(add(dec(byCategory[k] ?? '0'), dec(l.amount)), 2);
    }
    const worked = shifts.reduce((n, t) => n + minutes(t.start_local, t.end_local) - (t.breaks ?? []).reduce((b, x) => b + minutes(x.start, x.end), 0), 0);
    const latest = assessments.find((a) => match?.employment_id && a.employment_id === match.employment_id && a.status === 'current');
    return {
      externalId, externalName: match?.external_name ?? null, matchId: match?.id ?? null,
      match: match ? toMatchDto(match) : null,
      lines: mine.map((l) => ({ ref: l.raw_ref, payCode: l.pay_code, payCodeName: l.pay_code_name, category: l.category, description: l.description, units: l.units, rate: l.rate, amount: l.amount })),
      total: money(mine.map((l) => l.amount)), byCategory,
      shifts: shifts.map((t) => ({ ref: t.raw_ref, start: t.start_local, end: t.end_local, breaks: t.breaks })),
      workedHours: toFixed(dec((worked / 60).toFixed(4)), 2),
      blockers: blockersFor(run, { lines: mine, match }),
      assessment: latest ? { id: latest.id, overall: latest.overall_category, createdAt: latest.created_at } : null,
    };
  });
  return { ...toPayRunDto(run), connectionLabel: run.connection_label, sources, employees };
}

/**
 * The assessment input for one employment in a pay run (ADR-0028): its
 * period, its shifts from the current timesheet entries, and its pay as one
 * item per mapped pay code (net of the period's lines). Excluded codes are
 * left out; an unmapped code stops it, never guessed. `source` records where
 * every part came from, and becomes part of the assessment's snapshot.
 */
export async function assessmentInput(c, organisationId, payRunId, employmentId) {
  const run = await loadPayRun(c, organisationId, payRunId);
  const { lines, entries } = await currentRows(c, organisationId, run);
  const matched = (await c.query('SELECT external_id FROM payroll.employee_matches WHERE organisation_id = $1 AND connection_id = $2 AND employment_id = $3',
    [organisationId, run.connection_id, employmentId])).rows.map((m) => m.external_id);
  const mine = lines.filter((l) => matched.includes(l.external_employee_id));
  const shifts = entries.filter((t) => matched.includes(t.external_employee_id));
  if (matched.length === 0 || (mine.length === 0 && shifts.length === 0)) throw new NotFoundError('This employment has nothing in this pay run.');
  const blockers = blockersFor(run, { lines: mine, match: { employment_id: employmentId } });
  if (blockers.length) throw new ConflictError(blockers.map((b) => b.text).join(' '), { blockers });

  const byCode = new Map();
  for (const l of mine.filter((x) => x.category !== 'excluded')) {
    const k = byCode.get(l.pay_code) ?? { category: l.category, name: l.pay_code_name, amount: dec('0') };
    k.amount = add(k.amount, dec(l.amount));
    byCode.set(l.pay_code, k);
  }
  const payItems = [...byCode].filter(([, v]) => !isZero(v.amount)).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([code, v]) => ({ category: v.category, amount: toFixed(v.amount, 2), description: `${code}${v.name ? ` ${v.name}` : ''}`.slice(0, 200) }));
  const hashes = (await c.query('SELECT sha256 FROM payroll.raw_payloads WHERE organisation_id = $1 AND sync_run_id = ANY($2) ORDER BY received_at, ordinal',
    [organisationId, [run.lines_sync_run_id, run.timesheets_sync_run_id].filter(Boolean)])).rows.map((r) => r.sha256);
  const mapping = Object.fromEntries([...new Set(mine.map((l) => l.pay_code))].sort().map((code) => [code, mine.find((l) => l.pay_code === code).category]));
  return {
    periodStart: isoDate(run.period_start), periodEnd: isoDate(run.period_end),
    shifts: shifts.map((t, i) => ({ id: `ts-${i + 1}`, start: t.start_local, end: t.end_local, ...(t.breaks?.length ? { breaks: t.breaks } : {}) })),
    payItems,
    source: {
      kind: 'payroll', connectionId: run.connection_id, payRunId: run.id, payRunExternalId: run.external_id,
      linesSyncRunId: run.lines_sync_run_id, timesheetsSyncRunId: run.timesheets_sync_run_id,
      externalEmployeeIds: matched, payCodeMappings: mapping,
      rawPayloadSha256: hashes, lines: mine.length, timesheetEntries: shifts.length,
    },
  };
}

