/**
 * Operations (ADR-0031): the state of the worker and the queue, failed jobs
 * and error reports, for platform administrators. Error reports say where
 * AwardWise failed, never what it was working on.
 *
 *   GET  /api/v1/admin/operations                         status, workers, queues, failed jobs
 *   GET  /api/v1/admin/operations/errors?status=open|resolved|all
 *   POST /api/v1/admin/operations/errors/:errorId/resolve mark one dealt with (audited)
 */
import { recordAuditEvent } from '#audit/service.js';
import { NotFoundError, ValidationError } from '#platform/errors.js';
import { ok } from '#platform/http/responses.js';
import { parsePagination } from '#platform/http/pagination.js';
import { operationalStatus } from '#platform/monitoring.js';
import { isUuid } from '#platform/validation.js';
import { PLATFORM_PERMISSIONS as PP } from '#knowledgebase/platform-roles.js';

const A = '/api/v1/admin/operations';
const STATUSES = { open: 'resolved_at IS NULL', resolved: 'resolved_at IS NOT NULL', all: 'true' };

export function toErrorReportDto(r) {
  return {
    id: r.id,
    service: r.service,
    kind: r.kind,
    location: r.location,
    errorName: r.error_name,
    errorCode: r.error_code,
    frames: r.frames,
    occurrences: Number(r.occurrences),
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    lastRequestId: r.last_request_id,
    lastVersion: r.last_version,
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
    reopenedAt: r.reopened_at,
  };
}

export function registerOperationsRoutes(define, { config }) {
  define({
    method: 'GET', path: A, auth: 'platform', permission: PP.OPERATIONS_READ,
    handler: async (ctx) => {
      const s = await operationalStatus(ctx.db, config);
      return ok({
        checks: s.checks,
        thresholds: s.thresholds,
        workers: s.workers.map((w) => ({ workerId: w.worker_id, queues: w.queues, version: w.version, startedAt: w.started_at, seenAt: w.seen_at, current: w.current })),
        queues: s.queues.map((q) => ({ queue: q.queue, pending: q.pending, running: q.running, overdue: q.overdue, oldestWaitingSeconds: q.oldest_waiting_seconds, served: q.served })),
        outbox: { undispatched: s.outbox.undispatched, overdue: s.outbox.overdue, oldestSeconds: s.outbox.oldest_seconds },
        failedJobs: s.failedJobs.map((j) => ({ jobType: j.job_type, count: j.count, lastAt: j.last_at })),
        errorReports: { open: s.errors.open, recent: s.errors.recent },
      });
    },
  });

  define({
    method: 'GET', path: `${A}/errors`, auth: 'platform', permission: PP.OPERATIONS_READ,
    handler: async (ctx) => {
      const status = ctx.query.get('status') ?? 'open';
      if (!Object.hasOwn(STATUSES, status)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: 'must be open, resolved or all' }]);
      const { limit } = parsePagination(ctx.query);
      const { rows } = await ctx.db.query(
        `SELECT * FROM platform.error_reports WHERE ${STATUSES[status]} ORDER BY last_seen_at DESC LIMIT $1`,
        [limit],
      );
      return ok(rows.map(toErrorReportDto));
    },
  });

  define({
    method: 'POST', path: `${A}/errors/:errorId/resolve`, auth: 'platform', permission: PP.OPERATIONS_MANAGE,
    handler: async (ctx) => {
      if (!isUuid(ctx.params.errorId)) throw new NotFoundError();
      const { rows } = await ctx.db.query(
        `UPDATE platform.error_reports SET resolved_at = now(), resolved_by = $2
          WHERE id = $1 AND resolved_at IS NULL RETURNING *`,
        [ctx.params.errorId, ctx.user.id],
      );
      if (!rows.length) {
        // Already dealt with: say so without recording it twice.
        const current = await ctx.db.query('SELECT * FROM platform.error_reports WHERE id = $1', [ctx.params.errorId]);
        if (!current.rowCount) throw new NotFoundError();
        return ok(toErrorReportDto(current.rows[0]));
      }
      await recordAuditEvent(ctx.db, {
        action: 'operations.error_resolved', actorUserId: ctx.user.id, targetType: 'error_report', targetId: rows[0].id,
        requestId: ctx.requestId, ip: ctx.ip, details: { kind: rows[0].kind, location: rows[0].location },
      });
      return ok(toErrorReportDto(rows[0]));
    },
  });
}
