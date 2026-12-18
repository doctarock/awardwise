-- 0021: who may run the publishing functions (ADR-0030).
--
-- 0006 and 0017 hand two functions to awardwise_autopublish and then set who
-- may run them. When the schema owner is not a superuser, as in production,
-- it no longer owns them at that point, and PostgreSQL only warns: everyone
-- could run them and the worker could not. This sets the privileges as the
-- owning role, and fails if they are still wrong. Where the owner is a
-- superuser (development) nothing changes.

GRANT awardwise_autopublish TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
REVOKE ALL ON FUNCTION kb.auto_publish(uuid, boolean), kb.publish_generated_rule_set(uuid, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb.auto_publish(uuid, boolean), kb.publish_generated_rule_set(uuid, jsonb, jsonb) TO awardwise_ingest;
REVOKE awardwise_autopublish FROM CURRENT_USER;

DO $$
DECLARE
  f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY['kb.auto_publish(uuid, boolean)'::regprocedure, 'kb.publish_generated_rule_set(uuid, jsonb, jsonb)'::regprocedure] LOOP
    IF has_function_privilege('awardwise_app', f, 'EXECUTE') OR NOT has_function_privilege('awardwise_ingest', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'Only awardwise_ingest may execute %.', f;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = 'awardwise_autopublish'::regrole AND (set_option OR inherit_option)) THEN
    RAISE EXCEPTION 'No role may assume or inherit awardwise_autopublish.';
  END IF;
END
$$;
