// End to end for phone notifications: the real server (in this process, with a VAPID key), real headless Chrome over
// the DevTools protocol, a fake push service on localhost. Ana makes a group in the browser and taps Notify me on the
// welcome; Ben joins in a second browser and logs a dinner through his connector link; the push that reaches the fake
// service is decrypted here exactly as a phone would; delivered to Ana's service worker it shows one notification
// (a second one replaces it and counts the first); ?entry= opens the entry; Turn off removes the subscription. Then
// the states by emulation: blocked, iPhone in Safari, iPhone app from the Home Screen. Screenshots at 390 px, light
// and dark.
//
//   npm run e2e         (runs scripts/e2e.ts, then this)
//   node scripts/e2e-push.ts      PUSH_SHOTS=<folder> keeps the screenshots there
//
// Real push services can't be reached from a test (and must not be): the page's PushManager.subscribe is replaced by a
// stub that hands out a subscription for the fake service, with a P-256 key and auth secret made here. The server
// allows that one origin through StartOptions.push.testOrigins (there is no environment variable for it).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createECDH } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startServer, type Running } from "../src/server/main.ts";
import { b64u, decryptPush, newVapidPair } from "../src/server/webpush.ts";
import { readable } from "./readable.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHROME = process.env.CHROME ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome");
const MIN_FREE_GB = 2;
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
// Chrome on Android, the phone Web Push is mostly for (headless Chrome on a Mac with touch would read as an iPad)
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
type Json = any;

let failures = 0;
function line(status: "PASS" | "FAIL" | "INFO", text: string): void {
  process.stdout.write(`${status === "PASS" ? "  ok  " : status === "FAIL" ? "  FAIL" : "  ·   "} ${text}\n`);
}
function check(cond: unknown, what: string, detail?: unknown): boolean {
  if (cond) line("PASS", what);
  else {
    failures++;
    line("FAIL", `${what}${detail !== undefined ? `\n         got: ${JSON.stringify(detail)?.slice(0, 600)}` : ""}`);
  }
  return !!cond;
}
class StepFailed extends Error {}
function must(cond: unknown, what: string, detail?: unknown): asserts cond {
  if (!check(cond, what, detail)) throw new StepFailed(what);
}
async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  process.stdout.write(`\n${label}\n`);
  return fn();
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (typeof a === "object" && a ? resolve(a.port) : reject(new Error("no port"))));
    });
  });
}

async function waitHttp(url: string, timeoutMs: number): Promise<Response> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
    } catch {
      // not up yet
    }
    if (Date.now() > until) throw new Error(`no answer from ${url}`);
    await sleep(100);
  }
}

// ---------------------------------------------------------------- DevTools (as in scripts/e2e.ts, trimmed)

