'use strict';
const assert = require('assert');
const s = require('../state');

const show = (o = {}) => ({ key: '20261218|07:30 PM|PCX', date: '20261218', time: '07:30 PM', format: 'PCX', status: 'unavailable', seatStatus: null, url: 'u', ...o });
const now = () => new Date().toISOString();
const st = s.emptyState();

// 1. new show -> NEW_SHOW, not stored until commit
let ev = s.reconcile(st, [show()], now());
assert.equal(ev.length, 1); assert.equal(ev[0].type, 'NEW_SHOW');
assert.equal(Object.keys(st.shows).length, 0, 'must not store before notification succeeds');
// failed send => re-detected next check
ev = s.reconcile(st, [show()], now());
assert.equal(ev.length, 1);
ev[0].commit();

// 2. unchanged => no event (no duplicate alert)
ev = s.reconcile(st, [show()], now());
assert.equal(ev.length, 0);

// 3. unavailable -> available => BOOKING_OPENED once
ev = s.reconcile(st, [show({ status: 'available', seatStatus: 'AVAILABLE' })], now());
assert.equal(ev.length, 1); assert.equal(ev[0].type, 'BOOKING_OPENED');
ev[0].commit();
ev = s.reconcile(st, [show({ status: 'available', seatStatus: 'AVAILABLE' })], now());
assert.equal(ev.length, 0);

// 4. seat change when available => SEAT_CHANGE
ev = s.reconcile(st, [show({ status: 'available', seatStatus: 'FILLING_FAST' })], now());
assert.equal(ev.length, 1); assert.equal(ev[0].type, 'SEAT_CHANGE'); ev[0].commit();

// 5. sold out silently recorded, then available again => alert
ev = s.reconcile(st, [show({ status: 'sold_out' })], now()); assert.equal(ev.length, 0);
ev = s.reconcile(st, [show({ status: 'available', seatStatus: 'AVAILABLE' })], now());
assert.equal(ev[0].type, 'BOOKING_OPENED'); assert.equal(ev[0].previousStatus, 'sold_out');

// 6. show disappearing does not alert or delete
ev = s.reconcile(st, [], now()); assert.equal(ev.length, 0);
assert.ok(st.shows['20261218|07:30 PM|PCX']);

// 7. prune old dates
st.shows.old = show({ key: 'old', date: '20200101' }); s.prune(st); assert.ok(!st.shows.old);
console.log('state tests passed');
