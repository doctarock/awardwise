-- 0019_payroll
-- Payroll data, read-only (Milestone 013, ADR-0028).
--
-- An organisation connects a payroll source (a CSV file from any payroll
-- system first; provider connectors later) and imports pay runs: pay lines
-- by pay code and, where available, the timesheet entries behind them.
--
--   * Every import is a sync run, kept as history, with the exact bytes it
--     received (raw payloads, hashed by the database, never changed).
--   * Canonical rows (pay runs, pay lines, timesheet entries) are written
--     once per sync run and never changed. A later import of the same pay run
--     moves the pay run's pointer to the newer sync run; the earlier rows stay.
--   * Pay codes are mapped to an assessment pay category by a person. A code
--     seen for the first time is unmapped, and an unmapped code is never
--     guessed: a pay run with one cannot be assessed until it is mapped.
--   * External employees are matched to employments by employee number when
--     that is unambiguous, otherwise by a person.
--
-- Nothing here writes to a payroll system, and nothing an employee can see.

INSERT INTO tenancy.permissions (key, description) VALUES
  ('payroll.read',   'View payroll connections, imports, pay runs and pay code mappings'),
  ('payroll.manage', 'Connect payroll sources, import payroll data and map pay codes and employees');
INSERT INTO tenancy.role_permissions (role_key, permission_key) VALUES
  ('owner', 'payroll.read'), ('owner', 'payroll.manage'),
  ('admin', 'payroll.read'), ('admin', 'payroll.manage'),
  ('payroll_officer', 'payroll.read'), ('payroll_officer', 'payroll.manage'),
  ('hr_manager', 'payroll.read'),
  ('auditor', 'payroll.read');

CREATE SCHEMA payroll;
REVOKE ALL ON SCHEMA payroll FROM PUBLIC;
GRANT USAGE ON SCHEMA payroll TO awardwise_app;

-- ------------------------------------------------------------------ connections

CREATE TABLE payroll.connections (
  organisation_id             uuid         NOT NULL REFERENCES tenancy.organisations (id),
  id                          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  provider                    text         NOT NULL CHECK (provider IN ('csv')),
  label                       text         NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 100),
  status                      text         NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disconnected')),
  settings                    jsonb        NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 20000),
  capabilities                jsonb        CHECK (capabilities IS NULL OR jsonb_typeof(capabilities) = 'object'),
  capabilities_discovered_at  timestamptz,
  created_by                  uuid         REFERENCES identity.users (id),
  created_at                  timestamptz  NOT NULL DEFAULT now(),
  updated_at                  timestamptz  NOT NULL DEFAULT now(),
  disconnected_at             timestamptz,
  UNIQUE (organisation_id, id),
  CHECK ((status = 'disconnected') = (disconnected_at IS NOT NULL)),
  CHECK ((capabilities IS NULL) = (capabilities_discovered_at IS NULL))
);
CREATE UNIQUE INDEX connections_label_idx ON payroll.connections (organisation_id, lower(btrim(label)));
CREATE TRIGGER connections_set_updated_at BEFORE UPDATE ON payroll.connections FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
CREATE TRIGGER connections_audit AFTER INSERT OR UPDATE OR DELETE ON payroll.connections FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

CREATE FUNCTION payroll.guard_connection() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'Payroll connections are managed by a signed-in person' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'A new connection is active' USING ERRCODE = '55000';
    END IF;
    NEW.created_by := app.current_user_id();
    NEW.created_at := now();
    NEW.disconnected_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status = 'disconnected' THEN
    RAISE EXCEPTION 'A disconnected connection cannot be changed; its history is kept' USING ERRCODE = '55000';
  END IF;
  IF NEW.provider <> OLD.provider OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'The provider and creator of a connection cannot change' USING ERRCODE = '55000';
  END IF;
  NEW.disconnected_at := CASE WHEN NEW.status = 'disconnected' THEN now() END;
  RETURN NEW;
