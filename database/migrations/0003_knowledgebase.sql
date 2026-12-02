-- 0003_knowledgebase
-- Legal knowledgebase: source registry, immutable source documents, instruments,
-- effective-dated instrument versions, clauses, definitions, cross-references,
-- classifications and pay components. Plus platform administrators.
--
-- Guarantees enforced in the database (not only in application code):
--   * Source documents are append-only (no UPDATE/DELETE privilege).
--   * Version content (clauses, classifications, pay components, …) can only be
--     changed while the version is a draft.
--   * Published versions are immutable except for the supersession/withdrawal
--     transition fields, and withdrawal is terminal.
--   * Publication requires a publisher role and a different person from the
--     one who submitted the version for review ("four eyes").
--   * Published versions of one instrument never overlap in effective dates.
--   * Every classification and pay component cites a clause of its own version.
--   * Drafts are visible only to platform administrators.

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE SCHEMA kb;
REVOKE ALL ON SCHEMA kb FROM PUBLIC;
GRANT USAGE ON SCHEMA kb TO awardwise_app;

-- ---------------------------------------------------------------------------
-- Platform administrators (AwardWise staff). Granted only via the owner-run CLI.
-- ---------------------------------------------------------------------------
CREATE TABLE identity.platform_admins (
  user_id     uuid        PRIMARY KEY REFERENCES identity.users (id),
  role        text        NOT NULL CHECK (role IN ('kb_editor', 'kb_publisher', 'platform_admin')),
  granted_by  uuid        REFERENCES identity.users (id),
  granted_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);
ALTER TABLE identity.platform_admins ENABLE ROW LEVEL SECURITY;
CREATE POLICY platform_admins_self_read ON identity.platform_admins FOR SELECT TO awardwise_app
  USING (user_id = (SELECT app.current_user_id()));
GRANT SELECT ON identity.platform_admins TO awardwise_app;

-- Invoker functions: they read only the caller's own row (allowed by the policy above).
CREATE FUNCTION app.current_platform_role() RETURNS text
LANGUAGE sql STABLE AS
$$ SELECT pa.role FROM identity.platform_admins pa WHERE pa.user_id = app.current_user_id() AND pa.revoked_at IS NULL $$;

CREATE FUNCTION app.is_platform_admin() RETURNS boolean
LANGUAGE sql STABLE AS
$$ SELECT app.current_platform_role() IS NOT NULL $$;

REVOKE ALL ON FUNCTION app.current_platform_role(), app.is_platform_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.current_platform_role(), app.is_platform_admin() TO awardwise_app;

-- Platform admins may read platform-level (non-organisation) audit events.
CREATE POLICY events_platform_read ON audit.events FOR SELECT TO awardwise_app
  USING (organisation_id IS NULL AND (SELECT app.is_platform_admin()));

