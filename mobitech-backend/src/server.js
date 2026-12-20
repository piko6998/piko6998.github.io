import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import pg from "pg";
import argon2 from "argon2";
import crypto from "node:crypto";
import nodemailer from "nodemailer";
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const { Pool } = pg;
const required = ["DATABASE_URL", "SESSION_SECRET", "PUBLIC_SITE_URL", "PUBLIC_ACCOUNT_URL"];
for (const key of required) {
  if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
}
if (process.env.SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters");
const privacyPolicyVersion = String(process.env.PRIVACY_POLICY_VERSION || "draft-1").trim();
if (privacyPolicyVersion.length > 32) throw new Error("PRIVACY_POLICY_VERSION must not exceed 32 characters.");
if (process.env.NODE_ENV === "production" && (!privacyPolicyVersion || /^draft/i.test(privacyPolicyVersion))) {
  throw new Error("Production startup blocked: set PRIVACY_POLICY_VERSION to the approved, published privacy policy version.");
}
if (process.env.NODE_ENV === "production" && new URL(process.env.PUBLIC_ACCOUNT_URL).protocol !== "https:") {
  throw new Error("Production startup blocked: PUBLIC_ACCOUNT_URL must use HTTPS.");
}

if (process.env.NODE_ENV === "production") {
  const valuesThatMustBeReplaced = [
    "DATABASE_URL", "SESSION_SECRET", "PRIVACY_POLICY_VERSION", "SMSC_API_KEY",
    "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM",
    "S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"
  ];
  const placeholders = valuesThatMustBeReplaced.filter(key => {
    const value = String(process.env[key] || "");
    return /REPLACE_WITH|CHANGE_ME/i.test(value) || value.includes("example.ru") || value.includes("example.com");
  });
  if (placeholders.length) {
    throw new Error("Production startup blocked: replace template values for " + placeholders.join(", ") + ".");
  }
}

if (process.env.NODE_ENV === "production") {
  const provider = String(process.env.SMS_PROVIDER || "smsc").toLowerCase();
  const missing = [
    "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM",
    "S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"
  ].filter(key => !process.env[key]);
  if (provider === "smsc" && !process.env.SMSC_API_KEY && !(process.env.SMSC_LOGIN && process.env.SMSC_PASSWORD)) {
    missing.push("SMSC_API_KEY (or SMSC_LOGIN + SMSC_PASSWORD)");
  }
  if (provider === "generic" && (!process.env.SMS_PROVIDER_URL || !process.env.SMS_API_KEY)) {
    missing.push("SMS_PROVIDER_URL + SMS_API_KEY");
  }
  if (provider === "generic" && process.env.SMS_PROVIDER_URL && new URL(process.env.SMS_PROVIDER_URL).protocol !== "https:") {
    throw new Error("Production startup blocked: SMS_PROVIDER_URL must use HTTPS.");
  }
  if (!["smsc", "generic"].includes(provider)) missing.push("supported SMS_PROVIDER (smsc or generic)");
  const databaseNetworkPrivate = process.env.DATABASE_NETWORK_PRIVATE === "true";
  if (process.env.DATABASE_SSL !== "true" && !databaseNetworkPrivate) {
    missing.push("DATABASE_SSL=true or DATABASE_NETWORK_PRIVATE=true for a private same-host Docker network");
  }
  if (databaseNetworkPrivate) {
    let databaseHost = "";
    try { databaseHost = new URL(process.env.DATABASE_URL).hostname; } catch {}
    if (databaseHost !== "db") {
      throw new Error("Production startup blocked: DATABASE_NETWORK_PRIVATE=true is only allowed when DATABASE_URL uses the private Docker service host 'db'.");
    }
  }
  const origins = (process.env.CORS_ORIGINS || "").split(",").map(value => value.trim());
  if (!origins.includes("https://piko6998.github.io")) missing.push("CORS_ORIGINS=https://piko6998.github.io");
  if (process.env.S3_ENDPOINT && new URL(process.env.S3_ENDPOINT).protocol !== "https:") {
    throw new Error("Production startup blocked: S3_ENDPOINT must use HTTPS.");
  }
  if (missing.length) {
    throw new Error("Production startup blocked: configure " + missing.join(", ") + " in the secret environment.");
  }
}

const app = Fastify({ logger: true, bodyLimit: 1024 * 1024 });
const databaseSslCa = process.env.DATABASE_SSL_CA_BASE64
  ? Buffer.from(process.env.DATABASE_SSL_CA_BASE64, "base64").toString("utf8")
  : undefined;
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true"
    ? { rejectUnauthorized: true, ...(databaseSslCa ? { ca: databaseSslCa } : {}) }
    : undefined
});
const allowedOrigins = (process.env.CORS_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
const requestedSessionDays = Number(process.env.SESSION_TTL_DAYS || 14);
const sessionDays = Number.isFinite(requestedSessionDays) ? Math.min(30, Math.max(1, requestedSessionDays)) : 14;
const configuredPhotoCount = Number.parseInt(process.env.MAX_PHOTOS_PER_REQUEST || "5", 10);
const configuredPhotoBytes = Number.parseInt(process.env.MAX_PHOTO_SIZE_BYTES || String(8 * 1024 * 1024), 10);
const maxPhotos = Number.isFinite(configuredPhotoCount) ? Math.min(5, Math.max(1, configuredPhotoCount)) : 5;
const maxPhotoBytes = Number.isFinite(configuredPhotoBytes) ? Math.min(8 * 1024 * 1024, Math.max(1, configuredPhotoBytes)) : 8 * 1024 * 1024;
const allowedPhotoTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

function hasExpectedImageSignature(buffer, contentType) {
  if (contentType === "image/jpeg") {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (contentType === "image/png") {
    return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  }
  if (contentType === "image/webp") {
    return buffer.length >= 12 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP";
  }
  return false;
}
const s3 = process.env.S3_BUCKET ? new S3Client({
  region: process.env.S3_REGION || "ru-central1",
  endpoint: process.env.S3_ENDPOINT || undefined,
  forcePathStyle: Boolean(process.env.S3_ENDPOINT),
  credentials: process.env.S3_ACCESS_KEY_ID ? {
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY
  } : undefined
}) : null;

await app.register(helmet);
await app.register(cors, {
  origin(origin, cb) {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error("Origin is not allowed"), false);
  },
  methods: ["GET", "POST", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
});
await app.register(rateLimit, { global: true, max: 120, timeWindow: "1 minute" });

const sha256 = value => crypto.createHmac("sha256", process.env.SESSION_SECRET).update(value).digest("hex");
const randomCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
const phonePattern = /^\+[1-9][0-9]{7,14}$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const clean = value => typeof value === "string" ? value.trim() : "";
const publicProfile = row => ({
  id: row.id,
  fullName: row.full_name,
  phone: row.phone_e164,
  email: row.email,
  emailVerified: Boolean(row.email_verified_at),
  role: row.role,
  createdAt: row.created_at
});

const publicRequest = row => ({
  id: row.id,
  service: row.service,
  device: row.device,
  model: row.model,
  issue_description: row.issue_description,
  scheduled_at: row.scheduled_at,
  status: row.status,
  estimate_min_rub: row.estimate_min_rub,
  estimate_max_rub: row.estimate_max_rub,
  estimate_note: row.estimate_note,
  estimated_at: row.estimated_at,
  created_at: row.created_at,
  updated_at: row.updated_at
});
const fail = (reply, status, code, message) => reply.code(status).send({ ok: false, code, message });

async function sendSms(phone, code) {
  const text = `Код входа МобиTech: ${code}. Никому его не сообщайте.`;
  const provider = (process.env.SMS_PROVIDER || "smsc").toLowerCase();

  // Local development only: print the one-time code to the API terminal, never send an SMS.
  if (provider === "console") {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Console SMS provider is not allowed in production");
    }
    app.log.info({ code }, "LOCAL TEST OTP — not sent by SMS");
    return;
  }

  if (provider === "smsc") {
    const apiKey = process.env.SMSC_API_KEY;
    const login = process.env.SMSC_LOGIN;
    const password = process.env.SMSC_PASSWORD;
    if (!apiKey && !(login && password)) throw new Error("SMSC credentials are not configured");

    const params = new URLSearchParams({
      phones: phone.replace(/^\+/, ""),
      mes: text,
      charset: "utf-8",
      fmt: "3"
    });
    if (apiKey) params.set("apikey", apiKey);
    else {
      params.set("login", login);
      params.set("psw", password);
    }
    if (process.env.SMS_SENDER) params.set("sender", process.env.SMS_SENDER);

    const response = await fetch("https://smsc.ru/sys/send.php", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body: params,
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error("SMSC HTTP request failed");
    const result = await response.json().catch(() => null);
    if (!result || result.error_code || !result.id || !Number.isFinite(Number(result.cnt)) || Number(result.cnt) < 1) {
      // Do not log provider response bodies: they may contain account or delivery details.
      throw new Error(`SMSC rejected the SMS request (code ${Number(result?.error_code) || "unknown"})`);
    }
    return;
  }

  // Optional generic gateway adapter for providers with a compatible JSON endpoint.
  const endpoint = process.env.SMS_PROVIDER_URL;
  const apiKey = process.env.SMS_API_KEY;
  if (provider !== "generic" || !endpoint || !apiKey) throw new Error("SMS provider is not configured");
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
    body: JSON.stringify({ to: phone, text, sender: process.env.SMS_SENDER || "MobiTech" }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error("SMS provider rejected the request");
}

function mailer() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASSWORD || !process.env.SMTP_FROM) return null;
  const port = Number(process.env.SMTP_PORT || 587);
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    tls: { minVersion: "TLSv1.2" },
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
  });
}

