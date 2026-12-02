-- 0009_employment_links
-- Milestone 007 (ADR-0014): invitations, the claim → verify workflow,
-- independent employee access, personal qualifications and evidence,
-- evidence shares and change requests.
--
-- Principles enforced here:
--   * An invitation proves only control of an email address. Accepting one
--     creates a CLAIMED link, which grants nothing but the right to see the
--     link and the employer's name.
--   * Only a member of the organisation who is not the claimant can verify a
--     claim. Only a VERIFIED link lets the person read their own employee
--     record and employments, and nothing else of the employer's.
--   * Personal records (qualifications, evidence) belong to the person,
--     whatever happens to any employment. An employer sees an evidence item
--     only while it is shared over a verified link and not archived.
--   * A change request never overwrites the employer's record silently: the
--     current value is snapshotted by the database, the employer accepts or
--     declines, and row history keeps both values.

-- ---------------------------------------------------------------------------
-- Invitations
-- ---------------------------------------------------------------------------
CREATE TABLE workforce.invitations (
  organisation_id     uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_record_id  uuid        NOT NULL,
  email               text        NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1
                                                  AND email !~ '[[:space:]<>,;"]'),
  -- Minted by the sender (notify role) at send time; only the SHA-256 is kept.
  token_hash          bytea       UNIQUE CHECK (length(token_hash) = 32),
  created_by          uuid        NOT NULL REFERENCES identity.users (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  sent_at             timestamptz,
  accepted_at         timestamptz,
  accepted_by         uuid        REFERENCES identity.users (id),
  revoked_at          timestamptz,
  revoked_by          uuid        REFERENCES identity.users (id),
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, employee_record_id) REFERENCES workforce.employee_records (organisation_id, id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 days'),
  CHECK (sent_at IS NULL OR token_hash IS NOT NULL),
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX invitations_one_open_uq ON workforce.invitations (organisation_id, employee_record_id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
COMMENT ON TABLE workforce.invitations IS 'Invitation to connect an AwardWise account to an employee record. Accepting creates a claimed link, never a verified one.';

-- The inviter is stamped from the context; only revocation can be changed,
-- and only while the invitation is open. (The sender's token minting and the
-- acceptance function are the other writers.)
CREATE FUNCTION workforce.guard_invitation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := app.current_user_id();
    IF NEW.created_by IS NULL THEN
      RAISE EXCEPTION 'a user context is required' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.accepted_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'This invitation has already been accepted or withdrawn.' USING ERRCODE = '55000';
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN
    NEW.revoked_at := now();
    NEW.revoked_by := app.current_user_id();
    IF NEW.revoked_by IS NULL THEN
      RAISE EXCEPTION 'a user context is required' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER invitations_guard BEFORE INSERT OR UPDATE ON workforce.invitations FOR EACH ROW EXECUTE FUNCTION workforce.guard_invitation();

-- ---------------------------------------------------------------------------
-- Employment links: a person's account ↔ an employer's employee record
-- ---------------------------------------------------------------------------
CREATE TABLE workforce.employment_links (
  organisation_id     uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_record_id  uuid        NOT NULL,
  user_id             uuid        NOT NULL REFERENCES identity.users (id),
  invitation_id       uuid,
  status              text        NOT NULL DEFAULT 'claimed'
                                  CHECK (status IN ('claimed', 'verified', 'rejected', 'withdrawn', 'ended')),
  claimed_at          timestamptz NOT NULL DEFAULT now(),
  decided_at          timestamptz,
  decided_by          uuid        REFERENCES identity.users (id),
  decision_note       text        CHECK (length(decision_note) BETWEEN 1 AND 2000),
  closed_at           timestamptz,
  closed_by           uuid        REFERENCES identity.users (id),
  close_note          text        CHECK (length(close_note) BETWEEN 1 AND 2000),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, employee_record_id) REFERENCES workforce.employee_records (organisation_id, id),
  FOREIGN KEY (organisation_id, invitation_id) REFERENCES workforce.invitations (organisation_id, id),
  CHECK ((status IN ('verified', 'rejected', 'ended')) = (decided_at IS NOT NULL)),
  CHECK ((decided_at IS NULL) = (decided_by IS NULL)),
  CHECK ((status IN ('withdrawn', 'ended')) = (closed_at IS NOT NULL)),
  CHECK ((closed_at IS NULL) = (closed_by IS NULL)),
  CHECK (status <> 'rejected' OR decision_note IS NOT NULL),
  -- Four eyes: nobody verifies or rejects their own claim.
  CHECK (decided_by IS DISTINCT FROM user_id),
  -- An employer ending a link says why; a person need not.
  CHECK (closed_by IS NULL OR closed_by = user_id OR close_note IS NOT NULL)
);
CREATE UNIQUE INDEX employment_links_one_active_uq ON workforce.employment_links (organisation_id, employee_record_id)
  WHERE status IN ('claimed', 'verified');
CREATE INDEX employment_links_user_idx ON workforce.employment_links (user_id);
CREATE TRIGGER employment_links_set_updated_at BEFORE UPDATE ON workforce.employment_links FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
COMMENT ON TABLE workforce.employment_links IS 'Claim → verify link between a person''s account and an employee record. Only a verified link grants the person access to their own record.';

CREATE FUNCTION workforce.guard_employment_link() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_user   uuid    := app.current_user_id();
  v_member boolean := app.current_organisation_id() IS NOT DISTINCT FROM OLD.organisation_id AND app.current_organisation_id() IS NOT NULL;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'a user context is required' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = OLD.status THEN
    RAISE EXCEPTION 'Only the status of a link can change, together with its note.' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'claimed' AND NEW.status IN ('verified', 'rejected') THEN
    IF NOT v_member OR v_user = OLD.user_id THEN
      RAISE EXCEPTION 'Only another member of the organisation can decide a claim.' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'rejected' AND nullif(btrim(NEW.decision_note), '') IS NULL THEN
      RAISE EXCEPTION 'A reason is required to reject a claim.' USING ERRCODE = '55000';
    END IF;
    NEW.decided_at := now();
    NEW.decided_by := v_user;
  ELSIF OLD.status = 'claimed' AND NEW.status = 'withdrawn' THEN
    IF v_user <> OLD.user_id THEN
      RAISE EXCEPTION 'Only the person who made a claim can withdraw it.' USING ERRCODE = '42501';
    END IF;
    NEW.closed_at := now();
    NEW.closed_by := v_user;
  ELSIF OLD.status = 'verified' AND NEW.status = 'ended' THEN
    IF v_user <> OLD.user_id THEN
      IF NOT v_member THEN
        RAISE EXCEPTION 'Only the person or a member of the organisation can end a link.' USING ERRCODE = '42501';
      END IF;
      IF nullif(btrim(NEW.close_note), '') IS NULL THEN
        RAISE EXCEPTION 'A reason is required when the employer ends a link.' USING ERRCODE = '55000';
      END IF;
    END IF;
    NEW.closed_at := now();
    NEW.closed_by := v_user;
  ELSE
    RAISE EXCEPTION 'A link cannot go from % to %.', OLD.status, NEW.status USING ERRCODE = '55000';
  END IF;
  IF NEW.decision_note IS DISTINCT FROM OLD.decision_note AND NEW.status NOT IN ('verified', 'rejected') THEN
    RAISE EXCEPTION 'A decision note can only be given with the decision.' USING ERRCODE = '55000';
  END IF;
  IF NEW.close_note IS DISTINCT FROM OLD.close_note AND NEW.status NOT IN ('withdrawn', 'ended') THEN
    RAISE EXCEPTION 'A closing note can only be given when the link closes.' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER employment_links_guard BEFORE UPDATE ON workforce.employment_links FOR EACH ROW EXECUTE FUNCTION workforce.guard_employment_link();
CREATE TRIGGER employment_links_history AFTER INSERT OR UPDATE OR DELETE ON workforce.employment_links FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

-- ---------------------------------------------------------------------------
-- Change requests: the person asks the employer to correct their record
-- ---------------------------------------------------------------------------
CREATE TABLE workforce.change_requests (
  organisation_id     uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id             uuid        NOT NULL,
  employee_record_id  uuid        NOT NULL,
  requested_by        uuid        NOT NULL REFERENCES identity.users (id),
  field               text        NOT NULL CHECK (field IN ('given_name', 'family_name', 'preferred_name', 'contact_email', 'other')),
  current_value       text        CHECK (length(current_value) <= 300),
  proposed_value      text        CHECK (length(proposed_value) BETWEEN 1 AND 300),
  reason              text        NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  status              text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined', 'withdrawn')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  resolved_at         timestamptz,
  resolved_by         uuid        REFERENCES identity.users (id),
  resolution_note     text        CHECK (length(resolution_note) BETWEEN 1 AND 2000),
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, link_id) REFERENCES workforce.employment_links (organisation_id, id),
  FOREIGN KEY (organisation_id, employee_record_id) REFERENCES workforce.employee_records (organisation_id, id),
  CHECK (field IN ('other', 'preferred_name') OR proposed_value IS NOT NULL),
  CHECK (field <> 'contact_email' OR (proposed_value = lower(proposed_value) AND position('@' IN proposed_value) > 1)),
  CHECK ((status = 'open') = (resolved_at IS NULL)),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL)),
  CHECK (status <> 'declined' OR resolution_note IS NOT NULL),
  CHECK (status = 'withdrawn' OR resolved_by IS DISTINCT FROM requested_by)
);
CREATE INDEX change_requests_open_idx ON workforce.change_requests (organisation_id, created_at) WHERE status = 'open';
COMMENT ON TABLE workforce.change_requests IS 'A person''s request to correct their employee record. The current value is snapshotted when the request is made.';

