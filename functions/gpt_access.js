'use strict';
/* Travellers 1969 — private access for ChatGPT (v3, 30 Nov 2026) — FULL edit rights on the trip data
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
/* compact route: small enough for a GPT Action */
function compact(d, onlySeg) {
  let prev = null, nr = 0;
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
      if (!onlySeg) { delete o.id; delete o.place; delete o.arrT; delete o.depT; }
      Object.keys(o).forEach(k => { if (o[k] === '' || o[k] === false || o[k] === null) delete o[k]; });
      if (isFinite(x.lat) && isFinite(x.lng)) prev = here;
      return o;
    });
    return { seg: i + 1, segId: s.id, label: s.customLabel || s.name || '', stops };
  });
  const keep = onlySeg ? segs.filter(s => String(s.seg) === String(onlySeg) || s.segId === String(onlySeg)) : segs;
  if (onlySeg && !keep.length) throw new Error('segment not found: ' + onlySeg + ' (use the number 1…' + segs.length + ' or the segId)');
  return { trip: d.trip.id, name: d.trip.name || '', segments: segs.length, stops: nr,
    note: (onlySeg ? '' : 'OVERVIEW: stop ids left out; ask route with seg to get ids before changing anything. ') +
      'Empty fields are left out. kmFromPrev = straight line from the previous stop, NOT road distance. side: trip = side trip / hotel = hotel line from the base stop before. Dates DD/MM/YYYY.',
    route: keep };
}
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

