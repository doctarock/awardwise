-- 0005_extraction
-- Extraction and validation (Milestone 005): structured content parsed from a
-- preserved source document by a named, versioned parser, validated against
-- the published knowledgebase, quarantined when it needs a human decision,
-- and turned into a DRAFT version only by a staff member. Nothing here
-- publishes anything: publication keeps the four-eyes workflow (ADR-0009).
--
-- Results are recorded only by the ingestion system actor (awardwise_ingest,
-- ADR-0010). Review decisions are recorded only with a staff user context.

-- ---------------------------------------------------------------------------
-- Feeds may name a parser to run automatically on each detected change.
-- ---------------------------------------------------------------------------
ALTER TABLE ingest.feeds ADD COLUMN parser text CHECK (parser ~ '^[a-z][a-z0-9_]{1,62}$');
GRANT INSERT (parser), UPDATE (parser) ON ingest.feeds TO awardwise_app;
COMMENT ON COLUMN ingest.feeds.parser IS 'Parser run automatically on every detected change (NULL: none). Validated against the parser registry by the API.';

-- ---------------------------------------------------------------------------
-- Extractions
-- ---------------------------------------------------------------------------
CREATE TABLE ingest.extractions (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id          uuid        NOT NULL REFERENCES kb.source_documents (id),
  change_id            uuid        REFERENCES ingest.changes (id),
  parser               text        NOT NULL CHECK (parser ~ '^[a-z][a-z0-9_]{1,62}$'),
  parser_version       text        CHECK (parser_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  trigger              text        NOT NULL CHECK (trigger IN ('change', 'manual')),
  requested_by         uuid        REFERENCES identity.users (id),
  requested_at         timestamptz NOT NULL DEFAULT now(),
  status               text        NOT NULL DEFAULT 'pending'
                                   CHECK (status IN ('pending', 'failed', 'quarantined', 'ready', 'rejected', 'proposed')),
  -- Result (recorded once, by the ingest role).
  instrument_type      text        CHECK (length(instrument_type) <= 50),
  instrument_code      text        CHECK (length(instrument_code) <= 64),
  instrument_id        uuid        REFERENCES kb.instruments (id),
  effective_from       date,
  output               jsonb       CHECK (jsonb_typeof(output) = 'object'),
  output_sha256        text        CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  issues               jsonb       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(issues) = 'array'),
  comparison           jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(comparison) = 'object'),
  error                text        CHECK (length(error) <= 2000),
  completed_at         timestamptz,
  -- Decisions (recorded with a staff user context; stamped by the guard).
  release_note         text        CHECK (length(release_note) <= 2000),
  released_by          uuid        REFERENCES identity.users (id),
  released_at          timestamptz,
  rejection_note       text        CHECK (length(rejection_note) <= 2000),
  rejected_by          uuid        REFERENCES identity.users (id),
  rejected_at          timestamptz,
  proposed_version_id  uuid        REFERENCES kb.instrument_versions (id),
  proposed_by          uuid        REFERENCES identity.users (id),
  proposed_at          timestamptz,
  CONSTRAINT extractions_trigger CHECK ((trigger = 'change') = (change_id IS NOT NULL)),
  CONSTRAINT extractions_completed CHECK ((status = 'pending') = (completed_at IS NULL)),
  CONSTRAINT extractions_output CHECK (
    status IN ('pending', 'failed') OR (output IS NOT NULL AND output_sha256 IS NOT NULL AND parser_version IS NOT NULL)),
  CONSTRAINT extractions_released CHECK ((released_at IS NULL) = (released_by IS NULL)),
  CONSTRAINT extractions_rejected CHECK ((status = 'rejected') = (rejected_at IS NOT NULL)),
  CONSTRAINT extractions_proposed CHECK ((status = 'proposed') = (proposed_version_id IS NOT NULL))
);
CREATE UNIQUE INDEX extractions_change_parser_uq ON ingest.extractions (change_id, parser) WHERE change_id IS NOT NULL;
CREATE INDEX extractions_document_idx ON ingest.extractions (document_id, requested_at DESC);
CREATE INDEX extractions_requested_idx ON ingest.extractions (requested_at DESC, id DESC);
COMMENT ON TABLE ingest.extractions IS
  'Structured content parsed from a preserved document, with its validation issues. A result is recorded once and never changed; staff decide release, rejection or proposal as a draft version.';
COMMENT ON COLUMN ingest.extractions.output IS 'Normalised parser output (instrument, version metadata, content). output_sha256 is over its canonical JSON form.';

