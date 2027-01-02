-- 0028_registration_links: signing up no longer reveals whether an address
-- already has an account (ADR-0036).
--
-- * Signing up records a pending registration (identity.registrations): the
--   address, the name and the password hash. No account exists yet, and the
--   answer is the same whatever the address.
-- * The sender (notify role) decides at send time. A new address gets a
--   single-use link (only its hash is stored, as for other links); an address
--   that already has an account gets a notice saying so, with no link.
-- * Opening the link creates the account, with the address verified
--   (identity.complete_registration, SECURITY DEFINER). Every pending
--   registration for that address then goes.
-- * A pending registration lasts 24 hours and is deleted a day after it
--   expires (platform.apply_retention, replaced below).

CREATE TABLE identity.registrations (
  id             uuid        PRIMARY KEY,
  email          text        NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1),
  display_name   text        NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  password_hash  text        NOT NULL CHECK (length(password_hash) BETWEEN 1 AND 500),
  token_hash     bytea       UNIQUE CHECK (length(token_hash) = 32),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  sent_at        timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days')
);
CREATE INDEX registrations_email_idx ON identity.registrations (email);
CREATE INDEX registrations_expires_idx ON identity.registrations (expires_at);
COMMENT ON TABLE identity.registrations IS 'Pending sign-ups (ADR-0036). No account until the emailed link is opened. Only the SHA-256 hash of a link token is stored.';

ALTER TABLE identity.registrations ENABLE ROW LEVEL SECURITY;

-- The API records a sign-up and nothing else: it cannot read, change or
-- delete pending registrations.
CREATE POLICY registrations_app_insert ON identity.registrations FOR INSERT TO awardwise_app
  WITH CHECK (token_hash IS NULL AND sent_at IS NULL);
GRANT INSERT (id, email, display_name, password_hash, expires_at) ON identity.registrations TO awardwise_app;

-- The sender reads the address (never the password hash), mints the token and
-- records that it sent the email.
CREATE POLICY registrations_notify_read ON identity.registrations FOR SELECT TO awardwise_notify USING (true);
CREATE POLICY registrations_notify_mint ON identity.registrations FOR UPDATE TO awardwise_notify
  USING (sent_at IS NULL AND expires_at > now()) WITH CHECK (true);
GRANT SELECT (id, email, created_at, expires_at, sent_at) ON identity.registrations TO awardwise_notify;
GRANT UPDATE (token_hash, sent_at) ON identity.registrations TO awardwise_notify;

-- The email log names the registration an email was about.
ALTER TABLE notify.email_messages ADD COLUMN registration_id uuid UNIQUE REFERENCES identity.registrations (id) ON DELETE SET NULL;
ALTER TABLE notify.email_messages DROP CONSTRAINT email_messages_one_subject;
ALTER TABLE notify.email_messages ADD CONSTRAINT email_messages_one_subject
  CHECK (num_nonnulls(notification_id, email_token_id, invitation_id, registration_id) <= 1);
GRANT INSERT (registration_id), SELECT (registration_id) ON notify.email_messages TO awardwise_notify;

-- Accounts are now created only by identity.complete_registration. The API
-- could otherwise create one directly and learn from the refusal that an
-- address is taken.
DROP POLICY users_self_insert ON identity.users;
REVOKE INSERT ON identity.users FROM awardwise_app;

-- ---------------------------------------------------------------------------
-- Opening the link (SECURITY DEFINER; reviewed allow-list)
-- ---------------------------------------------------------------------------

-- Create the account the link was sent for, with its address verified, and
-- withdraw every pending registration for the address. Returns the new
-- account's id, or NULL if the link is unknown or expired, or the address has
-- an account by now.
CREATE FUNCTION identity.complete_registration(p_token_hash bytea) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  r    identity.registrations%ROWTYPE;
  v_id uuid;
BEGIN
  IF p_token_hash IS NULL OR length(p_token_hash) <> 32 THEN
    RETURN NULL;
  END IF;
  SELECT * INTO r FROM identity.registrations WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR r.expires_at <= now() THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM identity.users u WHERE u.email = r.email) THEN
    DELETE FROM identity.registrations WHERE email = r.email;
    RETURN NULL;
  END IF;
  BEGIN
    INSERT INTO identity.users (email, display_name, password_hash, email_verified_at)
    VALUES (r.email, r.display_name, r.password_hash, now())
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    -- Another link for the same address was opened at the same moment.
    RETURN NULL;
  END;
  DELETE FROM identity.registrations WHERE email = r.email;
  RETURN v_id;
END
$$;

