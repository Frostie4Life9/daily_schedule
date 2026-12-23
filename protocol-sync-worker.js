/* =========================================================
   Daily Protocol — sync endpoint
   Cloudflare Worker + KV. Free tier is far more than enough:
   this stores one small JSON blob and reads it a few times a day.

   THIS FILE IS THE SOURCE OF TRUTH for the protocol-sync Worker.
   To update the live Worker: Cloudflare dashboard > Workers & Pages >
   protocol-sync > Edit code > select all, delete, paste this file > Deploy.
   Bindings and secrets (STATE, SECRET, READ_KEY) are kept when you do.

   SETUP (dashboard, no command line needed)
   1. cloudflare.com -> sign up (free)
   2. Compute > Workers & Pages > Create > Start with Hello World
      -> name it e.g. "protocol-sync" -> Deploy
   3. Edit code -> delete everything -> paste this file -> Deploy
   4. The Worker's Settings tab > Bindings > Add > KV namespace
        Variable name: STATE
        KV namespace:  create one called "protocol" and pick it
   5. Same Settings tab > Variables and Secrets > Add
        Type:  Secret
        Name:  SECRET
        Value: a long random string you invent. This is the password
               that guards your data. Keep a copy — the app needs it.
   6. Deploy again. Your URL is shown at the top, something like
      https://protocol-sync.<your-subdomain>.workers.dev
      Paste that URL and the secret into the app's Sync panel.

   READ-ONLY ACCESS (for Claude / the morning brief)
   7. Settings > Variables and Secrets > Add
        Type:  Secret
        Name:  READ_KEY
        Value: a DIFFERENT long random string. It can only read.
      Then GET  https://protocol-sync.<sub>.workers.dev/read?k=<READ_KEY>
      returns the same JSON the app syncs. PUT/POST are refused on
      /read, and READ_KEY is never accepted on the main route.
      If READ_KEY is not set, /read is simply switched off.

   BUILD CHECKS (added 2026-12-13)
      GET  /checks  with x-sync-key (SECRET), or ?k=<READ_KEY> for read-only.
      POST /checks  {"answers":{"<build>#<n>":{a,note,at,v,t}}} with the SECRET.
      Add &fmt=md to a GET for a plain list: Broken, Works, Skipped.

   CANVAS FEED (added 2026-10-31)
      GET /canvas with headers x-sync-key (the SECRET) and x-feed (your
      private Canvas calendar link). The Worker fetches the .ics and hands
      it back, because Canvas sends no CORS headers and the app cannot
      fetch it directly. Only https links whose path is
      /feeds/calendars/<something>.ics are fetched, so this cannot be
      used as a general proxy, and it needs the same key as your state.

   SOMEDAY INBOX (added 2026-11-02)
      POST /inbox with header x-sync-key (the SECRET) and a JSON body
      {"text":"..."} (plain text works too) from a Siri / share-sheet
      Shortcut. It is held in KV under "inbox" until the app next opens,
      files it into Someday, and calls POST /inbox/ack {"ids":[...]} to
      drop what it took. GET /inbox lists what is waiting. Each entry is
      capped at 300 characters and the inbox at 100 entries.

   CANVAS GRADES (added 2026-12-03)
      GET /grades with header x-sync-key (the SECRET). The Worker asks the
      Canvas API for every current course (scores, groups, weights, drop
      rules) and returns the same JSON the grade grabber bookmark makes.
      Needs a Secret named CANVAS_TOKEN: Canvas > Account > Settings >
      + New Access Token. The token only ever goes to CANVAS_HOST
      (default byu.instructure.com; any other must end in
      .instructure.com), never comes back out, and is not stored in your
      synced state. Without it, /grades answers 404 {notoken:true}.

   OVERDUE NUDGES (added 2026-12-10)
      Web Push, no extra setup. The first time the app asks, the Worker makes
      its own VAPID key pair and keeps it in KV under "vapid" (the private key
      never leaves KV). Routes, all with x-sync-key:
        GET  /push/key    the public key the phone subscribes with
        POST /push/sub    {"sub":<PushSubscription JSON>} keeps it ("push" in KV, 5 max)
        POST /push/unsub  {"endpoint":"..."} drops it
        POST /push/test   sends a test notification to every subscription
      Every sync PUT copies summary.nudge (the step you are on, when it is due,
      and your nudge settings) to the small "nudge" key, only when it changed.
      A cron trigger (wrangler.jsonc, every minute) reads that one small key and,
      once the step is past due by your grace minutes and still unticked, sends
      "Brush was due 7:52am", plus one reminder later if you asked for it.
      Nothing is sent for a step more than 3 hours overdue, or before your day
      (or a block) has started, because those have no due time.

   TICK NEXT STEP (added 2026-12-11)
      For the iPhone, where an installed web app cannot have a widget or a
      Lock Screen button of its own. Routes, all with x-sync-key:
        POST /tick        ticks the step on top of Up Next, at this moment, and
                          answers {say:"Floss done. Next: Mouthwash by 7:54am"}
                          for the Shortcut's banner. An optional JSON body
                          {"id":"floss"} only ticks if that step is still on top.
        POST /tick/undo   takes back the last tick the app has not picked up yet
        GET  /ticks       what is waiting for the app; POST /ticks/ack {"ids":[...]}
      The Worker never edits your synced state. A tick waits in KV under "ticks"
      (like the Someday inbox) and the app files it the next time it opens, at the
      exact time you tapped, as a real tick that counts toward your pace. Until
      then /widget and the overdue nudge already treat it as done, so the
      Scriptable widget moves on straight away. Which step is on top comes from
      summary.widget.q (the next few open steps, their minutes and done-by
      times) from the last sync, and a tick is refused if that is not today's.

   WINDOWS WIDGET (added 2026-12-10)
      GET /widget with x-sync-key returns {w, t, dayStart}: summary.widget
      from the last sync (the step on top, its done-by time, the next two,
      done/total), so the Up Next card on the Windows Widgets board can
      refresh while the app is closed. Read-only, nothing stored.

   LEARNING SUITE GRADES (added 2026-12-03)
      POST /lsgrades with header x-sync-key and the JSON the Learning Suite
      userscript builds ({"src":"ls","courses":[...]}). Kept in KV under
      "lsgrades" (latest only, 1 MB cap). GET /lsgrades hands it to the app.

   Verify it works: opening the URL in a browser should return
   {"error":"unauthorized"} — that is the correct response. It means
   the Worker is live and refusing requests without the key.
   ========================================================= */

const KEYNAME = 'state';
/* KV holds values up to 25 MiB. 512 KB was an arbitrary early cap that a few
   months of history outgrew (Dec 2026, HTTP 413). 4 MB leaves years of room. */
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ICS = 5 * 1024 * 1024;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, x-sync-key, x-read-key, x-feed, x-sync-force',
  'Access-Control-Max-Age': '86400',
  /* Says "this is the Protocol Worker", so the app can tell when its sync URL
     points at one of your other Workers (Dec 2026: Playback's, HTTP 400). */
  'Access-Control-Expose-Headers': 'x-protocol-sync',
  'x-protocol-sync': '1'
};

function reply(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'content-type': 'application/json' }, CORS)
  });
}

/* length-independent compare, so response timing leaks nothing */
function keyMatches(given, want) {
  let ok = given.length === want.length;
  for (let i = 0; i < Math.max(given.length, want.length); i++) {
    if (given.charCodeAt(i) !== want.charCodeAt(i)) ok = false;
  }
  return ok;
}

