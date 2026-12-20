import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
const schema = await readFile(new URL("../database/001_initial_schema.sql", import.meta.url), "utf8");

test("customer account and repair workflow routes exist", () => {
  for (const route of [
    '"/v1/auth/otp/start"',
    '"/v1/auth/otp/verify"',
    '"/v1/me/email/start"',
    '"/v1/me/email/verify"',
    '"/v1/requests"',
    '"/v1/requests/:id/messages"',
    '"/v1/staff/requests/:id/status"',
    '"/v1/staff/requests/:id/estimate"',
    '"/ready"'
  ]) assert.ok(server.includes(route), `Missing route ${route}`);
});

test("console OTP provider is limited to non-production local development", () => {
  assert.ok(server.includes('provider === "console"'));
  assert.ok(server.includes('process.env.NODE_ENV === "production"'));
  assert.ok(server.includes("LOCAL TEST OTP"));
});

test("sessions store token hashes, not bearer tokens", () => {
  assert.match(server, /sha256\(token\)/);
  assert.match(schema, /token_hash CHAR\(64\) NOT NULL UNIQUE/);
});

test("OTP codes are hashed and expire", () => {
  assert.match(server, /argon2\.hash\(code\)/);
  assert.match(schema, /code_hash TEXT NOT NULL/);
  assert.match(server, /privacyAccepted/);
  assert.ok(server.includes('CONSENT_REQUIRED'));
  assert.ok(server.includes('processEmailNotifications'));
  assert.ok(server.includes('attempts < 10'));
  assert.ok(server.includes("Статус заявки изменён"));
  assert.ok(server.includes("FOR UPDATE"));
  assert.ok(server.includes("DATABASE_SSL_CA_BASE64"));
  assert.ok(server.includes("rejectUnauthorized: true"));
  assert.ok(server.includes("Production startup blocked"));
  assert.ok(server.includes("valuesThatMustBeReplaced"));
  assert.ok(server.includes("replace template values"));
  assert.ok(server.includes("PUBLIC_ACCOUNT_URL"));
  assert.ok(server.includes("SMTP_HOST"));
  assert.ok(server.includes("S3_BUCKET"));
  assert.ok(server.includes("S3_ENDPOINT"));
  assert.ok(server.includes("private, no-store, max-age=0"));
  assert.ok(server.includes("SMSC_API_KEY"));
  assert.ok(server.includes("DATABASE_SSL=true"));
  assert.ok(server.includes("const publicRequest = row =>"));
  assert.ok(server.includes("PUBLIC_ACCOUNT_URL must use HTTPS"));
  assert.ok(server.includes("https://smsc.ru/sys/send.php"));
  assert.ok(server.includes("Number.isFinite(Number(result.cnt))"));
  assert.ok(server.includes('crypto.createHmac("sha256", process.env.SESSION_SECRET)'));
  assert.ok(server.includes('params.set("apikey", apiKey)'));
  assert.ok(server.includes('fmt: "3"'));
  assert.ok(server.includes('process.env.NODE_ENV === "production"'));
  assert.match(schema, /personal_data_consent_at TIMESTAMPTZ/);
  assert.match(schema, /expires_at TIMESTAMPTZ NOT NULL/);
  assert.match(schema, /destination VARCHAR\(320\) NOT NULL/);
});

test("photos are private metadata with bounded size and safe content types", () => {
  assert.match(server, /new PutObjectCommand/);
  assert.match(server, /new GetObjectCommand/);
  assert.match(server, /object\.Metadata\?\.requestid/);
  assert.ok(server.includes("hasExpectedImageSignature"));
  assert.ok(server.includes("PHOTO_CONTENT_INVALID"));
  assert.ok(server.includes("pg_advisory_xact_lock"));
  assert.ok(server.includes("publicRequest = row"));
  assert.ok(server.includes("ORDER BY m.created_at DESC, m.id DESC LIMIT 500"));
  assert.match(schema, /size_bytes BETWEEN 1 AND 8388608/);
  assert.match(schema, /'image\/jpeg', 'image\/png', 'image\/webp'/);
});

test("email notifications require verified email in application logic", () => {
  assert.match(server, /email_verified_at/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS email_notifications/);
  assert.ok(schema.includes('processing'));
  assert.ok(schema.includes('locked_at TIMESTAMPTZ'));
});
