#!/usr/bin/env node
/* Travellers 1969 - migration v312 (stop relations).  DRY RUN by default: reads the trip, writes NOTHING.
 *
 *   node t69_migrate_v312b.js                      dry run (prints the plan, writes nothing, prints the data fingerprint)
 *   node t69_migrate_v312b.js --apply --expect <fingerprint>   apply (only when the data is still exactly what the dry run saw)
 *   node t69_migrate_v312b.js --rollback <journalId>          put every changed field back from the journal
 *
 * What it does (and nothing else):
 *   1  baseStopId on every side trip / hotel line  (from the list position; each one is checked against dates and distance)
 *   2  sharedBoundaryId on both records of every border stop; empty fields are filled from the twin (never overwritten,
 *      never cost / extras / noCost)
 *   3  the two verified Utah links (RUC-726, RUC-839)
 *   4  orphan date records: first archived (complete copy) in trips/<trip>/archive/<journalId>, then removed
 *   5  layout signature on every segment (lets the planner and the connector tell a real link change from an old app that reshuffled the list)
 *   Before anything is written: a full snapshot of the trip goes to a local file (snapshot_<journalId>.json).
 *   A field that changed since the dry run is NOT touched (skipped and listed). Rollback is exact (journal).
 * Every change is written to trips/<trip>/archive/<journalId> first (old values), so --rollback is exact.
 * It never deletes a stop, never moves a stop, never changes a date that belongs to a stop in its own segment.
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const RULES = require('../functions/t69_rules.js');
const TRIP_DEFAULT = 'XNJUElNp0hby9YgO2s3x';
const UTAH_FIX = { 'RUC-726': 'sUijPzeUaMcMTlXIBBBi', 'RUC-839': 'gWkrLU3Kf8OBafh5qqO3' };
const FILL = ['category', 'status', 'pass', 'freeStay', 'mealsIn', 'booked', 'sourceSheet', 'sourceRow']; // NOT noCost/cost/extras: they change the budget
const isSide = st => st && (st.sideKind === 'trip' || st.sideKind === 'hotel' || st.sideKind === 'alt');
const empty = v => v === undefined || v === null || v === '' || v === false || v === 0;
const num = v => { const n = parseFloat(v); return isNaN(n) ? null : n; };
const km = (a, b) => { const p = Math.PI / 180, la1 = num(a.lat), lo1 = num(a.lng), la2 = num(b.lat), lo2 = num(b.lng); if ([la1, lo1, la2, lo2].some(x => x === null)) return null;
  const h = Math.sin((la2 - la1) * p / 2) ** 2 + Math.cos(la1 * p) * Math.cos(la2 * p) * Math.sin((lo2 - lo1) * p / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const pd = s => { const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : null; };
const same = (a, b) => a.name === b.name && Math.abs(num(a.lat) - num(b.lat)) < 2e-4 && Math.abs(num(a.lng) - num(b.lng)) < 2e-4;

/* ---------- the plan (pure function: trip data in, list of operations out) ---------- */
function plan(trip, libraryHas) {
  const segs = trip.segments.slice().sort((a, b) => (+a.order || 0) - (+b.order || 0));
  const ops = [], review = [], archive = [], stats = {};
  const bump = k => { stats[k] = (stats[k] || 0) + 1; };
  segs.forEach(s => s.stops.sort((a, b) => (+a.order || 0) - (+b.order || 0)));
  // 1. baseStopId
  segs.forEach(s => {
    let base = null;
    s.stops.forEach((st, i) => {
      if (i === 0 || !isSide(st)) { base = st; return; }
      const flags = [], k = km(base, st), sd = s.stopDates || {}, br = sd[base.id] || {}, sr = sd[st.id] || {};
      const a = pd(br.arrivalDate), b = pd(br.departureDate), x = pd(sr.arrivalDate);
      if (x && a && b && !(a <= x && x <= b)) flags.push(`own date ${sr.arrivalDate} outside the stay ${br.arrivalDate}-${br.departureDate}`);
      if (k !== null && k > 250) flags.push(`${Math.round(k)} km from base`);
      if (st.baseStopId === base.id) { bump('base-already-set'); return; }
      ops.push({ type: 'set', seg: s.id, stop: st.id, fields: { baseStopId: base.id }, why: 'base from list position' });
      if (flags.length) { review.push({ stop: st.name, code: st.code, base: base.name, flags }); bump('base-review'); } else bump('base-auto');
    });
  });
  // 2. shared borders
  const lastMain = s => { for (let i = s.stops.length - 1; i > 0; i--) if (!isSide(s.stops[i])) return s.stops[i]; return s.stops[0]; };
  for (let n = 0; n + 1 < segs.length; n++) {
    const a = lastMain(segs[n]), b = segs[n + 1].stops[0];
    if (!a || !b) continue;
    if (!same(a, b)) { review.push({ border: `${segs[n].id} -> ${segs[n + 1].id}`, problem: `"${a.name}" is not "${b.name}"` }); bump('border-mismatch'); continue; }
    const id = a.sharedBoundaryId || b.sharedBoundaryId || ('sb_' + String(a.id).slice(-8));
    const fa = {}, fb = {};
    if (a.sharedBoundaryId !== id) fa.sharedBoundaryId = id;
    if (b.sharedBoundaryId !== id) fb.sharedBoundaryId = id;
    FILL.forEach(f => {
      if (String(a[f]) === String(b[f]) || (empty(a[f]) && empty(b[f]))) return;
      if (empty(a[f]) && !empty(b[f])) fa[f] = b[f]; else if (empty(b[f]) && !empty(a[f])) fb[f] = a[f];
      else { review.push({ border: a.name, field: f, a: a[f], b: b[f], problem: 'differs on both sides, left untouched' }); bump('border-conflict'); }
    });
    if (!empty(a.noCost) !== !empty(b.noCost)) { review.push({ border: a.name, field: 'noCost', a: a.noCost, b: b.noCost, problem: 'differs; it changes the budget, left untouched' }); bump('border-noCost'); }
    if (!empty(a.cost) && !empty(b.cost)) { review.push({ border: a.name, field: 'cost', problem: 'price on both records; counted once since v311, left untouched' }); bump('border-price-both'); }
    if (Object.keys(fa).length) ops.push({ type: 'set', seg: segs[n].id, stop: a.id, fields: fa, why: 'border' });
    if (Object.keys(fb).length) ops.push({ type: 'set', seg: segs[n + 1].id, stop: b.id, fields: fb, why: 'border' });
    bump('borders');
  }
  // 3. verified links
  segs.forEach(s => s.stops.forEach(st => { const nw = UTAH_FIX[st.code]; if (nw && st.sourceRow !== nw) {
    if (libraryHas('utah', nw)) { ops.push({ type: 'set', seg: s.id, stop: st.id, fields: { sourceRow: nw, sourceSheet: 'Utah' }, why: 'verified link ' + st.code }); bump('links'); }
    else review.push({ stop: st.name, code: st.code, problem: 'new library id not found, left untouched' }); } }));
  // 4. orphan dates (a date record whose stop is not in that segment)
  const where = {}; segs.forEach(s => s.stops.forEach(st => { (where[st.id] = where[st.id] || []).push(s.id); }));
  segs.forEach(s => {
    const ids = new Set(s.stops.map(x => x.id)), sd = s.stopDates || {}, keys = Object.keys(sd).filter(k => !ids.has(k));
    if (!keys.length) return;
    keys.forEach(k => {
      let cls = 'stop id gone';
      if (where[k]) { const o = segs.find(x => x.id === where[k][0]), ov = (o.stopDates || {})[k];
        cls = !ov ? 'moved, new segment has no date record' : (JSON.stringify(ov) === JSON.stringify(sd[k]) ? 'moved, same dates in the new segment' : 'moved, DIFFERENT dates in the new segment (new segment leads)'); }
      archive.push({ seg: s.id, key: k, class: cls, record: sd[k] }); bump('orphan:' + cls);
    });
    ops.push({ type: 'removeDates', seg: s.id, keys, why: 'orphan date records (archived first)' });
  });
  segs.forEach(s => { ops.push({ type: 'sig', seg: s.id, why: 'layout signature' }); bump('layoutSig'); });
  return { ops, review, archive, stats };
}
/* a date record of a MOVED stop whose new segment has no record is never removed: it is copied there instead */
function protectLonely(p, trip) {
  const lonely = p.archive.filter(a => a.class === 'moved, new segment has no date record');
  if (!lonely.length) return p;
  p.ops.forEach(o => { if (o.type === 'removeDates') o.keys = o.keys.filter(k => !lonely.some(l => l.seg === o.seg && l.key === k)); });
  p.review.push({ problem: lonely.length + ' orphan date record(s) belong to a moved stop whose new segment has no record: NOT removed', keys: lonely.map(l => l.key) });
  return p;
}
const canon = v => Array.isArray(v) ? v.map(canon) : (v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const fingerprint = trip => crypto.createHash('sha1').update(JSON.stringify(canon(trip.segments.slice().sort((a, b) => a.id < b.id ? -1 : 1).map(s => ({ id: s.id, order: s.order, stopDates: s.stopDates || {}, stops: s.stops.slice().sort((a, b) => a.id < b.id ? -1 : 1) }))))).digest('hex').slice(0, 16);

/* ---------- apply / rollback against an adapter (Firestore or in-memory) ---------- */
/* the value the plan saw for a field (to detect changes made after the dry run) */
const seen = (trip, segId, stopId, k) => { const sg = trip.segments.find(x => x.id === segId), st = sg && sg.stops.find(x => x.id === stopId); return st && st[k] !== undefined ? st[k] : null; };
const sameVal = (a, b) => JSON.stringify(canon(a === undefined ? null : a)) === JSON.stringify(canon(b === undefined ? null : b));
async function pmap(arr, n, fn) { const out = new Array(arr.length); let i = 0, done = 0; await Promise.all(Array.from({ length: Math.min(n, arr.length) }, async () => { while (i < arr.length) { const k = i++; out[k] = await fn(arr[k], k); done++; if (done % 50 === 0) process.stdout.write('.'); } })); return out; }
async function apply(ad, tripId, p, journalId, trip) {
  const journal = { id: journalId, at: new Date().toISOString(), trip: tripId, changes: [], archive: p.archive, skipped: [] };
  const todo = [];
  console.log('Checking', p.ops.length, 'operations against the live data (in parallel)...');
  const cur0 = await pmap(p.ops, 20, async o => o.type === 'set' ? ad.getStop(tripId, o.seg, o.stop) : o.type === 'removeDates' ? ad.getStopDates(tripId, o.seg) : ad.getSegSig(tripId, o.seg));
  p.ops.forEach((o, ix) => {
    const cur = cur0[ix];
    if (o.type === 'set') {
      if (!cur) { journal.skipped.push({ op: o, why: 'stop no longer exists' }); return; }
      const changed = trip ? Object.keys(o.fields).filter(k => !sameVal(cur[k], seen(trip, o.seg, o.stop, k))) : [];
      if (changed.length) { journal.skipped.push({ op: o, why: 'changed since the dry run: ' + changed.join(',') }); return; }
      const old = {}; Object.keys(o.fields).forEach(k => { old[k] = Object.prototype.hasOwnProperty.call(cur, k) ? cur[k] : null; });
      journal.changes.push({ type: 'set', seg: o.seg, stop: o.stop, old, had: Object.keys(o.fields).filter(k => Object.prototype.hasOwnProperty.call(cur, k)) });
      todo.push(o);
    } else if (o.type === 'removeDates') {
      const old = {}; o.keys.forEach(k => { if (cur && k in cur) old[k] = cur[k]; });
      journal.changes.push({ type: 'removeDates', seg: o.seg, old }); todo.push(o);
    } else if (o.type === 'sig') {
      journal.changes.push({ type: 'sig', seg: o.seg, old: cur }); todo.push(o);
    }
  });
  console.log('\nSaving the undo journal first...');
  await ad.saveJournal(tripId, journalId, journal);          // the journal is written BEFORE anything changes
  console.log('Writing', todo.length, 'changes...');
  await pmap(todo.filter(o => o.type === 'set'), 10, o => ad.setStopFields(tripId, o.seg, o.stop, o.fields));
  const byseg = {}; todo.filter(o => o.type === 'removeDates').forEach(o => { (byseg[o.seg] = byseg[o.seg] || []).push(...o.keys); });
  for (const sg of Object.keys(byseg)) await ad.removeStopDates(tripId, sg, byseg[sg]);
  console.log('\nWriting layout signatures...');
  const now = await ad.load(tripId);
  for (const o of todo.filter(o => o.type === 'sig')) { const sg = now.segments.find(x => x.id === o.seg); sg.stops.sort((a, b) => (+a.order || 0) - (+b.order || 0)); await ad.setSegSig(tripId, o.seg, RULES.layoutSig(sg)); }
  return journal;
}
async function rollback(ad, tripId, journalId) {
  const j = await ad.getJournal(tripId, journalId); if (!j) throw new Error('journal not found');
  for (const c of j.changes.slice().reverse()) {
    if (c.type === 'set') { const restore = {}, del = []; Object.keys(c.old).forEach(k => { if (c.had.includes(k)) restore[k] = c.old[k]; else del.push(k); }); await ad.setStopFields(tripId, c.seg, c.stop, restore, del); }
    else if (c.type === 'sig') await ad.setSegSig(tripId, c.seg, c.old);
    else await ad.restoreStopDates(tripId, c.seg, c.old);
  }
  return j.changes.length;
}
/* verification after apply */
function verify(trip) {
  const bad = [], segs = trip.segments.slice().sort((a, b) => (+a.order || 0) - (+b.order || 0));
  segs.forEach(s => { s.stops.sort((a, b) => (+a.order || 0) - (+b.order || 0)); let base = null;
    s.stops.forEach((st, i) => { if (i === 0 || !isSide(st)) { base = st; return; } if (st.baseStopId !== base.id) bad.push('baseStopId ' + st.name); }); });
  for (let n = 0; n + 1 < segs.length; n++) { const a = segs[n].stops.slice().reverse().find((x, i, arr) => !isSide(x)), b = segs[n + 1].stops[0];
    if (a && b && same(a, b) && a.sharedBoundaryId !== b.sharedBoundaryId) bad.push('boundary ' + a.name); }
  segs.forEach(s => { if (s.layoutSig !== RULES.layoutSig(s)) bad.push('layoutSig ' + s.id); });
  return bad;
}

/* ---------- Firestore adapter ---------- */
function firestoreAdapter() {
  let admin; try { admin = require('../functions/node_modules/firebase-admin'); } catch (e) { admin = require('firebase-admin'); }
  if (process.env.FIRESTORE_EMULATOR_HOST) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-t69' });
  else if (fs.existsSync(__dirname + '/../functions/service-account-key.json')) admin.initializeApp({ credential: admin.credential.cert(require('../functions/service-account-key.json')) });
  else admin.initializeApp({ projectId: 'travellers-1969-b3a8e' });
  const db = admin.firestore(), FV = admin.firestore.FieldValue, T = id => db.collection('trips').doc(id);
  return {
    async load(tripId) {
      const segSnap = await T(tripId).collection('segments').get(), segments = [];
      for (const d of segSnap.docs) { const st = await d.ref.collection('stops').get();
        segments.push({ id: d.id, ...d.data(), stops: st.docs.map(x => ({ id: x.id, ...x.data() })) }); }
      return { segments };
    },
    async exists(region, id) { return (await db.doc(`locations/${region}/items/${id}`).get()).exists; },
    async getStop(t, s, st) { const d = await T(t).collection('segments').doc(s).collection('stops').doc(st).get(); return d.exists ? d.data() : null; },
    async getStopDates(t, s) { const d = await T(t).collection('segments').doc(s).get(); return (d.data() || {}).stopDates || {}; },
    async getSegSig(t, s) { const d = await T(t).collection('segments').doc(s).get(); const v = (d.data() || {}).layoutSig; return v === undefined ? null : v; },
    async setSegSig(t, s, v) { await T(t).collection('segments').doc(s).update({ layoutSig: (v === null || v === undefined) ? FV.delete() : v }); },
    async saveJournal(t, id, j) { await T(t).collection('archive').doc(id).set({ json: JSON.stringify(j), at: j.at, kind: 'migration v312', changes: j.changes.length }); },
    async getJournal(t, id) { const d = await T(t).collection('archive').doc(id).get(); return d.exists ? JSON.parse(d.data().json) : null; },
    async setStopFields(t, s, st, fields, del) { const u = { ...fields }; (del || []).forEach(k => { u[k] = FV.delete(); }); await T(t).collection('segments').doc(s).collection('stops').doc(st).update(u); },
    async removeStopDates(t, s, keys) { const ref = T(t).collection('segments').doc(s), d = await ref.get(), sd = { ...((d.data() || {}).stopDates || {}) }; keys.forEach(k => delete sd[k]); await ref.update({ stopDates: sd }); },
    async restoreStopDates(t, s, old) { const ref = T(t).collection('segments').doc(s), d = await ref.get(), sd = { ...((d.data() || {}).stopDates || {}), ...old }; await ref.update({ stopDates: sd }); },
  };
}

module.exports = { plan, protectLonely, fingerprint, apply, rollback, verify, canon, firestoreAdapter };

if (require.main === module) (async () => {
  const arg = n => { const i = process.argv.indexOf(n); return i < 0 ? null : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
  const tripId = arg('--trip') || TRIP_DEFAULT, ad = firestoreAdapter();
  if (arg('--rollback')) { const n = await rollback(ad, tripId, arg('--rollback')); console.log('Rolled back', n, 'changes.'); return; }
  const trip = await ad.load(tripId), fp = fingerprint(trip);
  const libs = new Set(); for (const [c, id] of Object.entries(UTAH_FIX)) if (await ad.exists('utah', id)) libs.add('utah/' + id);
  const p = protectLonely(plan(trip, (r, id) => libs.has(r + '/' + id)), trip);
  console.log('Trip', tripId, '-', trip.segments.length, 'segments,', trip.segments.reduce((n, s) => n + s.stops.length, 0), 'stops');
  console.log('Data fingerprint:', fp); console.log('Plan:', JSON.stringify(p.stats, null, 1)); console.log('Operations:', p.ops.length, '- for review (NOT changed):', p.review.length);
  p.review.slice(0, 40).forEach(r => console.log('  review', JSON.stringify(r)));
  if (!arg('--apply')) { console.log('\nDRY RUN - nothing was written. To apply: node t69_migrate_v312b.js --apply --expect ' + fp); return; }
  if (arg('--expect') !== fp) { console.error('STOP: the data changed since the dry run (fingerprint ' + fp + ' is not ' + arg('--expect') + '). Nothing written.'); process.exit(2); }
  const jid = 'mig312_' + new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const snapFile = 'snapshot_' + jid + '.json'; fs.writeFileSync(snapFile, JSON.stringify(trip)); console.log('Snapshot of the whole trip saved in', snapFile);
  const j = await apply(ad, tripId, p, jid, trip), after = await ad.load(tripId), bad = verify(after);
  if (j.skipped.length) console.log('SKIPPED (changed since the dry run, left alone):', j.skipped.length, JSON.stringify(j.skipped.slice(0, 5)));
  console.log('Applied', j.changes.length, 'changes. Journal:', jid, bad.length ? ('VERIFY PROBLEMS: ' + bad.slice(0, 10).join('; ')) : '- verified, links and borders consistent.');
  console.log('Undo with: node t69_migrate_v312b.js --rollback ' + jid);
})().catch(e => { console.error(e); process.exit(1); });