async function sendEmail(to, subject, text) {
  const transport = mailer();
  if (!transport) throw new Error("Email provider is not configured");
  await transport.sendMail({ from: process.env.SMTP_FROM, to, subject, text });
}

const hasMailerSettings = () => Boolean(
  process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD && process.env.SMTP_FROM
);
let notificationWorkerRunning = false;
async function processEmailNotifications() {
  if (notificationWorkerRunning || !hasMailerSettings()) return;
  notificationWorkerRunning = true;
  let client;
  try {
    client = await db.connect();
    await client.query("BEGIN");
    const claimed = await client.query(
      `SELECT en.id, m.body, a.email
       FROM email_notifications en
       JOIN messages m ON m.id=en.message_id
       JOIN accounts a ON a.id=en.recipient_account_id
       WHERE (
         en.status IN ('pending','failed')
         OR (en.status='processing' AND (en.locked_at IS NULL OR en.locked_at < now()-interval '10 minutes'))
       )
       AND en.attempts < 10
       AND a.email IS NOT NULL AND a.email_verified_at IS NOT NULL
       ORDER BY en.created_at ASC
       LIMIT 10
       FOR UPDATE OF en SKIP LOCKED`
    );
    for (const row of claimed.rows) {
      await client.query(
        "UPDATE email_notifications SET status='processing',locked_at=now(),attempts=attempts+1 WHERE id=$1",
        [row.id]
      );
    }
    await client.query("COMMIT");
    for (const row of claimed.rows) {
      const isEstimate = row.body.startsWith("Предварительная оценка ремонта:");
      const subject = isEstimate ? "Мастер подготовил оценку — МобиTech" : "Мастер ответил — МобиTech";
      const message = isEstimate
        ? "По вашей заявке подготовлена предварительная оценка. Откройте личный кабинет: " + process.env.PUBLIC_ACCOUNT_URL + "\n\nИтоговая стоимость может измениться после диагностики."
        : "По вашей заявке появилось новое сообщение от мастера. Откройте личный кабинет: " + process.env.PUBLIC_ACCOUNT_URL;
      try {
        await sendEmail(row.email, subject, message);
        await db.query("UPDATE email_notifications SET status='sent',sent_at=now(),locked_at=NULL WHERE id=$1", [row.id]);
      } catch (error) {
        app.log.error({ err: error, notificationId: row.id }, "Queued email notification failed");
        await db.query("UPDATE email_notifications SET status='failed',locked_at=NULL WHERE id=$1", [row.id]);
      }
    }
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    app.log.error({ err: error }, "Email notification worker failed");
  } finally {
    if (client) client.release();
    notificationWorkerRunning = false;
  }
}