class Cdp {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; method: string }>();
  private readonly listeners = new Set<(msg: Json) => void>();
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev: MessageEvent) => {
      const msg = JSON.parse(String(ev.data));
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else for (const l of this.listeners) l(msg);
    });
  }
  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new Cdp(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error("could not open the DevTools WebSocket")), { once: true });
    });
  }
  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer ${JSON.stringify(params).slice(0, 300)}`));
      }, 60_000);
      this.pending.set(id, { resolve: (v) => (clearTimeout(t), resolve(v)), reject: (e) => (clearTimeout(t), reject(e)), method });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }
  on(fn: (msg: Json) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  close(): void {
    try {
      this.ws.close();
    } catch {
      /* closed */
    }
  }
}

class Phone {
  readonly name: string;
  readonly cdp: Cdp;
  readonly sessionId: string;
  readonly contextId: string;
  readonly errors: string[] = [];
  private authenticatorId = "";
  private constructor(name: string, cdp: Cdp, sessionId: string, contextId: string) {
    this.name = name;
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.contextId = contextId;
  }
  static async open(cdp: Cdp, name: string, o: { stub: string; ua?: string; passkeys?: boolean }): Promise<Phone> {
    const { browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true });
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const p = new Phone(name, cdp, sessionId, browserContextId);
    cdp.on((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Page.javascriptDialogOpening") void p.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      else if (msg.method === "Runtime.exceptionThrown") p.errors.push(msg.params.exceptionDetails?.exception?.description ?? "exception");
    });
    await p.send("Page.enable");
    await p.send("Runtime.enable");
    await p.send("Emulation.setDeviceMetricsOverride", PHONE);
    await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    if (o.ua) await p.send("Emulation.setUserAgentOverride", { userAgent: o.ua, platform: /iPhone/.test(o.ua) ? "iPhone" : "Linux armv81" });
    await p.send("Page.addScriptToEvaluateOnNewDocument", { source: o.stub });
    if (o.passkeys) {
      await p.send("WebAuthn.enable", { enableUI: false });
      const { authenticatorId } = await p.send("WebAuthn.addVirtualAuthenticator", {
        options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
      });
      p.authenticatorId = authenticatorId;
    }
    return p;
  }
  private async passkeys(): Promise<Json[]> {
    return (await this.send("WebAuthn.getCredentials", { authenticatorId: this.authenticatorId })).credentials;
  }
  /** how often this phone's passkeys signed: one more for every passkey check the person saw */
  async signed(): Promise<number> {
    return (await this.passkeys()).reduce((n, c) => n + c.signCount, 0);
  }
  /** the same person's other phone: their passkeys are there too, as a synced passkey is */
  async syncPasskeysFrom(other: Phone): Promise<void> {
    for (const { credentialId, rpId, privateKey, userHandle, signCount } of await other.passkeys()) {
      await this.send("WebAuthn.addCredential", { authenticatorId: this.authenticatorId, credential: { credentialId, isResidentCredential: true, rpId, privateKey, userHandle, signCount } });
    }
  }
  send(method: string, params: Json = {}): Promise<Json> {
    return this.cdp.send(method, params, this.sessionId);
  }
  async eval<T = Json>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`page error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result?.value as T;
  }
  async waitFor<T = Json>(expression: string, what: string, timeoutMs = 20_000): Promise<T> {
    const until = Date.now() + timeoutMs;
    let last: unknown = null;
    while (Date.now() < until) {
      try {
        const v = await this.eval<T>(expression);
        if (v) return v;
      } catch (err) {
        last = err;
      }
      await sleep(120);
    }
    const shown = await this.eval<string>("document.body.innerText.replace(/\\s+/g, ' ').slice(0, 500)").catch(() => "?");
    throw new Error(`${this.name}: timed out waiting for ${what}${last instanceof Error ? ` (${last.message})` : ""}. Page says: ${shown}`);
  }
  async goto(url: string): Promise<void> {
    // through about:blank, so the same address again is a real load (not a fragment move)
    await this.send("Page.navigate", { url: "about:blank" });
    await this.waitFor("location.href === 'about:blank' && document.readyState === 'complete'", "about:blank");
    const r = await this.send("Page.navigate", { url });
    if (r.errorText) throw new Error(`${this.name}: navigation failed: ${r.errorText}`);
    await this.waitFor("document.readyState === 'complete'", `load of ${new URL(url).pathname}`);
  }
  /** a finger's tap at the centre of the element (after scrolling it into view); fails when something covers it */
  async tap(find: string, label: string): Promise<void> {
    await this.waitFor(`!!(${find})`, label); // a page may still be drawing when its load event fires
    const box = await this.eval<{ x: number; y: number; ok: boolean } | null>(`(async () => {
      const el = ${find};
      if (!el) return null;
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
      // on another tab: go there first, as a person would
      const panel = el.closest('[data-panel]');
      if (panel && !panel.getClientRects().length) {
        const t = document.querySelector('.tabs [data-tab="' + panel.dataset.panel + '"]');
        if (t) { t.click(); await frame(); }
      }
      let last = '';
      for (let i = 0; i < 40; i++) {
        el.scrollIntoView({ block: "center", behavior: "instant" });
        await frame(); await frame();
        const b = el.getBoundingClientRect();
        if (b.left + ',' + b.top === last) break;
        last = b.left + ',' + b.top;
      }
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const at = document.elementFromPoint(x, y);
      return { x, y, ok: !!at && (at === el || el.contains(at)) };
    })()`);
    if (!box) throw new Error(`${this.name}: no ${label} on the page`);
    if (!box.ok) throw new Error(`${this.name}: ${label} is covered at its centre`);
    for (const type of ["touchStart", "touchEnd"] as const) await this.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchStart" ? [{ x: box.x, y: box.y }] : [] });
  }
  async type(selector: string, text: string): Promise<void> {
    await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const panel = el.closest('[data-panel]'); if (panel && !panel.getClientRects().length) document.querySelector('.tabs [data-tab="' + panel.dataset.panel + '"]')?.click(); el.focus(); el.select && el.select(); })()`);
    await this.send("Input.insertText", { text });
  }
  /** a phone's screen with the element at its top (the sticky tabs where a phone shows them) */
  async shot(selector: string, path: string): Promise<void> {
    const found = await this.eval<boolean>(`(async () => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      // below the sticky tabs, as the app's own scroll margin puts a section
      window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 76, behavior: "instant" });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return true;
    })()`);
    if (!found) throw new Error(`${this.name}: nothing to photograph at ${selector}`);
    const shot = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(path, Buffer.from(shot.data, "base64"));
  }
  async dark(on: boolean): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: on ? "dark" : "light" }] });
  }
}

/** The screen reads well, light and dark (scripts/readable.ts): no glued or overlapping text, enough contrast. */
async function reads(p: Phone, what: string, scope = "#app"): Promise<void> {
  for (const dark of [false, true]) {
    await p.dark(dark);
    await sleep(250);
    const r = await p.eval<Json>(readable(scope));
    check(r.problems.length === 0 && r.texts > 0, `${what} reads well (${dark ? "dark" : "light"})`, r.problems);
  }
  await p.dark(false);
}

async function launchChrome(profileDir: string): Promise<{ proc: ChildProcess; cdp: Cdp; version: string }> {
  const port = await freePort();
  const proc = spawn(
    CHROME,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",
      "--use-mock-keychain",
      "--password-store=basic",
      "--hide-scrollbars",
      // several phones side by side: none goes to the background and stops drawing frames
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  proc.stderr!.on("data", () => {});
  const r = await waitHttp(`http://127.0.0.1:${port}/json/version`, 20_000);
  const info = (await r.json()) as { webSocketDebuggerUrl: string; Browser: string };
  return { proc, cdp: await Cdp.connect(info.webSocketDebuggerUrl), version: info.Browser };
}

function stopChrome(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => (proc.kill("SIGKILL"), resolve()), 4000);
    proc.once("exit", () => (clearTimeout(t), resolve()));
    proc.kill("SIGTERM");
  });
}

// ---------------------------------------------------------------- the fake push service and the page's stub

interface Received {
  path: string;
  headers: IncomingMessage["headers"];
  body: Uint8Array;
}

function fakePushService(): Promise<{ origin: string; got: Received[]; status: { code: number }; close: () => Promise<void> }> {
  const got: Received[] = [];
  const status = { code: 201 };
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      got.push({ path: req.url ?? "", headers: req.headers, body: new Uint8Array(Buffer.concat(chunks)) });
      res.writeHead(status.code).end();
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const a = server.address() as { port: number };
      resolve({ origin: `http://127.0.0.1:${a.port}`, got, status, close: () => new Promise((r) => server.close(() => r())) });
    }),
  );
}

/** One device's push identity: what the browser would make, kept here so the test can read what arrives. */
function device(pushOrigin: string, name: string) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    endpoint: `${pushOrigin}/push/${name}-${b64u(crypto.getRandomValues(new Uint8Array(6)))}`,
    p256dh: b64u(new Uint8Array(ecdh.getPublicKey())),
    auth: b64u(auth),
    read: (body: Uint8Array): Json => JSON.parse(new TextDecoder().decode(decryptPush(body, new Uint8Array(ecdh.getPrivateKey()), auth))),
  };
}

