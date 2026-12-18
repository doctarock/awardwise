-- 0020_account_closure
-- A person closes their own account (Milestone 015, ADR-0029).
--
-- Principles enforced here:
--   * What belongs to the person is erased: sign-in details, sessions,
--     notifications, email log, qualifications and evidence.
--   * What belongs to an employer stays: its employee records, requests,
--     disputes and history. They point at an account that no longer says who
--     it was, except where the person acted for an organisation or as staff,
--     when the name stays on what they did.
--   * Nobody can leave an organisation that has people or employee records
--     without an owner, and staff give up their role first.
--   * A closed account is final. The address can be used for a new account,
--     which has no connection to the old one.

ALTER TABLE identity.users DROP CONSTRAINT users_status_check;
ALTER TABLE identity.users ADD CONSTRAINT users_status_check CHECK (status IN ('active', 'deactivated', 'closed'));
ALTER TABLE identity.users ADD COLUMN closed_at timestamptz;
ALTER TABLE identity.users ADD CONSTRAINT users_closed_check CHECK ((status = 'closed') = (closed_at IS NOT NULL));

-- A share outlives the item it was for: the employer's review may cite it.
ALTER TABLE personal.evidence_shares ALTER COLUMN evidence_item_id DROP NOT NULL;
ALTER TABLE personal.evidence_shares DROP CONSTRAINT evidence_shares_evidence_item_id_fkey;
ALTER TABLE personal.evidence_shares ADD CONSTRAINT evidence_shares_evidence_item_id_fkey
  FOREIGN KEY (evidence_item_id) REFERENCES personal.evidence_items (id) ON DELETE SET NULL;
COMMENT ON COLUMN personal.evidence_shares.evidence_item_id IS 'NULL once the person closed their account and the item was erased.';

CREATE OR REPLACE FUNCTION personal.guard_evidence_share() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_user uuid := app.current_user_id();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'a user context is required' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.user_id := v_user;
    NEW.shared_at := now();
    NEW.revoked_at := NULL;
    IF NOT EXISTS (SELECT 1 FROM personal.evidence_items i WHERE i.id = NEW.evidence_item_id AND i.user_id = v_user AND i.archived_at IS NULL) THEN
      RAISE EXCEPTION 'You can only share your own current evidence.' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM workforce.employment_links l
                    WHERE l.organisation_id = NEW.organisation_id AND l.id = NEW.link_id AND l.user_id = v_user AND l.status = 'verified') THEN
      RAISE EXCEPTION 'Evidence can only be shared with an employer over your own verified link.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  -- The item was erased (the foreign key sets this; the app role cannot).
  IF OLD.evidence_item_id IS NOT NULL AND NEW.evidence_item_id IS NULL THEN
    NEW.revoked_at := coalesce(OLD.revoked_at, now());
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'This share has already been withdrawn.' USING ERRCODE = '55000';
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN
    NEW.revoked_at := now();
  END IF;
  RETURN NEW;
END
$$;

-- Nothing is added to an account that is closing. The row lock waits for a
-- closure in progress, then finds the account no longer active.
CREATE FUNCTION personal.guard_account_active() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  -- Someone else's account is for Row Level Security to refuse.
  IF NEW.user_id IS DISTINCT FROM app.current_user_id() THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM identity.users u WHERE u.id = NEW.user_id AND u.status = 'active' FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This account is closed.' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION personal.guard_account_active() FROM PUBLIC;
CREATE TRIGGER qualifications_account_active BEFORE INSERT ON personal.qualifications FOR EACH ROW EXECUTE FUNCTION personal.guard_account_active();
CREATE TRIGGER evidence_items_account_active BEFORE INSERT ON personal.evidence_items FOR EACH ROW EXECUTE FUNCTION personal.guard_account_active();

