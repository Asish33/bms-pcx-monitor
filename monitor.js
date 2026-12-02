'use strict';
/**
 * BookMyShow PCX availability monitor.
 *
 *   node monitor.js              -> run (one check, or a loop if LOOP_MINUTES > 0)
 *   node monitor.js test-notify  -> send a clearly-labelled TEST WhatsApp message
 *   node monitor.js debug        -> dump page text/HTML/screenshot + parsed shows (for tuning)
 *
 * It only reads the publicly rendered cinema showtimes page in a normal browser.
 * It does NOT solve captchas, queue-jump, log in, spoof fingerprints or call
 * private endpoints. If BookMyShow challenges or blocks the request, the check
 * is reported as BLOCKED and nothing is retried aggressively.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const stateStore = require('./state');
const notifier = require('./notifier');

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const warn = (msg) => console.warn(`${new Date().toISOString()} WARN ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BlockedError extends Error {}
class TransientError extends Error {}

// ---------------------------------------------------------------------------
// Page extraction (runs inside the browser)
// ---------------------------------------------------------------------------
/* eslint-disable no-undef */
function extractInPage({ movie, formatSrc, cinemaSrc, maxShared }) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const fmtRe = new RegExp(formatSrc, 'i');
  const cinemaRe = new RegExp(cinemaSrc, 'i');
  const timeRe = /^(\d{1,2}):(\d{2})\s*(AM|PM)\b/i;
  const movieKey = norm(movie).toLowerCase();

  // 1. showtime "pills": deepest elements whose text starts with a clock time
  const timeEls = [...document.querySelectorAll('a,button,div,span,li,p')].filter((el) => {
    const t = norm(el.textContent);
    if (t.length > 60 || !timeRe.test(t)) return false;
    return ![...el.children].some((c) => timeRe.test(norm(c.textContent)) && norm(c.textContent).length <= 60 &&
      norm(c.textContent).length === t.length);
  });
  const pills = [];
  for (const el of timeEls) {
    const pill = el.closest('a,button,[role="button"]') || el;
    if (!pills.includes(pill)) pills.push(pill);
  }

  // 2. title elements for the target movie (deepest element containing the title)
  const titleEls = [...document.querySelectorAll('h1,h2,h3,h4,h5,a,div,span,p')].filter((el) => {
    const t = norm(el.textContent).toLowerCase();
    if (!t.includes(movieKey) || t.length > 150) return false;
    return ![...el.children].some((c) => norm(c.textContent).toLowerCase().includes(movieKey));
  });

  const pageText = norm(document.body.innerText);
  const cinemaOnPage = cinemaRe.test(pageText) || cinemaRe.test(document.title);

  const countPills = (el) => pills.filter((p) => el.contains(p)).length;
  const attrText = (el) => {
    const parts = [norm(el.innerText || el.textContent)];
    const nodes = [el, ...el.querySelectorAll('*')];
    for (const n of nodes) {
      for (const a of n.attributes || []) {
        if (['title', 'aria-label', 'alt'].includes(a.name) || a.name.startsWith('data-')) parts.push(a.value);
      }
    }
    return parts.join(' | ');
  };
  const classText = (el) => {
    const nodes = [el, ...el.querySelectorAll('*')];
    const par = el.parentElement ? [el.parentElement] : [];
    return [...nodes, ...par].map((n) => (typeof n.className === 'string' ? n.className : '')).join(' ').toLowerCase();
  };

  const results = [];
  const seen = new Set();
  for (const T of titleEls) {
    // pills that belong to this movie: after T in document order, before the next "peer" title
    const peers = [...document.querySelectorAll(T.tagName)].filter(
      (e) => e !== T && e.className === T.className && norm(e.textContent).toLowerCase() !== norm(T.textContent).toLowerCase()
    );
    const nextPeer = peers.find((e) => T.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING);
    for (const p of pills) {
      if (seen.has(p) || T.contains(p)) continue;
      if (!(T.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (nextPeer && !(nextPeer.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_PRECEDING)) continue;

      // format label: pill itself, or an ancestor that carries at most `maxShared` pills
      let fmtText = attrText(p);
      let matchedAt = 'pill';
      if (!fmtRe.test(fmtText)) {
        let anc = p.parentElement;
        for (let i = 0; i < 3 && anc && anc !== document.body; i++, anc = anc.parentElement) {
          if (countPills(anc) > maxShared) break;
          const t = attrText(anc);
          if (fmtRe.test(t)) { fmtText = t; matchedAt = `ancestor${i + 1}`; break; }
        }
      }
      const m = fmtText.match(fmtRe);
      if (!m) continue; // not a PCX show
      seen.add(p);

      const pillTxt = norm(p.innerText || p.textContent);
      const tm = pillTxt.match(timeRe);
      const time = tm ? `${tm[1].padStart(2, '0')}:${tm[2]} ${tm[3].toUpperCase()}` : pillTxt;

      const cls = classText(p);
      const lowTxt = (pillTxt + ' ' + attrText(p)).toLowerCase();
      const disabled = p.hasAttribute('disabled') || p.getAttribute('aria-disabled') === 'true';
      let status = 'unknown';
      let seatStatus = null;
      if (/sold[\s-]?out|house\s?full|housefull|unavailable|cancelled|\bsoldout\b/.test(lowTxt + ' ' + cls) || /sold|houseful/.test(cls)) {
        status = 'sold_out';
      } else if (disabled || /disabled|inactive|not-?available|coming/.test(cls)) {
        status = 'unavailable';
      } else if (/almost[\s_-]?full|few seats|almost/.test(lowTxt + ' ' + cls)) {
        status = 'available'; seatStatus = 'ALMOST_FULL';
      } else if (/fast[\s_-]?filling|filling/.test(lowTxt + ' ' + cls)) {
        status = 'available'; seatStatus = 'FILLING_FAST';
      } else if (p.href || p.querySelector('a[href]') || /available|bookable|green/.test(cls)) {
        status = 'available'; seatStatus = 'AVAILABLE';
      }
      const href = p.href || (p.querySelector('a[href]') || {}).href || null;

      results.push({
        time,
        format: m[0].toUpperCase(),
        formatMatchedAt: matchedAt,
        status,
        seatStatus,
        href,
        pillText: pillTxt.slice(0, 80),
      });
    }
  }
  return {
    results,
    diagnostics: {
      title: document.title,
      cinemaOnPage,
      pillCount: pills.length,
      movieTitleElements: titleEls.length,
    },
  };
}
/* eslint-enable no-undef */

// ---------------------------------------------------------------------------
// Fetch + parse one URL
// ---------------------------------------------------------------------------
const BLOCK_RE = /access denied|captcha|verify (that )?you are (a )?human|are you a robot|unusual traffic|request blocked|temporarily blocked|too many requests|waiting room|you are in (the )?queue|checking your browser/i;

function dateFromUrl(url) {
  const m = url.match(/(?:^|[/?=&-])(20\d{6})(?:[/?&#]|$)/);
  return m ? m[1] : 'unknown';
}

async function loadPage(browser, url) {
  const context = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  try {
    let resp;
    try {
      resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: config.navTimeoutMs });
    } catch (e) {
      throw new TransientError(`navigation failed: ${e.message.split('\n')[0]}`);
    }
    const status = resp ? resp.status() : 0;
    if (status === 403 || status === 429 || status === 401) throw new BlockedError(`HTTP ${status} from BookMyShow`);
    if (status >= 500) throw new TransientError(`HTTP ${status} from BookMyShow`);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const head = await page.evaluate(() => `${document.title} ${document.body ? document.body.innerText.slice(0, 1500) : ''}`);
    if (BLOCK_RE.test(head)) throw new BlockedError(`challenge/block page detected ("${head.slice(0, 80).replace(/\s+/g, ' ')}")`);
    return { page, context, status };
  } catch (e) {
    await context.close().catch(() => {});
    throw e;
  }
}

async function scrapeUrl(browser, url) {
  const date = dateFromUrl(url);
  const { page, context } = await loadPage(browser, url);
  try {
    const { results, diagnostics } = await page.evaluate(extractInPage, {
      movie: config.movie,
      formatSrc: config.formatRegex,
      cinemaSrc: config.cinemaMatch.source,
      maxShared: config.formatMaxSharedPills,
    });
    if (!diagnostics.cinemaOnPage) {
      warn(`cinema pattern /${config.cinemaMatch.source}/ not found on ${url} – is BMS_URLS the Prasads cinema page?`);
    }
    log(`parsed ${url} -> ${diagnostics.pillCount} showtime pills, ${diagnostics.movieTitleElements} title match(es), ${results.length} PCX show(s)`);
    return results.map((r) => ({
      key: `${date}|${r.time}|${r.format}`,
      date,
      time: r.time,
      format: r.format,
      status: r.status,
      seatStatus: r.seatStatus,
      url: r.href || url,
    }));
  } finally {
    await context.close().catch(() => {});
  }
}

async function scrapeWithRetry(browser, url) {
  let lastErr;
  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    try {
      return await scrapeUrl(browser, url);
    } catch (e) {
      if (e instanceof BlockedError) throw e; // never hammer a site that blocked us
      lastErr = e;
      warn(`attempt ${attempt}/${config.maxAttempts} failed for ${url}: ${e.message}`);
      if (attempt < config.maxAttempts) await sleep(5000 * attempt);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// One monitoring cycle
// ---------------------------------------------------------------------------
async function healthAlert(state, kind, detail) {
  const h = state.health;
  const streak = kind === 'blocked' ? h.blockedStreak : h.errorStreak;
  if (streak < config.healthAlertAfter) return;
  const last = h.lastHealthAlertAt ? Date.parse(h.lastHealthAlertAt) : 0;
  if (Date.now() - last < config.healthAlertCooldownHours * 3600 * 1000) return;
  const sent = await notifier.sendWhatsApp(notifier.formatHealthAlert(kind, detail));
  if (sent.length) {
    h.lastHealthAlertAt = new Date().toISOString();
    stateStore.save(config.statePath, state);
  }
}

async function checkOnce(browser, state) {
  const now = new Date().toISOString();
  state.lastCheckAt = now;
  const allShows = [];
  let blocked = null;
  let failed = null;

  for (const url of config.urls) {
    try {
      allShows.push(...(await scrapeWithRetry(browser, url)));
    } catch (e) {
      if (e instanceof BlockedError) { blocked = e.message; break; }
      failed = e.message;
    }
    await sleep(2000);
  }

  if (blocked) {
    state.health.blockedStreak += 1;
    warn(`BLOCKED by BookMyShow: ${blocked}. Not attempting to bypass.`);
    console.log(`::warning::BookMyShow blocked automated access: ${blocked}`);
    stateStore.save(config.statePath, state);
    await healthAlert(state, 'blocked', blocked);
    return;
  }
  state.health.blockedStreak = 0;

  if (failed && !allShows.length) {
    state.health.errorStreak += 1;
    warn(`check failed: ${failed}`);
    stateStore.save(config.statePath, state);
    await healthAlert(state, 'error', failed);
    return;
  }
  state.health.errorStreak = 0;
  state.lastSuccessAt = now;
  if (failed) warn(`some URLs failed (${failed}); processing the ones that succeeded`);

  // de-duplicate within this scrape
  const byKey = new Map();
  for (const s of allShows) byKey.set(s.key, s);
  const shows = [...byKey.values()];

  const events = stateStore.reconcile(state, shows, now);
  stateStore.prune(state);
  stateStore.save(config.statePath, state);

  if (!shows.length) log('no PCX shows listed for the monitored page(s) right now');

  const toNotify = [];
  for (const ev of events) {
    if (ev.type === 'SEAT_CHANGE' && !config.notifySeatChanges) {
      log(`seat availability changed ${ev.show.key}: ${ev.previousSeatStatus} -> ${ev.show.seatStatus} (not notified)`);
      ev.commit();
    } else {
      toNotify.push(ev);
    }
  }
  if (!toNotify.length) {
    stateStore.save(config.statePath, state);
    log(`check complete: ${shows.length} PCX show(s), no new changes`);
    return;
  }

  for (const chunk of notifier.formatAlerts(toNotify)) {
    log(`change detected: ${chunk.events.map((e) => `${e.type}:${e.show.key}:${e.show.status}`).join(', ')}`);
    const sent = await notifier.sendWhatsApp(chunk.body);
    if (sent.length) {
      chunk.events.forEach((e) => e.commit()); // only now is the change "acknowledged"
      stateStore.save(config.statePath, state);
    } else {
      warn('notification failed; change will be re-detected and retried on the next check');
    }
  }
}

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------
async function launch() {
  const { chromium } = require('playwright');
  return chromium.launch({ headless: true });
}

async function runMode() {
  config.validate({ needUrls: true, needTwilio: true });
  const state = stateStore.load(config.statePath);
  log(`monitoring "${config.movie}" – ${config.urls.length} URL(s); known shows in state: ${Object.keys(state.shows).length}`);
  const browser = await launch();
  let stop = false;
  const onSignal = () => { stop = true; log('termination signal received; finishing current check'); };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  const deadline = Date.now() + config.loopMinutes * 60 * 1000;
  try {
    for (;;) {
      try {
        await checkOnce(browser, state);
      } catch (e) {
        warn(`unexpected error in check: ${e.stack || e.message}`);
        state.health.errorStreak += 1;
        stateStore.save(config.statePath, state);
        await healthAlert(state, 'error', e.message).catch(() => {});
      }
      const next = Date.now() + config.intervalSeconds * 1000;
      if (stop || config.loopMinutes <= 0 || next > deadline) break;
      await sleep(config.intervalSeconds * 1000);
    }
  } finally {
    stateStore.save(config.statePath, state);
    await browser.close().catch(() => {});
  }
  log('run finished');
}

async function testNotifyMode() {
  config.validate({ needUrls: false, needTwilio: true });
  const sent = await notifier.sendWhatsApp(notifier.formatTest());
  if (!sent.length) { console.error('Test message could not be sent.'); process.exit(1); }
  for (const s of sent) {
    const d = await notifier.checkDelivery(s.sid).catch((e) => ({ status: `lookup failed: ${e.message}` }));
    log(`delivery status for ${s.to}: ${d.status}${d.errorCode ? ` (error ${d.errorCode}: ${d.errorMessage})` : ''}`);
    if (['failed', 'undelivered'].includes(d.status)) {
      console.error('Twilio accepted the message but WhatsApp did not deliver it. See README troubleshooting (sandbox join / 24h window).');
      process.exitCode = 1;
    }
  }
}

async function debugMode() {
  config.validate({ needUrls: true, needTwilio: false });
  fs.mkdirSync(config.debugDir, { recursive: true });
  const browser = await launch();
  try {
    for (const [i, url] of config.urls.entries()) {
      log(`debug: loading ${url}`);
      let loaded;
      try {
        loaded = await loadPage(browser, url);
      } catch (e) {
        log(`debug: ${e.constructor.name}: ${e.message}`);
        fs.writeFileSync(path.join(config.debugDir, `result-${i}.json`), JSON.stringify({ url, error: e.message, type: e.constructor.name }, null, 2));
        continue;
      }
      const { page, context } = loaded;
      try {
        const text = await page.evaluate(() => document.body.innerText);
        fs.writeFileSync(path.join(config.debugDir, `page-${i}.txt`), text);
        fs.writeFileSync(path.join(config.debugDir, `page-${i}.html`), await page.content());
        await page.screenshot({ path: path.join(config.debugDir, `page-${i}.png`), fullPage: true }).catch(() => {});
        const parsed = await page.evaluate(extractInPage, {
          movie: config.movie, formatSrc: config.formatRegex, cinemaSrc: config.cinemaMatch.source, maxShared: config.formatMaxSharedPills,
        });
        fs.writeFileSync(path.join(config.debugDir, `result-${i}.json`), JSON.stringify({ url, ...parsed }, null, 2));
        log(`debug: ${JSON.stringify(parsed.diagnostics)} -> ${parsed.results.length} PCX show(s). Files in ${config.debugDir}`);
      } finally {
        await context.close().catch(() => {});
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

if (require.main === module) {
  const mode = process.argv[2] || 'run';
  const fn = { run: runMode, 'test-notify': testNotifyMode, debug: debugMode }[mode];
  if (!fn) { console.error(`Unknown mode "${mode}". Use: run | test-notify | debug`); process.exit(2); }
  fn().catch((e) => {
    console.error(`FATAL: ${e.message}`);
    process.exit(1);
  });
}

module.exports = { extractInPage, dateFromUrl };
