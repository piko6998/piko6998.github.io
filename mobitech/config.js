// Публичный адрес API остаётся пустым до отдельного развёртывания.
// Локальный HTTP API разрешён только при открытии сайта с localhost.
window.MOBITECH_CONFIG = Object.freeze({
  API_BASE_URL: ""
});

const LOCAL_DEVELOPMENT_HOSTS = new Set(["localhost", "127.0.0.1"]);
const localApi = LOCAL_DEVELOPMENT_HOSTS.has(window.location.hostname)
  ? new URLSearchParams(window.location.search).get("api")
  : "";

if (
  localApi &&
  LOCAL_DEVELOPMENT_HOSTS.has(window.location.hostname) &&
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(localApi)
) {
  window.MOBITECH_CONFIG = Object.freeze({ API_BASE_URL: localApi });
}
