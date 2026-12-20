// Chit's service worker: makes the page open with no network. It keeps a copy of the app's own files (the page, its
// script, its styles, the icons) and nothing else. Online, the network always wins, so a new version shows at once;
// offline, the last copy is used. It never touches /api or /mcp: records come from the copy the page keeps itself
// (IndexedDB) and are checked on the phone as always.
// It also shows phone notifications (web/notify.ts, src/server/push.ts): every push shows one (Safari takes the
// permission back from a site whose push shows nothing), and a newer one of the same group replaces the one still on
// screen, saying how many came before. A tap opens the group at that entry.
// A changed sw.js installs at once and takes over open pages (an open older page keeps working: nothing it calls
// changed). The cache keeps its name (scripts/e2e.ts reads it).
//
// The page's script and styles are one set per build: the page names them `/app.js?v=<build>` (src/server/http.ts
// serveShell), and each is kept under that full name, taken from the copy first (a build's file never changes). So a
// page kept here loads its own build's files, a fresh page fetches the fresh ones, and a new script never meets old
// styles. When a fresh page is kept, its files are fetched with it and older builds' files go.
const CACHE = "chit-shell-v1";
const SHELL = "/";
const BUILT = ["/app.js", "/app.css", "/notify.css"];
const FILES = ["/icon.svg", "/apple-touch-icon.png", "/icon-512.png", "/manifest.webmanifest"];
const PAGE = /^\/(?:$|new\/?$|tab$|(?:g|join)\/[A-Za-z0-9_-]{1,64}\/?$)/;
const NAMED = /(?:src|href)="(\/(?:app\.js|app\.css|notify\.css)\?v=[A-Za-z0-9_-]{1,32})"/g;

/** the build files a page names */
function builtOf(html) {
  return [...html.matchAll(NAMED)].map((m) => m[1]);
}

/** Keep a page, then its build's files: the page on screen asks for them itself (and they are kept as they come), so
 * only what is still missing after `wait` ms is fetched here. Then other builds' files go. */
async function keepPage(cache, res, wait) {
  const html = await res.clone().text();
  const want = builtOf(html);
  await cache.put(SHELL, res);
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  for (const u of want) if (!(await cache.match(u))) await keepBuilt(cache, u);
  for (const k of await cache.keys()) {
    const u = new URL(k.url);
    if (BUILT.includes(u.pathname) && !want.includes(u.pathname + u.search)) await cache.delete(k);
  }
}

/** One build file, kept only when the server says it is that build. */
async function keepBuilt(cache, u) {
  const res = await fetch(u, { cache: "no-store" });
  const v = new URL(u, self.location.origin).searchParams.get("v");
  if (res.ok && res.headers.get("x-chit-build") === v) await cache.put(u, res.clone());
  return res;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(async (c) => {
        await c.addAll(FILES);
        const page = await fetch(SHELL, { cache: "no-store" });
        if (page.ok) await keepPage(c, page, 0);
      })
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

/** The page: the network first; on a weak signal, after 2.5 s, the kept copy (with its own build's files). Either way
 * the fresh page is kept, with its files, for next time. */
async function page(event, request) {
  const cache = await caches.open(CACHE);
  const kept = await cache.match(SHELL);
  let copy = null;
  const fresh = fetch(request).then((res) => {
    if (res.ok) copy = res.clone();
    return res;
  });
  event.waitUntil(fresh.then(() => copy && keepPage(cache, copy, 5000)).catch(() => undefined));
  if (!kept) return fresh;
  fresh.catch(() => undefined);
  const slow = new Promise((resolve) => setTimeout(() => resolve(null), 2500));
  try {
    return (await Promise.race([fresh, slow])) || kept;
  } catch {
    return kept;
  }
}

/** A build file by its full name: the kept copy, else the network (and kept). Offline with nothing kept under this
 * name: whatever copy of that file there is, so the page still opens. */
async function built(request, url) {
  const cache = await caches.open(CACHE);
  const name = url.pathname + url.search;
  const kept = await cache.match(name);
  if (kept) return kept;
  try {
    return await keepBuilt(cache, name);
  } catch (err) {
    for (const k of await cache.keys()) if (new URL(k.url).pathname === url.pathname) return cache.match(k);
    throw err;
  }
}

/** Icons and the manifest: the network first. */
async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  const kept = await cache.match(key);
  const fresh = fetch(request).then(async (res) => {
    if (res.ok) await cache.put(key, res.clone());
    return res;
  });
  if (!kept) return fresh;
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
    event.respondWith(page(event, new Request(SHELL, { cache: "no-store" })));
    return;
  }
  if (BUILT.includes(url.pathname) && url.searchParams.has("v")) {
    event.respondWith(built(req, url));
    return;
  }
  // a build file asked for with no build (a page from before this worker): straight from the network, not kept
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
