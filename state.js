'use strict';
/**
 * Persistent state + change detection.
 *
 * State is a small JSON file. In GitHub Actions it is stored on an orphan
 * branch (`monitor-state`) between runs (see the workflow).
 *
 * Key rule: a show's stored state is only advanced to a "notifiable" new value
 * AFTER the WhatsApp message for it was accepted by Twilio. If sending fails,
 * the change is detected again on the next check (no lost alerts), and once
 * sent it is never repeated (no duplicate alerts).
 */
const fs = require('fs');
const path = require('path');

const emptyState = () => ({
  version: 1,
  shows: {},
  health: { blockedStreak: 0, errorStreak: 0, lastHealthAlertAt: null },
  lastCheckAt: null,
  lastSuccessAt: null,
});

function load(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    const base = emptyState();
    return { ...base, ...s, health: { ...base.health, ...(s.health || {}) }, shows: s.shows || {} };
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[state] unreadable (${e.message}); starting fresh`);
    return emptyState();
  }
}

function save(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file); // atomic replace
}

const todayIST = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()).replace(/-/g, '');

/** Drop shows whose date is more than a day in the past. */
function prune(state) {
  const cutoff = String(Number(todayIST()) - 1);
  for (const [k, s] of Object.entries(state.shows)) {
    if (/^\d{8}$/.test(s.date) && s.date < cutoff) delete state.shows[k];
  }
}

/**
 * Compare freshly scraped shows against stored state.
 * Returns events; each has commit() that must be called once the event has
 * been handled (notification sent, or deliberately not sent).
 * Silent updates (no event) are applied immediately.
 *
 * Event types:
 *   NEW_SHOW        – PCX show never seen before
 *   BOOKING_OPENED  – existing show went from not-available -> available
 *   SEAT_CHANGE     – seat-availability label changed (notify only if enabled)
 */
function reconcile(state, shows, nowIso) {
  const events = [];
  for (const cur of shows) {
    const prev = state.shows[cur.key];
    const stored = (extra = {}) => ({
      ...(prev || {}),
      ...cur,
      firstSeenAt: prev ? prev.firstSeenAt : nowIso,
      lastSeenAt: nowIso,
      ...extra,
    });

    if (!prev) {
      events.push({
        type: 'NEW_SHOW',
        show: cur,
        notify: true,
        commit: () => { state.shows[cur.key] = stored(); },
      });
    } else if (prev.status !== 'available' && cur.status === 'available') {
      events.push({
        type: 'BOOKING_OPENED',
        show: cur,
        previousStatus: prev.status,
        notify: true,
        commit: () => { state.shows[cur.key] = stored(); },
      });
    } else if (
      cur.status === 'available' && prev.status === 'available' &&
      prev.seatStatus && cur.seatStatus && prev.seatStatus !== cur.seatStatus
    ) {
      events.push({
        type: 'SEAT_CHANGE',
        show: cur,
        previousSeatStatus: prev.seatStatus,
        notify: false, // overridden by config.notifySeatChanges in monitor.js
        commit: () => { state.shows[cur.key] = stored(); },
      });
    } else {
      state.shows[cur.key] = stored(); // nothing to report; just refresh
    }
  }
  return events;
}

module.exports = { load, save, prune, reconcile, emptyState };
