// Chit's service worker: makes the page open with no network. It keeps a copy of the app's own files (the page, its
// script, its styles, the icons) and nothing else. Online, the network always wins, so a new version shows at once;
// offline, the last copy is used. It never touches /api or /mcp: records come from the copy the page keeps itself
// (IndexedDB) and are checked on the phone as always.
// It also shows phone notifications (web/notify.ts, src/server/push.ts): every push shows one (Safari takes the
// permission back from a site whose push shows nothing), and a newer one of the same group replaces the one still on
// screen, saying how many came before. A tap opens the group at that entry.
// A changed sw.js installs at once and takes over open pages (an open older page keeps working: nothing it calls
// changed). Its install fetches every file again into the same cache, so the name stays (scripts/e2e.ts reads it).
const CACHE = "chit-shell-v1";
const SHELL = "/";
const FILES = ["/app.js", "/app.css", "/notify.css", "/icon.svg", "/apple-touch-icon.png", "/icon-512.png", "/manifest.webmanifest"];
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

// ---------------------------------------------------------------- notifications

const OPEN = /^\/g\/[A-Za-z0-9_-]{16,32}(\?entry=[1-9][0-9]{0,8})?$/;
const TAG = /^chit-[A-Za-z0-9_-]{16,32}$/;

function text(v, max, fallback) {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : fallback;
}

async function showPush(data) {
  let p = null;
  try {
    p = data ? data.json() : null;
  } catch {
    p = null;
  }
  const ok = p && typeof p === "object";
  const title = ok ? text(p.title, 120, "Chit") : "Chit";
  const body = ok ? text(p.body, 240, "Something changed in your group.") : "Something changed in your group.";
  const url = ok && typeof p.url === "string" && OPEN.test(p.url) ? p.url : "/";
  const tag = ok && typeof p.tag === "string" && TAG.test(p.tag) ? p.tag : "chit";
  const n = ok && Number.isInteger(p.n) && p.n > 0 ? p.n : 1;
  // one of this group still on screen: this one takes its place and counts what came before
  let earlier = 0;
  try {
    for (const old of await self.registration.getNotifications({ tag })) earlier += (old.data && Number.isInteger(old.data.n) ? old.data.n : 1);
  } catch {
    earlier = 0;
  }
  const more = earlier ? `\n+ ${earlier} earlier ${earlier === 1 ? "update" : "updates"}` : "";
  await self.registration.showNotification(title, {
    body: body + more,
    tag,
    renotify: true,
    icon: "/icon-512.png",
    data: { url, n: n + earlier },
    timestamp: Date.now(),
  });
}

self.addEventListener("push", (event) => {
  event.waitUntil(showPush(event.data));
});

async function openAt(url) {
  const target = new URL(url, self.location.origin);
  const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // Chit open already: bring it up and let the page go there (the same group: it pulls the new records and shows the
  // entry; another one: it goes to that group, with the key this phone keeps). A window's url is the one it was opened
  // at (a group made or joined in it still says /new or /join), so the path is only a preference, not a test.
  const same = wins.find((c) => new URL(c.url).pathname === target.pathname) ?? wins[0];
  if (same) {
    try {
      await same.focus();
    } catch {
      // some browsers refuse focus without a fresh tap: the message still goes
    }
    same.postMessage({ type: "chit:open", url: target.pathname + target.search });
    return;
  }
  await self.clients.openWindow(target.pathname + target.search);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data && typeof event.notification.data.url === "string" ? event.notification.data.url : "/";
  event.waitUntil(openAt(OPEN.test(url) ? url : "/"));
});
