/**
 * The payroll providers an employer can choose from (ADR-0037).
 *
 * Every provider is listed, so the choice is visible, but one can be used
 * only when:
 *   * its adapter is built and has been tested against the provider's current
 *     API (docs/architecture/external-dependencies.md); and
 *   * this server has registered an API client with it (its settings).
 * Until then it is shown with the reason it cannot be chosen yet.
 *
 * Every provider is read-only: data comes in, nothing is written back.
 */
import { standIn } from './stand-in.js';

/** Built adapters, by provider key. */
const ADAPTERS = new Map([[standIn.provider, standIn]]);

/** Providers employers have asked for, not built yet: each needs testing against the provider itself. */
const PLANNED = Object.freeze([
  { provider: 'employment_hero', name: 'Employment Hero Payroll' },
  { provider: 'xero', name: 'Xero Payroll (Australia)' },
  { provider: 'myob', name: 'MYOB Business' },
  { provider: 'deputy', name: 'Deputy (timesheets)' },
]);

const NOT_BUILT = 'Not available yet. AwardWise offers a provider only after testing it against the provider\'s live system.';
const NOT_SET_UP = 'Not set up on this server: the provider\'s API client has not been registered.';

/** The adapter for a provider, and its endpoints, if it can be used on this server. */
export function providerFor(provider, config) {
  const adapter = ADAPTERS.get(provider);
  if (!adapter) return null;
  const endpoints = adapter.endpoints(config);
  return endpoints ? { adapter, endpoints } : null;
}

export const isProvider = (provider) => ADAPTERS.has(provider) || PLANNED.some((p) => p.provider === provider);

/**
 * Providers for the employer's list, in order: built and set up first.
 * @returns {{ provider, name, readOnly, connect, availability: 'available'|'not_set_up'|'not_built', reason: string|null, declares: object, notes: object }[]}
 */
export function providerList(config) {
  const built = [...ADAPTERS.values()]
    .filter((a) => a.provider !== 'stand_in' || a.endpoints(config))
    .map((a) => {
      const ready = Boolean(a.endpoints(config));
      return { provider: a.provider, name: a.name, readOnly: true, connect: a.connect, availability: ready ? 'available' : 'not_set_up', reason: ready ? null : NOT_SET_UP, declares: a.declares, notes: a.notes };
    });
  const planned = PLANNED.filter((p) => !ADAPTERS.has(p.provider))
    .map((p) => ({ ...p, readOnly: true, connect: 'sign_in', availability: 'not_built', reason: NOT_BUILT, declares: {}, notes: {} }));
  return [...built, ...planned];
}
