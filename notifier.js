'use strict';
/**
 * WhatsApp notifications via Twilio's REST API (plain fetch, no SDK needed).
 */
const config = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_BODY = 1500; // Twilio WhatsApp body limit is 1600 chars

function api(pathname) {
  return `https://api.twilio.com/2010-04-01/Accounts/${config.twilio.accountSid}/${pathname}`;
}
function authHeader() {
  const { accountSid, authToken } = config.twilio;
  return 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
}

/** Send one message to one recipient, with retry/backoff on 429/5xx/network errors. */
async function sendOne(to, body, retries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(api('Messages.json'), {
        method: 'POST',
        headers: { Authorization: authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ From: config.twilio.from, To: to, Body: body }),
        signal: AbortSignal.timeout(20000),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json.sid;
      const err = new Error(`Twilio HTTP ${res.status}: ${json.message || 'error'} (code ${json.code ?? 'n/a'})`);
      if (res.status < 500 && res.status !== 429) { err.fatal = true; throw err; }
      lastErr = err;
    } catch (e) {
      if (e.fatal) throw e;
      lastErr = e;
    }
    if (attempt < retries) await sleep(2000 * 2 ** (attempt - 1));
  }
  throw lastErr;
}

/** Send to every configured recipient. Returns true if at least one was accepted. */
async function sendWhatsApp(body) {
  const results = [];
  for (const to of config.twilio.to) {
    try {
      const sid = await sendOne(to, body);
      console.log(`[notify] accepted by Twilio for ${to} (sid ${sid})`);
      results.push({ to, sid });
    } catch (e) {
      console.error(`[notify] FAILED for ${to}: ${e.message}`);
    }
  }
  return results;
}

/** Look up asynchronous delivery status (e.g. error 63016 = outside 24h window). */
async function checkDelivery(sid, waitMs = 6000) {
  await sleep(waitMs);
  const res = await fetch(api(`Messages/${sid}.json`), {
    headers: { Authorization: authHeader() },
    signal: AbortSignal.timeout(15000),
  });
  const j = await res.json().catch(() => ({}));
  return { status: j.status, errorCode: j.error_code, errorMessage: j.error_message };
}

// ---------- message formatting ----------

const HEADER = `${config.movie.toUpperCase()} – PCX ALERT!`;

function prettyDate(yyyymmdd) {
  if (!/^\d{8}$/.test(yyyymmdd || '')) return yyyymmdd || 'Unknown';
  const d = new Date(Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8)));
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function statusLine(ev) {
  const s = ev.show;
  if (ev.type === 'BOOKING_OPENED') {
    const was = ev.previousStatus === 'sold_out' ? ' (was sold out)' : '';
    return `BOOKING OPEN${was}`;
  }
  // NEW_SHOW
  if (s.status === 'available') return 'NEW SHOW – BOOKING OPEN';
  if (s.status === 'sold_out') return 'NEW SHOW – currently SOLD OUT';
  if (s.status === 'unavailable') return 'NEW SHOW LISTED – booking not open yet';
  return 'NEW SHOW LISTED – booking status unconfirmed, check the link';
}

function showBlock(ev) {
  const s = ev.show;
  const lines = [
    `Cinema: ${config.cinemaLabel}`,
    `Screen: ${config.screenLabel}`,
    `Date: ${prettyDate(s.date)}`,
    `Time: ${s.time}`,
    `Status: ${statusLine(ev)}`,
  ];
  if (s.seatStatus && s.seatStatus !== 'AVAILABLE') lines.push(`Seats: ${s.seatStatus.replace(/_/g, ' ')}`);
  lines.push('', 'Book immediately:', s.url);
  return lines.join('\n');
}

/** Build one or more message bodies (chunked to stay under the length limit). */
function formatAlerts(events) {
  const chunks = []; // { body, events }
  let cur = { body: HEADER, events: [] };
  for (const ev of events) {
    const block = showBlock(ev);
    const next = `${cur.body}\n\n${block}`;
    if (next.length > MAX_BODY && cur.events.length) {
      chunks.push(cur);
      cur = { body: `${HEADER} (cont.)\n\n${block}`, events: [ev] };
    } else {
      cur = { body: next, events: [...cur.events, ev] };
    }
  }
  if (cur.events.length) chunks.push(cur);
  return chunks;
}

function formatHealthAlert(kind, detail) {
  const what = kind === 'blocked'
    ? 'BookMyShow is blocking or challenging automated access (captcha / access denied / rate limit). The monitor will NOT try to bypass this. Please check BookMyShow manually.'
    : 'The monitor keeps failing to read the BookMyShow page. Check the GitHub Actions logs.';
  return `⚠️ BMS MONITOR HEALTH – ${kind.toUpperCase()}\n\n${what}\n\nDetail: ${detail}\n\nThis is NOT a ticket alert.`;
}

function formatTest() {
  return `✅ TEST MESSAGE – ${config.movie} PCX monitor\n\nThis is only a test of WhatsApp delivery. No shows were detected.`;
}

module.exports = { sendWhatsApp, checkDelivery, formatAlerts, formatHealthAlert, formatTest, prettyDate };
