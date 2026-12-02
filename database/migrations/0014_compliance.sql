-- 0014_compliance
-- Compliance assessments, findings and remediation (Milestone 009, ADR-0020).
--
-- An assessment compares what was paid for one pay period of an employment
-- with the minimum the rules engine calculates (ADR-0017) for the confirmed
-- classification (ADR-0018). It keeps an exact snapshot of its input, pins
-- the knowledgebase version and rule set it used, and is never changed: when
-- the rules covering its period change, a reassessment creates a new
-- assessment with the same input and supersedes the old one.
--
-- Employers create assessments (compliance.manage); reassessments after a rule
-- change are made by the NOLOGIN system role awardwise_compliance.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_compliance') THEN
    CREATE ROLE awardwise_compliance NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_compliance' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'Role awardwise_compliance must be NOLOGIN, NOSUPERUSER and NOBYPASSRLS.';
  END IF;
END
$$;
GRANT awardwise_compliance TO awardwise_app WITH INHERIT FALSE, SET TRUE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members m
              WHERE m.roleid = 'awardwise_compliance'::regrole AND m.member = 'awardwise_app'::regrole AND m.inherit_option) THEN
    RAISE EXCEPTION 'awardwise_app must not inherit awardwise_compliance privileges.';
  END IF;
END
$$;

INSERT INTO tenancy.permissions (key, description) VALUES
  ('compliance.read',   'View compliance assessments, findings and remediation'),
  ('compliance.manage', 'Create assessments and manage remediation');
INSERT INTO tenancy.role_permissions (role_key, permission_key) VALUES
  ('owner', 'compliance.read'), ('owner', 'compliance.manage'),
  ('admin', 'compliance.read'), ('admin', 'compliance.manage'),
  ('hr_manager', 'compliance.read'), ('hr_manager', 'compliance.manage'),
  ('payroll_officer', 'compliance.read'), ('payroll_officer', 'compliance.manage'),
  ('auditor', 'compliance.read');

CREATE SCHEMA compliance;
REVOKE ALL ON SCHEMA compliance FROM PUBLIC;
GRANT USAGE ON SCHEMA compliance TO awardwise_app, awardwise_compliance;
GRANT USAGE ON SCHEMA workforce, classification, kb, app, platform TO awardwise_compliance;
GRANT EXECUTE ON FUNCTION app.current_user_id(), app.current_organisation_id(),
  kb.is_public_version(text, timestamptz), kb.version_as_at(uuid, date, timestamptz), kb.rule_set_as_at(uuid, date, timestamptz)
  TO awardwise_compliance;

CREATE TABLE compliance.assessments (
  organisation_id      uuid          NOT NULL REFERENCES tenancy.organisations (id),
  id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  employment_id        uuid          NOT NULL,
  period_start         date          NOT NULL,
  period_end           date          NOT NULL,
  instrument_id        uuid          REFERENCES kb.instruments (id),
  decision_id          uuid,
  rule_set_id          uuid          REFERENCES kb.rule_sets (id),
  kb_version_id        uuid          REFERENCES kb.instrument_versions (id),
  engine               text          NOT NULL CHECK (length(engine) <= 100),
  input                jsonb         NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  input_sha256         text          NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  result               jsonb         NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  result_sha256        text          NOT NULL CHECK (result_sha256 ~ '^[0-9a-f]{64}$'),
  expected_total       numeric(14,2),
  paid_total           numeric(14,2),
  difference           numeric(14,2),
  overall_category     text          NOT NULL CHECK (overall_category IN ('confirmed_discrepancy', 'potential_discrepancy', 'missing_information', 'unresolved_interpretation', 'no_discrepancy')),
  status               text          NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'superseded')),
  supersedes_id        uuid,
  superseded_by_id     uuid,
  trigger              text          NOT NULL CHECK (trigger IN ('employer', 'rule_change', 'manual_reassessment')),
  created_by           uuid          REFERENCES identity.users (id),
  created_at           timestamptz   NOT NULL DEFAULT now(),
  superseded_at        timestamptz,
  UNIQUE (organisation_id, id),
  CHECK (period_end >= period_start AND period_end - period_start <= 62),
  CHECK ((status = 'superseded') = (superseded_by_id IS NOT NULL)),
  CHECK ((trigger = 'rule_change') = (created_by IS NULL)),
  FOREIGN KEY (organisation_id, employment_id) REFERENCES workforce.employments (organisation_id, id),
  FOREIGN KEY (organisation_id, supersedes_id) REFERENCES compliance.assessments (organisation_id, id),
  FOREIGN KEY (organisation_id, superseded_by_id) REFERENCES compliance.assessments (organisation_id, id)
);
CREATE INDEX assessments_employment_idx ON compliance.assessments (organisation_id, employment_id, period_start DESC);
CREATE INDEX assessments_current_idx ON compliance.assessments (instrument_id, period_start) WHERE status = 'current';
COMMENT ON TABLE compliance.assessments IS 'Immutable except for supersession. Input snapshot, pinned rule set and version, result and hashes (ADR-0020).';

