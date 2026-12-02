-- 0007_notifications
-- In-app notifications, per-user email preferences and an email delivery log
-- (ADR-0013).
--
-- System actor: notifications are produced in the worker from outbox events
-- by the NOLOGIN role `awardwise_notify`, which the app role may assume with
-- SET LOCAL ROLE but does not inherit (the same pattern as the ingest role,
-- ADR-0010). It can address and render notifications: it reads account
-- emails and names, staff roles and the few knowledgebase and ingestion
-- fields that appear in messages. It cannot read password or session data,
-- tenant workforce records, or knowledgebase content.
--
-- Nothing secret is stored here: email bodies are never persisted, and
-- emails that carry a single-use link (verification, password reset,
-- invitations) mint their token at send time, outside this schema.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_notify') THEN
    CREATE ROLE awardwise_notify NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_notify' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'Role awardwise_notify must be NOLOGIN, NOSUPERUSER and NOBYPASSRLS.';
  END IF;
END
$$;

GRANT awardwise_notify TO awardwise_app WITH INHERIT FALSE, SET TRUE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
     WHERE m.roleid = 'awardwise_notify'::regrole AND m.member = 'awardwise_app'::regrole AND m.inherit_option
  ) THEN
    RAISE EXCEPTION 'awardwise_app must not inherit awardwise_notify privileges.';
  END IF;
END
$$;

CREATE SCHEMA notify;
REVOKE ALL ON SCHEMA notify FROM PUBLIC;
GRANT USAGE ON SCHEMA notify TO awardwise_app, awardwise_notify;
GRANT USAGE ON SCHEMA identity, kb, ingest, platform, app TO awardwise_notify;
GRANT EXECUTE ON FUNCTION app.current_user_id() TO awardwise_notify;

-- ---------------------------------------------------------------------------
-- Notifications: one row per recipient. Created only by the notify role.
-- ---------------------------------------------------------------------------
CREATE TABLE notify.notifications (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES identity.users (id),
  kind             text        NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND length(kind) <= 100),
  title            text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body             text        NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  -- Same-origin path only (never a full URL, never protocol-relative), so a
  -- notification cannot send anyone off-site.
  link             text        CHECK (link ~ '^/[A-Za-z0-9#?_.~-][^[:space:]\\]*$' AND length(link) <= 500),
  source_event_id  uuid        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  read_at          timestamptz,
  UNIQUE (user_id, source_event_id, kind)
);
CREATE INDEX notifications_user_idx ON notify.notifications (user_id, created_at DESC, id DESC);
CREATE INDEX notifications_unread_idx ON notify.notifications (user_id) WHERE read_at IS NULL;
COMMENT ON TABLE notify.notifications IS 'In-app notifications. Fanned out from outbox events by the notify role; the recipient can only mark them read or unread. Text never contains pay amounts or other sensitive values.';

-- ---------------------------------------------------------------------------
-- Email preferences: in-app notifications are always on; email is per kind.
-- No row means the kind's default (packages/notify/src/kinds.js).
-- ---------------------------------------------------------------------------
CREATE TABLE notify.preferences (
  user_id     uuid        NOT NULL REFERENCES identity.users (id),
  kind        text        NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND length(kind) <= 100),
  email       boolean     NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);
CREATE TRIGGER preferences_set_updated_at BEFORE UPDATE ON notify.preferences FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();

-- ---------------------------------------------------------------------------
-- Email delivery log. Records who was emailed what kind of message and the
-- outcome. Bodies are not stored; for notification emails they are rendered
-- from the notification at send time.
-- ---------------------------------------------------------------------------
CREATE TABLE notify.email_messages (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid        REFERENCES identity.users (id),
  to_address           text        NOT NULL CHECK (to_address = lower(to_address) AND length(to_address) BETWEEN 3 AND 254
                                                   AND position('@' IN to_address) > 1 AND to_address !~ '[[:space:]<>,;"]'),
  kind                 text        NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND length(kind) <= 100),
  subject              text        NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  notification_id      uuid        UNIQUE REFERENCES notify.notifications (id),
  status               text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'suppressed')),
  attempts             integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  provider_message_id  text        CHECK (length(provider_message_id) <= 300),
  last_error           text        CHECK (length(last_error) <= 1000),
  created_at           timestamptz NOT NULL DEFAULT now(),
  sent_at              timestamptz,
  CHECK ((status = 'sent') = (sent_at IS NOT NULL))
);
CREATE INDEX email_messages_created_idx ON notify.email_messages (created_at DESC);
COMMENT ON TABLE notify.email_messages IS 'Email delivery log. No bodies or tokens. Visible to platform administrators for operations.';

