/**
 * Source ingestion routes (AwardWise staff only, under /api/v1/admin/ingest).
 *
 * Feeds describe what to retrieve; the worker performs the retrieval as the
 * ingest system actor. Staff see every run and every request made, and
 * review the changes ingestion detects.
 *
 * Extraction (Milestone 005): staff request a parse of a preserved document
 * (or a feed names a parser to run on every change), review the validation
 * issues, release or reject quarantined results, and turn a ready result into
 * a DRAFT knowledgebase version. Nothing here publishes.
 */
import { NotFoundError, ValidationError } from '#platform/errors.js';
import { accepted, created, ok } from '#platform/http/responses.js';
import { pageResult, parsePagination } from '#platform/http/pagination.js';
import { isUuid, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { COMMENCEMENT_BASES } from '#knowledgebase/content.js';
import { DOCUMENT_TYPES } from '#knowledgebase/documents.js';
import { PLATFORM_PERMISSIONS as PP } from '#knowledgebase/platform-roles.js';
import { getDocument, getSource, toVersionDto } from '#knowledgebase/service.js';
import { CONNECTORS } from '#ingest/connectors.js';
import { UrlPolicyError } from '#ingest/url-policy.js';
import * as ingest from '#ingest/service.js';
import * as extraction from '#ingest/extraction-service.js';
import { describeParsers, PARSERS } from '#ingest/parsers/index.js';

const A = '/api/v1/admin/ingest';

const FEED_SHAPE = {
  key: { type: 'string', required: true, max: 63, pattern: /^[a-z0-9][a-z0-9_-]{1,62}$/, patternMessage: 'must be lower-case letters, digits, - or _' },
  name: { type: 'string', required: true, max: 200 },
  sourceId: { type: 'uuid', required: true },
  connector: { type: 'enum', values: Object.keys(CONNECTORS), required: true },
  targetUrl: { type: 'string', required: true, max: 2000 },
  checkIntervalMinutes: { type: 'integer', min: 15, max: 525600 },
  enabled: { type: 'boolean' },
  notes: { type: 'string', nullable: true, max: 5000 },
  parser: { type: 'enum', values: Object.keys(PARSERS), nullable: true },
};

const PROPOSE_SHAPE = {
  versionLabel: { type: 'string', max: 200 },
  title: { type: 'string', max: 500 },
  commencementBasis: { type: 'enum', values: COMMENCEMENT_BASES },
  publishedOn: { type: 'date', nullable: true },
  commencedOn: { type: 'date', nullable: true },
  changeSummary: { type: 'string', nullable: true, max: 5000 },
};
const NOTE_REQUIRED = { note: { type: 'string', required: true, max: 2000 } };

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};

function invalid(field, message) {
  return new ValidationError('The request is invalid.', [{ field, message }]);
}

function audit(ctx, action, targetType, targetId, details) {
  return recordAuditEvent(ctx.db, { action, actorUserId: ctx.user.id, targetType, targetId, requestId: ctx.requestId, ip: ctx.ip, details });
}

function checkTarget(connector, url, config) {
  try {
    CONNECTORS[connector].checkTarget(url, config);
  } catch (err) {
    if (err instanceof UrlPolicyError) throw invalid('targetUrl', err.message);
    throw err;
  }
}

function acceptList(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 20 || raw.some((t) => typeof t !== 'string' || !DOCUMENT_TYPES[t])) {
    throw invalid('acceptMediaTypes', `must be a list of supported document types (${Object.keys(DOCUMENT_TYPES).join(', ')})`);
  }
  return [...new Set(raw)];
}

function splitBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid(null, 'must be a JSON object');
  const { acceptMediaTypes, ...rest } = body;
  return { rest, acceptMediaTypes: acceptList(acceptMediaTypes) };
}

const cursorBefore = (cursor) => (cursor && typeof cursor.t === 'string' && isUuid(cursor.i) ? cursor : null);