END
$$;
CREATE TRIGGER connections_guard BEFORE INSERT OR UPDATE ON payroll.connections FOR EACH ROW EXECUTE FUNCTION payroll.guard_connection();

-- ------------------------------------------------------------------ sync runs and raw payloads

CREATE TABLE payroll.sync_runs (
  organisation_id  uuid         NOT NULL,
  id               uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id    uuid         NOT NULL,
  kind             text         NOT NULL CHECK (kind IN ('pay_lines_csv', 'timesheets_csv', 'provider_sync')),
  status           text         NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  requested_by     uuid         REFERENCES identity.users (id),
  started_at       timestamptz  NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  counts           jsonb        NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object'),
  problems         jsonb        NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(problems) = 'array'),
  error            text         CHECK (length(error) <= 4000),
  UNIQUE (organisation_id, id),
  CHECK ((status = 'running') = (finished_at IS NULL)),
  FOREIGN KEY (organisation_id, connection_id) REFERENCES payroll.connections (organisation_id, id)
);
CREATE INDEX sync_runs_connection_idx ON payroll.sync_runs (organisation_id, connection_id, started_at DESC);

CREATE FUNCTION payroll.guard_sync_run() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF app.current_user_id() IS NULL THEN
      RAISE EXCEPTION 'An import is requested by a signed-in person' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM payroll.connections c
                    WHERE c.organisation_id = NEW.organisation_id AND c.id = NEW.connection_id AND c.status = 'active'
                      AND (c.provider = 'csv') = (NEW.kind IN ('pay_lines_csv', 'timesheets_csv'))) THEN
      RAISE EXCEPTION 'Data is imported only through an active connection, of a kind the connection provides' USING ERRCODE = '23514';
    END IF;
    IF NEW.status <> 'running' THEN
      RAISE EXCEPTION 'A sync run starts running' USING ERRCODE = '55000';
    END IF;
    NEW.requested_by := app.current_user_id();
    NEW.started_at := now();
    NEW.finished_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'running' THEN
    RAISE EXCEPTION 'A finished sync run is history and cannot change' USING ERRCODE = '55000';
  END IF;
  IF NEW.connection_id <> OLD.connection_id OR NEW.kind <> OLD.kind OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.started_at <> OLD.started_at THEN
    RAISE EXCEPTION 'Only the outcome of a sync run is recorded' USING ERRCODE = '55000';
  END IF;
  NEW.finished_at := CASE WHEN NEW.status <> 'running' THEN now() END;
  RETURN NEW;
END
$$;
CREATE TRIGGER sync_runs_guard BEFORE INSERT OR UPDATE ON payroll.sync_runs FOR EACH ROW EXECUTE FUNCTION payroll.guard_sync_run();

CREATE TABLE payroll.raw_payloads (
  organisation_id  uuid         NOT NULL,
  id               uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  sync_run_id      uuid         NOT NULL,
  ordinal          integer      NOT NULL CHECK (ordinal >= 0),
  source           text         NOT NULL CHECK (length(source) BETWEEN 1 AND 500),
  media_type       text         NOT NULL CHECK (media_type ~ '^[a-z]+/[a-z0-9.+-]+(; ?charset=[a-z0-9-]+)?$'),
  body             bytea        NOT NULL CHECK (octet_length(body) <= 10485760),
  byte_size        integer      NOT NULL,
  sha256           text         NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  received_at      timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  UNIQUE (sync_run_id, ordinal),
  FOREIGN KEY (organisation_id, sync_run_id) REFERENCES payroll.sync_runs (organisation_id, id)
);
COMMENT ON TABLE payroll.raw_payloads IS 'The exact bytes each sync run received (ADR-0028). Hashed by the database; never changed.';

