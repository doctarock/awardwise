-- 0017_generated_rule_sets.sql
--
-- Base rule sets generated from a knowledgebase version's own data (ADR-0023).
-- The worker generates a definition with a pure, versioned generator and offers
-- it to kb.publish_generated_rule_set(), which checks it against the version
-- and publishes it UNREVIEWED, like officially sourced versions (ADR-0022).
-- A rule set written by people always wins: generation never replaces it.

ALTER TABLE kb.rule_sets
  ADD COLUMN source_version_id uuid REFERENCES kb.instrument_versions (id),
  ADD COLUMN generation    jsonb CHECK (generation IS NULL OR jsonb_typeof(generation) = 'object'),
  ADD COLUMN review_status text NOT NULL DEFAULT 'reviewed' CHECK (review_status IN ('reviewed', 'unreviewed')),
  ADD COLUMN reviewed_by   uuid REFERENCES identity.users (id),
  ADD COLUMN reviewed_at   timestamptz,
  ADD COLUMN review_note   text CHECK (length(review_note) <= 2000),
  ADD CONSTRAINT rule_sets_generated CHECK ((generation IS NULL) = (source_version_id IS NULL)),
  ADD CONSTRAINT rule_sets_unreviewed_generated CHECK (review_status = 'reviewed' OR generation IS NOT NULL),
  ADD CONSTRAINT rule_sets_reviewer CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  ADD CONSTRAINT rule_sets_reviewed_generated CHECK (reviewed_at IS NULL OR generation IS NOT NULL),
  ADD CONSTRAINT rule_sets_publisher CHECK (status NOT IN ('published', 'superseded') OR published_by IS NOT NULL OR generation IS NOT NULL);
COMMENT ON COLUMN kb.rule_sets.generation IS
  'Set only by kb.publish_generated_rule_set(): generator, source version, assumptions and gaps (what the data could not express).';
COMMENT ON COLUMN kb.rule_sets.review_status IS 'unreviewed: generated and not yet checked by a person (ADR-0023). Results based on it show this.';

-- Replaces the 0011 guard: adds generated publication (only for awardwise_autopublish)
-- and the review of an unreviewed rule set by a publisher.
CREATE OR REPLACE FUNCTION kb.guard_rule_set_update() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE
  v_changed   text[];
  v_allowed   text[];
  v_auto      boolean := current_user = 'awardwise_autopublish';
  v_publisher boolean;
