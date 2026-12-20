-- MobiTech initial database schema
-- PostgreSQL 14+
-- This database is private: connect to it from the backend only, never from browser JavaScript.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE account_role AS ENUM ('customer', 'technician', 'admin');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE request_status AS ENUM (
    'new',
    'in_review',
    'waiting_for_customer',
    'estimated',
    'accepted',
    'in_repair',
    'completed',
    'cancelled'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE otp_purpose AS ENUM ('phone_sign_in', 'email_add');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164 VARCHAR(16) NOT NULL UNIQUE
    CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  full_name VARCHAR(80) NOT NULL
    CHECK (length(trim(full_name)) BETWEEN 2 AND 80),
  email VARCHAR(254) UNIQUE,
  email_verified_at TIMESTAMPTZ,
  personal_data_consent_at TIMESTAMPTZ,
  personal_data_consent_version VARCHAR(32),
  role account_role NOT NULL DEFAULT 'customer',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at TIMESTAMPTZ,
  CHECK (email IS NOT NULL OR email_verified_at IS NULL)
);

CREATE TABLE IF NOT EXISTS otp_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose otp_purpose NOT NULL,
  destination VARCHAR(254) NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6),
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS otp_challenges_lookup_idx
  ON otp_challenges (purpose, destination, created_at DESC);
CREATE INDEX IF NOT EXISTS otp_challenges_expiry_idx
  ON otp_challenges (expires_at)
  WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS account_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS account_sessions_account_idx
  ON account_sessions (account_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS repair_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  service VARCHAR(100) NOT NULL,
  device VARCHAR(80),
  model VARCHAR(120),
  issue_description TEXT NOT NULL
    CHECK (length(trim(issue_description)) BETWEEN 1 AND 5000),
  scheduled_at TIMESTAMPTZ,
  status request_status NOT NULL DEFAULT 'new',
  estimate_min_rub INTEGER,
  estimate_max_rub INTEGER,
  estimate_note VARCHAR(2000),
  estimated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (estimate_min_rub IS NULL AND estimate_max_rub IS NULL)
    OR
    (estimate_min_rub >= 0 AND estimate_max_rub >= estimate_min_rub)
  )
);

CREATE INDEX IF NOT EXISTS repair_requests_customer_idx
  ON repair_requests (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS repair_requests_status_idx
  ON repair_requests (status, created_at DESC);

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL UNIQUE
    REFERENCES repair_requests(id) ON DELETE CASCADE,
  last_message_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL
    REFERENCES conversations(id) ON DELETE CASCADE,
  sender_account_id UUID NOT NULL
    REFERENCES accounts(id) ON DELETE RESTRICT,
  body TEXT NOT NULL
    CHECK (length(trim(body)) BETWEEN 1 AND 5000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS messages_conversation_idx
  ON messages (conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS request_photos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL
    REFERENCES repair_requests(id) ON DELETE CASCADE,
  uploaded_by_account_id UUID NOT NULL
    REFERENCES accounts(id) ON DELETE RESTRICT,
  storage_key VARCHAR(500) NOT NULL UNIQUE,
  content_type VARCHAR(40) NOT NULL
    CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes BIGINT NOT NULL
    CHECK (size_bytes BETWEEN 1 AND 8388608),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS request_photos_request_idx
  ON request_photos (request_id, created_at ASC);

CREATE TABLE IF NOT EXISTS email_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL
    REFERENCES messages(id) ON DELETE CASCADE,
  recipient_account_id UUID NOT NULL
    REFERENCES accounts(id) ON DELETE CASCADE,
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
  attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  locked_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (message_id, recipient_account_id)
);

CREATE INDEX IF NOT EXISTS email_notifications_pending_idx
  ON email_notifications (created_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS email_notifications_retry_idx
  ON email_notifications (status, created_at)
  WHERE status IN ('pending', 'failed', 'processing');

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS accounts_set_updated_at ON accounts;
CREATE TRIGGER accounts_set_updated_at
BEFORE UPDATE ON accounts
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS repair_requests_set_updated_at ON repair_requests;
CREATE TRIGGER repair_requests_set_updated_at
BEFORE UPDATE ON repair_requests
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE OR REPLACE FUNCTION create_request_conversation()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO conversations (request_id) VALUES (NEW.id)
  ON CONFLICT (request_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS repair_requests_create_conversation ON repair_requests;
CREATE TRIGGER repair_requests_create_conversation
AFTER INSERT ON repair_requests
FOR EACH ROW EXECUTE FUNCTION create_request_conversation();

CREATE OR REPLACE FUNCTION update_conversation_last_message()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE conversations
  SET last_message_at = NEW.created_at
  WHERE id = NEW.conversation_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS messages_update_conversation_time ON messages;
CREATE TRIGGER messages_update_conversation_time
AFTER INSERT ON messages
FOR EACH ROW EXECUTE FUNCTION update_conversation_last_message();

COMMENT ON TABLE accounts IS
  'Профили клиентов и сотрудников. Роль назначает только доверенный администратор.';
COMMENT ON TABLE otp_challenges IS
  'Одноразовые коды в виде хеша. Сами коды и секреты провайдеров не логировать.';
COMMENT ON TABLE account_sessions IS
  'Хранятся только хеши случайных токенов сессии, не сами токены.';
COMMENT ON TABLE request_photos IS
  'Метаданные объектов в приватном хранилище. storage_key не является публичной ссылкой.';
COMMENT ON TABLE email_notifications IS
  'Очередь уведомлений; сообщения остаются доступны в чате независимо от доставки письма.';

COMMIT;
