-- 0002_identity_tenancy
-- Global identity, organisations, memberships, roles/permissions, workplaces,
-- employee records, employments and audit — with Row Level Security.
--
-- Isolation model (docs/security/tenant-isolation.md, ADR-0003, ADR-0007):
--   * RLS is ENABLED on every table in identity, tenancy, workforce and audit
--     (except the read-only global role/permission catalogue).
--   * awardwise_app is not the owner of any table, so RLS always applies to it.
--   * The only RLS bypass is a fixed allow-list of SECURITY DEFINER functions
--     owned by the schema owner, each with a pinned search_path. A security
--     test fails if that list changes without review.
--   * Request context arrives via transaction-local settings:
--       app.user_id, app.organisation_id, app.request_id
--   * app.current_organisation_id() re-checks membership in the database, so
--     a wrong organisation id from the application yields no rows.
--   * Child tables use composite foreign keys (organisation_id, id) so rows can
--     never reference another tenant's records.

-- ---------------------------------------------------------------------------
-- Schemas
-- ---------------------------------------------------------------------------
CREATE SCHEMA app;
CREATE SCHEMA identity;
CREATE SCHEMA tenancy;
CREATE SCHEMA workforce;
CREATE SCHEMA audit;
REVOKE ALL ON SCHEMA app, identity, tenancy, workforce, audit FROM PUBLIC;
GRANT USAGE ON SCHEMA app, identity, tenancy, workforce, audit TO awardwise_app;

CREATE FUNCTION app.current_user_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- ---------------------------------------------------------------------------
-- Identity (global; one account per person, independent of employers)
-- ---------------------------------------------------------------------------
CREATE TABLE identity.users (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email                text        NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1),
  display_name         text        NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  password_hash        text        NOT NULL CHECK (password_hash LIKE 'scrypt$%'),
  status               text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated')),
  email_verified_at    timestamptz,
  password_changed_at  timestamptz NOT NULL DEFAULT now(),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON identity.users (email);
CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON identity.users FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
COMMENT ON TABLE identity.users IS 'Global AwardWise identity. Not tenant-owned. password_hash is not readable by the application role.';