-- ---------------------------------------------------------------------------
-- Sources and source documents
-- ---------------------------------------------------------------------------
CREATE TABLE kb.sources (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  key                text        NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
  name               text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  authority          text        NOT NULL CHECK (length(authority) BETWEEN 1 AND 200),
  kind               text        NOT NULL CHECK (kind IN ('api', 'website', 'document', 'manual')),
  base_url           text        CHECK (base_url ~ '^https?://'),
  licence            text        CHECK (length(licence) <= 500),
  terms_url          text        CHECK (terms_url ~ '^https?://'),
  terms_reviewed_on  date,
  attribution        text        CHECK (length(attribution) <= 1000),
  is_synthetic       boolean     NOT NULL DEFAULT false,
  notes              text        CHECK (length(notes) <= 5000),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER sources_set_updated_at BEFORE UPDATE ON kb.sources FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
COMMENT ON COLUMN kb.sources.is_synthetic IS 'Synthetic development fixtures. Never shown to users when KB_ALLOW_SYNTHETIC=false (required in production).';

CREATE TABLE kb.source_documents (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id           uuid        NOT NULL REFERENCES kb.sources (id),
  source_uri          text        CHECK (source_uri ~ '^https?://'),
  title               text        CHECK (length(title) <= 500),
  filename            text        CHECK (length(filename) <= 255),
  media_type          text        NOT NULL CHECK (length(media_type) <= 255),
  byte_size           bigint      NOT NULL CHECK (byte_size >= 0),
  sha256              text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key         text        NOT NULL CHECK (length(storage_key) <= 500),
  retrieval_method    text        NOT NULL CHECK (retrieval_method IN ('upload', 'http', 'api')),
  retrieved_at        timestamptz NOT NULL DEFAULT now(),
  http_etag           text        CHECK (length(http_etag) <= 500),
  http_last_modified  text        CHECK (length(http_last_modified) <= 100),
  published_on        date,
  metadata            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_by          uuid        REFERENCES identity.users (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, sha256)
);
COMMENT ON TABLE kb.source_documents IS 'Preserved original source files (content-addressed in object storage). Append-only: never updated or deleted.';

-- ---------------------------------------------------------------------------
-- Instruments and versions
-- ---------------------------------------------------------------------------
CREATE TABLE kb.instruments (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  instrument_type  text        NOT NULL CHECK (instrument_type IN (
                     'modern_award', 'enterprise_agreement', 'legislation', 'regulation',
                     'determination', 'guidance', 'other_instrument')),
  code             text        NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'),
  title            text        NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  authority        text        NOT NULL CHECK (length(authority) BETWEEN 1 AND 200),
  source_id        uuid        NOT NULL REFERENCES kb.sources (id),
  external_ids     jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(external_ids) = 'object'),
  status           text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (instrument_type, code)
);
CREATE TRIGGER instruments_set_updated_at BEFORE UPDATE ON kb.instruments FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
COMMENT ON TABLE kb.instruments IS 'Stable identity of an industrial instrument. Legal content lives in versions.';

CREATE TABLE kb.instrument_versions (
  id                        uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  instrument_id             uuid        NOT NULL REFERENCES kb.instruments (id),
  version_label             text        NOT NULL CHECK (length(version_label) BETWEEN 1 AND 200),
  title                     text        NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  published_on              date,
  commenced_on              date,
  effective_from            date        NOT NULL,
  effective_to              date,
  commencement_basis        text        NOT NULL DEFAULT 'on_date'
                                        CHECK (commencement_basis IN ('on_date', 'first_full_pay_period_on_or_after')),
  status                    text        NOT NULL DEFAULT 'draft'
                                        CHECK (status IN ('draft', 'in_review', 'published', 'superseded', 'withdrawn')),
  source_document_id        uuid        NOT NULL REFERENCES kb.source_documents (id),
  supersedes_version_id     uuid        REFERENCES kb.instrument_versions (id),
  superseded_by_version_id  uuid        REFERENCES kb.instrument_versions (id),
  change_summary            text        CHECK (length(change_summary) <= 5000),
  provenance                jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provenance) = 'object'),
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
  -- Published (and superseded) versions of an instrument never overlap.
  CONSTRAINT instrument_versions_no_overlap EXCLUDE USING gist (
    instrument_id WITH =, daterange(effective_from, effective_to, '[)') WITH &&
  ) WHERE (status IN ('published', 'superseded'))
);
CREATE INDEX instrument_versions_instrument_idx ON kb.instrument_versions (instrument_id, effective_from);
CREATE TRIGGER instrument_versions_set_updated_at BEFORE UPDATE ON kb.instrument_versions FOR EACH ROW EXECUTE FUNCTION platform.set_updated_at();
COMMENT ON COLUMN kb.instrument_versions.effective_to IS 'Exclusive end date. NULL = open-ended.';
COMMENT ON COLUMN kb.instrument_versions.commencement_basis IS 'How effective_from applies: on the date, or from the first full pay period starting on or after it (resolved per employee by the rules engine).';

-- Lifecycle guard for versions.
CREATE FUNCTION kb.guard_version_update() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE
  v_changed text[];
  v_allowed text[];
