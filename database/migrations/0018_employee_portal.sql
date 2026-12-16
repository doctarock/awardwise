-- 0018_employee_portal
-- The employee portal (Milestone 012, ADR-0027).
--
-- What an employee may read of an employer's records is decided here, by RLS,
-- and only over a VERIFIED link to their own employee record (ADR-0014):
--   * classification requests and decisions on their own employments;
--   * the workplaces of their own employments;
--   * pay assessments the employer has SHARED with them (with findings and the
--     remediation of those findings). Sharing is an explicit, append-only
--     act; a reassessment of a shared assessment is shared automatically.
-- Employees never write the employer's records. The one thing they create in
-- an employer's space here is a DISPUTE: a statement, over their own verified
-- link, that another member of the organisation must answer.

-- ---------------------------------------------------------------------------
-- Classification: requests and decisions on the person's own employments
-- ---------------------------------------------------------------------------
CREATE POLICY requests_linked_read ON classification.requests FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employments e JOIN workforce.employment_links l
                   ON l.organisation_id = e.organisation_id AND l.employee_record_id = e.employee_record_id
                  WHERE e.organisation_id = requests.organisation_id AND e.id = requests.employment_id
                    AND l.user_id = (SELECT app.current_user_id()) AND l.status = 'verified'));
-- Requests are filtered by their own policies, so this follows them.
CREATE POLICY decisions_linked_read ON classification.decisions FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM classification.requests r
                  WHERE r.organisation_id = decisions.organisation_id AND r.id = decisions.request_id));

-- Workplaces of employments the person can see.
CREATE POLICY workplaces_linked_read ON tenancy.workplaces FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employments e
                  WHERE e.organisation_id = workplaces.organisation_id AND e.workplace_id = workplaces.id));

-- ---------------------------------------------------------------------------
-- Sharing an assessment with the employee
-- ---------------------------------------------------------------------------
CREATE TABLE compliance.assessment_releases (
  organisation_id   uuid        NOT NULL,
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  assessment_id     uuid        NOT NULL,
  employment_id     uuid        NOT NULL,
  released_by       uuid        REFERENCES identity.users (id),
  released_at       timestamptz NOT NULL DEFAULT now(),
  carried_from_id   uuid,
  UNIQUE (organisation_id, id),
  UNIQUE (organisation_id, assessment_id),
  CHECK ((released_by IS NULL) = (carried_from_id IS NOT NULL)),
  FOREIGN KEY (organisation_id, assessment_id) REFERENCES compliance.assessments (organisation_id, id),
  FOREIGN KEY (organisation_id, employment_id) REFERENCES workforce.employments (organisation_id, id),
  FOREIGN KEY (organisation_id, carried_from_id) REFERENCES compliance.assessments (organisation_id, id)
);
CREATE INDEX assessment_releases_employment_idx ON compliance.assessment_releases (organisation_id, employment_id);
COMMENT ON TABLE compliance.assessment_releases IS
  'An assessment shared with the employee (ADR-0027). Append-only: once shared it stays shared. A reassessment of a shared assessment is shared automatically (carried_from_id).';

-- A person shares a current assessment; a carried release follows a reassessment of a shared one.
CREATE FUNCTION compliance.guard_release() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_assessment compliance.assessments%ROWTYPE;
BEGIN
  SELECT * INTO v_assessment FROM compliance.assessments WHERE organisation_id = NEW.organisation_id AND id = NEW.assessment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such assessment' USING ERRCODE = '23503';
  END IF;
  NEW.employment_id := v_assessment.employment_id;
  NEW.released_at := now();
  IF NEW.carried_from_id IS NULL THEN
    IF app.current_user_id() IS NULL THEN
      RAISE EXCEPTION 'Sharing an assessment needs a signed-in person' USING ERRCODE = '42501';
    END IF;
    IF v_assessment.status <> 'current' THEN
      RAISE EXCEPTION 'Only a current assessment can be shared' USING ERRCODE = '55000';
    END IF;
    NEW.released_by := app.current_user_id();
  ELSE
    IF v_assessment.supersedes_id IS DISTINCT FROM NEW.carried_from_id OR NOT EXISTS (
      SELECT 1 FROM compliance.assessment_releases r WHERE r.organisation_id = NEW.organisation_id AND r.assessment_id = NEW.carried_from_id) THEN
      RAISE EXCEPTION 'A release is carried only to the reassessment of a shared assessment' USING ERRCODE = '23514';
    END IF;
    NEW.released_by := NULL;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER assessment_releases_guard BEFORE INSERT ON compliance.assessment_releases FOR EACH ROW EXECUTE FUNCTION compliance.guard_release();