export function registerIngestRoutes(define) {
  define({
    method: 'GET', path: `${A}/connectors`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => ok(Object.entries(CONNECTORS).map(([key, c]) => ({
      key,
      retrievalMethod: c.retrievalMethod,
      defaultMediaTypes: c.defaultMediaTypes,
      allowedHosts: c.policy(ctx.config).allowedHosts,
      label: c.label,
      configured: !c.needsKey(ctx.config),
    }))),
  });

  define({
    method: 'GET', path: `${A}/feeds`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => ok((await ingest.listFeeds(ctx.db)).map(ingest.toFeedDto)),
  });

  define({
    method: 'POST', path: `${A}/feeds`, auth: 'platform', permission: PP.INGEST_MANAGE,
    handler: async (ctx) => {
      const { rest, acceptMediaTypes } = splitBody(await ctx.body());
      const input = validate(rest, FEED_SHAPE);
      checkTarget(input.connector, input.targetUrl, ctx.config);
      const source = await getSource(ctx.db, input.sourceId);
      if (!source) throw invalid('sourceId', 'does not exist');
      const feed = await ingest.createFeed(ctx.db, { ...input, acceptMediaTypes });
      await audit(ctx, 'ingest.feed.created', 'ingest_feed', feed.id, { key: feed.key, connector: feed.connector, enabled: feed.enabled });
      return created(ingest.toFeedDto(feed));
    },
  });

  define({
    method: 'GET', path: `${A}/feeds/:feedId`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => {
      const feed = await ingest.getFeed(ctx.db, id(ctx.params.feedId));
      if (!feed) throw new NotFoundError();
      return ok(ingest.toFeedDto(feed));
    },
  });

  define({
    method: 'PATCH', path: `${A}/feeds/:feedId`, auth: 'platform', permission: PP.INGEST_MANAGE,
    handler: async (ctx) => {
      const { rest, acceptMediaTypes } = splitBody(await ctx.body());
      const { key, sourceId, connector, ...shape } = FEED_SHAPE; // fixed at creation
      const input = Object.keys(rest).length ? validate(rest, shape, { partial: true }) : {};
      if (acceptMediaTypes !== undefined) input.acceptMediaTypes = acceptMediaTypes;
      if (Object.keys(input).length === 0) throw invalid(null, 'at least one field must be provided');
      const current = await ingest.getFeed(ctx.db, id(ctx.params.feedId));
      if (!current) throw new NotFoundError();
      if (input.targetUrl) checkTarget(current.connector, input.targetUrl, ctx.config);
      const feed = await ingest.updateFeed(ctx.db, current.id, input);
      await audit(ctx, 'ingest.feed.updated', 'ingest_feed', feed.id, { fields: Object.keys(input), enabled: feed.enabled });
      return ok(ingest.toFeedDto(feed));
    },
  });

  define({
    method: 'POST', path: `${A}/feeds/:feedId/check`, auth: 'platform', permission: PP.INGEST_REVIEW,
    handler: async (ctx) => {
      const feed = await ingest.getFeed(ctx.db, id(ctx.params.feedId));
      if (!feed) throw new NotFoundError();
      // Re-check the target against the current policy, so a staff request cannot
      // reach a host that has since been removed from the allowed list.
      checkTarget(feed.connector, feed.target_url, ctx.config);
      const { job, created: isNew } = await ingest.requestCheck(ctx.db, feed, ctx.user.id);
      if (isNew) await audit(ctx, 'ingest.feed.check_requested', 'ingest_feed', feed.id, { jobId: job.id });
      return accepted({ jobId: job.id, status: job.status, alreadyQueued: !isNew });
    },
  });

  define({
    method: 'GET', path: `${A}/feeds/:feedId/runs`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => {
      const { limit, cursor } = parsePagination(ctx.query);
      const rows = await ingest.listRuns(ctx.db, id(ctx.params.feedId), { limit, before: cursorBefore(cursor) });
      const { items, meta } = pageResult(rows, limit, (r) => ({ t: r.cursor_ts, i: r.id }));
      return ok(items.map(ingest.toRunDto), meta);
    },
  });

  define({
    method: 'GET', path: `${A}/runs/:runId`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => {
      const run = await ingest.getRun(ctx.db, id(ctx.params.runId));
      if (!run) throw new NotFoundError();
      const retrievals = await ingest.listRetrievals(ctx.db, run.id);
      return ok({ ...ingest.toRunDto(run), retrievals: retrievals.map(ingest.toRetrievalDto) });
    },
  });

  define({
    method: 'GET', path: `${A}/changes`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => {
      const { limit, cursor } = parsePagination(ctx.query);
      const status = ctx.query.get('status');
      if (status && !['open', 'acknowledged', 'dismissed'].includes(status)) throw invalid('status', 'must be open, acknowledged or dismissed');
      const feedId = ctx.query.get('feedId');
      if (feedId && !isUuid(feedId)) throw invalid('feedId', 'must be a UUID');
      const rows = await ingest.listChanges(ctx.db, { status, feedId, limit, before: cursorBefore(cursor) });
      const { items, meta } = pageResult(rows, limit, (r) => ({ t: r.cursor_ts, i: r.id }));
      return ok(items.map(ingest.toChangeDto), meta);
    },
  });

  define({
    method: 'GET', path: `${A}/changes/:changeId`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => {
      const change = await ingest.getChange(ctx.db, id(ctx.params.changeId));
      if (!change) throw new NotFoundError();
      return ok(ingest.toChangeDto(change));
    },
  });

  for (const [action, status] of [['acknowledge', 'acknowledged'], ['dismiss', 'dismissed']]) {
    define({
      method: 'POST', path: `${A}/changes/:changeId/${action}`, auth: 'platform', permission: PP.INGEST_REVIEW,
      handler: async (ctx) => {
        const { note } = validate(await ctx.body(), { note: { type: 'string', nullable: true, max: 2000, required: status === 'dismissed' } });
        const change = await ingest.reviewChange(ctx.db, id(ctx.params.changeId), status, note);
        await audit(ctx, `ingest.change.${status}`, 'ingest_change', change.id, { feedId: change.feed_id });
        return ok(ingest.toChangeDto(change));
      },
    });
  }

  // ================================================================ extraction (Milestone 005)

  define({
    method: 'GET', path: `${A}/parsers`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async () => ok(describeParsers()),
  });

  define({
    method: 'GET', path: `${A}/extractions`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => {
      const { limit, cursor } = parsePagination(ctx.query);
      const statusParam = ctx.query.get('status');
      const statuses = statusParam ? statusParam.split(',') : null;
      if (statuses && statuses.some((s) => !extraction.EXTRACTION_STATUSES.includes(s))) {
        throw invalid('status', `must be a comma-separated list of: ${extraction.EXTRACTION_STATUSES.join(', ')}`);
      }
      const documentId = ctx.query.get('documentId');
      if (documentId && !isUuid(documentId)) throw invalid('documentId', 'must be a UUID');
      const rows = await extraction.listExtractions(ctx.db, { statuses, documentId, limit, before: cursorBefore(cursor) });
      const { items, meta } = pageResult(rows, limit, (r) => ({ t: r.cursor_ts, i: r.id }));
      return ok(items.map(extraction.toExtractionDto), meta);
    },
  });

  define({
    method: 'POST', path: `${A}/extractions`, auth: 'platform', permission: PP.INGEST_REVIEW,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), {
        documentId: { type: 'uuid', required: true },
        parser: { type: 'enum', values: Object.keys(PARSERS), required: true },
      });
      const doc = await getDocument(ctx.db, input.documentId);
      if (!doc) throw invalid('documentId', 'does not exist');
      if (!PARSERS[input.parser].mediaTypes.includes(doc.media_type)) {
        throw invalid('parser', `reads ${PARSERS[input.parser].mediaTypes.join(', ')}, but the document is ${doc.media_type}`);
      }
      const result = await extraction.requestExtraction(ctx.db, input);
      if (result.created) {
        await audit(ctx, 'ingest.extraction.requested', 'ingest_extraction', result.extraction.id, { documentId: doc.id, parser: input.parser });
      }
      return accepted({ ...extraction.toExtractionDto(result.extraction), alreadyRequested: !result.created });
    },
  });

  define({
    method: 'GET', path: `${A}/extractions/:extractionId`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => {
      const row = await extraction.getExtraction(ctx.db, id(ctx.params.extractionId));
      if (!row) throw new NotFoundError();
      return ok(extraction.toExtractionDto(row));
    },
  });

  define({
    method: 'GET', path: `${A}/extractions/:extractionId/output`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => ok(await extraction.getExtractionOutput(ctx.db, id(ctx.params.extractionId))),
  });

  define({
    method: 'GET', path: `${A}/extractions/:extractionId/diff`, auth: 'platform', permission: PP.INGEST_READ,
    handler: async (ctx) => ok(await extraction.extractionDiff(ctx.db, id(ctx.params.extractionId))),
  });

  for (const [action, fn, event] of [['release', extraction.releaseExtraction, 'released'], ['reject', extraction.rejectExtraction, 'rejected']]) {
    define({
      method: 'POST', path: `${A}/extractions/:extractionId/${action}`, auth: 'platform', permission: PP.INGEST_REVIEW,
      handler: async (ctx) => {
        const { note } = validate(await ctx.body(), NOTE_REQUIRED);
        const row = await fn(ctx.db, id(ctx.params.extractionId), note);
        await audit(ctx, `ingest.extraction.${event}`, 'ingest_extraction', row.id, { documentId: row.document_id });
        return ok(extraction.toExtractionDto(row));
      },
    });
  }

  define({
    method: 'POST', path: `${A}/extractions/:extractionId/propose`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), PROPOSE_SHAPE);
      const { version, extraction: row } = await extraction.proposeVersion(ctx.db, id(ctx.params.extractionId), input);
      await audit(ctx, 'ingest.extraction.proposed', 'ingest_extraction', row.id, { versionId: version.id, instrumentId: version.instrument_id });
      await audit(ctx, 'kb.version.created', 'kb_version', version.id, { instrumentId: version.instrument_id, fromExtraction: row.id });
      return created({ version: toVersionDto(version), extraction: extraction.toExtractionDto(row) });
    },
  });
}
