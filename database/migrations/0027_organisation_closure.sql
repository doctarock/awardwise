-- 0027_organisation_closure: closing and deleting an organisation, and the
-- 7-year limit on employee and pay records (Milestone 015, ADR-0035).
--
-- * An owner closes an organisation (tenancy.close_organisation). From that
--   moment no member can use it: app.current_organisation_id() is NULL for a
--   closed organisation, so every tenant policy matches nothing. Linked
--   employees can still read and download what they could see before, but
--   cannot raise anything new.
-- * An owner can reopen it for 30 days (tenancy.reopen_organisation). After
--   that it is deleted, with every record it holds and their row history
--   (tenancy.delete_organisation). Its audit events stay: they hold
--   identifiers, not names or values.
-- * In organisations that stay open, an employee record is deleted 7 years
--   after the last of its employments ended, with everything about those
--   employments; a pay run 7 years after its period ended, with its lines; and
--   a sync run with its uploads 7 years after it ran, once nothing refers to
--   it. The Fair Work Act 2009 (s 535) requires employers to keep employee
--   records for 7 years; AwardWise keeps them no longer.
-- * tenancy.apply_record_retention() does both, in batches. The worker runs
--   it with the other retention limits (ADR-0033). The periods are fixed here.

ALTER TABLE tenancy.organisations
  ADD COLUMN closed_at    timestamptz,
  ADD COLUMN closed_by    uuid REFERENCES identity.users (id),
  ADD COLUMN delete_after timestamptz;

-- Organisations closed with their only owner's account (ADR-0029) are empty.
UPDATE tenancy.organisations SET closed_at = updated_at, delete_after = updated_at + interval '30 days' WHERE status = 'closed';

ALTER TABLE tenancy.organisations
  ADD CONSTRAINT organisations_closed CHECK ((status = 'closed') = (closed_at IS NOT NULL) AND (closed_at IS NULL) = (delete_after IS NULL));
CREATE INDEX organisations_delete_after_idx ON tenancy.organisations (delete_after) WHERE status = 'closed';
COMMENT ON COLUMN tenancy.organisations.delete_after IS 'When a closed organisation and all its records are deleted (30 days after closing, ADR-0035). It can be reopened until then.';

-- When it closes and when it is deleted are set here, whoever closes it.
CREATE FUNCTION tenancy.guard_organisation_status() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.closed_at := CASE WHEN NEW.status = 'closed' THEN now() END;
    NEW.closed_by := NULL;
    NEW.delete_after := CASE WHEN NEW.status = 'closed' THEN now() + interval '30 days' END;
  ELSIF NEW.status = 'closed' AND OLD.status <> 'closed' THEN
    NEW.closed_at := now();
    NEW.closed_by := nullif(current_setting('app.user_id', true), '')::uuid;
    NEW.delete_after := now() + interval '30 days';
  ELSIF NEW.status <> 'closed' AND OLD.status = 'closed' THEN
    IF OLD.delete_after <= now() THEN
      RAISE EXCEPTION 'This organisation is past its deletion date and cannot be reopened' USING ERRCODE = '55000';
    END IF;
    NEW.closed_at := NULL;
    NEW.closed_by := NULL;
    NEW.delete_after := NULL;
  ELSE
    NEW.closed_at := OLD.closed_at;
    NEW.closed_by := OLD.closed_by;
    NEW.delete_after := OLD.delete_after;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION tenancy.guard_organisation_status() FROM PUBLIC;
CREATE TRIGGER organisations_status_guard BEFORE INSERT OR UPDATE ON tenancy.organisations FOR EACH ROW EXECUTE FUNCTION tenancy.guard_organisation_status();

-- Employees cannot raise anything new with a closed organisation: nobody
-- there could answer it.
CREATE FUNCTION tenancy.guard_organisation_open() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF EXISTS (SELECT 1 FROM tenancy.organisations o WHERE o.id = NEW.organisation_id AND o.status = 'closed') THEN
    RAISE EXCEPTION 'This employer has closed its organisation in AwardWise' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION tenancy.guard_organisation_open() FROM PUBLIC;
