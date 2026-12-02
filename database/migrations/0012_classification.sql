-- 0012_classification
-- Classification requests, AI suggestions and human decisions (Milestone 008, ADR-0018).
--
-- An employer asks which classification fits an employment. The request
-- stores the structured facts and the candidate assessment (a snapshot from
-- the rules in effect: rule set and knowledgebase version are pinned).
-- Optional AI suggestions are stored apart, labelled, and can never decide.
-- Decisions are made only by a signed-in person (decided_by is set by the
-- database from the session and cannot be empty), are append-only, and keep
-- a snapshot of what the decider saw. Nothing is ever confirmed automatically.

CREATE SCHEMA classification;
GRANT USAGE ON SCHEMA classification TO awardwise_app;

INSERT INTO tenancy.permissions (key, description) VALUES
  ('classification.read',   'View classification requests, candidates, suggestions and decisions'),
  ('classification.manage', 'Request classifications and confirm, reject or ask for evidence');
INSERT INTO tenancy.role_permissions (role_key, permission_key) VALUES
  ('owner', 'classification.read'), ('owner', 'classification.manage'),
  ('admin', 'classification.read'), ('admin', 'classification.manage'),
  ('hr_manager', 'classification.read'), ('hr_manager', 'classification.manage'),
  ('payroll_officer', 'classification.read'),
  ('auditor', 'classification.read');

CREATE TABLE classification.requests (
  organisation_id  uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employment_id    uuid        NOT NULL,
  instrument_id    uuid        NOT NULL REFERENCES kb.instruments (id),
  as_at            date        NOT NULL,
  rule_set_id      uuid        NOT NULL REFERENCES kb.rule_sets (id),
  kb_version_id    uuid        NOT NULL REFERENCES kb.instrument_versions (id),
  facts            jsonb       NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
  assessment       jsonb       NOT NULL CHECK (jsonb_typeof(assessment) = 'object'),
  note             text        CHECK (length(note) <= 2000),
  status           text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'rejected', 'withdrawn')),
  created_by       uuid        REFERENCES identity.users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  closed_at        timestamptz,
  UNIQUE (organisation_id, id),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  FOREIGN KEY (organisation_id, employment_id) REFERENCES workforce.employments (organisation_id, id)
);
CREATE INDEX classification_requests_employment_idx ON classification.requests (organisation_id, employment_id, created_at DESC);

-- AI suggestions: labelled, schema-validated by the application before
-- insert, and never linked to a decision.
CREATE TABLE classification.ai_suggestions (
  organisation_id     uuid        NOT NULL,
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id          uuid        NOT NULL,
  label               text        NOT NULL DEFAULT 'ai_suggestion' CHECK (label = 'ai_suggestion'),
  provider            text        NOT NULL CHECK (length(provider) BETWEEN 1 AND 100),
  model               text        NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  classification_key  text        NOT NULL,
  rationale           text        NOT NULL CHECK (length(rationale) BETWEEN 1 AND 2000),
  cited_clauses       text[]      NOT NULL,
  requested_by        uuid        REFERENCES identity.users (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, request_id) REFERENCES classification.requests (organisation_id, id)
);
COMMENT ON TABLE classification.ai_suggestions IS 'AI output, labelled. Never a decision: decisions reference no suggestion and need a signed-in person (ADR-0018).';

CREATE TABLE classification.decisions (
  organisation_id     uuid        NOT NULL,
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id          uuid        NOT NULL,
  outcome             text        NOT NULL CHECK (outcome IN ('confirmed', 'rejected', 'needs_evidence')),
  classification_key  text,
  effective_from      date,
  reason              text        CHECK (length(reason) <= 2000),
  snapshot            jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(snapshot) = 'object'),
  decided_by          uuid        NOT NULL REFERENCES identity.users (id),
  decided_at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome = 'confirmed') = (classification_key IS NOT NULL)),
  CHECK ((outcome = 'confirmed') = (effective_from IS NOT NULL)),
  CHECK (outcome = 'confirmed' OR reason IS NOT NULL),
  UNIQUE (organisation_id, id),
  FOREIGN KEY (organisation_id, request_id) REFERENCES classification.requests (organisation_id, id)
);
CREATE INDEX classification_decisions_request_idx ON classification.decisions (organisation_id, request_id, decided_at);

