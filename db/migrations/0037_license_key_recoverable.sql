-- 0037: recoverable licence key (Boss 2026-12-18). New/regenerated keys
-- are stored AES-256-GCM encrypted (ENCRYPTION_KEY_V1, AAD license_key:<id>)
-- beside the HMAC verifier so an admin can reveal/copy the current key.
-- Existing rows stay NULL: hashed-only keys cannot be backfilled or
-- recovered; one regenerate makes such a licence copyable thereafter.
-- Backup dump redacts *_ciphertext columns, so restored licences need
-- a regenerate before copy works again. Never store plaintext here.
ALTER TABLE "licenses" ADD COLUMN IF NOT EXISTS "license_key_ciphertext" text;
ALTER TABLE "licenses" ADD COLUMN IF NOT EXISTS "license_key_regenerated_at" timestamptz;
ALTER TABLE "licenses" ADD COLUMN IF NOT EXISTS "license_key_last_revealed_at" timestamptz;
