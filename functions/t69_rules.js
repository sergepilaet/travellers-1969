/* Travellers 1969 - integrity rules v312, ONE implementation shared by the connector (claudeAccess v9, gptAccess v4) and the migration tool.
 * The planner (index.html v311) implements the same rules in the browser; the regression tests compare both on the real trip.
 * Pure functions, no I/O.  Segments are {id, order, stopDates:{stopId:{arrivalDate,departureDate,...}}, stops:[...]} in list order.
 *
 * Fields:  baseStopId · excursionGroupId · excursionOrder · excOptional · sharedBoundaryId · sideKind 'alt' + altOf
 * Rule 0   the list position is what the app edits; the links are what the connector edits.  The connector must ALWAYS write both
 *          (baseStopId AND the position), and call fillLinks()/syncBoundaries() before saving, so that app and connector agree.
 */
'use strict';
const isSide = st => !!st && (st.sideKind === 'trip' || st.sideKind === 'hotel' || st.sideKind === 'alt');
const isSideAt = (s, i) => i > 0 && isSide(s[i]);
const SYNC = ['name', 'state', 'lat', 'lng', 'category', 'status', 'pass', 'freeStay', 'mealsIn', 'booked', 'sourceSheet', 'sourceRow']; // never cost / actual / extrasJson / noCost (they change the budget)
const num = v => { const n = parseFloat(v); return isNaN(n) ? null : n; };
const sameCoord = (a, b) => Math.abs(num(a.lat) - num(b.lat)) < 2e-4 && Math.abs(num(a.lng) - num(b.lng)) < 2e-4;   /* same rule as the planner (t69SamePlace): coordinates only */
const same = sameCoord;
const pd = s => { const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : null; };
const newId = p => p + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

/* positional truth -> links.  Same algorithm as the planner's t69FillLinks. */
function fillLinks(seg) {
  const s = seg.stops; let base = null; const grp = {};
  s.forEach((st, i) => {
    const clr = (k, v) => { if (st[k]) st[k] = v; };
    if (i === 0 || !isSide(st)) { base = st; clr('baseStopId', ''); clr('altOf', ''); clr('excursionGroupId', ''); clr('excursionOrder', 0); clr('excOptional', false); return; }
    if (base && st.baseStopId !== base.id) st.baseStopId = base.id;
    if (st.sideKind === 'alt') { if (base && st.altOf !== base.id) st.altOf = base.id; clr('excursionGroupId', ''); st.excursionOrder = 0; return; }
    clr('altOf', '');
    if (st.sideKind !== 'trip') { clr('excursionGroupId', ''); st.excursionOrder = 0; return; }
    const g = st.excursionGroupId; if (!g) { st.excursionOrder = 0; return; }
    if (grp[g] && grp[g].base !== (base && base.id)) { st.excursionGroupId = ''; st.excursionOrder = 0; return; }
    if (!grp[g]) grp[g] = { base: base && base.id, n: 0 }; grp[g].n++; st.excursionOrder = grp[g].n;
  });
  return seg;
}
/* links -> position (what to do with data written by a connector before saving).  Same as the planner's t69Reconcile. */
function reconcile(seg) {
  const s = seg.stops; if (s.length < 2) return 0;
  const main = [], sides = [];
  s.forEach((st, i) => { if (i === 0 || !isSide(st)) main.push(st); else sides.push({ st, ix: i }); });
  const byId = {}; main.forEach(m => { byId[m.id] = m; });
  const posBase = ix => { for (let j = ix - 1; j >= 0; j--) if (j === 0 || !isSide(s[j])) return s[j]; return s[0]; };
  const gmin = {}; sides.forEach(x => { const g = x.st.sideKind === 'trip' && x.st.excursionGroupId; if (g && (gmin[g] == null || x.ix < gmin[g])) gmin[g] = x.ix; });
  const bucket = {}; main.forEach(m => { bucket[m.id] = []; });
  sides.forEach(x => { const b = (x.st.baseStopId && byId[x.st.baseStopId]) || posBase(x.ix), g = x.st.sideKind === 'trip' && x.st.excursionGroupId;
    x.key = g ? gmin[g] + (+x.st.excursionOrder || 0) / 1000 : x.ix; (bucket[b.id] = bucket[b.id] || []).push(x); });
  const out = []; main.forEach(m => { out.push(m); (bucket[m.id] || []).sort((a, b) => a.key - b.key).forEach(x => out.push(x.st)); });
  let moved = 0; out.forEach((x, q) => { if (x !== s[q]) moved++; });
  if (moved) seg.stops = out; return moved;
}
function pairKeys(segments) { const h = new Set(); boundaryPairs(segments).forEach(p => h.add(p.a.id + '|' + p.b.id)); return h; }
function boundaryPairs(segments, hints) {
  /* a pair = last route stop of segment n + first stop of segment n+1 with the same coordinates.  Also a pair: both carry the same
   * sharedBoundaryId, or the caller knew them as a pair before an edit that changed their coordinates (hints: Set of 'aId|bId'). */
  const out = [], R = segments.slice().sort((a, b) => (+a.order || 0) - (+b.order || 0));
  for (let n = 0; n + 1 < R.length; n++) { const a = R[n], b = R[n + 1]; let li = -1;
    for (let j = a.stops.length - 1; j > 0; j--) if (!isSide(a.stops[j])) { li = j; break; }
    if (li < 0 && a.stops.length) li = 0;
    const f = b.stops[0], l = a.stops[li];
    if (li >= 0 && f && l && (same(l, f) || (l.sharedBoundaryId && l.sharedBoundaryId === f.sharedBoundaryId) || (hints && hints.has(l.id + '|' + f.id)))) out.push({ n, sa: a, sb: b, a: l, b: f }); }
  return out;
}
/* both twins get one id; fields filled on one side only go to the other; hide always wins.
 * editedStopId (optional): the stop the caller just edited leads on conflicts, else the earlier segment leads. Returns ids of segments that changed. */
