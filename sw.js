/* Protocol's service worker. It exists only for overdue nudges (Web Push):
   it shows what the sync Worker sends and opens the app when you tap it.
   There is deliberately no fetch handler, so it never caches or serves
   anything and the app loads exactly as it did before. */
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
