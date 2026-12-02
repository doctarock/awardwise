-- 0004_ingestion
-- Source ingestion: configured retrieval feeds, runs, an append-only log of
-- every HTTP retrieval, and detected changes awaiting staff review.
--
-- System actor (ADR-0010): ingestion runs in the worker, with no user
-- session. It acts as the NOLOGIN role `awardwise_ingest`, which the app role
-- may assume with SET LOCAL ROLE but does NOT inherit (PG16 INHERIT FALSE). Its
-- privileges cover only the ingest schema and inserting retrieved documents
-- for sources that have a feed. It has no tenant access at all.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_ingest') THEN
    CREATE ROLE awardwise_ingest NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_ingest' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'Role awardwise_ingest must be NOLOGIN, NOSUPERUSER and NOBYPASSRLS.';
  END IF;
END
$$;

-- The app role may switch to the ingest role, but never holds its privileges implicitly.
GRANT awardwise_ingest TO awardwise_app WITH INHERIT FALSE, SET TRUE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
     WHERE m.roleid = 'awardwise_ingest'::regrole AND m.member = 'awardwise_app'::regrole AND m.inherit_option
  ) THEN
    RAISE EXCEPTION 'awardwise_app must not inherit awardwise_ingest privileges.';
  END IF;
END
$$;

CREATE SCHEMA ingest;
REVOKE ALL ON SCHEMA ingest FROM PUBLIC;
GRANT USAGE ON SCHEMA ingest TO awardwise_app, awardwise_ingest;
GRANT USAGE ON SCHEMA kb, platform, app TO awardwise_ingest;
GRANT EXECUTE ON FUNCTION app.current_user_id() TO awardwise_ingest;

-- Ingestion enqueues follow-up jobs and records outbox events in its own transactions.
GRANT SELECT, INSERT ON platform.jobs TO awardwise_ingest;
GRANT INSERT, SELECT (id, event_id, occurred_at) ON platform.outbox_events TO awardwise_ingest;