BEGIN
  SELECT array_agg(n.key ORDER BY n.key) INTO v_changed
    FROM jsonb_each(to_jsonb(NEW)) n
   WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key AND n.key <> 'updated_at';
  IF v_changed IS NULL THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'withdrawn' THEN
    RAISE EXCEPTION 'A withdrawn version cannot be changed' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('published', 'superseded') THEN
    IF NEW.status = 'superseded' AND OLD.status = 'published' THEN
      v_allowed := ARRAY['status', 'effective_to', 'superseded_at', 'superseded_by_version_id'];
      IF app.current_platform_role() NOT IN ('kb_publisher', 'platform_admin') THEN
        RAISE EXCEPTION 'Superseding a published version requires the publisher role' USING ERRCODE = '42501';
      END IF;
      IF OLD.effective_to IS NOT NULL AND NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN
        RAISE EXCEPTION 'The end date of a published version cannot be changed once set' USING ERRCODE = '55000';
      END IF;
    ELSIF NEW.status = 'withdrawn' THEN
      v_allowed := ARRAY['status', 'withdrawn_at', 'withdrawn_by', 'withdrawn_reason'];
      IF app.current_platform_role() NOT IN ('kb_publisher', 'platform_admin') THEN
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
    IF app.current_platform_role() NOT IN ('kb_publisher', 'platform_admin') THEN
      RAISE EXCEPTION 'Publishing requires the publisher role' USING ERRCODE = '42501';
    END IF;
    IF app.current_user_id() IS NULL OR app.current_user_id() = OLD.submitted_by THEN
      RAISE EXCEPTION 'A version must be published by someone other than the person who submitted it' USING ERRCODE = '42501';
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
CREATE TRIGGER instrument_versions_guard BEFORE UPDATE ON kb.instrument_versions FOR EACH ROW EXECUTE FUNCTION kb.guard_version_update();

-- New versions always start as drafts.
CREATE FUNCTION kb.guard_version_insert() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF NEW.status <> 'draft' OR NEW.published_at IS NOT NULL OR NEW.submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'New versions must be created as drafts' USING ERRCODE = '55000';
  END IF;
  NEW.created_by := app.current_user_id();
  RETURN NEW;
END
$$;
CREATE TRIGGER instrument_versions_guard_insert BEFORE INSERT ON kb.instrument_versions FOR EACH ROW EXECUTE FUNCTION kb.guard_version_insert();

-- ---------------------------------------------------------------------------
-- Version content
-- ---------------------------------------------------------------------------
CREATE TABLE kb.clauses (
  instrument_version_id  uuid    NOT NULL REFERENCES kb.instrument_versions (id),
  id                     uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
  clause_key             text    NOT NULL CHECK (clause_key ~ '^[A-Za-z0-9][A-Za-z0-9.()_-]{0,63}$'),
  parent_key             text,
  ordinal                integer NOT NULL CHECK (ordinal >= 0),
  heading                text    CHECK (length(heading) <= 500),
  body                   text    CHECK (length(body) <= 200000),
  text_status            text    NOT NULL DEFAULT 'verbatim' CHECK (text_status IN ('verbatim', 'not_captured')),
  source_location        text    CHECK (length(source_location) <= 200),
  content_hash           text    NOT NULL DEFAULT '',
  UNIQUE (instrument_version_id, clause_key),
  CHECK ((text_status = 'verbatim') = (body IS NOT NULL)),
  FOREIGN KEY (instrument_version_id, parent_key) REFERENCES kb.clauses (instrument_version_id, clause_key) DEFERRABLE INITIALLY DEFERRED
);
COMMENT ON COLUMN kb.clauses.clause_key IS 'Clause number as cited in the instrument (e.g. 14.2, B.1.3). Stable across versions for comparison.';
COMMENT ON COLUMN kb.clauses.text_status IS 'not_captured: the clause is cited (e.g. by structured pay data) but its text has not been extracted yet.';

CREATE FUNCTION kb.set_clause_hash() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  NEW.content_hash := encode(sha256(convert_to(coalesce(NEW.heading, '') || chr(10) || coalesce(NEW.body, ''), 'UTF8')), 'hex');
  RETURN NEW;
END
$$;
CREATE TRIGGER clauses_hash BEFORE INSERT OR UPDATE ON kb.clauses FOR EACH ROW EXECUTE FUNCTION kb.set_clause_hash();