CREATE TRIGGER change_requests_organisation_open BEFORE INSERT ON workforce.change_requests FOR EACH ROW EXECUTE FUNCTION tenancy.guard_organisation_open();
CREATE TRIGGER disputes_organisation_open BEFORE INSERT ON workforce.disputes FOR EACH ROW EXECUTE FUNCTION tenancy.guard_organisation_open();
CREATE TRIGGER evidence_shares_organisation_open BEFORE INSERT ON personal.evidence_shares FOR EACH ROW EXECUTE FUNCTION tenancy.guard_organisation_open();

-- ---------------------------------------------------------------------------
-- Closing and reopening. SECURITY DEFINER (reviewed allow-list): the
-- application role cannot change an organisation's status. Both act only for
-- an active owner with an active account; the API checks the password (and
-- the second factor) first and records the audit event while it still can.
-- ---------------------------------------------------------------------------
CREATE FUNCTION tenancy.close_organisation(p_org uuid) RETURNS timestamptz
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_after timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenancy.memberships m JOIN identity.users u ON u.id = m.user_id
                  WHERE m.organisation_id = p_org AND m.user_id = app.current_user_id()
                    AND m.role_key = 'owner' AND m.status = 'active' AND u.status = 'active') THEN
    RAISE EXCEPTION 'Only an owner can close an organisation' USING ERRCODE = '42501';
  END IF;
  UPDATE tenancy.organisations SET status = 'closed' WHERE id = p_org AND status <> 'closed' RETURNING delete_after INTO v_after;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This organisation is already closed' USING ERRCODE = '55000';
  END IF;
  RETURN v_after;
END
$$;

CREATE FUNCTION tenancy.reopen_organisation(p_org uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenancy.memberships m JOIN identity.users u ON u.id = m.user_id
                  WHERE m.organisation_id = p_org AND m.user_id = app.current_user_id()
                    AND m.role_key = 'owner' AND m.status = 'active' AND u.status = 'active') THEN
    RAISE EXCEPTION 'Only an owner can reopen an organisation' USING ERRCODE = '42501';
  END IF;
  UPDATE tenancy.organisations SET status = 'active' WHERE id = p_org AND status = 'closed';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This organisation is not closed' USING ERRCODE = '55000';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Deleting. Not granted to the application: called by
-- tenancy.apply_record_retention(), and by a restore for organisations
-- deleted since the backup (ADR-0030).
-- ---------------------------------------------------------------------------

-- Everything about some employee records of one organisation, and its row
-- history. Returns the number of employee records deleted.
CREATE FUNCTION workforce.delete_employee_records(p_org uuid, p_records uuid[]) RETURNS integer
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_employments uuid[];
  v_links       uuid[];
  v_assessments uuid[];
  v_rows        uuid[] := '{}';
  v_ids         uuid[];
  n             integer;