async function createOtp(purpose, destination) {
  const code = randomCode();
  const hash = await argon2.hash(code);
  await db.query(
    "INSERT INTO otp_challenges (purpose, destination, code_hash, expires_at) VALUES ($1,$2,$3,now()+interval '5 minutes')",
    [purpose, destination, hash]
  );
  return code;
}

async function verifyOtp(purpose, destination, code, consume = true) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT id, code_hash, attempts, expires_at
       FROM otp_challenges
       WHERE purpose=$1 AND destination=$2 AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [purpose, destination]
    );
    const challenge = result.rows[0];
    if (!challenge || challenge.attempts >= 6 || new Date(challenge.expires_at) < new Date()) {
      await client.query("ROLLBACK");
      return false;
    }
    const matches = await argon2.verify(challenge.code_hash, code);
    if (!matches) {
      await client.query("UPDATE otp_challenges SET attempts=attempts+1 WHERE id=$1", [challenge.id]);
      await client.query("COMMIT");
      return false;
    }
    if (consume) await client.query("UPDATE otp_challenges SET consumed_at=now() WHERE id=$1", [challenge.id]);
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function auth(request, reply) {
  const header = request.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (token.length < 32 || token.length > 512) return fail(reply, 401, "AUTH_REQUIRED", "Требуется вход");
  const result = await db.query(
    `SELECT a.* FROM account_sessions s
     JOIN accounts a ON a.id=s.account_id
     WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND a.disabled_at IS NULL`,
    [sha256(token)]
  );
  if (!result.rowCount) return fail(reply, 401, "SESSION_INVALID", "Сессия истекла. Войдите снова");
  request.account = result.rows[0];
}

async function staffOnly(request, reply) {
  if (!["technician", "admin"].includes(request.account?.role)) {
    return fail(reply, 403, "STAFF_ONLY", "Доступ только для сотрудников");
  }
}

async function ownedRequest(requestId, account, staff = false) {
  const result = await db.query(
    "SELECT * FROM repair_requests WHERE id=$1 AND ($2::boolean OR customer_id=$3)",
    [requestId, staff, account.id]
  );
  return result.rows[0] || null;
}

app.get("/health", async () => ({ ok: true, service: "mobitech-api" }));

app.get("/ready", async (request, reply) => {
  try {
    await db.query("SELECT 1");
    return { ok: true, service: "mobitech-api", database: "connected" };
  } catch (error) {
    request.log.error({ err: error }, "Readiness database check failed");
    return reply.code(503).send({ ok: false, service: "mobitech-api", database: "unavailable" });
  }
});

