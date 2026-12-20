import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../../mobitech/account.html", import.meta.url), "utf8");
const js = await readFile(new URL("../../mobitech/account.js", import.meta.url), "utf8");
const config = await readFile(new URL("../../mobitech/config.js", import.meta.url), "utf8");
const home = await readFile(new URL("../../mobitech/index.html", import.meta.url), "utf8");
const privacy = await readFile(new URL("../../mobitech/privacy.html", import.meta.url), "utf8");

test("customer portal includes authentication, profile, requests, and chat", () => {
  for (const id of ["authForm","phone","otpCode","privacyAccepted","profileForm","emailForm","requestForm","requestList","messagesBox","messageForm"]) {
    assert.ok(html.includes('id="' + id + '"'), "Missing portal element: " + id);
  }
  for (const route of ["/v1/auth/otp/start","/v1/auth/otp/verify","privacyAccepted","/v1/me/email/start","/v1/me/email/verify","/v1/requests","/messages"]) {
    assert.ok(js.includes(route), "Missing API integration: " + route);
  }
  assert.ok(!html.includes(`id="photos"`));
  assert.ok(!js.includes("uploadPhotos"));
});

test("technician workspace is role-gated in the client and API paths", () => {
  assert.ok(html.includes('id="staffPanel"'));
  assert.ok(html.includes('id="saveEstimate"'));
  assert.ok(js.includes('["technician","admin"].includes(p.role)'));
  assert.ok(js.includes("/v1/staff/requests"));
  assert.ok(js.includes("/v1/staff/requests/"));
});

test("static site does not contain API credentials", () => {
  assert.match(config, /API_BASE_URL:\s*""/);
  assert.doesNotMatch(config, /password|secret|api[_-]?key|token/i);
});

test("HTTP API override is allowed only on localhost and only to loopback", () => {
  assert.ok(config.includes('new Set(["localhost", "127.0.0.1"])'));
  assert.ok(config.includes("new URLSearchParams(window.location.search).get(\"api\")"));
  assert.ok(config.includes("127\\.0\\.0\\.1"));
  assert.ok(config.includes('API_BASE_URL: ""'));
  assert.ok(js.includes('const localWebsite = ["localhost", "127.0.0.1"].includes(window.location.hostname)'));
  assert.ok(js.includes("localApi"));
});

test("SMS login includes the privacy consent flag", () => {
  assert.ok(js.includes("body:{phone,privacyAccepted:true}"));
});

test("homepage links to the account and privacy page is clearly marked as a draft", () => {
  assert.ok(home.includes('href="./account.html"'));
  assert.ok(privacy.includes("Черновик для владельца сервисного центра"));
  assert.ok(privacy.includes("[указать"));
});

test("open request detail refreshes status and preliminary estimate", () => {
  assert.ok(js.includes('id="requestStatusDisplay"'));
  assert.ok(js.includes('id="estimateDisplay"'));
  assert.ok(js.includes("refreshSelectedRequest(id)"));
  assert.ok(js.includes("API_BASE_INVALID"));
  assert.ok(js.includes("API должен использовать HTTPS") || js.includes("API_BASE_INVALID"));
});