-- ---------------------------------------------------------------------------
-- Row Level Security and privileges
-- ---------------------------------------------------------------------------
ALTER TABLE notify.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notify.preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE notify.email_messages ENABLE ROW LEVEL SECURITY;

-- Recipients read their own notifications and mark them read or unread; nothing else.
CREATE POLICY notifications_owner_read ON notify.notifications FOR SELECT TO awardwise_app
  USING (user_id = (SELECT app.current_user_id()));
CREATE POLICY notifications_owner_mark ON notify.notifications FOR UPDATE TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
GRANT SELECT ON notify.notifications TO awardwise_app;
GRANT UPDATE (read_at) ON notify.notifications TO awardwise_app;

CREATE POLICY preferences_owner ON notify.preferences TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
GRANT SELECT, INSERT (user_id, kind, email), UPDATE (email) ON notify.preferences TO awardwise_app;

CREATE POLICY email_messages_admin_read ON notify.email_messages FOR SELECT TO awardwise_app
  USING ((SELECT app.current_platform_role()) = 'platform_admin');
GRANT SELECT (id, user_id, to_address, kind, subject, notification_id, status, attempts, last_error, created_at, sent_at)
  ON notify.email_messages TO awardwise_app;

-- The notify role: fan out, then deliver.
CREATE POLICY notifications_notify_insert ON notify.notifications FOR INSERT TO awardwise_notify WITH CHECK (read_at IS NULL);
CREATE POLICY notifications_notify_read ON notify.notifications FOR SELECT TO awardwise_notify USING (true);
GRANT INSERT (user_id, kind, title, body, link, source_event_id) ON notify.notifications TO awardwise_notify;
GRANT SELECT (id, user_id, kind, title, body, link, source_event_id, created_at) ON notify.notifications TO awardwise_notify;

CREATE POLICY preferences_notify_read ON notify.preferences FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT ON notify.preferences TO awardwise_notify;

CREATE POLICY email_messages_notify ON notify.email_messages TO awardwise_notify USING (true) WITH CHECK (true);
GRANT SELECT, INSERT (user_id, to_address, kind, subject, notification_id, status),
      UPDATE (status, attempts, provider_message_id, last_error, sent_at)
  ON notify.email_messages TO awardwise_notify;

-- Reading the event, and enqueueing delivery jobs in the same transaction.
GRANT SELECT (event_id, event_type, aggregate_type, aggregate_id, payload, organisation_id, occurred_at) ON platform.outbox_events TO awardwise_notify;
GRANT SELECT, INSERT ON platform.jobs TO awardwise_notify;

-- Addressing: account emails and names (never password or session data), and staff roles.
CREATE POLICY users_notify_read ON identity.users FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (id, email, display_name, status, email_verified_at) ON identity.users TO awardwise_notify;
CREATE POLICY platform_admins_notify_read ON identity.platform_admins FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (user_id, role, revoked_at) ON identity.platform_admins TO awardwise_notify;

-- Rendering staff notifications: instrument titles, published version labels,
-- and the state of extractions and detected changes. No content.
CREATE POLICY instruments_notify_read ON kb.instruments FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (id, code, title) ON kb.instruments TO awardwise_notify;
CREATE POLICY versions_notify_read ON kb.instrument_versions FOR SELECT TO awardwise_notify
  USING (published_at IS NOT NULL);
GRANT SELECT (id, instrument_id, version_label, status, published_at) ON kb.instrument_versions TO awardwise_notify;
CREATE POLICY extractions_notify_read ON ingest.extractions FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (id, status, trigger, auto_publication, instrument_code, effective_from) ON ingest.extractions TO awardwise_notify;
CREATE POLICY changes_notify_read ON ingest.changes FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (id, feed_id, significance, status) ON ingest.changes TO awardwise_notify;
CREATE POLICY feeds_notify_read ON ingest.feeds FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (id, name) ON ingest.feeds TO awardwise_notify;
