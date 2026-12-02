/**
 * A local stand-in for the Evidence Desk investigation service (ADR-0019),
 * implementing its API contract (POST /v1/investigations → 202 + job id;
 * GET /v1/investigations/:id → the job). It does NOT investigate: its result
 * is a fixed, clearly labelled STUB that points at the first explanation and
 * cites every record. The real service is verified separately (BUILD_STATUS).
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export async function startInvestigationStub({ token }) {
  const jobs = new Map();
  const received = [];
  let lose = 0;
  let tamper = 0;
  const server = createServer(async (req, res) => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'token' });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.method === 'POST' && req.url === '/v1/investigations') {
      const { input } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push(input);
      const id = randomUUID();
      const records = input.evidence.records.map((r) => r.id);
      const first = input.scenario.hypotheses[0].key;
      const final = { state: 'leading', route: null, hypothesis: null, statement: null, confidence: 0.5, pointsTo: first, eliminated: [], supportedBy: records, contradictedBy: [], headline: 'STUB result (not an investigation)' };
      const result = {
        schema: 'evidence-desk.investigation-result.v1',
        case: { scenarioId: input.scenario.id, caseId: input.scenario.caseId, title: input.scenario.title, question: input.scenario.question },
        mode: { evidence: 'fixture', reasoner: 'stub', model: null },
        stages: input.scenario.stages.map((s) => ({ stage: s.id, visibleRecords: records, newlyAssessed: records, noLongerCounted: [], conclusion: final, changedFromPreviousStage: false })),
        final,
      };
      jobs.set(id, {
        id, status: 'completed', service: 'stub', inputSha256: tamper-- > 0 ? '0'.repeat(64) : createHash('sha256').update(JSON.stringify(input)).digest('hex'),
        reasoner: { reasoner: 'stub' }, result, resultSha256: createHash('sha256').update(JSON.stringify(result)).digest('hex'), trace: [{ type: 'stub' }], error: null,
      });
      return send(202, { id, status: 'queued' });
    }
    const m = /^\/v1\/investigations\/([^/]+)$/.exec(req.url);
    if (req.method === 'GET' && m) {
      if (lose > 0) { lose -= 1; return send(404, { error: 'lost' }); }
      const job = jobs.get(m[1]);
      return job ? send(200, job) : send(404, { error: 'none' });
    }
    return send(404, { error: 'route' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    received,
    jobs,
    loseNext: (n = 1) => { lose = n; },
    /** The next job reports an input hash for something else. */
    tamperNext: () => { tamper = 1; },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
