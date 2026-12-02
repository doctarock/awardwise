-- 0011_rule_sets
-- Versioned rule definitions as data (Milestone 006, ADR-0017).
--
-- A rule set says HOW an instrument's pay components apply (which component is
-- the ordinary rate, when penalties apply, when overtime starts, minimum
-- engagement, which claims trigger allowances). It never holds an amount or a
-- percentage: those stay in the knowledgebase version in effect, referenced by
-- component key, so annual rate updates never touch the rules.
--
-- Rule sets are effective-dated per instrument and follow exactly the
-- knowledgebase version lifecycle (draft -> in_review -> published by a
-- different publisher -> superseded / withdrawn), enforced by guards that mirror
-- the version guards, so published rules are immutable, and published rule sets of one
-- instrument never overlap.

CREATE TABLE kb.rule_sets (
  id                        uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  instrument_id             uuid        NOT NULL REFERENCES kb.instruments (id),
  version_label             text        NOT NULL CHECK (length(version_label) BETWEEN 1 AND 200),
  effective_from            date        NOT NULL,
  effective_to              date,
  status                    text        NOT NULL DEFAULT 'draft'
                                        CHECK (status IN ('draft', 'in_review', 'published', 'superseded', 'withdrawn')),
  definition                jsonb       NOT NULL CHECK (jsonb_typeof(definition) = 'object' AND definition ->> 'format' = 'awardwise.rules/1'),
  definition_sha256         text        NOT NULL DEFAULT '' CHECK (definition_sha256 ~ '^([0-9a-f]{64})?$'),
  change_summary            text        CHECK (length(change_summary) <= 5000),
  supersedes_version_id     uuid        REFERENCES kb.rule_sets (id),
  superseded_by_version_id  uuid        REFERENCES kb.rule_sets (id),
  created_by                uuid        REFERENCES identity.users (id),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  submitted_by              uuid        REFERENCES identity.users (id),
  submitted_at              timestamptz,
  published_by              uuid        REFERENCES identity.users (id),
  published_at              timestamptz,
  superseded_at             timestamptz,
  withdrawn_by              uuid        REFERENCES identity.users (id),
  withdrawn_at              timestamptz,
  withdrawn_reason          text        CHECK (length(withdrawn_reason) <= 2000),
  UNIQUE (instrument_id, version_label),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CHECK (status NOT IN ('published', 'superseded') OR published_at IS NOT NULL),
  CHECK (status <> 'superseded' OR (effective_to IS NOT NULL AND superseded_at IS NOT NULL)),
  CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  CHECK (status <> 'withdrawn' OR withdrawn_reason IS NOT NULL),
  CONSTRAINT rule_sets_no_overlap EXCLUDE USING gist (
    instrument_id WITH =, daterange(effective_from, effective_to, '[)') WITH &&
  ) WHERE (status IN ('published', 'superseded'))
);
CREATE INDEX rule_sets_instrument_idx ON kb.rule_sets (instrument_id, effective_from);
COMMENT ON TABLE kb.rule_sets IS 'Versioned rule definitions (awardwise.rules/1). Lifecycle and immutability mirror kb.instrument_versions (ADR-0017).';
COMMENT ON COLUMN kb.rule_sets.definition_sha256 IS 'SHA-256 of the stored jsonb text, always recomputed by the database (cannot be supplied).';

-- Always recompute the hash. Runs after the lifecycle guard (trigger names
-- sort after rule_sets_guard*), so a change to a published definition is refused first.
CREATE FUNCTION kb.set_rule_set_hash() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  NEW.definition_sha256 := encode(sha256(convert_to(NEW.definition::text, 'UTF8')), 'hex');
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION kb.set_rule_set_hash() FROM PUBLIC;

-- Lifecycle guard: the knowledgebase version lifecycle (migrations 0003 and
-- 0006), without automatic publication, which never applies to rules.
CREATE FUNCTION kb.guard_rule_set_update() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE
  v_changed   text[];
  v_allowed   text[];
  v_publisher boolean := coalesce(app.current_platform_role(), '') IN ('kb_publisher', 'platform_admin');