CREATE FUNCTION payroll.guard_raw_payload() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'A raw payload is preserved exactly as received and never changes' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payroll.sync_runs r WHERE r.organisation_id = NEW.organisation_id AND r.id = NEW.sync_run_id AND r.status = 'running') THEN
    RAISE EXCEPTION 'Payloads are recorded while their sync run is running' USING ERRCODE = '55000';
  END IF;
  NEW.byte_size := octet_length(NEW.body);
  NEW.sha256 := encode(sha256(NEW.body), 'hex');
  NEW.received_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER raw_payloads_guard BEFORE INSERT OR UPDATE ON payroll.raw_payloads FOR EACH ROW EXECUTE FUNCTION payroll.guard_raw_payload();

-- ------------------------------------------------------------------ pay codes and employee matches

CREATE TABLE payroll.pay_codes (
  organisation_id         uuid         NOT NULL,
  id                      uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id           uuid         NOT NULL,
  code                    text         NOT NULL CHECK (length(code) BETWEEN 1 AND 100),
  name                    text         CHECK (length(name) <= 200),
  category                text         CHECK (category IN ('ordinary', 'penalty', 'overtime', 'casual_loading', 'minimum_engagement', 'allowance', 'unitemised', 'excluded')),
  first_seen_sync_run_id  uuid         NOT NULL,
  first_seen_at           timestamptz  NOT NULL DEFAULT now(),
  mapped_by               uuid         REFERENCES identity.users (id),
  mapped_at               timestamptz,
  UNIQUE (organisation_id, id),
  UNIQUE (connection_id, code),
  CHECK ((category IS NULL) = (mapped_at IS NULL)),
  FOREIGN KEY (organisation_id, connection_id) REFERENCES payroll.connections (organisation_id, id),
  FOREIGN KEY (organisation_id, first_seen_sync_run_id) REFERENCES payroll.sync_runs (organisation_id, id)
);
COMMENT ON COLUMN payroll.pay_codes.category IS 'NULL = unmapped (never guessed). excluded = not pay for award purposes (e.g. superannuation, tax, reimbursement), chosen by a person.';
CREATE TRIGGER pay_codes_audit AFTER INSERT OR UPDATE OR DELETE ON payroll.pay_codes FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

CREATE FUNCTION payroll.guard_pay_code() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.category IS NOT NULL THEN
      RAISE EXCEPTION 'A pay code seen for the first time is unmapped; a person maps it' USING ERRCODE = '55000';
    END IF;
    NEW.first_seen_at := now();
    NEW.mapped_by := NULL;
    NEW.mapped_at := NULL;
    RETURN NEW;
  END IF;
  IF NEW.connection_id <> OLD.connection_id OR NEW.code <> OLD.code OR NEW.first_seen_sync_run_id <> OLD.first_seen_sync_run_id OR NEW.first_seen_at <> OLD.first_seen_at THEN
    RAISE EXCEPTION 'Only the name and mapping of a pay code change' USING ERRCODE = '55000';
  END IF;
  IF NEW.category IS DISTINCT FROM OLD.category THEN
    IF app.current_user_id() IS NULL THEN
      RAISE EXCEPTION 'A pay code is mapped by a signed-in person' USING ERRCODE = '42501';
    END IF;
    NEW.mapped_by := CASE WHEN NEW.category IS NOT NULL THEN app.current_user_id() END;
    NEW.mapped_at := CASE WHEN NEW.category IS NOT NULL THEN now() END;
  ELSE
    NEW.mapped_by := OLD.mapped_by;
    NEW.mapped_at := OLD.mapped_at;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER pay_codes_guard BEFORE INSERT OR UPDATE ON payroll.pay_codes FOR EACH ROW EXECUTE FUNCTION payroll.guard_pay_code();

