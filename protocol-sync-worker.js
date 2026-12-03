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
  'Access-Control-Allow-Headers': 'content-type, x-sync-key, x-read-key, x-feed',
  'Access-Control-Max-Age': '86400'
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

      await env.STATE.put(KEYNAME, body);
      return reply({ ok: true, bytes: body.length, mtime: parsed.mtime || null });
    }

    return reply({ error: 'method not allowed' }, 405);
  }
};