/* ---- "Check this build" answers (added 2026-12-13) ----
   Each app build lists 1-3 things to check; the app posts your Works / Broken /
   Skip answers here. One KV key, merged per item, newer answer wins, so two
   devices never undo each other. Read by the app with the SECRET, and by
   Claude with READ_KEY: GET /checks?k=<READ_KEY>  (add &fmt=md for a list). */
const CHECKS = 'checks';
const CHECKS_MAX = 400;
const CHECK_A = ['works', 'broken', 'skip', ''];

async function checksRead(env) {
  try {
    const o = JSON.parse((await env.STATE.get(CHECKS)) || '{}');
    return (o && o.answers && typeof o.answers === 'object') ? o : { answers: {}, updated: null };
  } catch (e) { return { answers: {}, updated: null }; }
}

function checksMd(o) {
  const rows = Object.keys(o.answers).map(id => Object.assign({ id: id }, o.answers[id]))
    .filter(x => x.a).sort((a, b) => (+b.at || 0) - (+a.at || 0));
  const when = t => t ? new Date(+t).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : '?';
  const part = (k, title) => {
    const r = rows.filter(x => x.a === k);
    return '## ' + title + ' (' + r.length + ')\n' + (r.length ? r.map(x =>
      '- [' + x.id + '] ' + (x.t || '') + (x.note ? '\n  - Note: ' + x.note : '') + '\n  - Answered ' + when(x.at)).join('\n') : '- none') + '\n';
  };
  return '# Protocol build checks\nUpdated ' + when(o.updated) + '. Newest first. Fix Broken before new work.\n\n' +
    part('broken', 'Broken') + '\n' + part('works', 'Works') + '\n' + part('skip', 'Skipped');
}

async function checksRoute(request, env, url, canWrite) {
  const hdr = Object.assign({ 'cache-control': 'no-store' }, CORS);
  if (request.method === 'GET') {
    const o = await checksRead(env);
    if (url.searchParams.get('fmt') === 'md') {
      return new Response(checksMd(o), { headers: Object.assign({ 'content-type': 'text/markdown; charset=utf-8' }, hdr) });
    }
    return new Response(JSON.stringify(o), { headers: Object.assign({ 'content-type': 'application/json' }, hdr) });
  }
  if (!canWrite) return reply({ error: 'read-only' }, 405);
  if (request.method !== 'POST') return reply({ error: 'method not allowed' }, 405);
  const body = await request.text();
  if (body.length > 64 * 1024) return reply({ error: 'payload too large' }, 413);
  let inn;
  try { inn = JSON.parse(body).answers; } catch (e) { inn = null; }
  if (!inn || typeof inn !== 'object') return reply({ error: 'expected {"answers":{...}}' }, 400);
  const o = await checksRead(env);
  let n = 0;
  Object.keys(inn).slice(0, 100).forEach(id => {
    const x = inn[id];
    if (!x || typeof x !== 'object' || id.length > 60 || CHECK_A.indexOf(x.a) === -1) return;
    const at = Math.min(+x.at || Date.now(), Date.now() + 60e3);
    const have = o.answers[id];
    if (have && (+have.at || 0) >= at) return;
    o.answers[id] = { a: x.a, note: String(x.note || '').slice(0, 500), at: at,
      v: String(x.v || '').slice(0, 20), t: String(x.t || '').slice(0, 300) };
    n++;
  });
  const ids = Object.keys(o.answers);
  if (ids.length > CHECKS_MAX) {
    ids.sort((a, b) => (+o.answers[a].at || 0) - (+o.answers[b].at || 0))
      .slice(0, ids.length - CHECKS_MAX).forEach(id => { delete o.answers[id]; });
  }
  if (n) { o.updated = Date.now(); await env.STATE.put(CHECKS, JSON.stringify(o)); }
  return new Response(JSON.stringify(o), { headers: Object.assign({ 'content-type': 'application/json' }, hdr) });
}

/* ---- Someday inbox: things said to Siri wait here for the app ---- */
const INBOX = 'inbox';
const INBOX_MAX = 100;
const INBOX_TEXT = 300;

async function inboxRead(env) {
  try { const a = JSON.parse((await env.STATE.get(INBOX)) || '[]'); return Array.isArray(a) ? a : []; }
  catch (e) { return []; }
}

async function inbox(request, env, url) {
  if (url.pathname === '/inbox' && request.method === 'GET') {
    return new Response(JSON.stringify({ items: await inboxRead(env) }), {
      headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, CORS)
    });
  }
  if (request.method !== 'POST') return reply({ error: 'method not allowed' }, 405);
  const body = await request.text();
  if (body.length > 16 * 1024) return reply({ error: 'payload too large' }, 413);

  if (url.pathname === '/inbox/ack') {
    let ids;
    try { ids = JSON.parse(body).ids; } catch (e) { ids = null; }
    if (!Array.isArray(ids)) return reply({ error: 'expected {"ids":[...]}' }, 400);
    const left = (await inboxRead(env)).filter(x => ids.indexOf(x.id) === -1);
    await env.STATE.put(INBOX, JSON.stringify(left));
    return reply({ ok: true, left: left.length });
  }

  /* Shortcuts may send JSON {"text":...} or the raw text itself; take either. */
  let text = body;
  try { const j = JSON.parse(body); if (j && typeof j === 'object') text = j.text; } catch (e) {}
  text = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, INBOX_TEXT);
  if (!text) return reply({ error: 'nothing to add' }, 400);
  const a = await inboxRead(env);
  if (a.length >= INBOX_MAX) return reply({ error: 'inbox full: open the app to file what is waiting' }, 429);
  a.push({ id: 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: text, t: Date.now() });
  await env.STATE.put(INBOX, JSON.stringify(a));
  return reply({ ok: true, waiting: a.length });
}

