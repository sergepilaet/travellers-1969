'use strict';
/* Travellers 1969 — private access for ChatGPT (v5, 8 Dec 2026) — FULL edit rights on the trip data
   v5: the lists of categories, status values, seasons and subcategories (config/appSettings — only these four list fields are readable, nothing else of config):
       op lists = read them. addPlace / patchPlace now CHECK category, status, season and subcategory against the lists (spelling is corrected to the list's
       spelling; an unknown value is refused with the allowed values; remarks belong in notes). op addListValue creates a new value in a list — only with sergeOk:true
       (= Serge said yes in the chat). places now also returns status and season (and notes with withNotes:true).
   v4: understands Planner v311/v312 and applies the SAME integrity rules as the planner (shared module t69_rules.js):
       baseStopId / stop order / excursion groups / shared borders (sharedBoundaryId) / alternative stays (sideKind 'alt', op selectAlt)
       / privacy 'hide wins' / orphan dates / no double costs. Every structural write is done in memory, normalised, then written
       as ONE diff (only changed fields), after an automatic backup. Optional requestId makes a write safe to repeat (no duplicates).
       New: selectAlt, integrity; route/segment now carry the relation fields; deleteStop refuses to orphan side trips (cascade:true);
       moveStop moves a stop together with its side trips (block:false = alone); patch supports ifBefore:{field:value}.
   v3: same as v2 for ChatGPT; the trip-editing operations are now shared with claudeAccess v7 (exports.shared),
       so every log line / backup says who did it (chatgpt or claude).
   Separate function from claudeAccess, own key (functions/.env → GPT_KEY=…, never in GitHub).
   To shut ChatGPT out: change or remove the GPT_KEY line and redeploy gptAccess. Claude's access is not touched.
   Each operation has its own address (…/gptAccess/route, …/gptAccess/addStop …); key in header x-gpt-key.
   Trip data (trips → segments → stops, stop dates): read, change any field, add / move / reorder / delete stops,
   add / delete segments, restore a backup. Places list: read, add, change any field, move to the bin and back.
   Not reachable (not trip data): newsletter subscribers, config/keys, the app code.
   SAFETY: a full trip backup is made automatically before the first change and again after 30 minutes of changes;
   restoreBackup itself first saves a backup of the current state, so every restore can be undone.
   Deleted places go to the bin (locationsTrash). Every change goes to claudeLog with by:"chatgpt" (before/after). */
const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const crypto = require('crypto');
const R = require('./t69_rules.js');

const DMY = /^(\d{2}\/\d{2}\/\d{4})?$/, HM = /^(\d{1,2}:\d{2})?$/, ID = /^[A-Za-z0-9_-]{1,80}$/;
const TRIP_DOC = /^trips\/[A-Za-z0-9_-]+(\/segments\/[A-Za-z0-9_-]+(\/stops\/[A-Za-z0-9_-]+)?)?$/;

function keyOk(k) {
  const want = process.env.GPT_KEY || '';
  if (want.length < 24 || typeof k !== 'string' || !k) return false;
  const a = crypto.createHash('sha256').update(k).digest(), b = crypto.createHash('sha256').update(want).digest();
  return crypto.timingSafeEqual(a, b);
}
function id(v, what) { v = String(v == null ? '' : v); if (!ID.test(v)) throw new Error(what + ': missing or not a valid id'); return v; }
function region(v) { const r = String(v || '').toLowerCase().trim(); if (!/^[a-z0-9 _-]{2,40}$/.test(r)) throw new Error('region: a state or province in lowercase, e.g. idaho, british columbia'); return r; }
function plain(v) {
  if (v === null || v === undefined) return v === undefined ? null : v;
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v === 'object') {
    if (typeof v.toDate === 'function') return v.toDate().toISOString();
    const o = {}; Object.keys(v).forEach(k => { o[k] = plain(v[k]); }); return o;
  }
  return v;
}
function km(a, b) {
  if (!a || !b || !isFinite(a.lat) || !isFinite(b.lat) || !isFinite(a.lng) || !isFinite(b.lng)) return null;
  const R = 6371, r = x => x * Math.PI / 180, dLa = r(b.lat - a.lat), dLo = r(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLo / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}
function newId(p) { return p + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6); }
function noObjIds(f) { if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('fields must be an object'); const o = Object.assign({}, f); delete o.id; return o; }
async function commitAll(db, ops) {   /* ops: [ [ref, 'set'|'del', data] ] in batches of 400 */
  for (let i = 0; i < ops.length; i += 400) {
    const b = db.batch();
    ops.slice(i, i + 400).forEach(([ref, kind, data, opt]) => { if (kind === 'del') b.delete(ref); else b.set(ref, data, opt || {}); });
    await b.commit();
  }
}

async function dumpTrip(db, trip) {
  const tref = db.collection('trips').doc(trip), t = await tref.get();
  if (!t.exists) throw new Error('trip not found: ' + trip);
  const segs = (await tref.collection('segments').get()).docs.map(d => ({ id: d.id, ref: d.ref, d: d.data() || {} }))
    .sort((a, b) => (a.d.order || 0) - (b.d.order || 0));
  const out = { trip: Object.assign({ id: t.id }, plain(t.data())), segments: [] };
  for (const s of segs) {
    const stops = (await s.ref.collection('stops').get()).docs.map(d => Object.assign({ id: d.id }, plain(d.data())))
      .sort((a, b) => (a.order || 0) - (b.order || 0));
    out.segments.push(Object.assign({ id: s.id }, plain(s.d), { stops }));
  }
  return out;
}
async function segStops(db, trip, seg) {
  const ref = db.doc('trips/' + trip + '/segments/' + seg), s = await ref.get();
  if (!s.exists) throw new Error('segment not found: ' + seg + ' (use route with seg to get the segId)');
  const stops = (await ref.collection('stops').get()).docs.map(d => ({ id: d.id, ref: d.ref, d: d.data() || {} })).sort((a, b) => (a.d.order || 0) - (b.d.order || 0));
  return { ref, data: s.data() || {}, stops };
}
function renumber(ops, stops) { stops.forEach((s, i) => { if ((s.d.order || 0) !== i + 1) ops.push([s.ref, 'set', { order: i + 1 }, { merge: true }]); }); }
async function backup(db, trip, reason) {
  const d = await dumpTrip(db, trip);
  const at = new Date().toISOString(), bid = at.replace(/[^0-9]/g, '').slice(0, 17) + Math.random().toString(36).slice(2, 4);   /* unique even within one second */
  const mk = slim => d.segments.map(s => ({ id: s.id, name: s.name || '', customLabel: s.customLabel || '', order: s.order || 0, color: s.color || '',
    stopDates: s.stopDates || {}, stops: s.stops.map(x => { if (!slim) return x; const y = Object.assign({}, x); delete y.autoPostsJson; delete y.postsJson; return y; }) }));
  let segs = mk(false), json = JSON.stringify({ trip, at, reason, segments: segs });
  if (json.length > 900000) { segs = mk(true); json = JSON.stringify({ trip, at, reason: reason + ' (without post links: too big)', segments: segs }); }
  if (json.length > 1000000) throw new Error('trip too big for one backup document');
  const n = segs.reduce((a, s) => a + s.stops.length, 0);
  await db.doc('trips/' + trip + '/backups/' + bid).set({ json, reason, at, stops: n });
  return { id: bid, stops: n, at };
}
async function autoBackup(db, trip, who) {
  const last = await db.collection('trips/' + trip + '/backups').orderBy('at', 'desc').limit(1).get();
  if (!last.empty) { const b = last.docs[0].data() || {}; if (Date.now() - Date.parse(b.at || 0) < 30 * 60000) return { id: last.docs[0].id, reused: true }; }
  return backup(db, trip, 'auto: before a change by ' + WHO[who]);
}
const WHO = { chatgpt: 'ChatGPT', claude: 'Claude' };
async function log(db, who, entry) {
  try { await db.collection('claudeLog').add(Object.assign({ at: new Date().toISOString(), by: who }, entry)); } catch (e) { console.error('claudeLog', e); }
}
async function nextCode(db, trip) {
  const ref = db.doc('trips/' + trip);
  return db.runTransaction(async tx => {
    const t = (await tx.get(ref)).data() || {}, n = (parseInt(t.codeSeq, 10) || 0) + 1;
    tx.set(ref, { codeSeq: n }, { merge: true });
    return (t.code || 'T') + '-' + String(n).padStart(3, '0');
  });
}
function stopFromPlace(r, pid, p) {
  return { name: p.name || '', state: p.state || '', lat: p.lat || 0, lng: p.lng || 0, category: p.category || '', status: p.status || 'Planning',
    plannedDate: null, visitedDate: null, hidePublic: false, showPublic: true, sourceSheet: p.state || r, sourceRow: pid };
}

