/**
 * Knowledgebase routes.
 *
 *   /api/v1/instruments…, /api/v1/instrument-versions…, /api/v1/source-documents…
 *     Any signed-in user. Only published (and superseded/withdrawn-after-
 *     publication) material is visible, enforced by RLS. Synthetic fixtures are
 *     hidden unless KB_ALLOW_SYNTHETIC=true.
 *
 *   /api/v1/admin/…
 *     AwardWise staff (identity.platform_admins). Drafts, uploads, the
 *     review and publication workflow.
 */
import { NotFoundError, UnsupportedMediaTypeError, ValidationError } from '#platform/errors.js';
import { created, ok } from '#platform/http/responses.js';
import { isJsonContentType } from '#platform/http/body.js';
import { pageResult, parsePagination } from '#platform/http/pagination.js';
import { isUuid, isValidDate, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { COMMENCEMENT_BASES, INSTRUMENT_CODE, INSTRUMENT_TYPES, normaliseContent } from '#knowledgebase/content.js';
import { checkDocumentBytes, DOCUMENT_TYPES, parseMediaType } from '#knowledgebase/documents.js';
import { PLATFORM_PERMISSIONS as PP } from '#knowledgebase/platform-roles.js';
import * as kb from '#knowledgebase/service.js';
import * as policies from '#knowledgebase/policies.js';
import { compareDecimal } from '#ingest/decimal.js';


const SOURCE_SHAPE = {
  key: { type: 'string', required: true, max: 63, pattern: /^[a-z0-9][a-z0-9_-]{1,62}$/, patternMessage: 'must be lower-case letters, digits, - or _' },
  name: { type: 'string', required: true, max: 200 },
  authority: { type: 'string', required: true, max: 200 },
  kind: { type: 'enum', values: ['api', 'website', 'document', 'manual'], required: true },
  baseUrl: { type: 'string', nullable: true, max: 1000, pattern: /^https?:\/\//, patternMessage: 'must be an http(s) URL' },
  licence: { type: 'string', nullable: true, max: 500 },
  termsUrl: { type: 'string', nullable: true, max: 1000, pattern: /^https?:\/\//, patternMessage: 'must be an http(s) URL' },
  termsReviewedOn: { type: 'date', nullable: true },
  attribution: { type: 'string', nullable: true, max: 1000 },
  isSynthetic: { type: 'boolean' },
  notes: { type: 'string', nullable: true, max: 5000 },
};
const INSTRUMENT_SHAPE = {
  instrumentType: { type: 'enum', values: INSTRUMENT_TYPES, required: true },
  code: { type: 'string', required: true, max: 64, pattern: INSTRUMENT_CODE },
  title: { type: 'string', required: true, max: 500 },
  authority: { type: 'string', required: true, max: 200 },
  sourceId: { type: 'uuid', required: true },
  status: { type: 'enum', values: ['active', 'revoked'] },
};
const VERSION_SHAPE = {
  versionLabel: { type: 'string', required: true, max: 200 },
  title: { type: 'string', required: true, max: 500 },
  publishedOn: { type: 'date', nullable: true },
  commencedOn: { type: 'date', nullable: true },
  effectiveFrom: { type: 'date', required: true },
  effectiveTo: { type: 'date', nullable: true },
  commencementBasis: { type: 'enum', values: COMMENCEMENT_BASES },
  sourceDocumentId: { type: 'uuid', required: true },
  changeSummary: { type: 'string', nullable: true, max: 5000 },
};

const POLICY_SHAPE = {
  instrumentId: { type: 'uuid', required: true },
  feedId: { type: 'uuid', required: true },
  maxIncreasePercent: { type: 'string', required: true, max: 6, pattern: /^\d{1,3}(\.\d{1,2})?$/, patternMessage: 'must be a decimal string with up to 2 decimal places, e.g. "5" or "4.5"' },
  validFrom: { type: 'date', required: true },
  expiresOn: { type: 'date', required: true },
  rationale: { type: 'string', required: true, max: 2000 },
};

const daysBetween = (a, b) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};

function audit(ctx, action, targetType, targetId, details) {
  return recordAuditEvent(ctx.db, { action, actorUserId: ctx.user.id, targetType, targetId, requestId: ctx.requestId, ip: ctx.ip, details });
}

function checkDateRange(input) {
  if (input.effectiveFrom && input.effectiveTo && input.effectiveTo <= input.effectiveFrom) {
    throw new ValidationError('The request is invalid.', [{ field: 'effectiveTo', message: 'must be after effectiveFrom' }]);
  }
}

/** Validate optional `externalIds` / `provenance` objects (shallow, string/number values). */
function plainObject(field, value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('The request is invalid.', [{ field, message: 'must be an object' }]);
  }
  if (JSON.stringify(value).length > 10000) throw new ValidationError('The request is invalid.', [{ field, message: 'is too large' }]);
  return value;
}

function withObjects(raw, shape, fields, opts) {
  const extracted = {};
  const rest = { ...raw };
  for (const f of fields) {
    if (Object.hasOwn(rest, f)) {
      extracted[f] = plainObject(f, rest[f]);
      delete rest[f];
    }
  }
  const input = Object.keys(rest).length || !opts?.partial ? validate(rest, shape, opts) : {};
  if (opts?.partial && Object.keys(input).length + Object.keys(extracted).length === 0) {
    throw new ValidationError('The request is invalid.', [{ field: null, message: 'at least one field must be provided' }]);
  }
  return { ...input, ...extracted };
}

async function versionWithContent(ctx, version) {
  const content = await kb.getVersionContent(ctx.db, version.id);
  return {
    ...kb.toVersionDto(version),
    content: {
      clauses: content.clauses.map((c) => ({ key: c.clause_key, parentKey: c.parent_key, ordinal: c.ordinal, heading: c.heading, body: c.body, textStatus: c.text_status, sourceLocation: c.source_location, contentHash: c.content_hash })),
      definitions: content.definitions.map((d) => ({ term: d.term, definition: d.definition, clauseKey: d.clause_key })),
      crossReferences: content.crossReferences.map((x) => ({ fromClauseKey: x.from_clause_key, toClauseKey: x.to_clause_key, toInstrumentId: x.to_instrument_id, referenceText: x.reference_text })),
      classifications: content.classifications.map((c) => ({ key: c.classification_key, title: c.title, stream: c.stream, levelOrdinal: c.level_ordinal, description: c.description, clauseKey: c.clause_key, externalIds: c.external_ids })),
      payComponents: content.payComponents.map((p) => ({
        key: p.component_key, kind: p.kind, name: p.name, classificationKey: p.classification_key, employmentTypes: p.employment_types,
        rateBasis: p.rate_basis, amount: p.amount, percentage: p.percentage, conditions: p.conditions, conditionsText: p.conditions_text,
        effectiveFrom: p.effective_from, effectiveTo: p.effective_to, clauseKey: p.clause_key, sourceDocumentId: p.source_document_id, externalIds: p.external_ids,
      })),
    },
  };
}

/** Load an instrument visible to a regular user (hiding synthetic fixtures where required). */
async function userInstrument(ctx, instrumentId) {
  const inst = await kb.getInstrument(ctx.db, id(instrumentId), { includeSynthetic: ctx.config.KB_ALLOW_SYNTHETIC });
  if (!inst) throw new NotFoundError();
  return inst;
}

async function userVersion(ctx, versionId) {
  const version = await kb.getVersion(ctx.db, id(versionId));
  if (!version) throw new NotFoundError();
  await userInstrument(ctx, version.instrument_id);
  return version;
}

async function readJsonBody(ctx, limit) {
  if (!isJsonContentType(ctx.req.headers['content-type'])) throw new UnsupportedMediaTypeError();
  const raw = await ctx.rawBody(limit);
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ValidationError('The request body is not valid JSON.');
  }
}

