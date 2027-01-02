/**
 * The stand-in provider (ADR-0037): a small payroll API that AwardWise's own
 * tests and local development run, to exercise signing in, tokens and syncing
 * end to end. It is never offered in production.
 *
 * Its API, which a real provider's adapter replaces with that provider's own:
 *   GET  /oauth/authorize   (the person signs in and is sent back with ?code&state)
 *   POST /oauth/token       authorization_code with PKCE, or refresh_token
 *   GET  /api/organisation  { id, name }
 *   GET  /api/pay-runs      { payRuns: [{ id, periodStart, periodEnd, paymentDate, updatedAt }] }
 *   GET  /api/pay-runs/:id  { payRun, lines: [...], timesheets: [...] }
 */

const s = (v, max = 200) => (typeof v === 'string' && v.length <= max ? v : null);

export const standIn = Object.freeze({
  provider: 'stand_in',
  name: 'Stand-in payroll (development and tests only)',
  readOnly: true,
  connect: 'sign_in',
  declares: { pay_runs: 'api', pay_lines: 'api', timesheets: 'api', employees: 'api', pay_codes: 'api' },
  notes: {
    pay_runs: 'Pay runs and their periods are read from the provider.',
    pay_lines: 'Pay lines are read for each pay run.',
    timesheets: 'Timesheets are read for each pay run.',
    employees: 'Employees are recognised from each pay run and matched to employments.',
    pay_codes: 'Pay codes are collected from the pay lines.',
  },

  /** Its addresses and client, from the server's settings; null if it is not set up. */
  endpoints(config) {
    if (!config.PAYROLL_STAND_IN_URL || config.NODE_ENV === 'production') return null;
    const base = config.PAYROLL_STAND_IN_URL.replace(/\/$/, '');
    return {
      authorizeUrl: `${base}/oauth/authorize`, tokenUrl: `${base}/oauth/token`, apiBase: base,
      clientId: config.PAYROLL_STAND_IN_CLIENT_ID, clientSecret: config.PAYROLL_STAND_IN_CLIENT_SECRET,
      scopes: ['payroll.read'], allowLoopbackHttp: true,
    };
  },

  async tenant(api) {
    const { json } = await api.getJson('/api/organisation');
    return { id: s(json?.id), name: s(json?.name) };
  },

  async discover(api) {
    await api.getJson('/api/pay-runs');
    return Object.fromEntries(Object.keys(this.declares).map((c) => [c, { available: true, detail: this.notes[c] }]));
  },

  /** @returns {Promise<{ externalId, periodStart, periodEnd, paymentDate, updatedAt }[]>} */
  async listPayRuns(api) {
    const { json } = await api.getJson('/api/pay-runs');
    if (!Array.isArray(json?.payRuns)) throw new Error('the pay run list has no payRuns');
    return json.payRuns.map((r) => ({ externalId: s(r.id), periodStart: s(r.periodStart, 20), periodEnd: s(r.periodEnd, 20), paymentDate: s(r.paymentDate, 20), updatedAt: s(r.updatedAt, 40) }));
  },

  /** The lines and shifts of one pay run, each naming the payload and record it came from. */
  async readPayRun(api, payRun) {
    const { json, ordinal } = await api.getJson(`/api/pay-runs/${encodeURIComponent(payRun.externalId)}`);
    const lines = (Array.isArray(json?.lines) ? json.lines : []).map((l) => ({
      payload: ordinal, ref: `line ${s(l.id, 80) ?? '?'}`,
      employeeId: s(l.employeeId, 100), employeeName: s(l.employeeName), payCode: s(l.payCode, 100), payCodeName: s(l.payCodeName), description: s(l.description),
      units: l.units ?? null, rate: l.rate ?? null, amount: l.amount ?? null,
    }));
    const timesheets = (Array.isArray(json?.timesheets) ? json.timesheets : []).map((t) => ({
      payload: ordinal, ref: `timesheet ${s(t.id, 80) ?? '?'}`,
      employeeId: s(t.employeeId, 100), employeeName: s(t.employeeName), start: s(t.start, 30), end: s(t.end, 30),
      breaks: Array.isArray(t.breaks) ? t.breaks.map((b) => ({ start: s(b?.start, 30), end: s(b?.end, 30) })) : [],
    }));
    return { lines, timesheets };
  },
});
