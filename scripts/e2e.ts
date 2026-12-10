// End to end: the real server, real headless Chrome driven over the DevTools protocol, real WebAuthn (a virtual
// authenticator per person), and the MCP SDK client on the connector links the pages hand out.
//
//   npm run e2e        (needs Google Chrome; macOS path below, or CHROME=/path/to/chrome)
//
// People: Ana (creates the group, invites on the dashboard with her passkey), Ben (joins), Cy (invited; her link is
// re-issued, then she joins as the same member), Eli (invited, then cancelled), Dana (starts her own group with a
// one-time create code). Screenshots go to docs/screens/.
// Everything temporary (DB, Chrome profile) lives in one temp folder that is deleted at the end, pass or fail.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ledgerFingerprint } from "../src/core/chain.ts";
import { b64, unb64 } from "../src/core/codec.ts";
import { ed25519PublicKey } from "../src/core/crypto.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCREENS = join(ROOT, "docs", "screens");
const MIN_FREE_GB = 15;
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };

// ---------------------------------------------------------------- reporting

let failures = 0;
const notes: string[] = [];

function line(status: "PASS" | "FAIL" | "INFO" | "SKIP", text: string): void {
  process.stdout.write(`${status.padEnd(4)}  ${text}\n`);
}

/** A soft check: prints and counts a failure, the flow goes on. */
function check(cond: unknown, what: string, detail?: unknown): boolean {
  if (cond) return true;
  failures++;
  line("FAIL", `${what}${detail === undefined ? "" : ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  return false;
}

/** A hard requirement: throws (the flow stops). */
function must(cond: unknown, what: string, detail?: unknown): asserts cond {
  if (!cond) throw new Error(`${what}${detail === undefined ? "" : ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}

async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const before = failures;
  const started = Date.now();
  try {
    const out = await fn();
    line(failures === before ? "PASS" : "FAIL", `${label} (${Date.now() - started} ms)`);
    return out;
  } catch (err) {
    failures++;
    line("FAIL", `${label}: ${err instanceof Error ? err.message : String(err)}`);
    throw new StepFailed(label);
  }
}

class StepFailed extends Error {}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------- processes and ports

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function freeDiskGb(): number {
  const out = execFileSync("df", ["-k", "/"], { encoding: "utf8" }).trim().split("\n");
  const cols = out[out.length - 1]!.trim().split(/\s+/);
  return Number(cols[3]) / 1024 / 1024;
}

function randomText(n: number): string {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return [...bytes].map((b) => abc[b % abc.length]).join("");
}

async function waitHttp(url: string, timeoutMs: number): Promise<Response> {
  const until = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < until) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
      last = `HTTP ${r.status}`;
    } catch (err) {
      last = err;
    }
    await sleep(100);
  }
  throw new Error(`${url} did not answer in ${timeoutMs} ms (${last instanceof Error ? last.message : String(last)})`);
}

function stopProcess(child: ChildProcess | null, signal: NodeJS.Signals = "SIGTERM", graceMs = 3000): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      child.kill("SIGKILL");
    }, graceMs);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    child.kill(signal);
  });
}

interface ServerEnv {
  port: number;
  origin: string;
  dbPath: string;
  createKey: string;
}

const serverLog: string[] = [];

async function startServer(env: ServerEnv): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["src/server/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(env.port),
      HOST: "127.0.0.1",
      DB_PATH: env.dbPath,
      PUBLIC_ORIGIN: env.origin,
      CREATE_KEY: env.createKey,
      MARKET_RATES: "off", // the checks compare with recorded rates only; no outside table in a test
      // the rollout switches (off by default in production): steps n, o and p use them
      SAID_BY_WRITES: "on",
      LINK_REUSE: "on",
      MAIN_CURRENCY_WRITES: "on",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const keep = (chunk: Buffer) => {
    for (const l of chunk.toString("utf8").split("\n")) if (l.trim()) serverLog.push(l);
    if (serverLog.length > 400) serverLog.splice(0, serverLog.length - 400);
  };
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);
  await waitHttp(`http://127.0.0.1:${env.port}/health`, 15_000);
  return child;
}

// ---------------------------------------------------------------- Chrome DevTools Protocol

type Json = any;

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
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ""}`));
        else p.resolve(msg.result);
      } else {
        for (const l of this.listeners) l(msg);
      }
    });
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error(`${p.method}: DevTools connection closed`));
      this.pending.clear();
    });
  }

  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new Cdp(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error("could not open the DevTools WebSocket")), { once: true });
    });
  }

  send(method: string, params: Json = {}, sessionId?: string, timeoutMs = 60_000): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
        method,
      });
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
      // already closed
    }
  }
}

/** One person's phone: its own browser context (cookies, storage, IndexedDB) and its own virtual passkey device. */
class Phone {
  readonly name: string;
  readonly cdp: Cdp;
  readonly sessionId: string;
  readonly contextId: string;
  readonly dialogs: string[] = [];
  readonly errors: string[] = [];
  authenticatorId = "";

  private constructor(name: string, cdp: Cdp, sessionId: string, contextId: string) {
    this.name = name;
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.contextId = contextId;
  }

  static async open(cdp: Cdp, name: string): Promise<Phone> {
    const { browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true });
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const p = new Phone(name, cdp, sessionId, browserContextId);
    cdp.on((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Page.javascriptDialogOpening") {
        p.dialogs.push(`${msg.params.type}: ${msg.params.message}`);
        void p.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        p.errors.push(`exception: ${d?.exception?.description ?? d?.text ?? "?"}`);
      } else if (msg.method === "Runtime.consoleAPICalled" && (msg.params.type === "error" || msg.params.type === "warning")) {
        p.errors.push(`console.${msg.params.type}: ${(msg.params.args ?? []).map((a: Json) => a.value ?? a.description ?? "").join(" ")}`);
      } else if (msg.method === "Log.entryAdded" && msg.params.entry?.level === "error") {
        p.errors.push(`log: ${msg.params.entry.text}`);
      }
    });
    await p.send("Page.enable");
    await p.send("Runtime.enable");
    await p.send("Log.enable");
    await p.send("Emulation.setDeviceMetricsOverride", PHONE);
    await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await p.send("WebAuthn.enable", { enableUI: false });
    const { authenticatorId } = await p.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    p.authenticatorId = authenticatorId;
    return p;
  }

  /** The passkeys on this phone's virtual authenticator: how many, and how many signatures they made. */
  async passkeys(): Promise<{ count: number; signCount: number }> {
    const { credentials } = await this.send("WebAuthn.getCredentials", { authenticatorId: this.authenticatorId });
    return { count: credentials.length, signCount: credentials.reduce((n: number, c: Json) => n + (c.signCount ?? 0), 0) };
  }

  send(method: string, params: Json = {}, timeoutMs?: number): Promise<Json> {
    return this.cdp.send(method, params, this.sessionId, timeoutMs);
  }

  /** Evaluate an expression in the page (awaits promises, returns by value). */
  async eval<T = Json>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) {
      throw new Error(`page error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result?.value as T;
  }

  /** Poll `expression` until it returns something truthy; returns it. */
  async waitFor<T = Json>(expression: string, what: string, timeoutMs = 20_000): Promise<T> {
    const until = Date.now() + timeoutMs;
    let last: unknown = null;
    while (Date.now() < until) {
      try {
        const v = await this.eval<T>(expression);
        if (v) return v;
      } catch (err) {
        last = err; // the page may be navigating
      }
      await sleep(150);
    }
    const shown = await this.visibleText().catch(() => "?");
    throw new Error(`${this.name}: timed out waiting for ${what}${last instanceof Error ? ` (${last.message})` : ""}. Page says: ${shown.slice(0, 600)}`);
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url: "about:blank" });
    await this.waitFor("location.href === 'about:blank' && document.readyState === 'complete'", "about:blank");
    const r = await this.send("Page.navigate", { url });
    if (r.errorText) throw new Error(`${this.name}: navigation failed: ${r.errorText}`);
    await this.waitFor(`document.readyState === 'complete' && location.pathname === ${JSON.stringify(new URL(url).pathname)}`, `load of ${new URL(url).pathname}`);
  }

  visibleText(): Promise<string> {
    return this.eval<string>("(document.getElementById('app') || document.body).innerText.replace(/\\s+/g, ' ').trim()");
  }

  /**
   * Tap an element like a finger would: scroll it into view, check nothing covers its centre, then a real
   * pointer press and release at that point. `selector` is a CSS selector or {text} for a button by its label.
   */
  async tap(target: string | { button: string; within?: string }): Promise<void> {
    const find =
      typeof target === "string"
        ? `document.querySelector(${JSON.stringify(target)})`
        : `[...document.querySelectorAll(${JSON.stringify(`${target.within ?? ""} button`.trim())})].find((b) => b.textContent.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(target.button)})`;
    const label = typeof target === "string" ? target : `button "${target.button}"`;
    // scroll it to the centre, then wait until it stops moving (a smooth scroll the page started may still run)
    const box = await this.eval<{ x: number; y: number; ok: boolean; disabled: boolean } | null>(`(async () => {
      const el = ${find};
      if (!el) return null;
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
      // on another tab: go there first, as a person would (a click, like every other tab press)
      const panel = el.closest('[data-panel]');
      if (panel && !panel.getClientRects().length) {
        const t = document.querySelector('.tabs [data-tab="' + panel.dataset.panel + '"]');
        if (t) { t.click(); await frame(); }
      }
      let last = '';
      for (let i = 0; i < 40; i++) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        await frame();
        await frame();
        const r = el.getBoundingClientRect();
        const now = r.left + ',' + r.top;
        if (now === last) break;
        last = now;
      }
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const at = document.elementFromPoint(x, y);
      return { x, y, ok: !!at && (at === el || el.contains(at)), disabled: !!el.disabled };
    })()`);
    if (!box) throw new Error(`${this.name}: no ${label} on the page. Page says: ${(await this.visibleText()).slice(0, 400)}`);
    if (box.disabled) throw new Error(`${this.name}: ${label} is disabled`);
    if (!box.ok) throw new Error(`${this.name}: ${label} is covered by something else at its centre`);
    for (const type of ["touchStart", "touchEnd"] as const) {
      await this.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchStart" ? [{ x: box.x, y: box.y }] : [] });
    }
  }

  /** Type into an input like a keyboard would (replaces what is there). */
  async type(selector: string, text: string): Promise<void> {
    const ok = await this.eval<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; const panel = el.closest('[data-panel]'); if (panel && !panel.getClientRects().length) { const t = document.querySelector('.tabs [data-tab="' + panel.dataset.panel + '"]'); if (t) t.click(); } el.focus(); el.select && el.select(); return true; })()`);
    if (!ok) throw new Error(`${this.name}: no ${selector} to type into`);
    await this.send("Input.insertText", { text });
  }

  async screenshot(path: string): Promise<void> {
    const r = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(path, Buffer.from(r.data, "base64"));
  }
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
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  proc.stderr!.on("data", () => {}); // drain
  const r = await waitHttp(`http://127.0.0.1:${port}/json/version`, 20_000);
  const info = (await r.json()) as { webSocketDebuggerUrl: string; Browser: string };
  const cdp = await Cdp.connect(info.webSocketDebuggerUrl);
  return { proc, cdp, version: info.Browser };
}

// ---------------------------------------------------------------- MCP

interface ToolResult {
  text: string;
  data: Json;
  isError: boolean;
}

async function mcp(link: string): Promise<Client> {
  const client = new Client({ name: "chit-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(link)));
  return client;
}

async function tool(client: Client, name: string, args: Json = {}): Promise<ToolResult> {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text?: string }>; structuredContent?: unknown; isError?: boolean };
  return { text: res.content.map((c) => c.text ?? "").join("\n"), data: res.structuredContent, isError: res.isError === true };
}

async function ok(client: Client, name: string, args: Json = {}): Promise<ToolResult> {
  const r = await tool(client, name, args);
  must(!r.isError, `${name} failed`, r.text);
  return r;
}

/** Preview (must write nothing), then the same call confirmed. */
async function write(client: Client, name: string, args: Json): Promise<{ preview: ToolResult; done: ToolResult }> {
  const head0 = (await ok(client, "chit_group")).data.head_seq;
  const preview = await ok(client, name, { ...args });
  must(preview.data?.status === "preview", `${name} preview`, preview.text);
  must(/PREVIEW/.test(preview.text), `${name} preview text says PREVIEW`, preview.text);
  const head1 = (await ok(client, "chit_group")).data.head_seq;
  must(head0 === head1, `${name} preview wrote nothing`, { head0, head1 });
  const token = preview.data?.confirm_token;
  const done = await ok(client, name, { ...args, ...(typeof token === "string" ? { confirm_token: token } : {}), confirmed: true });
  must(done.data?.status === "recorded", `${name} confirmed`, done.text);
  return { preview, done };
}

/** A raw MCP initialize on a connector link: the HTTP status. */
async function mcpStatus(link: string): Promise<{ status: number; body: string }> {
  const r = await fetch(link, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chit-e2e", version: "1" } } }),
  });
  return { status: r.status, body: await r.text() };
}

/** Net rows as {name: minor} for comparing with the page. */
function netMap(rows: Array<{ name: string; amount: number }>): Record<string, number> {
  return Object.fromEntries(rows.map((r) => [r.name, r.amount]));
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function sessionShort(link: string): Promise<string> {
  const seed = unb64(link.slice(link.lastIndexOf("/") + 1));
  return b64(await ed25519PublicKey(seed)).slice(0, 8);
}

// ---------------------------------------------------------------- page readers (the dashboard's DOM)

const PAGE_HELPERS = `
  const amt = (t) => { const s = (t || '').trim(); const neg = /^[\\u2212-]/.test(s); const n = Number(s.replace(/[^0-9]/g, '')); return neg ? -n : n; };
  const showTab = (el) => { const p = el && el.closest('[data-panel]'); if (p && !p.getClientRects().length) { const t = document.querySelector('.tabs [data-tab="' + p.dataset.panel + '"]'); if (t) t.click(); } return el; };
  const secBy = (title) => showTab([...document.querySelectorAll('section.sec')].find((s) => { const h = s.querySelector(':scope > h2, :scope > h3'); return h && h.firstChild && h.firstChild.textContent.trim() === title; }));
  // one currency as the page shows it: the tile's currency, everyone's net from "Everyone's balances" (read even
  // while that fold is closed), the "Settle up" pills by their full names (data-name: the pill itself says "you")
  const card = (s, cur) => ({
    cur,
    net: Object.fromEntries([...s.querySelectorAll('ul.people > li.person')].flatMap((p) => { const v = p.querySelector('li.net[data-cur="' + cur + '"] .amt'); return v ? [[p.querySelector('.nm').textContent.trim(), amt(v.textContent)]] : []; })),
    transfers: [...document.querySelectorAll('ul.transfers > li.transfer[data-cur="' + cur + '"]')].map((li) => { const b = li.querySelectorAll('.t-text > b'); return { from: b[0].dataset.name, to: b[1].dataset.name, amount: amt(li.querySelector(':scope > .amt').textContent) }; }),
  });
`;

interface PageCard {
  cur: string;
  net: Record<string, number>;
  transfers: Array<{ from: string; to: string; amount: number }>;
}

function readBalances(p: Phone): Promise<PageCard[] | null> {
  return p.eval(`(() => { ${PAGE_HELPERS} const s = secBy('Balances'); return s ? [...s.querySelectorAll('.tiles > .tile[data-cur]')].map((t) => card(s, t.dataset.cur)) : null; })()`);
}

/** "Show everything in <cur>": the one converted card (Balances then shows that currency first, then cash left over). */
function readConverted(p: Phone): Promise<PageCard | null> {
  return p.eval(`(() => { ${PAGE_HELPERS} const s = secBy('Balances'); const sel = document.getElementById('show-in'); const cur = sel && sel.dataset.value; return s && cur && s.querySelector('.tile[data-cur="' + cur + '"]') ? card(s, cur) : null; })()`);
}

/** chit_balances' per-currency data in the same shape as the page. */
function serverCards(data: Json): PageCard[] {
  return data.currencies.map((c: Json) => ({
    cur: c.currency,
    net: netMap(c.net),
    transfers: c.transfers.map((t: Json) => ({ from: t.from_name, to: t.to_name, amount: t.amount })),
  }));
}

/** Wait until the dashboard finished loading and checking (a badge is shown, no spinner). */
/** The page settles in one currency by default; the checks below compare each currency with chit_balances, so the
 * "Each currency" chip is tapped once the page is ready. auto = the currency the page had picked by itself. */
function dashboardReady(p: Phone): Promise<{ ok: boolean; badge: string; banners: string[]; auto: string }> {
  return p.waitFor(
    `(() => {
      const badge = document.querySelector('.badge');
      if (!badge || document.querySelector('#app > .loading')) return null;
      const box = document.getElementById('show-in');
      const auto = box ? box.dataset.value : '';
      const asPaid = box && box.querySelector('[data-cur=""]');
      if (asPaid && auto) asPaid.click();
      return { auto, ok: badge.classList.contains('ok'), badge: badge.innerText.replace(/\\s+/g, ' ').trim(), banners: [...document.querySelectorAll('.banner.bad')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()) };
    })()`,
    "the dashboard to finish checking",
    30_000,
  );
}

const SHOTS = process.env.E2E_SHOTS || "";
let shotN = 0;
/** Extra full-page screenshots + page text for a human to review the screens (only with E2E_SHOTS=<folder>). */
async function reviewShot(p: Phone, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const h = await p.eval<number>("Math.min(document.documentElement.scrollHeight, 12000)");
  const r = await p.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: PHONE.width, height: h, scale: 1 } });
  const n = String(++shotN).padStart(2, "0");
  writeFileSync(join(SHOTS, `${n}-${name}.png`), Buffer.from(r.data, "base64"));
  writeFileSync(join(SHOTS, `${n}-${name}.txt`), await p.eval<string>("document.body.innerText"));
}