function syncBoundaries(segments, editedStopId, only, hints) {
  const ch = new Set();
  boundaryPairs(segments, hints).forEach(p => {
    if (only && !only.has(p.sa.id) && !only.has(p.sb.id)) return;   /* v312: only borders next to a segment that was just edited */
    const id = p.a.sharedBoundaryId || p.b.sharedBoundaryId || newId('sb_');
    if (p.a.sharedBoundaryId !== id) { p.a.sharedBoundaryId = id; ch.add(p.sa.id); }
    if (p.b.sharedBoundaryId !== id) { p.b.sharedBoundaryId = id; ch.add(p.sb.id); }
    SYNC.forEach(f => {
      if (JSON.stringify(p.a[f]) === JSON.stringify(p.b[f])) return;
      const e = v => v == null || v === '' || v === false || v === 0;
      if (e(p.a[f]) && e(p.b[f])) return;   /* both empty (missing / false / '' / 0): nothing to copy */
      const hit = editedStopId != null && (p.a.id === editedStopId || p.b.id === editedStopId);
      let lead = p.b.id === editedStopId ? p.b : p.a, fol = lead === p.a ? p.b : p.a;
      if (e(lead[f]) && !e(fol[f]) && !hit) { const t = lead; lead = fol; fol = t; }
      else if (editedStopId != null && !hit && !e(lead[f]) && !e(fol[f])) return;   /* an unrelated border with a real conflict is left alone (the integrity check reports it) */
      fol[f] = lead[f]; ch.add((fol === p.a ? p.sa : p.sb).id);
    });
    if (p.a.hidePublic || p.b.hidePublic) [[p.a, p.sa], [p.b, p.sb]].forEach(([x, sg]) => { if (!x.hidePublic || x.showPublic) { x.hidePublic = true; x.showPublic = false; ch.add(sg.id); } });
    else if (!!p.a.showPublic !== !!p.b.showPublic) { const sh = !!(p.a.showPublic || p.b.showPublic); [[p.a, p.sa], [p.b, p.sb]].forEach(([x, sg]) => { if (!!x.showPublic !== sh) { x.showPublic = sh; ch.add(sg.id); } }); }
  });
  /* a stop that is no longer one half of a border pair must not keep a sharedBoundaryId */
  const inPair = new Set(); boundaryPairs(segments, hints).forEach(p => { inPair.add(p.a.id); inPair.add(p.b.id); });
  segments.forEach(sg => sg.stops.forEach(st => { if (st.sharedBoundaryId && !inPair.has(st.id)) { st.sharedBoundaryId = ''; ch.add(sg.id); } }));
  return [...ch];
}

/* ---- v312 additions ---- */
/* Fingerprint of a segment's layout (order of stop ids + their side kind).  Whoever writes links ALSO writes this on the segment.
 * An older app version that reorders / adds / deletes stops does not update it, so a later reader can tell "the links are current"
 * (signature matches) from "somebody moved things after the links were written" (signature differs: the list position wins). */