CREATE TABLE payroll.employee_matches (
  organisation_id  uuid         NOT NULL,
  id               uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id    uuid         NOT NULL,
  external_id      text         NOT NULL CHECK (length(external_id) BETWEEN 1 AND 100),
  external_name    text         CHECK (length(external_name) <= 200),
  employment_id    uuid,
  match_method     text         CHECK (match_method IN ('employee_number', 'person')),
  matched_by       uuid         REFERENCES identity.users (id),
  matched_at       timestamptz,
  first_seen_at    timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  UNIQUE (connection_id, external_id),
  CHECK ((employment_id IS NULL) = (match_method IS NULL) AND (employment_id IS NULL) = (matched_at IS NULL)),
  FOREIGN KEY (organisation_id, connection_id) REFERENCES payroll.connections (organisation_id, id),
  FOREIGN KEY (organisation_id, employment_id) REFERENCES workforce.employments (organisation_id, id)
);
CREATE TRIGGER employee_matches_audit AFTER INSERT OR UPDATE OR DELETE ON payroll.employee_matches FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

CREATE FUNCTION payroll.guard_employee_match() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'Employees are matched by, or on an import by, a signed-in person' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.connection_id <> OLD.connection_id OR NEW.external_id <> OLD.external_id OR NEW.first_seen_at <> OLD.first_seen_at) THEN
    RAISE EXCEPTION 'Only the name and match of an external employee change' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.first_seen_at := now();
  END IF;
  IF TG_OP = 'INSERT' OR NEW.employment_id IS DISTINCT FROM OLD.employment_id THEN
    NEW.matched_by := CASE WHEN NEW.employment_id IS NOT NULL THEN app.current_user_id() END;
    NEW.matched_at := CASE WHEN NEW.employment_id IS NOT NULL THEN now() END;
    IF NEW.employment_id IS NULL THEN
      NEW.match_method := NULL;
    END IF;
  ELSE
    NEW.match_method := OLD.match_method;
    NEW.matched_by := OLD.matched_by;
    NEW.matched_at := OLD.matched_at;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER employee_matches_guard BEFORE INSERT OR UPDATE ON payroll.employee_matches FOR EACH ROW EXECUTE FUNCTION payroll.guard_employee_match();

-- ------------------------------------------------------------------ canonical pay runs, lines and timesheet entries

CREATE TABLE payroll.pay_runs (
  organisation_id         uuid         NOT NULL,
  id                      uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id           uuid         NOT NULL,
  external_id             text         NOT NULL CHECK (length(external_id) BETWEEN 1 AND 200),
  period_start            date         NOT NULL,
  period_end              date         NOT NULL,
  payment_date            date,
  lines_sync_run_id       uuid,
  timesheets_sync_run_id  uuid,
  created_at              timestamptz  NOT NULL DEFAULT now(),
  updated_at              timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  UNIQUE (connection_id, external_id),
  CHECK (period_end >= period_start),
  FOREIGN KEY (organisation_id, connection_id) REFERENCES payroll.connections (organisation_id, id),
  FOREIGN KEY (organisation_id, lines_sync_run_id) REFERENCES payroll.sync_runs (organisation_id, id),
  FOREIGN KEY (organisation_id, timesheets_sync_run_id) REFERENCES payroll.sync_runs (organisation_id, id)
);
CREATE INDEX pay_runs_period_idx ON payroll.pay_runs (organisation_id, period_start DESC);
CREATE TRIGGER pay_runs_set_updated_at BEFORE UPDATE ON payroll.pay_runs FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();

