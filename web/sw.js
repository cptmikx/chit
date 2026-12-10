// Chit's service worker: makes the page open with no network. It keeps a copy of the app's own files (the page, its
// script, its styles, the icons) and nothing else. Online, the network always wins, so a new version shows at once;
// offline, the last copy is used. It never touches /api or /mcp: records come from the copy the page keeps itself
// (IndexedDB) and are checked on the phone as always.
const CACHE = "chit-shell-v1";
const SHELL = "/";
const FILES = ["/app.js", "/app.css", "/icon.svg", "/apple-touch-icon.png", "/icon-512.png", "/manifest.webmanifest"];
const PAGE = /^\/(?:$|new\/?$|(?:g|join)\/[A-Za-z0-9_-]{1,64}\/?$)/;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll([SHELL, ...FILES]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  const kept = await cache.match(key);
  const fresh = fetch(request).then(async (res) => {
    if (res.ok) await cache.put(key, res.clone());
    return res;
  });
  if (!kept) return fresh;
  // weak signal: after 2.5 s use the copy; the request keeps going and refreshes the copy for next time
  fresh.catch(() => undefined);
  const slow = new Promise((resolve) => setTimeout(() => resolve(null), 2500));
  try {
    return (await Promise.race([fresh, slow])) || kept;
  } catch {
    return kept;
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // every page of the app is the same file: one copy under "/" serves them all
  if (req.mode === "navigate" && PAGE.test(url.pathname)) {
    event.respondWith(networkFirst(new Request(SHELL, { cache: "no-store" }), SHELL));
    return;
  }
  if (FILES.includes(url.pathname)) event.respondWith(networkFirst(req, url.pathname));
});