function layoutSig(seg) {
  const s = seg.stops.map(x => x.id + ':' + (x.sideKind || '')).join('|'); let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(36) + '.' + seg.stops.length;
}
/* load rule: links win ONLY when the layout signature still matches; with a stale or missing-after-change signature the position wins */
function reconcileTrusted(seg) {
  if (seg.layoutSig && seg.layoutSig !== layoutSig(seg)) { fillLinks(seg); return { moved: 0, trusted: false }; }
  return { moved: reconcile(seg), trusted: true };
}
/* index of the last stop that belongs to the block of the route stop at i (its side trips, hotel lines and alternatives) */
function blockEnd(stops, i) { let j = i + 1; while (j < stops.length && isSide(stops[j])) j++; return j - 1; }
/* a main stop may not be dropped INTO the block of another stop: move the insert position to the end of that block */
function safeInsertAt(stops, at0, newIsSide) {
  let at = Math.min(Math.max(at0, 0), stops.length);
  if (newIsSide || at === 0 || at >= stops.length) return at;
  while (at < stops.length && isSide(stops[at])) at++;
  return at;
}
const PLACE_FIELDS = ['name', 'state', 'lat', 'lng', 'category', 'status', 'pass', 'freeStay', 'mealsIn', 'booked', 'sourceSheet', 'sourceRow',
  'cost', 'actual', 'noCost', 'extrasJson', 'daysOff', 'postsJson', 'autoPostsJson', 'hidePublic', 'showPublic'];
const COST_FIELDS = ['cost', 'actual', 'noCost', 'extrasJson', 'daysOff'];
/* Choose an alternative stay as the active one.  segments: [{id, order, stopDates, stops}], all of the trip, in memory.
 * - a normal stay: the two records swap ROLES (the alternative becomes the route stop, the old stay becomes the alternative), the dates follow the record.
 * - a stay on a shared border: the records keep their identity (id, sharedBoundaryId, twin, dates, position) and swap their CONTENT instead, so the
 *   segment does not have to be re-divided; the twin gets the new place through syncBoundaries.
 * returns {ok, mode, msg, changedSegs:[ids], datesChanged:[segIds]} or {ok:false, needForce?, msg}. */
function altSelect(segments, segId, altId, opts) {
  opts = opts || {};
  const sg = segments.find(x => x.id === segId); if (!sg) return { ok: false, msg: 'segment not found' };
  const ai = sg.stops.findIndex(x => x.id === altId), alt = sg.stops[ai];
  if (!alt || alt.sideKind !== 'alt') return { ok: false, msg: 'this is not an alternative stay' };
  let bi = ai - 1; while (bi > 0 && isSide(sg.stops[bi])) bi--;
  const act = sg.stops[bi]; if (!act || bi < 0 || (bi > 0 && isSide(act))) return { ok: false, msg: 'no active stay found' };
  if (act.booked && !alt.booked && !opts.force) return { ok: false, needForce: true, msg: 'the current stay "' + (act.name || '') + '" is booked; choosing another stay does not cancel it (send force:true to continue)' };
  const pairs = boundaryPairs(segments), twin = pairs.find(p => p.a === act || p.b === act);
  const changed = new Set([sg.id]);
  if (twin) {   /* content swap */
    const keep = {}; PLACE_FIELDS.forEach(f => { keep[f] = act[f]; });
    PLACE_FIELDS.forEach(f => { if (alt[f] === undefined) delete act[f]; else act[f] = alt[f]; if (keep[f] === undefined) delete alt[f]; else alt[f] = keep[f]; });
    const other = twin.a === act ? twin.b : twin.a, otherSg = twin.a === act ? twin.sb : twin.sa;
    const had = COST_FIELDS.some(f => other[f]);
    PLACE_FIELDS.forEach(f => { if (COST_FIELDS.indexOf(f) >= 0 && !had) return; if (act[f] === undefined) delete other[f]; else other[f] = act[f]; });
    changed.add(otherSg.id);
    return { ok: true, mode: 'content', msg: '"' + (act.name || '') + '" is now the active stay (border stop: both segments updated); "' + (alt.name || '') + '" is kept as an alternative.', changedSegs: [...changed], datesChanged: [] };
  }
  /* role swap: [act, sides…, alts…] -> [alt, act(as alt), sides…, other alts…] */
  const home = sg.id, rec = (sg.stopDates || {})[act.id] || null;
  sg.stops.splice(ai, 1); const pos = sg.stops.indexOf(act);
  alt.sideKind = ''; alt.altOf = ''; alt.baseStopId = ''; act.sideKind = 'alt'; act.altOf = alt.id;
  sg.stops.splice(pos, 0, alt);
  const dch = [];
  if (rec) { sg.stopDates = sg.stopDates || {}; sg.stopDates[alt.id] = Object.assign({}, rec); delete sg.stopDates[act.id]; dch.push(sg.id); }
  fillLinks(sg);
  return { ok: true, mode: 'role', msg: '"' + (alt.name || '') + '" is now the active stay; "' + (act.name || '') + '" is kept as an alternative.', changedSegs: [...changed], datesChanged: dch };
}

