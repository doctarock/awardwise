/**
 * Client for the local investigation service (Evidence Desk, ADR-0019).
 *
 * The service URL must be loopback or a private address (it receives facts
 * about employees, and the product owner decided they stay on AwardWise's own
 * infrastructure; the service itself also refuses non-local models). The
 * bearer token is read from configuration and never logged.
 */

export class ServiceUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ServiceUnavailableError';
  }
}

/** @returns {null | { submit(input): Promise<{ id, status, inputSha256 }>, get(id): Promise<object|null> }} */
export function createInvestigationClient(config, fetchImpl = fetch) {
  if (!config.INVESTIGATION_SERVICE_URL) return null;
  const base = config.INVESTIGATION_SERVICE_URL.replace(/\/+$/, '');
  const call = async (method, path, body) => {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(config.INVESTIGATION_SERVICE_TIMEOUT_MS),
        headers: { authorization: `Bearer ${config.INVESTIGATION_SERVICE_TOKEN}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new ServiceUnavailableError(`The investigation service could not be reached: ${err?.cause?.code ?? err?.name ?? 'error'}`);
    }
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };
  return {
    async submit(input) {
      const { status, json } = await call('POST', '/v1/investigations', { input });
      if (status !== 202) throw new ServiceUnavailableError(`The investigation service refused the case (HTTP ${status}): ${String(json.error ?? '').slice(0, 500)}`);
      return json;
    },
    async get(id) {
      const { status, json } = await call('GET', `/v1/investigations/${encodeURIComponent(id)}`);
      if (status === 404) return null;
      if (status !== 200) throw new ServiceUnavailableError(`The investigation service answered HTTP ${status}.`);
      return json;
    },
  };
}