CREATE TABLE identity.sessions (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid        NOT NULL REFERENCES identity.users (id),
  token_hash           bytea       NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  created_at           timestamptz NOT NULL DEFAULT now(),
  last_seen_at         timestamptz NOT NULL DEFAULT now(),
  idle_expires_at      timestamptz NOT NULL,
  absolute_expires_at  timestamptz NOT NULL,
  revoked_at           timestamptz,
  revoked_reason       text        CHECK (revoked_reason IN ('logout', 'user_revoked', 'password_changed', 'admin')),
  user_agent           text        CHECK (length(user_agent) <= 512),
  ip_address           inet,
  CHECK (idle_expires_at <= absolute_expires_at),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX sessions_user_active_idx ON identity.sessions (user_id) WHERE revoked_at IS NULL;
COMMENT ON TABLE identity.sessions IS 'Server-side sessions. Only a SHA-256 hash of the bearer token is stored.';

-- Shared, database-backed attempt counters for login/registration throttling.
-- Keys are hashes (no raw emails or IPs). Not personal data; no RLS.
CREATE TABLE identity.auth_throttle (
  key           text        PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 200),
  window_start  timestamptz NOT NULL,
  attempts      integer     NOT NULL CHECK (attempts >= 0)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON identity.auth_throttle TO awardwise_app;

-- ---------------------------------------------------------------------------
-- Role and permission catalogue (global, read-only to the application)
-- ---------------------------------------------------------------------------
CREATE TABLE tenancy.permissions (
  key          text PRIMARY KEY CHECK (key ~ '^[a-z_]+\.[a-z_]+$'),
  description  text NOT NULL
);
CREATE TABLE tenancy.roles (
  key          text     PRIMARY KEY CHECK (key ~ '^[a-z_]+$'),
  name         text     NOT NULL,
  description  text     NOT NULL,
  rank         smallint NOT NULL
);
CREATE TABLE tenancy.role_permissions (
  role_key        text NOT NULL REFERENCES tenancy.roles (key),
  permission_key  text NOT NULL REFERENCES tenancy.permissions (key),
  PRIMARY KEY (role_key, permission_key)
);
GRANT SELECT ON tenancy.permissions, tenancy.roles, tenancy.role_permissions TO awardwise_app;

INSERT INTO tenancy.permissions (key, description) VALUES
  ('organisation.read',   'View organisation details'),
  ('organisation.manage', 'Change organisation details'),
  ('members.read',        'View organisation members and their roles'),
  ('members.manage',      'Add members and change roles or status'),
  ('workplaces.read',     'View workplaces'),
  ('workplaces.manage',   'Create and change workplaces'),
  ('employees.read',      'View employee records and employments'),
  ('employees.manage',    'Create and change employee records and employments'),
  ('audit.read',          'View the organisation audit log');

INSERT INTO tenancy.roles (key, name, description, rank) VALUES
  ('owner',           'Owner',           'Full control, including assigning the owner role', 100),
  ('admin',           'Administrator',   'Full control except changes involving the owner role', 90),
  ('hr_manager',      'HR manager',      'Manages workplaces, employees and employments', 50),
  ('payroll_officer', 'Payroll officer', 'Reads workforce information', 40),
  ('auditor',         'Auditor',         'Read-only access including the audit log', 30);

INSERT INTO tenancy.role_permissions (role_key, permission_key)
SELECT 'owner', key FROM tenancy.permissions
UNION ALL SELECT 'admin', key FROM tenancy.permissions
UNION ALL SELECT 'hr_manager', unnest(ARRAY['organisation.read', 'members.read', 'workplaces.read', 'workplaces.manage', 'employees.read', 'employees.manage'])
UNION ALL SELECT 'payroll_officer', unnest(ARRAY['organisation.read', 'workplaces.read', 'employees.read'])
UNION ALL SELECT 'auditor', unnest(ARRAY['organisation.read', 'members.read', 'workplaces.read', 'employees.read', 'audit.read']);

-- ---------------------------------------------------------------------------
-- Organisations, memberships, workplaces
-- ---------------------------------------------------------------------------
CREATE TABLE tenancy.organisations (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name    text        NOT NULL CHECK (length(legal_name) BETWEEN 1 AND 300),
  trading_name  text        CHECK (length(trading_name) BETWEEN 1 AND 300),
  -- Not unique: uniqueness would reveal to one tenant that another exists.
  abn           text        CHECK (abn ~ '^[0-9]{11}$'),
  status        text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'closed')),
  created_by    uuid        NOT NULL REFERENCES identity.users (id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER organisations_set_updated_at BEFORE UPDATE ON tenancy.organisations FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();

CREATE TABLE tenancy.memberships (
  organisation_id  uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES identity.users (id),
  role_key         text        NOT NULL REFERENCES tenancy.roles (key),
  status           text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'removed')),
  added_by         uuid        REFERENCES identity.users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  UNIQUE (organisation_id, user_id)
);
CREATE INDEX memberships_user_idx ON tenancy.memberships (user_id);
CREATE TRIGGER memberships_set_updated_at BEFORE UPDATE ON tenancy.memberships FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();

CREATE TABLE tenancy.workplaces (
  organisation_id  uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  address_line1    text        CHECK (length(address_line1) <= 200),
  address_line2    text        CHECK (length(address_line2) <= 200),
  suburb           text        CHECK (length(suburb) <= 100),
  state            text        NOT NULL CHECK (state IN ('ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA')),
  postcode         text        CHECK (postcode ~ '^[0-9]{4}$'),
  timezone         text        NOT NULL CHECK (timezone IN (
                     'Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Adelaide',
                     'Australia/Darwin', 'Australia/Perth', 'Australia/Hobart', 'Australia/Lord_Howe',
                     'Australia/Broken_Hill', 'Australia/Eucla', 'Australia/Lindeman',
                     'Indian/Christmas', 'Indian/Cocos', 'Pacific/Norfolk')),
  status           text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id)
);
CREATE TRIGGER workplaces_set_updated_at BEFORE UPDATE ON tenancy.workplaces FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();