/* Fetch a Canvas calendar feed for the app. */
async function canvasFeed(request) {
  const raw = (request.headers.get('x-feed') || '').trim().replace(/^webcals?:\/\//i, 'https://');
  let feed;
  try { feed = new URL(raw); } catch (e) { return reply({ error: 'missing or invalid feed link' }, 400); }
  if (feed.protocol !== 'https:' || !/^\/feeds\/calendars\/[^\/]+\.ics$/i.test(feed.pathname)) {
    return reply({ error: 'not a Canvas calendar feed link' }, 400);
  }
  let r;
  try {
    r = await fetch(feed.toString(), {
      headers: { 'accept': 'text/calendar, */*', 'user-agent': 'protocol-sync (personal Canvas feed)' },
      redirect: 'follow'
    });
  } catch (e) {
    return reply({ error: 'could not reach Canvas' }, 502);
  }
  if (!r.ok) return reply({ error: 'Canvas answered ' + r.status + (r.status === 404 ? ' (link expired or reset?)' : '') }, 502);
  const text = await r.text();
  if (text.length > MAX_ICS) return reply({ error: 'feed too large' }, 413);
  if (text.indexOf('BEGIN:VCALENDAR') === -1) return reply({ error: 'that link did not return a calendar' }, 502);
  return new Response(text, {
    headers: Object.assign({ 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store' }, CORS)
  });
}

/* Fetch a Learning Suite (BYU) calendar feed for the app. BYU does not publish
   the exact address shape, so the check is on WHO it points at, not on its
   path: https, a byu.edu host, no credentials, no odd port. Redirects are
   followed by hand so a redirect cannot carry the request somewhere else. */
function byuHost(u) {
  return u.protocol === 'https:' && /(^|\.)byu\.edu$/i.test(u.hostname) && !u.username && !u.password && !u.port;
}
async function lsFeed(request) {
  const raw = (request.headers.get('x-feed') || '').trim().replace(/^webcals?:\/\//i, 'https://');
  let feed;
  try { feed = new URL(raw); } catch (e) { return reply({ error: 'missing or invalid feed link' }, 400); }
  if (!byuHost(feed)) return reply({ error: 'not a BYU Learning Suite feed link' }, 400);
  let r;
  try {
    for (let hop = 0; hop < 4; hop++) {
      r = await fetch(feed.toString(), {
        headers: { 'accept': 'text/calendar, */*', 'user-agent': 'protocol-sync (personal Learning Suite feed)' },
        redirect: 'manual'
      });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        let next;
        try { next = new URL(r.headers.get('location'), feed); } catch (e) { return reply({ error: 'bad redirect from Learning Suite' }, 502); }
        if (!byuHost(next)) return reply({ error: 'Learning Suite redirected somewhere else' }, 502);
        feed = next; r = null; continue;
      }
      break;
    }
  } catch (e) {
    return reply({ error: 'could not reach Learning Suite' }, 502);
  }
  if (!r) return reply({ error: 'too many redirects' }, 502);
  if (!r.ok) return reply({ error: 'Learning Suite answered ' + r.status + (r.status === 404 ? ' (link expired or reset?)' : '') }, 502);
  const text = await r.text();
  if (text.length > MAX_ICS) return reply({ error: 'feed too large' }, 413);
  if (text.indexOf('BEGIN:VCALENDAR') === -1) return reply({ error: 'that link did not return a calendar' }, 502);
  return new Response(text, {
    headers: Object.assign({ 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store' }, CORS)
  });
}

/* ---- Canvas grades, read with your own access token ---- */
function canvasHost(env) {
  const h = String(env.CANVAS_HOST || 'byu.instructure.com').trim().toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.instructure\.com$/.test(h) ? h : null;
}
async function canvasGet(host, token, path, budget) {
  let next = 'https://' + host + path, out = [];
  while (next) {
    if (budget.n-- <= 0) throw new Error('too many Canvas pages');
    const u = new URL(next);
    if (u.protocol !== 'https:' || u.hostname !== host) throw new Error('Canvas pointed somewhere else');
    const r = await fetch(u.toString(), { headers: { authorization: 'Bearer ' + token, accept: 'application/json',
      /* Canvas answers 403 to API calls with no User-Agent, and a Worker's
         fetch sends none unless told to. */
      'user-agent': 'protocol-sync/1.0 (personal grade sync)' }, redirect: 'manual' });
    if (r.status === 401) { const e = new Error('Canvas refused the token (expired or deleted?)'); e.code = 401; throw e; }
    if (!r.ok) {
      let why = '';
      try { const t = (await r.text()).replace(/^while\(1\);/, ''); const j = JSON.parse(t);
        why = (j.errors && j.errors[0] && j.errors[0].message) || j.message || ''; } catch (e) {}
      throw new Error('Canvas answered ' + r.status + ' for ' + path.split('?')[0] + (why ? ': ' + String(why).slice(0, 160) : ''));
    }
    const d = JSON.parse((await r.text()).replace(/^while\(1\);/, ''));
    out = out.concat(Array.isArray(d) ? d : [d]);
    next = null;
    String(r.headers.get('link') || '').split(',').forEach(p => { const m = /<([^>]+)>;\s*rel="next"/.exec(p); if (m) next = m[1]; });
  }
  return out;
}
async function canvasGrades(env) {
  const token = String(env.CANVAS_TOKEN || '').trim();
  if (!token) return reply({ error: 'no Canvas token set on the Worker', notoken: true }, 404);
  const host = canvasHost(env);
  if (!host) return reply({ error: 'CANVAS_HOST must be a *.instructure.com address' }, 500);
  const budget = { n: 40 };   /* the free plan allows 50 fetches per request */
  let cs;
  try { cs = await canvasGet(host, token, '/api/v1/courses?enrollment_state=active&include[]=total_scores&per_page=100', budget); }
  catch (e) { return reply({ error: String(e.message || e), badtoken: e.code === 401 }, 502); }
  cs = cs.filter(c => c && c.id && c.name && !c.access_restricted_by_date);
  const out = { src: 'canvas', host: host, at: new Date().toISOString(), auto: true, courses: [] }, bad = [];
  const all = await Promise.all(cs.map(c =>
    canvasGet(host, token, '/api/v1/courses/' + c.id + '/assignment_groups?include[]=assignments&include[]=submission&exclude_response_fields[]=description&exclude_response_fields[]=rubric&per_page=100', budget)
      .then(gs => ({ c: c, gs: gs }), e => ({ c: c, gs: [], err: String(e.message || e) }))));
  all.forEach(x => {
    const c = x.c, en = (c.enrollments || []).filter(e => /student/i.test(e.type || e.role || ''))[0] || {};
    const co = { id: String(c.id), name: c.name, code: c.course_code || '', weighted: !!c.apply_assignment_group_weights,
      cur: en.computed_current_score == null ? null : en.computed_current_score, groups: [], rows: [] };
    if (x.err) { bad.push(c.course_code || c.name); co.err = x.err; }
    (x.gs || []).forEach(g => {
      const r = g.rules || {};
      co.groups.push({ name: g.name, w: +g.group_weight || 0, low: +r.drop_lowest || 0, high: +r.drop_highest || 0, keep: (r.never_drop || []).map(String) });
      (g.assignments || []).forEach(a => {
        if (a.omit_from_final_grade || a.workflow_state === 'unpublished') return;
        const sub = a.submission || {}, pts = +a.points_possible || 0;
        if (!(pts > 0) || sub.excused) return;
        const got = (sub.score == null || sub.workflow_state === 'pending_review') ? null : +sub.score;
        co.rows.push({ id: String(a.id), text: a.name, grp: g.name, got: got, pts: pts, due: a.due_at || null, late: !!sub.late, miss: !!sub.missing });
      });
    });
    out.courses.push(co);
  });
  if (bad.length) out.partial = bad;
  return new Response(JSON.stringify(out), {
    headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, CORS)
  });
}


/* =========================================================
   WEB PUSH: VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291),
   with WebCrypto only, so the Worker needs no packages.
   ========================================================= */
const PUSH = 'push', NUDGE = 'nudge', VAPID = 'vapid';
const PUSH_MAX_SUBS = 5;
const NUDGE_STALE = 3 * 3600e3;    /* a step this far past due is not worth a buzz */
const enc = new TextEncoder();

function b64u(buf) {
  const b = new Uint8Array(buf); let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  str = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const s = atob(str), b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
function concat() {
  let n = 0; for (const a of arguments) n += a.length;
  const out = new Uint8Array(n); let o = 0;
  for (const a of arguments) { out.set(a, o); o += a.length; }
  return out;
}
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

/* The Worker's own VAPID key pair, made once and kept in KV. */
async function vapidKeys(env) {
  const have = await env.STATE.get(VAPID);
  if (have) { try { const v = JSON.parse(have); if (v && v.pub && v.jwk) return v; } catch (e) {} }
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const v = { pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), jwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
  await env.STATE.put(VAPID, JSON.stringify(v));
  return v;
}
async function vapidAuth(v, endpoint, sub) {
  const aud = new URL(endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: sub })));
  const key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  /* WebCrypto signs ECDSA as raw r||s, which is exactly what a JWS wants. */
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + v.pub;
}
/* RFC 8291: one aes128gcm record. `fixed` is only for tests (salt, server key pair). */
async function pushEncrypt(sub, payload, fixed) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = (fixed && fixed.as) || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const prkKey = await hmac(auth, ecdh);
  const ikm = await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])));
  const salt = (fixed && fixed.salt) || crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(payload), new Uint8Array([2]));   /* 2 = last record, no padding */
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));
  const rs = new Uint8Array([0, 0, 16, 0]);                         /* record size 4096 */
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function pushSend(env, v, sub, msg) {
  const ep = new URL(sub.endpoint);
  if (ep.protocol !== 'https:') return { status: 0, gone: true };
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      authorization: await vapidAuth(v, sub.endpoint, String(env.VAPID_SUB || 'https://frostie4life9.github.io/daily_schedule/')),
      'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream',
      ttl: '900', urgency: 'high'
    },
    body: await pushEncrypt(sub, JSON.stringify(msg))
  });
  /* 404/410: the phone dropped this subscription (app deleted, permission off). */
  return { status: r.status, gone: r.status === 404 || r.status === 410 };
}
async function pushRead(env) {
  try { const p = JSON.parse((await env.STATE.get(PUSH)) || 'null'); if (p && Array.isArray(p.subs)) { p.sent = p.sent || {}; return p; } }
  catch (e) {}
  return { subs: [], sent: {} };
}
async function pushAll(env, p, msg) {
  if (!p.subs.length) return { sent: 0, failed: 0, dropped: 0 };
  const v = await vapidKeys(env);
  const res = await Promise.all(p.subs.map(s => pushSend(env, v, s, msg).catch(e => ({ status: 0, err: String(e && e.message || e) }))));
  const before = p.subs.length;
  p.subs = p.subs.filter((s, i) => !res[i].gone);
  const ok = res.filter(r => r.status >= 200 && r.status < 300).length;
  return { sent: ok, failed: res.length - ok, dropped: before - p.subs.length, codes: res.map(r => r.status) };
}