-- A pay run's period and source never change; its current lines and timesheets point at a sync run of the same connection.
CREATE FUNCTION payroll.guard_pay_run() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.connection_id <> OLD.connection_id OR NEW.external_id <> OLD.external_id
       OR NEW.period_start <> OLD.period_start OR NEW.period_end <> OLD.period_end OR NEW.created_at <> OLD.created_at) THEN
    RAISE EXCEPTION 'The period and source of a pay run never change' USING ERRCODE = '55000';
  END IF;
  IF NEW.lines_sync_run_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.lines_sync_run_id IS DISTINCT FROM OLD.lines_sync_run_id)
     AND NOT EXISTS (SELECT 1 FROM payroll.sync_runs r WHERE r.organisation_id = NEW.organisation_id AND r.id = NEW.lines_sync_run_id
                       AND r.connection_id = NEW.connection_id AND r.kind IN ('pay_lines_csv', 'provider_sync') AND r.status = 'running') THEN
    RAISE EXCEPTION 'A pay run''s lines come from a running import of its own connection' USING ERRCODE = '23514';
  END IF;
  IF NEW.timesheets_sync_run_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.timesheets_sync_run_id IS DISTINCT FROM OLD.timesheets_sync_run_id)
     AND NOT EXISTS (SELECT 1 FROM payroll.sync_runs r WHERE r.organisation_id = NEW.organisation_id AND r.id = NEW.timesheets_sync_run_id
                       AND r.connection_id = NEW.connection_id AND r.kind IN ('timesheets_csv', 'provider_sync') AND r.status = 'running') THEN
    RAISE EXCEPTION 'A pay run''s timesheets come from a running import of its own connection' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER pay_runs_guard BEFORE INSERT OR UPDATE ON payroll.pay_runs FOR EACH ROW EXECUTE FUNCTION payroll.guard_pay_run();

CREATE TABLE payroll.pay_lines (
  organisation_id       uuid           NOT NULL,
  id                    uuid           PRIMARY KEY DEFAULT gen_random_uuid(),
  pay_run_id            uuid           NOT NULL,
  sync_run_id           uuid           NOT NULL,
  raw_payload_id        uuid           NOT NULL,
  raw_ref               text           NOT NULL CHECK (length(raw_ref) BETWEEN 1 AND 200),
  external_employee_id  text           NOT NULL CHECK (length(external_employee_id) BETWEEN 1 AND 100),
  pay_code              text           NOT NULL CHECK (length(pay_code) BETWEEN 1 AND 100),
  description           text           CHECK (length(description) <= 200),
  units                 numeric(12,4),
  rate                  numeric(14,4),
  amount                numeric(14,2)  NOT NULL,
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, pay_run_id) REFERENCES payroll.pay_runs (organisation_id, id),
  FOREIGN KEY (organisation_id, sync_run_id) REFERENCES payroll.sync_runs (organisation_id, id),
  FOREIGN KEY (organisation_id, raw_payload_id) REFERENCES payroll.raw_payloads (organisation_id, id)
);
CREATE INDEX pay_lines_run_idx ON payroll.pay_lines (organisation_id, pay_run_id, sync_run_id, external_employee_id);

CREATE TABLE payroll.timesheet_entries (
  organisation_id       uuid         NOT NULL,
  id                    uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  pay_run_id            uuid         NOT NULL,
  sync_run_id           uuid         NOT NULL,
  raw_payload_id        uuid         NOT NULL,
  raw_ref               text         NOT NULL CHECK (length(raw_ref) BETWEEN 1 AND 200),
  external_employee_id  text         NOT NULL CHECK (length(external_employee_id) BETWEEN 1 AND 100),
  starts_at             timestamp    NOT NULL,
  ends_at               timestamp    NOT NULL,
  breaks                jsonb        NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(breaks) = 'array'),
  UNIQUE (organisation_id, id),
  CHECK (ends_at > starts_at AND ends_at - starts_at <= interval '24 hours'),
  FOREIGN KEY (organisation_id, pay_run_id) REFERENCES payroll.pay_runs (organisation_id, id),
  FOREIGN KEY (organisation_id, sync_run_id) REFERENCES payroll.sync_runs (organisation_id, id),
  FOREIGN KEY (organisation_id, raw_payload_id) REFERENCES payroll.raw_payloads (organisation_id, id)
);
COMMENT ON COLUMN payroll.timesheet_entries.starts_at IS 'Local wall-clock time at the workplace, as the rules engine takes it (ADR-0017).';
CREATE INDEX timesheet_entries_run_idx ON payroll.timesheet_entries (organisation_id, pay_run_id, sync_run_id, external_employee_id);