-- Requests: created open by a person; only the decision guard closes them.
CREATE FUNCTION classification.guard_request() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF app.current_user_id() IS NULL THEN
      RAISE EXCEPTION 'A classification request needs a signed-in person' USING ERRCODE = '42501';
    END IF;
    IF NEW.status <> 'open' OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'New classification requests are open' USING ERRCODE = '55000';
    END IF;
    NEW.created_by := app.current_user_id();
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  -- UPDATE: only status/closed_at change, from open to withdrawn (by a person)
  -- or to confirmed/rejected (by the decision guard, inside the same statement chain).
  IF (to_jsonb(NEW) - 'status' - 'closed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'closed_at') THEN
    RAISE EXCEPTION 'The facts and assessment of a classification request cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'open' THEN
    RAISE EXCEPTION 'The classification request is closed' USING ERRCODE = '55000';
  END IF;
  IF NEW.status = 'open' THEN
    RETURN NEW;
  END IF;
  IF NEW.status IN ('confirmed', 'rejected') AND coalesce(current_setting('classification.deciding', true), '') <> NEW.id::text THEN
    RAISE EXCEPTION 'A request is confirmed or rejected only by recording a decision' USING ERRCODE = '42501';
  END IF;
  NEW.closed_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER requests_guard BEFORE INSERT OR UPDATE ON classification.requests FOR EACH ROW EXECUTE FUNCTION classification.guard_request();

-- Decisions: a signed-in person, an open request, a candidate classification.
-- Recording a decision closes the request when it confirms or rejects.
CREATE FUNCTION classification.guard_decision() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE
  v_request classification.requests%ROWTYPE;
  v_candidate jsonb;
BEGIN
  IF app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'A classification decision needs a signed-in person' USING ERRCODE = '42501';
  END IF;
  NEW.decided_by := app.current_user_id();
  NEW.decided_at := now();
  SELECT * INTO v_request FROM classification.requests
   WHERE organisation_id = NEW.organisation_id AND id = NEW.request_id FOR UPDATE;
  IF NOT FOUND OR v_request.status <> 'open' THEN
    RAISE EXCEPTION 'Decisions can be recorded only on an open request' USING ERRCODE = '55000';
  END IF;
  IF NEW.outcome = 'confirmed' THEN
    SELECT c INTO v_candidate FROM jsonb_array_elements(v_request.assessment -> 'candidates') c
     WHERE c ->> 'classificationKey' = NEW.classification_key;
    IF v_candidate IS NULL THEN
      RAISE EXCEPTION 'Only a classification that was assessed can be confirmed' USING ERRCODE = '23514';
    END IF;
    IF v_candidate ->> 'outcome' <> 'meets' AND NEW.reason IS NULL THEN
      RAISE EXCEPTION 'Confirming a classification whose criteria are not all met needs a reason' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.snapshot := jsonb_build_object('facts', v_request.facts, 'assessment', v_request.assessment);
  IF NEW.outcome IN ('confirmed', 'rejected') THEN
    PERFORM set_config('classification.deciding', v_request.id::text, true);
    UPDATE classification.requests SET status = NEW.outcome WHERE organisation_id = NEW.organisation_id AND id = NEW.request_id;
    PERFORM set_config('classification.deciding', '', true);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER decisions_guard BEFORE INSERT ON classification.decisions FOR EACH ROW EXECUTE FUNCTION classification.guard_decision();

CREATE FUNCTION classification.guard_suggestion() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'AI suggestions are requested by a signed-in person' USING ERRCODE = '42501';
  END IF;
  NEW.requested_by := app.current_user_id();
  NEW.created_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER ai_suggestions_guard BEFORE INSERT ON classification.ai_suggestions FOR EACH ROW EXECUTE FUNCTION classification.guard_suggestion();
REVOKE ALL ON FUNCTION classification.guard_request(), classification.guard_decision(), classification.guard_suggestion() FROM PUBLIC;

ALTER TABLE classification.requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE classification.ai_suggestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE classification.decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON classification.requests TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY tenant_isolation ON classification.ai_suggestions TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
CREATE POLICY tenant_isolation ON classification.decisions TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));

-- Append-only decisions and suggestions; requests change only status.
GRANT SELECT, INSERT ON classification.requests, classification.ai_suggestions, classification.decisions TO awardwise_app;
GRANT UPDATE (status) ON classification.requests TO awardwise_app;