app.post("/v1/auth/otp/start", {
  schema: { body: { type: "object", required: ["phone", "privacyAccepted"], properties: {
    phone: { type: "string", minLength: 9, maxLength: 16 },
    privacyAccepted: { type: "boolean" }
  }, additionalProperties: false } }
}, async (request, reply) => {
  if (request.body.privacyAccepted !== true) return fail(reply, 400, "CONSENT_REQUIRED", "Для отправки SMS подтвердите ознакомление с политикой обработки данных.");
  const phone = clean(request.body.phone);
  if (!phonePattern.test(phone)) return fail(reply, 400, "PHONE_INVALID", "Введите номер в международном формате, например +79990000000");
  const recent = await db.query(
    "SELECT count(*)::int AS count FROM otp_challenges WHERE destination=$1 AND created_at>now()-interval '15 minutes'",
    [phone]
  );
  if (recent.rows[0].count >= 3) return fail(reply, 429, "OTP_LIMIT", "Слишком много запросов. Попробуйте позже");
  const code = await createOtp("phone_sign_in", phone);
  try {
    await sendSms(phone, code);
  } catch (error) {
    request.log.error({ err: error }, "SMS delivery failed");
    await db.query(
      "UPDATE otp_challenges SET consumed_at=now() WHERE purpose='phone_sign_in' AND destination=$1 AND consumed_at IS NULL",
      [phone]
    );
    return fail(reply, 503, "SMS_UNAVAILABLE", "Не удалось отправить SMS. Попробуйте позже");
  }
  return reply.code(202).send({ ok: true, message: "Код отправлен, он действует 5 минут" });
});

app.post("/v1/auth/otp/verify", {
  schema: { body: { type: "object", required: ["phone", "code", "privacyAccepted"], properties: {
    phone: { type: "string", minLength: 9, maxLength: 16 },
    code: { type: "string", pattern: "^[0-9]{6}$" },
    fullName: { type: "string", minLength: 2, maxLength: 80 },
    privacyAccepted: { type: "boolean" }
  }, additionalProperties: false } }
}, async (request, reply) => {
  const phone = clean(request.body.phone);
  const code = clean(request.body.code);
  const fullName = clean(request.body.fullName);
  if (request.body.privacyAccepted !== true) return fail(reply, 400, "CONSENT_REQUIRED", "Для входа подтвердите ознакомление с политикой обработки данных.");
  if (!phonePattern.test(phone)) return fail(reply, 400, "PHONE_INVALID", "Некорректный номер");
  const valid = await verifyOtp("phone_sign_in", phone, code, false);
  if (!valid) return fail(reply, 400, "OTP_INVALID", "Код неверный или срок его действия истёк");
  let result = await db.query("SELECT * FROM accounts WHERE phone_e164=$1 AND disabled_at IS NULL", [phone]);
  let account = result.rows[0];
  if (!account && fullName.length < 2) {
    return fail(reply, 400, "NAME_REQUIRED", "Для первой регистрации укажите имя");
  }
  if (!await verifyOtp("phone_sign_in", phone, code, true)) {
    return fail(reply, 400, "OTP_INVALID", "Код уже использован или срок его действия истёк");
  }
  if (!account) {
    try {
      result = await db.query(
        "INSERT INTO accounts (phone_e164, full_name) VALUES ($1,$2) RETURNING *",
        [phone, fullName]
      );
      account = result.rows[0];
    } catch (error) {
      if (error.code !== "23505") throw error;
      result = await db.query("SELECT * FROM accounts WHERE phone_e164=$1 AND disabled_at IS NULL", [phone]);
      account = result.rows[0];
      if (!account) throw error;
    }
  }
  const consentVersion = process.env.PRIVACY_POLICY_VERSION || "draft-1";
  result = await db.query(
    "UPDATE accounts SET personal_data_consent_at=now(),personal_data_consent_version=$2 WHERE id=$1 RETURNING *",
    [account.id, consentVersion]
  );
  account = result.rows[0];
  const token = crypto.randomBytes(32).toString("base64url");
  await db.query(
    "INSERT INTO account_sessions (account_id, token_hash, expires_at) VALUES ($1,$2,now()+($3 * interval '1 day'))",
    [account.id, sha256(token), sessionDays]
  );
  return { ok: true, token, expiresInDays: sessionDays, profile: publicProfile(account) };
});

app.post("/v1/auth/logout", { preHandler: auth }, async (request, reply) => {
  const token = request.headers.authorization.slice(7);
  await db.query("UPDATE account_sessions SET revoked_at=now() WHERE token_hash=$1", [sha256(token)]);
  return { ok: true };
});

app.get("/v1/me", { preHandler: auth }, async request => ({ ok: true, profile: publicProfile(request.account) }));

app.patch("/v1/me", {
  preHandler: auth,
  schema: { body: { type: "object", required: ["fullName"], properties: { fullName: { type: "string", minLength: 2, maxLength: 80 } }, additionalProperties: false } }
}, async (request, reply) => {
  const name = clean(request.body.fullName);
  if (name.length < 2) return fail(reply, 400, "NAME_INVALID", "Имя слишком короткое");
  const result = await db.query("UPDATE accounts SET full_name=$1 WHERE id=$2 RETURNING *", [name, request.account.id]);
  return { ok: true, profile: publicProfile(result.rows[0]) };
});