/* same checks as the planner's Integrity check (v311), same codes */
function validate(segments) {
  const out = [], segs = segments.slice().sort((a, b) => (+a.order || 0) - (+b.order || 0));
  const add = (sev, code, sg, st, problem) => out.push({ sev, code, seg: sg ? sg.id : '', stop: st ? st.name : '', stopId: st ? st.id : '', problem });
  let noBase = 0;
  segs.forEach(sg => {
    const s = sg.stops, groups = {}; let base = null;
    s.forEach((st, i) => {
      if (i === 0 || !isSide(st)) { base = st; if (st.altOf) add('warning', 'ALT_ON_ROUTE', sg, st, 'route stop carries altOf'); return; }
      if (!st.baseStopId) noBase++; else if (base && st.baseStopId !== base.id) add('warning', 'BASE_MISMATCH', sg, st, 'baseStopId does not match the list position');
      if (st.sideKind === 'alt') {
        if (!st.altOf) add('warning', 'ALT_NO_TARGET', sg, st, 'alternative without altOf'); else if (base && st.altOf !== base.id) add('critical', 'ALT_TARGET', sg, st, 'alternative points to another stay');
        if (st.booked) add('warning', 'ALT_BOOKED', sg, st, 'alternative is booked');
        const d = (sg.stopDates || {})[st.id]; if (d && (d.arrivalDate || d.departureDate)) add('info', 'ALT_DATES', sg, st, 'alternative has its own dates (ignored)');
        if (st.cost || st.actual) add('info', 'ALT_COST', sg, st, 'alternative has a price (not counted)');
      }
      if (st.sideKind === 'trip' && st.excursionGroupId) { const g = groups[st.excursionGroupId] = groups[st.excursionGroupId] || { base: base && base.id, ix: [], ord: {} };
        if (g.base !== (base && base.id)) add('critical', 'EXC_BASE', sg, st, 'loop split over two stays'); g.ix.push(i);
        const o = +st.excursionOrder || 0; if (o) { if (g.ord[o]) add('warning', 'EXC_ORDER_DUP', sg, st, 'duplicate order ' + o); g.ord[o] = 1; } else add('info', 'EXC_ORDER_NONE', sg, st, 'no order number'); }
      if (st.sideKind !== 'trip' && st.excursionGroupId) add('warning', 'EXC_KIND', sg, st, 'only side trips can be in a loop');
      if ((+st.cost < 0) || (+st.actual < 0)) add('critical', 'COST_NEG', sg, st, 'negative price');
    });
    Object.keys(groups).forEach(k => { const g = groups[k];
      if (g.ix.length < 2) add('info', 'EXC_SINGLE', sg, s[g.ix[0]], 'loop with one outing');
      for (let a = 1; a < g.ix.length; a++) if (g.ix[a] !== g.ix[a - 1] + 1) { add('warning', 'EXC_GAP', sg, s[g.ix[a]], 'outings of a loop are not adjacent'); break; } });
  });
  let noId = 0;
  boundaryPairs(segs).forEach(p => {
    if (!p.a.sharedBoundaryId || !p.b.sharedBoundaryId) noId++; else if (p.a.sharedBoundaryId !== p.b.sharedBoundaryId) add('critical', 'BOUNDARY_ID', p.sa, p.a, 'different sharedBoundaryId');
    const diff = SYNC.filter(f => JSON.stringify(p.a[f] || '') !== JSON.stringify(p.b[f] || '')); if (diff.length) add('warning', 'BOUNDARY_SYNC', p.sa, p.a, 'border records differ in ' + diff.join(', '));
    if (!!p.a.noCost !== !!p.b.noCost) add('warning', 'BOUNDARY_NOCOST', p.sa, p.a, 'noCost on one border record only');
    const da = (p.sa.stopDates || {})[p.a.id], db = (p.sb.stopDates || {})[p.b.id], has = d => d && (d.arrivalDate || d.departureDate);
    if (!!has(da) !== !!has(db)) add('warning', 'BOUNDARY_DATES_ONE', p.sa, p.a, 'dates on one record only');
  });
  if (noId) add('info', 'BOUNDARY_NOID', null, null, noId + ' borders without sharedBoundaryId');
  if (noBase) add('info', 'BASE_NOID', null, null, noBase + ' side trips without baseStopId');
  return out;
}
module.exports = { pairKeys, fillLinks, reconcile, reconcileTrusted, layoutSig, blockEnd, safeInsertAt, altSelect, boundaryPairs, syncBoundaries, validate, isSide, SYNC, PLACE_FIELDS, COST_FIELDS };
