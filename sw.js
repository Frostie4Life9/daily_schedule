/* Protocol's service worker. It does two things: overdue nudges (Web Push),
   which it shows and opens the app from, and the Windows widget (below).
   Since 2026.12.11-p it also keeps the last copy of the app it loaded, but
   only to open Protocol when there is NO connection (see OFFLINE below).
   Online, every request still goes straight to the network as before. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  /* iOS takes push away from a page that receives one without showing it, so
     every push shows something, even a malformed one. */
  e.waitUntil(self.registration.showNotification(d.title || 'Protocol', {
    body: d.body || 'A step is overdue.',
    tag: d.tag || 'protocol-nudge',
    renotify: true,
    icon: 'icon-192.png?v=20261210c',
    badge: 'icon-192.png?v=20261210c',
    data: { url: d.url || './' }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if (c.url.indexOf(self.registration.scope) === 0 && 'focus' in c) return c.focus(); }
    return self.clients.openWindow ? self.clients.openWindow(url) : null;
  }));
});

/* =========================================================
   WINDOWS WIDGET (Edge PWA widgets on the Windows 11 Widgets board).
   The manifest's "widgets" entry points at widgets/upnext-template.json
   (an Adaptive Card); this file fills it. Where the data comes from:
   1. The open app posts {type:'protocol-widget'} every time Up Next changes,
      along with your sync URL and key, so the card is current while you use it.
   2. With the app closed, the card asks your sync Worker's GET /widget (the
      summary.widget your last sync carried) whenever the board resumes it, on
      Refresh, and on Edge's periodic sync (which Edge runs rarely, hours apart).
   Nothing here runs anywhere but Edge on Windows: every widget call is behind
   a check for self.widgets, so iPhone and other browsers never see it.
   ========================================================= */
const WG_TAG = 'protocol-upnext', WG_CACHE = 'protocol-widget', WG_LATE = 2;
function wgStore(name, v) {
  return caches.open(WG_CACHE).then(c => c.put('./__widget/' + name, new Response(JSON.stringify(v))));
}
function wgLoad(name) {
  return caches.open(WG_CACHE).then(c => c.match('./__widget/' + name)).then(r => r ? r.json() : null).catch(() => null);
}
function wgClock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s*([AP])M$/i, (m, x) => x.toLowerCase() + 'm');
}
function wgSpan(min) { min = Math.round(min); return min >= 60 ? Math.floor(min / 60) + 'h' + (min % 60 ? ' ' + (min % 60) + 'm' : '') : min + ' min'; }
/* Turns what the app reported into the strings the card shows. Lateness is
   worked out now, at render time, from the step's done-by time. */
