import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const compose = await readFile(new URL("../docker-compose.production.yml", import.meta.url), "utf8");
const caddy = await readFile(new URL("../Caddyfile", import.meta.url), "utf8");
const env = await readFile(new URL("../.env.production.example", import.meta.url), "utf8");
const apiEnv = await readFile(new URL("../.env.api.production.example", import.meta.url), "utf8");
const dockerignore = await readFile(new URL("../.dockerignore", import.meta.url), "utf8");
const backup = await readFile(new URL("../scripts/backup-db.sh", import.meta.url), "utf8");
const bootstrap = await readFile(new URL("../scripts/install-docker-ubuntu.sh", import.meta.url), "utf8");
const cors = await readFile(new URL("../infra/yandex-object-storage-cors.json", import.meta.url), "utf8");

test("free local compose publishes API on loopback only and uses no paid services", async () => {
  const localCompose = await readFile(new URL("../docker-compose.yml", import.meta.url), "utf8");
  const localEnv = await readFile(new URL("../.env.local.example", import.meta.url), "utf8");
  const localStarter = await readFile(new URL("../scripts/start-local.ps1", import.meta.url), "utf8");
  const localGuide = await readFile(new URL("../LOCAL-DEVELOPMENT.md", import.meta.url), "utf8");
  assert.ok(localCompose.includes('"127.0.0.1:8080:8080"'));
  assert.ok(localStarter.includes("docker compose up --build -d"));
  assert.ok(localStarter.includes("127.0.0.1"));
  assert.ok(localGuide.includes("Не вводите телефоны клиентов"));
  for (const migration of ["001_initial_schema.sql", "002_privacy_consent.sql", "003_email_retry_queue.sql", "004_otp_destination_length.sql"]) {
    assert.ok(localCompose.includes(migration), "Missing local database migration: " + migration);
  }
  assert.ok(localEnv.includes("NODE_ENV=development"));
  assert.ok(localEnv.includes("SMS_PROVIDER=console"));
  assert.ok(localEnv.includes("PRIVACY_POLICY_VERSION=draft-local-test"));
  assert.ok(localEnv.includes("DATABASE_URL=postgresql://"));
  assert.ok(!localEnv.includes("SMSC_API_KEY=REPLACE_WITH"));
  assert.ok(localEnv.includes("S3_BUCKET="));
});

test("production database is not published to the public host", () => {
  const dbBlock = compose.split(/^  api:/m)[0];
  assert.ok(dbBlock.includes("networks:\n      - data"));
  assert.ok(!/^    ports:/m.test(dbBlock));
  assert.ok(compose.includes("internal: true"));
  assert.ok(compose.includes('DATABASE_NETWORK_PRIVATE: "true"'));
  assert.ok(compose.includes('DATABASE_SSL: "false"'));
  assert.ok(compose.includes(".env.api.production"));
  assert.ok(!compose.includes("- .env.production"));
  assert.ok(compose.includes("- .env.api.production"));
  const caddyBlock = compose.split(/^  caddy:/m)[1];
  assert.ok(caddyBlock.includes("API_DOMAIN:"));
  assert.ok(!caddyBlock.includes("env_file:"));
});

test("only Caddy publishes web ports and forwards to API privately", () => {
  assert.ok(compose.includes('"80:80"'));
  assert.ok(compose.includes('"443:443"'));
  assert.ok(!compose.includes('"8080:8080"'));
  assert.ok(caddy.includes("reverse_proxy api:8080"));
  assert.ok(caddy.includes("{$API_DOMAIN}"));
});

test("production environment has no committed real credentials", () => {
  assert.ok(env.includes("BACKUP_ENCRYPTION_PASSPHRASE"));
  assert.ok(apiEnv.includes("SMSC_API_KEY"));
  assert.ok(apiEnv.includes("SMTP_PASSWORD"));
  assert.ok(apiEnv.includes("S3_SECRET_ACCESS_KEY"));
  assert.ok(!apiEnv.includes("BACKUP_ENCRYPTION_PASSPHRASE"));
  assert.ok(env.includes("API_DOMAIN"));
  assert.ok(bootstrap.includes("docker-compose-plugin"));
  assert.ok(env.includes("BACKUP_ENCRYPTION_PASSPHRASE"));
  assert.ok(apiEnv.includes("storage.yandexcloud.net"));
  assert.ok(env.includes("storage.yandexcloud.net"));
  assert.ok(env.includes("BACKUP_S3_ACCESS_KEY_ID"));
  assert.ok(apiEnv.includes("REPLACE_WITH_SMSC_API_KEY"));
  assert.ok(dockerignore.includes(".env.*"));
  assert.ok(dockerignore.includes(".git"));
});

test("database backups are compressed, encrypted and sent to a separate bucket", () => {
  assert.ok(backup.includes("pg_dump"));
  assert.ok(backup.includes("gzip -1"));
  assert.ok(backup.includes("--passphrase-fd 3"));
  assert.ok(backup.includes("gpg --batch --yes"));
  assert.ok(backup.includes("--cipher-algo AES256"));
  assert.ok(backup.includes("BACKUP_BUCKET"));
  assert.ok(backup.includes("aws s3 cp"));
});

test("photo bucket CORS permits only this site and signed PUT uploads", () => {
  const parsed = JSON.parse(cors);
  assert.deepEqual(parsed.CORSRules[0].AllowedOrigins, ["https://piko6998.github.io"]);
  assert.deepEqual(parsed.CORSRules[0].AllowedMethods, ["PUT"]);
});