CREATE TRIGGER assessment_releases_history AFTER INSERT OR UPDATE OR DELETE ON compliance.assessment_releases FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

-- A reassessment (by an employer or by the compliance system actor) of a shared assessment is shared too.
CREATE FUNCTION compliance.carry_release() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF EXISTS (SELECT 1 FROM compliance.assessment_releases r WHERE r.organisation_id = NEW.organisation_id AND r.assessment_id = NEW.supersedes_id) THEN
    INSERT INTO compliance.assessment_releases (organisation_id, assessment_id, employment_id, carried_from_id)
    VALUES (NEW.organisation_id, NEW.id, NEW.employment_id, NEW.supersedes_id);
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER assessments_carry_release AFTER INSERT ON compliance.assessments
  FOR EACH ROW WHEN (NEW.supersedes_id IS NOT NULL) EXECUTE FUNCTION compliance.carry_release();
REVOKE ALL ON FUNCTION compliance.guard_release(), compliance.carry_release() FROM PUBLIC;

ALTER TABLE compliance.assessment_releases ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON compliance.assessment_releases TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id())) WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY compliance_actor ON compliance.assessment_releases TO awardwise_compliance USING (true) WITH CHECK (true);
-- The employee: releases of their own employments over a verified link.
CREATE POLICY releases_linked_read ON compliance.assessment_releases FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employments e JOIN workforce.employment_links l
                   ON l.organisation_id = e.organisation_id AND l.employee_record_id = e.employee_record_id
                  WHERE e.organisation_id = assessment_releases.organisation_id AND e.id = assessment_releases.employment_id
                    AND l.user_id = (SELECT app.current_user_id()) AND l.status = 'verified'));
-- Append-only.
GRANT SELECT, INSERT (organisation_id, assessment_id, employment_id, carried_from_id) ON compliance.assessment_releases TO awardwise_app, awardwise_compliance;

-- Shared assessments, their findings and the remediation of those findings.
-- Each follows the policies of the table it names, so access ends with the link.
CREATE POLICY assessments_linked_read ON compliance.assessments FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM compliance.assessment_releases r
                  WHERE r.organisation_id = assessments.organisation_id AND r.assessment_id = assessments.id));
CREATE POLICY findings_linked_read ON compliance.findings FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM compliance.assessments a
                  WHERE a.organisation_id = findings.organisation_id AND a.id = findings.assessment_id));
CREATE POLICY remediations_linked_read ON compliance.remediations FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM compliance.findings f
                  WHERE f.organisation_id = remediations.organisation_id AND f.id = remediations.finding_id));

-- ---------------------------------------------------------------------------
-- Disputes: the employee's statement that something about their employment is wrong
-- ---------------------------------------------------------------------------
CREATE TABLE workforce.disputes (
  organisation_id     uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id             uuid        NOT NULL,
  employee_record_id  uuid        NOT NULL,
  employment_id       uuid,
  subject             text        NOT NULL CHECK (subject IN ('classification', 'pay', 'progression', 'entitlement', 'other')),
  assessment_id       uuid,
  period_start        date,
  period_end          date,
  statement           text        NOT NULL CHECK (length(btrim(statement)) BETWEEN 1 AND 4000),
  status              text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'withdrawn')),
  outcome             text        CHECK (outcome IN ('agreed', 'partly_agreed', 'not_agreed')),
  response            text        CHECK (length(btrim(response)) BETWEEN 1 AND 4000),
  raised_by           uuid        NOT NULL REFERENCES identity.users (id),
  raised_at           timestamptz NOT NULL DEFAULT now(),
  resolved_by         uuid        REFERENCES identity.users (id),
  closed_at           timestamptz,
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, link_id) REFERENCES workforce.employment_links (organisation_id, id),
  FOREIGN KEY (organisation_id, employee_record_id) REFERENCES workforce.employee_records (organisation_id, id),
  FOREIGN KEY (organisation_id, employment_id) REFERENCES workforce.employments (organisation_id, id),
  FOREIGN KEY (organisation_id, assessment_id) REFERENCES compliance.assessments (organisation_id, id),
  CHECK (period_end IS NULL OR period_start IS NULL OR period_end >= period_start),
  CHECK (assessment_id IS NULL OR employment_id IS NOT NULL),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  CHECK ((status = 'resolved') = (outcome IS NOT NULL)),
  CHECK ((status = 'resolved') = (resolved_by IS NOT NULL)),
  CHECK (status <> 'resolved' OR response IS NOT NULL),
  CHECK (resolved_by IS DISTINCT FROM raised_by)
);
CREATE INDEX disputes_open_idx ON workforce.disputes (organisation_id, raised_at) WHERE status = 'open';
CREATE INDEX disputes_raised_by_idx ON workforce.disputes (raised_by, raised_at DESC);
COMMENT ON TABLE workforce.disputes IS
  'An employee''s dispute about their classification, pay, progression or entitlements (ADR-0027). Raised over their own verified link; answered by another member of the organisation.';