async function pushRoute(request, env, url) {
  if (url.pathname === '/push/key') {
    if (request.method !== 'GET') return reply({ error: 'method not allowed' }, 405);
    return reply({ key: (await vapidKeys(env)).pub });
  }
  if (request.method !== 'POST') return reply({ error: 'method not allowed' }, 405);
  const body = await request.text();
  if (body.length > 8 * 1024) return reply({ error: 'payload too large' }, 413);
  let d; try { d = JSON.parse(body || '{}'); } catch (e) { return reply({ error: 'body is not valid JSON' }, 400); }
  const p = await pushRead(env);
  if (url.pathname === '/push/sub') {
    const s = d && d.sub;
    if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || !s.keys || !s.keys.p256dh || !s.keys.auth) {
      return reply({ error: 'expected {"sub":{endpoint,keys:{p256dh,auth}}}' }, 400);
    }
    p.subs = p.subs.filter(x => x.endpoint !== s.endpoint);
    p.subs.push({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, at: Date.now(), dev: String(d.dev || '').slice(0, 60) });
    while (p.subs.length > PUSH_MAX_SUBS) p.subs.shift();
    await env.STATE.put(PUSH, JSON.stringify(p));
    return reply({ ok: true, devices: p.subs.length });
  }
  if (url.pathname === '/push/unsub') {
    const n = p.subs.length;
    p.subs = p.subs.filter(x => x.endpoint !== d.endpoint);
    if (p.subs.length !== n) await env.STATE.put(PUSH, JSON.stringify(p));
    return reply({ ok: true, devices: p.subs.length });
  }
  if (url.pathname === '/push/test') {
    if (!p.subs.length) return reply({ error: 'no phone is subscribed yet' }, 404);
    const r = await pushAll(env, p, { title: 'Protocol', body: 'Nudges are on. This is what an overdue step looks like.', tag: 'protocol-test' });
    if (r.dropped) await env.STATE.put(PUSH, JSON.stringify(p));
    return reply(Object.assign({ ok: r.sent > 0 }, r), r.sent ? 200 : 502);
  }
  return reply({ error: 'not found' }, 404);
}

/* What the sync PUT hands over: only the fields the cron needs, checked. */
function nudgeOf(state) {
  const n = state && state.summary && state.summary.nudge;
  if (!n || typeof n !== 'object' || !isFinite(+n.due)) return null;
  const grace = Math.min(60, Math.max(1, Math.round(+n.grace || 3)));
  const again = Math.min(120, Math.max(0, Math.round(+n.again || 0)));
  return { id: String(n.id || '').slice(0, 60), l: String(n.l || 'Your next step').slice(0, 80),
    due: +n.due, at: String(n.at || '').slice(0, 12), grace: grace, again: again };
}
async function nudgeStore(env, state) {
  let n = nudgeOf(state);
  /* a step ticked from the iPhone that this sync has not heard of yet is not overdue */
  let night = null;
  try {
    const L = liveFrom(state, await ticksRead(env), Date.now());
    if (n) n = liveNudge(L);
    night = nightNudge(L);
  } catch (e) {}
  await nudgePut(env, n, night);
}
/* Which nudge, if any, is owed now: 1 (first), 2 (the reminder) or 0. */
function nudgeOwed(n, sent, now) {
  if (!n) return 0;
  const over = now - n.due;
  if (over < n.grace * 6e4 || over > NUDGE_STALE) return 0;
  const k = n.id + '@' + n.due;
  if (!sent[k]) return 1;
  if (n.again && sent[k] === 1 && over >= (n.grace + n.again) * 6e4) return 2;
  return 0;
}
function nudgeText(n, which, now) {
  const late = Math.round((now - n.due) / 6e4);
  return which === 1
    ? { title: 'Protocol', body: n.l + ' was due ' + (n.at || late + ' min ago'), tag: 'protocol-nudge' }
    : { title: 'Protocol', body: n.l + ' is ' + late + ' min over' + (n.at ? ' (due ' + n.at + ')' : ''), tag: 'protocol-nudge' };
}
async function nudgeTick(env, now) {
  now = now || Date.now();
  let n = null;
  try { n = JSON.parse((await env.STATE.get(NUDGE)) || 'null'); } catch (e) {}
  /* night has started and nothing in it is ticked: its one reminder, instead of a buzz about lunch */
  const nt = n && n.night;
  if (nt && now >= nt.due && now - nt.due <= NUDGE_STALE) {
    const p = await pushRead(env);
    if (p.night === nt.due || !p.subs.length) return { why: p.subs.length ? 'already sent' : 'no subscriptions' };
    const r = await pushAll(env, p, { title: 'Protocol', body: 'Time for your night steps. First up: ' + nt.l + '. Short on time? Tap Short night.', tag: 'protocol-nudge' });
    if (r.sent) p.night = nt.due;   /* a send that failed is tried again next minute */
    if (r.sent || r.dropped) await env.STATE.put(PUSH, JSON.stringify(p));
    return Object.assign({ which: 'night' }, r);
  }
  /* the cheap exit: most minutes nothing is due, and this is the only read */
  if (!n || !n.due || now - n.due < n.grace * 6e4 || now - n.due > NUDGE_STALE) return { why: 'nothing due' };
  const p = await pushRead(env);
  const which = nudgeOwed(n, p.sent, now);
  if (!which || !p.subs.length) return { why: which ? 'no subscriptions' : 'already sent' };
  const k = n.id + '@' + n.due;
  const r = await pushAll(env, p, nudgeText(n, which, now));
  p.sent = {}; p.sent[k] = which;   /* only the current step matters */
  await env.STATE.put(PUSH, JSON.stringify(p));
  return Object.assign({ which: which }, r);
}