/** The text of the first status error under a button in `scope`, or the value of `found`, whichever shows first. */
function errorOr(scope: string, found: string): string {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(scope)}) || document;
    const e = root.querySelector('.status.error');
    if (e && e.textContent.trim()) return 'ERROR: ' + e.textContent.trim();
    return ${found};
  })()`;
}

const hasButton = (label: string) => `[...document.querySelectorAll('button')].some((b) => b.textContent.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(label)})`;

/** Every MCP result carries the two check codes: head.fingerprint, group.fingerprint, and the closing text line. */
function checkCodes(r: ToolResult, what: string): { ledger: string; group: string } {
  const head = r.data?.head;
  const group = r.data?.group;
  const ledger = typeof head?.fingerprint === "string" ? head.fingerprint : "";
  const gfp = typeof group?.fingerprint === "string" ? group.fingerprint : "";
  check(/^#\d+ · [A-Z0-9]{4}-[A-Z0-9]{4}$/.test(ledger), `${what}: head.fingerprint looks like "#47 · K7Q2-M9XA"`, head);
  check(/^G·[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(gfp), `${what}: group.fingerprint looks like "G·A1B2-C3D4"`, group);
  if (typeof head?.seq === "number" && typeof head?.hash === "string") {
    check(ledger === ledgerFingerprint(head.seq, head.hash), `${what}: head.fingerprint = ledgerFingerprint(head.seq, head.hash) worked out here`, { ledger, mine: ledgerFingerprint(head.seq, head.hash) });
  }
  const last = r.text.trim().split("\n").pop() ?? "";
  check(last === `Record ${ledger} · Group ${gfp}`, `${what}: the text ends with "Record ${ledger} · Group ${gfp}"`, last);
  return { ledger, group: gfp };
}

/** The two check codes, one tap under the verified badge (waits until the group code is worked out). textContent:
 *  the badge may be folded shut, and a closed fold has no rendered text. */
function pageCodes(p: Phone): Promise<{ ledger: string; group: string; text: string }> {
  return p.waitFor(
    `(() => {
      const l = document.querySelector('.fp-ledger'), g = document.querySelector('.fp-group');
      if (!l || !g || g.textContent.trim() === '…') return null;
      return { ledger: l.textContent.trim(), group: g.textContent.trim(), text: l.closest('.card').textContent.replace(/\\s+/g, ' ') };
    })()`,
    "the record and group check codes on the dashboard",
  );
}

/** The quiet mark at the foot of a history slip: "confirmed" or "via link" (textContent: CSS upper-cases it). */
function markOf(p: Phone, seq: number): Promise<string | null> {
  return p.eval(`document.getElementById('e${seq}')?.querySelector('.foot .mark')?.textContent.trim() ?? null`);
}

function secText(p: Phone, title: string, inner = true): Promise<string> {
  return p.eval(`(() => { ${PAGE_HELPERS} const s = secBy(${JSON.stringify(title)}); return s ? s.${inner ? "innerText" : "textContent"}.replace(/\\s+/g, ' ') : ''; })()`);
}

/** Ana's dashboard "Invite someone": type the name, tap Invite (one passkey signature), read the join link. */
async function dashInvite(p: Phone, name: string): Promise<string> {
  await p.type("#invite-name", name);
  await p.tap({ button: "Invite", within: ".sec" });
  const link = await p.waitFor<string>(
    `(() => {
      ${PAGE_HELPERS}
      const s = secBy('Invite someone');
      if (!s) return null;
      const e = s.querySelector('.status.error');
      if (e && e.textContent.trim()) return 'ERROR: ' + e.textContent.trim();
      const panel = [...s.querySelectorAll('.panel.secret')].find((x) => x.querySelector('.panel-title').textContent.trim() === ${JSON.stringify(`Join link for ${name}`)});
      return panel ? panel.querySelector('.linkbox').textContent.trim() : null;
    })()`,
    `the join link for ${name} from the dashboard's Invite`,
    30_000,
  );
  must(!link.startsWith("ERROR"), `inviting ${name} from the dashboard worked`, link);
  return link;
}

/** Mark the button `label` in member `name`'s row under Members with data-e2e=`tag`. */
function markMemberButton(p: Phone, name: string, label: string, tag: string): Promise<boolean> {
  return p.eval<boolean>(`(() => {
    const li = [...document.querySelectorAll('ul.members > li.member')].find((l) => l.querySelector('.m-name')?.firstChild?.textContent === ${JSON.stringify(name)});
    const b = li && [...li.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
    if (!b) return false;
    b.setAttribute('data-e2e', ${JSON.stringify(tag)});
    return true;
  })()`);
}

// ---------------------------------------------------------------- the flow

interface Ctx {
  origin: string;
  env: ServerEnv;
  cdp: Cdp;
  phones: Phone[];
  clients: Client[];
  server: ChildProcess | null;
}

async function openPhone(ctx: Ctx, name: string): Promise<Phone> {
  const p = await Phone.open(ctx.cdp, name);
  ctx.phones.push(p);
  return p;
}

async function connect(ctx: Ctx, link: string): Promise<Client> {
  const c = await mcp(link);
  ctx.clients.push(c);
  return c;
}