BEGIN
  SELECT array_agg(n.key ORDER BY n.key) INTO v_changed
    FROM jsonb_each(to_jsonb(NEW)) n
   WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key AND n.key NOT IN ('updated_at', 'definition_sha256');
  IF v_changed IS NULL THEN
    RETURN NEW;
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

  IF NEW.status = 'in_review' THEN
    NEW.submitted_by := app.current_user_id();
    NEW.submitted_at := now();
  END IF;
  IF NEW.status = 'published' THEN
    IF NOT v_publisher THEN
      RAISE EXCEPTION 'Publishing requires the publisher role' USING ERRCODE = '42501';
    END IF;
    IF app.current_user_id() IS NULL OR app.current_user_id() = OLD.submitted_by THEN
      RAISE EXCEPTION 'A rule set must be published by someone other than the person who submitted it' USING ERRCODE = '42501';
    END IF;
    NEW.published_by := app.current_user_id();
    NEW.published_at := now();
  END IF;
  IF NEW.status = 'withdrawn' THEN
    NEW.withdrawn_by := app.current_user_id();
    NEW.withdrawn_at := coalesce(NEW.withdrawn_at, now());
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION kb.guard_rule_set_insert() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF NEW.status <> 'draft' OR NEW.published_at IS NOT NULL OR NEW.submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'New rule sets must be created as drafts' USING ERRCODE = '55000';
  END IF;
  NEW.created_by := app.current_user_id();
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION kb.guard_rule_set_update(), kb.guard_rule_set_insert() FROM PUBLIC;

CREATE TRIGGER rule_sets_set_updated_at BEFORE UPDATE ON kb.rule_sets FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
CREATE TRIGGER rule_sets_guard BEFORE UPDATE ON kb.rule_sets FOR EACH ROW EXECUTE FUNCTION kb.guard_rule_set_update();
CREATE TRIGGER rule_sets_guard_insert BEFORE INSERT ON kb.rule_sets FOR EACH ROW EXECUTE FUNCTION kb.guard_rule_set_insert();
CREATE TRIGGER rule_sets_hash BEFORE INSERT OR UPDATE OF definition, definition_sha256 ON kb.rule_sets FOR EACH ROW EXECUTE FUNCTION kb.set_rule_set_hash();

-- The rule set of an instrument in effect on p_date, as known at p_known_at
-- (same bitemporal semantics as kb.version_as_at).
CREATE FUNCTION kb.rule_set_as_at(p_instrument_id uuid, p_date date, p_known_at timestamptz DEFAULT now())
RETURNS SETOF kb.rule_sets
LANGUAGE sql STABLE AS
$$
  SELECT r.*
    FROM kb.rule_sets r
   WHERE r.instrument_id = p_instrument_id
     AND r.published_at IS NOT NULL AND r.published_at <= p_known_at
     AND (r.withdrawn_at IS NULL OR r.withdrawn_at > p_known_at)
     AND r.effective_from <= p_date
     AND coalesce(
           CASE WHEN r.superseded_at IS NOT NULL AND r.superseded_at > p_known_at THEN NULL ELSE r.effective_to END,
           'infinity'::date) > p_date
   ORDER BY r.effective_from DESC
   LIMIT 1
$$;
REVOKE ALL ON FUNCTION kb.rule_set_as_at(uuid, date, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb.rule_set_as_at(uuid, date, timestamptz) TO awardwise_app;

ALTER TABLE kb.rule_sets ENABLE ROW LEVEL SECURITY;
CREATE POLICY rule_sets_read ON kb.rule_sets FOR SELECT TO awardwise_app
  USING (kb.is_public_version(status, published_at) OR (SELECT app.is_platform_admin()));
CREATE POLICY rule_sets_admin_insert ON kb.rule_sets FOR INSERT TO awardwise_app WITH CHECK ((SELECT app.is_platform_admin()));
CREATE POLICY rule_sets_admin_update ON kb.rule_sets FOR UPDATE TO awardwise_app
  USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT, INSERT, UPDATE ON kb.rule_sets TO awardwise_app;