CREATE TABLE compliance.findings (
  organisation_id  uuid          NOT NULL,
  id               uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  assessment_id    uuid          NOT NULL,
  ordinal          integer       NOT NULL CHECK (ordinal >= 0),
  category         text          NOT NULL CHECK (category IN ('confirmed_discrepancy', 'potential_discrepancy', 'missing_information', 'unresolved_interpretation', 'no_discrepancy')),
  code             text          NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{1,62}$'),
  title            text          NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  detail           text          NOT NULL CHECK (length(detail) BETWEEN 1 AND 4000),
  amount           numeric(14,2),
  UNIQUE (organisation_id, id),
  UNIQUE (assessment_id, ordinal),
  FOREIGN KEY (organisation_id, assessment_id) REFERENCES compliance.assessments (organisation_id, id)
);

CREATE TABLE compliance.remediations (
  organisation_id  uuid          NOT NULL,
  id               uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  finding_id       uuid          NOT NULL,
  status           text          NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'dismissed')),
  amount           numeric(14,2) CHECK (amount >= 0),
  note             text          CHECK (length(note) <= 4000),
  resolution_note  text          CHECK (length(resolution_note) <= 4000),
  created_by       uuid          REFERENCES identity.users (id),
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  closed_by        uuid          REFERENCES identity.users (id),
  closed_at        timestamptz,
  UNIQUE (organisation_id, id),
  UNIQUE (organisation_id, finding_id),
  CHECK ((status IN ('resolved', 'dismissed')) = (closed_at IS NOT NULL)),
  CHECK (status NOT IN ('resolved', 'dismissed') OR resolution_note IS NOT NULL),
  FOREIGN KEY (organisation_id, finding_id) REFERENCES compliance.findings (organisation_id, id)
);
CREATE TRIGGER remediations_set_updated_at BEFORE UPDATE ON compliance.remediations FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
CREATE TRIGGER remediations_audit AFTER INSERT OR UPDATE OR DELETE ON compliance.remediations FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

-- Assessments: only supersession may change; the creator and time are the database's.
CREATE FUNCTION compliance.guard_assessment() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'current' OR NEW.superseded_by_id IS NOT NULL THEN
      RAISE EXCEPTION 'New assessments are current' USING ERRCODE = '55000';
    END IF;
    IF NEW.trigger = 'rule_change' THEN
      IF current_user <> 'awardwise_compliance' THEN
        RAISE EXCEPTION 'Only the compliance system actor records reassessments after a rule change' USING ERRCODE = '42501';
      END IF;
      NEW.created_by := NULL;
    ELSE
      IF app.current_user_id() IS NULL THEN
        RAISE EXCEPTION 'An assessment needs a signed-in person' USING ERRCODE = '42501';
      END IF;
      NEW.created_by := app.current_user_id();
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  IF OLD.status = 'superseded' THEN
    RAISE EXCEPTION 'A superseded assessment cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'superseded_by_id' - 'superseded_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'superseded_by_id' - 'superseded_at')
     OR NEW.status <> 'superseded' OR NEW.superseded_by_id IS NULL THEN
    RAISE EXCEPTION 'Assessments are immutable; a reassessment supersedes them' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM compliance.assessments n
                  WHERE n.organisation_id = NEW.organisation_id AND n.id = NEW.superseded_by_id AND n.supersedes_id = NEW.id) THEN
    RAISE EXCEPTION 'An assessment is superseded only by the reassessment that names it' USING ERRCODE = '23514';
  END IF;
  NEW.superseded_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER assessments_guard BEFORE INSERT OR UPDATE ON compliance.assessments FOR EACH ROW EXECUTE FUNCTION compliance.guard_assessment();

-- Findings are written with their assessment, by whoever writes it, and never change.
CREATE FUNCTION compliance.guard_finding() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM compliance.assessments a
                  WHERE a.organisation_id = NEW.organisation_id AND a.id = NEW.assessment_id AND a.created_at = now()) THEN
    RAISE EXCEPTION 'Findings are written in the same transaction as their assessment' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER findings_guard BEFORE INSERT ON compliance.findings FOR EACH ROW EXECUTE FUNCTION compliance.guard_finding();