-- ---------------------------------------------------------------------------
-- Workforce (employer-maintained records; separate from global identity)
-- ---------------------------------------------------------------------------
CREATE TABLE workforce.employee_records (
  organisation_id  uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_number  text        CHECK (length(employee_number) BETWEEN 1 AND 50),
  given_name       text        NOT NULL CHECK (length(given_name) BETWEEN 1 AND 100),
  family_name      text        NOT NULL CHECK (length(family_name) BETWEEN 1 AND 100),
  preferred_name   text        CHECK (length(preferred_name) BETWEEN 1 AND 100),
  contact_email    text        CHECK (contact_email = lower(contact_email) AND length(contact_email) <= 254 AND position('@' IN contact_email) > 1),
  status           text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_by       uuid        REFERENCES identity.users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id)
);
CREATE UNIQUE INDEX employee_records_number_uq ON workforce.employee_records (organisation_id, employee_number) WHERE employee_number IS NOT NULL;
CREATE INDEX employee_records_name_idx ON workforce.employee_records (organisation_id, family_name, given_name, id);
CREATE TRIGGER employee_records_set_updated_at BEFORE UPDATE ON workforce.employee_records FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
COMMENT ON TABLE workforce.employee_records IS 'The employer''s record of a person. Retained for record-keeping regardless of the person''s AwardWise account.';

CREATE TABLE workforce.employments (
  organisation_id     uuid        NOT NULL,
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_record_id  uuid        NOT NULL,
  workplace_id        uuid,
  position_title      text        CHECK (length(position_title) BETWEEN 1 AND 200),
  employment_type     text        NOT NULL CHECK (employment_type IN ('full_time', 'part_time', 'casual')),
  engagement          text        NOT NULL DEFAULT 'ongoing' CHECK (engagement IN ('ongoing', 'fixed_term', 'apprenticeship', 'traineeship')),
  start_date          date        NOT NULL,
  end_date            date,
  created_by          uuid        REFERENCES identity.users (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  CHECK (end_date IS NULL OR end_date >= start_date),
  FOREIGN KEY (organisation_id) REFERENCES tenancy.organisations (id),
  FOREIGN KEY (organisation_id, employee_record_id) REFERENCES workforce.employee_records (organisation_id, id),
  FOREIGN KEY (organisation_id, workplace_id) REFERENCES tenancy.workplaces (organisation_id, id)
);
CREATE INDEX employments_employee_idx ON workforce.employments (organisation_id, employee_record_id);
CREATE TRIGGER employments_set_updated_at BEFORE UPDATE ON workforce.employments FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();

-- ---------------------------------------------------------------------------
-- Audit
-- ---------------------------------------------------------------------------
CREATE TABLE audit.events (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at      timestamptz NOT NULL DEFAULT now(),
  organisation_id  uuid,
  actor_user_id    uuid,
  actor_type       text        NOT NULL CHECK (actor_type IN ('user', 'system', 'anonymous')),
  action           text        NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  target_type      text        CHECK (length(target_type) <= 100),
  target_id        text        CHECK (length(target_id) <= 200),
  outcome          text        NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'failure', 'denied')),
  request_id       text        CHECK (length(request_id) <= 128),
  ip_address       inet,
  details          jsonb       NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_events_org_idx ON audit.events (organisation_id, id DESC) WHERE organisation_id IS NOT NULL;