app.post("/v1/me/email/start", {
  preHandler: auth,
  schema: { body: { type: "object", required: ["email"], properties: { email: { type: "string", maxLength: 254 } }, additionalProperties: false } }
}, async (request, reply) => {
  const email = clean(request.body.email).toLowerCase();
  if (!emailPattern.test(email)) return fail(reply, 400, "EMAIL_INVALID", "Введите корректную почту");
  const exists = await db.query("SELECT id FROM accounts WHERE email=$1 AND id<>$2", [email, request.account.id]);
  if (exists.rowCount) return fail(reply, 409, "EMAIL_IN_USE", "Эта почта уже привязана к другому аккаунту");
  const destination = `${request.account.id}:${email}`;
  const recent = await db.query(
    "SELECT count(*)::int AS count FROM otp_challenges WHERE purpose='email_add' AND destination=$1 AND created_at>now()-interval '15 minutes'",
    [destination]
  );
  if (recent.rows[0].count >= 3) return fail(reply, 429, "OTP_LIMIT", "Слишком много запросов кода. Попробуйте позже");
  const code = await createOtp("email_add", destination);
  try {
    await sendEmail(email, "Подтверждение почты — МобиTech", `Код подтверждения: ${code}\nОн действует 5 минут. Если вы не запрашивали код, проигнорируйте письмо.`);
  } catch (error) {
    request.log.error({ err: error }, "Email verification delivery failed");
    await db.query("UPDATE otp_challenges SET consumed_at=now() WHERE purpose='email_add' AND destination=$1 AND consumed_at IS NULL", [`${request.account.id}:${email}`]);
    return fail(reply, 503, "EMAIL_UNAVAILABLE", "Не удалось отправить письмо. Попробуйте позже");
  }
  return reply.code(202).send({ ok: true, message: "Код отправлен на указанную почту" });
});

app.post("/v1/me/email/verify", {
  preHandler: auth,
  schema: { body: { type: "object", required: ["email", "code"], properties: { email: { type: "string", maxLength: 254 }, code: { type: "string", pattern: "^[0-9]{6}$" } }, additionalProperties: false } }
}, async (request, reply) => {
  const email = clean(request.body.email).toLowerCase();
  const code = clean(request.body.code);
  const destination = `${request.account.id}:${email}`;
  if (!emailPattern.test(email)) return fail(reply, 400, "EMAIL_INVALID", "Некорректная почта");
  if (!await verifyOtp("email_add", destination, code)) return fail(reply, 400, "OTP_INVALID", "Код неверный или срок его действия истёк");
  try {
    const result = await db.query("UPDATE accounts SET email=$1,email_verified_at=now() WHERE id=$2 RETURNING *", [email, request.account.id]);
    return { ok: true, profile: publicProfile(result.rows[0]) };
  } catch (error) {
    if (error.code === "23505") return fail(reply, 409, "EMAIL_IN_USE", "Эта почта уже привязана к другому аккаунту");
    throw error;
  }
});

