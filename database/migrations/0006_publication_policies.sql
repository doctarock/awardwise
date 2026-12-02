-- 0006_publication_policies
-- Co-signed automatic publication of rate-only changes (ADR-0012).
--
-- Four eyes moves from each version to a standing, time-limited POLICY for one
-- instrument and one feed: one publisher creates it, a different publisher
-- approves it. While it is active, an extraction of an automatically retrieved
-- document whose only differences from the published version are rate
-- increases within the policy's band is published by kb.auto_publish().
--
-- kb.auto_publish() is SECURITY DEFINER and owned by the NOLOGIN role
-- awardwise_autopublish, which no role is a member of (nobody can SET ROLE to
-- it). It re-verifies every condition in SQL from the stored extraction output
-- and the published content, independently of the application's validation.
-- Only the ingest role (the worker) may execute it.

-- ---------------------------------------------------------------------------
-- The publishing role
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_autopublish') THEN
    CREATE ROLE awardwise_autopublish NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'awardwise_autopublish' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'Role awardwise_autopublish must be NOLOGIN, NOSUPERUSER and NOBYPASSRLS.';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA kb, ingest, app, audit, platform TO awardwise_autopublish;
GRANT EXECUTE ON FUNCTION app.current_user_id(), kb.version_as_at(uuid, date, timestamptz), kb.is_public_version(text, timestamptz)
  TO awardwise_autopublish;