function decodeHeader(value, max = 1000) {
  if (value === undefined) return null;
  let v;
  try {
    v = decodeURIComponent(String(value));
  } catch {
    throw new ValidationError('A request header is not correctly encoded.');
  }
  if (v.length > max || /[\u0000-\u001f]/.test(v)) throw new ValidationError('A request header value is invalid.');
  return v || null;
}

export function registerKnowledgebaseRoutes(define, { storage }) {
  // ================================================================ user routes
  define({
    method: 'GET', path: '/api/v1/instruments', auth: 'user',
    handler: async (ctx) => {
      const type = ctx.query.get('type');
      if (type && !INSTRUMENT_TYPES.includes(type)) throw new ValidationError('The request is invalid.', [{ field: 'type', message: `must be one of: ${INSTRUMENT_TYPES.join(', ')}` }]);
      const q = ctx.query.get('q')?.trim().slice(0, 100) || null;
      const rows = await kb.listInstruments(ctx.db, { type, q, includeSynthetic: ctx.config.KB_ALLOW_SYNTHETIC });
      return ok(rows.map(kb.toInstrumentDto));
    },
  });

  define({
    method: 'GET', path: '/api/v1/instruments/:instrumentId', auth: 'user',
    handler: async (ctx) => {
      const inst = await userInstrument(ctx, ctx.params.instrumentId);
      const versions = await kb.listVersions(ctx.db, inst.id);
      return ok({ ...kb.toInstrumentDto(inst), versions: versions.map(kb.toVersionDto) });
    },
  });

  define({
    method: 'GET', path: '/api/v1/instruments/:instrumentId/as-at', auth: 'user',
    handler: async (ctx) => {
      const inst = await userInstrument(ctx, ctx.params.instrumentId);
      const date = ctx.query.get('date');
      if (!isValidDate(date)) throw new ValidationError('The request is invalid.', [{ field: 'date', message: 'is required (YYYY-MM-DD)' }]);
      const knownAtRaw = ctx.query.get('knownAt');
      let knownAt = null;
      if (knownAtRaw) {
        const t = new Date(knownAtRaw);
        if (Number.isNaN(t.getTime())) throw new ValidationError('The request is invalid.', [{ field: 'knownAt', message: 'must be an ISO 8601 timestamp' }]);
        knownAt = t.toISOString();
      }
      const version = await kb.versionAsAt(ctx.db, inst.id, date, knownAt);
      if (!version) throw new NotFoundError('No published version of this instrument was in effect on that date.');
      return ok({ date, knownAt: knownAt ?? new Date().toISOString(), version: await versionWithContent(ctx, version) });
    },
  });

  define({
    method: 'GET', path: '/api/v1/instruments/:instrumentId/compare', auth: 'user',
    handler: async (ctx) => {
      const inst = await userInstrument(ctx, ctx.params.instrumentId);
      const from = ctx.query.get('from');
      const to = ctx.query.get('to');
      if (!isUuid(from) || !isUuid(to)) throw new ValidationError('The request is invalid.', [{ field: 'from/to', message: 'two version ids are required' }]);
      const r = await kb.compareVersions(ctx.db, from, to);
      if (r.from.instrument_id !== inst.id) throw new NotFoundError();
      return ok({ from: kb.toVersionDto(r.from), to: kb.toVersionDto(r.to), diff: r.diff });
    },
  });

  define({
    method: 'GET', path: '/api/v1/instrument-versions/:versionId', auth: 'user',
    handler: async (ctx) => ok(await versionWithContent(ctx, await userVersion(ctx, ctx.params.versionId))),
  });

  define({
    method: 'GET', path: '/api/v1/source-documents/:documentId', auth: 'user',
    handler: async (ctx) => {
      const doc = await kb.getDocument(ctx.db, id(ctx.params.documentId));
      if (!doc) throw new NotFoundError();
      return ok(kb.toDocumentDto(doc));
    },
  });

  define({
    method: 'GET', path: '/api/v1/source-documents/:documentId/content', auth: 'user',
    handler: async (ctx) => {
      const doc = await kb.getDocument(ctx.db, id(ctx.params.documentId));
      if (!doc) throw new NotFoundError();
      const spec = DOCUMENT_TYPES[doc.media_type];
      const stream = await storage.getObjectStream(doc.storage_key);
      const res = ctx.res;
      res.statusCode = 200;
      res.setHeader('content-type', spec ? doc.media_type : 'application/octet-stream');
      res.setHeader('content-length', String(doc.byte_size));
      res.setHeader('cache-control', 'private, max-age=3600, immutable');
      res.setHeader('etag', `"${doc.sha256}"`);
      const safeName = (doc.filename ?? `${doc.sha256}`).replace(/[^A-Za-z0-9._-]/g, '_');
      const inline = spec?.inline && ctx.query.get('download') !== '1';
      res.setHeader('content-disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`);
      // Allow same-origin framing (admin side-by-side view) but nothing else. Text-like
      // documents are sandboxed so nothing in them can run in the AwardWise origin.
      res.setHeader('x-frame-options', 'SAMEORIGIN');
      res.setHeader('content-security-policy', doc.media_type === 'application/pdf'
        ? "default-src 'none'; frame-ancestors 'self'"
        : "sandbox; default-src 'none'; frame-ancestors 'self'");
      if (ctx.req.method === 'HEAD') {
        stream.destroy();
        res.end();
        return;
      }
      await new Promise((resolve, reject) => {
        stream.on('error', reject);
        res.on('close', resolve);
        stream.pipe(res);
      });
    },
  });

  // ================================================================ admin routes
  const A = '/api/v1/admin';

  define({
    method: 'GET', path: `${A}/sources`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => ok((await kb.listSources(ctx.db)).map(kb.toSourceDto)),
  });

  define({
    method: 'POST', path: `${A}/sources`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), SOURCE_SHAPE);
      if (input.isSynthetic && !ctx.config.KB_ALLOW_SYNTHETIC) {
        throw new ValidationError('Synthetic sources are not allowed in this environment.', [{ field: 'isSynthetic', message: 'not allowed' }]);
      }
      const source = await kb.createSource(ctx.db, input);
      await audit(ctx, 'kb.source.created', 'kb_source', source.id, { key: source.key });
      return created(kb.toSourceDto(source));
    },
  });

  define({
    method: 'PATCH', path: `${A}/sources/:sourceId`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const { key, isSynthetic, ...shape } = SOURCE_SHAPE; // identity and synthetic flag are fixed at creation
      const input = validate(await ctx.body(), shape, { partial: true });
      const source = await kb.updateSource(ctx.db, id(ctx.params.sourceId), input);
      await audit(ctx, 'kb.source.updated', 'kb_source', source.id, { fields: Object.keys(input) });
      return ok(kb.toSourceDto(source));
    },
  });

  define({
    method: 'GET', path: `${A}/sources/:sourceId/documents`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => ok((await kb.listDocuments(ctx.db, id(ctx.params.sourceId))).map(kb.toDocumentDto)),
  });

  define({
    method: 'POST', path: `${A}/sources/:sourceId/documents`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const source = await kb.getSource(ctx.db, id(ctx.params.sourceId));
      if (!source) throw new NotFoundError();
      const mediaType = parseMediaType(ctx.req.headers['content-type']);
      if (!DOCUMENT_TYPES[mediaType]) throw new UnsupportedMediaTypeError(Object.keys(DOCUMENT_TYPES).join(', '));
      const buffer = await ctx.rawBody(ctx.config.SOURCE_DOCUMENT_MAX_BYTES);
      const problem = checkDocumentBytes(mediaType, buffer);
      if (problem) throw new ValidationError(problem);
      const publishedOn = decodeHeader(ctx.req.headers['x-published-on'], 10);
      if (publishedOn && !isValidDate(publishedOn)) throw new ValidationError('x-published-on must be a date (YYYY-MM-DD).');
      const sourceUri = decodeHeader(ctx.req.headers['x-source-uri']);
      if (sourceUri && !/^https?:\/\//.test(sourceUri)) throw new ValidationError('x-source-uri must be an http(s) URL.');
      const { document, created: isNew } = await kb.registerDocument(ctx.db, storage, {
        sourceId: source.id,
        buffer,
        mediaType,
        filename: decodeHeader(ctx.req.headers['x-filename'], 255),
        title: decodeHeader(ctx.req.headers['x-document-title'], 500),
        sourceUri,
        publishedOn,
        retrievalMethod: 'upload',
      });
      if (isNew) await audit(ctx, 'kb.document.registered', 'kb_source_document', document.id, { sha256: document.sha256, sourceId: source.id });
      const dto = { ...kb.toDocumentDto(document), duplicate: !isNew };
      return isNew ? created(dto) : ok(dto);
    },
  });

  define({
    method: 'GET', path: `${A}/instruments`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => ok((await kb.listInstruments(ctx.db, { includeSynthetic: true })).map(kb.toInstrumentDto)),
  });

  define({
    method: 'POST', path: `${A}/instruments`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const input = withObjects(await ctx.body(), INSTRUMENT_SHAPE, ['externalIds']);
      const inst = await kb.createInstrument(ctx.db, input);
      await audit(ctx, 'kb.instrument.created', 'kb_instrument', inst.id, { code: inst.code });
      return created(kb.toInstrumentDto(inst));
    },
  });

  define({
    method: 'PATCH', path: `${A}/instruments/:instrumentId`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const { instrumentType, code, sourceId, ...shape } = INSTRUMENT_SHAPE; // stable identity is fixed
      const input = withObjects(await ctx.body(), shape, ['externalIds'], { partial: true });
      const inst = await kb.updateInstrument(ctx.db, id(ctx.params.instrumentId), input);
      await audit(ctx, 'kb.instrument.updated', 'kb_instrument', inst.id, { fields: Object.keys(input) });
      return ok(kb.toInstrumentDto(inst));
    },
  });

  define({
    method: 'GET', path: `${A}/instruments/:instrumentId/versions`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => ok((await kb.listVersions(ctx.db, id(ctx.params.instrumentId))).map(kb.toVersionDto)),
  });

  define({
    method: 'POST', path: `${A}/instruments/:instrumentId/versions`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const inst = await kb.getInstrument(ctx.db, id(ctx.params.instrumentId));
      if (!inst) throw new NotFoundError();
      const input = withObjects(await ctx.body(), VERSION_SHAPE, ['provenance']);
      checkDateRange(input);
      const version = await kb.createVersion(ctx.db, inst.id, input);
      await audit(ctx, 'kb.version.created', 'kb_version', version.id, { instrumentId: inst.id });
      return created(kb.toVersionDto(version));
    },
  });

  define({
    method: 'GET', path: `${A}/versions/:versionId`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => {
      const version = await kb.getVersion(ctx.db, id(ctx.params.versionId));
      if (!version) throw new NotFoundError();
      const validation = await kb.validateVersion(ctx.db, version, { allowSynthetic: ctx.config.KB_ALLOW_SYNTHETIC });
      return ok({ ...(await versionWithContent(ctx, version)), validation });
    },
  });

  define({
    method: 'PATCH', path: `${A}/versions/:versionId`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const input = withObjects(await ctx.body(), VERSION_SHAPE, ['provenance'], { partial: true });
      const existing = await kb.getVersion(ctx.db, id(ctx.params.versionId));
      if (!existing) throw new NotFoundError();
      checkDateRange({ effectiveFrom: input.effectiveFrom ?? existing.effective_from, effectiveTo: input.effectiveTo === undefined ? existing.effective_to : input.effectiveTo });
      const version = await kb.updateDraftVersion(ctx.db, existing.id, input);
      await audit(ctx, 'kb.version.updated', 'kb_version', version.id, { fields: Object.keys(input) });
      return ok(kb.toVersionDto(version));
    },
  });

  define({
    method: 'PUT', path: `${A}/versions/:versionId/content`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const version = await kb.getVersion(ctx.db, id(ctx.params.versionId), { forUpdate: true });
      if (!version) throw new NotFoundError();
      const content = normaliseContent(await readJsonBody(ctx, ctx.config.SOURCE_DOCUMENT_MAX_BYTES));
      await kb.replaceDraftContent(ctx.db, version.id, content);
      await audit(ctx, 'kb.version.content_replaced', 'kb_version', version.id, Object.fromEntries(Object.entries(content).map(([k, v]) => [k, v.length])));
      const validation = await kb.validateVersion(ctx.db, version, { allowSynthetic: ctx.config.KB_ALLOW_SYNTHETIC });
      return ok({ ...(await versionWithContent(ctx, version)), validation });
    },
  });

  const opts = (ctx) => ({ allowSynthetic: ctx.config.KB_ALLOW_SYNTHETIC });

  define({
    method: 'POST', path: `${A}/versions/:versionId/submit`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const { version, report } = await kb.submitVersion(ctx.db, id(ctx.params.versionId), opts(ctx));
      await audit(ctx, 'kb.version.submitted', 'kb_version', version.id, { warnings: report.warnings.length });
      return ok({ version: kb.toVersionDto(version), validation: report });
    },
  });

  define({
    method: 'POST', path: `${A}/versions/:versionId/return`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const version = await kb.returnToDraft(ctx.db, id(ctx.params.versionId));
      await audit(ctx, 'kb.version.returned', 'kb_version', version.id);
      return ok({ version: kb.toVersionDto(version) });
    },
  });

  define({
    method: 'POST', path: `${A}/versions/:versionId/publish`, auth: 'platform', permission: PP.KB_PUBLISH,
    handler: async (ctx) => {
      const { version, superseded, report } = await kb.publishVersion(ctx.db, id(ctx.params.versionId), opts(ctx));
      await audit(ctx, 'kb.version.published', 'kb_version', version.id, { instrumentId: version.instrument_id, supersededVersionId: superseded });
      return ok({ version: kb.toVersionDto(version), supersededVersionId: superseded, validation: report });
    },
  });

  define({
    method: 'POST', path: `${A}/versions/:versionId/withdraw`, auth: 'platform', permission: PP.KB_PUBLISH,
    handler: async (ctx) => {
      const { reason } = validate(await ctx.body(), { reason: { type: 'string', required: true, max: 2000 } });
      const { version, notes } = await kb.withdrawVersion(ctx.db, id(ctx.params.versionId), reason);
      await audit(ctx, 'kb.version.withdrawn', 'kb_version', version.id);
      return ok({ version: kb.toVersionDto(version), notes });
    },
  });

  define({
    method: 'POST', path: `${A}/versions/:versionId/review`, auth: 'platform', permission: PP.KB_PUBLISH,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), {
        note: { type: 'string', nullable: true, max: 2000 },
        commencementBasis: { type: 'enum', values: COMMENCEMENT_BASES },
      });
      const version = await kb.reviewVersion(ctx.db, id(ctx.params.versionId), input);
      await audit(ctx, 'kb.version.reviewed', 'kb_version', version.id, { instrumentId: version.instrument_id, commencementBasis: version.commencement_basis });
      return ok({ version: kb.toVersionDto(version) });
    },
  });

  // ---------------------------------------------------------------- co-signed publication policies (ADR-0012)

  define({
    method: 'GET', path: `${A}/publication-policies`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => {
      const instrumentId = ctx.query.get('instrumentId');
      if (instrumentId && !isUuid(instrumentId)) throw new ValidationError('The request is invalid.', [{ field: 'instrumentId', message: 'must be a UUID' }]);
      return ok((await policies.listPolicies(ctx.db, { instrumentId })).map(policies.toPolicyDto));
    },
  });

  define({
    method: 'POST', path: `${A}/publication-policies`, auth: 'platform', permission: PP.KB_PUBLISH,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), POLICY_SHAPE);
      const problems = [];
      if (compareDecimal(input.maxIncreasePercent, '0') <= 0) problems.push({ field: 'maxIncreasePercent', message: 'must be more than 0' });
      if (compareDecimal(input.maxIncreasePercent, String(ctx.config.INGEST_RATE_REVIEW_PERCENT)) > 0) {
        problems.push({ field: 'maxIncreasePercent', message: `must not exceed the review threshold (${ctx.config.INGEST_RATE_REVIEW_PERCENT}%): larger increases are always quarantined` });
      }
      const days = daysBetween(input.validFrom, input.expiresOn);
      if (days <= 0) problems.push({ field: 'expiresOn', message: 'must be after validFrom' });
      if (days > 366) problems.push({ field: 'expiresOn', message: 'must be at most 366 days after validFrom: policies are re-approved at least yearly' });
      if (problems.length) throw new ValidationError('The request is invalid.', problems);
      if (!(await kb.getInstrument(ctx.db, input.instrumentId))) throw new ValidationError('The request is invalid.', [{ field: 'instrumentId', message: 'does not exist' }]);
      const feed = await ctx.db.query('SELECT id FROM ingest.feeds WHERE id = $1', [input.feedId]);
      if (!feed.rows.length) throw new ValidationError('The request is invalid.', [{ field: 'feedId', message: 'does not exist' }]);
      const policy = await policies.createPolicy(ctx.db, input);
      await audit(ctx, 'kb.publication_policy.created', 'kb_publication_policy', policy.id,
        { instrumentId: policy.instrument_id, feedId: policy.feed_id, maxIncreasePercent: policy.max_increase_percent, expiresOn: policy.expires_on });
      return created(policies.toPolicyDto(policy));
    },
  });

  define({
    method: 'POST', path: `${A}/publication-policies/:policyId/approve`, auth: 'platform', permission: PP.KB_PUBLISH,
    handler: async (ctx) => {
      const { policy, replaced } = await policies.approvePolicy(ctx.db, id(ctx.params.policyId), ctx.user.id);
      await audit(ctx, 'kb.publication_policy.approved', 'kb_publication_policy', policy.id, { createdBy: policy.created_by, replaced });
      return ok({ ...policies.toPolicyDto(policy), replacedPolicyId: replaced });
    },
  });

  define({
    method: 'POST', path: `${A}/publication-policies/:policyId/revoke`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const { reason } = validate(await ctx.body(), { reason: { type: 'string', required: true, max: 2000 } });
      const policy = await policies.revokePolicy(ctx.db, id(ctx.params.policyId), reason);
      await audit(ctx, 'kb.publication_policy.revoked', 'kb_publication_policy', policy.id, {});
      return ok(policies.toPolicyDto(policy));
    },
  });

  define({
    method: 'GET', path: `${A}/audit-events`, auth: 'platform', permission: PP.AUDIT_READ,
    handler: async (ctx) => {
      const { limit, cursor } = parsePagination(ctx.query);
      const params = [limit + 1];
      let where = 'organisation_id IS NULL';
      if (cursor?.i) {
        params.push(String(cursor.i));
        where += ' AND id < $2::bigint';
      }
      const { rows } = await ctx.db.query(
        `SELECT id, occurred_at, actor_user_id, actor_type, action, target_type, target_id, outcome, request_id, details
           FROM audit.events WHERE ${where} ORDER BY id DESC LIMIT $1`,
        params,
      );
      const { items, meta } = pageResult(rows, limit, (r) => ({ i: r.id }));
      return ok(items.map((r) => ({
        id: r.id, occurredAt: r.occurred_at, actorUserId: r.actor_user_id, actorType: r.actor_type, action: r.action,
        targetType: r.target_type, targetId: r.target_id, outcome: r.outcome, requestId: r.request_id, details: r.details,
      })), meta);
    },
  });
}
