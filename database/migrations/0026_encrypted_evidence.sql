-- 0026_encrypted_evidence: personal evidence files encrypted at rest (ADR-0034).
--
-- The application encrypts each evidence file with AES-256-GCM under
-- DATA_ENCRYPTION_KEY, bound to its owner and item, before it goes to
-- storage. A copy of the storage folder or a backup alone does not reveal
-- people's certificates and licences.
--
-- * key_id names the key; NULL for a plain file (stored before there was a
--   key, or on a development server without one; production requires it).
-- * sha256 and byte_size stay those of the file as uploaded, which the
--   application checks whenever it decrypts. stored_sha256 is the hash of
--   the object as stored, so backups can check files without the key.
-- * An encrypted file is stored under a name that ends in its key id
--   (evidence/<user>/<item>.<key id>). Encrypting or re-encrypting writes a
--   new object, switches the row to it, then deletes the old one: storage
--   never overwrites, and the row always names an object it can read.
-- * Only the storage columns may change, by the schema owner (the
--   `platform-admin encrypt-stored-data` command), and only to ciphertext
--   under a different key. The application role cannot update them.

ALTER TABLE personal.evidence_items
  ADD COLUMN key_id text CHECK (key_id ~ '^[0-9a-f]{16}$'),
  ADD COLUMN stored_sha256 text CHECK (stored_sha256 ~ '^[0-9a-f]{64}$'),
  DROP CONSTRAINT evidence_items_storage_key_check,
  ADD CONSTRAINT evidence_items_encrypted CHECK ((key_id IS NULL) = (stored_sha256 IS NULL)),
  ADD CONSTRAINT evidence_items_storage_key_check
    CHECK (storage_key = 'evidence/' || user_id::text || '/' || id::text || coalesce('.' || key_id, ''));

COMMENT ON COLUMN personal.evidence_items.key_id IS 'Key the stored file is encrypted under (ADR-0034); NULL for a plain file.';
COMMENT ON COLUMN personal.evidence_items.stored_sha256 IS 'SHA-256 of the object as stored (the ciphertext), for backups; sha256 is of the file as uploaded.';
COMMENT ON TABLE personal.evidence_items IS 'A person''s own evidence files, in object storage under a per-item key and encrypted by the application where a key is set (ADR-0034). Visible to an employer only through an active share.';

CREATE FUNCTION personal.guard_evidence_item() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF (NEW.id, NEW.user_id, NEW.filename, NEW.media_type, NEW.byte_size, NEW.sha256, NEW.uploaded_at)
     IS DISTINCT FROM (OLD.id, OLD.user_id, OLD.filename, OLD.media_type, OLD.byte_size, OLD.sha256, OLD.uploaded_at) THEN
    RAISE EXCEPTION 'An evidence file is kept exactly as uploaded' USING ERRCODE = '55000';
  END IF;
  -- The stored object may change only to ciphertext under a different key.
  IF (NEW.storage_key, NEW.key_id, NEW.stored_sha256) IS DISTINCT FROM (OLD.storage_key, OLD.key_id, OLD.stored_sha256)
     AND (NEW.key_id IS NULL OR NEW.key_id IS NOT DISTINCT FROM OLD.key_id) THEN
    RAISE EXCEPTION 'An evidence file can only be encrypted, or re-encrypted under another key' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION personal.guard_evidence_item() FROM PUBLIC;
CREATE TRIGGER evidence_items_guard BEFORE UPDATE ON personal.evidence_items FOR EACH ROW EXECUTE FUNCTION personal.guard_evidence_item();

GRANT INSERT (key_id, stored_sha256) ON personal.evidence_items TO awardwise_app;