app.post("/v1/requests", {
  preHandler: auth,
  schema: { body: { type: "object", required: ["service", "issueDescription"], properties: {
    service: { type: "string", minLength: 2, maxLength: 100 },
    device: { type: "string", maxLength: 80 },
    model: { type: "string", maxLength: 120 },
    issueDescription: { type: "string", minLength: 1, maxLength: 5000 },
    scheduledAt: { type: "string", format: "date-time" }
  }, additionalProperties: false } }
}, async (request, reply) => {
  const b = request.body;
  const service = clean(b.service);
  const issueDescription = clean(b.issueDescription);
  if (service.length < 2) return fail(reply, 400, "SERVICE_INVALID", "Выберите услугу");
  if (!issueDescription) return fail(reply, 400, "DESCRIPTION_REQUIRED", "Опишите неисправность");
  const result = await db.query(
    `INSERT INTO repair_requests (customer_id,service,device,model,issue_description,scheduled_at)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [request.account.id, service, clean(b.device) || null, clean(b.model) || null, issueDescription, b.scheduledAt || null]
  );
  return reply.code(201).send({ ok: true, request: publicRequest(result.rows[0]) });
});

app.get("/v1/requests", { preHandler: auth }, async request => {
  const result = await db.query(
    "SELECT * FROM repair_requests WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 100",
    [request.account.id]
  );
  return { ok: true, requests: result.rows.map(publicRequest) };
});

app.get("/v1/requests/:id", { preHandler: auth }, async (request, reply) => {
  const isStaff = ["technician", "admin"].includes(request.account.role);
  const item = await ownedRequest(request.params.id, request.account, isStaff);
  if (!item) return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
  const photos = await db.query("SELECT id,content_type,size_bytes,created_at FROM request_photos WHERE request_id=$1 ORDER BY created_at", [item.id]);
  const customer = isStaff
    ? (await db.query("SELECT full_name,phone_e164,email,email_verified_at FROM accounts WHERE id=$1", [item.customer_id])).rows[0]
    : null;
  return { ok: true, request: publicRequest(item), photos: photos.rows, ...(customer ? { customer } : {}) };
});

app.post("/v1/requests/:id/photos/upload-url", {
  preHandler: auth,
  schema: { body: { type: "object", required: ["contentType", "sizeBytes"], properties: {
    contentType: { type: "string" },
    sizeBytes: { type: "integer", minimum: 1, maximum: maxPhotoBytes }
  }, additionalProperties: false } }
}, async (request, reply) => {
  if (!s3 || !process.env.S3_BUCKET) return fail(reply, 503, "STORAGE_UNAVAILABLE", "Загрузка фотографий пока не настроена");
  const item = await ownedRequest(request.params.id, request.account);
  if (!item) return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
  const { contentType, sizeBytes } = request.body;
  if (!allowedPhotoTypes.has(contentType) || sizeBytes > maxPhotoBytes) return fail(reply, 400, "PHOTO_INVALID", "Поддерживаются JPEG, PNG и WebP до 8 МБ");
  const count = await db.query("SELECT count(*)::int AS count FROM request_photos WHERE request_id=$1", [item.id]);
  if (count.rows[0].count >= maxPhotos) return fail(reply, 400, "PHOTO_LIMIT", "К одной заявке можно приложить не более 5 фотографий");
  const photoId = crypto.randomUUID();
  const key = `requests/${item.id}/${photoId}`;
  const command = new PutObjectCommand({
    Bucket: process.env.S3_BUCKET, Key: key, ContentType: contentType,
    ContentLength: sizeBytes, Metadata: { requestid: item.id, photoid: photoId }
  });
  const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 300 });
  return { ok: true, photoId, uploadUrl, method: "PUT", requiredHeaders: {
    "Content-Type": contentType,
    "x-amz-meta-requestid": item.id,
    "x-amz-meta-photoid": photoId
  }, expiresInSeconds: 300 };
});

app.post("/v1/requests/:id/photos/complete", {
  preHandler: auth,
  schema: { body: { type: "object", required: ["photoId", "contentType", "sizeBytes"], properties: {
    photoId: { type: "string", format: "uuid" },
    contentType: { type: "string" },
    sizeBytes: { type: "integer", minimum: 1, maximum: maxPhotoBytes }
  }, additionalProperties: false } }
}, async (request, reply) => {
  if (!s3 || !process.env.S3_BUCKET) return fail(reply, 503, "STORAGE_UNAVAILABLE", "Хранилище пока не настроено");
  const item = await ownedRequest(request.params.id, request.account);
  if (!item) return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
  const { photoId, contentType, sizeBytes } = request.body;
  if (!allowedPhotoTypes.has(contentType) || sizeBytes > maxPhotoBytes) return fail(reply, 400, "PHOTO_INVALID", "Недопустимый формат или размер фото");
  const key = `requests/${item.id}/${photoId}`;
  let object;
  try {
    object = await s3.send(new HeadObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
  } catch {
    return fail(reply, 400, "UPLOAD_MISSING", "Фотография ещё не загружена");
  }
  if (
    object.ContentLength !== sizeBytes ||
    object.ContentType !== contentType ||
    object.Metadata?.requestid !== item.id ||
    object.Metadata?.photoid !== photoId
  ) {
    return fail(reply, 400, "UPLOAD_MISMATCH", "Файл не совпадает с параметрами выданной ссылки");
  }

  // Verify the file's actual signature; do not trust a browser-supplied MIME type.
  const storedObject = await s3.send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
  const imageBytes = Buffer.from(await storedObject.Body.transformToByteArray());
  if (!hasExpectedImageSignature(imageBytes, contentType)) {
    return fail(reply, 400, "PHOTO_CONTENT_INVALID", "Содержимое файла не соответствует выбранному формату изображения");
  }

  // Serialize photo completion per repair request so concurrent uploads cannot exceed the limit.
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('request-photo'), hashtext($1))", [item.id]);

    const existing = await client.query(
      "SELECT id,storage_key,content_type,size_bytes FROM request_photos WHERE id=$1 AND request_id=$2",
      [photoId, item.id]
    );
    if (existing.rowCount) {
      const row = existing.rows[0];
      if (row.storage_key !== key || row.content_type !== contentType || Number(row.size_bytes) !== sizeBytes) {
        await client.query("ROLLBACK");
        return fail(reply, 409, "PHOTO_CONFLICT", "Эта фотография уже зарегистрирована с другими параметрами");
      }
      await client.query("COMMIT");
      return { ok: true, photoId };
    }

    const count = await client.query("SELECT count(*)::int AS count FROM request_photos WHERE request_id=$1", [item.id]);
    if (count.rows[0].count >= maxPhotos) {
      await client.query("ROLLBACK");
      return fail(reply, 400, "PHOTO_LIMIT", "К одной заявке можно приложить не более пяти фотографий");
    }
    await client.query(
      "INSERT INTO request_photos (id,request_id,uploaded_by_account_id,storage_key,content_type,size_bytes) VALUES ($1,$2,$3,$4,$5,$6)",
      [photoId, item.id, request.account.id, key, contentType, sizeBytes]
    );
    await client.query("COMMIT");
    return { ok: true, photoId };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
});

app.get("/v1/requests/:id/photos/:photoId/view-url", { preHandler: auth }, async (request, reply) => {
  if (!s3 || !process.env.S3_BUCKET) return fail(reply, 503, "STORAGE_UNAVAILABLE", "Хранилище пока не настроено");
  const item = await ownedRequest(request.params.id, request.account, ["technician", "admin"].includes(request.account.role));
  if (!item) return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
  const photo = await db.query("SELECT storage_key,content_type FROM request_photos WHERE id=$1 AND request_id=$2", [request.params.photoId, item.id]);
  if (!photo.rowCount) return fail(reply, 404, "PHOTO_NOT_FOUND", "Фотография не найдена");
  const url = await getSignedUrl(s3, new GetObjectCommand({
    Bucket: process.env.S3_BUCKET,
    Key: photo.rows[0].storage_key,
    ResponseContentType: photo.rows[0].content_type,
    ResponseContentDisposition: "inline",
    ResponseCacheControl: "private, no-store, max-age=0"
  }), { expiresIn: 120 });
  return { ok: true, url, expiresInSeconds: 120 };
});

app.get("/v1/requests/:id/messages", { preHandler: auth }, async (request, reply) => {
  const item = await ownedRequest(request.params.id, request.account, ["technician", "admin"].includes(request.account.role));
  if (!item) return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
  const result = await db.query(
    `SELECT m.id,m.body,m.created_at,m.read_at,a.role AS sender_role,a.full_name AS sender_name
     FROM conversations c JOIN messages m ON m.conversation_id=c.id
     JOIN accounts a ON a.id=m.sender_account_id
     WHERE c.request_id=$1 ORDER BY m.created_at DESC, m.id DESC LIMIT 500`,
    [item.id]
  );
  return { ok: true, messages: result.rows.reverse() };
});

app.post("/v1/requests/:id/messages", {
  preHandler: auth,
  schema: { body: { type: "object", required: ["body"], properties: { body: { type: "string", minLength: 1, maxLength: 5000 } }, additionalProperties: false } }
}, async (request, reply) => {
  const isStaff = ["technician", "admin"].includes(request.account.role);
  const item = await ownedRequest(request.params.id, request.account, isStaff);
  if (!item) return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
  const body = clean(request.body.body);
  if (!body) return fail(reply, 400, "MESSAGE_EMPTY", "Введите сообщение");

  // Save the message and notification outbox entry atomically.
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO messages (conversation_id,sender_account_id,body)
       SELECT id,$2,$3 FROM conversations WHERE request_id=$1
       RETURNING id,conversation_id,body,created_at`,
      [item.id, request.account.id, body]
    );
    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return fail(reply, 404, "CONVERSATION_NOT_FOUND", "Чат по заявке не найден");
    }
    const message = result.rows[0];
    if (isStaff) {
      const customer = await client.query(
        "SELECT id,email,email_verified_at FROM accounts WHERE id=$1",
        [item.customer_id]
      );
      if (customer.rows[0]?.email && customer.rows[0]?.email_verified_at) {
        await client.query(
          "INSERT INTO email_notifications (message_id,recipient_account_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
          [message.id, customer.rows[0].id]
        );
      }
    }
    await client.query("COMMIT");
    return reply.code(201).send({ ok: true, message });
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
});