CREATE INDEX audit_events_actor_idx ON audit.events (actor_user_id, id DESC) WHERE actor_user_id IS NOT NULL;
COMMENT ON TABLE audit.events IS 'Append-only security and business audit events. details holds identifiers and field names, never sensitive values.';

CREATE TABLE audit.row_changes (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  changed_at       timestamptz NOT NULL DEFAULT now(),
  organisation_id  uuid        NOT NULL,
  table_name       text        NOT NULL,
  row_id           uuid        NOT NULL,
  operation        text        NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
  changed_by       uuid,
  request_id       text,
  changed_fields   text[],
  old_data         jsonb,
  new_data         jsonb
);
CREATE INDEX row_changes_row_idx ON audit.row_changes (organisation_id, table_name, row_id, id);
COMMENT ON TABLE audit.row_changes IS 'Full before/after history of tenant records, written only by trigger. Previous values are never lost.';

-- ---------------------------------------------------------------------------
-- RLS context and bootstrap functions (the complete SECURITY DEFINER allow-list)
-- ---------------------------------------------------------------------------

-- Organisation in context, only if the current user is an active member and
-- the organisation is not closed. NULL otherwise, so policies match nothing.
CREATE FUNCTION app.current_organisation_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  SELECT m.organisation_id
    FROM tenancy.memberships m
    JOIN tenancy.organisations o ON o.id = m.organisation_id
   WHERE m.organisation_id = nullif(current_setting('app.organisation_id', true), '')::uuid
     AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
     AND m.status = 'active'
     AND o.status <> 'closed'
$$;

