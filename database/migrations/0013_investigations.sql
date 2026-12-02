-- 0013_investigations
-- AI-assisted investigations of award changes for employees (ADR-0019).
--
-- AwardWise compiles each case (what changes for an employment's
-- classification in a new award version or draft; whether the employee is due
-- to move classification) from its own data, sends it to the local Evidence
-- Desk investigation service, and keeps the exact input, the result, the
-- execution trace and their hashes here.
--
-- Every write is made by the NOLOGIN system role awardwise_investigate, which
-- the app role may assume (SET LOCAL ROLE) but does not inherit. The app role
-- only READS: an organisation's members with investigations.read, and the
-- employee over a verified link to the employment.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_investigate') THEN
    CREATE ROLE awardwise_investigate NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_investigate' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'Role awardwise_investigate must be NOLOGIN, NOSUPERUSER and NOBYPASSRLS.';
  END IF;
END
$$;
GRANT awardwise_investigate TO awardwise_app WITH INHERIT FALSE, SET TRUE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members m
              WHERE m.roleid = 'awardwise_investigate'::regrole AND m.member = 'awardwise_app'::regrole AND m.inherit_option) THEN
    RAISE EXCEPTION 'awardwise_app must not inherit awardwise_investigate privileges.';
  END IF;
END
$$;

INSERT INTO tenancy.permissions (key, description) VALUES
  ('investigations.read',   'View AI-assisted investigations of award changes and their evidence'),
  ('investigations.manage', 'Request investigations of award changes');
INSERT INTO tenancy.role_permissions (role_key, permission_key) VALUES
  ('owner', 'investigations.read'), ('owner', 'investigations.manage'),
  ('admin', 'investigations.read'), ('admin', 'investigations.manage'),
  ('hr_manager', 'investigations.read'), ('hr_manager', 'investigations.manage'),
  ('payroll_officer', 'investigations.read'),
  ('auditor', 'investigations.read');

CREATE SCHEMA investigation;
REVOKE ALL ON SCHEMA investigation FROM PUBLIC;
GRANT USAGE ON SCHEMA investigation TO awardwise_app, awardwise_investigate;
GRANT USAGE ON SCHEMA workforce, classification, kb, ingest, app, platform TO awardwise_investigate;
-- A finished run emits investigation.completed in the same transaction (transactional outbox).
GRANT INSERT, SELECT (id, event_id, occurred_at) ON platform.outbox_events TO awardwise_investigate;
GRANT EXECUTE ON FUNCTION app.current_user_id(), app.current_organisation_id(),
  kb.is_public_version(text, timestamptz), kb.version_as_at(uuid, date, timestamptz), kb.rule_set_as_at(uuid, date, timestamptz)
  TO awardwise_investigate;

CREATE TABLE investigation.cases (
  organisation_id  uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employment_id    uuid        NOT NULL,
  kind             text        NOT NULL CHECK (kind IN ('award_change', 'progression')),
  -- What the case is about: the instrument and effective date of the change,
  -- or the classification decision under review. One case per subject.
  subject          text        NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  title            text        NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  raised_by_role   text        NOT NULL CHECK (raised_by_role IN ('system', 'employer', 'employee')),
  raised_by        uuid        REFERENCES identity.users (id),
  latest_run_id    uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  UNIQUE (organisation_id, employment_id, kind, subject),
  CHECK ((raised_by_role = 'system') = (raised_by IS NULL)),
  FOREIGN KEY (organisation_id, employment_id) REFERENCES workforce.employments (organisation_id, id)
);
CREATE TRIGGER cases_set_updated_at BEFORE UPDATE ON investigation.cases FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();

CREATE TABLE investigation.runs (
  organisation_id        uuid        NOT NULL,
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id                uuid        NOT NULL,
  trigger                text        NOT NULL CHECK (trigger IN ('new_version', 'draft_extraction', 'classification_decision', 'employer_request', 'employee_question')),
  input                  jsonb       NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  input_sha256           text        NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  "references"           jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof("references") = 'object'),
  status                 text        NOT NULL DEFAULT 'pending'
                                     CHECK (status IN ('pending', 'submitted', 'completed', 'failed', 'not_configured')),
  service_job_id         text        CHECK (length(service_job_id) <= 100),
  service_version        text        CHECK (length(service_version) <= 200),
  reasoner               jsonb,
  result                 jsonb,
  result_sha256          text        CHECK (result_sha256 ~ '^[0-9a-f]{64}$'),
  trace                  jsonb,
  conclusion_state       text        CHECK (conclusion_state IN ('supported', 'leading', 'unresolved')),
  conclusion_hypothesis  text,
  conclusion_statement   text,
  headline               text,
  error                  text        CHECK (length(error) <= 2000),
  submissions            integer     NOT NULL DEFAULT 0 CHECK (submissions >= 0),
  requested_at           timestamptz NOT NULL DEFAULT now(),
  submitted_at           timestamptz,
  completed_at           timestamptz,
  UNIQUE (organisation_id, id),
  CHECK ((status = 'completed') = (result IS NOT NULL AND result_sha256 IS NOT NULL)),
  FOREIGN KEY (organisation_id, case_id) REFERENCES investigation.cases (organisation_id, id)
);
CREATE INDEX runs_case_idx ON investigation.runs (organisation_id, case_id, requested_at DESC);
COMMENT ON TABLE investigation.runs IS 'One investigation of a case: the exact input sent to the service, its result and trace, with hashes (ADR-0019). A completed run is never changed.';