CREATE TABLE kb.definitions (
  instrument_version_id  uuid NOT NULL REFERENCES kb.instrument_versions (id),
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  term                   text NOT NULL CHECK (length(term) BETWEEN 1 AND 200),
  definition             text NOT NULL CHECK (length(definition) <= 20000),
  clause_key             text NOT NULL,
  UNIQUE (instrument_version_id, term),
  FOREIGN KEY (instrument_version_id, clause_key) REFERENCES kb.clauses (instrument_version_id, clause_key) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE kb.cross_references (
  instrument_version_id  uuid NOT NULL REFERENCES kb.instrument_versions (id),
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_clause_key        text NOT NULL,
  to_clause_key          text,
  to_instrument_id       uuid REFERENCES kb.instruments (id),
  reference_text         text NOT NULL CHECK (length(reference_text) BETWEEN 1 AND 1000),
  FOREIGN KEY (instrument_version_id, from_clause_key) REFERENCES kb.clauses (instrument_version_id, clause_key) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (instrument_version_id, to_clause_key) REFERENCES kb.clauses (instrument_version_id, clause_key) DEFERRABLE INITIALLY DEFERRED
);
COMMENT ON COLUMN kb.cross_references.to_clause_key IS 'Target clause in the same version; NULL when the reference points to another instrument or is unresolved.';

CREATE TABLE kb.classifications (
  instrument_version_id  uuid    NOT NULL REFERENCES kb.instrument_versions (id),
  id                     uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
  classification_key     text    NOT NULL CHECK (classification_key ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
  title                  text    NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  stream                 text    CHECK (length(stream) <= 200),
  level_ordinal          integer CHECK (level_ordinal >= 0),
  description            text    CHECK (length(description) <= 20000),
  clause_key             text    NOT NULL,
  external_ids           jsonb   NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(external_ids) = 'object'),
  UNIQUE (instrument_version_id, classification_key),
  FOREIGN KEY (instrument_version_id, clause_key) REFERENCES kb.clauses (instrument_version_id, clause_key) DEFERRABLE INITIALLY DEFERRED
);
COMMENT ON COLUMN kb.classifications.classification_key IS 'Stable key across versions (e.g. level-1) so changes can be compared.';

CREATE TABLE kb.pay_components (
  instrument_version_id  uuid          NOT NULL REFERENCES kb.instrument_versions (id),
  id                     uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  component_key          text          NOT NULL CHECK (component_key ~ '^[a-z0-9][a-z0-9._:-]{0,149}$'),
  kind                   text          NOT NULL CHECK (kind IN ('minimum_rate', 'wage_allowance', 'expense_allowance', 'penalty', 'loading', 'overtime')),
  name                   text          NOT NULL CHECK (length(name) BETWEEN 1 AND 300),
  classification_key     text,
  employment_types       text[]        CHECK (employment_types <@ ARRAY['full_time', 'part_time', 'casual']::text[] AND cardinality(employment_types) > 0),
  rate_basis             text          NOT NULL CHECK (rate_basis IN (
                                         'per_hour', 'per_week', 'per_year', 'per_day', 'per_shift',
                                         'per_occasion', 'per_km', 'percentage_of_rate')),
  amount                 numeric(14,4) CHECK (amount >= 0),
  percentage             numeric(8,4)  CHECK (percentage >= 0),
  conditions             jsonb         NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(conditions) = 'object'),
  conditions_text        text          CHECK (length(conditions_text) <= 5000),
  effective_from         date,
  effective_to           date,
  clause_key             text          NOT NULL,
  source_document_id     uuid          REFERENCES kb.source_documents (id),
  external_ids           jsonb         NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(external_ids) = 'object'),
  CHECK ((amount IS NULL) <> (percentage IS NULL)),
  CHECK ((rate_basis = 'percentage_of_rate') = (percentage IS NOT NULL)),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to > effective_from),
  FOREIGN KEY (instrument_version_id, clause_key) REFERENCES kb.clauses (instrument_version_id, clause_key) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (instrument_version_id, classification_key) REFERENCES kb.classifications (instrument_version_id, classification_key) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX pay_components_key_uq ON kb.pay_components (instrument_version_id, component_key, coalesce(effective_from, '-infinity'::date));
COMMENT ON COLUMN kb.pay_components.percentage IS 'Percentage of the applicable base rate, e.g. 125.0000 = 125%.';
COMMENT ON COLUMN kb.pay_components.effective_from IS 'Optional sub-range within the version (phased changes). NULL = the whole version period.';
COMMENT ON COLUMN kb.pay_components.conditions IS 'Structured applicability (interpreted by the rules engine). conditions_text keeps the source wording.';