-- ---------------------------------------------------------------------------
-- Feeds: what to retrieve, from where, how often
-- ---------------------------------------------------------------------------
CREATE TABLE ingest.feeds (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  key                     text        NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
  name                    text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  source_id               uuid        NOT NULL REFERENCES kb.sources (id),
  connector               text        NOT NULL CHECK (connector IN ('http_document', 'fwc_mapd')),
  target_url              text        NOT NULL CHECK (target_url ~ '^https?://' AND length(target_url) <= 2000),
  accept_media_types      text[]      NOT NULL DEFAULT '{}',
  check_interval_minutes  integer     NOT NULL DEFAULT 1440 CHECK (check_interval_minutes BETWEEN 15 AND 525600),
  enabled                 boolean     NOT NULL DEFAULT false,
  next_check_at           timestamptz,
  -- State maintained by the ingest role.
  last_checked_at         timestamptz,
  last_outcome            text        CHECK (last_outcome IN ('new_document', 'unchanged', 'not_modified', 'failed')),
  last_document_id        uuid        REFERENCES kb.source_documents (id),
  last_etag               text        CHECK (length(last_etag) <= 500),
  last_modified           text        CHECK (length(last_modified) <= 100),
  consecutive_failures    integer     NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  notes                   text        CHECK (length(notes) <= 5000),
  created_by              uuid        REFERENCES identity.users (id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT feeds_enabled_is_scheduled CHECK (NOT enabled OR next_check_at IS NOT NULL)
);
CREATE TRIGGER feeds_set_updated_at BEFORE UPDATE ON ingest.feeds FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
CREATE INDEX feeds_due_idx ON ingest.feeds (next_check_at) WHERE enabled;
COMMENT ON TABLE ingest.feeds IS 'Configured retrieval targets. A feed can only be enabled once the terms of use of its source have been reviewed.';

-- A feed may only be enabled when its source's terms of use have been reviewed
-- and recorded, so nothing is retrieved without a sanctioned basis.
CREATE FUNCTION ingest.guard_feed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.enabled AND NOT EXISTS (
    SELECT 1 FROM kb.sources s WHERE s.id = NEW.source_id AND s.terms_reviewed_on IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'A feed can only be enabled after the terms of use of its source have been reviewed (record the review date on the source).'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.source_id <> OLD.source_id OR NEW.connector <> OLD.connector) THEN
    RAISE EXCEPTION 'The source and connector of a feed cannot be changed; create a new feed.' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER feeds_guard BEFORE INSERT OR UPDATE ON ingest.feeds FOR EACH ROW EXECUTE FUNCTION ingest.guard_feed();

-- ---------------------------------------------------------------------------
-- Runs: one per job execution (retries of the same job reuse the run)
-- ---------------------------------------------------------------------------
CREATE TABLE ingest.runs (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  feed_id        uuid        NOT NULL REFERENCES ingest.feeds (id),
  job_id         uuid        NOT NULL UNIQUE,
  trigger        text        NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  requested_by   uuid        REFERENCES identity.users (id),
  status         text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  outcome        text        CHECK (outcome IN ('new_document', 'unchanged', 'not_modified')),
  document_id    uuid        REFERENCES kb.source_documents (id),
  attempts       integer     NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  error          text        CHECK (length(error) <= 2000),
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  CONSTRAINT runs_finished CHECK ((status = 'running') = (finished_at IS NULL)),
  CONSTRAINT runs_outcome CHECK ((status = 'succeeded') = (outcome IS NOT NULL))
);
CREATE INDEX runs_feed_idx ON ingest.runs (feed_id, started_at DESC);
CREATE INDEX runs_running_idx ON ingest.runs (feed_id) WHERE status = 'running';

-- ---------------------------------------------------------------------------
-- Retrievals: append-only log of every request made to an external source
-- ---------------------------------------------------------------------------
CREATE TABLE ingest.retrievals (
  id                bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id            uuid        NOT NULL REFERENCES ingest.runs (id),
  attempt           integer     NOT NULL CHECK (attempt >= 1),
  requested_url     text        NOT NULL CHECK (length(requested_url) <= 2000),
  final_url         text        CHECK (length(final_url) <= 2000),
  request_headers   jsonb       NOT NULL DEFAULT '{}'::jsonb,
  http_status       integer     CHECK (http_status BETWEEN 100 AND 599),
  response_headers  jsonb       NOT NULL DEFAULT '{}'::jsonb,
  media_type        text        CHECK (length(media_type) <= 255),
  byte_size         bigint      CHECK (byte_size >= 0),
  sha256            text        CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  outcome           text        NOT NULL CHECK (outcome IN ('stored', 'duplicate', 'not_modified', 'http_error', 'network_error', 'rejected')),
  document_id       uuid        REFERENCES kb.source_documents (id),
  document_created  boolean,
  error             text        CHECK (length(error) <= 2000),
  duration_ms       integer     CHECK (duration_ms >= 0),
  started_at        timestamptz NOT NULL,
  recorded_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX retrievals_run_idx ON ingest.retrievals (run_id, id);
COMMENT ON TABLE ingest.retrievals IS 'Append-only. Request headers are limited to conditional headers; credentials are never stored.';

-- ---------------------------------------------------------------------------
-- Changes: a retrieved document differs from the feed''s previous document
-- ---------------------------------------------------------------------------
CREATE TABLE ingest.changes (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  feed_id               uuid        NOT NULL REFERENCES ingest.feeds (id),
  run_id                uuid        NOT NULL UNIQUE REFERENCES ingest.runs (id),
  previous_document_id  uuid        REFERENCES kb.source_documents (id),
  new_document_id       uuid        NOT NULL REFERENCES kb.source_documents (id),
  significance          text        NOT NULL CHECK (significance IN ('initial', 'content', 'format_only')),
  summary               jsonb       NOT NULL DEFAULT '{}'::jsonb,
  status                text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'dismissed')),
  reviewed_by           uuid        REFERENCES identity.users (id),
  reviewed_at           timestamptz,
  review_note           text        CHECK (length(review_note) <= 2000),
  detected_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT changes_initial CHECK ((significance = 'initial') = (previous_document_id IS NULL))
);
CREATE INDEX changes_open_idx ON ingest.changes (detected_at DESC) WHERE status = 'open';
CREATE INDEX changes_feed_idx ON ingest.changes (feed_id, detected_at DESC);

-- Review is one-way (open → acknowledged | dismissed) and stamps the reviewer.
CREATE FUNCTION ingest.guard_change_review() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status <> 'open' OR NEW.status NOT IN ('acknowledged', 'dismissed') THEN
      RAISE EXCEPTION 'A change can only be reviewed once (open → acknowledged or dismissed).' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    NEW.reviewed_by := app.current_user_id();
    NEW.reviewed_at := now();
    IF NEW.reviewed_by IS NULL THEN
      RAISE EXCEPTION 'Reviewing a change requires a user context.' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.review_note IS DISTINCT FROM OLD.review_note OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
        OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at THEN
    RAISE EXCEPTION 'Review details can only be recorded together with the review decision.' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER changes_guard_review BEFORE UPDATE ON ingest.changes FOR EACH ROW EXECUTE FUNCTION ingest.guard_change_review();

