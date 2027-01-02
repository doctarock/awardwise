-- 0029_payroll_providers: connecting a payroll provider through its own
-- sign-in (OAuth 2.0), read-only (Milestone 013, ADR-0037).
--
-- * A connection names its provider. Which providers exist is the
--   application's list (packages/payroll/src/providers); the database checks
--   only the form of the name.
-- * payroll.provider_tokens holds a connection's access and refresh tokens,
--   encrypted by the application with DATA_ENCRYPTION_KEY and bound to the
--   connection (ADR-0034). It has no row history: audit.row_changes would keep
--   a copy of every token.
-- * payroll.oauth_states holds a sign-in in progress: the hash of the state
--   sent to the provider, and the PKCE verifier, encrypted. One use, 10 minutes.
-- * Both go with their connection: deleting a connection (an organisation's
--   deletion, ADR-0035) deletes them.

ALTER TABLE payroll.connections DROP CONSTRAINT connections_provider_check;
ALTER TABLE payroll.connections ADD CONSTRAINT connections_provider_check CHECK (provider ~ '^[a-z][a-z0-9_]{1,39}$');

CREATE TABLE payroll.provider_tokens (
  organisation_id            uuid         NOT NULL,
  id                         uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id              uuid         NOT NULL UNIQUE,
  key_id                     text         NOT NULL CHECK (key_id ~ '^[0-9a-f]{16}$'),
  access_token_ciphertext    bytea        NOT NULL CHECK (length(access_token_ciphertext) BETWEEN 30 AND 20000),
  refresh_token_ciphertext   bytea        CHECK (length(refresh_token_ciphertext) BETWEEN 30 AND 20000),
  access_expires_at          timestamptz,
  scope                      text         CHECK (length(scope) <= 2000),
  -- The provider's own account or organisation the person chose, where it has one.
  external_tenant_id         text         CHECK (length(external_tenant_id) <= 200),
  external_tenant_name       text         CHECK (length(external_tenant_name) <= 200),
  authorised_by              uuid         REFERENCES identity.users (id),
  authorised_at              timestamptz  NOT NULL DEFAULT now(),
  refreshed_at               timestamptz,
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, connection_id) REFERENCES payroll.connections (organisation_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE payroll.provider_tokens IS 'A connection''s provider tokens, encrypted by the application (ADR-0037). No row history.';

CREATE TABLE payroll.oauth_states (
  organisation_id            uuid         NOT NULL,
  id                         uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id              uuid         NOT NULL,
  user_id                    uuid         NOT NULL REFERENCES identity.users (id),
  state_hash                 bytea        NOT NULL UNIQUE CHECK (length(state_hash) = 32),
  key_id                     text         NOT NULL CHECK (key_id ~ '^[0-9a-f]{16}$'),
  code_verifier_ciphertext   bytea        NOT NULL CHECK (length(code_verifier_ciphertext) BETWEEN 30 AND 1000),
  created_at                 timestamptz  NOT NULL DEFAULT now(),
  expires_at                 timestamptz  NOT NULL,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, connection_id) REFERENCES payroll.connections (organisation_id, id) ON DELETE CASCADE
);
CREATE INDEX oauth_states_connection_idx ON payroll.oauth_states (organisation_id, connection_id);
COMMENT ON TABLE payroll.oauth_states IS 'Provider sign-ins in progress (ADR-0037): the state''s SHA-256 and the PKCE verifier, encrypted. One use, 10 minutes.';

-- A person signs in to the provider; the stamp is theirs, and a state is theirs alone.
CREATE FUNCTION payroll.guard_provider_tokens() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'Provider tokens are stored for a signed-in person' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payroll.connections c
                  WHERE c.organisation_id = NEW.organisation_id AND c.id = NEW.connection_id AND c.status = 'active' AND c.provider <> 'csv') THEN
    RAISE EXCEPTION 'Tokens belong to an active provider connection' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.authorised_by := app.current_user_id();
    NEW.authorised_at := now();
    NEW.refreshed_at := NULL;
  ELSE
    IF NEW.connection_id <> OLD.connection_id OR NEW.organisation_id <> OLD.organisation_id OR NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'Tokens stay with their connection' USING ERRCODE = '55000';
    END IF;
    NEW.authorised_by := OLD.authorised_by;
    NEW.authorised_at := OLD.authorised_at;
    NEW.refreshed_at := now();
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER provider_tokens_guard BEFORE INSERT OR UPDATE ON payroll.provider_tokens FOR EACH ROW EXECUTE FUNCTION payroll.guard_provider_tokens();

CREATE FUNCTION payroll.guard_oauth_state() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF NEW.user_id IS DISTINCT FROM app.current_user_id() THEN
    RAISE EXCEPTION 'A provider sign-in belongs to the person who started it' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payroll.connections c
                  WHERE c.organisation_id = NEW.organisation_id AND c.id = NEW.connection_id AND c.status = 'active' AND c.provider <> 'csv') THEN
    RAISE EXCEPTION 'A provider sign-in is for an active provider connection' USING ERRCODE = '23514';
  END IF;
  NEW.created_at := now();
  NEW.expires_at := now() + interval '10 minutes';
  RETURN NEW;
END
$$;
CREATE TRIGGER oauth_states_guard BEFORE INSERT ON payroll.oauth_states FOR EACH ROW EXECUTE FUNCTION payroll.guard_oauth_state();

REVOKE ALL ON FUNCTION payroll.guard_provider_tokens(), payroll.guard_oauth_state() FROM PUBLIC;

ALTER TABLE payroll.provider_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll.oauth_states ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payroll.provider_tokens TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id())) WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
-- A state is seen and used only by the person who started the sign-in.
CREATE POLICY own_sign_in ON payroll.oauth_states TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()) AND user_id = (SELECT app.current_user_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()) AND user_id = (SELECT app.current_user_id()));

GRANT SELECT, DELETE,
      INSERT (organisation_id, connection_id, key_id, access_token_ciphertext, refresh_token_ciphertext, access_expires_at, scope, external_tenant_id, external_tenant_name),
      UPDATE (key_id, access_token_ciphertext, refresh_token_ciphertext, access_expires_at, scope, external_tenant_id, external_tenant_name)
  ON payroll.provider_tokens TO awardwise_app;
GRANT SELECT, DELETE, INSERT (organisation_id, connection_id, user_id, state_hash, key_id, code_verifier_ciphertext)
  ON payroll.oauth_states TO awardwise_app;
