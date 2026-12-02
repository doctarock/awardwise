-- 0001_foundation
-- Platform schema: background jobs, transactional outbox and shared helpers.
--
-- Conventions (apply to every migration):
--   * Migrations run as the schema-owner role. The application connects as
--     `awardwise_app`, which is NOSUPERUSER NOBYPASSRLS and owns nothing, so
--     Row Level Security policies always apply to it.
--   * Privileges are granted explicitly per table. No DELETE unless required.
--   * Primary keys are UUIDs (gen_random_uuid, built into PostgreSQL 13+),
--     except append-only logs, which use bigint identity for ordering.
--   * Timestamps are timestamptz. Legal effective dates use `date`.
--   * Money is NUMERIC, never float.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_app') THEN
    RAISE EXCEPTION 'Role awardwise_app does not exist. Create it before migrating (see docs/operations/database.md).';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_app' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Role awardwise_app must be NOSUPERUSER and NOBYPASSRLS so that Row Level Security applies to it.';
  END IF;
END
$$;

-- Nobody but the owner may create objects in public.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA IF NOT EXISTS platform;
REVOKE ALL ON SCHEMA platform FROM PUBLIC;
GRANT USAGE ON SCHEMA platform TO awardwise_app;

-- The application may read migration state (readiness checks) but never change it.
GRANT SELECT ON platform.schema_migrations TO awardwise_app;

-- Shared trigger function: maintain updated_at.
CREATE OR REPLACE FUNCTION platform.set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- Background jobs
-- ---------------------------------------------------------------------------
CREATE TABLE platform.jobs (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  queue            text        NOT NULL DEFAULT 'default' CHECK (queue ~ '^[a-z][a-z0-9_-]{0,62}$'),
  job_type         text        NOT NULL CHECK (job_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'),
  payload          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  -- Tenant the job acts for, if any. Foreign key to organisations is added in 0002.
  organisation_id  uuid,
  idempotency_key  text        CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 300),
  status           text        NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('pending', 'running', 'succeeded', 'dead', 'cancelled')),
  priority         smallint    NOT NULL DEFAULT 0,
  attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts     integer     NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 100),
  run_at           timestamptz NOT NULL DEFAULT now(),
  locked_by        text,
  locked_at        timestamptz,
  lock_expires_at  timestamptz,
  last_error       text,
  result           jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  CONSTRAINT jobs_running_has_lock CHECK (status <> 'running' OR (locked_by IS NOT NULL AND lock_expires_at IS NOT NULL))
);

COMMENT ON TABLE platform.jobs IS 'PostgreSQL-backed job queue. At-least-once execution; handlers must be idempotent.';
COMMENT ON COLUMN platform.jobs.idempotency_key IS 'Unique per job_type for all time: re-enqueueing returns the existing job.';

CREATE UNIQUE INDEX jobs_idempotency_uq ON platform.jobs (job_type, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX jobs_claim_idx ON platform.jobs (queue, priority DESC, run_at, created_at) WHERE status = 'pending';
CREATE INDEX jobs_lock_expiry_idx ON platform.jobs (lock_expires_at) WHERE status = 'running';
CREATE INDEX jobs_dead_idx ON platform.jobs (updated_at) WHERE status = 'dead';
CREATE INDEX jobs_organisation_idx ON platform.jobs (organisation_id) WHERE organisation_id IS NOT NULL;

CREATE TRIGGER jobs_set_updated_at BEFORE UPDATE ON platform.jobs
  FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();

GRANT SELECT, INSERT, UPDATE ON platform.jobs TO awardwise_app;

-- ---------------------------------------------------------------------------
-- Transactional outbox
-- ---------------------------------------------------------------------------
CREATE TABLE platform.outbox_events (
  id                 bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id           uuid        NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  aggregate_type     text        NOT NULL CHECK (length(aggregate_type) BETWEEN 1 AND 100),
  aggregate_id       text        NOT NULL CHECK (length(aggregate_id) BETWEEN 1 AND 200),
  event_type         text        NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  payload            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  organisation_id    uuid,
  occurred_at        timestamptz NOT NULL DEFAULT now(),
  dispatched_at      timestamptz,
  dispatch_attempts  integer     NOT NULL DEFAULT 0
);

COMMENT ON TABLE platform.outbox_events IS 'Events written in the same transaction as the state change they describe; fanned out to jobs by the worker.';

CREATE INDEX outbox_undispatched_idx ON platform.outbox_events (id) WHERE dispatched_at IS NULL;
CREATE INDEX outbox_aggregate_idx ON platform.outbox_events (aggregate_type, aggregate_id);

GRANT SELECT, INSERT, UPDATE ON platform.outbox_events TO awardwise_app;