CREATE FUNCTION workforce.guard_dispute() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_user uuid := app.current_user_id();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'a user context is required' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM workforce.employment_links l
       WHERE l.organisation_id = NEW.organisation_id AND l.id = NEW.link_id AND l.employee_record_id = NEW.employee_record_id
         AND l.user_id = v_user AND l.status = 'verified'
    ) THEN
      RAISE EXCEPTION 'A dispute can only be raised over your own verified link.' USING ERRCODE = '42501';
    END IF;
    IF NEW.employment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM workforce.employments e
       WHERE e.organisation_id = NEW.organisation_id AND e.id = NEW.employment_id AND e.employee_record_id = NEW.employee_record_id
    ) THEN
      RAISE EXCEPTION 'The employment is not one of yours.' USING ERRCODE = '23514';
    END IF;
    -- Read with the person's own access: only an assessment shared with them is found.
    IF NEW.assessment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM compliance.assessments a
       WHERE a.organisation_id = NEW.organisation_id AND a.id = NEW.assessment_id AND a.employment_id = NEW.employment_id
    ) THEN
      RAISE EXCEPTION 'The assessment is not one shared with you for this employment.' USING ERRCODE = '23514';
    END IF;
    NEW.raised_by := v_user;
    NEW.raised_at := now();
    NEW.status := 'open';
    NEW.outcome := NULL;
    NEW.response := NULL;
    NEW.resolved_by := NULL;
    NEW.closed_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'open' THEN
    RAISE EXCEPTION 'This dispute is closed.' USING ERRCODE = '55000';
  END IF;
  IF NEW.status = 'withdrawn' THEN
    IF v_user <> OLD.raised_by THEN
      RAISE EXCEPTION 'Only the person who raised a dispute can withdraw it.' USING ERRCODE = '42501';
    END IF;
    NEW.outcome := NULL;
    NEW.response := NULL;
    NEW.resolved_by := NULL;
  ELSIF NEW.status = 'resolved' THEN
    IF app.current_organisation_id() IS DISTINCT FROM OLD.organisation_id OR v_user = OLD.raised_by THEN
      RAISE EXCEPTION 'Only another member of the organisation can answer a dispute.' USING ERRCODE = '42501';
    END IF;
    IF NEW.outcome IS NULL OR nullif(btrim(NEW.response), '') IS NULL THEN
      RAISE EXCEPTION 'An answer needs an outcome and a response.' USING ERRCODE = '55000';
    END IF;
    NEW.resolved_by := v_user;
  ELSE
    RAISE EXCEPTION 'A dispute cannot go from % to %.', OLD.status, NEW.status USING ERRCODE = '55000';
  END IF;
  NEW.closed_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER disputes_guard BEFORE INSERT OR UPDATE ON workforce.disputes FOR EACH ROW EXECUTE FUNCTION workforce.guard_dispute();
CREATE TRIGGER disputes_history AFTER INSERT OR UPDATE OR DELETE ON workforce.disputes FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');
REVOKE ALL ON FUNCTION workforce.guard_dispute() FROM PUBLIC;

ALTER TABLE workforce.disputes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workforce.disputes TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id())) WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY disputes_self_read ON workforce.disputes FOR SELECT TO awardwise_app
  USING (raised_by = (SELECT app.current_user_id()));
CREATE POLICY disputes_self_insert ON workforce.disputes FOR INSERT TO awardwise_app
  WITH CHECK (raised_by = (SELECT app.current_user_id()));
CREATE POLICY disputes_self_update ON workforce.disputes FOR UPDATE TO awardwise_app
  USING (raised_by = (SELECT app.current_user_id())) WITH CHECK (raised_by = (SELECT app.current_user_id()));
GRANT SELECT, INSERT (organisation_id, link_id, employee_record_id, employment_id, subject, assessment_id, period_start, period_end, statement),
      UPDATE (status, outcome, response) ON workforce.disputes TO awardwise_app;

-- The notify role addresses disputes (never their statement or response).
CREATE POLICY disputes_notify_read ON workforce.disputes FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (organisation_id, id, raised_by, status, outcome) ON workforce.disputes TO awardwise_notify;
