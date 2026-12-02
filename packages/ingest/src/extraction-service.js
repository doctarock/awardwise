/**
 * Staff-facing extraction service (API, awardwise_app with the staff
 * member's context). RLS limits extractions to AwardWise staff; the database
 * guard (ingest.guard_extraction) enforces the lifecycle and stamps who
 * decided what.
 */
import { ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { enqueueJob } from '#platform/jobs.js';
import { compareContent } from '#knowledgebase/compare.js';
import * as kb from '#knowledgebase/service.js';
import { EXTRACT_JOB } from './extraction.js';
import { comparableContent } from './validation.js';

export const EXTRACTION_STATUSES = ['pending', 'failed', 'quarantined', 'ready', 'rejected', 'proposed', 'auto_published'];

// Everything except the (possibly large) output, plus a summary of it.
const SELECT = `
  SELECT e.id, e.document_id, e.change_id, e.parser, e.parser_version, e.trigger, e.requested_by, e.requested_at, e.status,
         e.instrument_type, e.instrument_code, e.instrument_id, e.effective_from, e.output_sha256, e.issues, e.comparison, e.error,
         e.completed_at, e.release_note, e.released_by, e.released_at, e.rejection_note, e.rejected_by, e.rejected_at,
         e.proposed_version_id, e.proposed_by, e.proposed_at, e.auto_publication, e.requested_at::text AS cursor_ts,
         e.output -> 'version' AS output_version, e.output -> 'instrument' AS output_instrument,
         (e.output ->> 'declaredSynthetic')::boolean AS declared_synthetic,
         (SELECT jsonb_object_agg(k, jsonb_array_length(v)) FROM jsonb_each(e.output -> 'content') AS x(k, v)) AS output_counts,
         d.filename AS document_filename, d.media_type AS document_media_type, d.sha256 AS document_sha256, d.source_id
    FROM ingest.extractions e
    JOIN kb.source_documents d ON d.id = e.document_id`;

export function toExtractionDto(r) {
  const issues = r.issues ?? [];
  const count = (s) => issues.filter((i) => i.severity === s).length;
  return {
    id: r.id, documentId: r.document_id, changeId: r.change_id, parser: r.parser, parserVersion: r.parser_version,
    trigger: r.trigger, requestedBy: r.requested_by, requestedAt: r.requested_at, status: r.status,
    document: { filename: r.document_filename, mediaType: r.document_media_type, sha256: r.document_sha256, sourceId: r.source_id },
    instrument: r.instrument_type ? { type: r.instrument_type, code: r.instrument_code, id: r.instrument_id, title: r.output_instrument?.title ?? null } : null,
    effectiveFrom: r.effective_from, version: r.output_version ?? null, declaredSynthetic: r.declared_synthetic ?? null,
    counts: r.output_counts ?? null, outputSha256: r.output_sha256,
    issues, issueCounts: { error: count('error'), quarantine: count('quarantine'), warning: count('warning') },
    comparison: r.comparison, error: r.error, completedAt: r.completed_at,
    releaseNote: r.release_note, releasedBy: r.released_by, releasedAt: r.released_at,
    rejectionNote: r.rejection_note, rejectedBy: r.rejected_by, rejectedAt: r.rejected_at,
    proposedVersionId: r.proposed_version_id, proposedBy: r.proposed_by, proposedAt: r.proposed_at,
    autoPublication: r.auto_publication ?? null,
  };
}

export async function listExtractions(client, { statuses, documentId, limit, before }) {
  const params = [limit + 1];
  const where = [];
  if (statuses?.length) {
    params.push(statuses);
    where.push(`e.status = ANY($${params.length}::text[])`);
  }
  if (documentId) {
    params.push(documentId);
    where.push(`e.document_id = $${params.length}`);
  }
  if (before) {
    params.push(before.t, before.i);
    where.push(`(e.requested_at, e.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  return (await client.query(
    `${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY e.requested_at DESC, e.id DESC LIMIT $1`,
    params,
  )).rows;
}

export async function getExtraction(client, id) {
  return (await client.query(`${SELECT} WHERE e.id = $1`, [id])).rows[0] ?? null;
}

export async function getExtractionOutput(client, id) {
  const row = (await client.query('SELECT output FROM ingest.extractions WHERE id = $1', [id])).rows[0];
  if (!row) throw new NotFoundError();
  return row.output;
}

/**
 * Request an extraction of a document with a parser. A pending request for
 * the same document and parser is returned instead of adding another.
 */
export async function requestExtraction(client, { documentId, parser }) {
  const pending = (await client.query(
    "SELECT id FROM ingest.extractions WHERE document_id = $1 AND parser = $2 AND status = 'pending' ORDER BY requested_at LIMIT 1",
    [documentId, parser],
  )).rows[0];
  if (pending) return { extraction: await getExtraction(client, pending.id), created: false };
  const { rows } = await client.query(
    "INSERT INTO ingest.extractions (document_id, parser, trigger) VALUES ($1, $2, 'manual') RETURNING id",
    [documentId, parser],
  );
  const { job } = await enqueueJob(client, { type: EXTRACT_JOB, payload: { extractionId: rows[0].id }, idempotencyKey: `extraction:${rows[0].id}`, maxAttempts: 4 });
  return { extraction: await getExtraction(client, rows[0].id), created: true, jobId: job.id };
}

async function requireStatus(client, id, ...statuses) {
  const row = (await client.query('SELECT * FROM ingest.extractions WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!row) throw new NotFoundError();
  if (!statuses.includes(row.status)) {
    throw new ConflictError(`This action requires an extraction that is ${statuses.join(' or ')} (it is ${row.status}).`);
  }
  return row;
}

export async function releaseExtraction(client, id, note) {
  await requireStatus(client, id, 'quarantined');
  await client.query("UPDATE ingest.extractions SET status = 'ready', release_note = $2 WHERE id = $1", [id, note]);
  return getExtraction(client, id);
}

export async function rejectExtraction(client, id, note) {
  await requireStatus(client, id, 'quarantined', 'ready');
  await client.query("UPDATE ingest.extractions SET status = 'rejected', rejection_note = $2 WHERE id = $1", [id, note]);
  return getExtraction(client, id);
}

/** The published version currently in effect on the extraction's start date (by today's knowledge), or null. */
async function versionInEffect(client, instrumentId, date) {
  return (await client.query('SELECT * FROM kb.version_as_at($1, $2)', [instrumentId, date])).rows[0] ?? null;
}

/**
 * Create a DRAFT version from a ready extraction, with the extracted content
 * and provenance pointing at the extraction, its parser and the document.
 * The draft then follows the normal review and four-eyes publication.
 *
 * Refused when the published knowledgebase has changed since the extraction
 * was validated (the validation would no longer describe the draft).
 *
 * @param {{ versionLabel?: string, title?: string, commencementBasis?: string, publishedOn?: string|null,
 *           commencedOn?: string|null, changeSummary?: string|null }} input
 */
export async function proposeVersion(client, id, input) {
  const ex = await requireStatus(client, id, 'ready');
  const out = ex.output;
  const instrument = (await client.query(
    'SELECT * FROM kb.instruments WHERE instrument_type = $1 AND code = $2', [out.instrument.type, out.instrument.code],
  )).rows[0];
  if (!instrument) {
    throw new ConflictError(`No instrument ${out.instrument.type} ${out.instrument.code} exists. Create it in the knowledgebase first.`);
  }
  const current = await versionInEffect(client, instrument.id, out.version.effectiveFrom);
  if ((current?.id ?? null) !== (ex.comparison?.previousVersionId ?? null) || (ex.instrument_id ?? null) !== instrument.id) {
    throw new ConflictError('The published knowledgebase has changed since this extraction was validated. Request a new extraction of the document.');
  }

  const versionLabel = input.versionLabel ?? out.version.label;
  const commencementBasis = input.commencementBasis ?? out.version.commencementBasis;
  const problems = [];
  if (!versionLabel) problems.push({ field: 'versionLabel', message: 'is required (the document does not state one)' });
  if (!commencementBasis) problems.push({ field: 'commencementBasis', message: 'is required (the document does not state one)' });
  if (problems.length) throw new ValidationError('The request is invalid.', problems);

  const doc = await kb.getDocument(client, ex.document_id);
  const version = await kb.createVersion(client, instrument.id, {
    versionLabel,
    title: input.title ?? out.version.title ?? out.instrument.title ?? instrument.title,
    effectiveFrom: out.version.effectiveFrom,
    effectiveTo: out.version.effectiveTo ?? undefined,
    commencementBasis,
    publishedOn: input.publishedOn !== undefined ? input.publishedOn : out.version.publishedOn ?? undefined,
    commencedOn: input.commencedOn !== undefined ? input.commencedOn : out.version.commencedOn ?? undefined,
    sourceDocumentId: ex.document_id,
    changeSummary: input.changeSummary ?? undefined,
    provenance: {
      extraction: { id: ex.id, parser: ex.parser, parserVersion: ex.parser_version, outputSha256: ex.output_sha256, changeClass: ex.comparison?.changeClass ?? null },
      document: { id: doc.id, sha256: doc.sha256 },
    },
  });
  await kb.replaceDraftContent(client, version.id, out.content);
  await client.query("UPDATE ingest.extractions SET status = 'proposed', proposed_version_id = $2 WHERE id = $1", [id, version.id]);
  return { version, extraction: await getExtraction(client, id) };
}

/** Full structural diff between the version the extraction was validated against and the extracted content. */
export async function extractionDiff(client, id) {
  const row = (await client.query('SELECT output, comparison FROM ingest.extractions WHERE id = $1', [id])).rows[0];
  if (!row) throw new NotFoundError();
  if (!row.output) throw new ConflictError('This extraction has no output to compare.');
  const previousId = row.comparison?.previousVersionId;
  const empty = { clauses: [], definitions: [], crossReferences: [], classifications: [], payComponents: [] };
  const previous = previousId ? await kb.getVersionContent(client, previousId) : empty;
  return {
    previousVersionId: previousId ?? null,
    diff: compareContent(comparableContent(previous), comparableContent(row.output.content)),
  };
}