-- Content may change only while its version is a draft.
CREATE FUNCTION kb.guard_version_content() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE
  v_status text;
  v_version uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.instrument_version_id ELSE NEW.instrument_version_id END;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.instrument_version_id <> OLD.instrument_version_id THEN
    RAISE EXCEPTION 'Content cannot be moved between versions' USING ERRCODE = '55000';
  END IF;
  SELECT status INTO v_status FROM kb.instrument_versions WHERE id = v_version;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'Knowledgebase content can only be changed while its version is a draft (version is %)', coalesce(v_status, 'missing') USING ERRCODE = '55000';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER clauses_guard BEFORE INSERT OR UPDATE OR DELETE ON kb.clauses FOR EACH ROW EXECUTE FUNCTION kb.guard_version_content();
CREATE TRIGGER definitions_guard BEFORE INSERT OR UPDATE OR DELETE ON kb.definitions FOR EACH ROW EXECUTE FUNCTION kb.guard_version_content();
CREATE TRIGGER cross_references_guard BEFORE INSERT OR UPDATE OR DELETE ON kb.cross_references FOR EACH ROW EXECUTE FUNCTION kb.guard_version_content();
CREATE TRIGGER classifications_guard BEFORE INSERT OR UPDATE OR DELETE ON kb.classifications FOR EACH ROW EXECUTE FUNCTION kb.guard_version_content();
CREATE TRIGGER pay_components_guard BEFORE INSERT OR UPDATE OR DELETE ON kb.pay_components FOR EACH ROW EXECUTE FUNCTION kb.guard_version_content();

-- ---------------------------------------------------------------------------
-- Effective-date queries
-- ---------------------------------------------------------------------------

-- The version of an instrument in effect on p_date, as AwardWise knew it at
-- p_known_at (default: now). Supersessions and withdrawals recorded after
-- p_known_at are ignored, so past answers can be reproduced exactly.
CREATE FUNCTION kb.version_as_at(p_instrument_id uuid, p_date date, p_known_at timestamptz DEFAULT now())
RETURNS SETOF kb.instrument_versions
LANGUAGE sql STABLE AS
$$
  SELECT v.*
    FROM kb.instrument_versions v
   WHERE v.instrument_id = p_instrument_id
     AND v.published_at IS NOT NULL AND v.published_at <= p_known_at
     AND (v.withdrawn_at IS NULL OR v.withdrawn_at > p_known_at)
     AND v.effective_from <= p_date
     AND coalesce(
           CASE WHEN v.superseded_at IS NOT NULL AND v.superseded_at > p_known_at THEN NULL ELSE v.effective_to END,
           'infinity'::date) > p_date
   ORDER BY v.effective_from DESC
   LIMIT 1
$$;

-- Pay components in effect on p_date (respecting component sub-ranges).
CREATE FUNCTION kb.pay_components_as_at(p_instrument_id uuid, p_date date, p_known_at timestamptz DEFAULT now())
RETURNS SETOF kb.pay_components
LANGUAGE sql STABLE AS
$$
  SELECT pc.*
    FROM kb.version_as_at(p_instrument_id, p_date, p_known_at) v
    JOIN kb.pay_components pc ON pc.instrument_version_id = v.id
   WHERE (pc.effective_from IS NULL OR pc.effective_from <= p_date)
     AND (pc.effective_to IS NULL OR pc.effective_to > p_date)
$$;

REVOKE ALL ON FUNCTION kb.version_as_at(uuid, date, timestamptz), kb.pay_components_as_at(uuid, date, timestamptz),
  kb.guard_version_update(), kb.guard_version_insert(), kb.guard_version_content(), kb.set_clause_hash() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb.version_as_at(uuid, date, timestamptz), kb.pay_components_as_at(uuid, date, timestamptz) TO awardwise_app;

-- ---------------------------------------------------------------------------
-- Row Level Security and grants
-- ---------------------------------------------------------------------------
-- Published legal information is readable by every authenticated user.
-- Drafts and unpublished material are visible only to platform administrators.
-- All writes require a platform administrator; finer permissions are enforced by
-- the API and, for publication, by the version guard trigger.

