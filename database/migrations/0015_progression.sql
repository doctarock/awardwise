-- 0015_progression
-- Progression evidence reviews (Milestone 010, ADR-0021).
--
-- Progression structures are rule data (the `progression` section of a rule
-- set, ADR-0017) and eligibility is computed from them on request. What is
-- stored here is the employer's REVIEW of a requirement that time alone cannot
-- satisfy (a qualification, a competency): accepted, rejected or more needed,
-- by a signed-in person stamped by the database, optionally pointing at the
-- employee's shared evidence. Reviews are append-only; the latest counts.

CREATE SCHEMA progression;
REVOKE ALL ON SCHEMA progression FROM PUBLIC;
GRANT USAGE ON SCHEMA progression TO awardwise_app;

CREATE TABLE progression.reviews (
  organisation_id    uuid        NOT NULL REFERENCES tenancy.organisations (id),
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employment_id      uuid        NOT NULL,
  rule_set_id        uuid        NOT NULL REFERENCES kb.rule_sets (id),
  path_id            text        NOT NULL CHECK (path_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  requirement_id     text        NOT NULL CHECK (requirement_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  outcome            text        NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'needs_more')),
  note               text        CHECK (length(note) <= 4000),
  evidence_share_id  uuid,
  reviewed_by        uuid        NOT NULL REFERENCES identity.users (id),
  reviewed_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, id),
  CHECK (outcome = 'accepted' OR note IS NOT NULL),
  FOREIGN KEY (organisation_id, employment_id) REFERENCES workforce.employments (organisation_id, id),
  FOREIGN KEY (organisation_id, evidence_share_id) REFERENCES personal.evidence_shares (organisation_id, id)
);
CREATE INDEX reviews_employment_idx ON progression.reviews (organisation_id, employment_id, path_id, requirement_id, reviewed_at DESC);

-- A signed-in person; the reviewer and time are the database's; shared
-- evidence must be the employee's own, still effective, over a verified link.
CREATE FUNCTION progression.guard_review() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'A progression review needs a signed-in person' USING ERRCODE = '42501';
  END IF;
  NEW.reviewed_by := app.current_user_id();
  NEW.reviewed_at := now();
  IF NEW.evidence_share_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM personal.evidence_shares s
      JOIN workforce.employment_links l ON l.organisation_id = s.organisation_id AND l.id = s.link_id
      JOIN workforce.employments e ON e.organisation_id = l.organisation_id AND e.employee_record_id = l.employee_record_id
     WHERE s.organisation_id = NEW.organisation_id AND s.id = NEW.evidence_share_id AND s.revoked_at IS NULL
       AND l.status = 'verified' AND e.id = NEW.employment_id) THEN
    RAISE EXCEPTION 'The evidence must be an effective share from this employee over a verified link' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER reviews_guard BEFORE INSERT ON progression.reviews FOR EACH ROW EXECUTE FUNCTION progression.guard_review();
REVOKE ALL ON FUNCTION progression.guard_review() FROM PUBLIC;

ALTER TABLE progression.reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON progression.reviews TO awardwise_app
  USING (organisation_id = (SELECT app.current_organisation_id())) WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
-- The employee sees reviews of their own employment over a verified link.
CREATE POLICY reviews_linked_read ON progression.reviews FOR SELECT TO awardwise_app
  USING (EXISTS (SELECT 1 FROM workforce.employments e JOIN workforce.employment_links l
                   ON l.organisation_id = e.organisation_id AND l.employee_record_id = e.employee_record_id
                  WHERE e.organisation_id = reviews.organisation_id AND e.id = reviews.employment_id
                    AND l.user_id = (SELECT app.current_user_id()) AND l.status = 'verified'));
-- Append-only.
GRANT SELECT, INSERT (organisation_id, employment_id, rule_set_id, path_id, requirement_id, outcome, note, evidence_share_id) ON progression.reviews TO awardwise_app;