CREATE FUNCTION workforce.guard_change_request() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_user uuid := app.current_user_id();
  rec    workforce.employee_records%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'a user context is required' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Only over the requester's own verified link, for the record it links.
    IF NOT EXISTS (
      SELECT 1 FROM workforce.employment_links l
       WHERE l.organisation_id = NEW.organisation_id AND l.id = NEW.link_id AND l.employee_record_id = NEW.employee_record_id
         AND l.user_id = v_user AND l.status = 'verified'
    ) THEN
      RAISE EXCEPTION 'A change can only be requested over your own verified link.' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO rec FROM workforce.employee_records WHERE organisation_id = NEW.organisation_id AND id = NEW.employee_record_id;
    NEW.requested_by := v_user;
    NEW.status := 'open';
    NEW.current_value := CASE NEW.field
      WHEN 'given_name' THEN rec.given_name
      WHEN 'family_name' THEN rec.family_name
      WHEN 'preferred_name' THEN rec.preferred_name
      WHEN 'contact_email' THEN rec.contact_email
    END;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'open' THEN
    RAISE EXCEPTION 'This request has already been resolved.' USING ERRCODE = '55000';
  END IF;
  IF NEW.status = 'withdrawn' THEN
    IF v_user <> OLD.requested_by THEN
      RAISE EXCEPTION 'Only the person who made a request can withdraw it.' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.status IN ('accepted', 'declined') THEN
    IF app.current_organisation_id() IS DISTINCT FROM OLD.organisation_id OR v_user = OLD.requested_by THEN
      RAISE EXCEPTION 'Only another member of the organisation can resolve a request.' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'declined' AND nullif(btrim(NEW.resolution_note), '') IS NULL THEN
      RAISE EXCEPTION 'A reason is required to decline a request.' USING ERRCODE = '55000';
    END IF;
  ELSE
    RAISE EXCEPTION 'A request cannot go from % to %.', OLD.status, NEW.status USING ERRCODE = '55000';
  END IF;
  NEW.resolved_at := now();
  NEW.resolved_by := v_user;
  RETURN NEW;
