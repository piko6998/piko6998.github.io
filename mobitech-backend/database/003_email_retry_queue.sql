-- Add durable claim state for retryable email notifications.
BEGIN;
ALTER TABLE email_notifications
  DROP CONSTRAINT IF EXISTS email_notifications_status_check;
ALTER TABLE email_notifications
  ADD CONSTRAINT email_notifications_status_check
  CHECK (status IN ('pending', 'processing', 'sent', 'failed'));
ALTER TABLE email_notifications
  ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS email_notifications_retry_idx
  ON email_notifications (status, created_at)
  WHERE status IN ('pending', 'failed', 'processing');
COMMIT;