BEGIN
  SELECT coalesce(array_agg(id), '{}') INTO v_employments FROM workforce.employments WHERE organisation_id = p_org AND employee_record_id = ANY(p_records);
  SELECT coalesce(array_agg(id), '{}') INTO v_links FROM workforce.employment_links WHERE organisation_id = p_org AND employee_record_id = ANY(p_records);
  SELECT coalesce(array_agg(id), '{}') INTO v_assessments FROM compliance.assessments WHERE organisation_id = p_org AND employment_id = ANY(v_employments);

  DELETE FROM progression.reviews WHERE organisation_id = p_org AND employment_id = ANY(v_employments);
  WITH d AS (DELETE FROM personal.evidence_shares WHERE organisation_id = p_org AND link_id = ANY(v_links) RETURNING id)
    SELECT v_rows || coalesce(array_agg(id), '{}') INTO v_rows FROM d;
  WITH d AS (DELETE FROM compliance.assessment_releases
              WHERE organisation_id = p_org AND (employment_id = ANY(v_employments) OR assessment_id = ANY(v_assessments) OR carried_from_id = ANY(v_assessments)) RETURNING id)
    SELECT v_rows || coalesce(array_agg(id), '{}') INTO v_rows FROM d;
  WITH d AS (DELETE FROM workforce.disputes WHERE organisation_id = p_org AND employee_record_id = ANY(p_records) RETURNING id)
    SELECT v_rows || coalesce(array_agg(id), '{}') INTO v_rows FROM d;
  WITH d AS (DELETE FROM compliance.remediations r USING compliance.findings f
              WHERE r.organisation_id = p_org AND f.organisation_id = p_org AND r.finding_id = f.id AND f.assessment_id = ANY(v_assessments) RETURNING r.id)
    SELECT v_rows || coalesce(array_agg(id), '{}') INTO v_rows FROM d;
  DELETE FROM compliance.findings WHERE organisation_id = p_org AND assessment_id = ANY(v_assessments);
  DELETE FROM compliance.assessments WHERE organisation_id = p_org AND id = ANY(v_assessments);
  DELETE FROM classification.decisions d USING classification.requests r
   WHERE d.organisation_id = p_org AND r.organisation_id = p_org AND d.request_id = r.id AND r.employment_id = ANY(v_employments);
  DELETE FROM classification.ai_suggestions s USING classification.requests r
   WHERE s.organisation_id = p_org AND r.organisation_id = p_org AND s.request_id = r.id AND r.employment_id = ANY(v_employments);
  DELETE FROM classification.requests WHERE organisation_id = p_org AND employment_id = ANY(v_employments);
  DELETE FROM investigation.runs x USING investigation.cases k
   WHERE x.organisation_id = p_org AND k.organisation_id = p_org AND x.case_id = k.id AND k.employment_id = ANY(v_employments);
  DELETE FROM investigation.cases WHERE organisation_id = p_org AND employment_id = ANY(v_employments);
  WITH d AS (DELETE FROM payroll.employee_matches WHERE organisation_id = p_org AND employment_id = ANY(v_employments) RETURNING id)
    SELECT v_rows || coalesce(array_agg(id), '{}') INTO v_rows FROM d;
  WITH d AS (DELETE FROM workforce.change_requests WHERE organisation_id = p_org AND employee_record_id = ANY(p_records) RETURNING id)
    SELECT v_rows || coalesce(array_agg(id), '{}') INTO v_rows FROM d;
  DELETE FROM workforce.employment_links WHERE organisation_id = p_org AND id = ANY(v_links);
  SELECT coalesce(array_agg(id), '{}') INTO v_ids FROM workforce.invitations WHERE organisation_id = p_org AND employee_record_id = ANY(p_records);
  DELETE FROM notify.email_messages WHERE invitation_id = ANY(v_ids);
  DELETE FROM workforce.invitations WHERE id = ANY(v_ids);
  DELETE FROM workforce.employments WHERE organisation_id = p_org AND id = ANY(v_employments);
  DELETE FROM workforce.employee_records WHERE organisation_id = p_org AND id = ANY(p_records);
  GET DIAGNOSTICS n = ROW_COUNT;

  -- The history of every row deleted here, including the deletions themselves.
  DELETE FROM audit.row_changes
   WHERE organisation_id = p_org AND row_id = ANY(p_records || v_employments || v_links || v_rows);
  RETURN n;
END
$$;