/**
 * Replaces PushManager.subscribe / getSubscription in the page with a subscription for the fake service (kept in
 * localStorage, so a reload still has it). Counts the calls and keeps the applicationServerKey the page passed.
 * `mode`: "push" (a browser that has Web Push), "safari" (an iPhone's Safari tab: no Web Push at all),
 * "ios-app" (an iPhone Home Screen app: Web Push, navigator.standalone).
 */
function stub(d: ReturnType<typeof device> | null, mode: "push" | "safari" | "ios-app"): string {
  if (mode === "safari") return `delete window.PushManager; delete window.Notification; Object.defineProperty(Navigator.prototype, 'standalone', { get: () => false, configurable: true });`;
  return `(() => {
    ${mode === "ios-app" ? "Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true });" : ""}
    const D = ${JSON.stringify(d)};
    const K = '__fake_push_sub';
    const make = () => ({
      endpoint: D.endpoint,
      expirationTime: null,
      toJSON: () => ({ endpoint: D.endpoint, expirationTime: null, keys: { p256dh: D.p256dh, auth: D.auth } }),
      unsubscribe: async () => { localStorage.removeItem(K); window.__unsubscribes = (window.__unsubscribes || 0) + 1; return true; },
    });
    PushManager.prototype.subscribe = async function (opts) {
      window.__subscribes = (window.__subscribes || 0) + 1;
      if (Notification.permission !== 'granted') throw new DOMException('Permission denied', 'NotAllowedError');
      const k = new Uint8Array(opts.applicationServerKey);
      localStorage.setItem('__fake_push_key', btoa(String.fromCharCode(...k)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''));
      localStorage.setItem(K, '1');
      return make();
    };
    PushManager.prototype.getSubscription = async function () { return localStorage.getItem(K) ? make() : null; };
  })();`;
}

// ---------------------------------------------------------------- the run