COMMENT ON FUNCTION identity.complete_registration(bytea) IS 'Creates the account for a registration link (ADR-0036). NULL if the link cannot be used.';
REVOKE ALL ON FUNCTION identity.complete_registration(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.complete_registration(bytea) TO awardwise_app;

-- ---------------------------------------------------------------------------
-- Retention: pending registrations go a day after they expire.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION platform.apply_retention(p_batch integer DEFAULT 5000) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_batch  integer := least(greatest(coalesce(p_batch, 5000), 1), 50000);
  v_counts jsonb := '{}'::jsonb;
  v_total  bigint := 0;
  v_more   boolean := false;
  n        integer;
BEGIN
  -- One sweep at a time, however many workers there are.
  IF NOT pg_try_advisory_xact_lock(hashtext('awardwise.apply_retention')) THEN
    RETURN jsonb_build_object('skipped', true);
  END IF;

  DELETE FROM identity.sessions s WHERE s.id IN (
    SELECT x.id FROM identity.sessions x
     WHERE coalesce(x.revoked_at, least(x.idle_expires_at, x.absolute_expires_at)) < now() - interval '90 days'
     LIMIT v_batch);
  GET DIAGNOSTICS n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('sessions', n); v_total := v_total + n; v_more := v_more OR n = v_batch;

  -- Messages still waiting to be sent are left for the sender.
  DELETE FROM notify.email_messages m WHERE m.id IN (
    SELECT x.id FROM notify.email_messages x
     WHERE x.status IN ('sent', 'failed', 'suppressed')
       AND coalesce(x.sent_at, x.created_at) < now() - interval '90 days'
     LIMIT v_batch);
  GET DIAGNOSTICS n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('emailMessages', n); v_total := v_total + n; v_more := v_more OR n = v_batch;

  -- A link lasts at most 7 days. One still named by a kept email record
  -- waits for that record (deleted above when it is old enough).
  DELETE FROM identity.email_tokens t WHERE t.id IN (
    SELECT x.id FROM identity.email_tokens x
     WHERE x.expires_at < now() - interval '90 days'
       AND NOT EXISTS (SELECT 1 FROM notify.email_messages m WHERE m.email_token_id = x.id)
     LIMIT v_batch);
  GET DIAGNOSTICS n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('emailTokens', n); v_total := v_total + n; v_more := v_more OR n = v_batch;

  -- The longest throttle window is an hour.
  DELETE FROM identity.auth_throttle a WHERE a.key IN (
    SELECT x.key FROM identity.auth_throttle x WHERE x.window_start < now() - interval '1 day' LIMIT v_batch);
  GET DIAGNOSTICS n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('throttleCounters', n); v_total := v_total + n; v_more := v_more OR n = v_batch;

  DELETE FROM platform.jobs j WHERE j.id IN (
    SELECT x.id FROM platform.jobs x
     WHERE x.status IN ('succeeded', 'dead', 'cancelled') AND x.completed_at < now() - interval '30 days'
     LIMIT v_batch);
  GET DIAGNOSTICS n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('jobs', n); v_total := v_total + n; v_more := v_more OR n = v_batch;

  DELETE FROM platform.outbox_events e WHERE e.id IN (
    SELECT x.id FROM platform.outbox_events x
     WHERE x.dispatched_at IS NOT NULL AND x.dispatched_at < now() - interval '30 days'
     LIMIT v_batch);
  GET DIAGNOSTICS n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('outboxEvents', n); v_total := v_total + n; v_more := v_more OR n = v_batch;

  UPDATE audit.events e
     SET ip_address = CASE family(e.ip_address) WHEN 4 THEN network(set_masklen(e.ip_address, 24))::inet
                                                ELSE network(set_masklen(e.ip_address, 48))::inet END
   WHERE e.id IN (
    SELECT x.id FROM audit.events x
     WHERE x.ip_address IS NOT NULL
       AND masklen(x.ip_address) > CASE family(x.ip_address) WHEN 4 THEN 24 ELSE 48 END
       AND x.occurred_at < now() - interval '90 days'
     LIMIT v_batch);
  GET DIAGNOSTICS n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('auditAddressesShortened', n); v_total := v_total + n; v_more := v_more OR n = v_batch;

  -- A pending registration holds a password hash; it lasts 24 hours.
  DELETE FROM identity.registrations r WHERE r.id IN (
    SELECT x.id FROM identity.registrations x WHERE x.expires_at < now() - interval '1 day' LIMIT v_batch);
  GET DIAGNOSTICS n = ROW_COUNT;
  v_counts := v_counts || jsonb_build_object('registrations', n); v_total := v_total + n; v_more := v_more OR n = v_batch;

  IF v_total > 0 THEN
    INSERT INTO audit.events (actor_type, action, details)
    VALUES ('system', 'platform.retention_applied', v_counts || jsonb_build_object('more', v_more));
  END IF;

  RETURN v_counts || jsonb_build_object('more', v_more);
END
$$;

COMMENT ON FUNCTION platform.apply_retention(integer) IS 'Deletes or shortens personal information past its retention period (ADR-0033, ADR-0036). Periods are fixed here.';
