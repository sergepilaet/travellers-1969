'use strict';
/* Travellers 1969 — newsletter tools for Claude (v2, 5 Dec 2026)
   v2: brevoAddContacts (adds/updates people in ONE named list, e.g. "Friends & family"; never removes),
       campaigns may go to several lists (listIds), test mails also to Serge's own Gmail.
   Called only through claudeAccess (needs the secret Claude key). Uses the BREVO_KEY secret, never shown.
   - nlUploadImage: stores a newsletter image in Firestore (newsletterImages); it is served publicly by
     claudeAccess?img=<id> so mail clients can show it.
   - brevo*: read the Followers list and senders, create/update a campaign DRAFT, send a TEST,
     schedule only with confirm:"SERGE-OK", create the double-opt-in template.
   Never deletes anything, never sends immediately, never changes who is on the list. */
const LIST_ID = 3;
const SENDER = { name: 'Travellers 1969', email: 'btravellers1969@gmail.com' };
const TEST_OK = ['btravellers1969@gmail.com', 'sergepilaet@gmail.com'].concat(String(process.env.TEST_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const ID_RE = /^[a-z0-9][a-z0-9-]{1,60}$/;

async function brevo(method, path, body) {
  const key = process.env.BREVO_KEY;
  if (!key) throw new Error('BREVO_KEY not available');
  const r = await fetch('https://api.brevo.com/v3' + path, {
    method, headers: { 'api-key': key, accept: 'application/json', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const txt = await r.text();
  let j = null; try { j = txt ? JSON.parse(txt) : {}; } catch (e) { j = { raw: txt.slice(0, 500) }; }
  if (!r.ok) throw new Error('Brevo ' + r.status + ': ' + (j && (j.message || j.code) || txt).toString().slice(0, 300));
  return j;
}
function mailFields(b) {
  const o = {};
  if (Array.isArray(b.listIds) && b.listIds.length) o.recipients = { listIds: b.listIds.map(n => parseInt(n, 10)).filter(n => n > 0).slice(0, 10) };
  if (b.name) o.name = String(b.name).slice(0, 200);
  if (b.subject) o.subject = String(b.subject).slice(0, 300);
  if (b.previewText !== undefined) o.previewText = String(b.previewText).slice(0, 300);
  if (b.htmlContent) {
    const h = String(b.htmlContent);
    if (h.length > 900000) throw new Error('htmlContent too big');
    if (/data:image\//i.test(h)) throw new Error('htmlContent contains embedded images: upload them with nlUploadImage and use the URL');
    o.htmlContent = h;
  }
  return o;
}
async function draftOnly(id) {
  const c = await brevo('GET', '/emailCampaigns/' + encodeURIComponent(id));
  if (c.status !== 'draft') throw new Error('campaign ' + id + ' is not a draft (status: ' + c.status + ')');
  return c;
}

async function handle(db, op, b, log) {
  switch (op) {
    case 'nlUploadImage': {   /* {id:"01-dunes", base64:"...", type:"image/jpeg"} */
      const id = String(b.id || '').toLowerCase();
      if (!ID_RE.test(id)) throw new Error('bad id (a-z, 0-9, -)');
      const type = b.type === 'image/png' ? 'image/png' : 'image/jpeg';
      const data = String(b.base64 || '').replace(/^data:[^,]+,/, '');
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length < 100 || bytes.length > 700000) throw new Error('image must be 0.1–700 KB');
      await db.doc('newsletterImages/' + id).set({ type, data: bytes.toString('base64'), bytes: bytes.length, at: new Date().toISOString() });
      await log(db, { op, id, bytes: bytes.length });
      return { ok: true, url: 'https://europe-west1-travellers-1969-b3a8e.cloudfunctions.net/claudeAccess?img=' + id };
    }
    case 'brevoListContacts': {
      const j = await brevo('GET', '/contacts/lists/' + LIST_ID + '/contacts?limit=500&offset=0');
      return { count: j.count, contacts: (j.contacts || []).map(c => ({ email: c.email, name: (c.attributes || {}).FIRSTNAME || '', source: (c.attributes || {}).SOURCE || '', created: c.createdAt, blocked: !!c.emailBlacklisted })) };
    }
    case 'brevoListLists': {
      const j = await brevo('GET', '/contacts/lists?limit=50&offset=0');
      return { lists: (j.lists || []).map(l => ({ id: l.id, name: l.name, subscribers: l.uniqueSubscribers || l.totalSubscribers || 0 })) };
    }
    case 'brevoAddContacts': {   /* {listName:"Friends & family", contacts:[{email, firstName?, lastName?}]} — creates the list if needed, adds/updates, never removes */
      const name = String(b.listName || '').trim().slice(0, 60);
      if (!name) throw new Error('listName needed');
      const list = Array.isArray(b.contacts) ? b.contacts.slice(0, 200) : [];
      if (!list.length) throw new Error('contacts needed');
      const all = await brevo('GET', '/contacts/lists?limit=50&offset=0');
      let L = (all.lists || []).find(x => x.name === name);
      if (!L) {
        const f = await brevo('GET', '/contacts/folders?limit=10&offset=0');
        const folderId = ((f.folders || [])[0] || {}).id; if (!folderId) throw new Error('no Brevo folder found');
        L = await brevo('POST', '/contacts/lists', { name, folderId });
      }
      const done = [], failed = [];
      for (const c of list) {
        const email = String(c.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) { failed.push({ email, error: 'bad email' }); continue; }
        const attributes = {}; if (c.firstName) attributes.FIRSTNAME = String(c.firstName).slice(0, 60); if (c.lastName) attributes.LASTNAME = String(c.lastName).slice(0, 60);
        try { await brevo('POST', '/contacts', { email, attributes, listIds: [L.id], updateEnabled: true }); done.push(email); }
        catch (e) { failed.push({ email, error: String(e.message).slice(0, 150) }); }
      }
      await log(db, { op, listId: L.id, listName: name, added: done.length, failed: failed.length });
      return { ok: true, listId: L.id, listName: name, added: done.length, failed };
    }
    case 'brevoListSenders': {
      const j = await brevo('GET', '/senders');
      return { senders: (j.senders || []).map(s => ({ id: s.id, name: s.name, email: s.email, active: s.active })) };
    }
    case 'brevoCreateCampaignDraft': {
      const f = mailFields(b);
      if (!f.name || !f.subject || !f.htmlContent) throw new Error('name, subject and htmlContent are needed');
      const j = await brevo('POST', '/emailCampaigns', Object.assign({ recipients: { listIds: [LIST_ID] } }, f, { sender: SENDER, replyTo: SENDER.email }));
      await log(db, { op, id: j.id, name: f.name, subject: f.subject });
      return { ok: true, id: j.id, link: 'https://app.brevo.com/marketing-campaign/edit/' + j.id };
    }
    case 'brevoUpdateCampaignDraft': {
      const id = parseInt(b.id, 10); if (!id) throw new Error('id needed');
      await draftOnly(id);
      const f = mailFields(b); if (!Object.keys(f).length) throw new Error('nothing to change');
      await brevo('PUT', '/emailCampaigns/' + id, f);
      await log(db, { op, id, fields: Object.keys(f).join(',') });
      return { ok: true, id };
    }
    case 'brevoGetCampaign': {
      const id = parseInt(b.id, 10); if (!id) throw new Error('id needed');
      const c = await brevo('GET', '/emailCampaigns/' + id);
      return { id: c.id, name: c.name, subject: c.subject, status: c.status, scheduledAt: c.scheduledAt || null, sentDate: c.sentDate || null,
        stats: (c.statistics && c.statistics.globalStats) || null };
    }
    case 'brevoSendTest': {   /* only to the brand address (+ TEST_EMAILS in functions/.env) */
      const id = parseInt(b.id, 10); if (!id) throw new Error('id needed');
      await draftOnly(id);
      const to = (Array.isArray(b.emails) && b.emails.length ? b.emails : ['btravellers1969@gmail.com']).map(e => String(e).trim().toLowerCase());
      const bad = to.filter(e => TEST_OK.indexOf(e) < 0);
      if (bad.length) throw new Error('test only allowed to: ' + TEST_OK.join(', '));
      await brevo('POST', '/emailCampaigns/' + id + '/sendTest', { emailTo: to });
      await log(db, { op, id, to: to.join(',') });
      return { ok: true, id, to };
    }
    case 'brevoScheduleCampaign': {   /* {id, scheduledAt:"2026-12-07T14:00:00Z", confirm:"SERGE-OK"} */
      if (b.confirm !== 'SERGE-OK') throw new Error('Serge has to say "send it" first (confirm missing)');
      const id = parseInt(b.id, 10); if (!id) throw new Error('id needed');
      const ms = Date.parse(b.scheduledAt || '');
      if (isNaN(ms) || ms < Date.now() + 5 * 60000) throw new Error('scheduledAt must be at least 5 minutes in the future (ISO time)');
      await draftOnly(id);
      await brevo('PUT', '/emailCampaigns/' + id, { scheduledAt: new Date(ms).toISOString() });
      await log(db, { op, id, scheduledAt: new Date(ms).toISOString() });
      return { ok: true, id, scheduledAt: new Date(ms).toISOString() };
    }
    case 'brevoCreateDoiTemplate': {   /* {subject, htmlContent} — must contain {{ doubleoptin }} */
      const h = String(b.htmlContent || '');
      if (!/\{\{\s*doubleoptin\s*\}\}/.test(h)) throw new Error('htmlContent must contain {{ doubleoptin }}');
      const j = await brevo('POST', '/smtp/templates', { templateName: 'T1969 confirm subscription', subject: String(b.subject || 'Please confirm your subscription').slice(0, 200),
        htmlContent: h, sender: SENDER, replyTo: SENDER.email, isActive: true, tag: 'optin' });
      await log(db, { op, id: j.id });
      return { ok: true, templateId: j.id, next: 'set BREVO_DOI_TEMPLATE = ' + j.id + ' in functions/index.js (subscriberToBrevo) and deploy' };
    }
    default: return null;
  }
}
async function serveImage(db, id, res) {
  id = String(id || '').toLowerCase();
  if (!ID_RE.test(id)) { res.status(404).send('not found'); return; }
  const d = await db.doc('newsletterImages/' + id).get();
  if (!d.exists) { res.status(404).send('not found'); return; }
  const x = d.data();
  res.set('Content-Type', x.type || 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.status(200).send(Buffer.from(x.data, 'base64'));
}
module.exports = { handle, serveImage };
