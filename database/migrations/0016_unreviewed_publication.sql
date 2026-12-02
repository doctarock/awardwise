-- 0016_unreviewed_publication.sql
--
-- Review no longer blocks publication (ADR-0022, decided by the product owner,
-- 2026-11-26). A ready or quarantined extraction of an automatically retrieved
-- official document is published at once, flagged UNREVIEWED. A publisher
-- reviews it afterwards (or withdraws it). Every reader can see the flag.
--
-- kb.auto_publish() keeps its co-signed policy path (ADR-0012): a qualifying
-- rate-only increase is published as reviewed under the policy. Anything else
-- that passes the base conditions is published unreviewed. The instrument is
-- created when it does not exist yet.
--
-- Staff uploads still go through the four-eyes workflow: one person cannot
-- publish their own document by uploading it.

-- ---------------------------------------------------------------------------
-- Versions: review status
-- ---------------------------------------------------------------------------
ALTER TABLE kb.instrument_versions
  ADD COLUMN published_from_extraction_id uuid REFERENCES ingest.extractions (id),
  ADD COLUMN review_status text NOT NULL DEFAULT 'reviewed' CHECK (review_status IN ('reviewed', 'unreviewed')),
  ADD COLUMN reviewed_by   uuid REFERENCES identity.users (id),
  ADD COLUMN reviewed_at   timestamptz,
  ADD COLUMN review_note   text CHECK (length(review_note) <= 2000),
  ALTER COLUMN commencement_basis DROP NOT NULL,
  DROP CONSTRAINT instrument_versions_publisher,
  ADD CONSTRAINT instrument_versions_publisher CHECK (
    status NOT IN ('published', 'superseded') OR published_by IS NOT NULL OR auto_published_policy_id IS NOT NULL
    OR published_from_extraction_id IS NOT NULL),
  ADD CONSTRAINT instrument_versions_unreviewed_source CHECK (review_status = 'reviewed' OR published_from_extraction_id IS NOT NULL),
  ADD CONSTRAINT instrument_versions_reviewer CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  ADD CONSTRAINT instrument_versions_reviewed_after_publication CHECK (reviewed_at IS NULL OR published_from_extraction_id IS NOT NULL),
  ADD CONSTRAINT instrument_versions_commencement CHECK (commencement_basis IS NOT NULL OR review_status = 'unreviewed');
CREATE UNIQUE INDEX instrument_versions_extraction_idx ON kb.instrument_versions (published_from_extraction_id)
  WHERE published_from_extraction_id IS NOT NULL;
COMMENT ON COLUMN kb.instrument_versions.review_status IS
  'unreviewed: published automatically from an extraction and not yet checked by a person (ADR-0022). Every result based on it must show this.';
COMMENT ON COLUMN kb.instrument_versions.published_from_extraction_id IS 'Set only by kb.auto_publish(): the extraction this version was published from.';
COMMENT ON COLUMN kb.instrument_versions.commencement_basis IS
  'How effective_from applies: on the date, or from the first full pay period starting on or after it. NULL only while unreviewed: the source does not state it.';