END
$$;
CREATE TRIGGER change_requests_guard BEFORE INSERT OR UPDATE ON workforce.change_requests FOR EACH ROW EXECUTE FUNCTION workforce.guard_change_request();
CREATE TRIGGER change_requests_history AFTER INSERT OR UPDATE OR DELETE ON workforce.change_requests FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

-- ---------------------------------------------------------------------------
-- Personal records (owned by the person, independent of any employer)
-- ---------------------------------------------------------------------------
CREATE SCHEMA personal;
REVOKE ALL ON SCHEMA personal FROM PUBLIC;
GRANT USAGE ON SCHEMA personal TO awardwise_app;

CREATE TABLE personal.qualifications (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid        NOT NULL REFERENCES identity.users (id),
  title               text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  issuer              text        CHECK (length(issuer) BETWEEN 1 AND 200),
  qualification_code  text        CHECK (length(qualification_code) BETWEEN 1 AND 50),
  aqf_level           smallint    CHECK (aqf_level BETWEEN 1 AND 10),
  awarded_on          date,
  expires_on          date,
  notes               text        CHECK (length(notes) BETWEEN 1 AND 2000),
  archived_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, id),
  CHECK (expires_on IS NULL OR awarded_on IS NULL OR expires_on >= awarded_on)
);
CREATE TRIGGER qualifications_set_updated_at BEFORE UPDATE ON personal.qualifications FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
COMMENT ON TABLE personal.qualifications IS 'A person''s own record of qualifications and licences, as they state them. Not verified by AwardWise.';