function wgView(d) {
  const base = self.registration.scope + 'widgets/';
  const now = Date.now();
  const w = d && d.w;
  const stamp = d && d.t ? 'Updated ' + wgClock(d.t) : 'Not synced yet';
  if (!w) return { eyebrow: 'PROTOCOL', progress: '', title: 'Open Protocol once', phase: '',
    when: 'Open the app on this PC and the widget will fill in.', whenColor: 'Light', then: '', stamp: stamp, canDone: false, bg: base + 'bg-night.png' };
  const progress = w.total ? w.done + ' of ' + w.total : '';
  /* yesterday's card must not pose as today's */
  if (w.day && d.today && w.day !== d.today) return { eyebrow: 'PROTOCOL', progress: '', title: 'New day', phase: '',
    when: 'Open Protocol to start it.', whenColor: 'Light', then: '', stamp: stamp, canDone: false, bg: base + 'bg-morning.png' };
  if (w.all) return { eyebrow: 'PROTOCOL', progress: progress, title: 'All done for today', phase: '',
    when: w.streak ? w.streak + ' day streak' : '', whenColor: 'Good', then: '', stamp: stamp, canDone: false, bg: base + 'bg-night.png' };
  let when = '', color = 'Light', late = false;
  if (w.proj) when = w.note || 'Ticking this starts the clock';
  else if (!w.due && !w.done) when = 'Tick it to start your day';
  else if (w.due) {
    const diff = (now - w.due) / 6e4;
    when = 'Done by ' + wgClock(w.due);
    if (diff >= WG_LATE) { when += ' · ' + wgSpan(diff) + ' over'; color = 'Attention'; late = true; }
    else if (diff > -1) { when += ' · due now'; color = 'Warning'; }
    else when += ' · ' + wgSpan(-diff) + ' left';
  }
  const pal = late ? 'late' : (['morning', 'shower', 'day', 'night', 'late'].indexOf(w.au) > -1 ? w.au : 'morning');
  return { eyebrow: 'UP NEXT' + (w.num ? ' · ' + w.num : ''), progress: progress, title: w.l || 'Next step', phase: w.ph || '',
    when: when, whenColor: color, then: w.then && w.then.length ? 'Then ' + w.then.join(', ') : '', stamp: stamp,
    canDone: !!w.id, bg: base + 'bg-' + pal + '.png' };
}
let wgTemplate = null;
function wgTemplateText(widget) {
  if (wgTemplate) return Promise.resolve(wgTemplate);
  const url = (widget && widget.definition && widget.definition.msAcTemplate) || 'widgets/upnext-template.json';
  return fetch(url, { cache: 'no-cache' }).then(r => r.text()).then(t => (wgTemplate = t));
}
function wgRender(widget) {
  if (!self.widgets) return Promise.resolve();
  return Promise.all([widget ? widget : self.widgets.getByTag(WG_TAG), wgLoad('data')]).then(([wd, d]) => {
    if (!wd) return;
    return wgTemplateText(wd).then(t => self.widgets.updateByTag(WG_TAG, { template: t, data: JSON.stringify(wgView(d)) }));
  }).catch(() => {});
}
/* Ask the sync Worker for the latest card (the app may be closed, or open on the phone). */
function wgFetch() {
  return wgLoad('cfg').then(c => {
    if (!c || !c.url) return null;
    return fetch(c.url + '/widget', { headers: { 'x-sync-key': c.key }, cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(j => {
        if (!j) return null;
        return wgLoad('data').then(old => {
          /* the open app's own report wins over an older synced one */
          if (old && old.t && j.t && old.t > j.t) return old;
          const d = { w: j.w || null, t: j.t || Date.now(), today: wgDay(j.dayStart) };
          return wgStore('data', d).then(() => d);
        });
      });
  }).catch(() => null);
}
/* Protocol's day rolls over at dayStart (4am by default), not at midnight. */
function wgDay(start) {
  const d = new Date(Date.now() - (isFinite(+start) ? +start : 4) * 36e5);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function wgRefresh(widget) { return wgFetch().then(() => wgRender(widget)); }

self.addEventListener('message', e => {
  const m = e.data;
  if (!m || m.type !== 'protocol-widget') return;
  const jobs = [wgStore('data', { w: m.w || null, t: Date.now(), today: m.today || null })];
  if (m.cfg && m.cfg.url) jobs.push(wgStore('cfg', { url: m.cfg.url, key: m.cfg.key || '' }));
  e.waitUntil(Promise.all(jobs).then(() => wgRender()));
});
self.addEventListener('activate', e => e.waitUntil(wgRender()));
self.addEventListener('widgetinstall', e => {
  e.waitUntil((async () => {
    try {
      const sec = Math.max(900, +(e.widget.definition.update || 0));
      const tags = await self.registration.periodicSync.getTags();
      if (!tags.includes(WG_TAG)) await self.registration.periodicSync.register(WG_TAG, { minInterval: sec * 1000 });
    } catch (err) { /* periodic sync is a bonus; the card works without it */ }
    await wgRefresh(e.widget);
  })());
});
self.addEventListener('widgetresume', e => e.waitUntil(wgRefresh(e.widget)));
self.addEventListener('widgetuninstall', e => {
  e.waitUntil((async () => {
    try { if (e.widget.instances.length <= 1) await self.registration.periodicSync.unregister(WG_TAG); } catch (err) {}
  })());
});
self.addEventListener('periodicsync', e => { if (e.tag === WG_TAG) e.waitUntil(wgRefresh()); });
self.addEventListener('widgetclick', e => {
  const open = path => self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const mine = list.find(c => c.url.indexOf(self.registration.scope) === 0);
    if (mine && path) { mine.postMessage({ type: 'protocol-widget-done', id: path }); return mine.focus ? mine.focus() : null; }
    if (mine && mine.focus) return mine.focus();
    return self.clients.openWindow(self.registration.scope + (path ? '?widgetdone=' + encodeURIComponent(path) : ''));
  });
  if (e.action === 'open') e.waitUntil(open(null));
  else if (e.action === 'refresh') e.waitUntil(wgRefresh(e.widget));
  else if (e.action === 'done') {
    /* The tick happens in the app (it owns your state and sync), so Done opens
       or wakes Protocol with the step's id, and the app ticks it if it is
       still the step on top. */
    e.waitUntil(wgLoad('data').then(d => open((d && d.w && d.w.id) || null)));
  }
});

/* =========================================================
   OFFLINE. Network first, always: a page or file is fetched from the network
   exactly as before, and a good same-origin answer is copied into a small
   cache. Only when the network fails outright (no connection) is that copy
   served, so Protocol still opens on a plane or in a basement. Never cached:
   other sites (fonts, the sync Worker), anything but GET, the update check
   (?_=...) and the widget's own entries. One copy per file (query ignored),
   so the cache never grows past the app's own handful of files. */
const SHELL_CACHE = 'protocol-shell-v1';
self.addEventListener('fetch', e => {
  const q = e.request;
  if (q.method !== 'GET') return;
  const u = new URL(q.url);
  if (u.origin !== self.location.origin) return;
  if (u.searchParams.has('_') || u.pathname.indexOf('/__widget/') >= 0) return;
  if (/sw\.js$/.test(u.pathname)) return;
  const nav = q.mode === 'navigate';
  const key = u.origin + u.pathname;
  e.respondWith(fetch(q).then(r => {
    if (r && r.ok && r.type === 'basic') {
      const copy = r.clone();
      e.waitUntil(caches.open(SHELL_CACHE).then(c => c.put(key, copy)).catch(() => {}));
    }
    return r;
  }, err => caches.open(SHELL_CACHE).then(c => c.match(key).then(hit => {
    if (hit) return hit;
    /* a page we never saw (e.g. index.html vs ./): try the app's start page */
    if (nav) return c.match(new URL('./', self.registration.scope).href).then(h2 => h2 || c.match(new URL('index.html', self.registration.scope).href));
    return null;
  })).then(hit => hit || Promise.reject(err))));
});