REVOKE ALL ON FUNCTION ingest.guard_feed(), ingest.guard_change_review() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Privileges and Row Level Security
-- ---------------------------------------------------------------------------
ALTER TABLE ingest.feeds ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingest.runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingest.retrievals ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingest.changes ENABLE ROW LEVEL SECURITY;

-- Staff (via the API, as awardwise_app with a user context).
CREATE POLICY feeds_staff_read ON ingest.feeds FOR SELECT TO awardwise_app USING ((SELECT app.is_platform_admin()));
CREATE POLICY feeds_staff_insert ON ingest.feeds FOR INSERT TO awardwise_app WITH CHECK ((SELECT app.is_platform_admin()));
CREATE POLICY feeds_staff_update ON ingest.feeds FOR UPDATE TO awardwise_app
  USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT ON ingest.feeds TO awardwise_app;
GRANT INSERT (key, name, source_id, connector, target_url, accept_media_types, check_interval_minutes, enabled, next_check_at, notes, created_by)
  ON ingest.feeds TO awardwise_app;
GRANT UPDATE (name, target_url, accept_media_types, check_interval_minutes, enabled, next_check_at, notes) ON ingest.feeds TO awardwise_app;

CREATE POLICY runs_staff_read ON ingest.runs FOR SELECT TO awardwise_app USING ((SELECT app.is_platform_admin()));
GRANT SELECT ON ingest.runs TO awardwise_app;
CREATE POLICY retrievals_staff_read ON ingest.retrievals FOR SELECT TO awardwise_app USING ((SELECT app.is_platform_admin()));
GRANT SELECT ON ingest.retrievals TO awardwise_app;

CREATE POLICY changes_staff_read ON ingest.changes FOR SELECT TO awardwise_app USING ((SELECT app.is_platform_admin()));
CREATE POLICY changes_staff_review ON ingest.changes FOR UPDATE TO awardwise_app
  USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT ON ingest.changes TO awardwise_app;
GRANT UPDATE (status, review_note) ON ingest.changes TO awardwise_app;

-- The ingest system actor (worker, SET LOCAL ROLE awardwise_ingest).
CREATE POLICY feeds_ingest ON ingest.feeds FOR SELECT TO awardwise_ingest USING (true);
CREATE POLICY feeds_ingest_state ON ingest.feeds FOR UPDATE TO awardwise_ingest USING (true) WITH CHECK (true);
GRANT SELECT ON ingest.feeds TO awardwise_ingest;
GRANT UPDATE (next_check_at, last_checked_at, last_outcome, last_document_id, last_etag, last_modified, consecutive_failures)
  ON ingest.feeds TO awardwise_ingest;

CREATE POLICY runs_ingest ON ingest.runs TO awardwise_ingest USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON ingest.runs TO awardwise_ingest;
GRANT UPDATE (status, outcome, document_id, attempts, error, finished_at) ON ingest.runs TO awardwise_ingest;

CREATE POLICY retrievals_ingest_read ON ingest.retrievals FOR SELECT TO awardwise_ingest USING (true);
CREATE POLICY retrievals_ingest_insert ON ingest.retrievals FOR INSERT TO awardwise_ingest WITH CHECK (true);
GRANT SELECT, INSERT ON ingest.retrievals TO awardwise_ingest;

CREATE POLICY changes_ingest_read ON ingest.changes FOR SELECT TO awardwise_ingest USING (true);
CREATE POLICY changes_ingest_insert ON ingest.changes FOR INSERT TO awardwise_ingest WITH CHECK (status = 'open' OR significance = 'format_only');
GRANT SELECT, INSERT ON ingest.changes TO awardwise_ingest;

-- Knowledgebase access for the ingest role: read sources, read and insert
-- retrieved documents only for sources that have a feed. No access to
-- instruments, versions or content.
CREATE POLICY sources_ingest_read ON kb.sources FOR SELECT TO awardwise_ingest USING (true);
GRANT SELECT ON kb.sources TO awardwise_ingest;

CREATE POLICY source_documents_ingest_read ON kb.source_documents FOR SELECT TO awardwise_ingest
  USING (EXISTS (SELECT 1 FROM ingest.feeds f WHERE f.source_id = source_documents.source_id));
CREATE POLICY source_documents_ingest_insert ON kb.source_documents FOR INSERT TO awardwise_ingest
  WITH CHECK (retrieval_method IN ('http', 'api') AND created_by IS NULL
              AND EXISTS (SELECT 1 FROM ingest.feeds f WHERE f.source_id = source_documents.source_id));
GRANT SELECT, INSERT ON kb.source_documents TO awardwise_ingest;
