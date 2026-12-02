/**
 * Knowledgebase service. All functions run inside a transaction with the
 * caller's context (app.user_id) set; RLS decides what is visible and
 * writable, and database triggers enforce the version lifecycle.
 */
import { ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { recordEvent } from '#platform/outbox.js';
import { contentKey, sha256Hex } from '#platform/storage.js';
import { updateRow } from '#organisations/service.js';
import { assessVersion } from './content.js';
import { compareContent } from './compare.js';

// ------------------------------------------------------------------ sources

const SOURCE_COLUMNS = {
  key: 'key', name: 'name', authority: 'authority', kind: 'kind', baseUrl: 'base_url', licence: 'licence',
  termsUrl: 'terms_url', termsReviewedOn: 'terms_reviewed_on', attribution: 'attribution', isSynthetic: 'is_synthetic', notes: 'notes',
};

export function toSourceDto(r) {
  return {
    id: r.id, key: r.key, name: r.name, authority: r.authority, kind: r.kind, baseUrl: r.base_url, licence: r.licence,
    termsUrl: r.terms_url, termsReviewedOn: r.terms_reviewed_on, attribution: r.attribution, isSynthetic: r.is_synthetic,
    notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export async function listSources(client) {
  return (await client.query('SELECT * FROM kb.sources ORDER BY name, id')).rows;
}

export async function getSource(client, id) {
  return (await client.query('SELECT * FROM kb.sources WHERE id = $1', [id])).rows[0] ?? null;
}

export async function createSource(client, input) {
  const cols = Object.keys(input).filter((k) => SOURCE_COLUMNS[k] && input[k] !== undefined);
  const { rows } = await client.query(
    `INSERT INTO kb.sources (${cols.map((k) => SOURCE_COLUMNS[k]).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    cols.map((k) => input[k]),
  );
  return rows[0];
}

export async function updateSource(client, id, changes) {
  const row = await updateRow(client, 'kb.sources', SOURCE_COLUMNS, changes, 'id = $1', [id]);
  if (!row) throw new NotFoundError();
  return row;
}

// ------------------------------------------------------------------ documents

export function toDocumentDto(r) {
  return {
    id: r.id, sourceId: r.source_id, sourceUri: r.source_uri, title: r.title, filename: r.filename, mediaType: r.media_type,
    byteSize: Number(r.byte_size), sha256: r.sha256, retrievalMethod: r.retrieval_method, retrievedAt: r.retrieved_at,
    httpEtag: r.http_etag, httpLastModified: r.http_last_modified, publishedOn: r.published_on, metadata: r.metadata,
    createdBy: r.created_by, createdAt: r.created_at,
  };
}

/**
 * Preserve a source document. Idempotent: identical bytes for the same source
 * return the existing record (created: false). Bytes are stored under a
 * content-addressed key, so a stored original can never be replaced.
 */
export async function registerDocument(client, storage, input) {
  const sha256 = sha256Hex(input.buffer);
  const storageKey = contentKey(sha256);
  await storage.putObject(storageKey, input.buffer, { contentType: input.mediaType });
  const { rows } = await client.query(
    `INSERT INTO kb.source_documents
       (source_id, source_uri, title, filename, media_type, byte_size, sha256, storage_key, retrieval_method,
        http_etag, http_last_modified, published_on, metadata, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, app.current_user_id())
     ON CONFLICT (source_id, sha256) DO NOTHING
     RETURNING *`,
    [
      input.sourceId, input.sourceUri ?? null, input.title ?? null, input.filename ?? null, input.mediaType, input.buffer.length,
      sha256, storageKey, input.retrievalMethod ?? 'upload', input.httpEtag ?? null, input.httpLastModified ?? null,
      input.publishedOn ?? null, JSON.stringify(input.metadata ?? {}),
    ],
  );
  if (rows[0]) return { document: rows[0], created: true };
  const existing = await client.query('SELECT * FROM kb.source_documents WHERE source_id = $1 AND sha256 = $2', [input.sourceId, sha256]);
  return { document: existing.rows[0], created: false };
}

export async function listDocuments(client, sourceId) {
  return (await client.query('SELECT * FROM kb.source_documents WHERE source_id = $1 ORDER BY retrieved_at DESC, id', [sourceId])).rows;
}

export async function getDocument(client, id) {
  return (await client.query('SELECT * FROM kb.source_documents WHERE id = $1', [id])).rows[0] ?? null;
}

// ------------------------------------------------------------------ instruments

const INSTRUMENT_COLUMNS = { instrumentType: 'instrument_type', code: 'code', title: 'title', authority: 'authority', sourceId: 'source_id', externalIds: 'external_ids', status: 'status' };

export function toInstrumentDto(r) {
  return {
    id: r.id, instrumentType: r.instrument_type, code: r.code, title: r.title, authority: r.authority, sourceId: r.source_id,
    externalIds: r.external_ids, status: r.status, isSynthetic: r.is_synthetic ?? undefined,
    currentVersion: r.current_version_id ? { id: r.current_version_id, versionLabel: r.current_version_label, effectiveFrom: r.current_effective_from } : undefined,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/**
 * Instruments visible to the caller, with the version in effect today.
 * @param {{ type?: string, q?: string, includeSynthetic: boolean }} filters
 */
export async function listInstruments(client, { type, q, includeSynthetic }) {
  const params = [];
  const where = [];
  if (type) {
    params.push(type);
    where.push(`i.instrument_type = $${params.length}`);
  }
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(i.title ILIKE $${params.length} OR i.code ILIKE $${params.length})`);
  }
  if (!includeSynthetic) where.push('NOT s.is_synthetic');
  const { rows } = await client.query(
    `SELECT i.*, s.is_synthetic, cv.id AS current_version_id, cv.version_label AS current_version_label, cv.effective_from AS current_effective_from
       FROM kb.instruments i
       JOIN kb.sources s ON s.id = i.source_id
       LEFT JOIN LATERAL kb.version_as_at(i.id, current_date) cv ON true
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY i.instrument_type, i.code
      LIMIT 1000`,
    params,
  );
  return rows;
}

export async function getInstrument(client, id, { includeSynthetic = true } = {}) {
  const { rows } = await client.query(
    'SELECT i.*, s.is_synthetic FROM kb.instruments i JOIN kb.sources s ON s.id = i.source_id WHERE i.id = $1',
    [id],
  );
  const row = rows[0];
  if (!row || (!includeSynthetic && row.is_synthetic)) return null;
  return row;
}

export async function createInstrument(client, input) {
  const cols = Object.keys(input).filter((k) => INSTRUMENT_COLUMNS[k] && input[k] !== undefined);
  const values = cols.map((k) => (k === 'externalIds' ? JSON.stringify(input[k]) : input[k]));
  const { rows } = await client.query(
    `INSERT INTO kb.instruments (${cols.map((k) => INSTRUMENT_COLUMNS[k]).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    values,
  );
  return rows[0];
}

export async function updateInstrument(client, id, changes) {
  const c = { ...changes };
  if (c.externalIds !== undefined) c.externalIds = JSON.stringify(c.externalIds);
  const row = await updateRow(client, 'kb.instruments', INSTRUMENT_COLUMNS, c, 'id = $1', [id]);
  if (!row) throw new NotFoundError();
  return row;
}

// ------------------------------------------------------------------ versions

const VERSION_COLUMNS = {
  versionLabel: 'version_label', title: 'title', publishedOn: 'published_on', commencedOn: 'commenced_on',
  effectiveFrom: 'effective_from', effectiveTo: 'effective_to', commencementBasis: 'commencement_basis',
  sourceDocumentId: 'source_document_id', changeSummary: 'change_summary', provenance: 'provenance',
};

export function toVersionDto(r) {
  return {
    id: r.id, instrumentId: r.instrument_id, versionLabel: r.version_label, title: r.title, status: r.status,
    publishedOn: r.published_on, commencedOn: r.commenced_on, effectiveFrom: r.effective_from, effectiveTo: r.effective_to,
    commencementBasis: r.commencement_basis, sourceDocumentId: r.source_document_id,
    supersedesVersionId: r.supersedes_version_id, supersededByVersionId: r.superseded_by_version_id,
    changeSummary: r.change_summary, provenance: r.provenance, autoPublishedPolicyId: r.auto_published_policy_id ?? null,
    publishedFromExtractionId: r.published_from_extraction_id ?? null,
    reviewStatus: r.review_status ?? 'reviewed', reviewedBy: r.reviewed_by ?? null, reviewedAt: r.reviewed_at ?? null, reviewNote: r.review_note ?? null,
    createdBy: r.created_by, createdAt: r.created_at, submittedBy: r.submitted_by, submittedAt: r.submitted_at,
    publishedBy: r.published_by, publishedAt: r.published_at, supersededAt: r.superseded_at,
    withdrawnBy: r.withdrawn_by, withdrawnAt: r.withdrawn_at, withdrawnReason: r.withdrawn_reason, updatedAt: r.updated_at,
  };
}

export async function listVersions(client, instrumentId) {
  return (await client.query('SELECT * FROM kb.instrument_versions WHERE instrument_id = $1 ORDER BY effective_from DESC, created_at DESC', [instrumentId])).rows;
}

export async function getVersion(client, id, { forUpdate = false } = {}) {
  const { rows } = await client.query(`SELECT * FROM kb.instrument_versions WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] ?? null;
}

export async function createVersion(client, instrumentId, input) {
  const cols = Object.keys(input).filter((k) => VERSION_COLUMNS[k] && input[k] !== undefined);
  const values = cols.map((k) => (k === 'provenance' ? JSON.stringify(input[k]) : input[k]));
  const { rows } = await client.query(
    `INSERT INTO kb.instrument_versions (instrument_id, ${cols.map((k) => VERSION_COLUMNS[k]).join(', ')})
     VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
    [instrumentId, ...values],
  );
  return rows[0];
}

export async function updateDraftVersion(client, id, changes) {
  const c = { ...changes };
  if (c.provenance !== undefined) c.provenance = JSON.stringify(c.provenance);
  const row = await updateRow(client, 'kb.instrument_versions', VERSION_COLUMNS, c, 'id = $1', [id]);
  if (!row) throw new NotFoundError();
  return row;
}

/** All content of a version, in stable order. */
export async function getVersionContent(client, versionId) {
  const q = async (sql) => (await client.query(sql, [versionId])).rows;
  const [clauses, definitions, crossReferences, classifications, payComponents] = await Promise.all([
    q('SELECT * FROM kb.clauses WHERE instrument_version_id = $1 ORDER BY ordinal'),
    q('SELECT * FROM kb.definitions WHERE instrument_version_id = $1 ORDER BY term'),
    q('SELECT * FROM kb.cross_references WHERE instrument_version_id = $1 ORDER BY from_clause_key, id'),
    q('SELECT * FROM kb.classifications WHERE instrument_version_id = $1 ORDER BY level_ordinal NULLS LAST, classification_key'),
    q('SELECT * FROM kb.pay_components WHERE instrument_version_id = $1 ORDER BY kind, classification_key NULLS FIRST, component_key, effective_from NULLS FIRST'),
  ]);
  return { clauses, definitions, crossReferences, classifications, payComponents };
}

/**
 * Replace all content of a draft version in one transaction.
 * The database guard rejects this for any version that is not a draft.
 */
export async function replaceDraftContent(client, versionId, content) {
  for (const t of ['pay_components', 'cross_references', 'definitions', 'classifications', 'clauses']) {
    await client.query(`DELETE FROM kb.${t} WHERE instrument_version_id = $1`, [versionId]);
  }
  const insert = (table, columns, types, rows) => {
    if (rows.length === 0) return null;
    return client.query(
      `INSERT INTO kb.${table} (instrument_version_id, ${columns.join(', ')})
       SELECT $1, ${columns.map((c) => `x.${c}`).join(', ')}
         FROM jsonb_to_recordset($2::jsonb) AS x(${columns.map((c, i) => `${c} ${types[i]}`).join(', ')})`,
      [versionId, JSON.stringify(rows)],
    );
  };
  await insert('clauses', ['clause_key', 'parent_key', 'ordinal', 'heading', 'body', 'text_status', 'source_location'],
    ['text', 'text', 'integer', 'text', 'text', 'text', 'text'], content.clauses);
  await insert('definitions', ['term', 'definition', 'clause_key'], ['text', 'text', 'text'], content.definitions);
  await insert('cross_references', ['from_clause_key', 'to_clause_key', 'to_instrument_id', 'reference_text'],
    ['text', 'text', 'uuid', 'text'], content.crossReferences);
  await insert('classifications', ['classification_key', 'title', 'stream', 'level_ordinal', 'description', 'clause_key', 'external_ids'],
    ['text', 'text', 'text', 'integer', 'text', 'text', 'jsonb'], content.classifications);
  await insert('pay_components',
    ['component_key', 'kind', 'name', 'classification_key', 'employment_types', 'rate_basis', 'amount', 'percentage',
      'conditions', 'conditions_text', 'effective_from', 'effective_to', 'clause_key', 'source_document_id', 'external_ids'],
    ['text', 'text', 'text', 'text', 'text[]', 'text', 'numeric', 'numeric', 'jsonb', 'text', 'date', 'date', 'text', 'uuid', 'jsonb'],
    content.payComponents);
  // Surface deferred foreign-key problems (e.g. unknown source document) now rather than at COMMIT.
  await client.query('SET CONSTRAINTS ALL IMMEDIATE');
  return getVersionContent(client, versionId);
}

/** Validation report for a version (errors block submission and publication). */
export async function validateVersion(client, version, { allowSynthetic }) {
  const content = await getVersionContent(client, version.id);
  const { rows } = await client.query(
    'SELECT s.is_synthetic FROM kb.instruments i JOIN kb.sources s ON s.id = i.source_id WHERE i.id = $1',
    [version.instrument_id],
  );
  return assessVersion(version, content, { syntheticSource: rows[0]?.is_synthetic, allowSynthetic });
}

function requireStatus(version, ...statuses) {
  if (!version) throw new NotFoundError();
  if (!statuses.includes(version.status)) {
    throw new ConflictError(`This action requires a version that is ${statuses.join(' or ')} (it is ${version.status}).`);
  }
}

export async function submitVersion(client, id, opts) {
  const version = await getVersion(client, id, { forUpdate: true });
  requireStatus(version, 'draft');
  const report = await validateVersion(client, version, opts);
  if (report.errors.length) throw new ConflictError('The version has validation errors.', report);
  const { rows } = await client.query("UPDATE kb.instrument_versions SET status = 'in_review' WHERE id = $1 RETURNING *", [id]);
  return { version: rows[0], report };
}

export async function returnToDraft(client, id) {
  const version = await getVersion(client, id, { forUpdate: true });
  requireStatus(version, 'in_review');
  const { rows } = await client.query("UPDATE kb.instrument_versions SET status = 'draft' WHERE id = $1 RETURNING *", [id]);
  return rows[0];
}

/**
 * Publish a reviewed version. The version currently in effect on the new
 * version's start date is superseded (its end date set to that start date)
 * in the same transaction. Publications for one instrument are serialised by
 * locking the instrument row.
 */
export async function publishVersion(client, id, opts) {
  const version = await getVersion(client, id);
  if (!version) throw new NotFoundError();
  await client.query('SELECT id FROM kb.instruments WHERE id = $1 FOR UPDATE', [version.instrument_id]);
  const locked = await getVersion(client, id, { forUpdate: true });
  requireStatus(locked, 'in_review');
  const report = await validateVersion(client, locked, opts);
  if (report.errors.length) throw new ConflictError('The version has validation errors.', report);

  const { rows: current } = await client.query(
    `SELECT * FROM kb.instrument_versions
      WHERE instrument_id = $1 AND status = 'published'
        AND effective_from <= $2 AND (effective_to IS NULL OR effective_to > $2)
      FOR UPDATE`,
    [locked.instrument_id, locked.effective_from],
  );
  const previous = current[0];
  if (previous) {
    if (previous.effective_from === locked.effective_from) {
      throw new ConflictError('A published version already takes effect on this date. Withdraw it first, or choose a different effective date.');
    }
    if (previous.effective_to !== null) {
      throw new ConflictError('The version in effect on this date already has a fixed end date; the new version would overlap it.');
    }
    await client.query(
      `UPDATE kb.instrument_versions
          SET status = 'superseded', effective_to = $2, superseded_at = now(), superseded_by_version_id = $3
        WHERE id = $1`,
      [previous.id, locked.effective_from, locked.id],
    );
  }
  const { rows } = await client.query(
    "UPDATE kb.instrument_versions SET status = 'published', supersedes_version_id = $2 WHERE id = $1 RETURNING *",
    [locked.id, previous?.id ?? null],
  );
  // Investigations (ADR-0019) and other subscribers learn of the publication.
  await recordEvent(client, {
    aggregateType: 'kb_version', aggregateId: locked.id, eventType: 'kb.version_published',
    payload: { versionId: locked.id, instrumentId: locked.instrument_id, effectiveFrom: locked.effective_from },
  });
  return { version: rows[0], superseded: previous?.id ?? null, report };
}

/** Withdraw a version (abandon a draft, or retract a published version). Terminal. */
export async function withdrawVersion(client, id, reason) {
  const version = await getVersion(client, id, { forUpdate: true });
  requireStatus(version, 'draft', 'in_review', 'published', 'superseded');
  const { rows } = await client.query(
    "UPDATE kb.instrument_versions SET status = 'withdrawn', withdrawn_reason = $2 WHERE id = $1 RETURNING *",
    [id, reason],
  );
  const notes = [];
  if (version.supersedes_version_id && ['published', 'superseded'].includes(version.status)) {
    notes.push('The version this one superseded keeps its end date. Publish a replacement covering the same period.');
  }
  return { version: rows[0], notes };
}

/**
 * Review a version that was published automatically without review (ADR-0022).
 * The content does not change: the review records who checked it, and fills
 * in the commencement basis when the source did not state one. The database
 * guard allows nothing else on a published version.
 */
export async function reviewVersion(client, id, { note = null, commencementBasis } = {}) {
  const version = await getVersion(client, id, { forUpdate: true });
  requireStatus(version, 'published', 'superseded');
  if (version.review_status !== 'unreviewed') throw new ConflictError('The version has already been reviewed.');
  if (version.commencement_basis && commencementBasis && commencementBasis !== version.commencement_basis) {
    throw new ConflictError('The source states the commencement basis; a review cannot change it.');
  }
  const basis = version.commencement_basis ?? commencementBasis;
  if (!basis) {
    throw new ValidationError('The request is invalid.', [{ field: 'commencementBasis', message: 'is required: the source does not state one, so the reviewer must (check the award text)' }]);
  }
  const { rows } = await client.query(
    "UPDATE kb.instrument_versions SET review_status = 'reviewed', review_note = $2, commencement_basis = $3 WHERE id = $1 RETURNING *",
    [id, note, basis],
  );
  return rows[0];
}

// ------------------------------------------------------------------ queries

/**
 * 'reviewed' or 'unreviewed' (ADR-0022), read at the time of asking so a
 * result shows the version's current status, never a stale copy. NULL when
 * the version is not visible to the caller.
 */
export async function reviewStatusOf(client, versionId) {
  if (!versionId) return null;
  return (await client.query('SELECT review_status FROM kb.instrument_versions WHERE id = $1', [versionId])).rows[0]?.review_status ?? null;
}

/** The version in effect on `date`, as known at `knownAt`, with its content. */
export async function versionAsAt(client, instrumentId, date, knownAt) {
  const { rows } = await client.query('SELECT * FROM kb.version_as_at($1, $2, coalesce($3::timestamptz, now()))', [instrumentId, date, knownAt ?? null]);
  return rows[0] ?? null;
}

export async function compareVersions(client, fromId, toId) {
  const [from, to] = await Promise.all([getVersion(client, fromId), getVersion(client, toId)]);
  if (!from || !to) throw new NotFoundError();
  if (from.instrument_id !== to.instrument_id) throw new ValidationError('Both versions must belong to the same instrument.');
  const [a, b] = await Promise.all([getVersionContent(client, fromId), getVersionContent(client, toId)]);
  return { from, to, diff: compareContent(a, b) };
}