-- Remediation: open → in_progress → resolved | dismissed (or open → resolved | dismissed). Closed is final.
CREATE FUNCTION compliance.guard_remediation() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'Remediation is recorded by a signed-in person' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' THEN
      RAISE EXCEPTION 'Remediation starts open' USING ERRCODE = '55000';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM compliance.findings f
                    WHERE f.organisation_id = NEW.organisation_id AND f.id = NEW.finding_id
                      AND f.category IN ('confirmed_discrepancy', 'potential_discrepancy')) THEN
      RAISE EXCEPTION 'Remediation is opened only for a discrepancy finding' USING ERRCODE = '23514';
    END IF;
    NEW.created_by := app.current_user_id();
    NEW.created_at := now();
    NEW.closed_at := NULL;
    NEW.closed_by := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('resolved', 'dismissed') THEN
    RAISE EXCEPTION 'Closed remediation cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF NEW.finding_id <> OLD.finding_id OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'The finding and creator of a remediation cannot change' USING ERRCODE = '55000';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'open' AND NEW.status IN ('in_progress', 'resolved', 'dismissed'))
    OR (OLD.status = 'in_progress' AND NEW.status IN ('resolved', 'dismissed'))) THEN
    RAISE EXCEPTION 'Invalid remediation transition: % -> %', OLD.status, NEW.status USING ERRCODE = '55000';
  END IF;
  IF NEW.status IN ('resolved', 'dismissed') THEN
    NEW.closed_by := app.current_user_id();
    NEW.closed_at := now();
  ELSE
    NEW.closed_by := NULL;
    NEW.closed_at := NULL;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER remediations_guard BEFORE INSERT OR UPDATE ON compliance.remediations FOR EACH ROW EXECUTE FUNCTION compliance.guard_remediation();
REVOKE ALL ON FUNCTION compliance.guard_assessment(), compliance.guard_finding(), compliance.guard_remediation() FROM PUBLIC;

ALTER TABLE compliance.assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance.findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance.remediations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON compliance.assessments TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id())) WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY tenant_isolation ON compliance.findings TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id())) WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY tenant_isolation ON compliance.remediations TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id())) WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
GRANT SELECT, INSERT ON compliance.assessments, compliance.findings TO awardwise_app;
GRANT UPDATE (status, superseded_by_id) ON compliance.assessments TO awardwise_app;
GRANT SELECT, INSERT (organisation_id, finding_id, amount, note), UPDATE (status, amount, note, resolution_note) ON compliance.remediations TO awardwise_app;

-- The system role: reassessments after a rule change, across organisations.
CREATE POLICY compliance_actor ON compliance.assessments TO awardwise_compliance USING (true) WITH CHECK (true);
CREATE POLICY compliance_actor ON compliance.findings TO awardwise_compliance USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON compliance.assessments, compliance.findings TO awardwise_compliance;
GRANT UPDATE (status, superseded_by_id) ON compliance.assessments TO awardwise_compliance;
GRANT INSERT, SELECT (id, event_id, occurred_at) ON platform.outbox_events TO awardwise_compliance;
-- What a reassessment reads: published rules and content (the input is the assessment's own snapshot).
CREATE POLICY instruments_compliance_read ON kb.instruments FOR SELECT TO awardwise_compliance USING (true);
CREATE POLICY versions_compliance_read ON kb.instrument_versions FOR SELECT TO awardwise_compliance USING (kb.is_public_version(status, published_at));
CREATE POLICY rule_sets_compliance_read ON kb.rule_sets FOR SELECT TO awardwise_compliance USING (kb.is_public_version(status, published_at));
GRANT SELECT ON kb.instruments, kb.instrument_versions, kb.rule_sets TO awardwise_compliance;
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clauses', 'definitions', 'cross_references', 'classifications', 'pay_components'] LOOP
    EXECUTE format($p$CREATE POLICY content_compliance_read ON kb.%I FOR SELECT TO awardwise_compliance
      USING (EXISTS (SELECT 1 FROM kb.instrument_versions v
                      WHERE v.id = %I.instrument_version_id AND kb.is_public_version(v.status, v.published_at)))$p$, t, t);
    EXECUTE format('GRANT SELECT ON kb.%I TO awardwise_compliance', t);
  END LOOP;
END
$$;
