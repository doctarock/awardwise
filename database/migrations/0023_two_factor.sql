-- 0023_two_factor: a second sign-in factor (ADR-0032).
--
-- * identity.mfa_factors: one authenticator (TOTP) per person. The secret is
--   encrypted by the application (AES-256-GCM, key outside the database,
--   bound to the user's id), so a database copy alone cannot produce codes.
-- * identity.mfa_recovery_codes: single-use codes, stored as SHA-256.
-- * identity.sessions: a session is either waiting for the second factor
--   (mfa_pending, short-lived) or records when it was verified. The API
--   creates a new session at each step instead of upgrading one.
-- * app.current_platform_role() answers only when the request has passed the
--   second factor (or the deployment does not require it): the API sets
--   app.staff_verified = 'on'. Without it, staff have no staff powers anywhere,
--   in staff routes or in the row policies that use the function.

CREATE TABLE identity.mfa_factors (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid        NOT NULL UNIQUE REFERENCES identity.users (id),
  kind               text        NOT NULL DEFAULT 'totp' CHECK (kind = 'totp'),
  secret_ciphertext  bytea       NOT NULL CHECK (length(secret_ciphertext) BETWEEN 30 AND 200),
  key_id             text        NOT NULL CHECK (key_id ~ '^[0-9a-f]{16}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  confirmed_at       timestamptz,
  last_used_step     bigint      CHECK (last_used_step >= 0)
);
COMMENT ON TABLE identity.mfa_factors IS 'Authenticator apps (TOTP). Secrets are encrypted by the application; confirmed_at is set once a code has been entered.';

CREATE TABLE identity.mfa_recovery_codes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES identity.users (id),
  code_hash   bytea       NOT NULL UNIQUE CHECK (length(code_hash) = 32),
  created_at  timestamptz NOT NULL DEFAULT now(),
  used_at     timestamptz
);
CREATE INDEX mfa_recovery_codes_user_idx ON identity.mfa_recovery_codes (user_id) WHERE used_at IS NULL;
COMMENT ON TABLE identity.mfa_recovery_codes IS 'Single-use recovery codes, SHA-256 only.';

ALTER TABLE identity.mfa_factors ENABLE ROW LEVEL SECURITY;
CREATE POLICY mfa_factors_owner ON identity.mfa_factors TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
GRANT SELECT, INSERT, DELETE ON identity.mfa_factors TO awardwise_app;
GRANT UPDATE (secret_ciphertext, key_id, created_at, confirmed_at, last_used_step) ON identity.mfa_factors TO awardwise_app;

ALTER TABLE identity.mfa_recovery_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY mfa_recovery_codes_owner ON identity.mfa_recovery_codes TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
GRANT SELECT, INSERT, DELETE ON identity.mfa_recovery_codes TO awardwise_app;
GRANT UPDATE (used_at) ON identity.mfa_recovery_codes TO awardwise_app;

-- Sessions: pending (password only) or verified (both factors).
ALTER TABLE identity.sessions
  ADD COLUMN mfa_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN mfa_verified_at timestamptz,
  ADD CONSTRAINT sessions_mfa_state CHECK (NOT (mfa_pending AND mfa_verified_at IS NOT NULL));
ALTER TABLE identity.sessions DROP CONSTRAINT sessions_revoked_reason_check;
ALTER TABLE identity.sessions ADD CONSTRAINT sessions_revoked_reason_check
  CHECK (revoked_reason IN ('logout', 'user_revoked', 'password_changed', 'admin', 'second_factor', 'second_factor_changed'));
GRANT SELECT (mfa_pending, mfa_verified_at) ON identity.sessions TO awardwise_app;
GRANT INSERT (mfa_pending, mfa_verified_at) ON identity.sessions TO awardwise_app;

-- The session lookup also returns the second-factor state (same allow-list entry).
DROP FUNCTION identity.resolve_session(bytea, integer);
CREATE FUNCTION identity.resolve_session(p_token_hash bytea, p_idle_seconds integer)
RETURNS TABLE (session_id uuid, user_id uuid, email text, display_name text,
               idle_expires_at timestamptz, absolute_expires_at timestamptz,
               mfa_pending boolean, mfa_verified_at timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  WITH s AS (
    SELECT s.id, s.user_id, u.email, u.display_name, s.idle_expires_at, s.absolute_expires_at, s.last_seen_at,
           s.mfa_pending, s.mfa_verified_at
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
  SELECT s.id, s.user_id, s.email, s.display_name, coalesce(touched.idle_expires_at, s.idle_expires_at), s.absolute_expires_at,
         s.mfa_pending, s.mfa_verified_at
    FROM s LEFT JOIN touched ON touched.id = s.id
$$;
REVOKE ALL ON FUNCTION identity.resolve_session(bytea, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.resolve_session(bytea, integer) TO awardwise_app;

-- Staff powers need a verified second factor (or a deployment that does not require one).
CREATE OR REPLACE FUNCTION app.current_platform_role() RETURNS text
LANGUAGE sql STABLE AS
$$ SELECT pa.role FROM identity.platform_admins pa
    WHERE pa.user_id = app.current_user_id() AND pa.revoked_at IS NULL
      AND current_setting('app.staff_verified', true) = 'on' $$;