-- ---------------------------------------------------------------------------
-- Policies
-- ---------------------------------------------------------------------------
CREATE TABLE kb.publication_policies (
  id                    uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  instrument_id         uuid          NOT NULL REFERENCES kb.instruments (id),
  feed_id               uuid          NOT NULL REFERENCES ingest.feeds (id),
  max_increase_percent  numeric(5,2)  NOT NULL CHECK (max_increase_percent > 0 AND max_increase_percent <= 100),
  valid_from            date          NOT NULL,
  expires_on            date          NOT NULL,
  rationale             text          NOT NULL CHECK (length(btrim(rationale)) BETWEEN 1 AND 2000),
  status                text          NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval', 'active', 'revoked')),
  created_by            uuid          NOT NULL REFERENCES identity.users (id),
  created_at            timestamptz   NOT NULL DEFAULT now(),
  approved_by           uuid          REFERENCES identity.users (id),
  approved_at           timestamptz,
  revoked_by            uuid          REFERENCES identity.users (id),
  revoked_at            timestamptz,
  revocation_reason     text          CHECK (length(revocation_reason) <= 2000),
  CONSTRAINT publication_policies_period CHECK (expires_on > valid_from AND expires_on <= valid_from + 366),
  CONSTRAINT publication_policies_approved CHECK ((approved_at IS NULL) = (approved_by IS NULL) AND (status <> 'active' OR approved_by IS NOT NULL)),
  CONSTRAINT publication_policies_four_eyes CHECK (approved_by IS NULL OR approved_by <> created_by),
  CONSTRAINT publication_policies_revoked CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE UNIQUE INDEX publication_policies_one_active ON kb.publication_policies (instrument_id, feed_id) WHERE status = 'active';
CREATE UNIQUE INDEX publication_policies_one_pending ON kb.publication_policies (instrument_id, feed_id) WHERE status = 'pending_approval';
COMMENT ON TABLE kb.publication_policies IS
  'Co-signed standing approval to publish rate-only increases from one feed for one instrument automatically. Expires within 366 days.';

-- Lifecycle: pending_approval → active (a DIFFERENT publisher) | revoked; active → revoked. Terms are immutable.
CREATE FUNCTION kb.guard_publication_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user    uuid := app.current_user_id();
  v_role    text := coalesce(app.current_platform_role(), '');
  v_changed text[];
  v_allowed text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_role NOT IN ('kb_publisher', 'platform_admin') THEN
      RAISE EXCEPTION 'Creating a publication policy requires the publisher role.' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status <> 'pending_approval' OR NEW.approved_by IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION 'New publication policies must await approval.' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    NEW.created_by := v_user;
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  IF OLD.status = 'pending_approval' AND NEW.status = 'active' THEN
    IF v_role NOT IN ('kb_publisher', 'platform_admin') THEN
      RAISE EXCEPTION 'Approving a publication policy requires the publisher role.' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_user = OLD.created_by THEN
      RAISE EXCEPTION 'A publication policy must be approved by a different publisher from the one who created it.' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.expires_on <= current_date THEN
      RAISE EXCEPTION 'This policy has already expired.' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    NEW.approved_by := v_user;
    NEW.approved_at := now();
    v_allowed := ARRAY['status', 'approved_by', 'approved_at'];
  ELSIF OLD.status IN ('pending_approval', 'active') AND NEW.status = 'revoked' THEN
    IF v_user IS NULL OR v_role = '' THEN
      RAISE EXCEPTION 'Revoking a publication policy requires a staff user.' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF coalesce(btrim(NEW.revocation_reason), '') = '' THEN
      RAISE EXCEPTION 'Revoking a publication policy requires a reason.' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    NEW.revoked_by := v_user;
    NEW.revoked_at := now();
    v_allowed := ARRAY['status', 'revocation_reason', 'revoked_by', 'revoked_at'];
  ELSE
    RAISE EXCEPTION 'Invalid publication policy change (% -> %).', OLD.status, NEW.status USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  SELECT array_agg(n.key ORDER BY n.key) INTO v_changed
    FROM jsonb_each(to_jsonb(NEW)) n WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key;
  IF NOT v_changed <@ v_allowed THEN
    RAISE EXCEPTION 'The terms of a publication policy cannot be changed (attempted: %). Revoke it and create a new one.', array_to_string(v_changed, ', ')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER publication_policies_guard BEFORE INSERT OR UPDATE ON kb.publication_policies
  FOR EACH ROW EXECUTE FUNCTION kb.guard_publication_policy();
REVOKE ALL ON FUNCTION kb.guard_publication_policy() FROM PUBLIC;

ALTER TABLE kb.publication_policies ENABLE ROW LEVEL SECURITY;
CREATE POLICY publication_policies_staff_read ON kb.publication_policies FOR SELECT TO awardwise_app USING ((SELECT app.is_platform_admin()));
CREATE POLICY publication_policies_staff_insert ON kb.publication_policies FOR INSERT TO awardwise_app WITH CHECK ((SELECT app.is_platform_admin()));
CREATE POLICY publication_policies_staff_update ON kb.publication_policies FOR UPDATE TO awardwise_app
  USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT ON kb.publication_policies TO awardwise_app;
GRANT INSERT (instrument_id, feed_id, max_increase_percent, valid_from, expires_on, rationale) ON kb.publication_policies TO awardwise_app;
GRANT UPDATE (status, revocation_reason) ON kb.publication_policies TO awardwise_app;
CREATE POLICY publication_policies_autopublish_read ON kb.publication_policies FOR SELECT TO awardwise_autopublish USING (true);
GRANT SELECT ON kb.publication_policies TO awardwise_autopublish;

-- ---------------------------------------------------------------------------
-- Versions record the policy they were published under
-- ---------------------------------------------------------------------------
ALTER TABLE kb.instrument_versions
  ADD COLUMN auto_published_policy_id uuid REFERENCES kb.publication_policies (id),
  ADD CONSTRAINT instrument_versions_publisher CHECK (
    status NOT IN ('published', 'superseded') OR published_by IS NOT NULL OR auto_published_policy_id IS NOT NULL);
COMMENT ON COLUMN kb.instrument_versions.auto_published_policy_id IS 'Set only by kb.auto_publish(): the co-signed policy this version was published under (published_by is then NULL).';

-- Replaces the 0003 guard: adds the automatic publication path (only for the
-- awardwise_autopublish role) and treats a missing platform role as "no role"
-- explicitly (NULL NOT IN (...) is NULL, not true).
CREATE OR REPLACE FUNCTION kb.guard_version_update() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE
  v_changed   text[];
  v_allowed   text[];
  v_auto      boolean := current_user = 'awardwise_autopublish';
  v_publisher boolean;
BEGIN
  SELECT array_agg(n.key ORDER BY n.key) INTO v_changed
    FROM jsonb_each(to_jsonb(NEW)) n
   WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key AND n.key <> 'updated_at';
  IF v_changed IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_auto THEN
    v_publisher := true;
  ELSE
    v_publisher := coalesce(app.current_platform_role(), '') IN ('kb_publisher', 'platform_admin');
    IF 'auto_published_policy_id' = ANY (v_changed) THEN
      RAISE EXCEPTION 'Only automatic publication records a publication policy' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.status = 'withdrawn' THEN
    RAISE EXCEPTION 'A withdrawn version cannot be changed' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('published', 'superseded') THEN
    IF NEW.status = 'superseded' AND OLD.status = 'published' THEN
      v_allowed := ARRAY['status', 'effective_to', 'superseded_at', 'superseded_by_version_id'];
      IF NOT v_publisher THEN
        RAISE EXCEPTION 'Superseding a published version requires the publisher role' USING ERRCODE = '42501';
      END IF;
      IF OLD.effective_to IS NOT NULL AND NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN
        RAISE EXCEPTION 'The end date of a published version cannot be changed once set' USING ERRCODE = '55000';
      END IF;
    ELSIF NEW.status = 'withdrawn' AND NOT v_auto THEN
      v_allowed := ARRAY['status', 'withdrawn_at', 'withdrawn_by', 'withdrawn_reason'];
      IF NOT v_publisher THEN
        RAISE EXCEPTION 'Withdrawing a published version requires the publisher role' USING ERRCODE = '42501';
      END IF;
      NEW.withdrawn_by := app.current_user_id();
      NEW.withdrawn_at := now();
    ELSE
      RAISE EXCEPTION 'Published knowledgebase versions are immutable' USING ERRCODE = '55000';
    END IF;
    IF NOT v_changed <@ v_allowed THEN
      RAISE EXCEPTION 'Published knowledgebase versions are immutable (attempted to change: %)', array_to_string(v_changed, ', ') USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  -- OLD.status is draft or in_review.
  IF NEW.status <> OLD.status THEN
    IF NOT ((OLD.status = 'draft' AND NEW.status IN ('in_review', 'withdrawn'))
         OR (OLD.status = 'in_review' AND NEW.status IN ('draft', 'published', 'withdrawn'))) THEN
      RAISE EXCEPTION 'Invalid version status transition: % -> %', OLD.status, NEW.status USING ERRCODE = '55000';
    END IF;
  ELSIF OLD.status = 'in_review' THEN
    RAISE EXCEPTION 'A version under review cannot be edited; return it to draft first' USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'in_review' THEN
    NEW.submitted_by := app.current_user_id();
    NEW.submitted_at := now();
  END IF;

  IF NEW.status = 'published' THEN
    IF v_auto THEN
      IF NEW.auto_published_policy_id IS NULL THEN
        RAISE EXCEPTION 'Automatic publication must record its policy' USING ERRCODE = '55000';
      END IF;
      NEW.published_by := NULL;
    ELSE
      IF NOT v_publisher THEN
        RAISE EXCEPTION 'Publishing requires the publisher role' USING ERRCODE = '42501';
      END IF;
      IF app.current_user_id() IS NULL OR app.current_user_id() = OLD.submitted_by THEN
        RAISE EXCEPTION 'A version must be published by someone other than the person who submitted it' USING ERRCODE = '42501';
      END IF;
      NEW.published_by := app.current_user_id();
    END IF;
    NEW.published_at := now();
  END IF;

  IF NEW.status = 'withdrawn' THEN
    NEW.withdrawn_by := app.current_user_id();
    NEW.withdrawn_at := coalesce(NEW.withdrawn_at, now());
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION kb.guard_version_insert() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF NEW.status <> 'draft' OR NEW.published_at IS NOT NULL OR NEW.submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'New versions must be created as drafts' USING ERRCODE = '55000';
  END IF;
  IF NEW.auto_published_policy_id IS NOT NULL AND current_user <> 'awardwise_autopublish' THEN
    RAISE EXCEPTION 'Only automatic publication records a publication policy' USING ERRCODE = '42501';
  END IF;
  NEW.created_by := app.current_user_id();
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- Extractions: the automatic publication decision
-- ---------------------------------------------------------------------------
ALTER TABLE ingest.extractions
  ADD COLUMN auto_publication jsonb CHECK (jsonb_typeof(auto_publication) = 'object'),
  DROP CONSTRAINT extractions_status_check,
  ADD CONSTRAINT extractions_status_check CHECK (status IN ('pending', 'failed', 'quarantined', 'ready', 'rejected', 'proposed', 'auto_published')),
  DROP CONSTRAINT extractions_proposed,
  ADD CONSTRAINT extractions_proposed CHECK ((status IN ('proposed', 'auto_published')) = (proposed_version_id IS NOT NULL));
COMMENT ON COLUMN ingest.extractions.auto_publication IS 'Decision of kb.auto_publish() when an active policy applied: outcome, policy, reasons. Recorded once.';

CREATE OR REPLACE FUNCTION ingest.guard_extraction() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user    uuid := app.current_user_id();
  v_changed text[];
  v_allowed text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.completed_at IS NOT NULL OR NEW.output IS NOT NULL OR NEW.parser_version IS NOT NULL
       OR NEW.released_by IS NOT NULL OR NEW.rejected_by IS NOT NULL OR NEW.proposed_version_id IS NOT NULL OR NEW.auto_publication IS NOT NULL THEN
      RAISE EXCEPTION 'New extractions must be created as pending.' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    NEW.requested_by := v_user;
    IF NEW.trigger = 'manual' AND v_user IS NULL THEN
      RAISE EXCEPTION 'A manual extraction requires a user context.' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF current_user = 'awardwise_autopublish' THEN
    -- Automatic publication records its decision once, on a ready extraction.
    IF OLD.status <> 'ready' OR OLD.auto_publication IS NOT NULL OR NEW.auto_publication IS NULL THEN
      RAISE EXCEPTION 'The automatic publication decision is recorded once, on a ready extraction.' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    IF NEW.status = 'auto_published' THEN
      IF NOT EXISTS (
        SELECT 1 FROM kb.instrument_versions v
         WHERE v.id = NEW.proposed_version_id AND v.source_document_id = NEW.document_id
           AND v.status = 'published' AND v.auto_published_policy_id IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'An automatically published extraction must cite the version published from it.' USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
      NEW.proposed_at := now();
      v_allowed := ARRAY['status', 'proposed_version_id', 'proposed_at', 'auto_publication'];
    ELSIF NEW.status = 'ready' THEN
      v_allowed := ARRAY['auto_publication'];
    ELSE
      RAISE EXCEPTION 'Invalid extraction transition: % -> %', OLD.status, NEW.status USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  ELSIF NEW.status = OLD.status THEN
    IF to_jsonb(NEW) = to_jsonb(OLD) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'An extraction can only change together with a status decision.' USING ERRCODE = 'object_not_in_prerequisite_state';
  ELSIF OLD.status = 'pending' THEN
    IF current_user <> 'awardwise_ingest' THEN
      RAISE EXCEPTION 'Extraction results are recorded only by the ingestion worker.' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status NOT IN ('failed', 'quarantined', 'ready') THEN
      RAISE EXCEPTION 'Invalid extraction transition: % -> %', OLD.status, NEW.status USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    NEW.completed_at := now();
    v_allowed := ARRAY['status', 'parser_version', 'instrument_type', 'instrument_code', 'instrument_id', 'effective_from',
                       'output', 'output_sha256', 'issues', 'comparison', 'error', 'completed_at'];
  ELSE
    IF v_user IS NULL THEN
      RAISE EXCEPTION 'Reviewing an extraction requires a user context.' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.status = 'quarantined' AND NEW.status = 'ready' THEN
      IF coalesce(btrim(NEW.release_note), '') = '' THEN
        RAISE EXCEPTION 'Releasing an extraction from quarantine requires a note.' USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
      NEW.released_by := v_user;
      NEW.released_at := now();
      v_allowed := ARRAY['status', 'release_note', 'released_by', 'released_at'];
    ELSIF OLD.status IN ('quarantined', 'ready') AND NEW.status = 'rejected' THEN
      IF coalesce(btrim(NEW.rejection_note), '') = '' THEN
        RAISE EXCEPTION 'Rejecting an extraction requires a note.' USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
      NEW.rejected_by := v_user;
      NEW.rejected_at := now();
      v_allowed := ARRAY['status', 'rejection_note', 'rejected_by', 'rejected_at'];
    ELSIF OLD.status = 'ready' AND NEW.status = 'proposed' THEN
      IF NOT EXISTS (
        SELECT 1 FROM kb.instrument_versions v
         WHERE v.id = NEW.proposed_version_id AND v.source_document_id = NEW.document_id AND v.status = 'draft'
      ) THEN
        RAISE EXCEPTION 'The proposed version must be a draft that cites the extracted document.' USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
      NEW.proposed_by := v_user;
      NEW.proposed_at := now();
      v_allowed := ARRAY['status', 'proposed_version_id', 'proposed_by', 'proposed_at'];
    ELSE
      RAISE EXCEPTION 'Invalid extraction transition: % -> %', OLD.status, NEW.status USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END IF;

  SELECT array_agg(n.key ORDER BY n.key) INTO v_changed
    FROM jsonb_each(to_jsonb(NEW)) n
   WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key;
  IF NOT v_changed <@ v_allowed THEN
    RAISE EXCEPTION 'This extraction field cannot be changed (attempted to change: %).', array_to_string(v_changed, ', ')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- Privileges of the publishing role (used only inside kb.auto_publish)
-- ---------------------------------------------------------------------------
GRANT SELECT ON kb.instruments, kb.sources, kb.source_documents TO awardwise_autopublish;
GRANT SELECT, INSERT, UPDATE ON kb.instrument_versions TO awardwise_autopublish;
GRANT SELECT, INSERT ON kb.clauses, kb.definitions, kb.cross_references, kb.classifications, kb.pay_components TO awardwise_autopublish;
GRANT SELECT ON ingest.changes TO awardwise_autopublish;
GRANT SELECT, UPDATE (status, proposed_version_id, auto_publication) ON ingest.extractions TO awardwise_autopublish;
GRANT INSERT ON audit.events, platform.outbox_events TO awardwise_autopublish;

CREATE POLICY instruments_autopublish ON kb.instruments FOR SELECT TO awardwise_autopublish USING (true);
CREATE POLICY sources_autopublish ON kb.sources FOR SELECT TO awardwise_autopublish USING (true);
CREATE POLICY source_documents_autopublish ON kb.source_documents FOR SELECT TO awardwise_autopublish USING (true);
CREATE POLICY versions_autopublish ON kb.instrument_versions TO awardwise_autopublish USING (true) WITH CHECK (true);
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clauses', 'definitions', 'cross_references', 'classifications', 'pay_components'] LOOP
    EXECUTE format('CREATE POLICY content_autopublish_read ON kb.%I FOR SELECT TO awardwise_autopublish USING (true)', t);
    EXECUTE format('CREATE POLICY content_autopublish_insert ON kb.%I FOR INSERT TO awardwise_autopublish WITH CHECK (true)', t);
  END LOOP;
END
$$;
CREATE POLICY changes_autopublish ON ingest.changes FOR SELECT TO awardwise_autopublish USING (true);
CREATE POLICY extractions_autopublish ON ingest.extractions TO awardwise_autopublish USING (true) WITH CHECK (true);
CREATE POLICY events_autopublish ON audit.events FOR INSERT TO awardwise_autopublish
  WITH CHECK (actor_type = 'system' AND organisation_id IS NULL AND actor_user_id IS NULL);

-- ---------------------------------------------------------------------------
-- kb.auto_publish
-- ---------------------------------------------------------------------------
CREATE FUNCTION kb.auto_publish(p_extraction_id uuid, p_allow_synthetic boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ex        ingest.extractions%ROWTYPE;
  pol       kb.publication_policies%ROWTYPE;
  doc       kb.source_documents%ROWTYPE;
  src       kb.sources%ROWTYPE;
  inst      kb.instruments%ROWTYPE;
  prev      kb.instrument_versions%ROWTYPE;
  v_feed    uuid;
  v_out     jsonb;
  v_content jsonb;
  v_eff     date;
  v_reasons text[] := '{}';
  v_n       bigint;
  v_changed bigint;
  v_down    bigint;
  v_over    bigint;
  v_version uuid;
  v_decision jsonb;
BEGIN
  SELECT * INTO ex FROM ingest.extractions WHERE id = p_extraction_id FOR UPDATE;
  IF NOT FOUND OR ex.status <> 'ready' OR ex.trigger <> 'change' OR ex.instrument_id IS NULL OR ex.auto_publication IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'not_applicable');
  END IF;
  SELECT c.feed_id INTO v_feed FROM ingest.changes c WHERE c.id = ex.change_id;
  SELECT * INTO pol FROM kb.publication_policies p
   WHERE p.instrument_id = ex.instrument_id AND p.feed_id = v_feed AND p.status = 'active'
     AND p.valid_from <= current_date AND current_date < p.expires_on;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'no_policy');
  END IF;

  v_out := ex.output;
  v_content := v_out -> 'content';
  v_eff := (v_out -> 'version' ->> 'effectiveFrom')::date;
  SELECT * INTO doc FROM kb.source_documents WHERE id = ex.document_id;
  SELECT * INTO src FROM kb.sources WHERE id = doc.source_id;
  SELECT * INTO inst FROM kb.instruments WHERE id = ex.instrument_id;

  IF doc.retrieval_method NOT IN ('http', 'api') OR doc.created_by IS NOT NULL THEN
    v_reasons := array_append(v_reasons, 'The document was not retrieved automatically.'::text);
  END IF;
  IF src.is_synthetic AND NOT p_allow_synthetic THEN
    v_reasons := array_append(v_reasons, 'The document comes from a synthetic source.'::text);
  END IF;
  IF inst.status <> 'active' OR inst.instrument_type <> (v_out -> 'instrument' ->> 'type') OR inst.code <> (v_out -> 'instrument' ->> 'code') THEN
    v_reasons := array_append(v_reasons, 'The instrument does not match the extraction, or is not active.'::text);
  END IF;
  IF ex.issues <> '[]'::jsonb THEN
    v_reasons := array_append(v_reasons, 'The extraction has validation issues (including warnings).'::text);
  END IF;
  IF (ex.comparison ->> 'changeClass') IS DISTINCT FROM 'rate_only' THEN
    v_reasons := array_append(v_reasons, 'The extraction was not classed as a rate-only change.'::text);
  END IF;
  IF v_eff IS NULL OR v_eff IS DISTINCT FROM ex.effective_from THEN
    v_reasons := array_append(v_reasons, 'The extraction does not state a consistent start date.'::text);
  END IF;
  IF (v_out -> 'version' ->> 'label') IS NULL OR (v_out -> 'version' ->> 'commencementBasis') IS NULL THEN
    v_reasons := array_append(v_reasons, 'The document does not state a version label and commencement basis.'::text);
  ELSIF EXISTS (SELECT 1 FROM kb.instrument_versions v WHERE v.instrument_id = inst.id AND v.version_label = v_out -> 'version' ->> 'label') THEN
    v_reasons := array_append(v_reasons, 'A version with this label already exists.'::text);
  END IF;
  IF (v_out -> 'version' ->> 'effectiveTo') IS NOT NULL THEN
    v_reasons := array_append(v_reasons, 'Automatic publication is only for open-ended versions.'::text);
  END IF;

  SELECT * INTO prev FROM kb.version_as_at(inst.id, v_eff);
  IF NOT FOUND THEN
    v_reasons := array_append(v_reasons, 'No published version is in effect on the start date: the first version is always published by people.'::text);
  ELSE
    IF prev.id::text IS DISTINCT FROM (ex.comparison ->> 'previousVersionId') THEN
      v_reasons := array_append(v_reasons, 'The published version in effect has changed since the extraction was validated.'::text);
    END IF;
    IF prev.status <> 'published' OR prev.effective_to IS NOT NULL OR prev.effective_from >= v_eff
       OR EXISTS (SELECT 1 FROM kb.instrument_versions v
                   WHERE v.instrument_id = inst.id AND v.status IN ('published', 'superseded') AND v.effective_from >= v_eff) THEN
      v_reasons := array_append(v_reasons, 'The new version must start after the current open-ended published version.'::text);
    END IF;

    -- Independent check: everything except rates is identical to the published version.
    SELECT count(*) INTO v_n FROM (
      (SELECT clause_key, parent_key, heading, body, text_status, source_location
         FROM jsonb_to_recordset(v_content -> 'clauses') AS x(clause_key text, parent_key text, heading text, body text, text_status text, source_location text)
       EXCEPT ALL
       SELECT clause_key, parent_key, heading, body, text_status, source_location FROM kb.clauses WHERE instrument_version_id = prev.id)
      UNION ALL
      (SELECT clause_key, parent_key, heading, body, text_status, source_location FROM kb.clauses WHERE instrument_version_id = prev.id
       EXCEPT ALL
       SELECT clause_key, parent_key, heading, body, text_status, source_location
         FROM jsonb_to_recordset(v_content -> 'clauses') AS x(clause_key text, parent_key text, heading text, body text, text_status text, source_location text))
    ) d;
    IF v_n > 0 THEN v_reasons := array_append(v_reasons, 'Clauses differ from the published version.'::text); END IF;

    SELECT count(*) INTO v_n FROM (
      (SELECT term, definition, clause_key FROM jsonb_to_recordset(v_content -> 'definitions') AS x(term text, definition text, clause_key text)
       EXCEPT ALL SELECT term, definition, clause_key FROM kb.definitions WHERE instrument_version_id = prev.id)
      UNION ALL
      (SELECT term, definition, clause_key FROM kb.definitions WHERE instrument_version_id = prev.id
       EXCEPT ALL SELECT term, definition, clause_key FROM jsonb_to_recordset(v_content -> 'definitions') AS x(term text, definition text, clause_key text))
    ) d;
    IF v_n > 0 THEN v_reasons := array_append(v_reasons, 'Definitions differ from the published version.'::text); END IF;

    SELECT count(*) INTO v_n FROM (
      (SELECT from_clause_key, to_clause_key, to_instrument_id, reference_text
         FROM jsonb_to_recordset(v_content -> 'crossReferences') AS x(from_clause_key text, to_clause_key text, to_instrument_id uuid, reference_text text)
       EXCEPT ALL
       SELECT from_clause_key, to_clause_key, to_instrument_id, reference_text FROM kb.cross_references WHERE instrument_version_id = prev.id)
      UNION ALL
      (SELECT from_clause_key, to_clause_key, to_instrument_id, reference_text FROM kb.cross_references WHERE instrument_version_id = prev.id
       EXCEPT ALL
       SELECT from_clause_key, to_clause_key, to_instrument_id, reference_text
         FROM jsonb_to_recordset(v_content -> 'crossReferences') AS x(from_clause_key text, to_clause_key text, to_instrument_id uuid, reference_text text))
    ) d;
    IF v_n > 0 THEN v_reasons := array_append(v_reasons, 'Cross-references differ from the published version.'::text); END IF;

    SELECT count(*) INTO v_n FROM (
      (SELECT classification_key, title, stream, level_ordinal, description, clause_key, external_ids
         FROM jsonb_to_recordset(v_content -> 'classifications')
              AS x(classification_key text, title text, stream text, level_ordinal integer, description text, clause_key text, external_ids jsonb)
       EXCEPT ALL
       SELECT classification_key, title, stream, level_ordinal, description, clause_key, external_ids FROM kb.classifications WHERE instrument_version_id = prev.id)
      UNION ALL
      (SELECT classification_key, title, stream, level_ordinal, description, clause_key, external_ids FROM kb.classifications WHERE instrument_version_id = prev.id
       EXCEPT ALL
       SELECT classification_key, title, stream, level_ordinal, description, clause_key, external_ids
         FROM jsonb_to_recordset(v_content -> 'classifications')
              AS x(classification_key text, title text, stream text, level_ordinal integer, description text, clause_key text, external_ids jsonb))
    ) d;
    IF v_n > 0 THEN v_reasons := array_append(v_reasons, 'Classifications differ from the published version.'::text); END IF;

    -- Pay components: every field except the rate itself must match.
    SELECT count(*) INTO v_n FROM (
      (SELECT component_key, effective_from, kind, name, classification_key, employment_types, rate_basis, conditions, conditions_text,
              effective_to, clause_key, source_document_id, external_ids, (amount IS NULL) AS is_percentage
         FROM jsonb_to_recordset(v_content -> 'payComponents')
              AS x(component_key text, effective_from date, kind text, name text, classification_key text, employment_types text[], rate_basis text,
                   conditions jsonb, conditions_text text, effective_to date, clause_key text, source_document_id uuid, external_ids jsonb, amount numeric)
       EXCEPT ALL
       SELECT component_key, effective_from, kind, name, classification_key, employment_types, rate_basis, conditions, conditions_text,
              effective_to, clause_key, source_document_id, external_ids, (amount IS NULL)
         FROM kb.pay_components WHERE instrument_version_id = prev.id)
      UNION ALL
      (SELECT component_key, effective_from, kind, name, classification_key, employment_types, rate_basis, conditions, conditions_text,
              effective_to, clause_key, source_document_id, external_ids, (amount IS NULL)
         FROM kb.pay_components WHERE instrument_version_id = prev.id
       EXCEPT ALL
       SELECT component_key, effective_from, kind, name, classification_key, employment_types, rate_basis, conditions, conditions_text,
              effective_to, clause_key, source_document_id, external_ids, (amount IS NULL)
         FROM jsonb_to_recordset(v_content -> 'payComponents')
              AS x(component_key text, effective_from date, kind text, name text, classification_key text, employment_types text[], rate_basis text,
                   conditions jsonb, conditions_text text, effective_to date, clause_key text, source_document_id uuid, external_ids jsonb, amount numeric))
    ) d;
    IF v_n > 0 THEN v_reasons := array_append(v_reasons, 'Pay components differ from the published version in more than their rates.'::text); END IF;

    SELECT count(*) FILTER (WHERE n.v <> o.v),
           count(*) FILTER (WHERE n.v < o.v),
           count(*) FILTER (WHERE n.v > o.v AND (n.v - o.v) * 100 > pol.max_increase_percent * o.v)
      INTO v_changed, v_down, v_over
      FROM (SELECT component_key, effective_from, coalesce(amount, percentage) AS v
              FROM jsonb_to_recordset(v_content -> 'payComponents')
                   AS x(component_key text, effective_from date, amount numeric, percentage numeric)) n
      JOIN (SELECT component_key, effective_from, coalesce(amount, percentage) AS v
              FROM kb.pay_components WHERE instrument_version_id = prev.id) o
        ON o.component_key = n.component_key AND o.effective_from IS NOT DISTINCT FROM n.effective_from;
    IF v_changed = 0 THEN v_reasons := array_append(v_reasons, 'No rate changed.'::text); END IF;
    IF v_down > 0 THEN v_reasons := array_append(v_reasons, format('%s rate(s) decrease.', v_down)::text); END IF;
    IF v_over > 0 THEN v_reasons := array_append(v_reasons, format('%s rate(s) increase by more than the policy''s %s%%.', v_over, pol.max_increase_percent)::text); END IF;
  END IF;

  IF cardinality(v_reasons) > 0 THEN
    v_decision := jsonb_build_object('outcome', 'not_eligible', 'policyId', pol.id, 'reasons', to_jsonb(v_reasons), 'decidedAt', now());
    UPDATE ingest.extractions SET auto_publication = v_decision WHERE id = ex.id;
    RETURN v_decision;
  END IF;

  -- Publish: create the version, copy the content, supersede the previous version, publish.
  INSERT INTO kb.instrument_versions (instrument_id, version_label, title, published_on, commenced_on, effective_from, commencement_basis,
                                      source_document_id, change_summary, provenance, auto_published_policy_id)
  VALUES (inst.id, v_out -> 'version' ->> 'label',
          left(coalesce(v_out -> 'version' ->> 'title', v_out -> 'instrument' ->> 'title', inst.title), 500),
          (v_out -> 'version' ->> 'publishedOn')::date, (v_out -> 'version' ->> 'commencedOn')::date, v_eff,
          v_out -> 'version' ->> 'commencementBasis', doc.id,
          format('Published automatically: rate-only change within %s%% under co-signed policy %s.', pol.max_increase_percent, pol.id),
          jsonb_build_object(
            'extraction', jsonb_build_object('id', ex.id, 'parser', ex.parser, 'parserVersion', ex.parser_version, 'outputSha256', ex.output_sha256, 'changeClass', 'rate_only'),
            'document', jsonb_build_object('id', doc.id, 'sha256', doc.sha256),
            'autoPublication', jsonb_build_object('policyId', pol.id, 'createdBy', pol.created_by, 'approvedBy', pol.approved_by,
                                                  'maxIncreasePercent', pol.max_increase_percent, 'previousVersionId', prev.id)),
          pol.id)
  RETURNING id INTO v_version;

  INSERT INTO kb.clauses (instrument_version_id, clause_key, parent_key, ordinal, heading, body, text_status, source_location)
  SELECT v_version, x.clause_key, x.parent_key, x.ordinal, x.heading, x.body, x.text_status, x.source_location
    FROM jsonb_to_recordset(v_content -> 'clauses') AS x(clause_key text, parent_key text, ordinal integer, heading text, body text, text_status text, source_location text);
  INSERT INTO kb.definitions (instrument_version_id, term, definition, clause_key)
  SELECT v_version, x.term, x.definition, x.clause_key FROM jsonb_to_recordset(v_content -> 'definitions') AS x(term text, definition text, clause_key text);
  INSERT INTO kb.cross_references (instrument_version_id, from_clause_key, to_clause_key, to_instrument_id, reference_text)
  SELECT v_version, x.from_clause_key, x.to_clause_key, x.to_instrument_id, x.reference_text
    FROM jsonb_to_recordset(v_content -> 'crossReferences') AS x(from_clause_key text, to_clause_key text, to_instrument_id uuid, reference_text text);
  INSERT INTO kb.classifications (instrument_version_id, classification_key, title, stream, level_ordinal, description, clause_key, external_ids)
  SELECT v_version, x.classification_key, x.title, x.stream, x.level_ordinal, x.description, x.clause_key, x.external_ids
    FROM jsonb_to_recordset(v_content -> 'classifications')
         AS x(classification_key text, title text, stream text, level_ordinal integer, description text, clause_key text, external_ids jsonb);
  INSERT INTO kb.pay_components (instrument_version_id, component_key, kind, name, classification_key, employment_types, rate_basis, amount, percentage,
                                 conditions, conditions_text, effective_from, effective_to, clause_key, source_document_id, external_ids)
  SELECT v_version, x.component_key, x.kind, x.name, x.classification_key, x.employment_types, x.rate_basis, x.amount, x.percentage,
         x.conditions, x.conditions_text, x.effective_from, x.effective_to, x.clause_key, x.source_document_id, x.external_ids
    FROM jsonb_to_recordset(v_content -> 'payComponents')
         AS x(component_key text, kind text, name text, classification_key text, employment_types text[], rate_basis text, amount numeric, percentage numeric,
              conditions jsonb, conditions_text text, effective_from date, effective_to date, clause_key text, source_document_id uuid, external_ids jsonb);
  SET CONSTRAINTS ALL IMMEDIATE;

  UPDATE kb.instrument_versions SET status = 'in_review' WHERE id = v_version;
  UPDATE kb.instrument_versions
     SET status = 'superseded', effective_to = v_eff, superseded_at = now(), superseded_by_version_id = v_version
   WHERE id = prev.id;
  UPDATE kb.instrument_versions SET status = 'published', supersedes_version_id = prev.id WHERE id = v_version;

  v_decision := jsonb_build_object('outcome', 'published', 'policyId', pol.id, 'versionId', v_version, 'previousVersionId', prev.id, 'decidedAt', now());
  UPDATE ingest.extractions SET status = 'auto_published', proposed_version_id = v_version, auto_publication = v_decision WHERE id = ex.id;

  INSERT INTO audit.events (actor_type, action, target_type, target_id, details)
  VALUES ('system', 'kb.version.auto_published', 'kb_version', v_version::text,
          jsonb_build_object('policyId', pol.id, 'extractionId', ex.id, 'previousVersionId', prev.id, 'instrumentId', inst.id,
                             'policyCreatedBy', pol.created_by, 'policyApprovedBy', pol.approved_by));
  INSERT INTO platform.outbox_events (aggregate_type, aggregate_id, event_type, payload)
  VALUES ('kb_version', v_version::text, 'kb.version_auto_published',
          jsonb_build_object('versionId', v_version, 'instrumentId', inst.id, 'policyId', pol.id, 'extractionId', ex.id, 'previousVersionId', prev.id));
  RETURN v_decision;
END
$$;

-- Ownership: the function runs as awardwise_autopublish. The migration owner
-- needs SET on the role only to hand over ownership, then gives it up, so the
-- role ends with no members at all.
GRANT awardwise_autopublish TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
ALTER FUNCTION kb.auto_publish(uuid, boolean) OWNER TO awardwise_autopublish;
REVOKE awardwise_autopublish FROM CURRENT_USER;
REVOKE ALL ON FUNCTION kb.auto_publish(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb.auto_publish(uuid, boolean) TO awardwise_ingest;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = 'awardwise_autopublish'::regrole AND (set_option OR inherit_option)) THEN
    RAISE EXCEPTION 'No role may assume or inherit awardwise_autopublish.';
  END IF;
END
$$;