/* ================= v5: the lists (category / status / season / subcategory) ================= */
const LIST_OF = { category: 'categories', status: 'statusValues', season: 'seasonValues' };
async function readLists(db) {
  const d = (await db.doc('config/appSettings').get()).data() || {}, arr = k => (Array.isArray(d[k]) ? d[k].map(String) : []), subs = {};
  Object.keys(d.subcategories || {}).forEach(c => { subs[c] = Array.isArray(d.subcategories[c]) ? d.subcategories[c].map(String) : []; });
  return { categories: arr('categories'), statusValues: arr('statusValues'), seasonValues: arr('seasonValues'), subcategories: subs, categoryColors: d.categoryColors || {} };
}
const pickList = (list, v) => { const s = String(v).trim().toLowerCase(); return list.find(x => x.trim().toLowerCase() === s) || null; };
/* returns the fields with list values spelled as in the list; refuses a value that is not in the list (a value that is unchanged is never checked) */
async function checkListValues(db, f, old) {
  old = old || {};
  const keys = ['category', 'status', 'season', 'subcategory'].filter(k => k in f && f[k] !== null && f[k] !== undefined && String(f[k]).trim() !== '' && String(f[k]).trim() !== String(old[k] === undefined ? '' : old[k]).trim());
  if (!keys.length) return f;
  const L = await readLists(db), out = Object.assign({}, f), bad = [];
  const how = (k, v, type, allowed) => k + ' "' + v + '" is not in the list. Allowed: ' + (allowed.length ? allowed.join(', ') : '(none yet)') + '. Pick one of these; put extra remarks (dates, "check hours", "verify 2027") in notes. If nothing fits, ask Serge; only after his yes use addListValue {type:"' + type + '"' + (type === 'subcategories' ? ', category' : '') + ', value, sergeOk:true}.';
  keys.forEach(k => {
    const v = String(f[k]).trim();
    if (k === 'subcategory') {
      const cat = String(out.category || old.category || '').trim(), catHit = pickList(L.categories, cat) || cat, list = L.subcategories[catHit] || [], hit = pickList(list, v);
      if (hit) out[k] = hit; else bad.push(how('subcategory', v, 'subcategories', list));
      return;
    }
    const type = LIST_OF[k], list = L[type]; if (!list.length) return;   /* no list stored = nothing to check against */
    const hit = pickList(list, v); if (hit) out[k] = hit; else bad.push(how(k, v, type, list));
  });
  if (bad.length) throw new Error(bad.join(' | '));
  return out;
}

/* ================= v4: in-memory trip, one normalise step, one diff write ================= */
const STRUCT = ['order', 'baseStopId', 'altOf', 'sideKind', 'excursionGroupId', 'excursionOrder', 'excOptional', 'sharedBoundaryId'];
const MANAGED = STRUCT.concat(R.PLACE_FIELDS);
const LINK_KEYS = ['baseStopId', 'altOf', 'sideKind', 'excursionGroupId', 'excursionOrder', 'excOptional'];
const SEG_KEYS = ['name', 'customLabel', 'order', 'color', 'layoutSig'];
const eq = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
const rawCopy = o => Object.assign({}, o);

/* the whole trip, raw field values (Timestamps etc. stay untouched), sorted by order */
async function loadTrip(db, trip) {
  const tref = db.collection('trips').doc(trip), t = await tref.get();
  if (!t.exists) throw new Error('trip not found: ' + trip);
  const segs = (await tref.collection('segments').get()).docs.map(d => ({ id: d.id, d: d.data() || {} }))
    .sort((a, b) => (a.d.order || 0) - (b.d.order || 0));
  const T = { trip, tripData: t.data() || {}, segments: [] };
  for (const s of segs) {
    const stops = (await tref.collection('segments').doc(s.id).collection('stops').get()).docs
      .map(d => Object.assign({ id: d.id }, d.data() || {})).sort((a, b) => (a.order || 0) - (b.order || 0));
    const seg = Object.assign({}, s.d, { id: s.id, stopDates: Object.assign({}, s.d.stopDates || {}), stops });
    T.segments.push(seg);
  }
  return T;
}
/* a snapshot to diff against: only the fields this module may change (+ extra keys an edit touched) */
function snap(T) {
  const S = { segs: {}, stops: {} };
  T.segments.forEach(sg => {
    const o = {}; Object.keys(sg).forEach(k => { if (k !== 'stops' && k !== 'stopDates' && k !== 'id') o[k] = sg[k]; });
    S.segs[sg.id] = { f: JSON.parse(JSON.stringify(o)), dates: JSON.parse(JSON.stringify(sg.stopDates || {})) };
    sg.stops.forEach(st => { S.stops[st.id] = { seg: sg.id, raw: rawCopy(st) }; });
  });
  return S;
}
function stopNr(T) { const m = {}; let n = 0; T.segments.forEach(sg => sg.stops.forEach(st => { m[st.id] = ++n; })); return m; }