-- Pre-authentication lookup for login. Returns the hash so the application
-- can verify the password; the application role cannot read hashes otherwise.
CREATE FUNCTION identity.get_login_candidate(p_email text)
RETURNS TABLE (user_id uuid, password_hash text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT u.id, u.password_hash, u.status FROM identity.users u WHERE u.email = lower(p_email) $$;

-- Password hash of the user in context (for password change).
CREATE FUNCTION identity.current_password_hash() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT u.password_hash FROM identity.users u WHERE u.id = app.current_user_id() $$;

-- Resolve a session token hash to an active session for an active user.
-- Extends the idle expiry (at most once a minute, capped at the absolute expiry).
CREATE FUNCTION identity.resolve_session(p_token_hash bytea, p_idle_seconds integer)
RETURNS TABLE (session_id uuid, user_id uuid, email text, display_name text,
               idle_expires_at timestamptz, absolute_expires_at timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  WITH s AS (
    SELECT s.id, s.user_id, u.email, u.display_name, s.idle_expires_at, s.absolute_expires_at, s.last_seen_at
      FROM identity.sessions s
      JOIN identity.users u ON u.id = s.user_id
     WHERE s.token_hash = p_token_hash
       AND s.revoked_at IS NULL
       AND s.idle_expires_at > now()
       AND s.absolute_expires_at > now()
       AND u.status = 'active'
  ), touched AS (
    UPDATE identity.sessions t
       SET last_seen_at = now(),
           idle_expires_at = least(now() + make_interval(secs => p_idle_seconds), t.absolute_expires_at)
      FROM s
     WHERE t.id = s.id AND s.last_seen_at < now() - interval '60 seconds'
    RETURNING t.id, t.idle_expires_at
  )
  SELECT s.id, s.user_id, s.email, s.display_name, coalesce(touched.idle_expires_at, s.idle_expires_at), s.absolute_expires_at
    FROM s LEFT JOIN touched ON touched.id = s.id
$$;

-- Find an active user by email, for adding members. Only works inside an
-- organisation context (the caller is an active member); the API additionally
-- requires members.manage.
CREATE FUNCTION identity.find_user_id_by_email(p_email text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  SELECT u.id FROM identity.users u
   WHERE u.email = lower(p_email) AND u.status = 'active' AND app.current_organisation_id() IS NOT NULL
$$;

-- Create an organisation with the current user as its owner, atomically.
CREATE FUNCTION tenancy.create_organisation(p_legal_name text, p_trading_name text, p_abn text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_user uuid := app.current_user_id();
  v_org  uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'an authenticated user is required' USING ERRCODE = '42501';
  END IF;
  INSERT INTO tenancy.organisations (legal_name, trading_name, abn, created_by)
       VALUES (p_legal_name, p_trading_name, p_abn, v_user)
    RETURNING id INTO v_org;
  INSERT INTO tenancy.memberships (organisation_id, user_id, role_key, status, added_by)
       VALUES (v_org, v_user, 'owner', 'active', v_user);
  RETURN v_org;
END
$$;

-- Row history trigger. TG_ARGV[0] names the column holding the organisation id.
CREATE FUNCTION audit.capture_row_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_old    jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  v_new    jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  v_fields text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(n.key ORDER BY n.key) INTO v_fields
      FROM jsonb_each(v_new) n
     WHERE n.value IS DISTINCT FROM v_old -> n.key AND n.key <> 'updated_at';
    IF v_fields IS NULL THEN
      RETURN NULL; -- nothing changed
    END IF;
  END IF;
  INSERT INTO audit.row_changes (organisation_id, table_name, row_id, operation, changed_by, request_id, changed_fields, old_data, new_data)
  VALUES (
    (coalesce(v_new, v_old) ->> TG_ARGV[0])::uuid,
    TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME,
    (coalesce(v_new, v_old) ->> 'id')::uuid,
    TG_OP,
    nullif(current_setting('app.user_id', true), '')::uuid,
    nullif(current_setting('app.request_id', true), ''),
    v_fields, v_old, v_new);
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION
  app.current_user_id(), app.current_organisation_id(),
  identity.get_login_candidate(text), identity.current_password_hash(),
  identity.resolve_session(bytea, integer), identity.find_user_id_by_email(text),
  tenancy.create_organisation(text, text, text), audit.capture_row_change()
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.current_user_id(), app.current_organisation_id(),
  identity.get_login_candidate(text), identity.current_password_hash(),
  identity.resolve_session(bytea, integer), identity.find_user_id_by_email(text),
  tenancy.create_organisation(text, text, text)
TO awardwise_app;

CREATE TRIGGER organisations_history AFTER INSERT OR UPDATE OR DELETE ON tenancy.organisations FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('id');
CREATE TRIGGER memberships_history AFTER INSERT OR UPDATE OR DELETE ON tenancy.memberships FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');
CREATE TRIGGER workplaces_history AFTER INSERT OR UPDATE OR DELETE ON tenancy.workplaces FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');
CREATE TRIGGER employee_records_history AFTER INSERT OR UPDATE OR DELETE ON workforce.employee_records FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');
CREATE TRIGGER employments_history AFTER INSERT OR UPDATE OR DELETE ON workforce.employments FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

-- ---------------------------------------------------------------------------
-- Row Level Security policies and grants
-- ---------------------------------------------------------------------------

-- identity.users: self, plus fellow members of the organisation in context.
ALTER TABLE identity.users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_self_read ON identity.users FOR SELECT TO awardwise_app
  USING (id = (SELECT app.current_user_id()));
CREATE POLICY users_org_member_read ON identity.users FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM tenancy.memberships m
                  WHERE m.user_id = users.id AND m.organisation_id = (SELECT app.current_organisation_id())));
CREATE POLICY users_self_insert ON identity.users FOR INSERT TO awardwise_app
  WITH CHECK (id = (SELECT app.current_user_id()));
CREATE POLICY users_self_update ON identity.users FOR UPDATE TO awardwise_app
  USING (id = (SELECT app.current_user_id())) WITH CHECK (id = (SELECT app.current_user_id()));
-- Column privileges: password_hash can be written but never read by the app role.
GRANT SELECT (id, email, display_name, status, email_verified_at, password_changed_at, created_at, updated_at) ON identity.users TO awardwise_app;
GRANT INSERT (id, email, display_name, password_hash) ON identity.users TO awardwise_app;
GRANT UPDATE (display_name, password_hash, password_changed_at) ON identity.users TO awardwise_app;

-- identity.sessions: own sessions only; token hashes never readable.
ALTER TABLE identity.sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY sessions_owner ON identity.sessions TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
GRANT SELECT (id, user_id, created_at, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at, revoked_reason, user_agent, ip_address) ON identity.sessions TO awardwise_app;
GRANT INSERT (user_id, token_hash, idle_expires_at, absolute_expires_at, user_agent, ip_address) ON identity.sessions TO awardwise_app;
GRANT UPDATE (revoked_at, revoked_reason) ON identity.sessions TO awardwise_app;

-- tenancy.organisations: members read; managed in context; created via function.
ALTER TABLE tenancy.organisations ENABLE ROW LEVEL SECURITY;
CREATE POLICY organisations_member_read ON tenancy.organisations FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM tenancy.memberships m
                  WHERE m.organisation_id = organisations.id
                    AND m.user_id = (SELECT app.current_user_id())
                    AND m.status = 'active'));