-- Canonical rows are written once, by a running sync run of their kind and of the pay run's connection.
CREATE FUNCTION payroll.guard_canonical_row() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  kinds text[] := CASE TG_TABLE_NAME WHEN 'pay_lines' THEN ARRAY['pay_lines_csv', 'provider_sync'] ELSE ARRAY['timesheets_csv', 'provider_sync'] END;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Imported payroll rows never change; a later import replaces them' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payroll.sync_runs r JOIN payroll.pay_runs p ON p.organisation_id = r.organisation_id AND p.connection_id = r.connection_id
                  JOIN payroll.raw_payloads w ON w.organisation_id = r.organisation_id AND w.sync_run_id = r.id
                  WHERE r.organisation_id = NEW.organisation_id AND r.id = NEW.sync_run_id AND r.status = 'running' AND r.kind = ANY(kinds)
                    AND p.id = NEW.pay_run_id AND w.id = NEW.raw_payload_id) THEN
    RAISE EXCEPTION 'Rows come from a running sync run of their kind and of the pay run''s connection, with a payload of that run' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER pay_lines_guard BEFORE INSERT OR UPDATE ON payroll.pay_lines FOR EACH ROW EXECUTE FUNCTION payroll.guard_canonical_row();
CREATE TRIGGER timesheet_entries_guard BEFORE INSERT OR UPDATE ON payroll.timesheet_entries FOR EACH ROW EXECUTE FUNCTION payroll.guard_canonical_row();

REVOKE ALL ON FUNCTION payroll.guard_connection(), payroll.guard_sync_run(), payroll.guard_raw_payload(), payroll.guard_pay_code(),
  payroll.guard_employee_match(), payroll.guard_pay_run(), payroll.guard_canonical_row() FROM PUBLIC;

-- ------------------------------------------------------------------ access

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['connections', 'sync_runs', 'raw_payloads', 'pay_codes', 'employee_matches', 'pay_runs', 'pay_lines', 'timesheet_entries'] LOOP
    EXECUTE format('ALTER TABLE payroll.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON payroll.%I TO awardwise_app
      USING (organisation_id = (SELECT app.current_organisation_id())) WITH CHECK (organisation_id = (SELECT app.current_organisation_id()))$p$, t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT (organisation_id, provider, label, settings), UPDATE (label, settings, status, capabilities, capabilities_discovered_at) ON payroll.connections TO awardwise_app;
GRANT SELECT, INSERT (organisation_id, connection_id, kind), UPDATE (status, counts, problems, error) ON payroll.sync_runs TO awardwise_app;
GRANT SELECT, INSERT (organisation_id, sync_run_id, ordinal, source, media_type, body) ON payroll.raw_payloads TO awardwise_app;
GRANT SELECT, INSERT (organisation_id, connection_id, code, name, first_seen_sync_run_id), UPDATE (name, category) ON payroll.pay_codes TO awardwise_app;
GRANT SELECT, INSERT (organisation_id, connection_id, external_id, external_name, employment_id, match_method), UPDATE (external_name, employment_id, match_method) ON payroll.employee_matches TO awardwise_app;
GRANT SELECT, INSERT (organisation_id, connection_id, external_id, period_start, period_end, payment_date, lines_sync_run_id, timesheets_sync_run_id),
  UPDATE (payment_date, lines_sync_run_id, timesheets_sync_run_id) ON payroll.pay_runs TO awardwise_app;
GRANT SELECT, INSERT (organisation_id, pay_run_id, sync_run_id, raw_payload_id, raw_ref, external_employee_id, pay_code, description, units, rate, amount) ON payroll.pay_lines TO awardwise_app;
GRANT SELECT, INSERT (organisation_id, pay_run_id, sync_run_id, raw_payload_id, raw_ref, external_employee_id, starts_at, ends_at, breaks) ON payroll.timesheet_entries TO awardwise_app;
