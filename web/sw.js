const cacheName = "offline-work-orders-v6";
const shell = ["/", "/app.js", "/store.js", "/style.css", "/manifest.webmanifest", "/icon.svg"];

self.addEventListener("install", event => {
  const requests = shell.map(path => new Request(path, { cache: "reload" }));
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(requests)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const old of await caches.keys()) {
      if (old.startsWith("offline-work-orders-") && old !== cacheName) await caches.delete(old);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== "GET") return;
  const path = event.request.mode === "navigate" && url.pathname === "/" ? "/" : url.pathname;
  if (!shell.includes(path)) return;
  event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(path)) ?? fetch(event.request)));
});