CREATE TABLE personal.evidence_items (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid        NOT NULL REFERENCES identity.users (id),
  qualification_id  uuid,
  description       text        NOT NULL CHECK (length(description) BETWEEN 1 AND 500),
  filename          text        CHECK (length(filename) BETWEEN 1 AND 255),
  media_type        text        NOT NULL CHECK (media_type IN ('application/pdf', 'image/png', 'image/jpeg', 'text/plain')),
  byte_size         bigint      NOT NULL CHECK (byte_size > 0),
  sha256            text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key       text        NOT NULL UNIQUE CHECK (storage_key ~ '^evidence/[0-9a-f-]{36}/[0-9a-f-]{36}$'),
  uploaded_at       timestamptz NOT NULL DEFAULT now(),
  archived_at       timestamptz,
  FOREIGN KEY (user_id, qualification_id) REFERENCES personal.qualifications (user_id, id)
);
CREATE INDEX evidence_items_user_idx ON personal.evidence_items (user_id, uploaded_at DESC);
COMMENT ON TABLE personal.evidence_items IS 'A person''s own evidence files (stored in object storage under a per-item key). Visible to an employer only through an active share.';

CREATE TABLE personal.evidence_shares (
  organisation_id   uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  evidence_item_id  uuid        NOT NULL REFERENCES personal.evidence_items (id),
  link_id           uuid        NOT NULL,
  user_id           uuid        NOT NULL REFERENCES identity.users (id),
  shared_at         timestamptz NOT NULL DEFAULT now(),
  revoked_at        timestamptz,
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, link_id) REFERENCES workforce.employment_links (organisation_id, id)
);
CREATE UNIQUE INDEX evidence_shares_one_active_uq ON personal.evidence_shares (evidence_item_id, link_id) WHERE revoked_at IS NULL;
COMMENT ON TABLE personal.evidence_shares IS 'The only route by which an employer sees a personal evidence item: effective while not revoked, the link is verified and the item is not archived.';

CREATE FUNCTION personal.guard_evidence_share() RETURNS trigger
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
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'This share has already been withdrawn.' USING ERRCODE = '55000';
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN
    NEW.revoked_at := now();
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER evidence_shares_guard BEFORE INSERT OR UPDATE ON personal.evidence_shares FOR EACH ROW EXECUTE FUNCTION personal.guard_evidence_share();
CREATE TRIGGER evidence_shares_history AFTER INSERT OR UPDATE OR DELETE ON personal.evidence_shares FOR EACH ROW EXECUTE FUNCTION audit.capture_row_change('organisation_id');

REVOKE ALL ON FUNCTION workforce.guard_invitation(), workforce.guard_employment_link(), workforce.guard_change_request(),
  personal.guard_evidence_share() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Accepting an invitation (SECURITY DEFINER; reviewed allow-list)
-- ---------------------------------------------------------------------------
-- The person is not a member of the organisation, so cannot see the
-- invitation. The token proves control of the invited address; the function
-- creates a CLAIMED link for the signed-in account and nothing more.
-- Returns the new link's id, or NULL if the token cannot be used.
CREATE FUNCTION workforce.accept_invitation(p_token_hash bytea) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_user uuid := app.current_user_id();
  inv    workforce.invitations%ROWTYPE;
  v_link uuid;
BEGIN
  IF v_user IS NULL OR NOT EXISTS (SELECT 1 FROM identity.users WHERE id = v_user AND status = 'active') THEN
    RAISE EXCEPTION 'an authenticated user is required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO inv FROM workforce.invitations WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR inv.accepted_at IS NOT NULL OR inv.revoked_at IS NOT NULL OR inv.expires_at <= now() THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tenancy.organisations WHERE id = inv.organisation_id AND status = 'active') THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM workforce.employment_links
              WHERE organisation_id = inv.organisation_id AND employee_record_id = inv.employee_record_id AND status IN ('claimed', 'verified')) THEN
    RAISE EXCEPTION 'This employee record has already been claimed.' USING ERRCODE = '55000';
  END IF;
  INSERT INTO workforce.employment_links (organisation_id, employee_record_id, user_id, invitation_id)
       VALUES (inv.organisation_id, inv.employee_record_id, v_user, inv.id)
    RETURNING id INTO v_link;
  UPDATE workforce.invitations SET accepted_at = now(), accepted_by = v_user WHERE id = inv.id;
  INSERT INTO platform.outbox_events (aggregate_type, aggregate_id, event_type, payload, organisation_id)
  VALUES ('employment_link', v_link::text, 'workforce.claim_submitted', jsonb_build_object('linkId', v_link, 'userId', v_user), inv.organisation_id);
  INSERT INTO audit.events (organisation_id, actor_user_id, actor_type, action, target_type, target_id, request_id, details)
  VALUES (inv.organisation_id, v_user, 'user', 'employment_link.claimed', 'employment_link', v_link::text,
          nullif(current_setting('app.request_id', true), ''), jsonb_build_object('invitationId', inv.id));
  RETURN v_link;
