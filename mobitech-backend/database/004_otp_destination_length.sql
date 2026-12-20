-- Expand OTP destination to fit account UUID + ":" + maximum email address.
BEGIN;
ALTER TABLE otp_challenges
  ALTER COLUMN destination TYPE VARCHAR(320);
COMMIT;