async function flow(ctx: Ctx): Promise<void> {
  const { origin, env } = ctx;

  // ------------------------------------------------------------ a. create
  const ana = await openPhone(ctx, "Ana");
  const a = await step('a. Ana opens /new, names "Test trip" and herself, taps Create group: passkey made, genesis signed', async () => {
    await ana.goto(`${origin}/new#${env.createKey}`);
    await ana.waitFor("document.querySelector('#g-name') && document.querySelector('#me-name')", "the create form");
    const problem = await ana.eval<string | null>("document.querySelector('.banner.bad')?.innerText ?? null");
    must(!problem, "no 'passkeys can't work here' banner on /new", problem);
    await reviewShot(ana, "create-form");
    // MAIN_CURRENCY_WRITES on: the optional main currency is offered; the first time on this phone it is empty (no guess)
    const cur0 = await ana.waitFor<Json>("(() => { const i = document.getElementById('g-cur'); return i && !i.closest('.field').hidden ? { value: i.value } : null; })()", "the optional 'Main currency' field");
    check(cur0.value === "", "first time on this phone: 'Main currency' starts empty (never guessed)", cur0);
    await ana.type("#g-name", "Test trip");
    await ana.type("#me-name", "Ana");
    await ana.tap({ button: "Create group" });
    const link = await ana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "the connector link after Create group", 30_000);
    must(!link.startsWith("ERROR"), "creating the group worked", link);
    must(new RegExp(`^${origin}/mcp/[A-Za-z0-9_-]{43}$`).test(link), "the connector link is <origin>/mcp/<43-char seed>", link);
    const dash = await ana.eval<string>("location.href");
    const m = new RegExp(`^${origin}/g/([A-Za-z0-9_-]{16,32})#([A-Za-z0-9_-]{16,128})$`).exec(dash);
    must(m, "the page moved to the dashboard URL /g/<group>#<view key>", dash);
    const r = await dashboardReady(ana);
    check(r.ok && /^VERIFIED 1 record\b/i.test(r.badge), "the new dashboard shows the verified badge with 1 record", r.badge);
    const pk = await ana.passkeys();
    check(pk.count === 1, "exactly one passkey was made on Ana's phone", pk);
    check(pk.signCount >= 1, "the passkey signed (signCount >= 1)", pk);
    const welcome = await ana.eval<string>("document.querySelector('.welcome')?.innerText.replace(/\\s+/g, ' ') ?? ''");
    check(/Welcome, Ana/.test(welcome), "the welcome panel greets Ana", welcome.slice(0, 200));
    check(/Invite someone/.test(welcome) && /this page/.test(welcome) && /Claude can't/.test(welcome), "the welcome panel says to invite people further down this page (Claude can't)", welcome.slice(0, 300));
    check(/Share → Add to Home Screen/.test(welcome) && /Android: ⋮ → Add to Home screen/.test(welcome), "the home screen tip gives the iPhone and the Android wording", welcome);
    await reviewShot(ana, "after-create");
    line("INFO", `   connector link ${origin}/mcp/<seed> · dashboard ${origin}/g/${m[1]}#<view key> · passkeys ${pk.count}, signatures ${pk.signCount}`);
    // what making a group costs on the authenticator (one passkey made, the genesis signed): step q compares with it
    return { link, dash, group: m[1]!, viewKey: m[2]!, createSigns: pk.signCount };
  });

  // ------------------------------------------------------------ b. invites: only on the dashboard, with the passkey
  const anaMcp = await connect(ctx, a.link);
  const b = await step("b. Ana invites Ben and Cy on the dashboard (passkey); chit_invite only explains; ' ben ' again is refused", async () => {
    const g = await ok(anaMcp, "chit_group");
    check(g.data.name === "Test trip" && g.data.me?.name === "Ana" && g.data.me?.admin === true, "chit_group: Test trip, me = Ana (admin)", g.data);
    check(g.data.dashboard_link === a.dash, "chit_group's dashboard link is the page's", { server: g.data.dashboard_link === a.dash });
    checkCodes(g, "chit_group");
    const explain = await ok(anaMcp, "chit_invite", { name: "Ben" });
    check(explain.data?.status === "info" && /passkey/.test(explain.text) && explain.text.includes(a.dash), "chit_invite writes nothing: it explains the passkey and links the dashboard", explain.text);
    const g1 = await ok(anaMcp, "chit_group");
    check(g1.data.head_seq === g.data.head_seq, "chit_invite wrote nothing", { before: g.data.head_seq, after: g1.data.head_seq });

    const before = await ana.passkeys();
    const benJoin = await dashInvite(ana, "Ben");
    const cyJoin = await dashInvite(ana, "Cy");
    const share = await ana.eval<string[]>(`(() => { ${PAGE_HELPERS} const p = [...(secBy('Invite someone')?.querySelectorAll('.panel.secret') ?? [])].find((x) => x.querySelector('.panel-title').textContent.trim() === 'Join link for Ben'); return p ? [...p.querySelectorAll('button')].map((b) => b.textContent.trim()) : []; })()`);
    check(share.includes("Copy link") && share.includes("Share"), "a join link has Copy link and Share", share);
    const after = await ana.passkeys();
    check(after.signCount >= before.signCount + 2, "Ana's passkey signed both invites", { before, after });
    const re = (m: string) => new RegExp(`^${origin}/join/${a.group}#${a.viewKey}\\.${m}\\.[A-Za-z0-9_-]{43}$`);
    must(re("m2").test(benJoin), "Ben's join link shape (m2)", benJoin.replace(/#.*/, "#..."));
    must(re("m3").test(cyJoin), "Cy's join link shape (m3)", cyJoin.replace(/#.*/, "#..."));

    await ana.type("#invite-name", " ben ");
    await ana.tap({ button: "Invite", within: ".sec" });
    const err = await ana.waitFor<string>(
      `(() => { ${PAGE_HELPERS} const s = secBy('Invite someone'); const e = s && s.querySelector('.status.error'); return (e && e.textContent.trim()) || null; })()`,
      "the 'already invited' error",
    );
    check(/Ben is already invited/.test(err) && /New join link/.test(err), "inviting ' ben ' again is refused (trimmed, ASCII case-insensitive) and points at New join link", err);
    const g2 = await ok(anaMcp, "chit_group");
    const who = g2.data.members.map((m: Json) => `${m.id}:${m.name}:${m.joined ? "joined" : "invited"}`).join(", ");
    check(who === "m1:Ana:joined, m2:Ben:invited, m3:Cy:invited", "chit_group sees the dashboard's invites", who);
    const codes = checkCodes(g2, "chit_group after the invites");
    const page = await pageCodes(ana);
    check(page.ledger === codes.ledger && page.group === codes.group, "the dashboard's record and group check codes = the ones the MCP result prints", { page, mcp: codes });
    check(!/fingerprint/i.test(await ana.visibleText()), "the dashboard never says 'fingerprint' (the codes are 'check codes')");
    await reviewShot(ana, "invited");
    return { benJoin, cyJoin };
  });

  // ------------------------------------------------------------ c. Ben joins
  const ben = await openPhone(ctx, "Ben");
  const c = await step("c. Ben opens his join link in his own browser, taps Join: passkey made, join signed, connector link shown", async () => {
    await ben.goto(b.benJoin);
    await ben.waitFor(hasButton("Join"), "the Join button");
    const joinAs = await ben.eval<string>("document.querySelector('.join-as')?.innerText ?? ''");
    check(/You join as Ben/.test(joinAs), "the page says 'You join as Ben.'", joinAs);
    const badge = await ben.eval<string>("document.querySelector('.badge')?.innerText.replace(/\\s+/g, ' ') ?? ''");
    check(/Invite checked on this phone/.test(badge) && /Signed by Ana/.test(badge), "the invite is checked on the phone, signed by Ana", badge);
    const already = await ben.eval<string>("document.querySelector('.join-as + .muted')?.innerText ?? ''");
    check(already === "Already in: Ana", "'Already in' lists only people who joined (Ana; not Cy, who is only invited)", already);
    const invite = await ben.eval<Json>(`({ from: document.querySelector('.invite-from')?.innerText ?? '', name: document.querySelector('h1.invite-name')?.innerText ?? '', steps: [...document.querySelectorAll('.join-steps li')].map((l) => l.innerText.replace(/\\s+/g, ' ').trim()), quiet: document.querySelector('.join-quiet')?.innerText ?? '', primaries: document.querySelectorAll('#app .btn.primary').length })`);
    check(invite.from === "Ana invited you to" && invite.name === "Test trip", "the join page names the group and who invited (Ana)", invite);
    check(invite.steps.length === 3 && /^1 Tap once to make a passkey on this phone\.$/.test(invite.steps[0]) && /^3 Add expenses here, or by talking to your assistant\.$/.test(invite.steps[2]), "three short lines say what happens", invite.steps);
    check(/^No account, no email\./.test(invite.quiet) && invite.primaries === 1, "one quiet 'No account, no email' line; ONE primary button", invite);
    await reviewShot(ben, "join");
    await ben.tap({ button: "Join" });
    const link = await ben.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Ben's connector link after Join", 30_000);
    must(!link.startsWith("ERROR"), "joining worked", link);
    must(new RegExp(`^${origin}/mcp/[A-Za-z0-9_-]{43}$`).test(link), "Ben's connector link shape", link);
    check(link !== a.link, "Ben's link differs from Ana's");
    const pk = await ben.passkeys();
    check(pk.count === 1 && pk.signCount >= 1, "one passkey made and used on Ben's phone", pk);
    const r = await dashboardReady(ben);
    check(r.ok, "Ben's dashboard after joining is verified", r.badge);
    // the welcome: "Add your first expense" first; the assistant is a second, optional card; docs/screens/welcome.png
    const wl = await ben.eval<Json>(`(() => { const w = document.querySelector('.welcome'); const t = w?.querySelector('.talk'); return { first: w?.querySelector('button')?.textContent.trim() ?? '', talk: t ? t.innerText.replace(/\\s+/g, ' ') : '', order: !!t && !!w.querySelector('.first-add') && !!(w.querySelector('.first-add').compareDocumentPosition(t) & 4) }; })()`);
    check(wl.first === "Add your first expense" && wl.order, "the welcome offers 'Add your first expense' first, the assistant after it", wl);
    check(/Log by talking/.test(wl.talk) && /optional/.test(wl.talk) && /your assistant \(Claude, ChatGPT, …\)/.test(wl.talk) && /Add custom connector/.test(wl.talk) && /what do I owe\?/.test(wl.talk) && /anyone with this link can add entries as you/.test(wl.talk), "'Log by talking (optional)': any assistant, Claude's steps as the example, a first thing to say, the link is secret", wl.talk.slice(0, 400));
    mkdirSync(SCREENS, { recursive: true });
    await ben.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await ben.eval("(() => { const w = document.querySelector('.welcome'); window.scrollTo(0, w.getBoundingClientRect().top + window.scrollY - 12); return true; })()");
    await sleep(400);
    await ben.screenshot(join(SCREENS, "welcome.png"));
    if (SHOTS) {
      await ben.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
      await sleep(300);
      await ben.screenshot(join(SHOTS, "welcome-dark.png"));
      await ben.eval("window.scrollTo(0, 0)");
      await sleep(200);
      await ben.screenshot(join(SHOTS, "welcome-top-dark.png"));
      await ben.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await sleep(200);
      await ben.screenshot(join(SHOTS, "welcome-top-light.png"));
    }
    await ben.send("Emulation.setEmulatedMedia", { features: [] });
    await ben.tap({ button: "Add your first expense" });
    const opened = await ben.waitFor<Json>(`(() => { const f = document.querySelector('.add-card'); return f && f.open ? { tab: document.querySelector('.tabs [aria-selected="true"]')?.dataset.tab, focus: document.activeElement?.id } : null; })()`, "the add form to open from 'Add your first expense'");
    check(opened.tab === "money" && opened.focus === "add-desc", "'Add your first expense' opens the add form, cursor in 'What was it?'", opened);
    await ben.eval("(() => { document.querySelector('.add-card').open = false; window.scrollTo(0, 0); return true; })()");
    await reviewShot(ben, "after-join");
    const benMcp = await connect(ctx, link);
    const g = await ok(benMcp, "chit_group");
    check(g.data.me?.id === "m2" && g.data.me?.name === "Ben" && g.data.me?.admin === false, "chit_group via Ben's link: me = Ben (m2)", g.data.me);
    const cy = g.data.members.find((m: Json) => m.name === "Cy");
    check(cy && cy.joined === false, "Cy shows as invited, not joined", cy);
    const used = await (async () => {
      const again = await openPhone(ctx, "Ben-again");
      await again.goto(b.benJoin);
      return again.waitFor<string>("document.querySelector('.message h1')?.textContent || null", "the 'already joined' message");
    })();
    check(/Ben has already joined/.test(used), "opening Ben's join link again (another browser) says it was used", used);
    return { link, benMcp };
  });

  await stepD(ctx, { ana, ben, a, b, c, anaMcp });
}

interface Seen {
  ana: Phone;
  ben: Phone;
  a: { link: string; dash: string; group: string; viewKey: string; createSigns: number };
  b: { benJoin: string; cyJoin: string };
  c: { link: string; benMcp: Client };
  anaMcp: Client;
}

// What the balances must be after step d, worked out by hand (minor units).
//   dinner 140,000 ARS paid by Ana: Ana 20,655.74, Ben 59,672.13, Cy 59,672.13; taxi (amended) 13,500 ARS paid by Ben,
//   4,500 each; payment Ben -> Ana 50 USD; imported: hostel 90 USD paid by Ana (30 each), bus 45,000 ARS paid by Cy
//   for Ben and Cy, payment Cy -> Ana 20 USD. EUR: only the dinner has a rate (charged 56.00 EUR).
const EXPECT = {
  party: [
    { cur: "ARS", net: { Ana: 11484426, "Ben + Cy": -11484426 } },
    { cur: "USD", net: { Ana: -1000, "Ben + Cy": 1000 } },
  ],
  perPerson: [
    { cur: "ARS", net: { Ana: 11484426, Ben: -7317213, Cy: -4167213 } },
    { cur: "USD", net: { Ana: -1000, Ben: 2000, Cy: -1000 } },
  ],
  eurParty: { Ana: 4774, "Ben + Cy": -4774 },
  eurPerPerson: { Ana: 4774, Ben: -2387, Cy: -2387 },
};

function netsOf(data: Json): Array<{ cur: string; net: Record<string, number> }> {
  return data.currencies.map((c: Json) => ({ cur: c.currency, net: netMap(c.net) }));
}

async function stepD(ctx: Ctx, s: Seen): Promise<void> {
  const { anaMcp } = s;
  const benMcp = s.c.benMcp;

  // ------------------------------------------------------------ d. writes over MCP
  const d = await step("d. Claude (Ana, Ben) writes cash, itemised dinner on cash, note (chit_note), taxi, payment, duplicate+void, amendment, import, hotel stay, groceries; balances + history; check codes on results", async () => {
    const cash = await write(anaMcp, "chit_cash", { currency: "ARS", amount: "1000000", cost_currency: "EUR", cost: "400", source: "ATM, fee included" });
    check(cash.preview.data.rate === "0.0004", "cash: 0.0004 EUR per ARS", cash.preview.data.rate);
    const cashSeq: number = cash.done.data.seq;

    const dinnerArgs = {
      desc: "Dinner",
      currency: "ARS",
      total: "140000",
      paid_by: "Ana",
      items: [
        { label: "Empanadas", amount: "18000", for: ["Ana"] },
        { label: "Rest of the bill", amount: "104000", for: ["Ben", "Cy"] },
      ],
      fx: [{ cash_from: "auto" }],
    };
    const dinner = await write(anaMcp, "chit_add_expense", dinnerArgs);
    const shares = { Ana: 2065574, Ben: 5967213, Cy: 5967213 };
    check(same(netMap(dinner.preview.data.owed), shares), "dinner preview shares 20,655.74 / 59,672.13 / 59,672.13", dinner.preview.data.owed);
    check(same(netMap(dinner.done.data.entry.owed), shares), "dinner saved with the same shares", dinner.done.data.entry.owed);
    const fx = dinner.done.data.entry.fx?.[0];
    check(fx && fx.to === "EUR" && fx.charged === 5600 && fx.lots?.[0]?.seq === cashSeq, "dinner priced from Ana's cash: charged 56.00 EUR", fx);
    check(/56\.00 EUR/.test(dinner.preview.text), "the dinner preview shows 56.00 EUR", dinner.preview.text);
    check(/860,000\.00 ARS/.test(dinner.done.text), "the dinner result says 860,000.00 ARS left in the cash", dinner.done.text);
    const dinnerSeq: number = dinner.done.data.seq;

    const note = await write(anaMcp, "chit_note", { text: "Ben and Cy count as one", together: [["Ben", "Cy"]] });
    check(same(note.done.data.parties?.map((p: Json) => p.members), [["m2", "m3"]]), "note: Ben + Cy count as one party", note.done.data.parties);
    checkCodes(note.done, "chit_note (recorded)");
    checkCodes(note.preview, "chit_note (preview)");

    const taxiArgs = { desc: "Taxi", currency: "ARS", total: "12000", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"] };
    const taxi = await write(benMcp, "chit_add_expense", taxiArgs);
    check(same(netMap(taxi.done.data.entry.owed), { Ana: 400000, Ben: 400000, Cy: 400000 }), "taxi split 4,000 each (Cy not joined is fine)", taxi.done.data.entry.owed);
    check(taxi.done.data.entry.actor === "m2", "the taxi is logged by Ben", taxi.done.data.entry.actor);
    const taxiSeq: number = taxi.done.data.seq;

    const payArgs = { to: "Ana", currency: "USD", amount: "50" };
    const pay = await write(benMcp, "chit_record_payment", payArgs);
    check(pay.done.data.entry.from === "m2" && pay.done.data.entry.to === "m1" && pay.done.data.entry.amount === 5000, "payment Ben -> Ana 50.00 USD", pay.done.data.entry);
    const paySeq: number = pay.done.data.seq;

    const refused = await tool(benMcp, "chit_record_payment", { ...payArgs, confirmed: true });
    check(
      !refused.isError && refused.data?.status === "already_saved" && refused.data?.seq === paySeq && /^Already saved as #/.test(refused.text),
      "the duplicate guard answers 'already saved' for the same payment and writes nothing",
      refused.text,
    );
    const dupPreview = await ok(benMcp, "chit_record_payment", payArgs);
    check(dupPreview.data.duplicate_of === paySeq && /WARNING/.test(dupPreview.text), "the preview warns it is a duplicate", dupPreview.text);
    const dupToken = dupPreview.data?.confirm_token;
    const dup = await ok(benMcp, "chit_record_payment", { ...payArgs, allow_duplicate: true, ...(typeof dupToken === "string" ? { confirm_token: dupToken } : {}), confirmed: true });
    const dupSeq: number = dup.data.seq;
    const voided = await write(benMcp, "chit_void", { seq: dupSeq, reason: "logged twice" });
    check(voided.done.data.entry?.voided?.reason === "logged twice", "the duplicate is voided with its reason", voided.done.data.entry?.voided);

    const amend = await write(benMcp, "chit_add_expense", { ...taxiArgs, total: "13500", note: "the meter said 13,500", replaces: taxiSeq });
    const amendSeq: number = amend.done.data.seq;
    check(same(netMap(amend.done.data.entry.owed), { Ana: 450000, Ben: 450000, Cy: 450000 }), "amended taxi 4,500 each", amend.done.data.entry.owed);

    let importSeqs: number[] = [];
    const tools = await anaMcp.listTools();
    if (tools.tools.some((t) => t.name === "chit_import")) {
      const imp = await write(anaMcp, "chit_import", {
        source: "Old app",
        entries: [
          { type: "expense", desc: "Hostel", currency: "USD", total: "90", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"], date: "2026-12-01" },
          { type: "expense", desc: "Bus tickets", currency: "ARS", total: "45000", paid_by: "Cy", split_equally: ["Ben", "Cy"], date: "2026-12-02" },
          { type: "payment", from: "Cy", to: "Ana", currency: "USD", amount: "20", date: "2026-12-03" },
        ],
      });
      check(imp.preview.data.count === 3 && /balances after the import/i.test(imp.preview.text), "import preview: 3 entries and the balances they produce", imp.preview.text);
      check(imp.done.data.count === 3, "import wrote 3 entries", imp.done.data);
      importSeqs = [imp.done.data.first_seq, imp.done.data.first_seq + 1, imp.done.data.last_seq];
    } else {
      line("SKIP", "   chit_import is not there yet");
    }

    const bal = await ok(anaMcp, "chit_balances");
    const per = await ok(anaMcp, "chit_balances", { together: [] });
    const eur = await ok(anaMcp, "chit_balances", { in_currency: "EUR" });
    const eurPer = await ok(anaMcp, "chit_balances", { in_currency: "EUR", together: [] });
    const flat = await ok(anaMcp, "chit_balances", { simplify: false });
    if (importSeqs.length) {
      check(same(netsOf(bal.data), EXPECT.party), "chit_balances (Ben + Cy as one) = the hand-worked numbers", netsOf(bal.data));
      check(same(netsOf(per.data), EXPECT.perPerson), "chit_balances per person = the hand-worked numbers", netsOf(per.data));
      check(same(netMap(eur.data.converted.net), EXPECT.eurParty), "chit_balances in EUR (parties) = Ana +47.74, Ben + Cy -47.74", eur.data.converted.net);
      check(same(netMap(eurPer.data.converted.net), EXPECT.eurPerPerson), "chit_balances in EUR per person = +47.74 / -23.87 / -23.87", eurPer.data.converted.net);
    }
    const ars = bal.data.currencies.find((x: Json) => x.currency === "ARS");
    check(ars?.transfers?.length === 1 && ars.transfers[0].from_name === "Ben + Cy" && ars.transfers[0].to_name === "Ana", "simplify: Ben + Cy pay Ana in ARS", ars?.transfers);
    check(/Ben \+ Cy/.test(bal.text) && /count as one/.test(bal.text), "the balances text says Ben + Cy count as one", bal.text);
    check(flat.data.currencies.every((x: Json) => x.transfers.length === 0), "simplify: false gives no transfers", flat.data.currencies);
    check(Object.keys(eur.data.converted.unconverted ?? {}).sort().join() === "ARS,USD", "EUR view lists ARS and USD entries as not converted", eur.data.converted.unconverted);
    check(same(netsOf((await ok(benMcp, "chit_balances")).data), netsOf(bal.data)), "Ben's Claude sees the same balances");

    const hist = await ok(anaMcp, "chit_history", { limit: 50 });
    const bySeq = (n: number) => hist.data.entries.find((e: Json) => e.seq === n);
    check(bySeq(dupSeq)?.voided?.reason === "logged twice", "history: the duplicate is voided", bySeq(dupSeq)?.voided);
    check(bySeq(taxiSeq)?.voided?.replaced_by === amendSeq, "history: the first taxi is replaced by the amendment", bySeq(taxiSeq)?.voided);
    check(bySeq(amendSeq)?.replaces === taxiSeq && bySeq(amendSeq)?.actor_name === "Ben", "history: the amendment says what it replaces and who logged it", bySeq(amendSeq));
    check(bySeq(dinnerSeq)?.items?.length === 2, "history: the dinner keeps its items", bySeq(dinnerSeq)?.items);
    check(!!bySeq(cashSeq), "history: the cash source is listed", null);
    for (const n of importSeqs) check(bySeq(n)?.imported === "Old app", `history: #${n} is marked imported from "Old app"`, bySeq(n));

    // when, how long, what kind, where: a stay over three nights and groceries at a time of day (Cy not in either yet;
    // chit_amend adds her later). After the hand-worked checks, so they need no hand-worked numbers.
    const hotelArgs = { desc: "Hotel", currency: "USD", total: "300", paid_by: "Ana", split_equally: ["Ana", "Ben"], date: "2026-12-05", end_date: "2026-12-07", kind: "stay", place: "Hotel Salta" };
    const hotel = await write(anaMcp, "chit_add_expense", hotelArgs);
    const hotelSeq: number = hotel.done.data.seq;
    const grocArgs = { desc: "Groceries", currency: "ARS", total: "9000", paid_by: "Ben", split_equally: ["Ana", "Ben"], date: "2026-12-06", time: "18:30", kind: "groceries" };
    const groc = await write(benMcp, "chit_add_expense", grocArgs);
    const grocSeq: number = groc.done.data.seq;
    checkCodes(hotel.done, "chit_add_expense (recorded)");
    check(hotel.done.data.head?.seq === hotelSeq, "the recorded result's head is the new entry", hotel.done.data.head);

    const g = await ok(anaMcp, "chit_group");
    line("INFO", `   cash #${cashSeq}, dinner #${dinnerSeq}, taxi #${taxiSeq} -> #${amendSeq}, payment #${paySeq}, duplicate #${dupSeq} voided, imported #${importSeqs.join(", #")}, hotel #${hotelSeq}, groceries #${grocSeq}; head #${g.data.head_seq}`);
    return {
      cashSeq,
      dinnerSeq,
      taxiSeq,
      paySeq,
      dupSeq,
      amendSeq,
      importSeqs,
      hotelSeq,
      grocSeq,
      hotelArgs,
      grocArgs,
      bal: await ok(anaMcp, "chit_balances"),
      per: await ok(anaMcp, "chit_balances", { together: [] }),
      eur: await ok(anaMcp, "chit_balances", { in_currency: "EUR" }),
      head: g.data.head_seq as number,
    };
  });

  // ------------------------------------------------------------ e. the dashboard
  const { ana, ben, a } = s;
  await step("e. Ana's dashboard: badge, check codes = MCP's, 'who is in changed' strip, confirm strip, balances = chit_balances, notes, cash, dates/kind/place, void struck through", async () => {
    await ana.goto(a.dash);
    const r = await dashboardReady(ana);
    check(r.ok, "verified badge shown", r.badge);
    check(r.auto === "ARS", "Settle up starts in one currency (no main currency chosen, imports in two currencies: the one most entries are in, a tie to the newest entry's)", r.auto);
    check(new RegExp(`^VERIFIED ${d.head} records · checked on this phone`, "i").test(r.badge), `the badge counts ${d.head} signed records`, r.badge);
    check(r.banners.length === 0, "no red banner", r.banners);
    const tone = await ana.eval<Json>("(() => { const s = document.querySelector('.badge .stamp'); const cs = getComputedStyle(s); return { calm: s.classList.contains('calm'), color: cs.color, border: cs.borderTopColor }; })()");
    check(tone.calm && tone.color === "rgb(27, 52, 216)", "the SIGNED stamp is in the calm cobalt tone, not the pink warning one", tone);

    // the check codes: on the page = in every MCP result
    const g = await ok(anaMcp, "chit_group");
    const codes = checkCodes(g, "chit_group");
    const pc = await pageCodes(ana);
    check(pc.ledger === codes.ledger && pc.group === codes.group, "the dashboard's check codes = the MCP result's head.fingerprint and group.fingerprint", { page: pc, mcp: codes });
    // the codes sit one tap under the badge: tap it like a finger, the fold opens and shows them
    await ana.tap(".badge.ok > summary");
    const opened = await ana.waitFor<string>("document.querySelector('.badge.ok[open]')?.innerText.replace(/\\s+/g, ' ') || null", "the badge to open on a tap");
    check(opened.includes(`Record check code ${codes.ledger}`) && opened.includes(`Group check code ${codes.group}`), "one tap on the badge shows both check codes", opened);
    check(/Same on everyone's phone = same history/.test(pc.text) && /Changes only when someone joins or leaves/.test(pc.text), "each code says what it is in one line", pc.text);
    await ana.tap(".badge.ok > summary");
    await ana.waitFor("!document.querySelector('.badge.ok[open]')", "the badge to fold shut again");

    // Ben joined since this phone last looked: a calm strip says so (information, not an alarm), "Got it" puts it away
    const change = await ana.waitFor<string>("document.querySelector('.group-change')?.innerText.replace(/\\s+/g, ' ') || null", "the 'who is in the group changed' strip on Ana's phone");
    const benJoined = (g.data.membership_log as Json[]).find((x) => x.member === "m2" && x.what === "joined");
    check(benJoined && change.includes("Ben joined, invited by you (") && change.includes(`#${benJoined.seq}`), "the strip says 'Ben joined, invited by you (day) #N' (membershipLog)", change);
    check(!/Ben was invited|Cy was invited/.test(change), "Ana's own invites (made on this phone) are not in the strip", change);
    const tone0 = await ana.eval<Json>("(() => { const s = document.querySelector('.group-change'); return { info: s.classList.contains('info'), alarm: s.classList.contains('bad') || s.classList.contains('warn') }; })()");
    check(tone0.info && !tone0.alarm, "a join reads as information: the calm strip, not the red or yellow one", tone0);
    await ana.tap({ button: "Got it" });
    await ana.waitFor("!document.querySelector('.group-change')", "the strip to go after Got it");

    // the routine "look over what your assistant logged" strip
    const rec = await ok(anaMcp, "chit_record", { after_seq: 0, limit: 200 });
    const viaLink = (rec.data.events as Json[]).filter((e) => e.actor === "m1" && e.sig?.alg === "ed25519" && e.seq > 1).length;
    const calm = await ana.eval<Json>("(() => { const s = document.querySelector('.confirm-strip'); return s ? { text: s.innerText.replace(/\\s+/g, ' '), red: s.classList.contains('bad') } : null; })()");
    check(calm && calm.text.startsWith(`${viaLink} entries logged through your assistant since you last confirmed. Look them over, then Confirm.`) && !calm.red, `the calm strip: '${viaLink} entries logged through your assistant since you last confirmed'`, calm);
    check(rec.data.more === false && (rec.data.events as Json[]).length === d.head, "chit_record: the whole raw record in one page", { more: rec.data.more, n: rec.data.events.length });
    // the dashboard reads the record page by page: GET ?after=N gives what follows N, and says whether more follow
    const get = async (after: number) => (await fetch(`${ctx.origin}/api/g/${a.group}/events?after=${after}`, { headers: { "x-view-key": a.viewKey } })).json() as Promise<Json>;
    const all = await get(0);
    const tail = await get(d.head - 2);
    check(all.more === false && all.events.length === d.head && all.head?.seq === d.head, "GET events?after=0: every event, more: false", { more: all.more, n: all.events?.length, head: all.head?.seq });
    check(same(tail.events.map((e: Json) => e.seq), [d.head - 1, d.head]) && tail.more === false, `GET events?after=${d.head - 2}: just #${d.head - 1} and #${d.head}`, tail.events?.map((e: Json) => e.seq));

    const page = await readBalances(ana);
    check(same(page, serverCards(d.bal.data)), "page balances (Ben + Cy as one) = chit_balances, incl. transfers", { page, server: serverCards(d.bal.data) });
    // the big number in the header is Ana's own position in one currency, straight from the same balances
    const hero = await ana.eval<Json>(`(() => { const l = document.querySelector('.standing .st-label'), a = document.querySelector('.standing .st-amt'); if (!l || !a) return null; const t = a.textContent.replace(/\\s+/g, ' ').trim(); return { label: l.textContent.trim(), text: t, cur: (t.match(/([A-Z]{3})$/) || [])[1] || '', minor: Number(t.replace(/[^0-9]/g, '')) }; })()`);
    const heroNet = (d.bal.data.currencies as Json[]).find((c) => c.currency === hero?.cur);
    const anaNet = heroNet ? netMap(heroNet.net).Ana : undefined;
    check(hero && anaNet !== undefined && Math.abs(anaNet) === hero.minor && hero.label === (anaNet > 0 ? "Ben + Cy owe you" : "You owe Ben + Cy"), "the header's big number = Ana's own balance in that currency (chit_balances), said from her side", { hero, anaNet });
    await ana.tap({ button: "Per person" });
    await ana.waitFor(`document.querySelector('.party-row .seg-btn[aria-pressed="true"]')?.textContent === 'Per person'`, "the Per person switch");
    const perPage = await readBalances(ana);
    check(same(perPage, serverCards(d.per.data)), "page balances per person = chit_balances together: []", { page: perPage, server: serverCards(d.per.data) });
    await ana.tap({ button: "Together" });
    await ana.eval(`(() => { document.querySelector('#show-in [data-cur="EUR"]').click(); return true; })()`);
    const conv = await readConverted(ana);
    check(conv && same(conv.net, netMap(d.eur.data.converted.net)), "page 'Show everything in EUR' = chit_balances in_currency EUR", { page: conv?.net, server: netMap(d.eur.data.converted.net) });
    await ana.eval(`(() => { document.querySelector('#show-in [data-cur=""]').click(); return true; })()`);

    const strip = await ana.eval<string>("document.querySelector('.top-host .notes-quiet')?.innerText.replace(/\\s+/g, ' ') ?? ''");
    check(/^\d+ notes? · Ben \+ Cy counted as one$/.test(strip.trim()), "one quiet line under the title: 'N notes · Ben + Cy counted as one'", strip);
    const notes = await secText(ana, "Notes");
    check(/Ben and Cy count as one/.test(notes) && /Counted as one from here on: Ben \+ Cy/.test(notes) && /Write a note/.test(notes), "Notes section: the note, its parties, and 'Write a note'", notes);
    check((await ana.eval<string>("document.querySelector('#note-text')?.getAttribute('maxlength') ?? ''")) === "1000", "a note can be up to 1000 characters");

    // the row's quiet line as written (a "new · …" label for rows added since this phone last looked sits in front of it)
    const meta = (n: number) => ana.eval<string>(`(() => { const m = document.getElementById('e${n}')?.querySelector('.meta'); if (!m) return ''; const c = m.cloneNode(true); c.querySelector('.new-tag')?.remove(); return c.textContent.replace(/\\s+/g, ' ').trim(); })()`);
    // the kind is the icon tile (its name is the tile's label), the row says when, who paid, where
    const kindOf = (n: number) => ana.eval<string>(`document.getElementById('e${n}')?.querySelector('.ic')?.getAttribute('aria-label') ?? ''`);
    const hm = await meta(d.hotelSeq);
    check(/^5 Dec( 2026)? → 7 Dec( 2026)? · you paid · Hotel Salta$/.test(hm), "the hotel row: '5 Dec → 7 Dec · you paid · Hotel Salta'", hm);
    check((await kindOf(d.hotelSeq)) === "stay", "the hotel row's icon is labelled 'stay'", await kindOf(d.hotelSeq));
    const gm = await meta(d.grocSeq);
    check(/^6 Dec( 2026)?, 18:30 · Ben paid$/.test(gm), "the groceries row: '6 Dec, 18:30 · Ben paid'", gm);
    check((await kindOf(d.grocSeq)) === "groceries", "the groceries row's icon is labelled 'groceries'", await kindOf(d.grocSeq));
    // the rate line sits in the card's details (folded shut until tapped): textContent
    const fxLine = await ana.eval<string>(`document.getElementById('e${d.dinnerSeq}')?.querySelector('.fx')?.textContent.replace(/\\s+/g, ' ') ?? ''`);
    check((fxLine.match(new RegExp(`#${d.cashSeq}(?!\\d)`, "g")) ?? []).length === 1 && /charged 56\.00 EUR/.test(fxLine), `the dinner's rate line names cash #${d.cashSeq} once`, fxLine);

    const cashText = await ana.eval<string>(`(() => { ${PAGE_HELPERS} const s = secBy('Cash left'); return s ? s.innerText.replace(/\\s+/g, ' ') : ''; })()`);
    check(/860,000\.00 ARS left/.test(cashText), "Cash left shows 860,000.00 ARS left", cashText);
    check(/1,000,000\.00 for 400\.00 EUR/.test(cashText) && /you · 2,500 per EUR/.test(cashText) && /ATM, fee included/.test(cashText), "cash card: got, cost, rate as 'you · 2,500 per EUR', source", cashText);

    const struck = (n: number) =>
      ana.eval<Json>(`(() => { const e = document.getElementById('e${n}'); if (!e) return null; const d = e.querySelector('.desc'); return { voided: e.classList.contains('voided'), deco: getComputedStyle(d).textDecorationLine, note: e.querySelector('.voidnote')?.innerText.replace(/\\s+/g, ' ') }; })()`);
    const dup = await struck(d.dupSeq);
    check(dup?.voided && /line-through/.test(dup.deco) && /VOID/i.test(dup.note ?? "") && /logged twice/.test(dup.note ?? ""), "the voided duplicate is struck through with its reason", dup);
    const old = await struck(d.taxiSeq);
    check(old?.voided && /line-through/.test(old.deco) && /REPLACED/i.test(old.note ?? ""), "the replaced taxi is struck through, 'replaced by'", old);
    const live = await struck(d.amendSeq);
    check(live && !live.voided && !/line-through/.test(live.deco), "the amendment is live (not struck)", live);
    for (const n of d.importSeqs) {
      const t = await ana.eval<string>(`document.getElementById('e${n}')?.innerText ?? ''`);
      check(/IMPORTED/i.test(t), `#${n} carries the IMPORTED stamp`, t.slice(0, 120));
    }
    const members = await secText(ana, "Members");
    check(/Cy invited, hasn't joined yet/.test(members), "Members: Cy invited, hasn't joined yet", members);
    check(/Ana\s*YOU\s*ADMIN\s*joined · confirmed up to #1 · 1 Claude link/i.test(members), "Members: Ana confirmed up to #1 (her genesis)", members);
    check(!/key [A-Za-z0-9_-]{8}/.test(members), "Members no longer shows 'key XXXXXXXX' on the row", members);
    const membersAll = await secText(ana, "Members", false);
    check(/passkey [A-Za-z0-9_-]{8}/.test(membersAll), "the member's passkey id sits behind Details, labelled 'passkey'", membersAll);
    check(/New join link/.test(members) && /Cancel invite/.test(members), "Cy (invited) has 'New join link' and 'Cancel invite'", members);
    await ana.eval(`(() => { document.querySelector('#show-in [data-cur=""]').click(); return true; })()`);
    const marks = { dinner: await markOf(ana, d.dinnerSeq), taxi: await markOf(ana, d.amendSeq) };
    check(marks.dinner === "via link" && marks.taxi === "via link", "rows logged through Claude say 'via link'", marks);
    await reviewShot(ana, "dashboard");
  });

  await step("e. Ana taps 'Confirm everything so far' (one passkey signature): her rows flip from 'via link' to 'confirmed'", async () => {
    const before = await ana.passkeys();
    const head0 = (await ok(anaMcp, "chit_group")).data.head_seq as number;
    await ana.tap({ button: "Confirm everything so far" });
    const res = await ana.waitFor<string>(
      `(() => {
        const e = document.querySelector('.confirm-strip .status.error, .confirm-card .status.error');
        if (e && e.textContent.trim()) return 'ERROR: ' + e.textContent.trim();
        return (!document.querySelector('.confirm-strip') && document.querySelector('.confirm-card .status.ok')?.textContent.trim()) || null;
      })()`,
      "the confirm to go through",
      30_000,
    );
    must(!res.startsWith("ERROR"), "confirming worked", res);
    check(res.includes(`up to #${head0}`), `the note says 'up to #${head0}'`, res);
    const after = await ana.passkeys();
    check(after.signCount === before.signCount + 1, "one passkey signature", { before, after });
    const marks = { dinner: await markOf(ana, d.dinnerSeq), hotel: await markOf(ana, d.hotelSeq), cash: await markOf(ana, d.cashSeq), benTaxi: await markOf(ana, d.amendSeq) };
    check(marks.dinner === "confirmed" && marks.hotel === "confirmed" && marks.cash === "confirmed", "Ana's rows now say 'confirmed'", marks);
    check(marks.benTaxi === "via link", "Ben's rows still say 'via link' (Ana confirmed only for herself)", marks);
    const members = await secText(ana, "Members");
    check(new RegExp(`Ana\\s*YOU\\s*ADMIN\\s*joined · confirmed up to #${head0}`, "i").test(members), `Members: Ana confirmed up to #${head0}`, members);
    const g = await ok(anaMcp, "chit_group");
    const m1 = (g.data.members as Json[]).find((m) => m.id === "m1");
    check(m1?.confirmed_seq === head0 && g.data.head_seq === head0 + 1, `chit_group: Ana confirmed_seq ${head0}, the confirm is #${head0 + 1}`, { m1, head: g.data.head_seq });
    await reviewShot(ana, "confirmed");
  });

  const e2 = await step("e. Dashboard 'New connector link' (Ana's passkey) works over MCP; revoking the first link makes it 401", async () => {
    await ana.waitFor("document.querySelector('#link-label')", "the 'Name for a new link' field (Ana's passkey linked on this phone)");
    const dflt = await ana.eval<string>("document.querySelector('#link-label').value");
    check(dflt === "Claude connector 2", "the new link's default name is distinct: 'Claude connector 2' (she has 'Claude connector')", dflt);
    const before = await ana.passkeys();
    await ana.type("#link-label", "Claude on my laptop");
    await ana.tap({ button: "New connector link" });
    const link2 = await ana.waitFor<string>(errorOr(".mine-actions", "document.querySelector('.mine-actions .panels .linkbox')?.textContent.trim() || null"), "the new connector link", 30_000);
    must(!link2.startsWith("ERROR"), "making a new connector link worked", link2);
    must(new RegExp(`^${ctx.origin}/mcp/[A-Za-z0-9_-]{43}$`).test(link2) && link2 !== a.link, "a new, different connector link", null);
    const after = await ana.passkeys();
    check(after.signCount > before.signCount, "Ana's passkey signed the delegation", { before, after });
    const mcp2 = await connect(ctx, link2);
    const g2 = await ok(mcp2, "chit_group");
    check(g2.data.me?.name === "Ana" && g2.data.session?.label === "Claude on my laptop", "the new link works: chit_group as Ana, label 'Claude on my laptop'", { me: g2.data.me, session: g2.data.session });
    const next = await ana.eval<string>("document.querySelector('#link-label').value");
    check(next === "Claude connector 3", "after it, the default name moves on: 'Claude connector 3'", next);
    await reviewShot(ana, "new-link");

    const short1 = await sessionShort(a.link);
    const marked = await ana.eval<boolean>(`(() => {
      const li = [...document.querySelectorAll('ul.links > li.link')].find((l) => l.innerText.includes('key ${short1}'));
      const b = li && li.querySelector('.l-actions button');
      if (!b) return false;
      b.setAttribute('data-e2e', 'revoke-first');
      return true;
    })()`);
    must(marked, "the first link is listed under My links with a Revoke button", await ana.eval("[...document.querySelectorAll('ul.links > li.link')].map((l) => l.innerText)"));
    const dialogs = ana.dialogs.length;
    await ana.tap('[data-e2e="revoke-first"]');
    await ana.waitFor(
      errorOr(".mine-list", `[...document.querySelectorAll('ul.links > li.link')].some((l) => l.innerText.includes('key ${short1}') && /revoked/.test(l.innerText)) || null`),
      "the first link to show as revoked",
      30_000,
    ).then((v) => must(v === true, "revoking worked", v));
    check(ana.dialogs.length === dialogs + 1, "Revoke asked for confirmation first", ana.dialogs.slice(dialogs));
    const st = await mcpStatus(a.link);
    check(st.status === 401, "the first link now gets 401 on MCP", st);
    let sdkRefused = "";
    try {
      await tool(anaMcp, "chit_group");
    } catch (err) {
      sdkRefused = err instanceof Error ? err.message : String(err);
    }
    check(sdkRefused !== "", "the SDK client on the first link is refused too", sdkRefused);
    check((await ok(mcp2, "chit_group")).data.me?.name === "Ana", "the new link still works after the revoke");
    check((await mcpStatus(s.c.link)).status === 200, "Ben's link is untouched (200)");
    await reviewShot(ana, "revoked");
    return { link2, mcp2 };
  });

  await step("e. Ana on a second browser that has her passkey but no memory of the group: 'This is me' links her links", async () => {
    const { credentials } = await ana.send("WebAuthn.getCredentials", { authenticatorId: ana.authenticatorId });
    must(credentials.length === 1, "Ana has one passkey", credentials.length);
    const c0 = credentials[0];
    check(c0.isResidentCredential === true, "Ana's passkey is discoverable (needed for 'This is me')", c0.isResidentCredential);
    const other = await openPhone(ctx, "Ana's laptop");
    await other.send("WebAuthn.addCredential", {
      authenticatorId: other.authenticatorId,
      credential: { credentialId: c0.credentialId, isResidentCredential: true, rpId: c0.rpId, privateKey: c0.privateKey, userHandle: c0.userHandle, signCount: c0.signCount },
    });
    await other.goto(a.dash);
    const r = await dashboardReady(other);
    check(r.ok && r.banners.length === 0, "the dashboard verifies there too", r);
    await other.waitFor(hasButton("This is me: use my passkey"), "the 'This is me: use my passkey' button");
    check(!(await other.eval<boolean>("!!document.querySelector('#link-label')")), "no link controls before the passkey is picked");
    await other.tap({ button: "This is me: use my passkey" });
    const linked = await other.waitFor<string | boolean>(errorOr("#app", "!!document.querySelector('#link-label') || null"), "Ana's links after 'This is me'");
    must(linked === true, "'This is me' found Ana's passkey", linked);
    const mine = await other.eval<string>(`(() => { ${PAGE_HELPERS} const s = secBy('My links'); return s ? s.innerText.replace(/\\s+/g, ' ') : ''; })()`);
    check(/Claude on my laptop active/.test(mine) && /Claude connector revoked/.test(mine), "My links shows the active and the revoked link", mine);
    check(await other.eval<boolean>(`(() => { ${PAGE_HELPERS} return !!secBy('Invite someone'); })()`), "the admin's Invite form shows");
  });

  // ------------------------------------------------------------ g. screenshots (before the tamper test spoils the record)
  await step("g. Screenshots: docs/screens/dashboard-light.png, dashboard-dark.png, dashboard-history.png (390 px, 2x), dashboard-desktop.png (1280 px), add-open.png, history-open.png, join.png", async () => {
    await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }); // the Mac may be in dark mode
    mkdirSync(SCREENS, { recursive: true });
    await ana.goto(a.dash);
    const r = await dashboardReady(ana);
    must(r.ok && r.banners.length === 0, "the dashboard is clean before the screenshots", r);
    await ana.eval("window.scrollTo(0, 0)");
    await sleep(400);
    await ana.screenshot(join(SCREENS, "dashboard-light.png"));
    const light = await ana.eval<string>("getComputedStyle(document.body).backgroundColor");
    await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    await sleep(400);
    const dark = await ana.eval<string>("getComputedStyle(document.body).backgroundColor");
    check(dark !== light, "dark mode changes the page background", { light, dark });
    await ana.screenshot(join(SCREENS, "dashboard-dark.png"));
    await ana.send("Emulation.setEmulatedMedia", { features: [] });
    // at rest on the first screen the inline "Add an expense" card is right there: the round + stays away (it would
    // sit on the Show in chips); scrolled past the card, it is back
    const FAB_STATE = `(() => { const f = document.querySelector('.fab'), c = document.querySelector('.add-sec').getBoundingClientRect(), s = getComputedStyle(f); return { y: Math.round(window.scrollY), cardInView: c.bottom > 0 && c.top < innerHeight, shown: s.display !== 'none' && s.visibility !== 'hidden' && s.opacity === '1' }; })()`;
    const PAST_ADD = "(() => { const c = document.querySelector('.add-sec'); window.scrollTo(0, c.getBoundingClientRect().bottom + window.scrollY + 8); return Math.round(window.scrollY); })()";
    const atTop = await ana.eval<Json>(FAB_STATE);
    check(atTop.y === 0 && atTop.cardInView && !atTop.shown, "at rest at the top, with the 'Add an expense' card on screen, the round + is hidden", atTop);
    await ana.eval(PAST_ADD);
    await sleep(700);
    const past = await ana.eval<Json>(FAB_STATE);
    check(!past.cardInView && past.shown, "scrolled past the 'Add an expense' card, the round + shows", past);
    await ana.eval("window.scrollTo(0, 0)");
    await sleep(300);
    // History: the cards with their kind tiles under their days, the top one opened by a tap (its shares and who added it)
    const firstId = await ana.eval<string>(`(() => { ${PAGE_HELPERS} return secBy('History')?.querySelector('article.entry')?.id ?? ''; })()`);
    await ana.tap(`#${firstId} > details.ent > summary`);
    await ana.waitFor(`!!document.querySelector('#${firstId} > details.ent[open]')`, "the top History card to open on a tap");
    await ana.eval(`(() => { ${PAGE_HELPERS} const s = secBy('History'); s && window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY - 72); return true; })()`);
    await sleep(400);
    await ana.screenshot(join(SCREENS, "dashboard-history.png"));
    await ana.eval(`(() => { const e = document.querySelector('#${firstId} > details.ent'); if (e) e.open = false; window.scrollTo(0, 0); return true; })()`);
    // a laptop: two columns, the money on the left, History on the right
    await ana.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    await ana.screenshot(join(SCREENS, "dashboard-desktop.png"));
    const wide = await ana.eval<Json>(`(() => { ${PAGE_HELPERS} const h = secBy('History'), st = secBy('Settle up') || secBy('Balances'); return { scroll: document.documentElement.scrollWidth, side: !!h && !!st && h.getBoundingClientRect().left > st.getBoundingClientRect().right }; })()`);
    check(wide.scroll <= 1280 && wide.side, "at 1280 px: no sideways scroll, History sits in its own column beside the money", wide);
    // a tablet: still the tabs, and (once the add card is scrolled away) the round + is there, clear of the edges
    await ana.send("Emulation.setDeviceMetricsOverride", { width: 768, height: 1024, deviceScaleFactor: 1, mobile: true });
    await sleep(300);
    await ana.eval(PAST_ADD);
    await sleep(700);
    const tablet = await ana.eval<Json>(`(() => { const f = document.querySelector('.fab'); const r = f.getBoundingClientRect(); return { ...${FAB_STATE}, right: Math.round(innerWidth - r.right), bottom: Math.round(innerHeight - r.bottom), scroll: document.documentElement.scrollWidth }; })()`);
    check(tablet.shown && tablet.right >= 20 && tablet.bottom >= 24 && tablet.scroll <= 768, "at 768 px (tablet, tabs), past the add card, the round + shows, 20+ px from the right, 24+ px from the bottom, no sideways scroll", tablet);
    if (SHOTS) await ana.screenshot(join(SHOTS, "tablet.png"));
    await ana.send("Emulation.setDeviceMetricsOverride", PHONE);
    await sleep(300);
    // phones: the round + opens the add form on Balances with the cursor in "What was it?", and hides while it is open
    await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await ana.eval(PAST_ADD);
    await sleep(700);
    await ana.tap(".fab");
    const fab = await ana.waitFor<Json>(`(() => { const f = document.querySelector('.add-card'); return f && f.open ? { tab: document.querySelector('.tabs [aria-selected="true"]')?.dataset.tab, focus: document.activeElement?.id } : null; })()`, "the add form to open from the + button");
    await sleep(400);
    const fabGone = await ana.eval<string>("getComputedStyle(document.querySelector('.fab')).visibility");
    check(fab.tab === "money" && fab.focus === "add-desc" && fabGone === "hidden", "the + opens the add form on Balances, cursor in 'What was it?'; the + hides while it is open", { ...fab, fabGone });
    // docs/screens/add-open.png: the form being filled in, More options open
    await ana.type("#add-desc", "Taxi to the airport");
    await ana.type("#add-amt", "12000");
    const toForm = `(() => { document.activeElement && document.activeElement.blur(); const s = document.querySelector('.add-sec'); window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY - 72); return Math.round(s.getBoundingClientRect().top); })()`;
    await ana.eval(`(() => { document.querySelector('.add-more').open = true; return true; })()`);
    await ana.eval(toForm);
    await sleep(400);
    await ana.eval(toForm);
    await sleep(100);
    await ana.screenshot(join(SCREENS, "add-open.png"));
    if (SHOTS) {
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
      await sleep(300);
      await ana.screenshot(join(SHOTS, "add-open-dark.png"));
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    }
    // a save that can't go through: the error sits beside the button, what was typed stays, no passkey is asked
    const signs0 = (await ana.passkeys()).signCount;
    await ana.eval(`(() => { document.getElementById('add-amt').value = ''; return true; })()`);
    await ana.tap({ button: "Add with my passkey" });
    const bad = await ana.waitFor<Json>(`(() => { const t = document.querySelector('.add-actions .status.error')?.textContent.trim(); return t ? { t, desc: document.getElementById('add-desc').value, marked: document.getElementById('add-amt').getAttribute('aria-invalid') } : null; })()`, "the add form's error");
    check(/amount/i.test(bad.t) && bad.desc === "Taxi to the airport" && bad.marked === "true" && (await ana.passkeys()).signCount === signs0, "Add with no amount: the error beside the button, the text kept, the amount marked, no passkey asked", bad);
    if (SHOTS) await ana.screenshot(join(SHOTS, "add-error.png"));
    await ana.eval(`(() => { document.getElementById('add-desc').value = ''; document.getElementById('add-amt').value = ''; document.querySelector('.add-more').open = false; document.querySelector('.add-card').open = false; return true; })()`);
    // docs/screens/history-open.png: an opened card split three ways (light)
    await ana.tap(`#e${d.amendSeq} > details.ent > summary`);
    const openH = await ana.waitFor<number>(`(() => { const e = document.querySelector('#e${d.amendSeq} > details.ent[open]'); return e ? Math.round(e.parentElement.getBoundingClientRect().height) : null; })()`, "the taxi card to open on a tap");
    line("INFO", `   an opened card split three ways is ${openH} px tall at 390 px`);
    await ana.eval(`(() => { const e = document.getElementById('e${d.amendSeq}'); const day = e.closest('.day') || e; window.scrollTo(0, day.getBoundingClientRect().top + window.scrollY - 64); return true; })()`);
    await sleep(400);
    await ana.screenshot(join(SCREENS, "history-open.png"));
    await ana.eval(`(() => { const e = document.querySelector('#e${d.amendSeq} > details.ent'); if (e) e.open = false; window.scrollTo(0, 0); return true; })()`);
    await ana.send("Emulation.setEmulatedMedia", { features: [] });
    const cy = await openPhone(ctx, "Cy");
    await cy.goto(s.b.cyJoin);
    await cy.waitFor(hasButton("Join"), "Cy's Join button");
    const said = await cy.eval<string>("document.querySelector('.join-as')?.innerText ?? ''");
    check(/You join as Cy/.test(said), "Cy's join page says 'You join as Cy.'", said);
    const already = await cy.eval<string>("document.querySelector('.join-as + .muted')?.innerText ?? ''");
    check(already === "Already in: Ana, Ben", "Cy's join page: 'Already in: Ana, Ben'", already);
    const fold = await cy.eval<Json>(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Join'); const n = document.querySelector('h1.invite-name'); return { button: Math.round(b.getBoundingClientRect().bottom), name: Math.round(n.getBoundingClientRect().bottom), screen: innerHeight }; })()`);
    check(fold.button <= fold.screen && fold.name <= fold.screen, "at 390 x 844 the group's name, the three lines and the Join button are above the fold", fold);
    await cy.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await sleep(400);
    await cy.screenshot(join(SCREENS, "join.png"));
    if (SHOTS) {
      await cy.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
      await sleep(300);
      await cy.screenshot(join(SHOTS, "join-dark.png"));
      await cy.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      await cy.screenshot(join(SHOTS, "join-desktop-dark.png"));
      await cy.send("Emulation.setDeviceMetricsOverride", PHONE);
    }
    await cy.send("Emulation.setEmulatedMedia", { features: [] });
    const width = await cy.eval<number>("document.documentElement.scrollWidth");
    check(width <= PHONE.width, "the join page fits 390 px (no sideways scroll)", width);
    const dashWidth = await ana.eval<number>("document.documentElement.scrollWidth");
    check(dashWidth <= PHONE.width, "the dashboard fits 390 px (no sideways scroll)", dashWidth);
  });

  // ------------------------------------------------------------ h. Cy lost her link: a new join link, same member
  const anaMcp2 = e2.mcp2;
  const cyStep = await step("h. Ana taps 'New join link' for Cy: the old link stops working, the new one joins as the SAME member m3, her earlier shares intact", async () => {
    // Cy's share in every live entry that names her: [{seq, amount}]
    const shares = async (c: Client) => {
      const hist = await ok(c, "chit_history", { limit: 100 });
      const cyRow = (e: Json) => ((e.owed ?? []) as Json[]).find((o) => o.id === "m3" || o.name === "Cy");
      return (hist.data.entries as Json[]).filter((e) => !e.voided && cyRow(e)).map((e) => ({ seq: e.seq, amount: cyRow(e)!.amount }));
    };
    const cyNet = (data: Json) => data.currencies.map((c: Json) => ({ cur: c.currency, cy: netMap(c.net).Cy ?? 0 }));
    const before = { shares: await shares(anaMcp2), net: cyNet((await ok(anaMcp2, "chit_balances", { together: [] })).data), group: checkCodes(await ok(anaMcp2, "chit_group"), "chit_group before the new link").group };
    check(before.shares.length >= 3, "Cy has shares in earlier entries (dinner, taxi, imported ones)", before.shares);

    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    must(await markMemberButton(ana, "Cy", "New join link", "again-cy"), "Cy has a 'New join link' button under Members");
    const dialogs = ana.dialogs.length;
    const signs = (await ana.passkeys()).signCount;
    await ana.tap('[data-e2e="again-cy"]');
    const link = await ana.waitFor<string>(
      `(() => {
        ${PAGE_HELPERS}
        const s = secBy('Members');
        if (!s) return null;
        const e = s.querySelector('.status.error');
        if (e && e.textContent.trim()) return 'ERROR: ' + e.textContent.trim();
        const p = [...s.querySelectorAll('.panel.secret')].find((x) => x.querySelector('.panel-title').textContent.trim() === 'Join link for Cy');
        return p ? p.querySelector('.linkbox').textContent.trim() : null;
      })()`,
      "Cy's new join link under Members",
      30_000,
    );
    must(!link.startsWith("ERROR"), "making a new join link worked", link);
    must(new RegExp(`^${ctx.origin}/join/${a.group}#${a.viewKey}\\.m3\\.[A-Za-z0-9_-]{43}$`).test(link) && link !== s.b.cyJoin, "a NEW join link for the same member m3", link.replace(/#.*/, "#..."));
    check(ana.dialogs.length === dialogs + 1 && /old link stops working/.test(ana.dialogs[dialogs] ?? ""), "it asked first and said the old link stops working", ana.dialogs.slice(dialogs));
    check((await ana.passkeys()).signCount === signs + 1, "one passkey signature (an invite naming m3 again)");
    await reviewShot(ana, "new-join-link");
    const g1 = await ok(anaMcp2, "chit_group");
    check(checkCodes(g1, "chit_group after the new link").group === before.group, "a new join link does not change the group check code");
    check((g1.data.members as Json[]).filter((m) => m.name === "Cy").length === 1, "still one Cy (m3), no new member", g1.data.members);

    const cy = await openPhone(ctx, "Cy (new link)");
    await cy.goto(s.b.cyJoin);
    const old = await cy.waitFor<string>("document.querySelector('.message h1')?.textContent || null", "the old link's message");
    check(/replaced by a newer one/i.test(old), "Cy's first link now says it was replaced by a newer one", old);
    await cy.goto(link);
    await cy.waitFor(hasButton("Join"), "the Join button on the new link");
    check(/You join as Cy/.test(await cy.eval<string>("document.querySelector('.join-as')?.innerText ?? ''")), "the new link: 'You join as Cy.'");
    await cy.tap({ button: "Join" });
    const cyLink = await cy.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Cy's connector link after Join", 30_000);
    must(!cyLink.startsWith("ERROR"), "Cy's join worked", cyLink);
    must((await dashboardReady(cy)).ok, "Cy's dashboard verifies");
    const cyMcp = await connect(ctx, cyLink);
    const g = await ok(cyMcp, "chit_group");
    check(g.data.me?.id === "m3" && g.data.me?.name === "Cy", "chit_group via Cy's link: me = Cy, the same m3", g.data.me);
    const after = { shares: await shares(cyMcp), net: cyNet((await ok(cyMcp, "chit_balances", { together: [] })).data) };
    check(same(after.shares, before.shares), "Cy's shares in earlier entries are all still hers", { before: before.shares, after: after.shares });
    check(same(after.net, before.net), "Cy's balances are unchanged by joining", { before: before.net, after: after.net });
    const codes = checkCodes(g, "chit_group via Cy");
    check(codes.group !== before.group, "Cy joining changes the group check code", { before: before.group, after: codes.group });
    const cyPage = await pageCodes(cy);
    check(cyPage.ledger === codes.ledger && cyPage.group === codes.group, "Cy's dashboard shows the same check codes as her Claude", { page: cyPage, mcp: codes });
    const joined = (g.data.membership_log as Json[]).find((x) => x.member === "m3" && x.what === "joined");
    return { cy, cyMcp, joinedSeq: joined?.seq as number, codes };
  });

  // ------------------------------------------------------------ i. Ben's phone notices who is in changed
  await step("i. Ben's phone: the calm strip 'Cy joined, invited by Ana (day) #N' with the new group code, the same codes as Cy's Claude; Got it puts it away for this browser", async () => {
    await ben.goto(a.dash);
    must((await dashboardReady(ben)).ok, "Ben's dashboard verifies");
    const strip = await ben.waitFor<string>("document.querySelector('.group-change')?.innerText.replace(/\\s+/g, ' ') || null", "the strip on Ben's phone");
    check(strip.includes("Cy joined, invited by Ana (") && strip.includes(`#${cyStep.joinedSeq}`) && strip.includes(cyStep.codes.group), `Ben sees 'Cy joined, invited by Ana (day) #${cyStep.joinedSeq}' and the new group code`, strip);
    check(!/Cy was invited/.test(strip), "Cy's invite (before Ben joined) is not news to Ben", strip);
    const tone = await ben.eval<Json>("(() => { const s = document.querySelector('.group-change'); return { info: s.classList.contains('info'), alarm: s.classList.contains('bad') || s.classList.contains('warn'), icon: !!s.querySelector(':scope > svg.icon'), role: s.getAttribute('role') }; })()");
    check(tone.info && !tone.alarm && tone.icon && tone.role === "status", "a normal invite + join is information: the calm strip with an info icon (role status), not red or yellow", tone);
    const pc = await pageCodes(ben);
    const now = checkCodes(await ok(s.c.benMcp, "chit_group"), "chit_group via Ben");
    check(pc.ledger === now.ledger && pc.group === now.group && pc.group === cyStep.codes.group, "Ben's dashboard codes = his Claude's = Cy's", { page: pc, mcp: now });
    await reviewShot(ben, "group-changed");
    if (SHOTS) {
      await ben.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await ben.eval("window.scrollTo(0, 0)");
      await sleep(400);
      await ben.screenshot(join(SHOTS, "group-changed-light.png"));
      await ben.send("Emulation.setEmulatedMedia", { features: [] });
    }
    await ben.tap({ button: "Got it" });
    await ben.waitFor("!document.querySelector('.group-change')", "the strip to go after Got it");
    const kept = await ben.eval<Json>(`(() => { try { return JSON.parse(localStorage.getItem('chit:g:${a.group}') || 'null')?.group_fp ?? null; } catch { return null; } })()`);
    check(kept && kept.fp === cyStep.codes.group && kept.seq >= cyStep.joinedSeq, "Got it keeps the new code and the change's record number in this browser", kept);
    await ben.goto(a.dash);
    must((await dashboardReady(ben)).ok, "Ben's dashboard verifies again");
    await sleep(500);
    check(!(await ben.eval<boolean>("!!document.querySelector('.group-change')")), "after Got it it stays away on reload");
  });

  // ------------------------------------------------------------ j. one correction across two past entries
  const tools = await anaMcp2.listTools();
  if (tools.tools.some((t) => t.name === "chit_amend")) {
    await step("j. chit_amend adds Cy to two past entries (hotel, groceries) with one preview; old rows struck 'replaced'; balances = page", async () => {
      const { desc: _hd, ...hotelRest } = d.hotelArgs;
      const { desc: _gd, ...grocRest } = d.grocArgs;
      const am = await write(anaMcp2, "chit_amend", {
        changes: [
          { type: "expense", desc: "Hotel", ...hotelRest, split_equally: ["Ana", "Ben", "Cy"], replaces: d.hotelSeq },
          { type: "expense", desc: "Groceries", ...grocRest, split_equally: ["Ana", "Ben", "Cy"], replaces: d.grocSeq },
        ],
        reason: "Cy was there too",
      });
      check(am.preview.data.count === 2 && /PREVIEW/.test(am.preview.text), "one preview for both changes", am.preview.text);
      check(/Effect on balances/.test(am.preview.text), "the preview shows the effect on balances", am.preview.text);
      const replaced = (am.done.data.replaced ?? []) as Array<{ old: number; new: number }>;
      check(same(replaced.map((x) => x.old), [d.hotelSeq, d.grocSeq]), "both entries replaced, in order", replaced);
      checkCodes(am.done, "chit_amend (recorded)");
      const hist = await ok(anaMcp2, "chit_history", { limit: 100 });
      const bySeq = (n: number) => (hist.data.entries as Json[]).find((e) => e.seq === n);
      for (const r of replaced) {
        check(bySeq(r.old)?.voided?.replaced_by === r.new, `history: #${r.old} replaced by #${r.new}`, bySeq(r.old)?.voided);
        const owed = (bySeq(r.new)?.owed ?? []) as Json[];
        check(owed.length === 3, `#${r.new} is split three ways now (Cy added)`, owed);
      }
      await ana.goto(a.dash);
      must((await dashboardReady(ana)).ok, "Ana's dashboard verifies");
      for (const r of replaced) {
        const old = await ana.eval<Json>(`(() => { const e = document.getElementById('e${r.old}'); return e ? { voided: e.classList.contains('voided'), note: e.querySelector('.voidnote')?.innerText ?? '' } : null; })()`);
        check(old?.voided && /REPLACED/i.test(old.note), `the page strikes #${r.old} through, 'replaced'`, old);
      }
      const hm = await ana.eval<string>(`document.getElementById('e${replaced[0]!.new}')?.querySelector('.meta')?.innerText.replace(/\\s+/g, ' ') ?? ''`);
      const hk = await ana.eval<string>(`document.getElementById('e${replaced[0]!.new}')?.querySelector('.ic')?.getAttribute('aria-label') ?? ''`);
      check(/→ 7 Dec( 2026)? · you paid · Hotel Salta/.test(hm) && hk === "stay", "the corrected hotel keeps its dates, kind (the icon) and place", { hm, hk });
      const bal = await ok(anaMcp2, "chit_balances");
      check(same(await readBalances(ana), serverCards(bal.data)), "page balances = chit_balances after the correction");
    });
  } else {
    line("SKIP", "j. chit_amend is not there yet");
  }

  // ------------------------------------------------------------ k. a note written on the dashboard
  await step("k. Ana writes a note on the dashboard: an invisible character is refused plainly before any passkey; spaces and line breaks are cleaned; it tops Notes", async () => {
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    must(
      await ana.eval<boolean>(`(() => { ${PAGE_HELPERS} const s = secBy('Notes'); const sum = s && s.querySelector('details.fold > summary'); if (!sum) return false; sum.setAttribute('data-e2e', 'write-note'); return true; })()`),
      "Notes has 'Write a note'",
    );
    await ana.tap('[data-e2e="write-note"]');
    await ana.waitFor("document.querySelector('#note-text')?.offsetParent !== null", "the note form to open");
    const signs = (await ana.passkeys()).signCount;
    await ana.type("#note-text", "Bus​ tickets are shared");
    await ana.tap({ button: "Sign the note" });
    const err = await ana.waitFor<string>(`(() => { ${PAGE_HELPERS} const e = secBy('Notes')?.querySelector('.status.error'); return (e && e.textContent.trim()) || null; })()`, "the invisible-character error");
    check(/invisible/.test(err) && /U\+200B/.test(err), "a zero-width space is refused with the core's own words", err);
    check((await ana.passkeys()).signCount === signs, "no passkey prompt for a note that can't be signed");
    await ana.type("#note-text", "  Cy went home on the 8th;\n  her bill is complete.  ");
    await ana.tap({ button: "Sign the note" });
    const okText = await ana.waitFor<string>(
      `(() => { ${PAGE_HELPERS} const s = secBy('Notes'); const e = s?.querySelector('.status.error'); if (e && e.textContent.trim()) return 'ERROR: ' + e.textContent.trim(); return s?.querySelector('.status.ok')?.textContent.trim() || null; })()`,
      "the note to be signed",
      30_000,
    );
    must(!okText.startsWith("ERROR"), "signing the note worked", okText);
    const first = await ana.eval<string>("document.querySelector('ul.notes > li .n-text')?.textContent ?? ''");
    check(first === "Cy went home on the 8th; her bill is complete.", "the note is trimmed, its line break made a space, and it tops Notes", first);
    const g = await ok(anaMcp2, "chit_group");
    check(g.data.notes?.[0]?.text === first, "chit_group's newest note is the same text", g.data.notes?.[0]);
    const seq = g.data.head_seq as number;
    check((await markOf(ana, seq)) === "confirmed", "a note signed with the passkey is 'confirmed' at once", await markOf(ana, seq));
  });

  // ------------------------------------------------------------ l. cancel an invite
  await step("l. Ana invites Eli, then Cancel invite: it warns that entries naming Eli stay; Eli's link says cancelled", async () => {
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    // Cy joined since Ana last said "Got it": her phone says so first
    const strip = await ana.waitFor<string>("document.querySelector('.group-change')?.innerText.replace(/\\s+/g, ' ') || null", "the strip on Ana's phone");
    check(strip.includes("Cy joined, invited by you (") && strip.includes(`#${cyStep.joinedSeq}`), "Ana's phone: 'Cy joined, invited by you'", strip);
    await ana.tap({ button: "Got it" });
    await ana.waitFor("!document.querySelector('.group-change')", "the strip to go");
    const eliJoin = await dashInvite(ana, "Eli");
    must(await markMemberButton(ana, "Eli", "Cancel invite", "cancel-eli"), "Eli has a 'Cancel invite' button under Members");
    const dialogs = ana.dialogs.length;
    await ana.tap('[data-e2e="cancel-eli"]');
    await ana.waitFor(`(() => { ${PAGE_HELPERS} const s = secBy('Members'); return s && /Eli invite cancelled/.test(s.innerText.replace(/\\s+/g, ' ')); })()`, "Eli to show 'invite cancelled'", 30_000);
    const asked = ana.dialogs[dialogs] ?? "";
    check(ana.dialogs.length === dialogs + 1 && /Entries that name Eli stay on that name/.test(asked) && /New join link/.test(asked), "Cancel invite asked first, warned that entries naming Eli stay, and pointed at New join link", asked);
    check(!(await ana.eval<boolean>("!!document.querySelector('.group-change')")), "Ana's own invite and cancel raise no 'who is in changed' strip on her phone");
    const eli = await openPhone(ctx, "Eli");
    await eli.goto(eliJoin);
    const msg = await eli.waitFor<string>("document.querySelector('.message h1')?.textContent || null", "Eli's message");
    check(/cancelled/i.test(msg), "Eli's link says the invite was cancelled", msg);
  });

  // ------------------------------------------------------------ offline
  await step("e3. Offline: with the network off, the page still opens (service worker) and shows the copy on this phone", async () => {
    await ana.waitFor(`navigator.serviceWorker.ready.then((r) => (r.active && navigator.serviceWorker.controller ? true : null))`, "the service worker to take over", 30_000);
    const kept = await ana.eval<string[]>(`caches.open('chit-shell-v1').then((c) => c.keys()).then((ks) => ks.map((k) => new URL(k.url).pathname))`);
    check(["/", "/app.js", "/app.css", "/icon.svg"].every((f) => kept.includes(f)), "the worker keeps the page, its script, its styles and the icon", kept);
    await ana.send("Network.enable");
    await ana.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    try {
      await ana.send("Page.reload");
      const text = await ana.waitFor<string>(`(() => { const t = document.body.innerText; return /Offline/.test(t) && /Settle up/.test(t) ? t : null; })()`, "the dashboard to open with no network", 30_000);
      check(/Offline: showing the copy on this phone/.test(text), "offline, the dashboard says it shows the copy on this phone", text.slice(0, 300));
    } finally {
      await ana.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    await ana.send("Page.reload");
    must((await dashboardReady(ana)).ok, "back online, the dashboard verifies again");
  });

  // ------------------------------------------------------------ add by hand
  await step("e4. Ana adds an expense by hand on the dashboard: a short form, one passkey signature, it lands in History", async () => {
    const before = (await dashboardReady(ana)).badge;
    await ana.tap(".add-card > summary");
    await ana.type("#add-desc", "Water by hand");
    await ana.type("#add-amt", "3000");
    await ana.eval(`(() => { const c = document.getElementById('add-cur'); c.value = 'ARS'; const k = document.getElementById('add-kind'); k.value = 'groceries'; return true; })()`);
    await ana.tap({ button: "Add with my passkey" });
    const said = await ana.waitFor<string>(`(() => { const t = document.querySelector('.add-card .status')?.textContent ?? ''; return /Added|ERROR|:/.test(t) && !/…/.test(t) ? t : null; })()`, "the add form to finish", 30_000);
    check(/^Added/.test(said.trim()), "the form says it was added", said);
    // History goes by each expense's own date, so the newest record is found by its number, not its place
    const NEWEST = `[...document.querySelectorAll('.history-sec article.entry')].sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)))[0]`;
    const top = await ana.eval<string>(`(() => { const e = ${NEWEST}; return e ? e.textContent.replace(/\s+/g, ' ') : ''; })()`);
    check(/Water by hand/.test(top) && /3,000\.00/.test(top) && /you paid/.test(top), "the newest History card is the hand-added expense, paid by you", top.slice(0, 200));
    const icon = await ana.eval<string>(`(${NEWEST})?.querySelector('.ic')?.getAttribute('aria-label') ?? ''`);
    check(icon === "groceries", "it carries the category picked in the form", icon);
    // the day's own word (a "New since you last looked" label may sit beside it on the same divider)
    const under = await ana.eval<string>(`(${NEWEST})?.closest('.day')?.querySelector('.day-head > span')?.textContent.trim() ?? ''`);
    check(under === "Today", "it sits under today's date in History (the form's day defaults to today)", under);
    const after = (await dashboardReady(ana)).badge;
    check(before !== after, "the verified badge counts one more record", { before, after });
  });

  // ------------------------------------------------------------ settle up: mark a payment as paid
  await step("e5. Ana taps 'Mark paid' on 'Ben + Cy → you' (Together, each currency) and picks who of them paid: one passkey signature writes one payment from that member, as chit_record_payment would; the Together row is gone and only that member's balance moved (chit_balances)", async () => {
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    // Together (the group's default, Ben + Cy count as one): every row has Mark paid, the party's too
    const together = await ana.eval<Json>(`(() => { const rows = [...document.querySelectorAll('ul.transfers > li.transfer')]; return { view: document.querySelector('.party-row .seg-btn[aria-pressed="true"]')?.textContent, rows: rows.length, marks: document.querySelectorAll('ul.transfers .t-mark').length, party: rows.filter((li) => [...li.querySelectorAll('.t-text > b')].some((b) => b.dataset.name.includes(' + '))).length, hint: document.querySelector('.settle-hint')?.textContent ?? '' }; })()`);
    check(together.view === "Together" && together.party > 0 && together.marks === together.rows && together.hint === "", "Together: every Settle up row has Mark paid, Ben + Cy's too; no line sends anyone to Per person", together);
    // a converted view shows converted figures: a payment needs a real amount, so no Mark paid there
    await ana.eval(`(() => { document.querySelector('#show-in [data-cur="EUR"]').click(); return true; })()`);
    const conv = await ana.eval<Json>(`({ marks: document.querySelectorAll('ul.transfers .t-mark').length, hint: document.querySelector('.settle-hint')?.textContent ?? '' })`);
    check(conv.marks === 0 && conv.hint === "Switch to Each currency to mark a payment.", "in 'Show in EUR' no row offers Mark paid; the hint says to switch to Each currency", conv);
    await ana.eval(`(() => { document.querySelector('#show-in [data-cur=""]').click(); return true; })()`);

    const g = await ok(anaMcp2, "chit_group");
    const ids: Record<string, string> = Object.fromEntries((g.data.members as Json[]).map((m) => [m.name, m.id]));
    const before = await ok(anaMcp2, "chit_balances", { together: [] });
    // a row and its Mark paid, found by who pays whom (the list is drawn again on every change)
    const tagRow = (r: Json | null, want = "true") => `(() => { ${PAGE_HELPERS}
      const li = [...document.querySelectorAll('ul.transfers > li.transfer.markable')].find((l) => { const b = l.querySelectorAll('.t-text > b'); return ${r ? `b[0].dataset.name === ${JSON.stringify(r.from)} && b[1].dataset.name === ${JSON.stringify(r.to)} && l.dataset.cur === ${JSON.stringify(r.cur)}` : want}; });
      if (!li) return null;
      li.querySelector('.t-mark').setAttribute('data-e2e', 'mark-paid');
      const b = li.querySelectorAll('.t-text > b'), a = li.querySelector(':scope > .amt');
      return { from: b[0].dataset.name, to: b[1].dataset.name, cur: li.dataset.cur, amount: amt(a.textContent), text: a.textContent.replace(/\\s+/g, ' ').trim() };
    })()`;
    const row = await ana.eval<Json>(tagRow(null, "b[0].dataset.name === 'Ben + Cy' && b[1].dataset.name === 'Ana'"));
    must(row, "Together, 'Ben + Cy → you' has Mark paid", await secText(ana, "Settle up"));
    const say = (n: string, first: boolean) => (n === "Ana" ? (first ? "You" : "you") : n);
    const CONFIRM = `(() => { const r = document.querySelector('.transfer.paying'); if (!r) return null; return { q: r.querySelector('.t-q').textContent.replace(/\\s+/g, ' ').trim(), asks: [...r.querySelectorAll('.t-who-q')].map((p) => p.textContent), chips: [...r.querySelectorAll('.t-who')].map((b) => ({ name: b.querySelector('.t-who-n').textContent.trim(), m: b.dataset.m, on: b.getAttribute('aria-pressed') === 'true', h: Math.round(b.getBoundingClientRect().height) })), save: !r.querySelector('.t-save').disabled }; })()`;
    const signs = (await ana.passkeys()).signCount;
    await ana.tap('[data-e2e="mark-paid"]');
    const c0 = await ana.waitFor<Json>(CONFIRM, "the confirm inside the row");
    check(c0.q === `Ben + Cy paid you ${row.text} today?`, `the row asks 'Ben + Cy paid you ${row.text} today?'`, c0.q);
    check(
      same(c0.asks, ["Who paid?"]) && same(c0.chips.map((x: Json) => x.name), ["Ben", "Cy"]) && c0.chips.every((x: Json) => !x.on && x.h >= 44) && !c0.save,
      "'Who paid? [Ben] [Cy]': big chips, none picked; Save waits for a pick",
      c0,
    );
    check((await ana.passkeys()).signCount === signs, "opening the confirm asks for no passkey");
    await ana.tap({ button: "Cancel", within: ".transfer.paying" });
    await ana.waitFor("!document.querySelector('.transfer.paying')", "the confirm to close on Cancel");
    check((await ok(anaMcp2, "chit_group")).data.head_seq === g.data.head_seq, "Cancel writes nothing");

    must(await ana.eval(tagRow(row)), "the same row again");
    await ana.tap('[data-e2e="mark-paid"]');
    await ana.waitFor("document.querySelector('.transfer.paying .t-who')", "the confirm again");
    await ana.tap(`.transfer.paying .t-who[data-m="${ids.Cy}"]`);
    const c1 = await ana.waitFor<Json>(`(() => { const c = ${CONFIRM}; return c && c.save ? c : null; })()`, "Save to wake up once Cy is picked");
    check(c1.q === `Cy paid you ${row.text} today?` && same(c1.chips.map((x: Json) => x.on), [false, true]), `picked Cy: the row now asks 'Cy paid you ${row.text} today?'`, c1);
    await reviewShot(ana, "mark-paid-confirm");
    if (SHOTS) {
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await ana.eval("(() => { const r = document.querySelector('.transfer.paying'); window.scrollTo(0, r.getBoundingClientRect().top + window.scrollY - 140); return true; })()");
      await sleep(500);
      await ana.screenshot(join(SHOTS, "mark-paid-light.png"));
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    }
    await ana.tap({ button: "Save with my passkey", within: ".transfer.paying" });
    const said = await ana.waitFor<string>(errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the payment to be saved", 30_000);
    must(!said.startsWith("ERROR"), "saving the payment worked", said);
    check(said === `Saved: Cy paid you ${row.text}. It's in History under Today.`, "the line under Settle up: 'Saved: Cy paid you … It's in History under Today.'", said);
    check((await ana.passkeys()).signCount === signs + 1, "one passkey signature");
    if (SHOTS) {
      await sleep(900);
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await ana.eval("(() => { const s = document.querySelector('.settle-sec'); window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY - 70); return true; })()");
      await sleep(500);
      await ana.screenshot(join(SHOTS, "mark-paid-saved-light.png"));
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    }

    // the event: what chit_record_payment writes, signed by Ana's passkey
    const seq = (g.data.head_seq as number) + 1;
    const raw = await ok(anaMcp2, "chit_record", { after_seq: seq - 1, limit: 10 });
    const ev = (raw.data.events as Json[]).find((e) => e.seq === seq);
    const today = await ana.eval<string>("(() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })()");
    check(ev?.type === "payment" && ev.actor === "m1" && ev.sig?.alg === "webauthn", `#${seq} is a payment signed with Ana's passkey`, ev && { type: ev.type, actor: ev.actor, alg: ev.sig?.alg });
    check(
      ev && same(Object.keys(ev.body).sort(), ["amount", "currency", "date", "from", "to"]) && ev.body.from === ids.Cy && ev.body.to === ids.Ana && ev.body.currency === row.cur && ev.body.amount === row.amount && ev.body.date === today,
      "ONE payment, Cy to Ana, the row's whole amount; its body is from, to, currency, amount, date (today): nothing else",
      ev?.body,
    );
    check(!(raw.data.events as Json[]).some((e) => e.seq > seq), "nothing else was written");
    // per person: the picked member's balance moved, the other one of the party's didn't
    const after = await ok(anaMcp2, "chit_balances", { together: [] });
    const netOf = (data: Json, name: string) => netMap((data.currencies as Json[]).find((c) => c.currency === row.cur)?.net ?? [])[name] ?? 0;
    const moved = (name: string) => netOf(after.data, name) - netOf(before.data, name);
    check(
      moved("Cy") === row.amount && moved("Ana") === -row.amount && moved("Ben") === 0,
      `chit_balances per person: Cy +${row.text}, Ana -${row.text}, Ben unchanged`,
      { Cy: moved("Cy"), Ana: moved("Ana"), Ben: moved("Ben") },
    );
    // Together: the party's row is paid off (gone), and the page says what chit_balances says
    await sleep(900); // the paid row slides out
    const afterTogether = await ok(anaMcp2, "chit_balances");
    check(!(await ana.eval<Json>(tagRow(row))), "the Together row 'Ben + Cy → you' is gone from Settle up");
    check(same(await readBalances(ana), serverCards(afterTogether.data)), "page balances (Together) = chit_balances after the payment", { page: await readBalances(ana), server: serverCards(afterTogether.data) });
    const inHist = await ana.eval<string>(`document.getElementById('e${seq}')?.textContent.replace(/\\s+/g, ' ') ?? ''`);
    check(inHist.includes("Cy paid you") && inHist.includes(row.text), `History has it (#${seq}): 'Cy paid you'`, inHist.slice(0, 160));

    // Per person: a row between two people has nothing to pick: Save is ready at once (and Cancel still writes nothing)
    await ana.tap({ button: "Per person" });
    await ana.waitFor(`document.querySelector('.party-row .seg-btn[aria-pressed="true"]')?.textContent === 'Per person'`, "the Per person switch");
    const one = await ana.eval<Json>(tagRow(null));
    must(one, "per person, a Settle up row has Mark paid", await secText(ana, "Settle up"));
    await ana.tap('[data-e2e="mark-paid"]');
    const c2 = await ana.waitFor<Json>(CONFIRM, "the per-person confirm");
    check(c2.q === `${say(one.from, true)} paid ${say(one.to, false)} ${one.text} today?` && c2.chips.length === 0 && c2.asks.length === 0 && c2.save, `per person: '${say(one.from, true)} paid ${say(one.to, false)} ${one.text} today?', no chips, Save ready`, c2);
    await ana.tap({ button: "Cancel", within: ".transfer.paying" });
    await ana.waitFor("!document.querySelector('.transfer.paying')", "the confirm to close on Cancel");
    check((await ok(anaMcp2, "chit_group")).data.head_seq === seq, "Cancel writes nothing");
    await ana.tap({ button: "Together" });
  });

  // ------------------------------------------------------------ new since you last looked
  await step("e6. New since you last looked: Ana looks at History; Ben's assistant adds an expense; her next visit says 'History · 1', marks the row 'new · you owe 1,500.00' under 'New since you last looked'; a first visit marks nothing", async () => {
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    await ana.eval(`(() => { document.querySelector('.tabs [data-tab="history"]').click(); window.scrollTo(0, 0); return true; })()`);
    await sleep(2600);
    const head = (await ok(anaMcp2, "chit_group")).data.head_seq as number;
    const kept = await ana.eval<string | null>(`localStorage.getItem('chit:seen:${a.group}')`);
    check(kept === String(head), "after 2 s on History this browser keeps the highest record number it showed", { kept, head });
    check(await ana.eval<boolean>("document.querySelector('.tabs .tab-n').hidden"), "no count on the History tab: nothing new");

    const ice = await write(s.c.benMcp, "chit_add_expense", { desc: "Ice cream", currency: "ARS", total: "3000", paid_by: "Ben", split_equally: ["Ana", "Ben"] });
    const iceSeq = ice.done.data.seq as number;
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies again");
    const tab = await ana.eval<string>(`document.querySelector('.tabs [data-tab="history"]').textContent.replace(/\\s+/g, ' ').trim()`);
    check(tab === "History · 1 new", "the History tab reads 'History · 1' (one new row)", tab);
    const row = await ana.eval<Json>(`(() => { const e = document.getElementById('e${iceSeq}'); if (!e) return null; return { cls: e.className, tag: e.querySelector('.new-tag')?.textContent ?? '', day: e.closest('.day')?.querySelector('.day-head')?.textContent ?? '', marked: document.querySelectorAll('.history-sec .is-new').length }; })()`);
    check(row && /\bis-new\b/.test(row.cls) && row.tag === "new · you owe 1,500.00", "Ben's row is marked 'new · you owe 1,500.00'", row);
    check(row && /New since you last looked/.test(row.day), "its day divider says 'New since you last looked'", row);
    check(row && row.marked === 1, "only that row is marked (nothing Ana added herself)", row);
    await ana.eval(`(() => { document.querySelector('.tabs [data-tab="history"]').click(); window.scrollTo(0, 0); return true; })()`);
    await reviewShot(ana, "new-since");
    await ana.waitFor("document.querySelector('.tabs .tab-n').hidden || null", "the History count to go after 2 s on History", 8000);
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies once more");
    check((await ana.eval<number>("document.querySelectorAll('.history-sec .is-new').length")) === 0, "once looked at, the next visit marks nothing");

    // a first visit in this browser has nothing to compare with
    const first = await openPhone(ctx, "first visit");
    await first.goto(a.dash);
    must((await dashboardReady(first)).ok, "the dashboard verifies on a first visit");
    const fv = await first.eval<Json>(`({ marks: document.querySelectorAll('.is-new').length, tab: document.querySelector('.tabs [data-tab="history"]').textContent.trim() })`);
    check(fv.marks === 0 && fv.tab === "History", "a first visit marks nothing; the tab says just 'History'", fv);
  });

  // ------------------------------------------------------------ a connector link that runs out soon
  await step("e7. Two weeks before her links run out: the Group tab gets a dot; My links says 'Your assistant link stops working in N days' with New connector link beside it", async () => {
    const today = await ana.eval<Json>(`({ note: !!document.querySelector('.link-expiry'), dot: !document.querySelector('.tabs .tab-dot').hidden })`);
    check(!today.note && !today.dot, "with 90 days left: no note, no dot", today);
    // a browser whose clock runs 80 days ahead, with Ana's passkey: her newest link (90 days) has about 10 left
    const { credentials } = await ana.send("WebAuthn.getCredentials", { authenticatorId: ana.authenticatorId });
    const c0 = credentials[0];
    const later = await openPhone(ctx, "Ana, 80 days on");
    await later.send("WebAuthn.addCredential", {
      authenticatorId: later.authenticatorId,
      credential: { credentialId: c0.credentialId, isResidentCredential: true, rpId: c0.rpId, privateKey: c0.privateKey, userHandle: c0.userHandle, signCount: c0.signCount },
    });
    await later.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "(() => { const D = Date, shift = 80 * 864e5; class Later extends D { constructor(...a) { super(...(a.length ? a : [D.now() + shift])); } static now() { return D.now() + shift; } } window.Date = Later; })();",
    });
    await later.goto(a.dash);
    must((await dashboardReady(later)).ok, "the dashboard verifies with the clock ahead");
    await later.tap({ button: "This is me: use my passkey" });
    must((await later.waitFor<string | boolean>(errorOr("#app", "!!document.querySelector('#link-label') || null"), "Ana's links after 'This is me'")) === true, "'This is me' found Ana's passkey");
    const w = await later.waitFor<Json>(
      `(() => { const w = document.querySelector('.link-expiry'); if (!w) return null; return { text: w.innerText.replace(/\\s+/g, ' ').trim(), buttons: [...w.querySelectorAll('button')].map((b) => b.textContent.trim()), info: w.classList.contains('info'), dot: !document.querySelector('.tabs .tab-dot').hidden, tab: document.querySelector('.tabs [data-tab="group"]').textContent }; })()`,
      "the link expiry note",
    );
    check(/^Your assistant link stops working in (9|10) days\b/.test(w.text) && w.buttons.includes("New connector link") && w.info, "My links: 'Your assistant link stops working in 10 days', calm, with New connector link", w);
    check(w.dot && /runs out soon/.test(w.tab), "the Group tab carries a small dot (read as 'your assistant link runs out soon')", w);
    if (SHOTS) {
      await later.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await later.eval("(() => { const w = document.querySelector('.link-expiry'); window.scrollTo(0, w.getBoundingClientRect().top + window.scrollY - 200); return true; })()");
      await sleep(400);
      await later.screenshot(join(SHOTS, "link-expiry-light.png"));
      await later.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  // ------------------------------------------------------------ m. a create code: a friend starts her own group
  await step("m. The owner mints a create code; Dana opens /new#code=… and starts 'Dana's flat'; the code then works no more; the list never shows it", async () => {
    const owner = { "x-create-key": ctx.env.createKey, "content-type": "application/json" };
    const minted = await fetch(`${ctx.origin}/api/create-codes`, { method: "POST", headers: owner, body: JSON.stringify({ label: "for Dana" }) });
    const m = (await minted.json()) as Json;
    must(minted.status === 201 && typeof m.code === "string" && m.link === `${ctx.origin}/new#code=${m.code}`, "minting a create code with the create key", { status: minted.status, link: typeof m.link });
    check((await fetch(`${ctx.origin}/api/create-codes`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status === 401, "minting without the create key is refused");
    const dana = await openPhone(ctx, "Dana");
    await dana.goto(`${ctx.origin}/`);
    const first = await dana.waitFor<string>("document.querySelector('.home-first')?.innerText || null", "the start page's line for a phone with no groups");
    check(/^Got an invite link\? Open it on this phone\./.test(first) && /start your own group/.test(first), "no groups yet: the start page says to open an invite link here (and a start-your-own link works too)", first);
    await reviewShot(dana, "home-no-groups");
    await dana.goto(`${ctx.origin}/new`);
    await dana.waitFor("document.querySelector('#create-code') && document.querySelector('#g-name')", "the bare /new form with its code field");
    await dana.goto(m.link);
    await dana.waitFor("document.querySelector('#g-name') && document.querySelector('#me-name')", "the create form from the code link");
    check(!(await dana.eval<boolean>("!!document.querySelector('#create-code')")), "from the link, no code to paste");
    check(/Start your own group/.test(await dana.eval<string>("document.querySelector('h1')?.innerText ?? ''")), "the page says 'Start your own group'");
    await reviewShot(dana, "create-with-code");
    await dana.type("#g-name", "Dana's flat");
    await dana.type("#me-name", "Dana");
    await dana.tap({ button: "Create group" });
    const link = await dana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Dana's connector link after Create group", 30_000);
    must(!link.startsWith("ERROR"), "creating a group with the code worked", link);
    const r = await dashboardReady(dana);
    check(r.ok && /^VERIFIED 1 record\b/i.test(r.badge), "Dana's new dashboard shows the verified badge with 1 record", r.badge);
    const welcome = await dana.eval<string>("document.querySelector('.welcome')?.innerText.replace(/\\s+/g, ' ') ?? ''");
    check(/Welcome, Dana/.test(welcome) && /Dana's flat is set up/.test(welcome), "the welcome greets Dana as the admin of Dana's flat", welcome.slice(0, 200));
    const danaGroup = /\/g\/([A-Za-z0-9_-]{16,32})#/.exec(await dana.eval<string>("location.href"))?.[1];
    await reviewShot(dana, "after-create-with-code");
    // used up: the server refuses it like a wrong key, and the same link on her phone says so before any passkey
    const again = await fetch(`${ctx.origin}/api/groups`, { method: "POST", headers: { "x-create-code": m.code, "content-type": "application/json" }, body: "{}" });
    check(again.status === 401, "the used code is refused (401, as a wrong key)", again.status);
    await dana.goto(m.link);
    const msg = await dana.waitFor<string>("document.querySelector('.message h1')?.textContent || null", "the 'already used' message");
    check(/already started a group with this link/.test(msg), "reopening the link on her phone: 'You already started a group with this link'", msg);
    const list = await fetch(`${ctx.origin}/api/create-codes`, { headers: owner });
    const listText = await list.text();
    const row = (JSON.parse(listText).codes as Json[]).find((c) => c.label === "for Dana");
    check(list.status === 200 && row?.used && row.group === danaGroup && !listText.includes(m.code), "the owner's list: 'for Dana' used, for her group; never the code", row);
  });

  // ------------------------------------------------------------ n. one connector link for all of a person's groups
  const n = await step("n. Ana starts a second group, 'Ski week'; on its Group tab she pastes her laptop link into 'Use my existing link here too' (one passkey tap); that link then lists both groups and writes to the one named", async () => {
    await ana.goto(`${ctx.origin}/new#${ctx.env.createKey}`);
    await ana.waitFor("document.querySelector('#g-name') && document.querySelector('#me-name')", "the create form");
    await ana.type("#g-name", "Ski week");
    await ana.type("#me-name", "Ana");
    await ana.tap({ button: "Create group" });
    const made = await ana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Ski week's connector link after Create group", 30_000);
    must(!made.startsWith("ERROR"), "creating the second group worked", made);
    const dash = await ana.eval<string>("location.href");
    const ski = /\/g\/([A-Za-z0-9_-]{16,32})#/.exec(dash)?.[1];
    must(ski && ski !== a.group, "a second group with its own id", ski);
    const offer = await ana.waitFor<string>("document.querySelector('.reuse-card')?.textContent.replace(/\\s+/g, ' ').trim() || null", "the 'Use my existing link here too' card on the Group tab");
    check(
      /^Already use Chit in your assistant\?/.test(offer) && /It will add entries here as Ana\./.test(offer) && !/mcp\//.test(offer),
      "the card asks for the link she already uses, says it adds entries here as Ana, and shows no link itself",
      offer,
    );
    check(
      await ana.eval<boolean>("(() => { const raw = localStorage.getItem('chit:links') || ''; return raw.length > 2 && !raw.includes('proof'); })()"),
      "this phone keeps its links without any proof or secret",
    );
    check(await ana.eval<boolean>(hasButton("New connector link")), "'New connector link' stays beside it");
    check(await ana.eval<boolean>("(() => { const i = document.querySelector('#reuse-link'); return !!i && !i.getClientRects().length; })()"), "the paste field stays closed until she asks for it");
    const shots = async (name: string) => {
      if (!SHOTS) return;
      await ana.eval(`(() => { document.querySelector('.tabs [data-tab="group"]').click(); return true; })()`);
      await sleep(100);
      for (const scheme of ["light", "dark"]) {
        await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        await ana.eval("(() => { const c = document.querySelector('.reuse-card'); window.scrollTo(0, c.getBoundingClientRect().top + window.scrollY - 120); return true; })()");
        await sleep(300);
        await ana.screenshot(join(SHOTS, `${name}-${scheme}.png`));
      }
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    };
    await shots("reuse-link");
    await ana.tap({ button: "Use my existing link here too" });
    const field = await ana.waitFor<Json>(
      "(() => { const i = document.querySelector('#reuse-link'); return i && i.getClientRects().length ? { type: i.type, auto: i.autocomplete, label: i.closest('label')?.textContent.trim() } : null; })()",
      "the 'Paste your connector link' field",
    );
    check(field.type === "password" && field.auto === "off" && /^Paste your connector link/.test(field.label), "a masked field, autocomplete off: 'Paste your connector link'", field);
    check(
      await ana.eval<boolean>("[...document.querySelectorAll('.reuse-card button')].filter((b) => b.textContent.trim() === 'Use my existing link here too').every((b) => !b.getClientRects().length)"),
      "the button that opened it is out of the way",
    );
    await shots("reuse-link-paste");
    const before = await ana.passkeys();
    await ana.type("#reuse-link", e2.link2);
    await ana.tap({ button: "Add it here with my passkey" });
    const done = await ana.waitFor<string>(
      errorOr(".reuse-card", "document.querySelector('.reuse-card.done')?.textContent.replace(/\\s+/g, ' ').trim() || null"),
      "the link working in Ski week too",
      30_000,
    );
    must(!done.startsWith("ERROR"), "using her link in Ski week worked", done);
    check(/^Your link works here too/.test(done) && /It adds entries here as Ana\./.test(done) && /say its name/.test(done), "it says the link works here too, as Ana, and to name the group in the chat", done);
    const after = await ana.passkeys();
    check(after.signCount === before.signCount + 1, "one passkey signature", { before: before.signCount, after: after.signCount });
    check(
      await ana.eval<boolean>(`(() => { const raw = localStorage.getItem('chit:links') || ''; return !raw.includes(${JSON.stringify(e2.link2.slice(-43))}) && !raw.includes('proof') && !document.body.innerHTML.includes(${JSON.stringify(e2.link2.slice(-43))}); })()`),
      "the pasted link is kept nowhere on the phone (not stored, not on the page)",
    );
    const mine = await secText(ana, "My links");
    check(/Claude on my laptop active/.test(mine) && /Claude connector active/.test(mine), "Ski week's My links lists her laptop link beside the group's own first link", mine);
    if (SHOTS) {
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await ana.eval("(() => { const c = document.querySelector('.reuse-card'); window.scrollTo(0, c.getBoundingClientRect().top + window.scrollY - 120); return true; })()");
      await sleep(300);
      await ana.screenshot(join(SHOTS, "reuse-link-done.png"));
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    }

    // the same /mcp link (her laptop's): both groups, the default, and a write into the one named
    const laptop = await connect(ctx, e2.link2);
    const g = await ok(laptop, "chit_group");
    check(same((g.data.groups ?? []).map((x: Json) => x.name), ["Test trip", "Ski week"]), "chit_group with no group lists both groups", g.data.groups);
    check(/^This link is in 2 groups\. Pass group \(its name\) to choose; left out, it is the default\./.test(g.text), "its text starts 'This link is in 2 groups'", g.text.split("\n")[0]);
    check(g.data.default_group?.name === "Test trip", "the default is Test trip (this link's newest entry is there)", g.data.default_group);
    const tripHead = (await ok(laptop, "chit_group", { group: "Test trip" })).data.head_seq;
    const args = { group: "ski week", desc: "Lift passes", currency: "EUR", total: "120", split_equally: ["me"] };
    const preview = await ok(laptop, "chit_add_expense", args);
    must(preview.data?.status === "preview", "the write first comes back as a preview", preview.text);
    const wrote = await ok(laptop, "chit_add_expense", { ...args, confirmed: true, confirm_token: preview.data.confirm_token });
    must(wrote.data?.status === "recorded", "the write is recorded", wrote.text);
    check(wrote.data.group_id === ski && wrote.data.group_name === "Ski week", "it went into Ski week (named in any letter case)", { id: wrote.data.group_id === ski, name: wrote.data.group_name });
    check(new RegExp(`\\nGroup: Ski week\\nRecord #${wrote.data.seq} · `).test(wrote.text), "the result names the group: 'Group: Ski week'", wrote.text.split("\n").slice(-3));
    check((await ok(laptop, "chit_group", { group: "Test trip" })).data.head_seq === tripHead, "Test trip got nothing");
    const bad = await tool(laptop, "chit_balances", { group: "Dana's flat" });
    check(bad.isError && bad.text === `group: "Dana's flat" is not one of this link's groups. This link's groups: Test trip, Ski week.`, "a group the link is not in is refused, and nothing of it shows", bad.text);
    await ana.goto(dash);
    const r = await dashboardReady(ana);
    check(r.ok && /^VERIFIED 3 records\b/i.test(r.badge), "Ski week verifies on her phone with 3 records (start, her link, the lift passes)", r.badge);
    check(await ana.eval<boolean>("document.getElementById('app').textContent.includes('Lift passes')"), "the lift passes are on Ski week's page (History)");
    return { ski, dash };
  });

  // ------------------------------------------------------------ o. a shared assistant account: who said it
  await step("o. Ben and Cy share one assistant account: Ben's link writes what Cy says (said_by); chit_group says the link is shared; the page shows 'added by Ben for Cy' and 'Added by Ben, said by Cy'", async () => {
    const museum = await write(benMcp, "chit_add_expense", { desc: "Museum tickets", currency: "USD", total: "36", paid_by: "me", split_equally: ["Ana", "Ben", "Cy"], said_by: "cy" });
    check(museum.preview.text.includes(`Said by Cy through Ben's link ("me" is Cy).`), "the preview says who said it and who 'me' is", museum.preview.text);
    const me = museum.done.data.entry;
    check(me.actor === "m2" && me.said_by_name === "Cy" && same(me.paid.map((p: Json) => p.member), ["m3"]), "logged by Ben's link, said by Cy, 'me' paid = Cy", { actor: me.actor, said: me.said_by_name, paid: me.paid });
    const bikes = await write(benMcp, "chit_add_expense", { desc: "Bike rental", currency: "USD", total: "30", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"], said_by: "Cy" });
    const unknown = await tool(benMcp, "chit_add_expense", { desc: "x", currency: "USD", total: "1", split_equally: ["Ben"], said_by: "Dana" });
    check(unknown.isError && /said_by/.test(unknown.text) && /Ana/.test(unknown.text) && /Cy/.test(unknown.text), "an unknown said_by is an error that names the members", unknown.text);
    const g = await ok(benMcp, "chit_group");
    const shared = "This link is shared: entries were said by Ben and Cy before. Tell who is typing from the chat and pass said_by when it is not the link's owner; don't ask unless it changes who owes what between people who do not settle as one.";
    check(g.text.includes(shared), "chit_group says the link is shared, by whom", g.text);
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "Test trip verifies on Ana's phone");
    const row = (seq: number) =>
      ana.eval<Json>(`(() => { const e = document.getElementById('e${seq}'); return e ? { face: e.querySelector('summary').textContent.replace(/\\s+/g, ' ').trim(), foot: e.querySelector('.foot .foot-who')?.textContent.replace(/\\s+/g, ' ').trim() ?? '' } : null; })()`);
    const m = await row(museum.done.data.seq);
    check(m && /added by Ben for Cy/.test(m.face) && /^Added by Ben, said by Cy, /.test(m.foot), "Cy paid what Cy said: the row still says 'added by Ben for Cy' (Ben's link signed it); opened: 'Added by Ben, said by Cy'", m);
    const b = await row(bikes.done.data.seq);
    check(b && /added by Ben for Cy/.test(b.face) && /^Added by Ben, said by Cy, /.test(b.foot), "Ana paid, Cy said it: the row says 'added by Ben for Cy'", b);
  });

  // ------------------------------------------------------------ p. the main currency: the group's choice
  await step("p. Ana chooses the main currency on the Group tab (EUR, one passkey signature): the header and 'Show in' follow it, chit_balances agrees, chit_group says who chose it", async () => {
    await ana.goto(a.dash);
    const r0 = await dashboardReady(ana);
    must(r0.ok, "Test trip verifies on Ana's phone");
    // before: nobody chose one; the page and chit_group fall back to the same currency (ledger.mainCurrencyOf)
    const row = () =>
      ana.eval<Json>(`(() => { ${PAGE_HELPERS} const s = secBy('Main currency'); if (!s) return null; const c = s.querySelector('#main-cur'); return { text: s.innerText.replace(/\\s+/g, ' ').trim(), cur: c?.dataset.cur ?? '', set: c?.dataset.set ?? '' }; })()`);
    // review-only pictures of the row (E2E_SHOTS): light and dark, at the phone's width
    const mcShots = async (name: string) => {
      if (!SHOTS) return;
      for (const scheme of ["light", "dark"]) {
        await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        await ana.eval(`(() => { ${PAGE_HELPERS} const s = secBy('Main currency'); window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY - 80); return true; })()`);
        await sleep(300);
        await ana.screenshot(join(SHOTS, `${name}-${scheme}.png`));
      }
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    };
    const g0 = await ok(benMcp, "chit_group");
    const before = await row();
    await mcShots("main-currency-unset");
    check(before && before.cur === r0.auto && before.set === "false" && /Not chosen yet\./.test(before.text) && /Choose/.test(before.text), `Group tab: 'Main currency' not chosen yet, totals use ${r0.auto} for now, a Choose button`, before);
    check(g0.text.includes(`Main currency: not set (totals use ${r0.auto}, `) && g0.data.main_currency?.currency === r0.auto, "chit_group falls back to the same currency as the page", { page: r0.auto, mcp: g0.data.main_currency });
    must(r0.auto !== "EUR", "EUR is not already what totals use", r0.auto);

    await ana.tap({ button: "Choose", within: ".main-cur-sec" });
    await ana.waitFor("document.querySelector('.mc-pick .mc-chips [data-cur=\"EUR\"]') && document.getElementById('mc-code')", "the main-currency picker to open");
    const chips = await ana.eval<string[]>("[...document.querySelectorAll('.mc-chips .seg-btn')].map((b) => b.dataset.cur)");
    check(chips.includes("ARS") && chips.includes("EUR") && chips.includes("USD"), "the picker offers the currencies in use", chips);
    const signs = (await ana.passkeys()).signCount;
    await ana.tap('.mc-chips [data-cur="EUR"]');
    check((await ana.eval<string>("document.getElementById('mc-code').value")) === "EUR", "tapping EUR fills in the code");
    await mcShots("main-currency-picker");
    await ana.tap({ button: "Save with my passkey", within: ".main-cur-sec" });
    const said = await ana.waitFor<string>(
      `(() => { const s = document.querySelector('.main-cur-sec .status'); const t = s?.textContent.trim() ?? ''; return s && (s.classList.contains('ok') || s.classList.contains('error')) && t ? (s.classList.contains('error') ? 'ERROR: ' + t : t) : null; })()`,
      "the main currency to be signed",
      30_000,
    );
    must(!said.startsWith("ERROR"), "signing the main currency worked", said);
    check(said === "Saved. Totals show in EUR now, for everyone in the group.", "it says what changed, for whom", said);
    check((await ana.passkeys()).signCount === signs + 1, "one passkey signature");
    const after = await row();
    check(after && after.cur === "EUR" && after.set === "true" && /The group's choice for totals\./.test(after.text) && /Chosen by you on \d{1,2} [A-Z][a-z]{2}( \d{4})?, note #\d+\./.test(after.text) && /Change/.test(after.text), "the row: EUR, chosen by you on <day>, note #N, and Change", after);
    await mcShots("main-currency-set");
    const width = await ana.eval<number>("document.documentElement.scrollWidth");
    check(width <= PHONE.width, "the Group tab still fits 390 px with the main currency row (no sideways scroll)", width);

    // the totals follow: Show in moves to EUR (Ana's own earlier tap on 'Each currency' gives way to the choice she just made)
    const showIn = await ana.eval<string>("document.getElementById('show-in')?.dataset.value ?? ''");
    check(showIn === "EUR", "'Show in' is EUR now", showIn);
    const hero = await ana.eval<string>("document.querySelector('.standing .st-amt')?.textContent.replace(/\\s+/g, ' ').trim() ?? ''");
    check(/ EUR$/.test(hero), "the header's big number is in EUR", hero);
    const bal = await ok(benMcp, "chit_balances");
    const conv = await readConverted(ana);
    check(bal.data.converted?.currency === "EUR" && conv && conv.cur === "EUR" && same(conv.net, netMap(bal.data.converted.net)), "page EUR = chit_balances with no arguments (the main currency)", { page: conv?.net, server: bal.data.converted?.net });
    const g1 = await ok(benMcp, "chit_group");
    const noteSeq = g1.data.main_currency?.seq;
    check(new RegExp(`\\nMain currency: EUR \\(set by Ana, \\d{1,2} [A-Z][a-z]{2}( \\d{4})?, note #${noteSeq}\\)\\n`).test(g1.text) && g1.data.notes?.[0]?.text === "Main currency: EUR", "chit_group: 'Main currency: EUR (set by Ana, <day>, note #N)', the note's text 'Main currency: EUR'", g1.text.split("\n").find((l) => l.startsWith("Main currency")));
    check(/note #\d+\./.test(after.text) && after.text.includes(`note #${noteSeq}.`), "the page and chit_group name the same note", { page: after.text, noteSeq });

    // a fresh visit starts in EUR too, and the note says what it did
    await ana.goto(a.dash);
    const r1 = await dashboardReady(ana);
    check(r1.ok && r1.auto === "EUR", "reloaded: 'Show in' starts in EUR", r1.auto);
    const notes = await secText(ana, "Notes");
    check(/Main currency from here on: EUR\. Totals show in it\./.test(notes), "Notes: 'Main currency from here on: EUR'", notes);
    await reviewShot(ana, "main-currency");
  });

  // ------------------------------------------------------------ q. a new group is born in the person's own currency
  await step("q. Ana types 'usd' as Ski week's main currency; her next new group starts with USD filled in and is born with it: chit_group and the page say USD from record #1, with no extra passkey prompt", async () => {
    // a choice on a Group tab is remembered on this phone (typed in the 3-letter field this time)
    await ana.goto(n.dash);
    must((await dashboardReady(ana)).ok, "Ski week verifies on Ana's phone");
    await ana.tap({ button: "Choose", within: ".main-cur-sec" });
    await ana.waitFor("document.getElementById('mc-code')", "the main-currency picker on Ski week");
    await ana.type("#mc-code", "usd");
    check((await ana.eval<string>("document.getElementById('mc-code').value")) === "USD", "the field takes 'usd' as USD");
    await ana.tap({ button: "Save with my passkey", within: ".main-cur-sec" });
    const saved = await ana.waitFor<string>(
      `(() => { const s = document.querySelector('.main-cur-sec .status'); const t = s?.textContent.trim() ?? ''; return s && (s.classList.contains('ok') || s.classList.contains('error')) && t ? (s.classList.contains('error') ? 'ERROR: ' + t : t) : null; })()`,
      "Ski week's main currency to be signed",
      30_000,
    );
    must(!saved.startsWith("ERROR"), "choosing USD on Ski week worked", saved);

    // the create page starts with it
    await ana.goto(`${ctx.origin}/new#${ctx.env.createKey}`);
    const prefilled = await ana.waitFor<string>("(() => { const i = document.getElementById('g-cur'); return i && !i.closest('.field').hidden ? i.value : null; })()", "the create form's 'Main currency' field");
    check(prefilled === "USD", "the new group's 'Main currency' starts as USD (her last choice on this phone)", prefilled);
    const pk0 = await ana.passkeys();
    await ana.type("#g-name", "Lake weekend");
    await ana.type("#me-name", "Ana");
    await ana.tap({ button: "Create group" });
    const link = await ana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "the connector link after Create group", 30_000);
    must(!link.startsWith("ERROR"), "creating Lake weekend worked", link);
    const pk1 = await ana.passkeys();
    check(pk1.count === pk0.count + 1 && pk1.signCount - pk0.signCount === a.createSigns, `no extra passkey prompt: one passkey made and the same signatures as creating Test trip (${a.createSigns})`, { before: pk0, after: pk1, testTrip: a.createSigns });

    // on record from #1: the genesis carries it, chit_group says who chose it, the page agrees
    const r = await dashboardReady(ana);
    check(r.ok && /^VERIFIED 1 record\b/i.test(r.badge), "Lake weekend verifies with 1 record", r.badge);
    const lake = await connect(ctx, link);
    const g = await ok(lake, "chit_group");
    check(g.text.includes("\nMain currency: USD (chosen by Ana when the group was created)\n") && g.data.head_seq === 1, "chit_group: 'Main currency: USD (chosen by Ana when the group was created)' at head #1", g.text.split("\n").find((l) => l.startsWith("Main currency")));
    check(same(g.data.main_currency, { currency: "USD", set: true, seq: 1, by: "m1", by_name: "Ana", at_creation: true }), "chit_group data: set at creation, record #1", g.data.main_currency);
    const rec = await ok(lake, "chit_record", { after_seq: 0, limit: 5 });
    check(rec.data.events[0]?.type === "genesis" && rec.data.events[0]?.body.main_currency === "USD", "the genesis itself carries main_currency USD", rec.data.events[0]?.body);
    const card = await ana.eval<Json>(`(() => { ${PAGE_HELPERS} const s = secBy('Main currency'); const c = s && s.querySelector('#main-cur'); return s ? { text: s.innerText.replace(/\\s+/g, ' ').trim(), cur: c?.dataset.cur ?? '', set: c?.dataset.set ?? '' } : null; })()`);
    check(card && card.cur === "USD" && card.set === "true" && /Chosen by you when the group was created\./.test(card.text), "the Group tab: USD, 'Chosen by you when the group was created.'", card);
  });

  // ------------------------------------------------------------ f. tamper
  await step("f. Tamper: one amount changed in the stored JSON is caught: red banner on the phones, the server refuses", async () => {
    await stopProcess(ctx.server);
    ctx.server = null;
    const db = new DatabaseSync(ctx.env.dbPath);
    try {
      const row = db.prepare("SELECT json FROM events WHERE group_id = ? AND seq = ?").get(a.group, d.paySeq) as { json: string } | undefined;
      must(row, "the payment event is in the DB");
      const ev = JSON.parse(row.json);
      must(ev.type === "payment" && ev.body.amount === 5000, "it is Ben's 50.00 USD payment", ev.body);
      ev.body.amount = 9000; // 50.00 -> 90.00 USD; still a valid payment, only the signature no longer matches
      // The one UPDATE this project allows: on the test's own temp DB, to prove tampering is caught.
      db.prepare("UPDATE events SET json = ? WHERE group_id = ? AND seq = ?").run(JSON.stringify(ev), a.group, d.paySeq);
    } finally {
      db.close();
    }
    ctx.server = await startServer(ctx.env);
    line("INFO", `   changed #${d.paySeq} (payment 50.00 -> 90.00 USD) in the DB and restarted the server`);

    const st = await mcpStatus(s.c.link);
    check(st.status !== 200, "the server refuses MCP on the tampered group (Ben's link, only in it)", st);
    line("INFO", `   server, MCP on the tampered group: HTTP ${st.status} ${st.body.slice(0, 200)}`);
    // Ana's laptop link is in Ski week too: it goes on there. It came into Test trip (step e) after #8, the last entry
    // there that still verifies, so as far as that record shows it was never in Test trip: the group stays invisible
    // to it (not even named as not usable), and the link is a one-group link again (a group the link is named in
    // while the record is broken is in the server tests)
    const laptop = await connect(ctx, e2.link2);
    const g = await ok(laptop, "chit_group");
    check(
      g.data.name === "Ski week" && g.data.groups === undefined && g.data.unverified_groups === undefined && !/Test trip/.test(g.text),
      "a link in two groups, one record broken before the link came in: the other group goes on, alone; Test trip is not named",
      { name: g.data.name, groups: g.data.groups, unverified: g.data.unverified_groups },
    );
    const refused = await tool(laptop, "chit_balances", { group: "Test trip" });
    check(refused.isError && refused.text === `group: "Test trip" is not one of this link's groups. This link's groups: Ski week.`, "naming Test trip is refused like any group the link is not in", refused.text);
    const skiStill = await fetch(`${ctx.origin}/api/g/${n.ski}/events?after=0`, { headers: { "x-view-key": /#([A-Za-z0-9_-]+)$/.exec(n.dash)![1]! } });
    check(skiStill.status === 200, "Ski week is still served", skiStill.status);
    const rest = await fetch(`${ctx.origin}/api/g/${a.group}/events?after=0`, { headers: { "x-view-key": a.viewKey } });
    line("INFO", `   server, GET events on the tampered group: HTTP ${rest.status}`);

    // Ana's phone holds a full verified copy: it must see the server's record no longer matches it
    await ana.goto(a.dash);
    const ra = await dashboardReady(ana);
    check(!ra.ok, "Ana's phone: no verified badge", ra.badge);
    check(ra.banners.length > 0, "Ana's phone: a red banner", ra);
    line("INFO", `   Ana's phone: badge "${ra.badge}" · banner "${ra.banners.join(" | ")}"`);
    await reviewShot(ana, "tamper-ana");

    // "trust the server's record" must not turn a forged record green
    const trust = "The group rebuilt it on purpose: trust the server's record";
    if (await ana.eval<boolean>(hasButton(trust))) {
      const dialogs = ana.dialogs.length;
      await ana.tap({ button: trust });
      await sleep(1500); // the confirm is accepted by the dialog handler; the page re-folds the server's record
      const after = await ana.eval<Json>(
        "({ ok: !!document.querySelector('.badge.ok'), badge: document.querySelector('.badge')?.innerText.replace(/\\s+/g, ' ') ?? '', banners: [...document.querySelectorAll('.banner.bad')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()) })",
      );
      check(ana.dialogs.length === dialogs + 1, "trusting the server's record asks to confirm first", ana.dialogs.slice(dialogs));
      check(!after.ok && after.banners.length > 0, "after 'trust the server's record' on a forged record: still no verified badge, still a red banner", after);
      const why = await ana.waitFor<string>("document.querySelector('.banner.bad .accept-why')?.innerText.replace(/\\s+/g, ' ').trim() || null", "the reason it did not switch");
      check(/^Not switched: The server's record does not verify \(entry #\d+ doesn't check out/.test(why) && /keeps its own copy/.test(why), "the page says why it kept this phone's copy (acceptCurrent's reason)", why);
      const said = after.banners.join(" ");
      check((said.match(/The server's record does not verify/g) ?? []).length === 1, "the reason is said once, not twice", said);
      line("INFO", `   Ana after tapping "trust the server's record": badge "${after.badge}" · banner "${after.banners.join(" | ").slice(0, 200)}"`);
      await reviewShot(ana, "tamper-ana-trusted");
    }

    // Ben's and Cy's phones hold copies from their joins on; a fresh phone has none: all must flag the bad entry
    for (const p of [ben, cyStep.cy, await openPhone(ctx, "fresh phone")]) {
      await p.goto(a.dash);
      const r = await p.waitFor<Json>(
        `(() => {
          const badge = document.querySelector('.badge');
          const msg = document.querySelector('.message h1, #app > .banner.bad');
          if (document.querySelector('#app > .loading')) return null;
          if (!badge && !msg) return null;
          return { ok: !!badge && badge.classList.contains('ok'), badge: badge ? badge.innerText.replace(/\\s+/g, ' ') : '', banners: [...document.querySelectorAll('.banner.bad, .message')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()) };
        })()`,
        "the dashboard to finish checking",
        30_000,
      );
      check(!r.ok, `${p.name}: no verified badge`, r.badge);
      check(r.banners.length > 0, `${p.name}: a red banner or error`, r);
      line("INFO", `   ${p.name}: badge "${r.badge}" · "${r.banners.join(" | ")}"`);
      await reviewShot(p, `tamper-${p.name.replace(/\s+/g, "-")}`);
    }
  });
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "chit-e2e-"));
  let chrome: { proc: ChildProcess; cdp: Cdp } | null = null;
  let ctx: Ctx | null = null;
  let server: ChildProcess | null = null;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    for (const c of ctx?.clients ?? []) await c.close().catch(() => {});
    if (chrome) {
      await chrome.cdp.send("Browser.close", {}, undefined, 3000).catch(() => {});
      chrome.cdp.close();
      await stopProcess(chrome.proc, "SIGTERM", 3000);
    }
    await stopProcess(ctx?.server ?? server);
    rmSync(tmp, { recursive: true, force: true });
  };
  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await step("0. build the web bundle (npm run build:web)", async () => {
      try {
        execFileSync("npm", ["run", "--silent", "build:web"], { cwd: ROOT, stdio: "pipe" });
      } catch (err) {
        const e = err as { stderr?: Buffer; stdout?: Buffer };
        throw new Error(`build failed: ${e.stderr?.toString() || e.stdout?.toString() || String(err)}`);
      }
    });
    const port = await freePort();
    const env: ServerEnv = { port, origin: `http://localhost:${port}`, dbPath: join(tmp, "chit.sqlite"), createKey: randomText(40) };
    server = await step(`0. start the server on ${env.origin} with a temp DB`, () => startServer(env));
    const gb = freeDiskGb();
    if (gb < MIN_FREE_GB) {
      line("FAIL", `only ${gb.toFixed(1)} GB free on / (need ${MIN_FREE_GB}): not starting Chrome`);
      failures++;
      return;
    }
    chrome = await step(`0. launch headless Chrome (${gb.toFixed(0)} GB free)`, async () => {
      const c = await launchChrome(join(tmp, "chrome-profile"));
      line("INFO", `   ${c.version}`);
      return c;
    });
    ctx = { origin: env.origin, env, cdp: chrome.cdp, phones: [], clients: [], server };
    await flow(ctx);
  } catch (err) {
    if (!(err instanceof StepFailed)) {
      failures++;
      line("FAIL", `unexpected: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  } finally {
    if (ctx) {
      for (const p of ctx.phones) {
        if (p.errors.length) process.stdout.write(`\n${p.name}'s browser console (errors and warnings):\n  ${p.errors.slice(-15).join("\n  ")}\n`);
      }
    }
    if (failures && ctx) {
      const bad = serverLog.filter((l) => /"status":(4|5)\d\d|error/.test(l)).slice(-15);
      if (bad.length) process.stdout.write(`\nserver log (errors):\n  ${bad.join("\n  ")}\n`);
    }
    await cleanup();
    for (const n of notes) line("INFO", n);
    process.stdout.write(failures ? `\n${failures} check(s) FAILED\n` : "\nall steps passed\n");
    process.exitCode = failures ? 1 : 0;
  }
}

await main();