app.post("/v1/requests/:id/read", { preHandler: auth }, async (request, reply) => {
  const item = await ownedRequest(request.params.id, request.account, ["technician", "admin"].includes(request.account.role));
  if (!item) return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
  await db.query(
    `UPDATE messages SET read_at=now()
     WHERE conversation_id=(SELECT id FROM conversations WHERE request_id=$1)
       AND sender_account_id<>$2 AND read_at IS NULL`,
    [item.id, request.account.id]
  );
  return { ok: true };
});

app.get("/v1/staff/requests", { preHandler: [auth, staffOnly] }, async request => {
  const result = await db.query(
    `SELECT r.*,a.full_name AS customer_name,a.phone_e164 AS customer_phone,a.email AS customer_email
     FROM repair_requests r JOIN accounts a ON a.id=r.customer_id
     ORDER BY CASE WHEN r.status IN ('new','in_review') THEN 0 ELSE 1 END,r.created_at DESC LIMIT 200`
  );
  return {
    ok: true,
    requests: result.rows.map(row => ({
      ...publicRequest(row),
      customer_name: row.customer_name,
      customer_phone: row.customer_phone,
      customer_email: row.customer_email
    }))
  };
});

app.patch("/v1/staff/requests/:id/status", {
  preHandler: [auth, staffOnly],
  schema: { body: { type: "object", required: ["status"], properties: {
    status: { type: "string", enum: ["new","in_review","waiting_for_customer","estimated","accepted","in_repair","completed","cancelled"] }
  }, additionalProperties: false } }
}, async (request, reply) => {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query("SELECT * FROM repair_requests WHERE id=$1 FOR UPDATE", [request.params.id]);
    if (!current.rowCount) {
      await client.query("ROLLBACK");
      return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
    }
    const labels = {
      new: "Новая", in_review: "На рассмотрении", waiting_for_customer: "Ожидает клиента",
      estimated: "Оценка готова", accepted: "Принята", in_repair: "В ремонте",
      completed: "Завершена", cancelled: "Отменена"
    };
    if (current.rows[0].status === request.body.status) {
      await client.query("COMMIT");
      return { ok: true, request: publicRequest(current.rows[0]), unchanged: true };
    }
    const updated = await client.query(
      "UPDATE repair_requests SET status=$1 WHERE id=$2 RETURNING *",
      [request.body.status, request.params.id]
    );
    const repair = updated.rows[0];
    const message = await client.query(
      `INSERT INTO messages (conversation_id,sender_account_id,body)
       SELECT id,$2,$3 FROM conversations WHERE request_id=$1
       RETURNING id`,
      [repair.id, request.account.id, "Статус заявки изменён: " + labels[request.body.status] + "."]
    );
    const customer = await client.query("SELECT id,email,email_verified_at FROM accounts WHERE id=$1", [repair.customer_id]);
    if (message.rowCount && customer.rows[0]?.email && customer.rows[0]?.email_verified_at) {
      await client.query(
        "INSERT INTO email_notifications (message_id,recipient_account_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [message.rows[0].id, customer.rows[0].id]
      );
    }
    await client.query("COMMIT");
    return { ok: true, request: publicRequest(repair) };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
});