/* put everything in a consistent state.  info: {mode:'position'|'links'|'none', edited:stopId, scope:Set(segIds)|null, noSync, leadDates:[stopId]} */
function normalize(T, info) {
  info = info || {};
  const out = { orphanDates: [], fixedSegs: new Set() };
  T.segments.forEach((sg, i) => { sg.order = i + 1; });   /* the array order IS the order (loaded sorted; edits place segments where they belong) */
  T.segments.forEach(sg => {
    if (info.scope && !info.scope.has(sg.id)) return;
    if (info.mode === 'links') R.reconcile(sg);
    if (info.mode !== 'none') R.fillLinks(sg);
    sg.stops.forEach((st, i) => { st.order = i + 1; });
    Object.keys(sg.stopDates || {}).forEach(k => { if (!sg.stops.some(x => x.id === k)) { out.orphanDates.push({ seg: sg.id, stop: k, rec: sg.stopDates[k] }); delete sg.stopDates[k]; } });
  });
  if (!info.noSync) {
    R.syncBoundaries(T.segments, info.edited, info.scope, info.hints);
    R.boundaryPairs(T.segments, info.hints).forEach(p => {   /* dates of the two twins (only borders next to a segment this edit touched) */
      if (info.scope && !info.scope.has(p.sa.id) && !info.scope.has(p.sb.id)) return;
      const ra = (p.sa.stopDates || {})[p.a.id], rb = (p.sb.stopDates || {})[p.b.id], has = r => r && (r.arrivalDate || r.departureDate);
      const lead = (info.leadDates || []).includes(p.b.id) ? 'b' : (info.leadDates || []).includes(p.a.id) ? 'a' : null;
      if (lead === 'a' && has(ra) && !eq(ra, rb)) { p.sb.stopDates[p.b.id] = Object.assign({}, ra); }
      else if (lead === 'b' && has(rb) && !eq(ra, rb)) { p.sa.stopDates[p.a.id] = Object.assign({}, rb); }
      else if (has(ra) && !has(rb)) { p.sb.stopDates[p.b.id] = Object.assign({}, ra); }
      else if (has(rb) && !has(ra)) { p.sa.stopDates[p.a.id] = Object.assign({}, rb); }
    });
  }
  T.segments.forEach(sg => { if (info.scope ? info.scope.has(sg.id) : true) sg.layoutSig = R.layoutSig(sg); });   /* only segments we normalised: a segment an older app version reshuffled keeps its stale signature */
  return out;
}
/* write only what differs from the snapshot; creates / moves / deletes of stop documents; ONE ordered list of operations */
async function commitDiff(db, T, S, extraKeys) {
  const base = db.doc('trips/' + T.trip), ops = [], count = { stops: 0, segs: 0, created: 0, deleted: 0, moved: 0 };
  const keep = {}, nowSeg = {};
  T.segments.forEach(sg => {
    nowSeg[sg.id] = 1;
    const sref = base.collection('segments').doc(sg.id), was = S.segs[sg.id];
    const f = {}, fdel = [], skeys = SEG_KEYS.concat(Object.keys(sg).filter(k => k !== 'stops' && k !== 'stopDates' && k !== 'id'), was ? Object.keys(was.f) : []);
    skeys.forEach(k => { if (!was || !eq(was.f[k], sg[k])) { if (sg[k] !== undefined) f[k] = sg[k]; else if (was) fdel.push(k); } });
    if (!was) { ops.push([sref, 'set', Object.assign({}, f, { stopDates: sg.stopDates || {} })]); count.segs++; }
    else {
      if (Object.keys(f).length || fdel.length) { const u = Object.assign({}, f); fdel.forEach(k => { u[k] = admin.firestore.FieldValue.delete(); }); ops.push([sref, 'set', u, { mergeFields: Object.keys(u) }]); count.segs++; }
      const add = {}; Object.keys(sg.stopDates || {}).forEach(k => { if (!eq(was.dates[k], sg.stopDates[k])) add[k] = sg.stopDates[k]; });
      if (Object.keys(add).length) ops.push([sref, 'set', { stopDates: add }, { merge: true }]);
      Object.keys(was.dates).forEach(k => { if (!(sg.stopDates || {})[k]) ops.push([sref, 'fielddel', k]); });
    }
    sg.stops.forEach(st => {
      keep[st.id] = 1;
      const ref = sref.collection('stops').doc(st.id), old = S.stops[st.id];
      if (!old) { const d = rawCopy(st); delete d.id; ops.push([ref, 'set', d]); count.created++; return; }
      if (old.seg !== sg.id) { const d = rawCopy(st); delete d.id; ops.push([ref, 'set', d]); count.moved++; return; }
      const keys = MANAGED.concat((extraKeys && extraKeys[st.id]) || []), ch = {}, del = [];
      keys.forEach(k => { if (!eq(old.raw[k], st[k])) { if (st[k] === undefined) del.push(k); else ch[k] = st[k]; } });
      if (Object.keys(ch).length || del.length) { const u = Object.assign({}, ch); del.forEach(k => { u[k] = admin.firestore.FieldValue.delete(); }); ops.push([ref, 'set', u, { mergeFields: Object.keys(u) }]); count.stops++; }
    });
  });
  /* deletes last: stops that are gone or moved away, segments that are gone */
  Object.keys(S.stops).forEach(id => {
    const old = S.stops[id], now = T.segments.find(sg => sg.stops.some(x => x.id === id));
    if (!now || now.id !== old.seg) { ops.push([base.collection('segments').doc(old.seg).collection('stops').doc(id), 'del']); if (!now) count.deleted++; }
  });
  Object.keys(S.segs).forEach(id => { if (!nowSeg[id]) ops.push([base.collection('segments').doc(id), 'del']); });
  for (let i = 0; i < ops.length; i += 400) {
    const b = db.batch();
    ops.slice(i, i + 400).forEach(([ref, kind, data, opt]) => {
      if (kind === 'del') b.delete(ref);
      else if (kind === 'fielddel') b.update(ref, new admin.firestore.FieldPath('stopDates', data), admin.firestore.FieldValue.delete());
      else b.set(ref, data, opt || {});
    });
    await b.commit();
  }
  return count;
}
function issuesOf(T, limit) {
  const v = R.validate(T.segments), c = { critical: 0, warning: 0, info: 0 };
  v.forEach(x => { c[x.sev] = (c[x.sev] || 0) + 1; });
  const segNo = {}; T.segments.forEach((s, i) => { segNo[s.id] = i + 1; });
  const list = v.filter(x => x.sev !== 'info').slice(0, limit || 20).map(x => ({ sev: x.sev, code: x.code, seg: segNo[x.seg] || '', stop: x.stop, stopId: x.stopId, problem: x.problem }));
  return { counts: c, issues: list };
}

/* the one way every structural change is made: read all → edit in memory → normalise → backup → diff-write */
async function edit(db, trip, who, why, opName, fn, opt) {
  opt = opt || {};
  const T = await loadTrip(db, trip), S = snap(T), hints = R.pairKeys(T.segments);   /* borders as they were BEFORE the edit (an edit may change a border stop's coordinates) */
  const info = (await fn(T)) || {};
  const norm = normalize(T, Object.assign({ hints }, info));
  const bk = opt.forceBackup ? await backup(db, trip, WHO[who] + ': ' + opt.forceBackup) : await autoBackup(db, trip, who);
  const cnt = await commitDiff(db, T, S, info.extraKeys);
  await log(db, who, Object.assign({ op: opName, trip, reason: why, backup: bk.id, written: JSON.stringify(cnt) }, info.log || {},
    norm.orphanDates.length ? { orphanDatesRemoved: JSON.stringify(norm.orphanDates).slice(0, 3000) } : {}));
  const iss = issuesOf(T, 10);
  return Object.assign({ ok: true, backup: bk.id }, info.result || {}, norm.orphanDates.length ? { orphanDatesRemoved: norm.orphanDates.length } : {}, { integrity: iss.counts, issues: iss.issues.length ? iss.issues : undefined });
}
const findStop = (T, segId, sid) => {
  const sg = T.segments.find(x => x.id === segId); if (!sg) throw new Error('segment not found: ' + segId + ' (use route with seg to get the segId)');
  const i = sg.stops.findIndex(x => x.id === sid); return { sg, i, st: sg.stops[i] };
};
const blockIdx = (sg, i) => { const a = []; for (let j = i; j <= R.blockEnd(sg.stops, i); j++) a.push(j); return a; };

