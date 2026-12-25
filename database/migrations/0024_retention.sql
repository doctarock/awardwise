-- 0024_retention: retention limits (Milestone 015, ADR-0033).
--
-- Personal information that is no longer needed is deleted, or reduced, by
-- platform.apply_retention(), which the worker runs every few hours:
--
--   ended sign-in sessions (address, browser)      deleted 90 days after they ended
--   email links (verification, password reset)     deleted 90 days after they expired
--   sent-email records (address, subject)          deleted 90 days after sending
--   sign-in throttle counters                      deleted a day after their window
--   finished background jobs                       deleted 30 days after finishing
--   delivered outbox events                        deleted 30 days after delivery
--   addresses in the audit log                     shortened after 90 days to the
--                                                  network (/24 for IPv4, /48 for IPv6)
--
-- Employee, employment and pay records, and an organisation's own audit
-- trail, are kept: the Fair Work Act 2009 (s 535) requires employers to keep
-- employee records for 7 years. Nothing here touches them.
--
-- The periods are fixed here, not passed in, so the application cannot
-- shorten or lengthen them. The function works in batches; a call reports
-- whether there is more to do.

-- The sweeps read by age; these keep them from reading whole tables.
CREATE INDEX jobs_finished_idx ON platform.jobs (completed_at) WHERE status IN ('succeeded', 'dead', 'cancelled');
CREATE INDEX outbox_events_dispatched_idx ON platform.outbox_events (dispatched_at) WHERE dispatched_at IS NOT NULL;
CREATE INDEX audit_events_full_address_idx ON audit.events (occurred_at)
  WHERE ip_address IS NOT NULL AND masklen(ip_address) > CASE family(ip_address) WHEN 4 THEN 24 ELSE 48 END;

-- SECURITY DEFINER (reviewed allow-list): the application role may not
-- delete these rows or change audit events.
CREATE FUNCTION platform.apply_retention(p_batch integer DEFAULT 5000) RETURNS jsonb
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

  IF v_total > 0 THEN
    INSERT INTO audit.events (actor_type, action, details)
    VALUES ('system', 'platform.retention_applied', v_counts || jsonb_build_object('more', v_more));
  END IF;

  RETURN v_counts || jsonb_build_object('more', v_more);
END
$$;

COMMENT ON FUNCTION platform.apply_retention(integer) IS 'Deletes or shortens personal information past its retention period (ADR-0033). Periods are fixed here.';

REVOKE ALL ON FUNCTION platform.apply_retention(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.apply_retention(integer) TO awardwise_app;
