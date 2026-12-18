-- 0022_monitoring
-- Error reports and worker check-ins (Milestone 015, ADR-0031).
--
-- Principles enforced here:
--   * An error report says where AwardWise failed, never what it was working
--     on: the kind of failure, the route or job type, the error's name and
--     code, and the AwardWise source lines it passed through. No message, no
--     payload, no values. The full message stays in the logs, found by the
--     request id.
--   * The same failure is one report with a count, not a row per occurrence.
--     A report that staff marked dealt with opens again if it happens again.
--   * Workers check in while they run, so a stopped worker can be noticed.

CREATE TABLE platform.error_reports (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint      text        NOT NULL UNIQUE CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  service          text        NOT NULL CHECK (service IN ('api', 'worker')),
  kind             text        NOT NULL CHECK (kind IN ('request', 'job', 'task', 'worker', 'process')),
  -- The route pattern ("GET /api/v1/organisations/:orgId"), job type or task name; never a real path.
  location         text        NOT NULL CHECK (length(location) BETWEEN 1 AND 200),
  error_name       text        NOT NULL CHECK (error_name ~ '^[A-Za-z][A-Za-z0-9_.]{0,63}$'),
  error_code       text        CHECK (error_code ~ '^[A-Za-z0-9_.-]{1,64}$'),
  -- AwardWise source frames only ("packages/x/src/y.js:12 functionName"), newest first.
  frames           text[]      NOT NULL DEFAULT '{}' CHECK (cardinality(frames) <= 8),
  occurrences      bigint      NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  last_request_id  text        CHECK (length(last_request_id) <= 128),
  last_version     text        CHECK (length(last_version) <= 64),
  resolved_at      timestamptz,
  resolved_by      uuid        REFERENCES identity.users (id) ON DELETE SET NULL,
  reopened_at      timestamptz,
  CONSTRAINT error_reports_seen CHECK (last_seen_at >= first_seen_at),
  CONSTRAINT error_reports_resolver CHECK (resolved_by IS NULL OR resolved_at IS NOT NULL)
);

COMMENT ON TABLE platform.error_reports IS 'One row per kind of failure, with a count. Locations and source lines only: no messages or values (ADR-0031).';

CREATE INDEX error_reports_open_idx ON platform.error_reports (last_seen_at DESC) WHERE resolved_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON platform.error_reports TO awardwise_app;

CREATE TABLE platform.worker_heartbeats (
  worker_id   text        PRIMARY KEY CHECK (length(worker_id) BETWEEN 1 AND 200),
  queues      text[]      NOT NULL CHECK (cardinality(queues) BETWEEN 1 AND 50),
  version     text        CHECK (length(version) <= 64),
  started_at  timestamptz NOT NULL DEFAULT now(),
  seen_at     timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE platform.worker_heartbeats IS 'Each running worker checks in every 30 seconds and removes its row when it stops cleanly.';

GRANT SELECT, INSERT, UPDATE, DELETE ON platform.worker_heartbeats TO awardwise_app;

-- Monitoring reads the queue by age.
CREATE INDEX jobs_pending_run_at_idx ON platform.jobs (run_at) WHERE status = 'pending';