/* idempotent writes: the same requestId never runs twice (a repeated request returns the first result) */
const WRITE_OPS = new Set(['backup', 'patch', 'setDates', 'addStop', 'moveStop', 'reorderStops', 'deleteStop', 'addSegment', 'deleteSegment', 'restoreBackup', 'selectAlt', 'addPlace', 'patchPlace', 'trashPlace', 'restorePlace', 'addListValue']);
async function idempotent(db, op, b, fn) {
  const rid = b.requestId == null ? '' : String(b.requestId);
  if (!rid || !WRITE_OPS.has(op)) return fn();
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(rid)) throw new Error('requestId: 6-80 letters, digits, - or _');
  const tripId = b.trip || (String(b.path || '').match(/^trips\/([A-Za-z0-9_-]+)/) || [])[1] || '_global';
  const ref = db.doc('trips/' + (tripId === '_global' ? '_requests' : tripId) + '/requests/' + rid);
  try { await ref.create({ op, at: new Date().toISOString(), status: 'running' }); }
  catch (e) {
    const cur = await ref.get(), d = cur.exists ? cur.data() || {} : {};
    if (d.status === 'done') return Object.assign(JSON.parse(d.result || '{}'), { replayed: true });
    throw new Error('this requestId is already being processed (or failed halfway: use a new requestId after checking the route)');
  }
  try { const r = await fn(); await ref.set({ status: 'done', result: JSON.stringify(r).slice(0, 20000) }, { merge: true }); return r; }
  catch (e) { try { await ref.delete(); } catch (x) { /* ignore */ } throw e; }
}

/* straight-line estimate of one segment: PLANNED = the route incl. optional outings; COUNTED = what the planner counts
   (alternatives never, optional outings never; a loop counts once as stay → o1 → … → on → stay; a single outing is a round trip).
   The planner's road-based numbers stay authoritative; this only lets ChatGPT see the difference between the two. */
function kmEstimate(stops) {
  const at = x => ({ lat: x.lat, lng: x.lng }), d = (a, b) => km(at(a), at(b)) || 0;
  let planned = 0, counted = 0, prev = null, opt = 0;
  for (let i = 0; i < stops.length; i++) {
    const m = stops[i]; if (i > 0 && R.isSide(m)) continue;
    if (prev) { const x = d(prev, m); planned += x; counted += x; }
    prev = m;
    const e = R.blockEnd(stops, i), kids = stops.slice(i + 1, e + 1).filter(x => x.sideKind === 'trip'), groups = {}, singles = [];
    kids.forEach(k => { if (k.excursionGroupId) (groups[k.excursionGroupId] = groups[k.excursionGroupId] || []).push(k); else singles.push(k); });
    Object.keys(groups).forEach(g => { const L = groups[g].slice().sort((a, b) => (+a.excursionOrder || 0) - (+b.excursionOrder || 0));
      const path = (list) => { let t = 0, p = m; list.forEach(k => { t += d(p, k); p = k; }); return list.length ? t + d(p, m) : 0; };
      planned += path(L); counted += path(L.filter(k => !k.excOptional)); opt += L.filter(k => k.excOptional).length; });
    singles.forEach(k => { const x = 2 * d(m, k); planned += x; if (!k.excOptional) counted += x; else opt++; });
  }
  return { planned: Math.round(planned), counted: Math.round(counted), optionalOutings: opt || undefined };
}
/* compact route: small enough for a GPT Action.  v4: relation fields are always included (as stop numbers, so the overview stays small) */
function compact(d, onlySeg) {
  let prev = null, nr = 0; const nrOf = {}, all = [];
  d.segments.forEach(s => s.stops.forEach(x => { nrOf[x.id] = ++nr; all.push(x); })); nr = 0;
  const pairs = R.boundaryPairs(d.segments.map(s => ({ id: s.id, order: s.order, stopDates: s.stopDates, stops: s.stops })));
  const twinNr = {}; pairs.forEach(p => { twinNr[p.a.id] = nrOf[p.b.id]; twinNr[p.b.id] = nrOf[p.a.id]; });
  const segs = d.segments.map((s, i) => {
    const sd = s.stopDates || {};
    const stops = s.stops.map(x => {
      nr++;
      const dt = sd[x.id] || {}, here = { lat: x.lat, lng: x.lng };
      const o = { nr, code: x.code || '', id: x.id, name: x.name || '', state: x.state || '', lat: x.lat, lng: x.lng,
        cat: x.category || '', place: x.sourceRow ? (String(x.sourceSheet || x.state || '').toLowerCase() + '/' + x.sourceRow) : '',
        side: x.sideKind || '', booked: !!x.booked,
        arr: dt.arrivalDate || '', dep: dt.departureDate || '', arrT: dt.arrivalTime || '', depT: dt.departureTime || '',
        kmFromPrev: km(prev, here) };
      if (x.status && x.status !== 'Planning') o.status = x.status;
      /* v4 relations (stop numbers = the nr column) */
      if (x.baseStopId) o.baseNr = nrOf[x.baseStopId] || 0;
      if (x.altOf) o.altOfNr = nrOf[x.altOf] || 0;
      if (x.excursionGroupId) { o.loop = x.excursionGroupId; o.loopOrder = +x.excursionOrder || 0; }
      if (x.excOptional) o.optional = true;
      if (twinNr[x.id]) o.borderTwinNr = twinNr[x.id];
      if (x.hidePublic) o.hidden = true;
      if (!onlySeg) { delete o.id; delete o.place; delete o.arrT; delete o.depT; }
      Object.keys(o).forEach(k => { if (o[k] === '' || o[k] === false || o[k] === null) delete o[k]; });
      if (isFinite(x.lat) && isFinite(x.lng)) prev = here;
      return o;
    });
    return { seg: i + 1, segId: s.id, label: s.customLabel || s.name || '', kmEstimate: kmEstimate(s.stops), stops };
  });
  const keep = onlySeg ? segs.filter(s => String(s.seg) === String(onlySeg) || s.segId === String(onlySeg)) : segs;
  if (onlySeg && !keep.length) throw new Error('segment not found: ' + onlySeg + ' (use the number 1…' + segs.length + ' or the segId)');
  const iss = issuesOf({ segments: d.segments }, 15);
  return { trip: d.trip.id, name: d.trip.name || '', segments: segs.length, stops: nr,
    note: (onlySeg ? '' : 'OVERVIEW: stop ids left out; ask route with seg to get ids before changing anything. ') +
      'Empty fields are left out. kmFromPrev = straight line from the previous stop, NOT road distance. side: trip = side trip / hotel = hotel line / alt = ALTERNATIVE stay (not counted until selectAlt). Dates DD/MM/YYYY. ' +
      'kmEstimate (per segment, straight line, NOT road km): planned = route including optional outings, counted = what the planner counts (no optional outings, no alternatives). Relations (numbers refer to the nr column): baseNr = route stop a side stop hangs under; altOfNr = stay an alternative belongs to; loop/loopOrder = excursion loop; optional = optional outing (not in km); borderTwinNr = same border stop in the next/previous segment; hidden = never shown publicly.',
    integrity: iss.counts, issues: iss.issues.length ? iss.issues : undefined,
    route: keep };
}

