-- Add consent metadata to existing MobiTech databases.
BEGIN;
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS personal_data_consent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS personal_data_consent_version VARCHAR(32);
COMMIT;