/* =========================================================
   TICK NEXT STEP: ticks queued here for the app, and the Up Next list
   as it stands once they are counted.
   ========================================================= */
const TICKS = 'ticks';
const TICK_MAX = 60;

async function ticksRead(env) {
  try { const t = JSON.parse((await env.STATE.get(TICKS)) || 'null'); if (t && Array.isArray(t.items)) return t; }
  catch (e) {}
  return { day: '', items: [] };
}
function tzOf(w) {
  const tz = String((w && w.tz) || 'America/Denver');
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch (e) { return 'America/Denver'; }
}
/* the app's today(): the local date, with the day starting at dayStart (default 4am) */
function dayKeyAt(ms, sm, tz) {
  const ds = sm && sm.dayStart != null ? Math.min(11, Math.max(0, +sm.dayStart || 0)) : 4;
  return new Date(ms - ds * 36e5).toLocaleDateString('en-CA', { timeZone: tz });
}
function clockAt(ms, tz) {
  return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz })
    .replace(/\s*([AP])M$/i, (m, x) => x.toLowerCase() + 'm');
}
function stepMs(x) { const m = +x.m; return (isFinite(m) && m > 0 ? m : 1) * 6e4; }

/* Up Next once queued ticks are taken out. Pure, so it can be tested. Only ticks of
   steps the last sync still had open count (the rest the app has filed already). */
function nightAt(st, day) {
  const n = st && st.summary && st.summary.night;
  return n && typeof n === 'object' && isFinite(+n.due) && +n.due > 0 && n.day === day ? n : null;
}
function liveFrom(st, tk, now) {
  const sm = (st && st.summary) || {};
  const w = sm.widget && typeof sm.widget === 'object' ? sm.widget : null;
  const tz = tzOf(w), day = dayKeyAt(now, sm, tz);
  const L = { st: st, sm: sm, w: w, tz: tz, day: day, stale: !w || w.day !== day, q: null, pending: [] };
  L.skips = [];
  if (!w || !Array.isArray(w.q)) return L;
  const open = {}; w.q.forEach(x => { if (x && x.id) open[x.id] = 1; });
  L.pending = (tk && tk.day === w.day ? tk.items : []).filter(x => x && Array.isArray(x.ids) && x.ids.some(id => open[id]));
  const gone = {}; L.pending.forEach(x => x.ids.forEach(id => { gone[id] = 1; }));
  /* "Not today" from the widget: out of the list and the count, never counted as done */
  L.skips = (tk && tk.day === w.day && Array.isArray(tk.skips) ? tk.skips : [])
    .filter(x => x && Array.isArray(x.ids) && x.ids.some(id => open[id] && !gone[id]));
  const skipped = {}; L.skips.forEach(x => x.ids.forEach(id => { if (open[id] && !gone[id]) skipped[id] = 1; }));
  /* the steps behind a skipped one move up by its minutes (a later tick retimes them below) */
  const early = {};
  const q = [];
  w.q.forEach(x => {
    if (!x || !x.id || gone[x.id]) return;
    if (skipped[x.id]) { if (x.due != null) early[x.b] = (early[x.b] || 0) + stepMs(x); return; }
    const c = Object.assign({}, x);
    if (early[x.b] && c.due != null) c.due -= early[x.b];
    q.push(c);
  });
  L.skipped = Object.keys(skipped);
  /* done-by times, as the app works them out: the first open step in the block is due its
     minutes after your last tick; the ones after it follow on (from now, once it is overdue) */
  let last = L.pending[L.pending.length - 1];
  /* NIGHT TAKES OVER: once night has started its steps go first, as in the app, even when the
     app has been closed since before then */
  const nt = nightAt(st, day);
  if (nt && now >= nt.due && q.some(x => x.b === 3)) {
    L.night = nt;
    q.sort((x, y) => (y.b === 3) - (x.b === 3));   /* stable: each part keeps its order */
    last = L.pending.filter(x => x.b === 3).pop() || null;
  }
  const b = last ? last.b : (q[0] && q[0].b);
  let cur = null;
  q.forEach(x => {
    /* a tick starts its block, so steps the app only projected there get real times */
    if (x.b !== b) return;
    /* meals and Ask Mia keep their own clock: never due, though the steps after one still wait for it */
    if (x.solo) {
      x.proj = true;
      if (last || cur != null) { cur = Math.max((cur == null ? last.t : cur) + stepMs(x), now); x.due = cur; }
      return;
    }
    if (x.proj && !last) return;
    if (last) x.proj = false;
    if (cur == null) {
      if (last) x.due = last.t + stepMs(x);
      if (x.due == null) return;
      cur = Math.max(x.due, now);
      return;
    }
    cur += stepMs(x); x.due = cur;
  });
  L.q = q;
  return L;
}
/* summary.widget with queued ticks counted: what /widget hands both widgets */
function liveWidget(L) {
  const w = L.w; if (!w) return null;
  if (!L.q) return w;
  const n = L.pending.reduce((a, x) => a + x.ids.length, 0);
  const sk = L.skipped || [], total = Math.max(0, (+w.total || 0) - sk.length);
  const out = Object.assign({}, w, { total: total, done: Math.min(total, (+w.done || 0) + n), q: L.q, pending: n });
  /* the widget's block count moves with queued ticks too */
  if ((n || sk.length) && w.x && w.x.blk) {
    const inB = {}; (w.q || []).forEach(x => { if (x && x.b === w.x.blk.b) (Array.isArray(x.ids) ? x.ids : [x.id]).forEach(id => { inB[id] = 1; }); });
    const k = L.pending.reduce((a, x) => a + x.ids.filter(id => inB[id]).length, 0);
    const t = Math.max(0, (+w.x.blk.t || 0) - sk.filter(id => inB[id]).length);
    out.x = Object.assign({}, w.x, { blk: Object.assign({}, w.x.blk, { t: t, d: Math.min(t, (+w.x.blk.d || 0) + k) }) });
  }
  /* last synced before night started: the block count and sky are still the afternoon's */
  if (L.night && w.x && w.x.blk && w.x.blk.b !== 3) {
    const k = L.pending.reduce((a, x) => a + (x.b === 3 ? x.ids.length : 0), 0);
    const t = Math.max(0, (+L.night.t || 0) - (w.q || []).filter(x => x && x.b === 3 && sk.indexOf(x.id) > -1).length);
    out.au = 'night';
    out.x = Object.assign({}, w.x, { pace: '', blk: { b: 3, n: 'Night', d: Math.min(t, (+L.night.d || 0) + k), t: t } });
  }
  const top = L.q[0];
  if (!top) return Object.assign(out, { all: true, id: null, l: '', due: null, then: [] });
  return Object.assign(out, { all: false, id: top.id, l: top.l, num: top.num || '', ph: top.ph || '',
    due: top.due == null ? null : Math.round(top.due), proj: !!top.proj,
    note: top.proj && top.id === w.id ? w.note : '', then: L.q.slice(1, 3).map(x => String(x.l).slice(0, 40)) });
}
/* the nudge to keep in KV: the app's settings, pointed at the live top step */
function liveNudge(L) {
  const base = nudgeOf(L.st);
  if (!base || !L.q || !(L.pending.length + L.skips.length)) return base;
  const top = L.q[0];
  if (!top || top.proj || top.due == null) return null;
  return Object.assign(base, { id: String(top.id).slice(0, 60), l: String(top.l).slice(0, 80),
    due: Math.round(top.due), at: clockAt(top.due, L.tz) });
}
async function stateRead(env) {
  try { return JSON.parse((await env.STATE.get(KEYNAME)) || 'null'); } catch (e) { return null; }
}
/* the one reminder when night starts: owed only while no night step is ticked, here or in the app */
function nightNudge(L) {
  const n = nightAt(L.st, L.day);
  if (!n || !n.nudge || L.pending.some(x => x.b === 3)) return null;
  const top = (L.q || []).find(x => x.b === 3);
  return top ? { due: +n.due, l: String(top.l || '').slice(0, 80) } : null;
}
async function nudgePut(env, n, night) {
  if (night) n = Object.assign({}, n || {}, { night: night });
  const v = JSON.stringify(n);
  if ((await env.STATE.get(NUDGE)) !== v) await env.STATE.put(NUDGE, v);
}
function tickSay(L, done, now) {
  const nx = L.q && L.q[0];
  const what = done.length > 1 ? done[0] + ' + ' + (done.length - 1) + ' more' : done[0];
  if (!nx) return what + ' done. That was the last step today.';
  const by = (!nx.proj && nx.due != null) ? ' by ' + clockAt(nx.due, L.tz) : '';
  return what + ' done. Next: ' + nx.l + by;
}

