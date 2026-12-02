'use strict';
/**
 * Central configuration. Everything is read from environment variables
 * (a local .env file is loaded for convenience; GitHub Actions injects
 * variables/secrets directly).
 */
const fs = require('fs');
const path = require('path');

function loadDotEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
loadDotEnv();

const env = process.env;
// GitHub Actions passes unset secrets/vars as empty strings, so treat '' as unset.
const get = (k, d) => (env[k] !== undefined && env[k] !== '' ? env[k] : d);
const num = (k, d) => {
  const n = Number(get(k));
  return Number.isFinite(n) ? n : d;
};
const list = (k) => (get(k, '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const bool = (k, d) => (get(k) === undefined ? d : /^(1|true|yes)$/i.test(get(k)));
const wa = (n) => (n.startsWith('whatsapp:') ? n : `whatsapp:${n.startsWith('+') ? n : '+' + n}`);

function buildUrls() {
  const direct = list('BMS_URLS');
  if (direct.length) return direct;
  // Optional: URL template with {date} (YYYYMMDD) + list of dates.
  const tpl = get('BMS_URL_TEMPLATE');
  const dates = list('BMS_DATES');
  if (tpl && dates.length) return dates.map((d) => tpl.replace('{date}', d));
  return [];
}

const config = {
  movie: get('MOVIE_NAME', 'Avengers: Doomsday'),
  cinemaLabel: get('CINEMA_NAME', 'Prasads Multiplex, Hyderabad'),
  cinemaMatch: new RegExp(get('CINEMA_MATCH', 'prasads?'), 'i'),
  screenLabel: get('SCREEN_LABEL', 'PCX / Infinity Vision'),
  // A showtime counts as a "PCX show" only if this matches the pill's own text/attributes
  formatRegex: get('FORMAT_REGEX', 'PCX|P\\.C\\.X|Infinity'),
  // Max number of showtime pills that may share an ancestor carrying the format label.
  // 1 = label must belong to that single pill (strict, fewest false positives).
  formatMaxSharedPills: num('FORMAT_MAX_SHARED_PILLS', 1),

  urls: buildUrls(),

  intervalSeconds: num('CHECK_INTERVAL_SECONDS', 180),
  // 0 = a single check then exit. >0 = keep checking every interval for this many minutes.
  loopMinutes: num('LOOP_MINUTES', 0),
  navTimeoutMs: num('NAV_TIMEOUT_MS', 45000),
  maxAttempts: num('MAX_ATTEMPTS', 3),

  statePath: get('STATE_PATH', path.join(__dirname, 'data', 'state.json')),
  debugDir: get('DEBUG_DIR', path.join(__dirname, 'data', 'debug')),

  notifySeatChanges: bool('NOTIFY_SEAT_CHANGES', false),
  // Send a health alert after this many consecutive blocked / failed checks
  healthAlertAfter: num('HEALTH_ALERT_AFTER', 3),
  healthAlertCooldownHours: num('HEALTH_ALERT_COOLDOWN_HOURS', 12),

  twilio: {
    accountSid: get('TWILIO_ACCOUNT_SID'),
    authToken: get('TWILIO_AUTH_TOKEN'),
    from: get('TWILIO_WHATSAPP_FROM') ? wa(get('TWILIO_WHATSAPP_FROM')) : undefined,
    to: list('TWILIO_WHATSAPP_TO').map(wa),
  },
};

config.validate = function validate({ needUrls = true, needTwilio = true } = {}) {
  const missing = [];
  if (needUrls && !config.urls.length) missing.push('BMS_URLS (or BMS_URL_TEMPLATE + BMS_DATES)');
  if (needTwilio) {
    if (!config.twilio.accountSid) missing.push('TWILIO_ACCOUNT_SID');
    if (!config.twilio.authToken) missing.push('TWILIO_AUTH_TOKEN');
    if (!config.twilio.from) missing.push('TWILIO_WHATSAPP_FROM');
    if (!config.twilio.to.length) missing.push('TWILIO_WHATSAPP_TO');
  }
  if (missing.length) {
    throw new Error(`Missing configuration: ${missing.join(', ')}`);
  }
};

module.exports = config;