-- A whole organisation. Returns what was deleted, by kind.
CREATE FUNCTION tenancy.delete_organisation(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_records integer;
  v_pay     integer;
  v_members integer;
BEGIN
  PERFORM 1 FROM tenancy.organisations WHERE id = p_org FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Closed accounts kept their name only for organisations that still exist (ADR-0029).
  UPDATE identity.users u SET display_name = 'Closed account'
   WHERE u.status = 'closed' AND u.display_name <> 'Closed account'
     AND EXISTS (SELECT 1 FROM tenancy.memberships m WHERE m.organisation_id = p_org AND m.user_id = u.id)
     AND NOT EXISTS (SELECT 1 FROM tenancy.memberships m WHERE m.organisation_id <> p_org AND m.user_id = u.id)
     AND NOT EXISTS (SELECT 1 FROM identity.platform_admins a WHERE a.user_id = u.id);

  v_records := workforce.delete_employee_records(p_org, ARRAY(SELECT id FROM workforce.employee_records WHERE organisation_id = p_org));
  -- What does not belong to an employee record.
  DELETE FROM progression.reviews WHERE organisation_id = p_org;
  DELETE FROM personal.evidence_shares WHERE organisation_id = p_org;
  DELETE FROM compliance.assessment_releases WHERE organisation_id = p_org;
  DELETE FROM workforce.disputes WHERE organisation_id = p_org;
  DELETE FROM compliance.remediations WHERE organisation_id = p_org;
  DELETE FROM compliance.findings WHERE organisation_id = p_org;
  DELETE FROM compliance.assessments WHERE organisation_id = p_org;
  DELETE FROM classification.decisions WHERE organisation_id = p_org;
  DELETE FROM classification.ai_suggestions WHERE organisation_id = p_org;
  DELETE FROM classification.requests WHERE organisation_id = p_org;
  DELETE FROM investigation.runs WHERE organisation_id = p_org;
  DELETE FROM investigation.cases WHERE organisation_id = p_org;
  DELETE FROM payroll.timesheet_entries WHERE organisation_id = p_org;
  DELETE FROM payroll.pay_lines WHERE organisation_id = p_org;
  DELETE FROM payroll.pay_runs WHERE organisation_id = p_org;
  GET DIAGNOSTICS v_pay = ROW_COUNT;
  DELETE FROM payroll.employee_matches WHERE organisation_id = p_org;
  DELETE FROM payroll.pay_codes WHERE organisation_id = p_org;
  DELETE FROM payroll.raw_payloads WHERE organisation_id = p_org;
  DELETE FROM payroll.sync_runs WHERE organisation_id = p_org;
  DELETE FROM payroll.connections WHERE organisation_id = p_org;
  DELETE FROM workforce.change_requests WHERE organisation_id = p_org;
  DELETE FROM workforce.employment_links WHERE organisation_id = p_org;
  DELETE FROM notify.email_messages WHERE invitation_id IN (SELECT id FROM workforce.invitations WHERE organisation_id = p_org);
  DELETE FROM workforce.invitations WHERE organisation_id = p_org;
  DELETE FROM workforce.employments WHERE organisation_id = p_org;
  DELETE FROM workforce.employee_records WHERE organisation_id = p_org;
  DELETE FROM tenancy.workplaces WHERE organisation_id = p_org;
  DELETE FROM tenancy.memberships WHERE organisation_id = p_org;
  GET DIAGNOSTICS v_members = ROW_COUNT;
  DELETE FROM platform.jobs WHERE organisation_id = p_org;
  DELETE FROM platform.outbox_events WHERE organisation_id = p_org;
  DELETE FROM tenancy.organisations WHERE id = p_org;
  -- Last, so that the history of the deletions above goes too.
  DELETE FROM audit.row_changes WHERE organisation_id = p_org;

  INSERT INTO audit.events (organisation_id, actor_type, action, target_type, target_id, details)
  VALUES (p_org, 'system', 'organisation.deleted', 'organisation', p_org::text,
          jsonb_build_object('employeeRecords', v_records, 'payRuns', v_pay, 'members', v_members));
  RETURN jsonb_build_object('employeeRecords', v_records, 'payRuns', v_pay, 'members', v_members);
END
$$;

-- ---------------------------------------------------------------------------
-- The schedule. SECURITY DEFINER (reviewed allow-list): the application role
-- can run it but cannot choose what it deletes, nor delete these rows itself.
-- One closed organisation per call (they can be large), and up to p_batch
-- employee records, pay runs and sync runs.
-- ---------------------------------------------------------------------------
CREATE FUNCTION tenancy.apply_record_retention(p_batch integer DEFAULT 500) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_batch    integer := least(greatest(coalesce(p_batch, 500), 1), 5000);
  v_org      uuid;
  v_orgs     integer := 0;
  v_records  integer := 0;
  v_pay      integer := 0;
  v_syncs    integer := 0;
  v_more     boolean := false;
  v_runs     uuid[];
  r          record;
  n          integer;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('awardwise.apply_record_retention')) THEN
    RETURN jsonb_build_object('skipped', true);
  END IF;

  -- Closed organisations past their date.
  SELECT id INTO v_org FROM tenancy.organisations WHERE status = 'closed' AND delete_after <= now() ORDER BY delete_after, id LIMIT 1;
  IF FOUND THEN
    PERFORM tenancy.delete_organisation(v_org);
    v_orgs := 1;
    v_more := EXISTS (SELECT 1 FROM tenancy.organisations WHERE status = 'closed' AND delete_after <= now());
  END IF;

  -- Employee records whose last employment ended more than 7 years ago (or
  -- that had none, and were made more than 7 years ago).
  FOR r IN
    SELECT organisation_id, array_agg(id) AS ids FROM (
      SELECT e.organisation_id, e.id FROM workforce.employee_records e
       WHERE e.created_at < now() - interval '7 years'
         AND NOT EXISTS (SELECT 1 FROM workforce.employments m
                          WHERE m.organisation_id = e.organisation_id AND m.employee_record_id = e.id
                            AND (m.end_date IS NULL OR m.end_date >= current_date - interval '7 years'))
       ORDER BY e.organisation_id, e.id LIMIT v_batch) x
    GROUP BY organisation_id
  LOOP
    n := workforce.delete_employee_records(r.organisation_id, r.ids);
    v_records := v_records + n;
    INSERT INTO audit.events (organisation_id, actor_type, action, details)
    VALUES (r.organisation_id, 'system', 'organisation.records_retention_applied', jsonb_build_object('employeeRecords', n));
  END LOOP;
  v_more := v_more OR v_records = v_batch;

  -- Pay runs whose period ended more than 7 years ago, with their lines.
  FOR r IN
    SELECT organisation_id, array_agg(id) AS ids FROM (
      SELECT p.organisation_id, p.id FROM payroll.pay_runs p
       WHERE p.period_end < current_date - interval '7 years' ORDER BY p.organisation_id, p.id LIMIT v_batch) x
    GROUP BY organisation_id
  LOOP
    DELETE FROM payroll.timesheet_entries WHERE organisation_id = r.organisation_id AND pay_run_id = ANY(r.ids);
    DELETE FROM payroll.pay_lines WHERE organisation_id = r.organisation_id AND pay_run_id = ANY(r.ids);
    DELETE FROM payroll.pay_runs WHERE organisation_id = r.organisation_id AND id = ANY(r.ids);
    GET DIAGNOSTICS n = ROW_COUNT;
    v_pay := v_pay + n;
    INSERT INTO audit.events (organisation_id, actor_type, action, details)
    VALUES (r.organisation_id, 'system', 'organisation.records_retention_applied', jsonb_build_object('payRuns', n));
  END LOOP;
  v_more := v_more OR v_pay = v_batch;

  -- Sync runs (and the uploads they received) more than 7 years old that
  -- nothing refers to any more.
  FOR r IN
    SELECT organisation_id, array_agg(id) AS ids FROM (
      SELECT s.organisation_id, s.id FROM payroll.sync_runs s
       WHERE s.started_at < now() - interval '7 years'
         AND NOT EXISTS (SELECT 1 FROM payroll.pay_runs p WHERE p.organisation_id = s.organisation_id AND s.id IN (p.lines_sync_run_id, p.timesheets_sync_run_id))
         AND NOT EXISTS (SELECT 1 FROM payroll.pay_lines l WHERE l.organisation_id = s.organisation_id AND l.sync_run_id = s.id)
         AND NOT EXISTS (SELECT 1 FROM payroll.timesheet_entries t WHERE t.organisation_id = s.organisation_id AND t.sync_run_id = s.id)
         AND NOT EXISTS (SELECT 1 FROM payroll.pay_codes c WHERE c.organisation_id = s.organisation_id AND c.first_seen_sync_run_id = s.id)
       ORDER BY s.organisation_id, s.id LIMIT v_batch) x
    GROUP BY organisation_id
  LOOP
    DELETE FROM payroll.raw_payloads WHERE organisation_id = r.organisation_id AND sync_run_id = ANY(r.ids);
    DELETE FROM payroll.sync_runs WHERE organisation_id = r.organisation_id AND id = ANY(r.ids);
    GET DIAGNOSTICS n = ROW_COUNT;
    v_syncs := v_syncs + n;
    INSERT INTO audit.events (organisation_id, actor_type, action, details)
    VALUES (r.organisation_id, 'system', 'organisation.records_retention_applied', jsonb_build_object('syncRuns', n));
  END LOOP;
  v_more := v_more OR v_syncs = v_batch;

  RETURN jsonb_build_object('organisations', v_orgs, 'employeeRecords', v_records, 'payRuns', v_pay, 'syncRuns', v_syncs, 'more', v_more);
END
$$;

COMMENT ON FUNCTION tenancy.apply_record_retention(integer) IS 'Deletes closed organisations past their date, and employee and pay records past 7 years (ADR-0035). Periods are fixed here.';

REVOKE ALL ON FUNCTION tenancy.close_organisation(uuid), tenancy.reopen_organisation(uuid), tenancy.apply_record_retention(integer),
  tenancy.delete_organisation(uuid), workforce.delete_employee_records(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.close_organisation(uuid), tenancy.reopen_organisation(uuid), tenancy.apply_record_retention(integer) TO awardwise_app;
