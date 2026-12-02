/**
 * Extraction jobs (worker, as the ingest system actor — ADR-0010).
 *
 *   ingest.extract          run one pending extraction (requested by staff)
 *   ingest.extract_change   on `ingest.change_detected`: if the feed names a
 *                           parser, create the extraction for the new document
 *                           and run it
 *
 * One extraction:
 *   1. (tx) Load the pending extraction, its document and source.
 *   2. Read the preserved bytes, verify their SHA-256, parse, normalise.
 *      No transaction is held during this.
 *   3. (tx) Load the published context (instrument, version in effect,
 *      latest published version), assess, and record the result once.
 *
 * Failures that are properties of the document or parser (unreadable format,
 * invalid content, missing or corrupt stored bytes) are recorded as a failed
 * extraction and are not retried. Infrastructure failures (database, storage
 * I/O) throw, so the job queue retries them.
 */
import { NotFoundError } from '#platform/errors.js';
import { PermanentJobError } from '#platform/jobs.js';
import { recordEvent } from '#platform/outbox.js';
import { sha256Hex } from '#platform/storage.js';
import { getVersionContent } from '#knowledgebase/service.js';
import { getParser, ParseError } from './parsers/index.js';
import { readObject, withIngestRole } from './runner.js';
import { assessExtraction, buildOutput, capIssues, contentIssues, outputHash } from './validation.js';

export const EXTRACT_JOB = 'ingest.extract';
export const EXTRACT_CHANGE_JOB = 'ingest.extract_change';
export const EXTRACTION_COMPLETED_EVENT = 'ingest.extraction_completed';

const failed = (code, message, problems = [], parserVersion = null) => ({
  status: 'failed',
  parserVersion,
  issues: capIssues([
    { code, severity: 'error', message },
    ...problems.map((p) => ({ code, severity: 'error', message: p.message, ...(p.field ? { field: p.field } : {}) })),
  ]),
  comparison: {},
});

async function loadPending(pool, extractionId) {
  return withIngestRole(pool, async (c) => {
    const ex = (await c.query('SELECT * FROM ingest.extractions WHERE id = $1', [extractionId])).rows[0];
    if (!ex) throw new PermanentJobError('The extraction does not exist.');
    if (ex.status !== 'pending') return { done: ex };
    const doc = (await c.query('SELECT * FROM kb.source_documents WHERE id = $1', [ex.document_id])).rows[0];
    if (!doc) throw new PermanentJobError('The document of the extraction is not readable.');
    const source = (await c.query('SELECT * FROM kb.sources WHERE id = $1', [doc.source_id])).rows[0];
    return { ex, doc, source };
  });
}

/** Read, verify and parse. Returns either { output, parserVersion } or a failed result. */
async function parseDocument({ ex, doc, storage, log }) {
  const parser = getParser(ex.parser);
  if (!parser) return failed('parser_unknown', `No parser named ${ex.parser} is available in this version of AwardWise.`);
  if (!parser.mediaTypes.includes(doc.media_type)) {
    return failed('media_type_unsupported', `Parser ${parser.name} reads ${parser.mediaTypes.join(', ')}, not ${doc.media_type}.`, [], parser.version);
  }
  let bytes;
  try {
    bytes = await readObject(storage, doc.storage_key);
  } catch (err) {
    if (err instanceof NotFoundError) return failed('document_missing', 'The preserved document is missing from object storage.', [], parser.version);
    throw err;
  }
  if (sha256Hex(bytes) !== doc.sha256) {
    return failed('document_corrupt', 'The stored bytes do not match the SHA-256 recorded when the document was preserved.', [], parser.version);
  }
  let parsed;
  try {
    parsed = parser.parse(bytes, { mediaType: doc.media_type });
  } catch (err) {
    if (err instanceof ParseError) return failed('parse_failed', err.message, err.problems, parser.version);
    log.error('parser failed unexpectedly', { parser: parser.name, parserVersion: parser.version, extractionId: ex.id, err: { name: err?.name, message: err?.message } });
    return failed('parser_error', 'The parser failed unexpectedly. The failure has been logged for investigation.', [], parser.version);
  }
  try {
    return { output: buildOutput(parsed), parserVersion: parser.version };
  } catch (err) {
    return { status: 'failed', parserVersion: parser.version, issues: capIssues(contentIssues(err)), comparison: {}, parsed };
  }
}

/** Published context for validation. RLS limits the ingest role to published material. */
async function loadContext(c, output) {
  const instrument = (await c.query(
    'SELECT * FROM kb.instruments WHERE instrument_type = $1 AND code = $2',
    [output.instrument.type, output.instrument.code],
  )).rows[0] ?? null;
  if (!instrument) return { instrument: null, previous: null, latestPublished: null };
  const inEffect = (await c.query('SELECT * FROM kb.version_as_at($1, $2)', [instrument.id, output.version.effectiveFrom])).rows[0] ?? null;
  const latestPublished = (await c.query(
    `SELECT id, version_label, effective_from FROM kb.instrument_versions
      WHERE instrument_id = $1 AND status IN ('published', 'superseded')
      ORDER BY effective_from DESC LIMIT 1`,
    [instrument.id],
  )).rows[0] ?? null;
  const previous = inEffect ? { version: inEffect, content: await getVersionContent(c, inEffect.id) } : null;
  return { instrument, previous, latestPublished };
}

/**
 * @param {{ pool: import('pg').Pool, storage: object, config: object, log: object, extractionId: string }} deps
 */