ALTER TABLE kb.sources ENABLE ROW LEVEL SECURITY;
CREATE POLICY sources_read ON kb.sources FOR SELECT TO awardwise_app USING (true);
CREATE POLICY sources_admin_write ON kb.sources FOR INSERT TO awardwise_app WITH CHECK ((SELECT app.is_platform_admin()));
CREATE POLICY sources_admin_update ON kb.sources FOR UPDATE TO awardwise_app USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT, INSERT, UPDATE ON kb.sources TO awardwise_app;

-- Helper predicate: is this version visible to everyone?
CREATE FUNCTION kb.is_public_version(p_status text, p_published_at timestamptz) RETURNS boolean
LANGUAGE sql IMMUTABLE AS
$$ SELECT p_published_at IS NOT NULL AND p_status IN ('published', 'superseded', 'withdrawn') $$;
REVOKE ALL ON FUNCTION kb.is_public_version(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb.is_public_version(text, timestamptz) TO awardwise_app;

ALTER TABLE kb.instrument_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY versions_read ON kb.instrument_versions FOR SELECT TO awardwise_app
  USING (kb.is_public_version(status, published_at) OR (SELECT app.is_platform_admin()));
CREATE POLICY versions_admin_insert ON kb.instrument_versions FOR INSERT TO awardwise_app WITH CHECK ((SELECT app.is_platform_admin()));
CREATE POLICY versions_admin_update ON kb.instrument_versions FOR UPDATE TO awardwise_app
  USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT, INSERT, UPDATE ON kb.instrument_versions TO awardwise_app;

ALTER TABLE kb.instruments ENABLE ROW LEVEL SECURITY;
CREATE POLICY instruments_read ON kb.instruments FOR SELECT TO awardwise_app
  USING ((SELECT app.is_platform_admin()) OR EXISTS (
    SELECT 1 FROM kb.instrument_versions v WHERE v.instrument_id = instruments.id AND kb.is_public_version(v.status, v.published_at)));
CREATE POLICY instruments_admin_insert ON kb.instruments FOR INSERT TO awardwise_app WITH CHECK ((SELECT app.is_platform_admin()));
CREATE POLICY instruments_admin_update ON kb.instruments FOR UPDATE TO awardwise_app
  USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT, INSERT, UPDATE ON kb.instruments TO awardwise_app;

ALTER TABLE kb.source_documents ENABLE ROW LEVEL SECURITY;
CREATE POLICY source_documents_read ON kb.source_documents FOR SELECT TO awardwise_app
  USING ((SELECT app.is_platform_admin())
      OR EXISTS (SELECT 1 FROM kb.instrument_versions v
                  WHERE v.source_document_id = source_documents.id AND kb.is_public_version(v.status, v.published_at))
      OR EXISTS (SELECT 1 FROM kb.pay_components pc JOIN kb.instrument_versions v ON v.id = pc.instrument_version_id
                  WHERE pc.source_document_id = source_documents.id AND kb.is_public_version(v.status, v.published_at)));
CREATE POLICY source_documents_admin_insert ON kb.source_documents FOR INSERT TO awardwise_app WITH CHECK ((SELECT app.is_platform_admin()));
GRANT SELECT, INSERT ON kb.source_documents TO awardwise_app;

-- Content tables share one shape of policy.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clauses', 'definitions', 'cross_references', 'classifications', 'pay_components'] LOOP
    EXECUTE format('ALTER TABLE kb.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY content_read ON kb.%I FOR SELECT TO awardwise_app
      USING ((SELECT app.is_platform_admin()) OR EXISTS (
        SELECT 1 FROM kb.instrument_versions v
         WHERE v.id = %I.instrument_version_id AND kb.is_public_version(v.status, v.published_at)))$p$, t, t);
    EXECUTE format($p$CREATE POLICY content_admin_write ON kb.%I TO awardwise_app
      USING ((SELECT app.is_platform_admin())) WITH CHECK ((SELECT app.is_platform_admin()))$p$, t);
    -- DELETE is needed to replace draft content; the guard trigger blocks it for any non-draft version.
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON kb.%I TO awardwise_app', t);
  END LOOP;
END
$$;