async function handle(db, op, b, who) {
  who = who === 'claude' ? 'claude' : 'chatgpt';
  const why = String(b.reason || '').slice(0, 200);
  switch (op) {
    case 'ping': return { ok: true, time: new Date().toISOString(), v: 3, who };
    case 'trips': {
      const docs = (await db.collection('trips').get()).docs;
      return { trips: docs.map(d => { const x = d.data() || {}; return { id: d.id, name: x.name || '', code: x.code || '', archived: !!x.archived }; }) };
    }
    case 'route': return compact(await dumpTrip(db, id(b.trip, 'trip')), b.seg);
    case 'segment': {   /* everything stored in one segment: all stop fields + stopDates */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), s = await segStops(db, trip, seg);
      return { segId: seg, segment: plain(Object.assign({}, s.data, { stopDates: undefined })), stopDates: plain(s.data.stopDates || {}), stops: s.stops.map(x => Object.assign({ id: x.id }, plain(x.d))) };
    }
    case 'tripInfo': { const trip = id(b.trip, 'trip'), t = await db.doc('trips/' + trip).get(); if (!t.exists) throw new Error('trip not found'); return { trip, data: plain(t.data()) }; }
    case 'places': {
      const r = region(b.region), q = String(b.q || '').toLowerCase().trim(), snap = await db.collection('locations/' + r + '/items').get();
      let rows = snap.docs.map(d => { const x = d.data() || {}; return { id: d.id, name: x.name || '', cat: x.category || '', sub: x.subcategory || '', lat: x.lat, lng: x.lng,
        address: x.address || '', website: x.website || '', gRating: x.googleRating || null, ratings: x.ratings || {}, closed: !!x.closed }; });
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
    case 'patch': {   /* any fields on a trip, segment or stop document; remove = list of field names to delete */
      const p = String(b.path || '').replace(/^\/+|\/+$/g, '');
      if (!TRIP_DOC.test(p)) throw new Error('path must be trips/<trip>, trips/<trip>/segments/<segId> or trips/<trip>/segments/<segId>/stops/<stopId>');
      const f = noObjIds(b.fields || {}), rm = Array.isArray(b.remove) ? b.remove.map(String).filter(k => k && k !== 'id') : [];
      if (!Object.keys(f).length && !rm.length) throw new Error('nothing to change');
      const ref = db.doc(p), cur = await ref.get();
      if (!cur.exists) throw new Error('document does not exist: ' + p + ' (use addStop / addSegment to create)');
      const trip = p.split('/')[1], bk = await autoBackup(db, trip, who), old = cur.data() || {}, before = {};
      Object.keys(f).concat(rm).forEach(k => { before[k] = plain(old[k]); });
      const upd = Object.assign({}, f); rm.forEach(k => { upd[k] = admin.firestore.FieldValue.delete(); });
      await ref.set(upd, { mergeFields: Object.keys(upd) });   /* a field you send is replaced as a whole (also maps like stopDates) */
      await log(db, who, { op, path: p, name: old.name || '', reason: why, before: JSON.stringify(before).slice(0, 4000), after: JSON.stringify(f).slice(0, 4000), removed: rm.join(' '), backup: bk.id });
      return { ok: true, path: p, before, backup: bk.id };
    }
    case 'setDates': {
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), dates = b.dates || {}, clear = Array.isArray(b.clear) ? b.clear.map(String) : [];
      if (!Object.keys(dates).length && !clear.length) throw new Error('nothing to change');
      const s = await segStops(db, trip, seg), ids = {}; s.stops.forEach(x => { ids[x.id] = x.d; });
      const all = Object.keys(dates).concat(clear), clean = {};
      all.forEach(k => { if (!ids[k]) throw new Error('stop ' + k + ' is not in segment ' + seg); });
      Object.keys(dates).forEach(k => {
        const d = dates[k]; if (!d || typeof d !== 'object') throw new Error('dates of ' + k + ' missing');
        const o = {};
        ['arrivalDate', 'departureDate'].forEach(f => { if (f in d) { if (!DMY.test(String(d[f]))) throw new Error(f + ' must be DD/MM/YYYY'); o[f] = String(d[f]); } });
        ['arrivalTime', 'departureTime'].forEach(f => { if (f in d) { if (!HM.test(String(d[f]))) throw new Error(f + ' must be HH:MM'); o[f] = String(d[f]); } });
        if ('syncCalendar' in d) o.syncCalendar = !!d.syncCalendar;
        if (!Object.keys(o).length) throw new Error('no date fields for ' + k);
        clean[k] = o;
      });
      const bk = await autoBackup(db, trip, who), was = s.data.stopDates || {}, before = {};
      all.forEach(k => { before[k] = plain(was[k]) || null; });
      if (Object.keys(clean).length) await s.ref.set({ stopDates: clean }, { merge: true });
      for (const k of clear) await s.ref.update(new admin.firestore.FieldPath('stopDates', k), admin.firestore.FieldValue.delete());
      await log(db, who, { op, trip, seg, reason: why, before: JSON.stringify(before).slice(0, 4000), after: JSON.stringify(clean).slice(0, 4000), cleared: clear.join(' '), backup: bk.id });
      return { ok: true, changed: Object.keys(clean).length, cleared: clear.length, before, backup: bk.id };
    }
    case 'addStop': {   /* {trip, segId, at (1-based position, default = end), fromPlace:{region,placeId} and/or stop:{fields}} */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), s = await segStops(db, trip, seg);
      let data = {};
      if (b.fromPlace) { const r = region(b.fromPlace.region), pid = id(b.fromPlace.placeId, 'placeId'), p = await db.doc('locations/' + r + '/items/' + pid).get();
        if (!p.exists) throw new Error('place not found: ' + r + '/' + pid); data = stopFromPlace(r, pid, p.data() || {}); }
      Object.assign(data, noObjIds(b.stop || {}));
      if (!data.name) throw new Error('a stop needs a name (or fromPlace)');
      if (!isFinite(Number(data.lat)) || !isFinite(Number(data.lng)) || (!Number(data.lat) && !Number(data.lng))) throw new Error('a stop needs lat and lng');
      const at = Math.min(Math.max(parseInt(b.at, 10) || s.stops.length + 1, 1), s.stops.length + 1);
      const bk = await autoBackup(db, trip, who), sid = newId('stop');
      if (!data.code) data.code = await nextCode(db, trip);
      if (!data.status) data.status = 'Planning';
      const ref = s.ref.collection('stops').doc(sid), ops = [[ref, 'set', Object.assign(data, { order: at })]];
      const list = s.stops.slice(); list.splice(at - 1, 0, { id: sid, ref, d: { order: at } }); renumber(ops, list);   /* the new stop already has its order, the others shift */
      await commitAll(db, ops);
      await log(db, who, { op, trip, seg, stop: sid, name: data.name, at, reason: why, backup: bk.id });
      return { ok: true, stopId: sid, code: data.code, position: at, backup: bk.id };
    }
    case 'moveStop': {   /* {trip, segId, stopId, toSegId (default same), at (1-based position in the target)} — dates go along */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), sid = id(b.stopId, 'stopId'), to = b.toSegId ? id(b.toSegId, 'toSegId') : seg;
      const s = await segStops(db, trip, seg), st = s.stops.find(x => x.id === sid); if (!st) throw new Error('stop not in segment ' + seg);
      const bk = await autoBackup(db, trip, who), ops = [], date = (s.data.stopDates || {})[sid];
      if (to === seg) {
        const list = s.stops.filter(x => x.id !== sid), at = Math.min(Math.max(parseInt(b.at, 10) || list.length + 1, 1), list.length + 1);
        list.splice(at - 1, 0, st); renumber(ops, list); await commitAll(db, ops);
        await log(db, who, { op, trip, seg, stop: sid, name: st.d.name || '', at, reason: why, backup: bk.id });
        return { ok: true, moved: st.d.name || sid, position: at, backup: bk.id };
      }
      const t = await segStops(db, trip, to), at = Math.min(Math.max(parseInt(b.at, 10) || t.stops.length + 1, 1), t.stops.length + 1);
      const nref = t.ref.collection('stops').doc(sid), tl = t.stops.slice(); tl.splice(at - 1, 0, { id: sid, ref: nref, d: { order: -1 } });
      ops.push([nref, 'set', Object.assign({}, st.d, { order: at })]);
      tl.forEach((x, j) => { if (x.id !== sid && (x.d.order || 0) !== j + 1) ops.push([x.ref, 'set', { order: j + 1 }, { merge: true }]); });
      ops.push([st.ref, 'del']); renumber(ops, s.stops.filter(x => x.id !== sid));
      if (date) ops.push([t.ref, 'set', { stopDates: { [sid]: date } }, { merge: true }]);
      await commitAll(db, ops);
      if (date) await s.ref.update(new admin.firestore.FieldPath('stopDates', sid), admin.firestore.FieldValue.delete());
      await log(db, who, { op, trip, from: seg, to, stop: sid, name: st.d.name || '', at, reason: why, backup: bk.id });
      return { ok: true, moved: st.d.name || sid, toSegId: to, position: at, backup: bk.id };
    }
    case 'reorderStops': {   /* {trip, segId, order:[all stop ids of that segment in the new order]} */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), s = await segStops(db, trip, seg), want = Array.isArray(b.order) ? b.order.map(String) : [];
      const have = s.stops.map(x => x.id);
      if (want.length !== have.length || want.some(k => have.indexOf(k) < 0)) throw new Error('order must list ALL ' + have.length + ' stop ids of this segment exactly once');
      const bk = await autoBackup(db, trip, who), ops = []; renumber(ops, want.map(k => s.stops.find(x => x.id === k))); await commitAll(db, ops);
      await log(db, who, { op, trip, seg, reason: why, before: have.join(' '), after: want.join(' '), backup: bk.id });
      return { ok: true, backup: bk.id };
    }
    case 'deleteStop': {
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), sid = id(b.stopId, 'stopId'), s = await segStops(db, trip, seg), st = s.stops.find(x => x.id === sid);
      if (!st) throw new Error('stop not in segment ' + seg);
      const bk = await autoBackup(db, trip, who), ops = [[st.ref, 'del']]; renumber(ops, s.stops.filter(x => x.id !== sid)); await commitAll(db, ops);
      if ((s.data.stopDates || {})[sid]) await s.ref.update(new admin.firestore.FieldPath('stopDates', sid), admin.firestore.FieldValue.delete());
      await log(db, who, { op, trip, seg, stop: sid, name: st.d.name || '', reason: why, before: JSON.stringify(plain(st.d)).slice(0, 4000), backup: bk.id });
      return { ok: true, deleted: st.d.name || sid, backup: bk.id, undo: 'restoreBackup with this backup id, or addStop with the old fields' };
    }
    case 'addSegment': {   /* {trip, afterSeg (number or segId; 0 = at the start; default = at the end), label} */
      const trip = id(b.trip, 'trip'), tref = db.doc('trips/' + trip);
      const segs = (await tref.collection('segments').get()).docs.map(d => ({ id: d.id, ref: d.ref, d: d.data() || {} })).sort((a, b2) => (a.d.order || 0) - (b2.d.order || 0));
      let pos = segs.length;
      if (b.afterSeg !== undefined && b.afterSeg !== null && b.afterSeg !== '') { const a = String(b.afterSeg); const i = segs.findIndex(x => x.id === a); pos = i >= 0 ? i + 1 : Math.min(Math.max(parseInt(a, 10) || 0, 0), segs.length); }
      const bk = await autoBackup(db, trip, who), sid = newId('seg'), ref = tref.collection('segments').doc(sid);
      const list = segs.slice(); list.splice(pos, 0, { id: sid, ref, d: {} });
      const ops = list.map((x, i) => x.id === sid ? [ref, 'set', { name: '', customLabel: String(b.label || '').slice(0, 80), order: i + 1, color: '#1D4ED8', stopDates: {} }] : [x.ref, 'set', { order: i + 1 }, { merge: true }]);
      await commitAll(db, ops);
      await log(db, who, { op, trip, seg: sid, position: pos + 1, reason: why, backup: bk.id });
      return { ok: true, segId: sid, segmentNumber: pos + 1, backup: bk.id };
    }
    case 'deleteSegment': {   /* removes the segment and its stops; the backup keeps everything */
      const trip = id(b.trip, 'trip'), seg = id(b.segId, 'segId'), s = await segStops(db, trip, seg);
      const bk = await backup(db, trip, WHO[who] + ': before deleting segment ' + seg + (why ? ' — ' + why : ''));
      const ops = s.stops.map(x => [x.ref, 'del']); ops.push([s.ref, 'del']); await commitAll(db, ops);
      const rest = (await db.collection('trips/' + trip + '/segments').get()).docs.map(d => ({ ref: d.ref, d: d.data() || {} })).sort((a, b2) => (a.d.order || 0) - (b2.d.order || 0));
      const ro = []; renumber(ro, rest); await commitAll(db, ro);
      await log(db, who, { op, trip, seg, stops: s.stops.map(x => x.d.name || x.id).join(' | ').slice(0, 4000), reason: why, backup: bk.id });
      return { ok: true, deletedStops: s.stops.length, backup: bk.id };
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
      await log(db, who, { op, trip, restored: bid, safetyBackup: safety.id, reason: why });
      return { ok: true, restored: bid, backupOfStateBefore: safety.id, note: 'to undo this restore: restoreBackup with ' + safety.id };
    }

    /* ---------- writing: places list ---------- */
    case 'addPlace': {
      const r = region(b.region), f = noObjIds(b.fields || {});
      if (!f.name || !isFinite(Number(f.lat)) || !isFinite(Number(f.lng))) throw new Error('a place needs name, lat and lng');
      const ref = db.collection('locations/' + r + '/items').doc(), regionDoc = db.doc('locations/' + r);
      if (!(await regionDoc.get()).exists) throw new Error('region not found: ' + r + ' (lowercase name as in the app)');
      await ref.set(Object.assign({ status: 'Planning', createdAt: new Date().toISOString(), ratings: {}, pinned: false }, f));
      await log(db, who, { op, path: ref.path, name: f.name, reason: why });
      return { ok: true, region: r, placeId: ref.id };
    }
    case 'patchPlace': {   /* any fields; remove = field names to delete */
      const r = region(b.region), pid = id(b.placeId, 'placeId'), f = noObjIds(b.fields || {}), rm = Array.isArray(b.remove) ? b.remove.map(String).filter(Boolean) : [];
      if (!Object.keys(f).length && !rm.length) throw new Error('nothing to change');
      const ref = db.doc('locations/' + r + '/items/' + pid), cur = await ref.get(); if (!cur.exists) throw new Error('place not found: ' + r + '/' + pid);
      const old = cur.data() || {}, before = {};
      if (('lat' in f || 'lng' in f) && !('mapsUrl' in f) && /^https:\/\/www\.google\.com\/maps\?q=-?[\d.]+,-?[\d.]+$/.test(old.mapsUrl || ''))
        f.mapsUrl = 'https://www.google.com/maps?q=' + ('lat' in f ? f.lat : old.lat) + ',' + ('lng' in f ? f.lng : old.lng);
      Object.keys(f).concat(rm).forEach(k => { before[k] = plain(old[k]); });
      const upd = Object.assign({}, f); rm.forEach(k => { upd[k] = admin.firestore.FieldValue.delete(); });
      await ref.set(upd, { mergeFields: Object.keys(upd) });
      await log(db, who, { op, path: ref.path, name: old.name || '', reason: why, before: JSON.stringify(before).slice(0, 4000), after: JSON.stringify(f).slice(0, 4000), removed: rm.join(' ') });
      return { ok: true, place: old.name || pid, before };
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