async function main(): Promise<void> {
  const free = statfsSync("/");
  const freeGb = (free.bavail * free.bsize) / 1e9;
  if (freeGb < MIN_FREE_GB) {
    process.stdout.write(`Only ${freeGb.toFixed(1)} GB free on /: not starting (needs ${MIN_FREE_GB}).\n`);
    process.exitCode = 1;
    return;
  }
  execFileSync("npm", ["run", "--silent", "build:web"], { cwd: ROOT, stdio: "pipe" });
  const tmp = mkdtempSync(join(tmpdir(), "chit-e2e-push-"));
  const shots = process.env.PUSH_SHOTS || join(tmp, "shots");
  mkdirSync(shots, { recursive: true });
  let chrome: ChildProcess | null = null;
  let cdp: Cdp | null = null;
  let running: Running | null = null;
  let push: Awaited<ReturnType<typeof fakePushService>> | null = null;
  const clients: Client[] = [];
  const logs: Array<Record<string, unknown>> = [];
  try {
    push = await fakePushService();
    const port = await freePort();
    const origin = `http://localhost:${port}`;
    const vapid = newVapidPair();
    const createKey = b64u(crypto.getRandomValues(new Uint8Array(32)));
    running = await startServer({
      port,
      host: "127.0.0.1",
      dbPath: join(tmp, "chit.sqlite"),
      publicOrigin: origin,
      createKey,
      vapidPrivateKey: vapid.privateKey,
      tickSync: true, // a phone that signed here has a token: it turns on with no passkey check
      log: (l) => logs.push(l),
      // the fake service is the only extra origin, and only here
      push: { testOrigins: [push.origin], quietMs: 400, maxWaitMs: 4000 },
    });
    const launched = await launchChrome(join(tmp, "chrome"));
    chrome = launched.proc;
    cdp = launched.cdp;
    line("INFO", `${launched.version} · server ${origin} · fake push service ${push.origin}`);
    const anaDev = device(push.origin, "ana");

    // ------------------------------------------------------------ 1. Ana makes the group; the welcome's last card
    const ana = await Phone.open(cdp, "Ana", { stub: stub(anaDev, "push"), ua: ANDROID_UA, passkeys: true });
    // not asked yet, as on a new phone (where it is allowed already, the card turns itself on: step 7b)
    await cdp.send("Browser.setPermission", { origin, browserContextId: ana.contextId, permission: { name: "notifications" }, setting: "prompt" });
    const g = await step("1. Ana creates a group: the welcome ends with the Notify me card, nothing asked yet", async () => {
      await ana.goto(`${origin}/new#${createKey}`);
      await ana.waitFor("document.querySelector('#g-name') && document.querySelector('#me-name')", "the create form");
      await ana.type("#g-name", "Test trip");
      await ana.type("#me-name", "Ana");
      await ana.tap(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Create group')`, "Create group");
      const card = await ana.waitFor<Json>(
        "(() => { const c = document.querySelector('.welcome .notify-card'); return c && !c.hidden && c.dataset.state ? { state: c.dataset.state, text: c.innerText.replace(/\\s+/g, ' ') } : null; })()",
        "the welcome's Notify me card",
        30_000,
      );
      must(card.state === "off", "the welcome's last card is Notify me, off", card);
      check(/A short note on this phone when someone else adds, changes or deletes something in Test trip\. Nothing when nothing happens\./.test(card.text), "one line says what will come", card.text);
      check(/Everything new/.test(card.text) && /Only what changes my balance/.test(card.text), "exactly the two choices", card.text);
      check(/For Ana, on this phone only\./.test(card.text) && !/Not Ana\?/.test(card.text), "it's for Ana (her passkey says so)", card.text);
      const last = await ana.eval<string>("[...document.querySelector('.welcome').children].filter((c) => !c.hidden).slice(-2)[0]?.className ?? ''");
      check(/notify-card/.test(last), "it is the welcome's last step (before the hide link)", last);
      check((await ana.eval<number>("window.__subscribes || 0")) === 0, "nothing subscribed and no prompt before a tap");
      const tab = await ana.eval<string>("document.querySelector('.notify-sec')?.dataset.state ?? ''");
      check(tab === "off", "the Group tab has the same card", tab);
      await reads(ana, "the welcome with the Notify me card");
      await ana.shot(".welcome .notify-card", join(shots, "01-welcome-off-light.png"));
      await ana.dark(true);
      await ana.shot(".welcome .notify-card", join(shots, "02-welcome-off-dark.png"));
      await ana.dark(false);
      const href = await ana.eval<string>("location.href");
      const m = /\/g\/([A-Za-z0-9_-]+)#([A-Za-z0-9_-]+)$/.exec(href)!;
      const link = await ana.eval<string>("document.querySelector('.welcome .linkbox').textContent.trim()");
      return { id: m[1]!, viewKey: m[2]!, anaLink: link };
    });

    // ------------------------------------------------------------ 2. one tap: on
    await step("2. Ana taps Notify me: subscribed with the server's key, on in both places", async () => {
      const signed = await ana.signed();
      await cdp!.send("Browser.grantPermissions", { origin, browserContextId: ana.contextId, permissions: ["notifications"] });
      await ana.tap(`document.querySelector('.welcome .notify-card button.btn.primary')`, "Notify me");
      const on = await ana.waitFor<Json>("(() => { const c = document.querySelector('.welcome .notify-card'); return c.dataset.state === 'on' ? c.innerText.replace(/\\s+/g, ' ') : null; })()", "the card to say on");
      check(/This phone gets only what changes your balance in Test trip\./.test(on), "on, with no choice made: what changes your balance; says what this phone gets", on);
      check(/On\. You'll hear when someone else changes something for you\./.test(on), "and confirms in one line", on);
      check((await ana.eval<number>("window.__subscribes")) === 1, "one subscribe, from the tap");
      check((await ana.signed()) === signed, "no passkey check: this phone's token says it is hers");
      check((await ana.eval<string>("localStorage.getItem('__fake_push_key')")) === vapid.publicKey, "subscribed with the server's VAPID public key (from /api/config)");
      check(running!.pusher!.count(g.id) === 1, "the server has one device for the group");
      check((await ana.eval<string>("document.querySelector('.notify-sec').dataset.state")) === "on", "the Group tab's card says on too");
      await ana.shot(".welcome .notify-card", join(shots, "03-welcome-on-light.png"));
      await reads(ana, "the welcome with notifications on");
    });

    // ------------------------------------------------------------ 3. Ben joins and logs a dinner by talking
    const ben = await step("3. Ana invites Ben on the dashboard; Ben joins in his own browser and logs a dinner via his connector link", async () => {
      await ana.eval("(() => { document.querySelector('.invite-row').open = true; })()");
      await ana.type("#invite-name", "Ben");
      await ana.tap(`[...document.querySelectorAll('.sec button')].find((b) => b.textContent.replace(/\\s+/g, ' ').trim() === 'Invite')`, "Invite");
      const joinLink = await ana.waitFor<string>("[...document.querySelectorAll('.panel.secret')].find((p) => /Join link for Ben/.test(p.innerText))?.querySelector('.linkbox')?.textContent.trim() ?? null", "Ben's join link", 30_000);
      const benPhone = await Phone.open(cdp!, "Ben", { stub: stub(device(push!.origin, "ben"), "push"), ua: ANDROID_UA, passkeys: true });
      await benPhone.goto(joinLink);
      await benPhone.tap(`[...document.querySelectorAll('button')].find((b) => /^Join/.test(b.textContent.trim()))`, "Join");
      const benLink = await benPhone.waitFor<string>("document.querySelector('.welcome .linkbox')?.textContent.trim() ?? null", "Ben's connector link", 30_000);
      const card = await benPhone.waitFor<string>("(() => { const c = document.querySelector('.welcome .notify-card'); return c && c.dataset.state ? c.dataset.state : null; })()", "Ben's welcome card");
      check(card === "blocked" || card === "off", "Ben's welcome ends with the card too (his browser never granted: off or blocked by headless default)", card);
      await benPhone.shot(".welcome .notify-card", join(shots, "04-welcome-ben.png"));
      const client = new Client({ name: "e2e-push", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(benLink)));
      clients.push(client);
      push!.got.length = 0;
      const r = (await client.callTool({ name: "chit_add_expense", arguments: { desc: "Dinner", currency: "USD", total: "45", paid_by: "me", split_equally: ["Ana", "me"], confirmed: true } })) as Json;
      must(r.structuredContent?.status === "recorded", "Ben's dinner is saved", r.content?.[0]?.text);
      return { client, seq: r.structuredContent.entry.seq as number, phone: benPhone };
    });

    // ------------------------------------------------------------ 4. the push arrives, encrypted for Ana's phone
    const payload = await step("4. One push reaches the fake service for Ana's device; decrypted, it says what Ben did and Ana's share", async () => {
      const t0 = Date.now();
      while (push!.got.length === 0 && Date.now() - t0 < 10_000) await sleep(100);
      must(push!.got.length === 1, "exactly one push (to Ana; Ben did it, so none to Ben)", push!.got.map((x) => x.path));
      const got = push!.got[0]!;
      check(got.path === new URL(anaDev.endpoint).pathname, "to Ana's endpoint");
      check(got.headers["content-encoding"] === "aes128gcm" && /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/.test(String(got.headers.authorization)), "aes128gcm with a VAPID header", got.headers);
      const p = anaDev.read(got.body);
      check(p.title === "Ben added Dinner", "title: Ben added Dinner", p.title);
      // Ana gets what changes her balance (the default): Ben joining isn't said
      check(p.body === "45.00 USD · Your share: 22.50 USD", "body: the amount and Ana's share; not that Ben joined", p.body);
      check(p.url === `/g/${g.id}?entry=${ben.seq}` && p.tag === `chit-${g.id}`, "it opens the group at that entry; tagged by group", p);
      // the service answers before the server logs that answer: wait for the line (a slow CI machine shows the gap)
      const sent = () => logs.some((l) => l.route === "push" && l.service === "test" && l.status === 201);
      for (const t1 = Date.now(); !sent() && Date.now() - t1 < 5_000; ) await sleep(50);
      const logged = JSON.stringify(logs);
      check(!logged.includes(anaDev.endpoint) && !logged.includes("Dinner") && logs.some((l) => l.route === "push" && l.service === "test" && l.status === 201), "the server logged the send without endpoint or text", logs.filter((l) => l.route === "push"));
      return p;
    });

    // ------------------------------------------------------------ 5. Ana's service worker shows it; a second replaces it
    // Headless Chrome keeps no notification on screen (getNotifications() is empty even right after showNotification),
    // so the worker's own showNotification / getNotifications are recorded inside the worker, over DevTools. The push
    // event, the worker's handler and its merge are the real ones.
    await step("5. Pushed into Ana's service worker: one notification as sent; a second replaces it and counts the first; a tap opens the entry", async () => {
      const ready = await ana.waitFor<string>("navigator.serviceWorker.ready.then((r) => (r.active ? r.active.scriptURL : null))", "the service worker");
      check(ready === `${origin}/sw.js`, "the service worker is active", ready);
      const { targetInfos } = await cdp!.send("Target.getTargets");
      const target = (targetInfos as Json[]).find((t) => t.type === "service_worker" && t.url === `${origin}/sw.js` && t.browserContextId === ana.contextId);
      must(target, "found the service worker's target");
      const { sessionId: sw } = await cdp!.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      const inWorker = async <T = Json>(expression: string): Promise<T> => {
        const r = await cdp!.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sw);
        if (r.exceptionDetails) throw new Error(`worker: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
        return r.result?.value as T;
      };
      await inWorker(`(() => {
        self.__shown = [];
        const reg = self.registration;
        reg.showNotification = async (title, o) => { self.__shown = self.__shown.filter((n) => n.tag !== o.tag); self.__shown.push({ title, ...o }); };
        reg.getNotifications = async (f) => self.__shown.filter((n) => !f || !f.tag || n.tag === f.tag).map((n) => ({ ...n, close() {} }));
        return true;
      })()`);
      // the push itself: ServiceWorker.deliverPushMessage needs the registration's id, which the ServiceWorker domain reports
      let registrationId = "";
      const off = cdp!.on((msg) => {
        if (msg.method === "ServiceWorker.workerRegistrationUpdated") for (const r of msg.params.registrations) if (r.scopeURL === `${origin}/`) registrationId = r.registrationId;
      });
      await ana.send("ServiceWorker.enable");
      for (let i = 0; i < 50 && !registrationId; i++) await sleep(100);
      off();
      must(registrationId, "found the service worker's registration");
      const shown = async (count: number): Promise<Json[]> => {
        for (let i = 0; i < 50; i++) {
          const list = await inWorker<Json[]>("self.__shown");
          if (list.length >= count && list.some((n) => n.__seen !== true)) return list;
          await sleep(100);
        }
        return inWorker<Json[]>("self.__shown");
      };
      await ana.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: JSON.stringify(payload) });
      const first = await shown(1);
      check(first.length === 1 && first[0].title === payload.title && first[0].body === payload.body, "one notification: title and body as sent", first);
      check(first[0].tag === `chit-${g.id}` && first[0].data?.url === payload.url && first[0].renotify === true, "tagged by group (a newer one replaces it), opens the entry", first[0]);
      await inWorker("self.__shown.forEach((n) => (n.__seen = true))");
      await ana.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: JSON.stringify({ ...payload, title: "Ben added Taxi", body: "12.00 USD · Your share: 6.00 USD", n: 1 }) });
      const second = await shown(1);
      // the first one covered payload.n updates (Ben joined, Dinner)
      const before = `+ ${payload.n} earlier ${payload.n === 1 ? "update" : "updates"}`;
      check(second.length === 1 && second[0].title === "Ben added Taxi" && second[0].body === `12.00 USD · Your share: 6.00 USD\n${before}` && second[0].data?.n === payload.n + 1, `the newer one replaces it and says what came before ("${before}")`, second);
      // a push that is not ours still shows something (Safari takes the permission back after silent pushes)
      await inWorker("self.__shown = []");
      await ana.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: "not json" });
      const third = await shown(1);
      check(third.length === 1 && third[0].title === "Chit" && third[0].body === "Something changed in your group." && third[0].data?.url === "/", "an unreadable push still shows a plain notification, opening the start page", third);
      // the tap: the worker's openAt finds this group's open window and tells it to go to the entry
      await ana.eval("document.querySelector('.tabs [data-tab=\"group\"]')?.click()");
      // this window was opened at /new and moved to the group by history: the worker still sees /new as its url
      const urls = await inWorker<string[]>("self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => ws.map((w) => new URL(w.url).pathname))");
      check(urls.length === 1, `one window of Chit open (the worker sees it at ${urls.join(", ")})`, urls);
      await inWorker(`openAt(${JSON.stringify(payload.url)})`);
      const jumped = await ana.waitFor<Json>(
        `(() => { const e = document.getElementById('e${ben.seq}'); return e && document.getElementById('app')?.dataset.tab === 'history' ? { flash: e.classList.contains('flash') } : null; })()`,
        "the open page to go to the entry",
        10_000,
      );
      check(jumped.flash, "a tap with the group open: the page shows History at that entry", jumped);
      await cdp!.send("Target.detachFromTarget", { sessionId: sw });
      await ana.send("ServiceWorker.disable");
    });

    // ------------------------------------------------------------ 6. the tap path: ?entry= opens the entry
    await step("6. Opening /g/<group>?entry=<seq> (what a tap opens) shows History at that entry, and cleans the address", async () => {
      await ana.goto(`${origin}/g/${g.id}?entry=${ben.seq}`);
      // the row is drawn first; the highlight comes once the page has asked for the latest entries
      const r = await ana.waitFor<Json>(
        `(() => { const e = document.getElementById('e${ben.seq}'); return e?.classList.contains('flash') && document.getElementById('app')?.dataset.tab === 'history' ? { search: location.search, hash: location.hash } : null; })()`,
        "the entry highlighted in History",
        20_000,
      );
      check(true, "the entry is highlighted", r);
      // the same tap with the page open, and History drawn again (as when another tab ticks) the moment the row lights
      // up: the new row has the highlight too. The page does it by itself, so a slow machine can't come too late
      const again = await ana.eval<Json>(`new Promise((done) => {
        const row = () => document.getElementById('e${ben.seq}');
        row().classList.remove('flash');
        const look = new MutationObserver(() => {
          const was = row();
          if (!was?.classList.contains('flash')) return;
          look.disconnect();
          const key = 'chit:tick:${g.id}';
          window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }));
          done({ redrawn: row() !== was, flash: row().classList.contains('flash') });
        });
        look.observe(document.getElementById('app'), { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
        setTimeout(() => (look.disconnect(), done({ timedOut: true })), 15000);
        navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'chit:open', url: '/g/${g.id}?entry=${ben.seq}' } }));
      })`);
      check(again.redrawn && again.flash, "and stays highlighted when History is drawn again right then", again);
      check(r.search === "" && r.hash === `#${g.viewKey}`, "the address is the group's again (key from this phone, in the fragment)", r);
    });

    // ------------------------------------------------------------ 7. Group tab: change the choice, then off
    await step("7. In the Group tab: the choice changes in place; Turn off removes the subscription", async () => {
      await ana.eval("document.querySelector('.tabs [data-tab=\"group\"]').click()");
      await ana.waitFor("document.querySelector('.notify-sec')?.dataset.state === 'on'", "the Group tab's card on");
      await ana.shot(".notify-sec", join(shots, "05-group-on-light.png"));
      await reads(ana, "the Group tab with notifications on");
      await ana.dark(true);
      await ana.shot(".notify-sec", join(shots, "06-group-on-dark.png"));
      await ana.dark(false);
      await ana.tap(`document.querySelector('.notify-sec input[value="all"]').closest('label')`, "Everything new");
      await ana.waitFor("/Saved: everything new\\./.test(document.querySelector('.notify-sec').innerText)", "Saved");
      const check1 = await fetch(`${origin}/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey, "content-type": "application/json" }, body: JSON.stringify({ endpoint: anaDev.endpoint }) }).then((r) => r.json());
      check(check1.on === true && check1.mode === "all", "the server has the new choice", check1);
      await ana.tap(`[...document.querySelectorAll('.notify-sec button')].find((b) => b.textContent.trim() === 'Turn off')`, "Turn off");
      const off = await ana.waitFor<string>("document.querySelector('.notify-sec').dataset.state === 'off' ? document.querySelector('.notify-sec').innerText.replace(/\\s+/g, ' ') : null", "the card off");
      check(/Off\. This phone gets nothing from this group now\./.test(off), "says it is off", off);
      check(running!.pusher!.count(g.id) === 0, "the server has no device for the group");
      check((await ana.eval<number>("window.__unsubscribes || 0")) === 1 && (await ana.eval<string | null>("localStorage.getItem('__fake_push_sub')")) === null, "the browser's subscription is gone (no other group uses it)");
      await ana.shot(".notify-sec", join(shots, "07-group-off-light.png"));
      await reads(ana, "the Group tab with notifications off");
      // and nothing more arrives
      push!.got.length = 0;
      await ben.client.callTool({ name: "chit_add_expense", arguments: { desc: "Coffee", currency: "USD", total: "6", paid_by: "me", split_equally: ["Ana", "me"], confirmed: true } });
      await sleep(1200);
      check(push!.got.length === 0, "off is off: Ben's coffee sends nothing", push!.got.length);
    });

    // ------------------------------------------------------------ 7b. on by default where the phone already allows it
    await step("7b. Turned off by hand stays off; a phone that allows Chit and never chose for this group is on by itself, for what changes the balance", async () => {
      const state = () => ana.waitFor<string>("document.querySelector('.notify-sec')?.dataset.state || null", "the card's state", 20_000);
      await ana.goto(`${origin}/g/${g.id}#${g.viewKey}`);
      check((await state()) === "off" && running!.pusher!.count(g.id) === 0, "off by hand: still off after a reload");
      check((await ana.eval<number>("[...document.querySelectorAll('.nt-ask')].filter((e) => e.getClientRects().length).length")) === 0, "and History doesn't offer it again");
      const signed = await ana.signed();
      // the same phone as it was before it had a token: it waits for a tap, and no passkey check opens by itself
      const kept = await ana.eval<string>(`(() => { localStorage.removeItem('chit:notify:${g.id}'); const k = Object.keys(localStorage).find((x) => /"tick_link"/.test(localStorage.getItem(x))); const was = localStorage.getItem(k); const v = JSON.parse(was); delete v.tick_link; delete v.tabs_link; localStorage.setItem(k, JSON.stringify(v)); return JSON.stringify([k, was]); })()`);
      await ana.goto(`${origin}/g/${g.id}#${g.viewKey}`);
      check((await state()) === "off" && running!.pusher!.count(g.id) === 0 && (await ana.signed()) === signed, "no token on this phone: off, and nothing asks for the passkey by itself");
      await ana.eval(`(() => { const [k, was] = ${kept}; localStorage.setItem(k, was); localStorage.removeItem('chit:notify:${g.id}'); })()`);
      await ana.goto(`${origin}/g/${g.id}#${g.viewKey}`);
      check((await state()) === "on", "never chosen here, notifications allowed, passkey known: on without a tap", await state());
      check((await ana.signed()) === signed, "and without a passkey check: this phone's token is enough");
      const c = await fetch(`${origin}/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey, "content-type": "application/json" }, body: JSON.stringify({ endpoint: anaDev.endpoint }) }).then((r) => r.json());
      check(c.on === true && c.mode === "balance" && c.member === "m1", "the server has it: balance only, for Ana", c);
    });

    // ------------------------------------------------------------ 8. blocked
    await step("8. Blocked in the browser's settings: the card says so and how to undo it", async () => {
      await cdp!.send("Browser.setPermission", { origin, browserContextId: ana.contextId, permission: { name: "notifications" }, setting: "denied" });
      await ana.goto(`${origin}/g/${g.id}#${g.viewKey}`);
      await ana.eval("document.querySelector('.tabs [data-tab=\"group\"]')?.click()");
      const text = await ana.waitFor<string>("document.querySelector('.notify-sec')?.dataset.state === 'blocked' ? document.querySelector('.notify-sec').innerText.replace(/\\s+/g, ' ') : null", "the blocked card");
      check(/Notifications for Chit are blocked on this phone\./.test(text) && /To allow them: tap the icon left of the address › Permissions › Notifications\./.test(text) && /Check again/.test(text), "blocked: says so, how to allow it in Chrome on Android, Check again", text);
      await ana.shot(".notify-sec", join(shots, "08-group-blocked-light.png"));
      await reads(ana, "the Group tab, blocked");
      await ana.dark(true);
      await ana.shot(".notify-sec", join(shots, "09-group-blocked-dark.png"));
      await ana.dark(false);
    });

    // ------------------------------------------------------------ 9. iPhone, in Safari
    await step("9. An iPhone's Safari (no Web Push in a tab): the Home Screen steps; the address keeps the key in the fragment", async () => {
      const cy = await Phone.open(cdp!, "iPhone Safari", { stub: stub(null, "safari"), ua: IPHONE_UA });
      await cy.goto(`${origin}/g/${g.id}#${g.viewKey}`);
      await cy.eval("document.querySelector('.tabs [data-tab=\"group\"]')?.click()");
      const r = await cy.waitFor<Json>("(() => { const c = document.querySelector('.notify-sec'); return c && c.dataset.state === 'ios-home' ? { text: c.innerText.replace(/\\s+/g, ' '), steps: c.querySelectorAll('.ns-step').length, search: location.search, hash: location.hash } : null; })()", "the iPhone card", 20_000);
      check(r.steps === 3 && /Share/.test(r.text) && /Add to Home Screen/.test(r.text) && /Open Chit/.test(r.text), "three drawn steps: Share, Add to Home Screen, Open Chit", r.text);
      check(/On iPhone, notifications come to Chit on your Home Screen\. Add it once:/.test(r.text) && /Copy the group link/.test(r.text), "one line, and the paste-link fallback", r.text);
      check(r.search === "?notify=1" && r.hash === `#${g.viewKey}`, "what the Home Screen keeps: ?notify=1 and the key in the fragment (no member known here)", r);
      await cy.shot(".notify-sec", join(shots, "10-iphone-safari-light.png"));
      await reads(cy, "the iPhone's Home Screen steps");
      await cy.dark(true);
      await cy.shot(".notify-sec", join(shots, "11-iphone-safari-dark.png"));
      await cy.dark(false);
    });

    // ------------------------------------------------------------ 10. iPhone app from the Home Screen
    await step("10. The Home Screen app's first start: opens the group at the card, knows it is Ben, one tap and one passkey check turn it on", async () => {
      const benDev = device(push!.origin, "ben-iphone");
      const app = await Phone.open(cdp!, "iPhone app", { stub: stub(benDev, "ios-app"), ua: IPHONE_UA, passkeys: true });
      await app.syncPasskeysFrom(ben.phone);
      await cdp!.send("Browser.grantPermissions", { origin, browserContextId: app.contextId, permissions: ["notifications"] });
      await app.goto(`${origin}/g/${g.id}?notify=1&as=m2#${g.viewKey}`);
      const r = await app.waitFor<Json>(
        "(() => { const c = document.querySelector('.notify-sec'); return c && c.dataset.state === 'off' && document.getElementById('app')?.dataset.tab === 'group' ? { text: c.innerText.replace(/\\s+/g, ' '), search: location.search, hash: location.hash } : null; })()",
        "the Group tab at the card",
        20_000,
      );
      check(/For Ben, on this phone only\./.test(r.text) && /Not Ben\?/.test(r.text), "it knows it is Ben (from the address), and offers 'Not Ben?'", r.text);
      check(/Asks for your passkey once\./.test(r.text), "and says the tap will ask for the passkey", r.text);
      const signed = await app.signed();
      check(r.search === "" && r.hash === `#${g.viewKey}`, "the address is cleaned", r);
      const seen = await app.waitFor<Json>("(() => { const t = document.querySelector('.notify-sec .nt-title').getBoundingClientRect(); const tabs = document.querySelector('.tabs').getBoundingClientRect(); return t.top >= tabs.bottom - 1 && t.bottom <= innerHeight ? { title: t.top, tabs: tabs.bottom } : null; })()", "the card's heading in view, below the tabs", 5000);
      check(seen, "opened at the card: its heading is on screen, not under the tabs", seen);
      await app.shot(".notify-sec", join(shots, "12-iphone-app-light.png"));
      await reads(app, "the Home Screen app at the card");
      await app.tap(`document.querySelector('.notify-sec button.btn.primary')`, "Notify me");
      await app.waitFor("document.querySelector('.notify-sec').dataset.state === 'on'", "on");
      const c = await fetch(`${origin}/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey, "content-type": "application/json" }, body: JSON.stringify({ endpoint: benDev.endpoint }) }).then((x) => x.json());
      check(c.on === true && c.member === "m2" && (await app.signed()) === signed + 1, "on for Ben, after one passkey check", c);
      // a second start from the same Home Screen address doesn't jump to the card again
      await app.goto(`${origin}/g/${g.id}?notify=1&as=m2#${g.viewKey}`);
      await app.waitFor("document.querySelector('.notify-sec')?.dataset.state === 'on'", "the card on");
      check((await app.eval<string>("document.getElementById('app').dataset.tab")) !== "group", "no jump to the card when it is on already");
      check((await app.signed()) === signed + 1, "and no second passkey check");
    });

    await step("10b. On a phone where it's off, History offers it once: Not now hides it for good, Notify me turns it on", async () => {
      const dev = device(push!.origin, "ben-second");
      const app = await Phone.open(cdp!, "second phone", { stub: stub(dev, "ios-app"), ua: IPHONE_UA, passkeys: true });
      await app.syncPasskeysFrom(ben.phone);
      await cdp!.send("Browser.grantPermissions", { origin, browserContextId: app.contextId, permissions: ["notifications"] });
      const url = `${origin}/g/${g.id}?as=m2#${g.viewKey}`;
      const offer = "(() => { const a = document.querySelector('.nt-ask'); return a && a.getClientRects().length ? a.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
      await app.goto(url);
      const text = await app.waitFor<string>(offer, "the offer over History", 20_000);
      check(text === "Know when your balance changes Notify me Not now", "one line and two choices", text);
      await app.eval("window.scrollTo(0, 0)");
      await app.shot(".nt-ask", join(shots, "14-ask-light.png"));
      await reads(app, "History with the offer");
      // the check sees what the live page showed when notify.css was missing from the server: it must fail then
      await app.eval("document.querySelector('link[href^=\"/notify.css\"]').disabled = true");
      await app.eval("document.querySelector('.tabs [data-tab=\"group\"]').click()");
      const broken = await app.eval<Json>(readable("#app"));
      check(broken.problems.some((x: string) => /^glued: .*balance\|Entries/.test(x)), "without notify.css the check fails, as the live page did ('balance|Entries' glued)", broken.problems);
      await app.eval("document.querySelector('link[href^=\"/notify.css\"]').disabled = false");
      await app.eval("document.querySelector('.tabs [data-tab=\"history\"]').click()");
      await app.dark(true);
      await app.shot(".nt-ask", join(shots, "15-ask-dark.png"));
      await app.dark(false);
      const onGroup = await app.eval<number>("(() => { document.querySelector('.tabs [data-tab=\"group\"]').click(); return [...document.querySelectorAll('.nt-ask')].filter((e) => e.getClientRects().length).length; })()");
      check(onGroup === 0, "the offer shows on History only (Group has the full card)", onGroup);
      await app.eval("document.querySelector('.tabs [data-tab=\"history\"]').click()");
      await app.tap("[...document.querySelectorAll('.nt-ask button')].find((b) => b.textContent.trim() === 'Not now')", "Not now");
      check((await app.eval(offer)) === null, "Not now: gone");
      await app.goto(url);
      await app.waitFor("document.querySelector('.notify-sec')?.dataset.state === 'off'", "the card");
      check((await app.eval(offer)) === null, "and not back after a reload; the card under Group still has it");
      await app.eval(`(() => { const k = 'chit:notify:${g.id}'; const v = JSON.parse(localStorage.getItem(k)); delete v.asked; localStorage.setItem(k, JSON.stringify(v)); })()`);
      await app.goto(url);
      await app.waitFor(offer, "the offer again", 20_000);
      await app.tap("document.querySelector('.nt-ask button.btn.primary')", "Notify me");
      const said = await app.waitFor<string>("(() => { const a = document.querySelector('.nt-ask'); const t = a.innerText.replace(/\\s+/g, ' ').trim(); return /Notifications are on/.test(t) ? t : null; })()", "the offer to say on");
      check(/You'll hear when someone else changes something for you/.test(said), "says it is on", said);
      const c = await fetch(`${origin}/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey, "content-type": "application/json" }, body: JSON.stringify({ endpoint: dev.endpoint }) }).then((r) => r.json());
      check(c.on === true && c.mode === "balance", "balance only, with no choice made", c);
    });

    // ------------------------------------------------------------ 11. the Claude fold
    await step("11. 'Prefer Claude to tell you?' opens to a prompt to copy and the honest note", async () => {
      await ana.goto(`${origin}/g/${g.id}#${g.viewKey}`);
      await ana.eval("document.querySelector('.tabs [data-tab=\"group\"]')?.click()");
      await ana.waitFor("document.querySelector('.notify-sec')?.dataset.state", "the card");
      await ana.eval("document.querySelector('.notify-sec details.nt-claude').open = true");
      const t = await ana.eval<string>("document.querySelector('.notify-sec details.nt-claude').innerText.replace(/\\s+/g, ' ')");
      check(/Haiku/.test(t) && /logged_since "24h"/.test(t) && /may notify you even when nothing is new/.test(t), "model Haiku, the prompt, the note", t);
      await ana.shot(".notify-sec details.nt-claude", join(shots, "13-claude-fold-light.png"));
      await reads(ana, "the Claude fold, open");
    });

    const errs = [ana].flatMap((p) => p.errors);
    check(errs.length === 0, "no script errors on Ana's pages", errs);
  } catch (err) {
    if (!(err instanceof StepFailed)) {
      failures++;
      line("FAIL", err instanceof Error ? err.message : String(err));
    }
  } finally {
    for (const c of clients) await c.close().catch(() => {});
    cdp?.close();
    await stopChrome(chrome);
    await running?.close().catch(() => {});
    await push?.close().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
  line("INFO", `screenshots: ${process.env.PUSH_SHOTS ? shots : "(not kept; PUSH_SHOTS=<folder> keeps them)"}`);
  process.stdout.write(failures ? `\n${failures} check(s) failed\n` : "\nall steps passed\n");
  process.exitCode = failures ? 1 : 0;
}

void main();
