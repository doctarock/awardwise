-- 0025_encrypted_payroll_uploads: payroll uploads encrypted at rest (ADR-0034).
--
-- The application encrypts each upload with AES-256-GCM under
-- DATA_ENCRYPTION_KEY, which lives outside the database, bound to its
-- organisation, sync run and position. A database copy or a backup alone
-- does not reveal pay data.
--
-- * body (plain) or body_ciphertext with key_id: exactly one. Plain rows are
--   what was stored before, or on a development server without a key;
--   production requires the key.
-- * For an encrypted row the database cannot read the bytes, so the
--   application supplies sha256 and byte_size of what was received, and
--   checks them against the decrypted bytes whenever it reads them.
-- * Rows still never change, with one exception: the schema owner (the
--   `platform-admin encrypt-stored-data` command) may replace a plain body,
--   or one under an older key, with ciphertext of the same bytes. The
--   application role has no UPDATE privilege on this table.

ALTER TABLE payroll.raw_payloads
  ALTER COLUMN body DROP NOT NULL,
  ADD COLUMN body_ciphertext bytea CHECK (octet_length(body_ciphertext) BETWEEN 29 AND 10485760 + 29),
  ADD COLUMN key_id text CHECK (key_id ~ '^[0-9a-f]{16}$'),
  ADD CONSTRAINT raw_payloads_one_body CHECK ((body IS NULL) <> (body_ciphertext IS NULL)),
  ADD CONSTRAINT raw_payloads_key CHECK ((body_ciphertext IS NULL) = (key_id IS NULL));

COMMENT ON COLUMN payroll.raw_payloads.body_ciphertext IS 'The upload, encrypted by the application (AES-256-GCM, DATA_ENCRYPTION_KEY, ADR-0034).';
COMMENT ON TABLE payroll.raw_payloads IS 'The exact bytes each sync run received (ADR-0028), encrypted by the application where a key is set (ADR-0034). Never changed, except to encrypt.';

CREATE OR REPLACE FUNCTION payroll.guard_raw_payload() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Only encrypting, or re-encrypting under a newer key: everything that
    -- describes the bytes stays as it was.
    IF NEW.body_ciphertext IS NULL OR NEW.body IS NOT NULL
       OR NEW.key_id IS NOT DISTINCT FROM OLD.key_id
       OR (NEW.organisation_id, NEW.id, NEW.sync_run_id, NEW.ordinal, NEW.source, NEW.media_type, NEW.byte_size, NEW.sha256, NEW.received_at)
          IS DISTINCT FROM (OLD.organisation_id, OLD.id, OLD.sync_run_id, OLD.ordinal, OLD.source, OLD.media_type, OLD.byte_size, OLD.sha256, OLD.received_at) THEN
      RAISE EXCEPTION 'A raw payload is preserved exactly as received and never changes' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payroll.sync_runs r WHERE r.organisation_id = NEW.organisation_id AND r.id = NEW.sync_run_id AND r.status = 'running') THEN
    RAISE EXCEPTION 'Payloads are recorded while their sync run is running' USING ERRCODE = '55000';
  END IF;
  IF NEW.body IS NOT NULL THEN
    NEW.byte_size := octet_length(NEW.body);
    NEW.sha256 := encode(sha256(NEW.body), 'hex');
  ELSIF NEW.byte_size IS NULL OR NEW.byte_size < 0 OR NEW.byte_size > 10485760
        OR octet_length(NEW.body_ciphertext) <> NEW.byte_size + 29 THEN
    -- AES-GCM adds exactly the 29-byte header, so the size can be checked.
    RAISE EXCEPTION 'An encrypted payload needs the size of what was received' USING ERRCODE = '22023';
  END IF;
  NEW.received_at := now();
  RETURN NEW;
END
$$;

GRANT INSERT (body_ciphertext, key_id, byte_size, sha256) ON payroll.raw_payloads TO awardwise_app;