async function handle(db, op, b, who) {
  who = who === 'claude' ? 'claude' : 'chatgpt';
  return idempotent(db, op, b, () => handle0(db, op, b, who));
}
async function handle0(db, op, b, who) {
  const why = String(b.reason || '').slice(0, 200);
  switch (op) {
    case 'ping': return { ok: true, time: new Date().toISOString(), v: 5, who, features: ['relations', 'selectAlt', 'integrity', 'requestId', 'ifBefore', 'blockMove', 'lists', 'listCheck'] };
    case 'trips': {
      const docs = (await db.collection('trips').get()).docs;
      return { trips: docs.map(d => { const x = d.data() || {}; return { id: d.id, name: x.name || '', code: x.code || '', archived: !!x.archived }; }) };
    }
    case 'route': return compact(await dumpTrip(db, id(b.trip, 'trip')), b.seg);
    case 'segment': {   /* everything stored in one segment: all stop fields + stopDates */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), s = await segStops(db, trip, seg);
      return { segId: seg, segment: plain(Object.assign({}, s.data, { stopDates: undefined })), stopDates: plain(s.data.stopDates || {}), stops: s.stops.map(x => Object.assign({ id: x.id }, plain(x.d))) };
    }
    case 'integrity': {   /* check the whole trip with the same rules as the planner; fix:true normalises (positions win) and writes the repairs */
      const trip = id(b.trip, 'trip');
      if (!b.fix) { const T = await loadTrip(db, trip); const i = issuesOf(T, 200); const stale = T.segments.filter(sg => sg.layoutSig && sg.layoutSig !== R.layoutSig(sg)).map(sg => sg.id);
        const orphan = []; T.segments.forEach(sg => Object.keys(sg.stopDates || {}).forEach(k => { if (!sg.stops.some(x => x.id === k)) orphan.push({ seg: sg.id, stop: k }); }));
        return { ok: true, counts: i.counts, issues: i.issues, orphanDates: orphan.length ? orphan.slice(0, 50) : undefined, segmentsChangedByOlderApp: stale.length ? stale : undefined }; }
      return edit(db, trip, who, why || 'integrity repair', 'integrity', () => ({ mode: 'position', result: { fixed: true } }), { forceBackup: 'before integrity repair' });
    }
    case 'tripInfo': { const trip = id(b.trip, 'trip'), t = await db.doc('trips/' + trip).get(); if (!t.exists) throw new Error('trip not found'); return { trip, data: plain(t.data()) }; }
    case 'lists': { const L = await readLists(db); return { categories: L.categories, statusValues: L.statusValues, seasonValues: L.seasonValues, subcategories: L.subcategories, rule: 'addPlace / patchPlace accept only these values (spelling is corrected). Remarks go in notes. A missing value: ask Serge, then addListValue with sergeOk:true.' }; }
    case 'places': {
      const r = region(b.region), q = String(b.q || '').toLowerCase().trim(), snap0 = await db.collection('locations/' + r + '/items').get();
      let rows = snap0.docs.map(d => { const x = d.data() || {}; const o = { id: d.id, name: x.name || '', cat: x.category || '', sub: x.subcategory || '', lat: x.lat, lng: x.lng,
        address: x.address || '', website: x.website || '', gRating: x.googleRating || null, ratings: x.ratings || {}, closed: !!x.closed, status: x.status || '', season: x.season || '' }; if (b.withNotes) o.notes = x.notes || ''; return o; });
      if (q) rows = rows.filter(x => x.name.toLowerCase().includes(q) || x.address.toLowerCase().includes(q));
      return { region: r, count: rows.length, places: rows.slice(0, 400) };
    }
    case 'place': { const r = region(b.region), pid = id(b.placeId, 'placeId'), p = await db.doc('locations/' + r + '/items/' + pid).get(); return { region: r, placeId: pid, exists: p.exists, data: p.exists ? plain(p.data()) : null }; }
    case 'backups': {
      const trip = id(b.trip, 'trip'), q = await db.collection('trips/' + trip + '/backups').orderBy('at', 'desc').limit(Math.min(parseInt(b.limit, 10) || 15, 50)).get();
      return { backups: q.docs.map(d => { const x = d.data() || {}; return { id: d.id, at: x.at, reason: x.reason, stops: x.stops }; }) };
    }
    case 'log': {
      const lim = Math.min(Math.max(parseInt(b.limit, 10) || 20, 1), 100);
      const q = await db.collection('claudeLog').orderBy('at', 'desc').limit(lim).get();
      return { log: q.docs.map(d => plain(d.data())) };
    }

    /* ---------- writing: trip data ---------- */
    case 'backup': {
      const trip = id(b.trip, 'trip'), r = await backup(db, trip, WHO[who] + ': ' + (why || 'manual backup'));
      await log(db, who, { op, trip, backup: r.id }); return { ok: true, backup: r };
    }
    case 'patch': {   /* any fields on a trip, segment or stop document; remove = list of field names to delete; ifBefore = {field: expected value} */
      const p = String(b.path || '').replace(/^\/+|\/+$/g, '');
      if (!TRIP_DOC.test(p)) throw new Error('path must be trips/<trip>, trips/<trip>/segments/<segId> or trips/<trip>/segments/<segId>/stops/<stopId>');
      const f = noObjIds(b.fields || {}), rm = Array.isArray(b.remove) ? b.remove.map(String).filter(k => k && k !== 'id') : [];
      if (!Object.keys(f).length && !rm.length) throw new Error('nothing to change');
      const parts = p.split('/'), trip = parts[1], ib = b.ifBefore && typeof b.ifBefore === 'object' ? b.ifBefore : null;
      const chk = cur => { if (ib) Object.keys(ib).forEach(k => { if (!eq(plain(cur[k]), ib[k])) throw new Error('not changed: "' + k + '" is now ' + JSON.stringify(plain(cur[k])) + ', not ' + JSON.stringify(ib[k]) + ' (somebody changed it meanwhile)'); }); };
      if (parts.length === 2) {   /* the trip document itself */
        const ref = db.doc(p), cur = await ref.get(); if (!cur.exists) throw new Error('document does not exist: ' + p);
        const old = cur.data() || {}, before = {}; chk(old); Object.keys(f).concat(rm).forEach(k => { before[k] = plain(old[k]); });
        const bk = await autoBackup(db, trip, who), upd = Object.assign({}, f); rm.forEach(k => { upd[k] = admin.firestore.FieldValue.delete(); });
        await ref.set(upd, { mergeFields: Object.keys(upd) });
        await log(db, who, { op, path: p, reason: why, before: JSON.stringify(before).slice(0, 4000), after: JSON.stringify(f).slice(0, 4000), removed: rm.join(' '), backup: bk.id });
        return { ok: true, path: p, before, backup: bk.id };
      }
      const segId = parts[3], stopId = parts[5] || '';
      let before = {}, name = '';
      const res = await edit(db, trip, who, why, 'patch', T => {
        const sg = T.segments.find(x => x.id === segId);
        if (!sg) { if (!b.create || stopId) throw new Error('document does not exist: ' + p + ' (use addStop / addSegment to create)'); throw new Error('create a segment with addSegment'); }
        const extra = {};
        if (!stopId) {   /* segment document */
          chk(sg); Object.keys(f).concat(rm).forEach(k => { before[k] = plain(sg[k]); }); name = sg.name || '';
          Object.keys(f).forEach(k => {
            if (k === 'stopDates') { if (!f[k] || typeof f[k] !== 'object') throw new Error('stopDates must be an object'); sg.stopDates = JSON.parse(JSON.stringify(f[k])); }
            else if (k === 'order') { const at = Math.min(Math.max(parseInt(f[k], 10) || 1, 1), T.segments.length); T.segments.splice(T.segments.indexOf(sg), 1); T.segments.splice(at - 1, 0, sg); }
            else if (k === 'stops' || k === 'layoutSig') throw new Error('field ' + k + ' is managed by the connector');
            else sg[k] = f[k];
          });
          rm.forEach(k => { if (k === 'stopDates') sg.stopDates = {}; else if (k === 'stops' || k === 'layoutSig' || k === 'order') throw new Error('field ' + k + ' cannot be removed'); else delete sg[k]; });
          return { mode: 'none', scope: new Set([sg.id]), log: { name } };   /* orphan dates are removed, order renumbered */
        }
        let i = sg.stops.findIndex(x => x.id === stopId), st = sg.stops[i];
        if (!st) { if (!b.create) throw new Error('document does not exist: ' + p + ' (use addStop to create)'); st = { id: stopId, order: sg.stops.length + 1 }; sg.stops.push(st); i = sg.stops.length - 1; }
        else chk(st);
        name = st.name || ''; Object.keys(f).concat(rm).forEach(k => { before[k] = plain(st[k]); });
        const linkEdit = Object.keys(f).concat(rm).some(k => LINK_KEYS.indexOf(k) >= 0);
        if ('order' in f && !linkEdit) {   /* a position edit: move this one stop there */
          const at = Math.min(Math.max(parseInt(f.order, 10) || 1, 1), sg.stops.length); delete f.order; sg.stops.splice(i, 1); sg.stops.splice(at - 1, 0, st);
        } else delete f.order;
        Object.assign(st, f); rm.forEach(k => { delete st[k]; });
        extra[stopId] = Object.keys(f).concat(rm);
        if ('baseStopId' in f && st.sideKind === 'trip' && st.excursionGroupId) {   /* a loop never splits over two stays: the whole loop follows */
          sg.stops.forEach(x => { if (x !== st && x.sideKind === 'trip' && x.excursionGroupId === st.excursionGroupId && x.baseStopId !== f.baseStopId) { x.baseStopId = f.baseStopId; (extra[x.id] = extra[x.id] || []).push('baseStopId'); } });
        }
        return { mode: linkEdit ? 'links' : 'position', edited: stopId, extraKeys: extra, scope: new Set([sg.id]), log: { name } };
      });
      return Object.assign({ path: p, before }, res);
    }
    case 'setDates': {
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), dates = b.dates || {}, clear = Array.isArray(b.clear) ? b.clear.map(String) : [];
      if (!Object.keys(dates).length && !clear.length) throw new Error('nothing to change');
      const before = {};
      const res = await edit(db, trip, who, why, 'setDates', T => {
        const sg = T.segments.find(x => x.id === seg); if (!sg) throw new Error('segment not found: ' + seg);
        const has = k => sg.stops.find(x => x.id === k);
        Object.keys(dates).concat(clear).forEach(k => { if (!has(k)) throw new Error('stop ' + k + ' is not in segment ' + seg); });
        Object.keys(dates).forEach(k => {
          if (has(k).sideKind === 'alt' && !b.force) throw new Error('stop ' + k + ' is an ALTERNATIVE stay: it has no dates until it is selected (selectAlt)');
          const d = dates[k]; if (!d || typeof d !== 'object') throw new Error('dates of ' + k + ' missing');
          const o = {};
          ['arrivalDate', 'departureDate'].forEach(f => { if (f in d) { if (!DMY.test(String(d[f]))) throw new Error(f + ' must be DD/MM/YYYY'); o[f] = String(d[f]); } });
          ['arrivalTime', 'departureTime'].forEach(f => { if (f in d) { if (!HM.test(String(d[f]))) throw new Error(f + ' must be HH:MM'); o[f] = String(d[f]); } });
          if ('syncCalendar' in d) o.syncCalendar = !!d.syncCalendar;
          if (!Object.keys(o).length) throw new Error('no date fields for ' + k);
          before[k] = plain(sg.stopDates[k]) || null; sg.stopDates[k] = Object.assign({}, sg.stopDates[k] || {}, o);
        });
        clear.forEach(k => { before[k] = plain(sg.stopDates[k]) || null; delete sg.stopDates[k]; });
        return { mode: 'none', scope: new Set([sg.id]), leadDates: Object.keys(dates).concat(clear), log: { seg, before: JSON.stringify(before).slice(0, 4000), after: JSON.stringify(dates).slice(0, 4000), cleared: clear.join(' ') },
          result: { changed: Object.keys(dates).length, cleared: clear.length } };
      });
      return Object.assign({ before }, res);
    }
    case 'addStop': {   /* {trip, segId, at (1-based position, default = end or end of the base's block), fromPlace:{region,placeId} and/or stop:{fields}} */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId');
      let data = {};
      if (b.fromPlace) { const r = region(b.fromPlace.region), pid = id(b.fromPlace.placeId, 'placeId'), p = await db.doc('locations/' + r + '/items/' + pid).get();
        if (!p.exists) throw new Error('place not found: ' + r + '/' + pid); data = stopFromPlace(r, pid, p.data() || {}); }
      Object.assign(data, noObjIds(b.stop || {}));
      if (!data.name) throw new Error('a stop needs a name (or fromPlace)');
      if (!isFinite(Number(data.lat)) || !isFinite(Number(data.lng)) || (!Number(data.lat) && !Number(data.lng))) throw new Error('a stop needs lat and lng');
      const sid = newId('stop'); let code = data.code;
      if (!code) code = await nextCode(db, trip);
      data.code = code; if (!data.status) data.status = 'Planning';
      let pos = 0, adjusted = null;
      const res = await edit(db, trip, who, why, 'addStop', T => {
        const sg = T.segments.find(x => x.id === seg); if (!sg) throw new Error('segment not found: ' + seg + ' (use route with seg to get the segId)');
        const isSideNew = ['trip', 'hotel', 'alt'].indexOf(data.sideKind) >= 0, n = sg.stops.length;
        let at;
        if (b.at !== undefined && b.at !== null && b.at !== '') at = Math.min(Math.max(parseInt(b.at, 10) || n + 1, 1), n + 1) - 1;
        else if (data.baseStopId) { const bi = sg.stops.findIndex(x => x.id === data.baseStopId); if (bi < 0) throw new Error('baseStopId is not a stop of this segment'); at = R.blockEnd(sg.stops, bi) + 1; }
        else at = n;
        const safe = R.safeInsertAt(sg.stops, at, isSideNew); if (safe !== at) adjusted = { asked: at + 1, used: safe + 1, why: 'a route stop cannot be placed inside the side trips of another stop' };
        if (isSideNew && safe === 0) throw new Error('the first stop of a segment cannot be a side trip');
        sg.stops.splice(safe, 0, Object.assign({ id: sid }, data)); pos = safe + 1;
        return { mode: 'position', edited: sid, scope: new Set([sg.id]), log: { seg, stop: sid, name: data.name, at: pos }, extraKeys: { [sid]: Object.keys(data) } };
      });
      return Object.assign({ stopId: sid, code, position: pos }, adjusted ? { adjustedPosition: adjusted } : {}, res);
    }
    case 'moveStop': {   /* {trip, segId, stopId, toSegId (default same), at (1-based position in the target), block (default true: side trips travel with their base)} — dates go along */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), sid = id(b.stopId, 'stopId'), to = b.toSegId ? id(b.toSegId, 'toSegId') : seg;
      let moved = 0, position = 0, adjusted = null, name = '';
      const res = await edit(db, trip, who, why, 'moveStop', T => {
        const f = findStop(T, seg, sid); if (!f.st) throw new Error('stop not in segment ' + seg);
        const tg = T.segments.find(x => x.id === to); if (!tg) throw new Error('target segment not found: ' + to);
        name = f.st.name || '';
        const isMain = f.i === 0 || !R.isSide(f.st);
        const idx = isMain && b.block !== false ? blockIdx(f.sg, f.i) : [f.i];
        const group = idx.map(j => f.sg.stops[j]);
        f.sg.stops.splice(idx[0], idx.length);
        const n = tg.stops.length, at0 = b.at === undefined || b.at === null || b.at === '' ? n : Math.min(Math.max(parseInt(b.at, 10) || n + 1, 1), n + 1) - 1;
        const safe = R.safeInsertAt(tg.stops, at0, !isMain); if (safe !== at0) adjusted = { asked: at0 + 1, used: safe + 1, why: 'a route stop cannot be placed inside the side trips of another stop' };
        if (!isMain && safe === 0) throw new Error('a side trip cannot be the first stop of a segment');
        tg.stops.splice(safe, 0, ...group); position = safe + 1; moved = group.length;
        group.forEach(x => { const rec = f.sg.stopDates[x.id]; if (rec && f.sg !== tg) { tg.stopDates[x.id] = rec; delete f.sg.stopDates[x.id]; } });
        const scope = new Set([f.sg.id, tg.id]);
        return { mode: 'position', edited: sid, scope, log: { from: seg, to, stop: sid, name, at: position, count: group.length } };
      });
      return Object.assign({ moved: name || sid, stopsMoved: moved, toSegId: to, position }, adjusted ? { adjustedPosition: adjusted } : {}, res);
    }
    case 'reorderStops': {   /* {trip, segId, order:[ids]} — ALL ids of the segment, or only the route stops (then side trips travel with their base) */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), want = Array.isArray(b.order) ? b.order.map(String) : [];
      return edit(db, trip, who, why, 'reorderStops', T => {
        const sg = T.segments.find(x => x.id === seg); if (!sg) throw new Error('segment not found: ' + seg);
        const have = sg.stops.map(x => x.id), mainIds = sg.stops.filter((x, i) => i === 0 || !R.isSide(x)).map(x => x.id), byId = {}; sg.stops.forEach(x => { byId[x.id] = x; });
        let out;
        if (want.length === have.length && want.every(k => byId[k]) && new Set(want).size === want.length) out = want.map(k => byId[k]);
        else if (want.length === mainIds.length && want.every(k => mainIds.indexOf(k) >= 0) && new Set(want).size === want.length) {
          const blocks = {}; mainIds.forEach(k => { const i = sg.stops.findIndex(x => x.id === k); blocks[k] = sg.stops.slice(i, R.blockEnd(sg.stops, i) + 1); });
          out = []; want.forEach(k => out.push(...blocks[k]));
        } else throw new Error('order must list ALL ' + have.length + ' stop ids of this segment exactly once, or only its ' + mainIds.length + ' route stops (side trips then travel with their stop)');
        sg.stops = out;
        return { mode: 'position', scope: new Set([sg.id]), log: { seg, before: have.join(' '), after: out.map(x => x.id).join(' ') } };
      });
    }
    case 'deleteStop': {   /* a route stop with side trips needs cascade:true (then they go too); otherwise nothing is orphaned */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), sid = id(b.stopId, 'stopId');
      let name = '', n = 0, before = null;
      const res = await edit(db, trip, who, why, 'deleteStop', T => {
        const f = findStop(T, seg, sid); if (!f.st) throw new Error('stop not in segment ' + seg);
        name = f.st.name || ''; const isMain = f.i === 0 || !R.isSide(f.st);
        const idx = isMain ? blockIdx(f.sg, f.i) : [f.i];
        if (idx.length > 1 && !b.cascade) throw new Error('"' + name + '" has ' + (idx.length - 1) + ' side trip(s)/alternative(s) under it: ' + idx.slice(1).map(j => '"' + (f.sg.stops[j].name || f.sg.stops[j].id) + '"').join(', ') + '. Send cascade:true to delete them too, or move them first.');
        before = JSON.stringify(plain(f.st)).slice(0, 4000); n = idx.length;
        const gone = f.sg.stops.splice(idx[0], idx.length); gone.forEach(x => { delete f.sg.stopDates[x.id]; });
        return { mode: 'position', scope: new Set([f.sg.id]), log: { seg, stop: sid, name, before, count: n } };
      });
      return Object.assign({ deleted: name || sid, stopsDeleted: n, undo: 'restoreBackup with this backup id, or addStop with the old fields' }, res);
    }
    case 'addSegment': {   /* {trip, afterSeg (number or segId; 0 = at the start; default = at the end), label} */
      const trip = id(b.trip, 'trip'); let sid = newId('seg'), pos = 0;
      const res = await edit(db, trip, who, why, 'addSegment', T => {
        pos = T.segments.length;
        if (b.afterSeg !== undefined && b.afterSeg !== null && b.afterSeg !== '') { const a = String(b.afterSeg); const i = T.segments.findIndex(x => x.id === a); pos = i >= 0 ? i + 1 : Math.min(Math.max(parseInt(a, 10) || 0, 0), T.segments.length); }
        T.segments.splice(pos, 0, { id: sid, name: '', customLabel: String(b.label || '').slice(0, 80), order: 0, color: '#1D4ED8', stopDates: {}, stops: [] });
        return { mode: 'none', scope: new Set([sid]), log: { seg: sid, position: pos + 1 } };
      });
      return Object.assign({ segId: sid, segmentNumber: pos + 1 }, res);
    }
    case 'deleteSegment': {   /* removes the segment and its stops; the backup keeps everything */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'); let n = 0;
      const res = await edit(db, trip, who, why, 'deleteSegment', T => {
        const i = T.segments.findIndex(x => x.id === seg); if (i < 0) throw new Error('segment not found: ' + seg);
        const sg = T.segments[i]; n = sg.stops.length; T.segments.splice(i, 1);
        return { mode: 'none', scope: new Set(), log: { seg, stops: sg.stops.map(x => x.name || x.id).join(' | ').slice(0, 4000) } };
      }, { forceBackup: 'before deleting segment ' + seg + (why ? ' — ' + why : '') });
      return Object.assign({ deletedStops: n }, res);
    }
    case 'selectAlt': {   /* {trip, segId, altId, force} — an alternative stay becomes the active one (dates, nights, route, costs follow); the old stay becomes the alternative */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), alt = id(b.altId, 'altId'); let r0 = null;
      const res = await edit(db, trip, who, why, 'selectAlt', T => {
        r0 = R.altSelect(T.segments, seg, alt, { force: !!b.force });
        if (!r0.ok) throw new Error(r0.msg);
        return { mode: 'position', scope: new Set(r0.changedSegs), edited: alt, log: { seg, alt, how: r0.mode, msg: r0.msg } };
      });
      return Object.assign({ message: r0.msg, how: r0.mode }, res);
    }
    case 'restoreBackup': {   /* puts the whole trip back as it was in that backup; saves the current state first */
      const trip = id(b.trip, 'trip'), bid = id(b.backupId, 'backupId'), bd = await db.doc('trips/' + trip + '/backups/' + bid).get();
      if (!bd.exists) throw new Error('backup not found: ' + bid + ' (use backups to list them)');
      const old = JSON.parse((bd.data() || {}).json || '{}'); if (!Array.isArray(old.segments)) throw new Error('backup has no segments');
      const safety = await backup(db, trip, WHO[who] + ': state before restoring backup ' + bid);
      const tref = db.doc('trips/' + trip), ops = [], keepSeg = {};
      const cur = (await tref.collection('segments').get()).docs;
      for (const s of old.segments) {
        keepSeg[s.id] = 1; const sref = tref.collection('segments').doc(s.id), keepStop = {};
        ops.push([sref, 'set', { name: s.name || '', customLabel: s.customLabel || '', order: s.order || 0, color: s.color || '', stopDates: s.stopDates || {} }, { mergeFields: ['name', 'customLabel', 'order', 'color', 'stopDates'] }]);
        (s.stops || []).forEach(x => { keepStop[x.id] = 1; const y = Object.assign({}, x); delete y.id; ops.push([sref.collection('stops').doc(x.id), 'set', y, { merge: true }]); });
        const now = await sref.collection('stops').get(); now.docs.forEach(d => { if (!keepStop[d.id]) ops.push([d.ref, 'del']); });
      }
      for (const d of cur) if (!keepSeg[d.id]) { (await d.ref.collection('stops').get()).docs.forEach(x => ops.push([x.ref, 'del'])); ops.push([d.ref, 'del']); }
      await commitAll(db, ops);
      /* the restored layout is the truth: refresh the derived links and signatures only (no content changes) */
      const T = await loadTrip(db, trip), S = snap(T); normalize(T, { mode: 'position', noSync: true }); await commitDiff(db, T, S);
      const iss = issuesOf(T, 10);
      await log(db, who, { op, trip, restored: bid, safetyBackup: safety.id, reason: why });
      return { ok: true, restored: bid, backupOfStateBefore: safety.id, note: 'to undo this restore: restoreBackup with ' + safety.id, integrity: iss.counts, issues: iss.issues.length ? iss.issues : undefined };
    }

    /* ---------- writing: places list ---------- */
    case 'addPlace': {
      const r = region(b.region); let f = noObjIds(b.fields || {});
      if (!f.name || !isFinite(Number(f.lat)) || !isFinite(Number(f.lng))) throw new Error('a place needs name, lat and lng');
      const ref = db.collection('locations/' + r + '/items').doc(), regionDoc = db.doc('locations/' + r);
      if (!(await regionDoc.get()).exists) throw new Error('region not found: ' + r + ' (lowercase name as in the app)');
      f = await checkListValues(db, f, {});
      await ref.set(Object.assign({ status: 'Planning', createdAt: new Date().toISOString(), ratings: {}, pinned: false }, f));
      await log(db, who, { op, path: ref.path, name: f.name, reason: why });
      return { ok: true, region: r, placeId: ref.id };
    }
    case 'patchPlace': {   /* any fields; remove = field names to delete */
      const r = region(b.region), pid = id(b.placeId, 'placeId'), rm = Array.isArray(b.remove) ? b.remove.map(String).filter(Boolean) : []; let f = noObjIds(b.fields || {});
      if (!Object.keys(f).length && !rm.length) throw new Error('nothing to change');
      const ref = db.doc('locations/' + r + '/items/' + pid), cur = await ref.get(); if (!cur.exists) throw new Error('place not found: ' + r + '/' + pid);
      const old = cur.data() || {}, before = {};
      f = await checkListValues(db, f, old);
      if (('lat' in f || 'lng' in f) && !('mapsUrl' in f) && /^https:\/\/www\.google\.com\/maps\?q=-?[\d.]+,-?[\d.]+$/.test(old.mapsUrl || ''))
        f.mapsUrl = 'https://www.google.com/maps?q=' + ('lat' in f ? f.lat : old.lat) + ',' + ('lng' in f ? f.lng : old.lng);
      Object.keys(f).concat(rm).forEach(k => { before[k] = plain(old[k]); });
      const upd = Object.assign({}, f); rm.forEach(k => { upd[k] = admin.firestore.FieldValue.delete(); });
      await ref.set(upd, { mergeFields: Object.keys(upd) });
      await log(db, who, { op, path: ref.path, name: old.name || '', reason: why, before: JSON.stringify(before).slice(0, 4000), after: JSON.stringify(f).slice(0, 4000), removed: rm.join(' ') });
      return { ok: true, place: old.name || pid, before };
    }
    case 'addListValue': {   /* a NEW value in a list — only after Serge said yes in the chat */
      if (b.sergeOk !== true) throw new Error('Ask Serge first. Only when he has said yes in the chat, send sergeOk:true.');
      const type = String(b.type || ''), val = String(b.value || '').replace(/\s+/g, ' ').trim();
      if (!(type in { categories: 1, statusValues: 1, seasonValues: 1, subcategories: 1 })) throw new Error('type must be categories, statusValues, seasonValues or subcategories');
      if (!val || val.length > 40 || /[;|<>]/.test(val)) throw new Error('value: 1-40 characters, a short name (no ; | < >)');
      if (type === 'seasonValues' && /\d/.test(val)) throw new Error('a season value is a short name like Summer or Spring-Fall: no dates or remarks (they go in notes)');
      const ref = db.doc('config/appSettings'), L = await readLists(db);
      if (type === 'subcategories') {
        const cat = pickList(L.categories, b.category); if (!cat) throw new Error('category must be a category of the list: ' + L.categories.join(', '));
        const cur = L.subcategories[cat] || [], hit = pickList(cur, val); if (hit) return { ok: true, existed: hit };
        const subs = Object.assign({}, L.subcategories); subs[cat] = cur.concat([val]);
        await ref.set({ subcategories: subs }, { merge: true }); await log(db, who, { op, type, category: cat, value: val, reason: why }); return { ok: true, added: val, category: cat };
      }
      const cur = L[type], hit = pickList(cur, val); if (hit) return { ok: true, existed: hit };
      const upd = { [type]: cur.concat([val]) };
      if (type === 'categories') { const col = /^#[0-9a-fA-F]{6}$/.test(String(b.color || '')) ? String(b.color) : '#8A9A2B'; upd.categoryColors = Object.assign({}, L.categoryColors, { [val]: (L.categoryColors || {})[val] || col }); }
      await ref.set(upd, { merge: true }); await log(db, who, { op, type, value: val, reason: why });
      return { ok: true, added: val, type };
    }
    case 'trashPlace': {   /* to the bin, nothing lost */
      const r = region(b.region), pid = id(b.placeId, 'placeId'), ref = db.doc('locations/' + r + '/items/' + pid), cur = await ref.get();
      if (!cur.exists) throw new Error('place not found');
      const tref = db.doc('locationsTrash/' + r + '__' + pid);
      await tref.set({ region: r, id: pid, at: new Date().toISOString(), reason: why, name: (cur.data() || {}).name || '', data: cur.data() });
      if (!(await tref.get()).exists) throw new Error('bin copy failed');
      await ref.delete(); await log(db, who, { op, path: ref.path, name: (cur.data() || {}).name || '', reason: why });
      return { ok: true, binId: r + '__' + pid };
    }
    case 'restorePlace': {
      const k = String(b.binId || ''); if (!/^[a-z0-9 _-]+__[A-Za-z0-9_-]+$/.test(k)) throw new Error('binId like idaho__abc123');
      const tref = db.doc('locationsTrash/' + k), cur = await tref.get(); if (!cur.exists) throw new Error('not in the bin');
      const t = cur.data() || {}; await db.doc('locations/' + t.region + '/items/' + t.id).set(t.data || {}); await tref.delete();
      await log(db, who, { op, restored: k }); return { ok: true, region: t.region, placeId: t.id };
    }
    default: throw new Error('unknown operation: ' + op);
  }
}

exports._compact = compact;
exports._loadTrip = loadTrip;
exports._issuesOf = issuesOf;
exports._handle = handle;
exports.shared = handle;   /* used by claude_access.js (v7) with who = 'claude' */
exports.gptAccess = functions.region('europe-west1').runWith({ timeoutSeconds: 300, memory: '512MB' }).https.onRequest(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!keyOk(req.get('x-gpt-key'))) { await new Promise(r => setTimeout(r, 800)); res.status(403).json({ error: 'no access' }); return; }
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const op = String(req.path || '').replace(/^\/+|\/+$/g, '') || String(body.op || '');
  try { res.status(200).json(await handle(admin.firestore(), op, body, 'chatgpt')); }
  catch (e) { res.status(400).json({ error: String((e && e.message) || e) }); }
});
