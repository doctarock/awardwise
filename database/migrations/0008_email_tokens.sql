-- 0008_email_tokens
-- Email address verification and password reset by single-use link (ADR-0013).
--
-- A token row is created by the API (the user asked for a link) without a
-- token. The worker mints the token at send time, stores only its SHA-256
-- hash, and emails the link, so the token never exists in the database, a
-- job payload or a log. A retry mints a fresh token, which invalidates any
-- earlier link for the same row.
--
-- Redeeming a token needs no session (the link may be opened on another
-- device), so two reviewed SECURITY DEFINER functions do it. Each checks the
-- purpose, expiry and single use, and changes only the account that the
-- token belongs to.

CREATE TABLE identity.email_tokens (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES identity.users (id),
  purpose     text        NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
  -- The address the link is sent to. Verification applies only while the
  -- account still has this address.
  email       text        NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1),
  token_hash  bytea       UNIQUE CHECK (length(token_hash) = 32),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  sent_at     timestamptz,
  used_at     timestamptz,
  revoked_at  timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),
  CHECK (sent_at IS NULL OR token_hash IS NOT NULL),
  CHECK (used_at IS NULL OR token_hash IS NOT NULL),
  CHECK (used_at IS NULL OR revoked_at IS NULL)
);
CREATE INDEX email_tokens_user_idx ON identity.email_tokens (user_id, purpose) WHERE used_at IS NULL AND revoked_at IS NULL;
COMMENT ON TABLE identity.email_tokens IS 'Single-use email links. Only the SHA-256 hash of a token is stored, minted by the sender at send time.';

ALTER TABLE identity.email_tokens ENABLE ROW LEVEL SECURITY;

-- The account owner requests links and withdraws their own outstanding ones.
CREATE POLICY email_tokens_owner ON identity.email_tokens TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
GRANT SELECT (id, user_id, purpose, created_at, expires_at, sent_at, used_at, revoked_at) ON identity.email_tokens TO awardwise_app;
GRANT INSERT (user_id, purpose, email, expires_at) ON identity.email_tokens TO awardwise_app;
GRANT UPDATE (revoked_at) ON identity.email_tokens TO awardwise_app;

-- The sender (notify role) mints the token and records that it was sent, for
-- outstanding links only.
CREATE POLICY email_tokens_notify_read ON identity.email_tokens FOR SELECT TO awardwise_notify USING (true);
CREATE POLICY email_tokens_notify_mint ON identity.email_tokens FOR UPDATE TO awardwise_notify
  USING (used_at IS NULL AND revoked_at IS NULL AND expires_at > now()) WITH CHECK (used_at IS NULL AND revoked_at IS NULL);
GRANT SELECT (id, user_id, purpose, email, created_at, expires_at, sent_at, used_at, revoked_at) ON identity.email_tokens TO awardwise_notify;
GRANT UPDATE (token_hash, sent_at) ON identity.email_tokens TO awardwise_notify;

-- The delivery log refers to the token row (never the token).
ALTER TABLE notify.email_messages ADD COLUMN email_token_id uuid UNIQUE REFERENCES identity.email_tokens (id);
ALTER TABLE notify.email_messages ADD CONSTRAINT email_messages_one_subject CHECK (num_nonnulls(notification_id, email_token_id) <= 1);
GRANT INSERT (email_token_id), SELECT (email_token_id) ON notify.email_messages TO awardwise_notify;
GRANT SELECT (email_token_id) ON notify.email_messages TO awardwise_app;

-- ---------------------------------------------------------------------------
-- Redemption (SECURITY DEFINER; reviewed allow-list)
-- ---------------------------------------------------------------------------

-- Verify the address of the account the token was sent to. Returns the user
-- id, or NULL if the token is unknown, used, revoked, expired, for another
-- purpose, or the account's address has changed since.
CREATE FUNCTION identity.verify_email(p_token_hash bytea) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  t identity.email_tokens%ROWTYPE;
BEGIN
  SELECT * INTO t FROM identity.email_tokens
   WHERE token_hash = p_token_hash AND purpose = 'verify_email'
   FOR UPDATE;
  IF NOT FOUND OR t.used_at IS NOT NULL OR t.revoked_at IS NOT NULL OR t.expires_at <= now() THEN
    RETURN NULL;
  END IF;
  UPDATE identity.users SET email_verified_at = coalesce(email_verified_at, now())
   WHERE id = t.user_id AND email = t.email AND status = 'active';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  UPDATE identity.email_tokens SET used_at = now() WHERE id = t.id;
  -- Other outstanding verification links for this account are no longer needed.
  UPDATE identity.email_tokens SET revoked_at = now()
   WHERE user_id = t.user_id AND purpose = 'verify_email' AND id <> t.id AND used_at IS NULL AND revoked_at IS NULL;
  RETURN t.user_id;
END
$$;

-- Set a new password with a reset token. Signs the account out everywhere,
-- withdraws its other reset links, and (because the link proves control of
-- the address) marks the address verified if it is unchanged. Returns the
-- user id, or NULL if the token cannot be used.
CREATE FUNCTION identity.reset_password(p_token_hash bytea, p_password_hash text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  t identity.email_tokens%ROWTYPE;
BEGIN
  IF p_password_hash IS NULL OR p_password_hash NOT LIKE 'scrypt$%' THEN
    RAISE EXCEPTION 'a scrypt password hash is required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO t FROM identity.email_tokens
   WHERE token_hash = p_token_hash AND purpose = 'reset_password'
   FOR UPDATE;
  IF NOT FOUND OR t.used_at IS NOT NULL OR t.revoked_at IS NOT NULL OR t.expires_at <= now() THEN
    RETURN NULL;
  END IF;
  UPDATE identity.users
     SET password_hash = p_password_hash,
         password_changed_at = now(),
         email_verified_at = CASE WHEN email = t.email THEN coalesce(email_verified_at, now()) ELSE email_verified_at END
   WHERE id = t.user_id AND status = 'active';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  UPDATE identity.email_tokens SET used_at = now() WHERE id = t.id;
  UPDATE identity.email_tokens SET revoked_at = now()
   WHERE user_id = t.user_id AND purpose = 'reset_password' AND id <> t.id AND used_at IS NULL AND revoked_at IS NULL;
  UPDATE identity.sessions SET revoked_at = now(), revoked_reason = 'password_changed'
   WHERE user_id = t.user_id AND revoked_at IS NULL;
  RETURN t.user_id;
END
$$;

REVOKE ALL ON FUNCTION identity.verify_email(bytea), identity.reset_password(bytea, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.verify_email(bytea), identity.reset_password(bytea, text) TO awardwise_app;