-- Lifecycle:
--   pending → failed | quarantined | ready        ingest role only (records the result)
--   quarantined → ready                           staff, with a release note
--   quarantined | ready → rejected                staff, with a note
--   ready → proposed                              staff, citing a DRAFT version of the same document
-- failed, rejected and proposed are terminal. Every other change is refused.
CREATE FUNCTION ingest.guard_extraction() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user    uuid := app.current_user_id();
  v_changed text[];
  v_allowed text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.completed_at IS NOT NULL OR NEW.output IS NOT NULL OR NEW.parser_version IS NOT NULL
       OR NEW.released_by IS NOT NULL OR NEW.rejected_by IS NOT NULL OR NEW.proposed_version_id IS NOT NULL THEN
      RAISE EXCEPTION 'New extractions must be created as pending.' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    NEW.requested_by := v_user;
    IF NEW.trigger = 'manual' AND v_user IS NULL THEN
      RAISE EXCEPTION 'A manual extraction requires a user context.' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = OLD.status THEN
    IF to_jsonb(NEW) = to_jsonb(OLD) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'An extraction can only change together with a status decision.' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  IF OLD.status = 'pending' THEN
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
CREATE TRIGGER extractions_guard BEFORE INSERT OR UPDATE ON ingest.extractions FOR EACH ROW EXECUTE FUNCTION ingest.guard_extraction();
REVOKE ALL ON FUNCTION ingest.guard_extraction() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Privileges and Row Level Security
-- ---------------------------------------------------------------------------
ALTER TABLE ingest.extractions ENABLE ROW LEVEL SECURITY;

-- Staff: request manual extractions and record decisions.
CREATE POLICY extractions_staff_read ON ingest.extractions FOR SELECT TO awardwise_app USING ((SELECT app.is_platform_admin()));
CREATE POLICY extractions_staff_request ON ingest.extractions FOR INSERT TO awardwise_app
  WITH CHECK ((SELECT app.is_platform_admin()) AND trigger = 'manual');
CREATE POLICY extractions_staff_review ON ingest.extractions FOR UPDATE TO awardwise_app
  USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT ON ingest.extractions TO awardwise_app;
GRANT INSERT (document_id, parser, trigger) ON ingest.extractions TO awardwise_app;
GRANT UPDATE (status, release_note, rejection_note, proposed_version_id) ON ingest.extractions TO awardwise_app;

-- Ingest role: create change-triggered extractions and record results of pending ones.
CREATE POLICY extractions_ingest_read ON ingest.extractions FOR SELECT TO awardwise_ingest USING (true);
CREATE POLICY extractions_ingest_insert ON ingest.extractions FOR INSERT TO awardwise_ingest WITH CHECK (trigger = 'change');
CREATE POLICY extractions_ingest_result ON ingest.extractions FOR UPDATE TO awardwise_ingest
  USING (status = 'pending') WITH CHECK (true);
GRANT SELECT ON ingest.extractions TO awardwise_ingest;
GRANT INSERT (document_id, change_id, parser, trigger) ON ingest.extractions TO awardwise_ingest;
GRANT UPDATE (status, parser_version, instrument_type, instrument_code, instrument_id, effective_from, output, output_sha256,
              issues, comparison, error) ON ingest.extractions TO awardwise_ingest;

-- The ingest role may read a document it has been asked to extract, even when
-- the document's source has no feed (e.g. a staff upload).
CREATE POLICY source_documents_ingest_extract_read ON kb.source_documents FOR SELECT TO awardwise_ingest
  USING (EXISTS (SELECT 1 FROM ingest.extractions e WHERE e.document_id = source_documents.id));

-- Validation compares extracted content with what is PUBLISHED, which every
-- signed-in user can already read. The ingest role gets read-only access to
-- published material only: never drafts, never anything unpublished, never writes.
CREATE POLICY instruments_ingest_read ON kb.instruments FOR SELECT TO awardwise_ingest USING (true);
GRANT SELECT ON kb.instruments TO awardwise_ingest;
CREATE POLICY versions_ingest_read ON kb.instrument_versions FOR SELECT TO awardwise_ingest
  USING (kb.is_public_version(status, published_at));
GRANT SELECT ON kb.instrument_versions TO awardwise_ingest;
GRANT EXECUTE ON FUNCTION kb.is_public_version(text, timestamptz), kb.version_as_at(uuid, date, timestamptz) TO awardwise_ingest;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clauses', 'definitions', 'cross_references', 'classifications', 'pay_components'] LOOP
    EXECUTE format($p$CREATE POLICY content_ingest_read ON kb.%I FOR SELECT TO awardwise_ingest
      USING (EXISTS (SELECT 1 FROM kb.instrument_versions v
                      WHERE v.id = %I.instrument_version_id AND kb.is_public_version(v.status, v.published_at)))$p$, t, t);
    EXECUTE format('GRANT SELECT ON kb.%I TO awardwise_ingest', t);
  END LOOP;
END
$$;