/* =========================================================
   PUBLIC WIDGET (added 2026-12-14) — for the Claude Home Screen widget,
   which cannot hold a key. No key, on purpose, so everything here is
   kept to what a stranger could do no real harm with:
     GET  /pub/upnext   today's open steps (names, numbers, done-by times),
                        done/total and the block. No notes, no school, no grades.
     POST /pub/tick     {"id":"floss"} queues a tick of that one open step,
                        exactly like a tap on the Scriptable widget's row.
     POST /pub/skip     {"id":"floss"} queues "Not today" for that one open step,
                        only where the app offers it (never the bundled shower).
     POST /pub/undo     takes back the last tick or skip made here, until the
                        app files it.
   Ticks and skips only ever queue (the app files them when it opens, and you can
   untick or bring back there). Skips wait in their own list, so a copy of the app
   from before them can never file one as done. All writes here share a cap of PUB_DAY_MAX a day, counted in the
   same KV write, so nobody can spend your KV write quota through this door.
   Turn it all off with a Worker variable PUBLIC_WIDGET = off.
   ========================================================= */
const PUB_DAY_MAX = 80;
const PUB_Q = 12;
/* count one public write for today; false once the day's cap is reached */
function pubSpend(tk, day) {
  if (!tk.pub || tk.pub.day !== day) tk.pub = { day: day, n: 0 };
  if (tk.pub.n >= PUB_DAY_MAX) return false;
  tk.pub.n++;
  return true;
}

/* the last 14 days from the app's own history: date and the share done, nothing else */
function pubDays(st, day) {
  const h = (st && st.hist) || {}, out = [];
  const t0 = Date.parse(String(day || '') + 'T12:00:00Z');
  if (!isFinite(t0)) return out;
  for (let i = 13; i >= 0; i--) {
    const d = new Date(t0 - i * 864e5).toISOString().slice(0, 10), v = h[d];
    out.push({ d: d, p: Array.isArray(v) && +v[1] > 0 ? Math.round(Math.min(1, +v[0] / +v[1]) * 100) / 100 : null });
  }
  return out;
}

function pubView(L, st) {
  const w = liveWidget(L);
  if (!w) return { ok: false, nosync: true };
  const b = w.x && w.x.blk;
  return {
    ok: true, day: L.day, stale: !!L.stale, all: !!w.all, au: String(w.au || ''),
    done: +w.done || 0, total: +w.total || 0,
    blk: b ? { n: String(b.n || '').slice(0, 30), d: +b.d || 0, t: +b.t || 0 } : null,
    pace: w.x && w.x.pace ? String(w.x.pace).slice(0, 30) : '',
    streak: w.x && w.x.streak != null ? +w.x.streak || 0 : null,
    best: st && st.best != null && isFinite(+st.best) ? +st.best : null,
    ex: w.x && Array.isArray(w.x.ex) ? [+w.x.ex[0] || 0, +w.x.ex[1] || 0] : null,
    sc: w.x && Array.isArray(w.x.sc) ? [+w.x.sc[0] || 0, +w.x.sc[1] || 0] : null,
    days: pubDays(st, L.day),
    q: (L.q || []).slice(0, PUB_Q).map(x => ({ id: String(x.id).slice(0, 60), l: String(x.l || '').slice(0, 60),
      num: String(x.num || '').slice(0, 6), b: x.b == null ? null : String(x.b).slice(0, 30),
      due: x.proj || x.due == null ? null : Math.round(x.due), skip: !!x.ns }))
  };
}

async function pubRoute(request, env, url, now) {
  now = now || Date.now();
  const hdr = Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, CORS);
  const send = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: hdr });
  if (String(env.PUBLIC_WIDGET || '').toLowerCase() === 'off') return send({ error: 'public widget is off' }, 404);
  const st = await stateRead(env);
  let tk = await ticksRead(env);
  let L = liveFrom(st, tk, now);

  if (url.pathname === '/pub/upnext') {
    if (request.method !== 'GET') return send({ error: 'method not allowed' }, 405);
    return send(pubView(L, st));
  }
  if (request.method !== 'POST') return send({ error: 'method not allowed' }, 405);
  const body = await request.text();
  if (body.length > 1024) return send({ error: 'payload too large' }, 413);
  let d = {}; try { d = JSON.parse(body || '{}') || {}; } catch (e) { d = {}; }
  if (!L.w || !L.q || L.stale) return send({ ok: false, error: 'stale', say: 'Open Protocol once today first.' }, 409);

  if (url.pathname === '/pub/undo') {
    const x = L.pending.filter(y => y.src === 'pub').concat(L.skips).sort((a, b) => a.t - b.t).pop();
    if (!x) return send({ ok: false, say: 'Nothing to undo.' });
    if (!pubSpend(tk, L.day)) return send({ ok: false, error: 'daily limit' }, 429);
    tk.items = tk.items.filter(y => y.id !== x.id);
    if (tk.skips) tk.skips = tk.skips.filter(y => y.id !== x.id);
    await env.STATE.put(TICKS, JSON.stringify(tk));
    L = liveFrom(st, tk, now);
    try { await nudgePut(env, L.pending.length + L.skips.length ? liveNudge(L) : nudgeOf(st), nightNudge(L)); } catch (e) {}
    return send(Object.assign({ undone: x.ids }, pubView(L, st)));
  }
  const skip = url.pathname === '/pub/skip';
  if (!skip && url.pathname !== '/pub/tick') return send({ error: 'not found' }, 404);
  const id = String(d.id || '');
  const at = L.q.findIndex(x => x.id === id);
  if (!id || at < 0) return send(Object.assign({ error: 'gone' }, pubView(L, st)), 409);
  const top = L.q[at];
  if (skip && !top.ns) return send(Object.assign({ error: 'no skip' }, pubView(L, st)), 409);
  const ids = Array.isArray(top.ids) && top.ids.length ? top.ids.map(String).slice(0, 40) : [top.id];
  if (tk.day !== L.w.day) tk = { day: L.w.day, items: [], pub: tk.pub };
  if (!pubSpend(tk, L.day)) return send({ ok: false, error: 'daily limit' }, 429);
  const list = skip ? (tk.skips = tk.skips || []) : tk.items;
  list.push({ id: (skip ? 's' : 't') + now.toString(36) + Math.random().toString(36).slice(2, 6), ids: ids, t: now,
    b: top.b, l: String(top.l).slice(0, 80), src: 'pub' });
  while (list.length > TICK_MAX) list.shift();
  await env.STATE.put(TICKS, JSON.stringify(tk));
  L = liveFrom(st, tk, now);
  try { await nudgePut(env, liveNudge(L), nightNudge(L)); } catch (e) {}
  return send(Object.assign(skip ? { skipped: ids } : { ticked: ids }, pubView(L, st)));
}