app.patch("/v1/staff/requests/:id/estimate", {
  preHandler: [auth, staffOnly],
  schema: { body: { type: "object", required: ["minRub","maxRub"], properties: {
    minRub: { type: "integer", minimum: 0, maximum: 10000000 },
    maxRub: { type: "integer", minimum: 0, maximum: 10000000 },
    note: { type: "string", maxLength: 2000 },
    status: { type: "string", enum: ["estimated","waiting_for_customer"] }
  }, additionalProperties: false } }
}, async (request, reply) => {
  const { minRub, maxRub, note = "", status = "estimated" } = request.body;
  if (maxRub < minRub) return fail(reply, 400, "ESTIMATE_INVALID", "Верхняя граница не может быть меньше нижней");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE repair_requests SET estimate_min_rub=$1,estimate_max_rub=$2,estimate_note=$3,
        estimated_at=now(),status=$4 WHERE id=$5 RETURNING *`,
      [minRub,maxRub,clean(note),status,request.params.id]
    );
    if (!updated.rowCount) {
      await client.query("ROLLBACK");
      return fail(reply, 404, "NOT_FOUND", "Заявка не найдена");
    }
    const repair = updated.rows[0];
    const estimateText = `Предварительная оценка ремонта: ${minRub}–${maxRub} ₽.${clean(note) ? ` Комментарий мастера: ${clean(note)}` : ""} Итоговая стоимость может измениться после диагностики.`;
    const message = await client.query(
      `INSERT INTO messages (conversation_id,sender_account_id,body)
       SELECT id,$2,$3 FROM conversations WHERE request_id=$1
       RETURNING id`,
      [repair.id, request.account.id, estimateText]
    );
    const customer = await client.query("SELECT id,email,email_verified_at FROM accounts WHERE id=$1", [repair.customer_id]);
    if (customer.rows[0]?.email && customer.rows[0]?.email_verified_at && message.rowCount) {
      await client.query(
        "INSERT INTO email_notifications (message_id,recipient_account_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [message.rows[0].id, customer.rows[0].id]
      );
    }
    await client.query("COMMIT");
    return { ok: true, request: publicRequest(repair) };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
});

app.setErrorHandler((error, request, reply) => {
  request.log.error({ err: error }, "Request failed");
  if (error.validation) return reply.code(400).send({ ok: false, code: "VALIDATION_ERROR", message: "Проверьте введённые данные" });
  return reply.code(500).send({ ok: false, code: "INTERNAL_ERROR", message: "Внутренняя ошибка сервера" });
});

const port = Number(process.env.PORT || 8080);
await app.listen({ port, host: "0.0.0.0" });

const emailWorkerTimer = setInterval(() => { void processEmailNotifications(); }, 30_000);
emailWorkerTimer.unref();
void processEmailNotifications();

async function cleanupExpiredAuthRecords() {
  try {
    const [otp, sessions] = await Promise.all([
      db.query(
        "DELETE FROM otp_challenges WHERE (consumed_at IS NOT NULL AND consumed_at < now()-interval '1 day') OR expires_at < now()-interval '1 day'"
      ),
      db.query(
        "DELETE FROM account_sessions WHERE (revoked_at IS NOT NULL AND revoked_at < now()-interval '30 days') OR expires_at < now()-interval '30 days'"
      )
    ]);
    if (otp.rowCount || sessions.rowCount) {
      app.log.info({ deletedOtpChallenges: otp.rowCount, deletedSessions: sessions.rowCount }, "Expired authentication records cleaned up");
    }
  } catch (error) {
    app.log.error({ err: error }, "Authentication cleanup failed");
  }
}
const authCleanupTimer = setInterval(() => { void cleanupExpiredAuthRecords(); }, 60 * 60 * 1000);
authCleanupTimer.unref();
void cleanupExpiredAuthRecords();