CREATE POLICY organisations_tenant_update ON tenancy.organisations FOR UPDATE TO awardwise_app
  USING (id = (SELECT app.current_organisation_id())) WITH CHECK (id = (SELECT app.current_organisation_id()));
GRANT SELECT ON tenancy.organisations TO awardwise_app;
GRANT UPDATE (legal_name, trading_name, abn) ON tenancy.organisations TO awardwise_app;

-- tenancy.memberships: own memberships (any org) readable; org memberships managed in context.
ALTER TABLE tenancy.memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY memberships_self_read ON tenancy.memberships FOR SELECT TO awardwise_app
  USING (user_id = (SELECT app.current_user_id()));
CREATE POLICY tenant_isolation ON tenancy.memberships TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
GRANT SELECT ON tenancy.memberships TO awardwise_app;
GRANT INSERT (organisation_id, user_id, role_key, status, added_by) ON tenancy.memberships TO awardwise_app;
GRANT UPDATE (role_key, status) ON tenancy.memberships TO awardwise_app;

-- Plain tenant tables.
ALTER TABLE tenancy.workplaces ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenancy.workplaces TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
GRANT SELECT, INSERT, UPDATE ON tenancy.workplaces TO awardwise_app;

ALTER TABLE workforce.employee_records ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workforce.employee_records TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
GRANT SELECT, INSERT, UPDATE ON workforce.employee_records TO awardwise_app;

ALTER TABLE workforce.employments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workforce.employments TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
GRANT SELECT, INSERT, UPDATE ON workforce.employments TO awardwise_app;

-- audit.events: append-only. Tenants read their own; users read their own identity events.
ALTER TABLE audit.events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit.events FOR SELECT TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY events_self_read ON audit.events FOR SELECT TO awardwise_app
  USING (organisation_id IS NULL AND actor_user_id = (SELECT app.current_user_id()));
CREATE POLICY events_insert ON audit.events FOR INSERT TO awardwise_app
  WITH CHECK (organisation_id IS NULL OR organisation_id = (SELECT app.current_organisation_id()));
GRANT SELECT, INSERT ON audit.events TO awardwise_app;

-- audit.row_changes: written only by the trigger; tenants read their own.
ALTER TABLE audit.row_changes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit.row_changes FOR SELECT TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()));
GRANT SELECT ON audit.row_changes TO awardwise_app;

-- Platform tables gain organisation foreign keys now that organisations exist.
ALTER TABLE platform.jobs ADD CONSTRAINT jobs_organisation_fk FOREIGN KEY (organisation_id) REFERENCES tenancy.organisations (id);
ALTER TABLE platform.outbox_events ADD CONSTRAINT outbox_organisation_fk FOREIGN KEY (organisation_id) REFERENCES tenancy.organisations (id);