async function tickRoute(request, env, url, now) {
  now = now || Date.now();
  if (url.pathname === '/ticks') {
    if (request.method !== 'GET') return reply({ error: 'method not allowed' }, 405);
    const tk = await ticksRead(env);
    return new Response(JSON.stringify(tk), {
      headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, CORS)
    });
  }
  if (request.method !== 'POST') return reply({ error: 'method not allowed' }, 405);
  const body = await request.text();
  if (body.length > 8 * 1024) return reply({ error: 'payload too large' }, 413);
  let d = {}; try { d = JSON.parse(body || '{}') || {}; } catch (e) { d = {}; }   /* a Shortcut may send no body at all */

  if (url.pathname === '/ticks/ack') {
    if (!Array.isArray(d.ids)) return reply({ error: 'expected {"ids":[...]}' }, 400);
    const tk = await ticksRead(env);
    const left = tk.items.filter(x => d.ids.indexOf(x.id) === -1);
    const skips = (tk.skips || []).filter(x => d.ids.indexOf(x.id) === -1);
    if (left.length !== tk.items.length || skips.length !== (tk.skips || []).length) {
      tk.items = left; if (tk.skips) tk.skips = skips; await env.STATE.put(TICKS, JSON.stringify(tk));
    }
    return reply({ ok: true, left: left.length });
  }

  const st = await stateRead(env);
  let tk = await ticksRead(env);
  let L = liveFrom(st, tk, now);
  if (!L.w) return reply({ error: 'nosync', say: 'Protocol has not synced yet. Open it once with Sync on.' }, 409);
  if (!L.q) return reply({ error: 'oldapp', say: 'Open Protocol once so it sends the newer Up Next list, then try again.' }, 409);
  if (L.stale) return reply({ error: 'stale', say: 'Open Protocol once today first, so it knows today\'s steps. Nothing was ticked.' }, 409);

  if (url.pathname === '/tick/undo') {
    const x = L.pending[L.pending.length - 1];
    if (!x) return reply({ ok: false, say: 'Nothing to undo here. If Protocol already took the tick, untick it in the app.' }, 200);
    tk.items = tk.items.filter(y => y.id !== x.id);
    await env.STATE.put(TICKS, JSON.stringify(tk));
    L = liveFrom(st, tk, now);
    try { await nudgePut(env, L.pending.length ? liveNudge(L) : nudgeOf(st), nightNudge(L)); } catch (e) {}
    return reply({ ok: true, undone: x.ids, say: 'Undone: ' + x.l + (x.ids.length > 1 ? ' + ' + (x.ids.length - 1) + ' more' : '') + ' back on Up Next.' });
  }

  if (url.pathname !== '/tick') return reply({ error: 'not found' }, 404);
  if (!L.q[0]) return reply({ ok: false, all: true, say: 'Everything is done today.' }, 200);
  /* {id} alone must still be on top (the Shortcut's guard); {id, any:true} is a tap on one row of
     the iPhone widget and ticks that step wherever it is in the list */
  let at = 0;
  if (d.id) {
    at = L.q.findIndex(x => x.id === String(d.id));
    if (at < 0) return reply({ ok: false, error: 'gone', say: 'That step is already done or no longer on today\'s list. Nothing was ticked.' }, 409);
    if (at > 0 && !d.any) return reply({ ok: false, error: 'moved', say: 'Up Next is now ' + L.q[0].l + '. Nothing was ticked.' }, 409);
  }
  const top = L.q[at];
  /* a bundle (Touch-up) goes in one tap, as it does in the app, from the Shortcut; a tap on
     one row of the iPhone widget ({any:true}) ticks only that row, since each step is listed there */
  /* the shower is one entry that carries every step it ticks (ids) */
  const ids = Array.isArray(top.ids) && top.ids.length ? top.ids.map(String).slice(0, 40) : [top.id];
  if (top.bun && !d.any) for (let i = at + 1; i < L.q.length && L.q[i].bun === top.bun; i++) ids.push(L.q[i].id);
  const item = { id: 't' + now.toString(36) + Math.random().toString(36).slice(2, 6), ids: ids, t: now,
    b: top.b, l: String(top.l).slice(0, 80) };
  if (tk.day !== L.w.day) tk = { day: L.w.day, items: [] };
  tk.items.push(item);
  while (tk.items.length > TICK_MAX) tk.items.shift();
  await env.STATE.put(TICKS, JSON.stringify(tk));
  L = liveFrom(st, tk, now);
  try { await nudgePut(env, liveNudge(L), nightNudge(L)); } catch (e) {}
  const names = Array.isArray(top.ids) && top.ids.length ? [String(top.l)] : ids.map(id => { const x = (L.w.q || []).find(y => y.id === id); return x ? x.l : id; });
  const nx = L.q[0] || null;
  return reply({ ok: true, ticked: ids, at: now, say: tickSay(L, names, now),
    next: nx ? { id: nx.id, l: nx.l, due: nx.proj ? null : nx.due } : null });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
  // ---- app hand-off: no key, no state ----
    if (new URL(request.url).pathname === '/journal') {
      const target = 'dayone://post';
      const html = `<!doctype html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Opening Day One</title>
<style>
  html,body{margin:0;height:100%;background:#16191F;color:#E6E8EA;
    font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}
  body{display:grid;place-items:center;text-align:center;padding:24px;}
  a{display:inline-block;margin-top:18px;padding:16px 26px;border-radius:10px;
    background:#7C89F0;color:#16191F;font-weight:700;font-size:17px;
    text-decoration:none;}
  p{color:#8A929C;font-size:14px;margin:0;}
</style></head><body><div>
<p>Opening Day One&hellip;</p>
<a id="go" href="${target}">Open Day One</a>
</div>
<script>
  // Try it automatically. WebKit usually allows this on load; if it's blocked,
  // the button below is a real user gesture on a real https page, which is
  // never blocked.
  setTimeout(function(){ try{ location.replace(${JSON.stringify(target)}); }catch(e){} }, 60);
</script>
</body></html>`;
      return new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' }
      });
    }
    if (!env.STATE) {
      return reply({ error: 'server not configured: missing STATE binding' }, 500);
    }

    const url = new URL(request.url);

    // ---- Claude Home Screen widget: no key, limited on purpose (see PUBLIC WIDGET) ----
    if (url.pathname === '/pub/upnext' || url.pathname === '/pub/tick' || url.pathname === '/pub/skip' || url.pathname === '/pub/undo') {
      return pubRoute(request, env, url);
    }

    // ---- build check answers: the SECRET reads and writes, READ_KEY only reads ----
    if (url.pathname === '/checks') {
      const sk = (request.headers.get('x-sync-key') || '').trim();
      const rk = (request.headers.get('x-read-key') || url.searchParams.get('k') || '').trim();
      const owner = !!env.SECRET && keyMatches(sk || rk, String(env.SECRET).trim());
      const reader = !!env.READ_KEY && keyMatches(rk, String(env.READ_KEY).trim());
      if (!owner && !reader) return reply({ error: 'unauthorized' }, 401);
      return checksRoute(request, env, url, owner);
    }

    // ---- read-only route: separate key, GET only ----
    if (url.pathname === '/read') {
      if (!env.READ_KEY) return reply({ error: 'read endpoint disabled' }, 404);
      if (request.method !== 'GET') return reply({ error: 'read-only' }, 405);
      const givenRead = (request.headers.get('x-read-key') || url.searchParams.get('k') || '').trim();
      if (!keyMatches(givenRead, String(env.READ_KEY).trim())) {
        return reply({ error: 'unauthorized' }, 401);
      }
      const stored = await env.STATE.get(KEYNAME);
      if (!stored) return reply(null, 200);
      return new Response(stored, {
        headers: Object.assign(
          { 'content-type': 'application/json', 'cache-control': 'no-store' }, CORS)
      });
    }

    if (!env.SECRET) {
      return reply({ error: 'server not configured: missing SECRET' }, 500);
    }

    /* Header preferred. Query fallback exists only so you can test in a
       browser address bar — avoid using it normally, since URLs end up
       in logs and history and the key is the only thing guarding this. */
    const given = (request.headers.get('x-sync-key') || url.searchParams.get('k') || '').trim();

    /* Trimmed on both sides: pasting a secret into a dashboard field very
       often carries a trailing newline, which produces a 401 against a
       secret that looks identical to the eye. */
    const want = String(env.SECRET).trim();

    if (!keyMatches(given, want)) return reply({ error: 'unauthorized' }, 401);

    // ---- Canvas calendar feed, fetched on the app's behalf ----
    if (url.pathname === '/canvas') {
      if (request.method !== 'GET') return reply({ error: 'method not allowed' }, 405);
      return canvasFeed(request);
    }

    // ---- Learning Suite calendar feed, fetched on the app's behalf ----
    if (url.pathname === '/lsfeed') {
      if (request.method !== 'GET') return reply({ error: 'method not allowed' }, 405);
      return lsFeed(request);
    }

    // ---- Canvas grades, with the CANVAS_TOKEN secret ----
    if (url.pathname === '/grades') {
      if (request.method !== 'GET') return reply({ error: 'method not allowed' }, 405);
      return canvasGrades(env);
    }

    // ---- Learning Suite grades, left here by the userscript ----
    if (url.pathname === '/lsgrades') {
      if (request.method === 'GET') {
        const v = await env.STATE.get('lsgrades');
        return new Response(v || 'null', { headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, CORS) });
      }
      if (request.method !== 'POST' && request.method !== 'PUT') return reply({ error: 'method not allowed' }, 405);
      const body = await request.text();
      if (body.length > 1024 * 1024) return reply({ error: 'payload too large' }, 413);
      let d; try { d = JSON.parse(body); } catch (e) { return reply({ error: 'body is not valid JSON' }, 400); }
      if (!d || d.src !== 'ls' || !Array.isArray(d.courses)) return reply({ error: 'not a Learning Suite grades block' }, 400);
      await env.STATE.put('lsgrades', body);
      return reply({ ok: true, courses: d.courses.length });
    }

    // ---- overdue nudges (Web Push) ----
    if (url.pathname.indexOf('/push/') === 0) {
      return pushRoute(request, env, url);
    }

    // ---- tick next step (iPhone Shortcut) ----
    if (url.pathname === '/tick' || url.pathname === '/tick/undo' || url.pathname === '/ticks' || url.pathname === '/ticks/ack') {
      return tickRoute(request, env, url);
    }

    // ---- widgets (Windows, Scriptable): Up Next from the last sync, queued ticks counted ----
    if (url.pathname === '/widget') {
      if (request.method !== 'GET') return reply({ error: 'method not allowed' }, 405);
      const st = await stateRead(env);
      const L = liveFrom(st, await ticksRead(env), Date.now());
      const sm = L.sm, w = liveWidget(L);
      return new Response(JSON.stringify({ w: w, t: (L.w && +L.w.t) || +(st && st.mtime) || null,
        dayStart: sm.dayStart == null ? 4 : sm.dayStart, stale: L.stale, today: L.day }), {
        headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, CORS)
      });
    }

    // ---- Someday inbox (Siri / share sheet) ----
    if (url.pathname === '/inbox' || url.pathname === '/inbox/ack') {
      return inbox(request, env, url);
    }

    if (request.method === 'GET') {
      const stored = await env.STATE.get(KEYNAME);
      if (!stored) return reply(null, 200);
      return new Response(stored, {
        headers: Object.assign({ 'content-type': 'application/json' }, CORS)
      });
    }

    if (request.method === 'PUT' || request.method === 'POST') {
      const body = await request.text();
      if (body.length > MAX_BYTES) return reply({ error: 'payload too large' }, 413);

      let parsed;
      try { parsed = JSON.parse(body); }
      catch (e) { return reply({ error: 'body is not valid JSON' }, 400); }

      /* Refuse anything that is not recognisably a protocol state, so a
         stray request can't blank out your history. */
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.checked)) {
        return reply({ error: 'not a protocol state object' }, 400);
      }

      /* BLANK GUARD (Dec 2026): a freshly installed copy is newer than the real
         one by the clock, so it used to win and wipe months of history. Refuse
         a copy that is a small fraction of what is stored, unless the app says
         you chose it (x-sync-force, sent only after a confirm). */
      if (request.headers.get('x-sync-force') !== '1') {
        const prev = await env.STATE.get(KEYNAME);
        if (prev && prev.length > 50 * 1024 && body.length < prev.length / 5) {
          return reply({ error: 'server has much more data', guard: true, have: prev.length, sent: body.length }, 409);
        }
      }
      /* keep the copy being replaced, so one bad push is always undoable */
      try {
        const prev = await env.STATE.get(KEYNAME);
        if (prev) await env.STATE.put('state_prev', prev);
      } catch (e) {}
      await env.STATE.put(KEYNAME, body);
      /* hand the step you are on to the nudge cron; never let it fail the sync */
      try { await nudgeStore(env, parsed); } catch (e) {}
      return reply({ ok: true, bytes: body.length, mtime: parsed.mtime || null });
    }

    return reply({ error: 'method not allowed' }, 405);
  },

  /* every minute (wrangler.jsonc triggers): send an overdue nudge if one is owed */
  async scheduled(event, env, ctx) {
    if (!env.STATE) return;
    ctx.waitUntil(nudgeTick(env, event.scheduledTime || Date.now()).catch(() => {}));
  }
};