export async function runExtraction({ pool, storage, config, log, extractionId }) {
  const loaded = await loadPending(pool, extractionId);
  if (loaded.done) return { extractionId, status: loaded.done.status, repeated: true };
  const { ex, doc, source } = loaded;
  const parsed = await parseDocument({ ex, doc, storage, log });

  const recorded = await withIngestRole(pool, async (c) => {
    const current = (await c.query('SELECT status FROM ingest.extractions WHERE id = $1 FOR UPDATE', [ex.id])).rows[0];
    if (current.status !== 'pending') return { extractionId, status: current.status, repeated: true };

    let result = parsed;
    let instrumentId = null;
    if (parsed.output) {
      const context = await loadContext(c, parsed.output);
      instrumentId = context.instrument?.id ?? null;
      result = {
        ...assessExtraction({
          output: parsed.output, source, allowSynthetic: config.KB_ALLOW_SYNTHETIC,
          rateReviewPercent: config.INGEST_RATE_REVIEW_PERCENT, ...context,
        }),
        output: parsed.output,
        parserVersion: parsed.parserVersion,
      };
    }
    const identity = parsed.output ?? parsed.parsed ?? null;
    const firstError = result.issues.find((i) => i.severity === 'error');
    await c.query(
      `UPDATE ingest.extractions
          SET status = $2, parser_version = $3, instrument_type = $4, instrument_code = $5, instrument_id = $6, effective_from = $7,
              output = $8::jsonb, output_sha256 = $9, issues = $10::jsonb, comparison = $11::jsonb, error = $12
        WHERE id = $1`,
      [
        ex.id, result.status, result.parserVersion ?? null,
        identity?.instrument?.type ?? null, identity?.instrument?.code ?? null, instrumentId, identity?.version?.effectiveFrom ?? null,
        result.output ? JSON.stringify(result.output) : null, result.output ? outputHash(result.output) : null,
        JSON.stringify(result.issues), JSON.stringify(result.comparison ?? {}), firstError ? firstError.message.slice(0, 2000) : null,
      ],
    );
    await recordEvent(c, {
      aggregateType: 'ingest_extraction', aggregateId: ex.id, eventType: EXTRACTION_COMPLETED_EVENT,
      payload: { extractionId: ex.id, documentId: doc.id, status: result.status, changeClass: result.comparison?.changeClass ?? null },
    });
    log.info('extraction completed', { extractionId: ex.id, status: result.status, issues: result.issues.length });
    return { extractionId: ex.id, status: result.status, changeClass: result.comparison?.changeClass ?? null };
  });
  if (!['ready', 'quarantined'].includes(recorded.status)) return recorded;
  const autoPublication = await autoPublish(pool, ex.id, config, log);
  return { ...recorded, autoPublication };
}

/**
 * Offer a ready or quarantined extraction to kb.auto_publish (ADR-0012,
 * ADR-0022). The database function decides and re-checks every condition
 * itself: under an active co-signed policy a qualifying rate-only increase is
 * published as reviewed; otherwise an automatically retrieved document is
 * published UNREVIEWED (creating the instrument if needed); a staff upload is
 * left for people. The decision is recorded on the extraction and returned.
 */
export async function autoPublish(pool, extractionId, config, log) {
  const decision = await withIngestRole(pool, async (c) => (await c.query(
    'SELECT kb.auto_publish($1, $2) AS decision', [extractionId, config.KB_ALLOW_SYNTHETIC],
  )).rows[0].decision);
  if (decision.outcome === 'published') log.info('version published automatically', { extractionId, ...decision });
  else if (decision.outcome === 'published_unreviewed') log.info('version published automatically, unreviewed', { extractionId, ...decision });
  else if (decision.outcome === 'not_eligible') log.info('extraction not eligible for automatic publication', { extractionId, reasons: decision.reasons });
  return decision;
}

export function createExtractHandler({ storage, config }) {
  return ({ job, pool, log }) => {
    const { extractionId } = job.payload ?? {};
    if (!extractionId) throw new PermanentJobError('The job has no extraction.');
    return runExtraction({ pool, storage, config, log, extractionId });
  };
}

/** Subscriber to `ingest.change_detected`: extract the new document with the feed's parser, if it has one. */
export function createExtractChangeHandler({ storage, config }) {
  return async ({ job, pool, log }) => {
    const changeId = job.payload?.aggregateId;
    const extractionId = await withIngestRole(pool, async (c) => {
      const row = (await c.query(
        'SELECT ch.id, ch.new_document_id, f.parser FROM ingest.changes ch JOIN ingest.feeds f ON f.id = ch.feed_id WHERE ch.id = $1',
        [changeId],
      )).rows[0];
      if (!row) throw new PermanentJobError('The change does not exist.');
      if (!row.parser) return null;
      const inserted = await c.query(
        `INSERT INTO ingest.extractions (document_id, change_id, parser, trigger) VALUES ($1, $2, $3, 'change')
         ON CONFLICT (change_id, parser) WHERE change_id IS NOT NULL DO NOTHING RETURNING id`,
        [row.new_document_id, row.id, row.parser],
      );
      if (inserted.rows[0]) return inserted.rows[0].id;
      return (await c.query('SELECT id FROM ingest.extractions WHERE change_id = $1 AND parser = $2', [row.id, row.parser])).rows[0].id;
    });
    if (!extractionId) return { skipped: 'The feed has no parser.' };
    return runExtraction({ pool, storage, config, log, extractionId });
  };
}