-- Replaces the 0006 guard. Adds: the unreviewed publication path (only for
-- awardwise_autopublish), and the review of an unreviewed version by a publisher.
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
    IF v_changed && ARRAY['auto_published_policy_id', 'published_from_extraction_id'] THEN
      RAISE EXCEPTION 'Only automatic publication records a publication policy or an extraction' USING ERRCODE = '42501';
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
    ELSIF NEW.status = OLD.status AND OLD.review_status = 'unreviewed' AND NEW.review_status = 'reviewed' AND NOT v_auto THEN
      -- Review of an unreviewed version: the only change a published version accepts
      -- besides supersession and withdrawal. It may fill in a commencement basis the
      -- source did not state, never change one.
      v_allowed := ARRAY['review_status', 'reviewed_by', 'reviewed_at', 'review_note', 'commencement_basis'];
      IF NOT v_publisher THEN
        RAISE EXCEPTION 'Reviewing a published version requires the publisher role' USING ERRCODE = '42501';
      END IF;
      IF app.current_user_id() IS NULL THEN
        RAISE EXCEPTION 'Reviewing a version requires a user context' USING ERRCODE = '42501';
      END IF;
      IF OLD.commencement_basis IS NOT NULL AND NEW.commencement_basis IS DISTINCT FROM OLD.commencement_basis THEN
        RAISE EXCEPTION 'A stated commencement basis cannot be changed' USING ERRCODE = '55000';
      END IF;
      NEW.reviewed_by := app.current_user_id();
      NEW.reviewed_at := now();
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
  IF NOT v_auto AND (NEW.review_status <> 'reviewed' OR NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Only automatic publication creates unreviewed versions' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'in_review' THEN
    NEW.submitted_by := app.current_user_id();
    NEW.submitted_at := now();
  END IF;

  IF NEW.status = 'published' THEN
    IF v_auto THEN
      IF NEW.published_from_extraction_id IS NULL
         OR (NEW.auto_published_policy_id IS NULL AND NEW.review_status <> 'unreviewed') THEN
        RAISE EXCEPTION 'Automatic publication must record its extraction, and its policy or the unreviewed status' USING ERRCODE = '55000';
      END IF;
      NEW.published_by := NULL;
    ELSE
      IF NOT v_publisher THEN
        RAISE EXCEPTION 'Publishing requires the publisher role' USING ERRCODE = '42501';
      END IF;
      IF app.current_user_id() IS NULL OR app.current_user_id() = OLD.submitted_by THEN
        RAISE EXCEPTION 'A version must be published by someone other than the person who submitted it' USING ERRCODE = '42501';
      END IF;
      IF NEW.commencement_basis IS NULL THEN
        RAISE EXCEPTION 'A version published by people must state its commencement basis' USING ERRCODE = '55000';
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
  IF (NEW.auto_published_policy_id IS NOT NULL OR NEW.published_from_extraction_id IS NOT NULL OR NEW.review_status <> 'reviewed')
     AND current_user <> 'awardwise_autopublish' THEN
    RAISE EXCEPTION 'Only automatic publication records a publication policy, an extraction or the unreviewed status' USING ERRCODE = '42501';
  END IF;
  IF NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL THEN
    RAISE EXCEPTION 'A new version has not been reviewed' USING ERRCODE = '55000';
  END IF;
  NEW.created_by := app.current_user_id();
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- Extractions: automatic publication now also takes quarantined extractions
-- ---------------------------------------------------------------------------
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
    -- Automatic publication records its decision once, on a ready or quarantined extraction.
    IF OLD.status NOT IN ('ready', 'quarantined') OR OLD.auto_publication IS NOT NULL OR NEW.auto_publication IS NULL THEN
      RAISE EXCEPTION 'The automatic publication decision is recorded once, on a ready or quarantined extraction.' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    IF NEW.status = 'auto_published' THEN
      IF NOT EXISTS (
        SELECT 1 FROM kb.instrument_versions v
         WHERE v.id = NEW.proposed_version_id AND v.source_document_id = NEW.document_id
           AND v.status = 'published' AND v.published_from_extraction_id = NEW.id
      ) THEN
        RAISE EXCEPTION 'An automatically published extraction must cite the version published from it.' USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
      NEW.proposed_at := now();
      v_allowed := ARRAY['status', 'proposed_version_id', 'proposed_at', 'auto_publication'];
    ELSIF NEW.status = OLD.status THEN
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

-- The publishing role may now create the instrument an extraction names.
GRANT INSERT (instrument_type, code, title, authority, source_id) ON kb.instruments TO awardwise_autopublish;
CREATE POLICY instruments_autopublish_insert ON kb.instruments FOR INSERT TO awardwise_autopublish WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- kb.auto_publish: policy publication, otherwise unreviewed publication
-- ---------------------------------------------------------------------------
-- Replacing the function needs the owner's privileges. The migration owner
-- holds them only for this statement, then gives the role up again (0006).
GRANT awardwise_autopublish TO CURRENT_USER WITH INHERIT TRUE, SET FALSE;
CREATE OR REPLACE FUNCTION kb.auto_publish(p_extraction_id uuid, p_allow_synthetic boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ex         ingest.extractions%ROWTYPE;
  pol        kb.publication_policies%ROWTYPE;
  doc        kb.source_documents%ROWTYPE;
  src        kb.sources%ROWTYPE;
  inst       kb.instruments%ROWTYPE;
  prev       kb.instrument_versions%ROWTYPE;
  v_has_prev boolean := false;
  v_has_pol  boolean := false;
  v_feed     uuid;
  v_out      jsonb;
  v_content  jsonb;
  v_eff      date;
  v_reasons  text[] := '{}';
  v_policy_reasons text[] := '{}';
  v_n        bigint;
  v_changed  bigint;
  v_down     bigint;
  v_over     bigint;
  v_version  uuid;
  v_created  boolean := false;
  v_review   text;
  v_decision jsonb;
BEGIN
  SELECT * INTO ex FROM ingest.extractions WHERE id = p_extraction_id FOR UPDATE;
  IF NOT FOUND OR ex.status NOT IN ('ready', 'quarantined') OR ex.auto_publication IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'not_applicable');
  END IF;

  v_out := ex.output;
  v_content := v_out -> 'content';
  v_eff := (v_out -> 'version' ->> 'effectiveFrom')::date;
  SELECT * INTO doc FROM kb.source_documents WHERE id = ex.document_id;
  SELECT * INTO src FROM kb.sources WHERE id = doc.source_id;

  -- Base conditions: any automatic publication.
  IF doc.retrieval_method NOT IN ('http', 'api') OR doc.created_by IS NOT NULL THEN
    v_reasons := array_append(v_reasons, 'The document was not retrieved automatically: a staff upload is published by people.'::text);
  END IF;
  IF src.is_synthetic AND NOT p_allow_synthetic THEN
    v_reasons := array_append(v_reasons, 'The document comes from a synthetic source.'::text);
  END IF;
  IF v_eff IS NULL OR v_eff IS DISTINCT FROM ex.effective_from THEN
    v_reasons := array_append(v_reasons, 'The extraction does not state a consistent start date.'::text);
  END IF;
  IF (v_out -> 'version' ->> 'effectiveTo') IS NOT NULL THEN
    v_reasons := array_append(v_reasons, 'Automatic publication is only for open-ended versions.'::text);
  END IF;
  IF (ex.comparison ->> 'changeClass') = 'identical' THEN
    v_reasons := array_append(v_reasons, 'The extracted content is identical to the version in effect.'::text);
  END IF;

  IF ex.instrument_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM kb.instruments i WHERE i.instrument_type = v_out -> 'instrument' ->> 'type' AND i.code = v_out -> 'instrument' ->> 'code') THEN
      v_reasons := array_append(v_reasons, 'The instrument was created after this extraction was validated. Request a new extraction.'::text);
    ELSIF coalesce(v_out -> 'instrument' ->> 'title', '') = '' THEN
      v_reasons := array_append(v_reasons, 'The document does not state the instrument''s title, so the instrument cannot be created.'::text);
    END IF;
  ELSE
    SELECT * INTO inst FROM kb.instruments WHERE id = ex.instrument_id;
    IF inst.status <> 'active' OR inst.instrument_type <> (v_out -> 'instrument' ->> 'type') OR inst.code <> (v_out -> 'instrument' ->> 'code') THEN
      v_reasons := array_append(v_reasons, 'The instrument does not match the extraction, or is not active.'::text);
    END IF;
    IF (v_out -> 'version' ->> 'label') IS NULL THEN
      v_reasons := array_append(v_reasons, 'The document does not state a version label.'::text);
    ELSIF EXISTS (SELECT 1 FROM kb.instrument_versions v WHERE v.instrument_id = inst.id AND v.version_label = v_out -> 'version' ->> 'label') THEN
      v_reasons := array_append(v_reasons, 'A version with this label already exists.'::text);
    END IF;
    IF EXISTS (SELECT 1 FROM kb.instrument_versions v
                WHERE v.instrument_id = inst.id AND v.status IN ('published', 'superseded') AND v.effective_from >= v_eff) THEN
      v_reasons := array_append(v_reasons, 'A published version starts on or after this one: only a newer version is published automatically.'::text);
    END IF;
    SELECT * INTO prev FROM kb.version_as_at(inst.id, v_eff);
    v_has_prev := FOUND;
    IF (CASE WHEN v_has_prev THEN prev.id::text END) IS DISTINCT FROM (ex.comparison ->> 'previousVersionId') THEN
      v_reasons := array_append(v_reasons, 'The published version in effect has changed since the extraction was validated.'::text);
    END IF;
    IF v_has_prev AND (prev.status <> 'published' OR prev.effective_to IS NOT NULL) THEN
      v_reasons := array_append(v_reasons, 'The version in effect is not the current open-ended version.'::text);
    END IF;
  END IF;
  IF (v_out -> 'version' ->> 'label') IS NULL AND ex.instrument_id IS NULL THEN
    v_reasons := array_append(v_reasons, 'The document does not state a version label.'::text);
  END IF;

  IF cardinality(v_reasons) > 0 THEN
    v_decision := jsonb_build_object('outcome', 'not_eligible', 'reasons', to_jsonb(v_reasons), 'decidedAt', now());
    UPDATE ingest.extractions SET auto_publication = v_decision WHERE id = ex.id;
    RETURN v_decision;
  END IF;

  -- Policy conditions (ADR-0012): a reviewed publication instead of an unreviewed one.
  IF v_has_prev AND ex.trigger = 'change' THEN
    SELECT c.feed_id INTO v_feed FROM ingest.changes c WHERE c.id = ex.change_id;
    SELECT * INTO pol FROM kb.publication_policies p
     WHERE p.instrument_id = inst.id AND p.feed_id = v_feed AND p.status = 'active'
       AND p.valid_from <= current_date AND current_date < p.expires_on;
    v_has_pol := FOUND;
  END IF;
  IF v_has_pol THEN
    IF ex.status <> 'ready' OR ex.issues <> '[]'::jsonb THEN
      v_policy_reasons := array_append(v_policy_reasons, 'The extraction has validation issues (including warnings).'::text);
    END IF;
    IF (ex.comparison ->> 'changeClass') IS DISTINCT FROM 'rate_only' THEN
      v_policy_reasons := array_append(v_policy_reasons, 'The extraction was not classed as a rate-only change.'::text);
    END IF;
    IF (v_out -> 'version' ->> 'commencementBasis') IS NULL THEN
      v_policy_reasons := array_append(v_policy_reasons, 'The document does not state a commencement basis.'::text);
    END IF;
    IF prev.effective_from >= v_eff THEN
      v_policy_reasons := array_append(v_policy_reasons, 'The new version must start after the current open-ended published version.'::text);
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
    IF v_n > 0 THEN v_policy_reasons := array_append(v_policy_reasons, 'Clauses differ from the published version.'::text); END IF;

    SELECT count(*) INTO v_n FROM (
      (SELECT term, definition, clause_key FROM jsonb_to_recordset(v_content -> 'definitions') AS x(term text, definition text, clause_key text)
       EXCEPT ALL SELECT term, definition, clause_key FROM kb.definitions WHERE instrument_version_id = prev.id)
      UNION ALL
      (SELECT term, definition, clause_key FROM kb.definitions WHERE instrument_version_id = prev.id
       EXCEPT ALL SELECT term, definition, clause_key FROM jsonb_to_recordset(v_content -> 'definitions') AS x(term text, definition text, clause_key text))
    ) d;
    IF v_n > 0 THEN v_policy_reasons := array_append(v_policy_reasons, 'Definitions differ from the published version.'::text); END IF;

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
    IF v_n > 0 THEN v_policy_reasons := array_append(v_policy_reasons, 'Cross-references differ from the published version.'::text); END IF;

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
    IF v_n > 0 THEN v_policy_reasons := array_append(v_policy_reasons, 'Classifications differ from the published version.'::text); END IF;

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
    IF v_n > 0 THEN v_policy_reasons := array_append(v_policy_reasons, 'Pay components differ from the published version in more than their rates.'::text); END IF;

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
    IF v_changed = 0 THEN v_policy_reasons := array_append(v_policy_reasons, 'No rate changed.'::text); END IF;
    IF v_down > 0 THEN v_policy_reasons := array_append(v_policy_reasons, format('%s rate(s) decrease.', v_down)::text); END IF;
    IF v_over > 0 THEN v_policy_reasons := array_append(v_policy_reasons, format('%s rate(s) increase by more than the policy''s %s%%.', v_over, pol.max_increase_percent)::text); END IF;
  END IF;
  v_review := CASE WHEN v_has_pol AND cardinality(v_policy_reasons) = 0 THEN 'reviewed' ELSE 'unreviewed' END;
  IF v_review = 'unreviewed' THEN
    v_has_pol := false;
  END IF;

  -- The instrument, when the knowledgebase does not have it yet.
  IF ex.instrument_id IS NULL THEN
    INSERT INTO kb.instruments (instrument_type, code, title, authority, source_id)
    VALUES (v_out -> 'instrument' ->> 'type', v_out -> 'instrument' ->> 'code', left(v_out -> 'instrument' ->> 'title', 500), src.authority, src.id)
    RETURNING * INTO inst;
    v_created := true;
  END IF;

  -- Publish: create the version, copy the content, supersede the previous version, publish.
  INSERT INTO kb.instrument_versions (instrument_id, version_label, title, published_on, commenced_on, effective_from, commencement_basis,
                                      source_document_id, change_summary, provenance, auto_published_policy_id,
                                      published_from_extraction_id, review_status)
  VALUES (inst.id, v_out -> 'version' ->> 'label',
          left(coalesce(v_out -> 'version' ->> 'title', v_out -> 'instrument' ->> 'title', inst.title), 500),
          (v_out -> 'version' ->> 'publishedOn')::date, (v_out -> 'version' ->> 'commencedOn')::date, v_eff,
          v_out -> 'version' ->> 'commencementBasis', doc.id,
          CASE WHEN v_has_pol
               THEN format('Published automatically: rate-only change within %s%% under co-signed policy %s.', pol.max_increase_percent, pol.id)
               ELSE format('Published automatically from extraction %s, NOT YET REVIEWED by a person.', ex.id) END,
          jsonb_build_object(
            'extraction', jsonb_build_object('id', ex.id, 'parser', ex.parser, 'parserVersion', ex.parser_version, 'outputSha256', ex.output_sha256,
                                             'changeClass', ex.comparison ->> 'changeClass', 'status', ex.status,
                                             'issues', (SELECT coalesce(jsonb_agg(jsonb_build_object('code', i ->> 'code', 'severity', i ->> 'severity')), '[]'::jsonb)
                                                          FROM jsonb_array_elements(ex.issues) i)),
            'document', jsonb_build_object('id', doc.id, 'sha256', doc.sha256),
            'instrumentCreated', v_created,
            'autoPublication', CASE WHEN v_has_pol
              THEN jsonb_build_object('policyId', pol.id, 'createdBy', pol.created_by, 'approvedBy', pol.approved_by,
                                      'maxIncreasePercent', pol.max_increase_percent, 'previousVersionId', prev.id)
              ELSE jsonb_build_object('reviewStatus', 'unreviewed', 'previousVersionId', CASE WHEN v_has_prev THEN prev.id END,
                                      'policyReasons', CASE WHEN cardinality(v_policy_reasons) > 0 THEN to_jsonb(v_policy_reasons) END) END),
          CASE WHEN v_has_pol THEN pol.id END, ex.id, v_review)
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
  IF v_has_prev THEN
    UPDATE kb.instrument_versions
       SET status = 'superseded', effective_to = v_eff, superseded_at = now(), superseded_by_version_id = v_version
     WHERE id = prev.id;
  END IF;
  UPDATE kb.instrument_versions SET status = 'published', supersedes_version_id = CASE WHEN v_has_prev THEN prev.id END WHERE id = v_version;

  v_decision := jsonb_strip_nulls(jsonb_build_object(
    'outcome', CASE WHEN v_has_pol THEN 'published' ELSE 'published_unreviewed' END,
    'policyId', CASE WHEN v_has_pol THEN pol.id END, 'versionId', v_version,
    'previousVersionId', CASE WHEN v_has_prev THEN prev.id END, 'instrumentId', inst.id, 'instrumentCreated', v_created,
    'policyReasons', CASE WHEN cardinality(v_policy_reasons) > 0 THEN to_jsonb(v_policy_reasons) END,
    'decidedAt', now()));
  UPDATE ingest.extractions SET status = 'auto_published', proposed_version_id = v_version, auto_publication = v_decision WHERE id = ex.id;

  INSERT INTO audit.events (actor_type, action, target_type, target_id, details)
  VALUES ('system', 'kb.version.auto_published', 'kb_version', v_version::text,
          jsonb_strip_nulls(jsonb_build_object('reviewStatus', v_review, 'policyId', CASE WHEN v_has_pol THEN pol.id END, 'extractionId', ex.id,
                             'previousVersionId', CASE WHEN v_has_prev THEN prev.id END, 'instrumentId', inst.id, 'instrumentCreated', v_created,
                             'policyCreatedBy', CASE WHEN v_has_pol THEN pol.created_by END, 'policyApprovedBy', CASE WHEN v_has_pol THEN pol.approved_by END)));
  INSERT INTO platform.outbox_events (aggregate_type, aggregate_id, event_type, payload)
  VALUES ('kb_version', v_version::text, 'kb.version_auto_published',
          jsonb_strip_nulls(jsonb_build_object('versionId', v_version, 'instrumentId', inst.id, 'reviewStatus', v_review,
                             'policyId', CASE WHEN v_has_pol THEN pol.id END, 'extractionId', ex.id,
                             'previousVersionId', CASE WHEN v_has_prev THEN prev.id END)));
  RETURN v_decision;
END
$$;
-- CREATE OR REPLACE keeps the owner (awardwise_autopublish) and the grants of 0006.
REVOKE awardwise_autopublish FROM CURRENT_USER;

DO $$
BEGIN
  IF (SELECT proowner FROM pg_proc WHERE oid = 'kb.auto_publish(uuid, boolean)'::regprocedure) <> 'awardwise_autopublish'::regrole THEN
    RAISE EXCEPTION 'kb.auto_publish must be owned by awardwise_autopublish.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = 'awardwise_autopublish'::regrole AND (set_option OR inherit_option)) THEN
    RAISE EXCEPTION 'No role may assume or inherit awardwise_autopublish.';
  END IF;
END
$$;