-- What closing the current user's account would do to each organisation they
-- belong to. SECURITY DEFINER (reviewed allow-list): outside an organisation
-- context a person sees only their own membership, not whether another owner
-- exists. It answers only for the caller's own organisations.
--   leave        they stop being a member
--   close        they are its only member and it has no employee records: it closes
--   needs_owner  it has other members or employee records, and no other owner
CREATE FUNCTION identity.account_closure_organisations()
RETURNS TABLE (organisation_id uuid, organisation_name text, outcome text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  SELECT o.id, coalesce(o.trading_name, o.legal_name),
         CASE
           WHEN m.role_key <> 'owner' OR m.status <> 'active' OR EXISTS (
             SELECT 1 FROM tenancy.memberships x JOIN identity.users u ON u.id = x.user_id
              WHERE x.organisation_id = o.id AND x.user_id <> m.user_id AND x.role_key = 'owner' AND x.status = 'active' AND u.status = 'active') THEN 'leave'
           WHEN EXISTS (SELECT 1 FROM tenancy.memberships x WHERE x.organisation_id = o.id AND x.user_id <> m.user_id AND x.status <> 'removed')
             OR EXISTS (SELECT 1 FROM workforce.employee_records e WHERE e.organisation_id = o.id) THEN 'needs_owner'
           ELSE 'close'
         END
    FROM tenancy.memberships m JOIN tenancy.organisations o ON o.id = m.organisation_id
   WHERE m.user_id = app.current_user_id() AND m.status <> 'removed' AND o.status <> 'closed'
   ORDER BY 2, 1
$$;

-- Close the current user's account. SECURITY DEFINER (reviewed allow-list):
-- the application role may not delete these rows or change these columns.
-- It acts only on app.current_user_id(). The API checks the password first
-- and ends the person's employment links, so their employers are told.
CREATE FUNCTION identity.close_account() RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_user  uuid := app.current_user_id();
  v_email text;
  v_name  text;
BEGIN
  SELECT u.email INTO v_email FROM identity.users u WHERE u.id = v_user AND u.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an active account is required' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM identity.platform_admins a WHERE a.user_id = v_user AND a.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'This account has an AwardWise staff role. The role must be removed first.' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM workforce.employment_links l WHERE l.user_id = v_user AND l.status IN ('claimed', 'verified')) THEN
    RAISE EXCEPTION 'The links to your employers must be ended first.' USING ERRCODE = '55000';
  END IF;

  -- As in the organisation service: lock the owners, so that two of them
  -- cannot both leave believing the other stays.
  PERFORM 1 FROM tenancy.memberships x
    WHERE x.role_key = 'owner'
      AND x.organisation_id IN (SELECT m.organisation_id FROM tenancy.memberships m WHERE m.user_id = v_user AND m.status <> 'removed')
    ORDER BY x.id FOR UPDATE;
  SELECT string_agg(c.organisation_name, ', ') INTO v_name FROM identity.account_closure_organisations() c WHERE c.outcome = 'needs_owner';
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'You are the only owner of: %. Make someone else an owner first.', v_name USING ERRCODE = '55000';
  END IF;
  UPDATE tenancy.organisations o SET status = 'closed'
   WHERE o.id IN (SELECT c.organisation_id FROM identity.account_closure_organisations() c WHERE c.outcome = 'close');
  UPDATE tenancy.memberships SET status = 'removed' WHERE user_id = v_user AND status <> 'removed';

  -- Work waiting to email the person.
  DELETE FROM platform.jobs j WHERE j.status = 'pending' AND (
    (j.job_type = 'notify.send_email_token' AND j.payload ->> 'tokenId' IN (SELECT t.id::text FROM identity.email_tokens t WHERE t.user_id = v_user))
    OR (j.job_type = 'notify.send_email' AND j.payload ->> 'messageId' IN (SELECT m.id::text FROM notify.email_messages m WHERE m.user_id = v_user)));
  DELETE FROM notify.email_messages WHERE user_id = v_user OR to_address = v_email;
  DELETE FROM notify.notifications WHERE user_id = v_user;
  DELETE FROM notify.preferences WHERE user_id = v_user;
  DELETE FROM identity.email_tokens WHERE user_id = v_user;
  DELETE FROM identity.sessions WHERE user_id = v_user;
  DELETE FROM personal.evidence_items WHERE user_id = v_user;
  DELETE FROM personal.qualifications WHERE user_id = v_user;
  -- The sign-in history stays as events; where from does not. An
  -- organisation's own audit log is the organisation's and is not changed.
  UPDATE audit.events SET ip_address = NULL WHERE actor_user_id = v_user AND organisation_id IS NULL AND ip_address IS NOT NULL;

  UPDATE identity.users u
     SET status = 'closed', closed_at = now(), email_verified_at = NULL,
         email = 'closed-' || u.id || '@account.invalid',
         password_hash = 'scrypt$closed',
         display_name = CASE WHEN identity.account_name_is_kept() THEN u.display_name ELSE 'Closed account' END
   WHERE u.id = v_user;
END
$$;

-- Does the caller's name stay on what they did? Only if they were a member of
-- an organisation that still exists, or AwardWise staff. The same rule answers
-- the question before closing and applies it when closing.
CREATE FUNCTION identity.account_name_is_kept() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  SELECT EXISTS (SELECT 1 FROM identity.platform_admins a WHERE a.user_id = app.current_user_id())
      OR EXISTS (SELECT 1 FROM tenancy.memberships m JOIN tenancy.organisations o ON o.id = m.organisation_id
                  WHERE m.user_id = app.current_user_id() AND o.status <> 'closed'
                    AND NOT EXISTS (SELECT 1 FROM identity.account_closure_organisations() c WHERE c.organisation_id = o.id AND c.outcome = 'close'))
$$;

REVOKE ALL ON FUNCTION identity.account_closure_organisations(), identity.close_account(), identity.account_name_is_kept() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.account_closure_organisations(), identity.close_account(), identity.account_name_is_kept() TO awardwise_app;