-- A completed or failed run is final.
CREATE FUNCTION investigation.guard_run() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF OLD.status IN ('completed', 'failed', 'not_configured') THEN
    RAISE EXCEPTION 'A finished investigation run cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF NEW.input IS DISTINCT FROM OLD.input OR NEW.input_sha256 IS DISTINCT FROM OLD.input_sha256
     OR NEW."references" IS DISTINCT FROM OLD."references" OR NEW.case_id IS DISTINCT FROM OLD.case_id THEN
    RAISE EXCEPTION 'The input of an investigation run cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER runs_guard BEFORE UPDATE ON investigation.runs FOR EACH ROW EXECUTE FUNCTION investigation.guard_run();
REVOKE ALL ON FUNCTION investigation.guard_run() FROM PUBLIC;

ALTER TABLE investigation.cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE investigation.runs ENABLE ROW LEVEL SECURITY;

-- The organisation (members with investigations.read: checked by the API) and
-- the employee over a verified link to the employment.
CREATE POLICY tenant_isolation ON investigation.cases FOR SELECT TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY tenant_isolation ON investigation.runs FOR SELECT TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY cases_linked_read ON investigation.cases FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employments e JOIN workforce.employment_links l
                   ON l.organisation_id = e.organisation_id AND l.employee_record_id = e.employee_record_id
                  WHERE e.organisation_id = cases.organisation_id AND e.id = cases.employment_id
                    AND l.user_id = (SELECT app.current_user_id()) AND l.status = 'verified'));
CREATE POLICY runs_linked_read ON investigation.runs FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM investigation.cases c
                  WHERE c.organisation_id = runs.organisation_id AND c.id = runs.case_id));
GRANT SELECT ON investigation.cases, investigation.runs TO awardwise_app;

-- The system role: all writes.
CREATE POLICY investigate_all ON investigation.cases TO awardwise_investigate USING (true) WITH CHECK (true);
CREATE POLICY investigate_all ON investigation.runs TO awardwise_investigate USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON investigation.cases, investigation.runs TO awardwise_investigate;

-- What the case compilers read (nothing else; never writes).
CREATE POLICY employments_investigate_read ON workforce.employments FOR SELECT TO awardwise_investigate USING (true);
GRANT SELECT (organisation_id, id, employee_record_id, employment_type, start_date, end_date) ON workforce.employments TO awardwise_investigate;
CREATE POLICY requests_investigate_read ON classification.requests FOR SELECT TO awardwise_investigate USING (true);
CREATE POLICY decisions_investigate_read ON classification.decisions FOR SELECT TO awardwise_investigate USING (true);
GRANT SELECT ON classification.requests, classification.decisions TO awardwise_investigate;
CREATE POLICY instruments_investigate_read ON kb.instruments FOR SELECT TO awardwise_investigate USING (true);
CREATE POLICY versions_investigate_read ON kb.instrument_versions FOR SELECT TO awardwise_investigate
  USING (kb.is_public_version(status, published_at));
CREATE POLICY rule_sets_investigate_read ON kb.rule_sets FOR SELECT TO awardwise_investigate
  USING (kb.is_public_version(status, published_at));
GRANT SELECT ON kb.instruments, kb.instrument_versions, kb.rule_sets TO awardwise_investigate;
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clauses', 'classifications', 'pay_components'] LOOP
    EXECUTE format($p$CREATE POLICY content_investigate_read ON kb.%I FOR SELECT TO awardwise_investigate
      USING (EXISTS (SELECT 1 FROM kb.instrument_versions v
                      WHERE v.id = %I.instrument_version_id AND kb.is_public_version(v.status, v.published_at)))$p$, t, t);
    EXECUTE format('GRANT SELECT ON kb.%I TO awardwise_investigate', t);
  END LOOP;
END
$$;
-- Draft extractions that passed validation (a prediction before publication).
CREATE POLICY extractions_investigate_read ON ingest.extractions FOR SELECT TO awardwise_investigate
  USING (status IN ('ready', 'proposed', 'auto_published'));
GRANT SELECT (id, status, instrument_type, instrument_code, instrument_id, effective_from, output, proposed_version_id, completed_at)
  ON ingest.extractions TO awardwise_investigate;