BEGIN
  -- The publishing role has no platform role (and may not call app.current_platform_role).
  IF v_auto THEN
    v_publisher := true;
  ELSE
    v_publisher := coalesce(app.current_platform_role(), '') IN ('kb_publisher', 'platform_admin');
  END IF;
  SELECT array_agg(n.key ORDER BY n.key) INTO v_changed
    FROM jsonb_each(to_jsonb(NEW)) n
   WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key AND n.key NOT IN ('updated_at', 'definition_sha256');
  IF v_changed IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT v_auto AND v_changed && ARRAY['generation', 'source_version_id'] THEN
    RAISE EXCEPTION 'Only generation records a generated rule set' USING ERRCODE = '42501';
  END IF;
  IF v_auto AND OLD.generation IS NULL THEN
    RAISE EXCEPTION 'Generation never changes a rule set written by people' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'withdrawn' THEN
    RAISE EXCEPTION 'A withdrawn rule set cannot be changed' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('published', 'superseded') THEN
    IF NEW.status = 'superseded' AND OLD.status = 'published' THEN
      v_allowed := ARRAY['status', 'effective_to', 'superseded_at', 'superseded_by_version_id'];
      IF NOT v_publisher THEN
        RAISE EXCEPTION 'Superseding a published rule set requires the publisher role' USING ERRCODE = '42501';
      END IF;
      IF OLD.effective_to IS NOT NULL AND NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN
        RAISE EXCEPTION 'The end date of a published rule set cannot be changed once set' USING ERRCODE = '55000';
      END IF;
    ELSIF NEW.status = 'withdrawn' THEN
      v_allowed := ARRAY['status', 'withdrawn_at', 'withdrawn_by', 'withdrawn_reason'];
      IF NOT v_publisher THEN
        RAISE EXCEPTION 'Withdrawing a published rule set requires the publisher role' USING ERRCODE = '42501';
      END IF;
      NEW.withdrawn_by := app.current_user_id();
      NEW.withdrawn_at := now();
    ELSIF NEW.status = OLD.status AND OLD.review_status = 'unreviewed' AND NEW.review_status = 'reviewed' AND NOT v_auto THEN
      v_allowed := ARRAY['review_status', 'reviewed_by', 'reviewed_at', 'review_note'];
      IF NOT v_publisher OR app.current_user_id() IS NULL THEN
        RAISE EXCEPTION 'Reviewing a published rule set requires a publisher' USING ERRCODE = '42501';
      END IF;
      NEW.reviewed_by := app.current_user_id();
      NEW.reviewed_at := now();
    ELSE
      RAISE EXCEPTION 'Published rule sets are immutable' USING ERRCODE = '55000';
    END IF;
    IF NOT v_changed <@ v_allowed THEN
      RAISE EXCEPTION 'Published rule sets are immutable (attempted to change: %)', array_to_string(v_changed, ', ') USING ERRCODE = '55000';
    END IF;
    NEW.definition_sha256 := OLD.definition_sha256;
    RETURN NEW;
  END IF;

  -- OLD.status is draft or in_review.
  IF NEW.status <> OLD.status THEN
    IF NOT ((OLD.status = 'draft' AND NEW.status IN ('in_review', 'withdrawn'))
         OR (OLD.status = 'in_review' AND NEW.status IN ('draft', 'published', 'withdrawn'))) THEN
      RAISE EXCEPTION 'Invalid rule set status transition: % -> %', OLD.status, NEW.status USING ERRCODE = '55000';
    END IF;
  ELSIF OLD.status = 'in_review' THEN
    RAISE EXCEPTION 'A rule set under review cannot be edited; return it to draft first' USING ERRCODE = '55000';
  END IF;
  IF NOT v_auto AND (NEW.review_status <> 'reviewed' OR NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Only generation creates unreviewed rule sets' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'in_review' THEN
    NEW.submitted_by := app.current_user_id();
    NEW.submitted_at := now();
  END IF;
  IF NEW.status = 'published' THEN
    IF v_auto THEN
      IF NEW.generation IS NULL OR NEW.review_status <> 'unreviewed' THEN
        RAISE EXCEPTION 'A generated rule set is published unreviewed, with its generation record' USING ERRCODE = '55000';
      END IF;
      NEW.published_by := NULL;
    ELSE
      IF NOT v_publisher THEN
        RAISE EXCEPTION 'Publishing requires the publisher role' USING ERRCODE = '42501';
      END IF;
      IF app.current_user_id() IS NULL OR app.current_user_id() = OLD.submitted_by THEN
        RAISE EXCEPTION 'A rule set must be published by someone other than the person who submitted it' USING ERRCODE = '42501';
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

CREATE OR REPLACE FUNCTION kb.guard_rule_set_insert() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF NEW.status <> 'draft' OR NEW.published_at IS NOT NULL OR NEW.submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'New rule sets must be created as drafts' USING ERRCODE = '55000';
  END IF;
  IF (NEW.generation IS NOT NULL OR NEW.source_version_id IS NOT NULL OR NEW.review_status <> 'reviewed')
     AND current_user <> 'awardwise_autopublish' THEN
    RAISE EXCEPTION 'Only generation creates generated or unreviewed rule sets' USING ERRCODE = '42501';
  END IF;
  IF NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL THEN
    RAISE EXCEPTION 'A new rule set has not been reviewed' USING ERRCODE = '55000';
  END IF;
  NEW.created_by := app.current_user_id();
  RETURN NEW;
END
$$;

-- The publishing role's access to rule sets (used only inside the function below).
GRANT SELECT, INSERT, UPDATE ON kb.rule_sets TO awardwise_autopublish;
CREATE POLICY rule_sets_autopublish ON kb.rule_sets TO awardwise_autopublish USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- kb.publish_generated_rule_set
-- ---------------------------------------------------------------------------
GRANT awardwise_autopublish TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
CREATE FUNCTION kb.publish_generated_rule_set(p_version_id uuid, p_definition jsonb, p_generation jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v        kb.instrument_versions%ROWTYPE;
  cur      kb.rule_sets%ROWTYPE;
  v_has    boolean;
  v_bad    text[];
  v_label  text;
  v_id     uuid;
  v_n      int;
BEGIN
  SELECT * INTO v FROM kb.instrument_versions WHERE id = p_version_id FOR SHARE;
  IF NOT FOUND OR v.status <> 'published' THEN
    RETURN jsonb_build_object('outcome', 'not_applicable', 'reason', 'The version is not the published version.');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('kb.rule_sets:' || v.instrument_id::text, 0)); -- one generation per instrument at a time

  -- The definition: rules only, never an amount, and every reference inside this version.
  IF jsonb_typeof(p_definition) IS DISTINCT FROM 'object' OR p_definition ->> 'format' IS DISTINCT FROM 'awardwise.rules/1' THEN
    RAISE EXCEPTION 'Not an awardwise.rules/1 definition' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_generation) IS DISTINCT FROM 'object' OR coalesce(p_generation ->> 'generator', '') !~ '^awardwise-base-rules/[0-9]+\.[0-9]+\.[0-9]+$'
     OR jsonb_typeof(p_generation -> 'gaps') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The generation record must name the generator and list the gaps' USING ERRCODE = '22023';
  END IF;
  IF jsonb_path_exists(p_definition, 'strict $.**.amount') OR jsonb_path_exists(p_definition, 'strict $.**.percentage') THEN
    RAISE EXCEPTION 'A rule set never contains an amount or a percentage' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(DISTINCT k) INTO v_bad FROM (
    SELECT x #>> '{}' AS k FROM jsonb_path_query(p_definition, 'strict $.**.componentKey') x
  ) r WHERE NOT EXISTS (SELECT 1 FROM kb.pay_components pc WHERE pc.instrument_version_id = v.id AND pc.component_key = r.k);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'Components not in the version: %', array_to_string(v_bad[1:5], ', ') USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(DISTINCT k) INTO v_bad FROM (
    SELECT x #>> '{}' AS k FROM jsonb_path_query(p_definition, 'strict $.**.componentFamily') x
  ) r WHERE NOT EXISTS (SELECT 1 FROM kb.pay_components pc WHERE pc.instrument_version_id = v.id AND starts_with(pc.component_key, r.k || ':'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'Component families not in the version: %', array_to_string(v_bad[1:5], ', ') USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(DISTINCT k) INTO v_bad FROM (
    SELECT x #>> '{}' AS k FROM jsonb_path_query(p_definition, 'strict $.**.clauseKey') x
  ) r WHERE NOT EXISTS (SELECT 1 FROM kb.clauses c WHERE c.instrument_version_id = v.id AND c.clause_key = r.k);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'Clauses not in the version: %', array_to_string(v_bad[1:5], ', ') USING ERRCODE = '22023';
  END IF;

  -- People's rules win: no generation over a rule set written by people.
  IF EXISTS (SELECT 1 FROM kb.rule_sets r WHERE r.instrument_id = v.instrument_id AND r.status IN ('published', 'superseded')
               AND r.generation IS NULL AND coalesce(r.effective_to, 'infinity') > v.effective_from) THEN
    RETURN jsonb_build_object('outcome', 'people_rules_in_effect', 'reason', 'A rule set written by people covers this version; it is not replaced.');
  END IF;
  IF EXISTS (SELECT 1 FROM kb.rule_sets r WHERE r.instrument_id = v.instrument_id AND r.status IN ('published', 'superseded')
               AND r.effective_from > v.effective_from) THEN
    RETURN jsonb_build_object('outcome', 'not_eligible', 'reason', 'A newer rule set is published.');
  END IF;

  SELECT * INTO cur FROM kb.rule_set_as_at(v.instrument_id, v.effective_from);
  v_has := FOUND;
  IF v_has AND cur.definition = p_definition AND cur.source_version_id = v.id THEN
    RETURN jsonb_build_object('outcome', 'unchanged', 'ruleSetId', cur.id);
  END IF;
  IF v_has AND cur.effective_from = v.effective_from THEN
    -- A regeneration for the same start (new generator, or content republished): replace it.
    UPDATE kb.rule_sets SET status = 'withdrawn', withdrawn_reason = 'Replaced by regenerated base rules.' WHERE id = cur.id;
    v_has := false;
  ELSIF v_has AND cur.effective_to IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'not_eligible', 'reason', 'The rule set in effect has a fixed end date.');
  END IF;

  v_label := left(format('Base rules (generated) — %s', v.version_label), 190);
  SELECT count(*) INTO v_n FROM kb.rule_sets WHERE instrument_id = v.instrument_id AND (version_label = v_label OR version_label LIKE v_label || ' #%');
  IF v_n > 0 THEN v_label := v_label || ' #' || (v_n + 1); END IF;

  INSERT INTO kb.rule_sets (instrument_id, version_label, effective_from, definition, change_summary, source_version_id, generation, review_status)
  VALUES (v.instrument_id, v_label, v.effective_from, p_definition,
          format('Generated by %s from version %s, NOT YET REVIEWED. %s gap(s) the data could not express are listed in the generation record.',
                 p_generation ->> 'generator', v.version_label, jsonb_array_length(p_generation -> 'gaps')),
          v.id, p_generation || jsonb_build_object('versionId', v.id, 'versionLabel', v.version_label, 'generatedAt', now()), 'unreviewed')
  RETURNING id INTO v_id;
  UPDATE kb.rule_sets SET status = 'in_review' WHERE id = v_id;
  IF v_has THEN
    UPDATE kb.rule_sets SET status = 'superseded', effective_to = v.effective_from, superseded_at = now(), superseded_by_version_id = v_id WHERE id = cur.id;
  END IF;
  UPDATE kb.rule_sets SET status = 'published', supersedes_version_id = CASE WHEN v_has THEN cur.id END WHERE id = v_id;

  INSERT INTO audit.events (actor_type, action, target_type, target_id, details)
  VALUES ('system', 'kb.rule_set.generated', 'kb_rule_set', v_id::text,
          jsonb_build_object('instrumentId', v.instrument_id, 'versionId', v.id, 'generator', p_generation ->> 'generator',
                             'gaps', jsonb_array_length(p_generation -> 'gaps'), 'supersededRuleSetId', CASE WHEN v_has THEN cur.id END));
  INSERT INTO platform.outbox_events (aggregate_type, aggregate_id, event_type, payload)
  VALUES ('kb_rule_set', v_id::text, 'kb.rule_set_published',
          jsonb_build_object('ruleSetId', v_id, 'instrumentId', v.instrument_id, 'effectiveFrom', v.effective_from, 'reviewStatus', 'unreviewed', 'generated', true));
  RETURN jsonb_strip_nulls(jsonb_build_object('outcome', 'published_unreviewed', 'ruleSetId', v_id, 'label', v_label,
                                              'supersededRuleSetId', CASE WHEN v_has THEN cur.id END));
END
$$;
ALTER FUNCTION kb.publish_generated_rule_set(uuid, jsonb, jsonb) OWNER TO awardwise_autopublish;
REVOKE awardwise_autopublish FROM CURRENT_USER;
REVOKE ALL ON FUNCTION kb.publish_generated_rule_set(uuid, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb.publish_generated_rule_set(uuid, jsonb, jsonb) TO awardwise_ingest;
-- The function reads the version and its content as the publishing role.
GRANT SELECT ON kb.clauses, kb.pay_components TO awardwise_autopublish;
GRANT EXECUTE ON FUNCTION kb.rule_set_as_at(uuid, date, timestamptz) TO awardwise_autopublish;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = 'awardwise_autopublish'::regrole AND (set_option OR inherit_option)) THEN
    RAISE EXCEPTION 'No role may assume or inherit awardwise_autopublish.';
  END IF;
END
$$;