END
$$;
REVOKE ALL ON FUNCTION workforce.accept_invitation(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workforce.accept_invitation(bytea) TO awardwise_app;

-- ---------------------------------------------------------------------------
-- Row Level Security and privileges: the application role
-- ---------------------------------------------------------------------------
ALTER TABLE workforce.invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE workforce.employment_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE workforce.change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal.qualifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal.evidence_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal.evidence_shares ENABLE ROW LEVEL SECURITY;

-- Invitations: employer only. Token hashes are never readable by the app.
CREATE POLICY tenant_isolation ON workforce.invitations TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
GRANT SELECT (organisation_id, id, employee_record_id, email, created_by, created_at, expires_at, sent_at, accepted_at, accepted_by, revoked_at, revoked_by)
  ON workforce.invitations TO awardwise_app;
GRANT INSERT (organisation_id, employee_record_id, email, expires_at), UPDATE (revoked_at) ON workforce.invitations TO awardwise_app;

-- Links: the employer, and the person (their own links only). Created only by accept_invitation.
CREATE POLICY tenant_isolation ON workforce.employment_links TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY links_self_read ON workforce.employment_links FOR SELECT TO awardwise_app
  USING (user_id = (SELECT app.current_user_id()));
CREATE POLICY links_self_update ON workforce.employment_links FOR UPDATE TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
GRANT SELECT, UPDATE (status, decision_note, close_note) ON workforce.employment_links TO awardwise_app;

-- Change requests: the employer, and the requester.
CREATE POLICY tenant_isolation ON workforce.change_requests TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY change_requests_self_read ON workforce.change_requests FOR SELECT TO awardwise_app
  USING (requested_by = (SELECT app.current_user_id()));
CREATE POLICY change_requests_self_insert ON workforce.change_requests FOR INSERT TO awardwise_app
  WITH CHECK (requested_by = (SELECT app.current_user_id()));
CREATE POLICY change_requests_self_update ON workforce.change_requests FOR UPDATE TO awardwise_app
  USING (requested_by = (SELECT app.current_user_id())) WITH CHECK (requested_by = (SELECT app.current_user_id()));
GRANT SELECT, INSERT (organisation_id, link_id, employee_record_id, field, proposed_value, reason),
      UPDATE (status, resolution_note) ON workforce.change_requests TO awardwise_app;

-- Self-access over a VERIFIED link: the person's own employee record and employments.
CREATE POLICY employee_records_linked_read ON workforce.employee_records FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employment_links l
                  WHERE l.organisation_id = employee_records.organisation_id AND l.employee_record_id = employee_records.id
                    AND l.user_id = (SELECT app.current_user_id()) AND l.status = 'verified'));
CREATE POLICY employments_linked_read ON workforce.employments FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employment_links l
                  WHERE l.organisation_id = employments.organisation_id AND l.employee_record_id = employments.employee_record_id
                    AND l.user_id = (SELECT app.current_user_id()) AND l.status = 'verified'));
-- The person can name every employer they have a link with (including past ones).
CREATE POLICY organisations_linked_read ON tenancy.organisations FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employment_links l
                  WHERE l.organisation_id = organisations.id AND l.user_id = (SELECT app.current_user_id())));
-- The employer sees the name and email of accounts that claimed its records, to decide the claim.
CREATE POLICY users_linked_read ON identity.users FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employment_links l
                  WHERE l.user_id = users.id AND l.organisation_id = (SELECT app.current_organisation_id())));

