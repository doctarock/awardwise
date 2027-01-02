/**
 * Payroll connectors and capability discovery (Milestone 013, ADR-0028).
 *
 * A connector declares what it can provide (its capabilities) and how
 * (upload or API). Discovery asks the source what is actually available to
 * this connection, so a sync uses only what was discovered, and the employer
 * sees plainly what is and is not read. Every connector is read-only:
 * nothing is ever written to a payroll system.
 *
 * Discovery result, one entry per capability in CAPABILITIES:
 *   { available: boolean, how: 'upload'|'api'|null, detail: string }
 * A capability the connector does not declare is reported unavailable; a
 * probe that fails is reported unavailable with the reason, never thrown
 * past the caller, and never claimed.
 *
 * The CSV connector takes files. Provider connectors sign in to the
 * provider (ADR-0037, providers/): each is offered only once it has been
 * built and tested against the provider's current API
 * (docs/architecture/external-dependencies.md), and set up on this server.
 */
import { providerFor, providerList } from './providers/index.js';

export const CAPABILITIES = Object.freeze(['pay_runs', 'pay_lines', 'timesheets', 'employees', 'pay_codes']);

const CAPABILITY_LABELS = Object.freeze({
  pay_runs: 'Pay runs and their periods',
  pay_lines: 'Pay lines by pay code',
  timesheets: 'Timesheets (shift start and end, breaks)',
  employees: 'Employee details',
  pay_codes: 'The pay code list',
});

const csv = Object.freeze({
  provider: 'csv',
  name: 'CSV file from any payroll system',
  readOnly: true,
  connect: 'upload',
  declares: { pay_runs: 'upload', pay_lines: 'upload', timesheets: 'upload' },
  notes: {
    pay_runs: 'Each file names its pay runs by column, or by the period given with the import.',
    pay_lines: 'Upload a pay lines file (employee, pay code, amount) and map its columns.',
    timesheets: 'Upload a timesheets file (employee, start, end, break times) and map its columns.',
    employees: 'Employees are recognised from the employee identifier in each file and matched to employments.',
    pay_codes: 'Pay codes are collected from the files as they are imported.',
  },
  async discover() {
    return Object.fromEntries(Object.keys(this.declares).map((c) => [c, { available: true, detail: this.notes[c] }]));
  },
});

/**
 * The connector for a provider, if it can be used on this server: the CSV
 * connector, or a provider adapter (whose discovery needs a signed-in client).
 */
export function connectorFor(provider, config = {}) {
  if (provider === 'csv') return csv;
  return providerFor(provider, config)?.adapter ?? null;
}

/**
 * The catalogue, for the employer: every connector and provider, what each can
 * read and how, and whether it can be chosen on this server (and if not, why).
 */
export function catalogue(config = {}) {
  const entry = (c, availability = 'available', reason = null) => ({
    provider: c.provider, name: c.name, readOnly: c.readOnly, connect: c.connect, availability, reason,
    capabilities: CAPABILITIES.map((key) => ({ key, label: CAPABILITY_LABELS[key], how: c.declares[key] ?? null, detail: c.notes?.[key] ?? null })),
  });
  return [entry(csv), ...providerList(config).map((p) => entry(p, p.availability, p.reason))];
}

/**
 * Discover what a connection can actually provide.
 * @param {{ provider: string, declares: Record<string,string>, discover: (deps: object) => Promise<Record<string, { available: boolean, detail?: string }>> }} connector
 * @param {object} deps  whatever the connector needs (settings, credentials, fetch, signal)
 * @returns {Promise<{ capabilities: Record<string, { available: boolean, how: string|null, detail: string }>, error: string|null }>}
 */
export async function discoverCapabilities(connector, deps = {}) {
  let found = {};
  let error = null;
  try {
    found = (await connector.discover(deps)) ?? {};
    if (typeof found !== 'object' || Array.isArray(found)) throw new Error('discovery returned no capability map');
  } catch (err) {
    error = `Discovery failed: ${String(err?.message ?? err).slice(0, 500)}`;
    found = {};
  }
  const capabilities = {};
  for (const key of CAPABILITIES) {
    const how = connector.declares[key] ?? null;
    const f = found[key];
    if (!how) capabilities[key] = { available: false, how: null, detail: connector.notes?.[key] ?? `${connector.provider} does not provide this.` };
    else if (!f || f.available !== true) capabilities[key] = { available: false, how, detail: String(f?.detail ?? error ?? 'Not available to this connection.').slice(0, 500) };
    else capabilities[key] = { available: true, how, detail: String(f.detail ?? '').slice(0, 500) };
  }
  return { capabilities, error };
}