-- Personal records: the owner; an employer only through an effective share.
CREATE POLICY qualifications_owner ON personal.qualifications TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
CREATE POLICY qualifications_shared_read ON personal.qualifications FOR SELECT TO awardwise_app
  USING (archived_at IS NULL AND EXISTS (
    SELECT 1 FROM personal.evidence_items i JOIN personal.evidence_shares s ON s.evidence_item_id = i.id
      JOIN workforce.employment_links l ON l.organisation_id = s.organisation_id AND l.id = s.link_id
     WHERE i.qualification_id = qualifications.id AND i.archived_at IS NULL AND s.revoked_at IS NULL AND l.status = 'verified'
       AND s.organisation_id = (SELECT app.current_organisation_id())));
GRANT SELECT, INSERT (user_id, title, issuer, qualification_code, aqf_level, awarded_on, expires_on, notes),
      UPDATE (title, issuer, qualification_code, aqf_level, awarded_on, expires_on, notes, archived_at) ON personal.qualifications TO awardwise_app;

CREATE POLICY evidence_items_owner ON personal.evidence_items TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
CREATE POLICY evidence_items_shared_read ON personal.evidence_items FOR SELECT TO awardwise_app
  USING (archived_at IS NULL AND EXISTS (
    SELECT 1 FROM personal.evidence_shares s JOIN workforce.employment_links l ON l.organisation_id = s.organisation_id AND l.id = s.link_id
     WHERE s.evidence_item_id = evidence_items.id AND s.revoked_at IS NULL AND l.status = 'verified'
       AND s.organisation_id = (SELECT app.current_organisation_id())));
GRANT SELECT, INSERT (id, user_id, qualification_id, description, filename, media_type, byte_size, sha256, storage_key),
      UPDATE (description, qualification_id, archived_at) ON personal.evidence_items TO awardwise_app;

CREATE POLICY tenant_isolation ON personal.evidence_shares FOR SELECT TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY evidence_shares_owner ON personal.evidence_shares TO awardwise_app
  USING (user_id = (SELECT app.current_user_id())) WITH CHECK (user_id = (SELECT app.current_user_id()));
GRANT SELECT, INSERT (organisation_id, evidence_item_id, link_id), UPDATE (revoked_at) ON personal.evidence_shares TO awardwise_app;

-- ---------------------------------------------------------------------------
-- The notify role (ADR-0013): addressing employer members and sending invitations
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA tenancy, workforce TO awardwise_notify;
GRANT SELECT ON tenancy.role_permissions TO awardwise_notify;
CREATE POLICY memberships_notify_read ON tenancy.memberships FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (organisation_id, user_id, role_key, status) ON tenancy.memberships TO awardwise_notify;
CREATE POLICY organisations_notify_read ON tenancy.organisations FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (id, legal_name, trading_name, status) ON tenancy.organisations TO awardwise_notify;
CREATE POLICY links_notify_read ON workforce.employment_links FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (organisation_id, id, user_id, status, closed_by) ON workforce.employment_links TO awardwise_notify;
CREATE POLICY change_requests_notify_read ON workforce.change_requests FOR SELECT TO awardwise_notify USING (true);
GRANT SELECT (organisation_id, id, requested_by, status) ON workforce.change_requests TO awardwise_notify;
CREATE POLICY invitations_notify_read ON workforce.invitations FOR SELECT TO awardwise_notify USING (true);
CREATE POLICY invitations_notify_mint ON workforce.invitations FOR UPDATE TO awardwise_notify
  USING (accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()) WITH CHECK (accepted_at IS NULL AND revoked_at IS NULL);
GRANT SELECT (organisation_id, id, email, created_by, created_at, expires_at, sent_at, accepted_at, revoked_at) ON workforce.invitations TO awardwise_notify;
GRANT UPDATE (token_hash, sent_at) ON workforce.invitations TO awardwise_notify;

ALTER TABLE notify.email_messages ADD COLUMN invitation_id uuid UNIQUE REFERENCES workforce.invitations (id);
ALTER TABLE notify.email_messages DROP CONSTRAINT email_messages_one_subject;
ALTER TABLE notify.email_messages ADD CONSTRAINT email_messages_one_subject CHECK (num_nonnulls(notification_id, email_token_id, invitation_id) <= 1);
GRANT INSERT (invitation_id), SELECT (invitation_id) ON notify.email_messages TO awardwise_notify;
GRANT SELECT (invitation_id) ON notify.email_messages TO awardwise_app;
