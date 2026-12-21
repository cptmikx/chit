// End to end: the real server, real headless Chrome driven over the DevTools protocol, real WebAuthn (a virtual
// authenticator per person), and the MCP SDK client on the connector links the pages hand out.
//
//   npm run e2e        (needs Google Chrome; macOS path below, or CHROME=/path/to/chrome)
//
// People: Ana (creates the group, invites on the dashboard with her passkey), Ben (joins), Cy (invited; her link is
// re-issued, then she joins as the same member), Eli (invited, then cancelled), Dana (starts her own group with a
// one-time create code). A fake Base node (JSON-RPC over node:http, in this process) stands in for the public one the
// server looks crypto payments up on (CHAIN_LOOKUP, step u). Fix, Delete and Mark paid for a part run in a group of
// their own, "Bike trip" (steps y0-y2). Screenshots go to docs/screens/ with --screens, else to the temp folder. Then a second server, in this process, with market rates on
// and a faked rate source (no network): the add form, Mark paid (also in the view in one currency) and a stalled source
// (steps r0-r6). Then tabs, two
// people and no group, on a third server with TAB_WRITES and MEMBER_TABS on (scripts/e2e-tabs.ts, steps t0-t10;
// E2E_ONLY=tabs runs only those). Then a group with people, started from the assistant, on a fourth server with
// MEMBER_GROUPS on (scripts/e2e-groups.ts, steps g0-g10; E2E_ONLY=groups runs only those).
// Everything temporary (DB, Chrome profile) lives in one temp folder that is deleted at the end, pass or fail.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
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
import { dayText } from "../src/core/show.ts";
import { startServer as startInProcess, type Running } from "../src/server/main.ts";
import { readable } from "./readable.ts";
import { tabsFlow, type PhoneLike, type TabKit } from "./e2e-tabs.ts";
import { groupsFlow } from "./e2e-groups.ts";
import { FakeBase } from "../test/fake-base.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHROME = process.env.CHROME ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome");
// the README's screenshots: only `npm run e2e:screens` refreshes them, any other run leaves the repo as it is
const SCREENS = process.argv.includes("--screens") ? join(ROOT, "docs", "screens") : join(tmpdir(), "chit-e2e-screens");
const MIN_FREE_GB = 2;
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
/** The README's two phone pictures (dashboard-light/dark.png here, home.png in e2e-tabs.ts): a little taller than PHONE,
 * so the "You've seen up to here" line under the first rows is in the frame whole, with its room. */
const README_FRAME = { ...PHONE, height: 880 };
/** In the frame whole, or not in it at all: the seen line is never cut by the picture's edge. */
const SEEN_LINE_WHOLE = `(() => { const l = document.querySelector(".seen-line"); if (!l) return true; const b = l.getBoundingClientRect(); return b.bottom <= innerHeight - 4 || b.top >= innerHeight; })()`;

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

/** A fake Base node for CHAIN_LOOKUP (step u): the server's CHAIN_RPC_BASE points here; blocks 2 s apart, the head at
 * the time of each call. Nothing leaves this machine. */
const chainNode = new FakeBase({
  get t() {
    return Date.now();
  },
});
let chainHttp: HttpServer | null = null;

async function startChainNode(): Promise<string> {
  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      let out: unknown;
      try {
        const q = JSON.parse(body) as { id: unknown; method: string; params?: unknown[] };
        out = { jsonrpc: "2.0", id: q.id, result: chainNode.answer(q.method, q.params ?? []) };
      } catch (e) {
        out = { jsonrpc: "2.0", id: null, error: { code: -32601, message: e instanceof Error ? e.message : String(e) } };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  chainHttp = server;
  const a = server.address();
  if (!a || typeof a === "string") throw new Error("the fake Base node has no port");
  return `http://127.0.0.1:${a.port}`;
}

interface ServerEnv {
  port: number;
  origin: string;
  dbPath: string;
  createKey: string;
  /** more environment for this server (the tab flow's switches) */
  extra?: Record<string, string>;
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
      ARCHIVE_WRITES: "on",
      PAY_TO_WRITES: "on",
      REQUEST_WRITES: "on",
      TICK_SYNC: "on",
      ...env.extra,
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

  /** A second tab of this phone's browser (the same storage), in a window of its own so both pages stay visible.
   * Close it with `close()`. */
  async secondTab(): Promise<Phone & { close: () => Promise<void> }> {
    const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank", browserContextId: this.contextId, newWindow: true });
    const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const p = new Phone(`${this.name} (tab 2)`, this.cdp, sessionId, this.contextId);
    await p.send("Page.enable");
    await p.send("Runtime.enable");
    await p.send("Emulation.setDeviceMetricsOverride", PHONE);
    return Object.assign(p, { close: async () => void (await this.cdp.send("Target.closeTarget", { targetId })) });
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
    await this.press(await this.aim(target));
  }

  /** tap()'s first half: the element scrolled to the centre and still, checked; where a finger would press it. What is
   * measured between aim() and press() is what the page shows right before the finger comes down. */
  async aim(target: string | { button: string; within?: string }): Promise<{ x: number; y: number }> {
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
    return { x: box.x, y: box.y };
  }

  /** tap()'s second half: a finger down and up at `at`. */
  async press(at: { x: number; y: number }): Promise<void> {
    for (const type of ["touchStart", "touchEnd"] as const) {
      await this.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchStart" ? [{ x: at.x, y: at.y }] : [] });
    }
  }

  /** The space bar pressed and let go, as a keyboard would, on whatever has the focus. */
  async space(): Promise<void> {
    const k = { key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...k, text: " ", unmodifiedText: " " });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...k });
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
      // several phones side by side: none goes to the background and stops drawing frames
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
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
  // chit_record sends its events once, as JSON text
  const data = res.structuredContent ?? (res.content.length > 1 ? JSON.parse(res.content[0]!.text ?? "") : undefined);
  return { text: res.content.map((c) => c.text ?? "").join("\n"), data, isError: res.isError === true };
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
  const secBy = (title) => showTab([...document.querySelectorAll('section.sec')].find((s) => { const h = s.querySelector(':scope > h2, :scope > h3, :scope > .hist-head > h2'); return h && h.firstChild && h.firstChild.textContent.trim() === title; }));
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

/** The quiet mark in the technical line of a history slip: "sealed by you" / "sealed by Ana" or "logged by assistant"
 * (textContent: CSS upper-cases it). */
function markOf(p: Phone, seq: number): Promise<string | null> {
  return p.eval(`document.getElementById('e${seq}')?.querySelector('.foot .mark')?.textContent.trim() ?? null`);
}

// ---------------------------------------------------------------- ticking off History (private to the phone)

/** The top-level History rows in page order (a folded run of imported rows counts as one), ticked off or not. */
const TICK_ROWS = `[...document.querySelectorAll('.history-sec .slips .trow')].filter((r) => !r.parentElement.closest('.trow')).map((r) => ({ seq: Number(r.dataset.seq), ticked: r.classList.contains('ticked') }))`;

function tickRows(p: Phone): Promise<Array<{ seq: number; ticked: boolean }>> {
  return p.eval(TICK_ROWS);
}

/** What the page says after a tick: the toast ("Ticked off 3"), whether it shows, and where the keyboard is. */
function tickSaid(p: Phone): Promise<Json> {
  return p.eval(`(() => { const t = document.querySelector('.tick-toast'); const a = document.activeElement; return { toast: t && !t.hidden ? t.querySelector('.tt-main').textContent.trim() : null, sub: t?.querySelector('.tt-sub')?.textContent.trim() ?? '', live: document.querySelector('.dash > p.sr[role="status"]')?.textContent ?? '', focus: a === document.body ? 'body' : (a?.closest('.trow')?.dataset.seq ?? (a?.classList.contains('tick-all') ? 'tick-all' : a?.classList.contains('tt-undo') ? 'undo' : a?.id || a?.className || '')) }; })()`);
}

/** The screen reads well, light and dark (scripts/readable.ts): no glued or overlapping text, enough contrast, no
 * text under 11 px, every stylesheet loaded, nothing wider than the screen. Leaves the page in light. */
async function reads(p: Phone, what: string, scope = "body"): Promise<void> {
  for (const scheme of ["light", "dark"]) {
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await sleep(300);
    const r = await p.eval<Json>(readable(scope));
    check(r.problems.length === 0 && r.texts > 0, `${what} reads well (${scheme})`, r.problems);
  }
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
}

/** The contrast of a ticked row's words and amount on what is behind them (WCAG ratio), the lowest found. */
const TICKED_CONTRAST = `(() => {
  const rgb = (c) => (c.match(/[\\d.]+/g) || []).map(Number);
  const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; const v = rgb(c); if (v.length && (v.length < 4 || v[3] > 0.5)) return c; } return 'rgb(255, 255, 255)'; };
  // the element's own opacity blends its colour into what is behind it
  const seen = (el) => { const c = rgb(getComputedStyle(el).color), b = rgb(bgOf(el)), o = Number(getComputedStyle(el).opacity) * (c.length > 3 ? c[3] : 1); return 'rgb(' + [0, 1, 2].map((i) => c[i] * o + b[i] * (1 - o)).join(',') + ')'; };
  const ratio = (el) => { const a = lum(seen(el)), b = lum(bgOf(el)); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
  const els = [...document.querySelectorAll('.history-sec .trow.ticked > .entry:not(.voided) > details > summary :is(.desc, .amt, .meta, .cur)')];
  return els.length ? { n: els.length, min: Math.round(Math.min(...els.map(ratio)) * 100) / 100 } : null;
})()`;

/** Every request the page makes from now until stop() (method and path). */
async function recordRequests(p: Phone): Promise<{ list: Array<{ method: string; url: string }>; stop: () => void }> {
  const list: Array<{ method: string; url: string }> = [];
  let on = true;
  p.cdp.on((msg) => {
    if (on && msg.sessionId === p.sessionId && msg.method === "Network.requestWillBeSent") list.push({ method: msg.params.request.method, url: msg.params.request.url });
  });
  await p.send("Network.enable");
  return { list, stop: () => (on = false) };
}

/** A device's private ticks on their way to the person's other devices: never part of the group's record. */
const isTickSave = (r: { method: string; url: string }): boolean => r.method === "PUT" && r.url.endsWith("/ticks");
/** This page's ticks are the ones it last agreed with the server (nothing waits to go up). */
const ticksSaved = (group: string): string => `(() => { const t = localStorage.getItem('chit:tick:${group}'); const s = JSON.parse(localStorage.getItem('chit:tick-sync:${group}') || 'null'); return !!t && !!s && s.base === t || null; })()`;

const TICK_SHOTS = process.env.E2E_TICK_SHOTS || "";
/** The ticking screens at 390 px, light and dark (only with E2E_TICK_SHOTS=<folder>). */
async function tickShot(p: Phone, name: string): Promise<void> {
  if (!TICK_SHOTS) return;
  mkdirSync(TICK_SHOTS, { recursive: true });
  for (const scheme of ["light", "dark"]) {
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await sleep(350);
    await p.screenshot(join(TICK_SHOTS, `${name}-${scheme}.png`));
  }
  await p.send("Emulation.setEmulatedMedia", { features: [] });
}

const PAYTO_SHOTS = process.env.E2E_PAYTO_SHOTS || "";
/** The ways-to-pay screens at 390 px, light and dark, `selector` scrolled to just under the sticky tabs (only with
 * E2E_PAYTO_SHOTS=<folder>). */
async function paytoShot(p: Phone, name: string, selector: string): Promise<void> {
  if (!PAYTO_SHOTS) return;
  mkdirSync(PAYTO_SHOTS, { recursive: true });
  await p.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 84); return true; })()`);
  for (const scheme of ["light", "dark"]) {
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await sleep(350);
    await p.screenshot(join(PAYTO_SHOTS, `${name}-${scheme}.png`));
  }
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
}

function secText(p: Phone, title: string, inner = true): Promise<string> {
  return p.eval(`(() => { ${PAGE_HELPERS} const s = secBy(${JSON.stringify(title)}); return s ? s.${inner ? "innerText" : "textContent"}.replace(/\\s+/g, ' ') : ''; })()`);
}

/** Ana's dashboard "Invite someone": type the name, tap Invite (one passkey signature), read the join link. */
async function dashInvite(p: Phone, name: string): Promise<string> {
  await p.eval("(() => { const r = document.querySelector('.invite-row'); if (r) r.open = true; })()");
  await p.type("#invite-name", name);
  await p.tap({ button: "Invite", within: ".sec" });
  const link = await p.waitFor<string>(
    `(() => {
      ${PAGE_HELPERS}
      const s = secBy('Members');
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
    check(/Test trip is set up\. Next, invite the others\. Only your passkey can invite: Claude can't\./.test(welcome), "the welcome says to invite the others next (only the passkey can: Claude can't)", welcome.slice(0, 300));
    // the creator's welcome: Invite someone first (the one primary button), then the Claude link and its steps
    const first = await ana.eval<Json>(`(() => { const w = document.querySelector('.welcome'); const t = w?.querySelector('.talk'); const inv = [...(w?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Invite someone'); return { primaries: [...(w?.querySelectorAll('.btn.primary') ?? [])].map((b) => b.textContent.trim()), order: !!inv && !!t && !!(inv.compareDocumentPosition(t) & 4), reuse: !!w?.querySelector('.w-reuse') }; })()`);
    check(same(first.primaries, ["Invite someone"]) && first.order && !first.reuse, "the creator's welcome leads with Invite someone (the one primary), the Claude steps after it; a first group has no 'already use Chit'", first);
    check(/Share → Add to Home Screen/.test(welcome) && /Android: ⋮ → Add to Home screen/.test(welcome), "the home screen tip gives the iPhone and the Android wording", welcome);
    // a new group opens on History, and History is not a blank list: it starts with the first expense to add
    const start = await ana.eval<Json>(`(() => { const c = document.querySelector('.history-sec .first-run'); return { tab: document.querySelector('.tabs [aria-selected="true"]')?.dataset.tab, shown: !!c && c.getClientRects().length > 0, text: c ? c.innerText.replace(/\\s+/g, ' ').trim() : '' }; })()`);
    check(start.tab === "history" && start.shown && start.text === "No expenses yet Add your first expense or tell your assistant what you paid", "a new group opens on History with 'No expenses yet · Add your first expense', not a blank list", start);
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
    const share = await ana.eval<string[]>(`(() => { ${PAGE_HELPERS} const p = [...(secBy('Members')?.querySelectorAll('.panel.secret') ?? [])].find((x) => x.querySelector('.panel-title').textContent.trim() === 'Join link for Ben'); return p ? [...p.querySelectorAll('button')].map((b) => b.textContent.trim()) : []; })()`);
    check(share.includes("Copy link") && share.includes("Share"), "a join link has Copy link and Share", share);
    const after = await ana.passkeys();
    check(after.signCount >= before.signCount + 2, "Ana's passkey signed both invites", { before, after });
    const re = (m: string) => new RegExp(`^${origin}/join/${a.group}#${a.viewKey}\\.${m}\\.[A-Za-z0-9_-]{43}$`);
    must(re("m2").test(benJoin), "Ben's join link shape (m2)", benJoin.replace(/#.*/, "#..."));
    must(re("m3").test(cyJoin), "Cy's join link shape (m3)", cyJoin.replace(/#.*/, "#..."));

    await ana.eval("(() => { document.querySelector('.invite-row').open = true; })()");
    await ana.type("#invite-name", " ben ");
    await ana.tap({ button: "Invite", within: ".sec" });
    const err = await ana.waitFor<string>(
      `(() => { ${PAGE_HELPERS} const s = secBy('Members'); const e = s && s.querySelector('.status.error'); return (e && e.textContent.trim()) || null; })()`,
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
    // the welcome, agent first: the Claude link with one Copy button, where to paste it, what to say; adding by hand is
    // one quiet line under it; no round + over it; docs/screens/welcome.png
    const wl = await ben.eval<Json>(`(() => {
      const w = document.querySelector('.welcome');
      const t = w?.querySelector('.talk');
      const hand = w?.querySelector('.w-hand button');
      return {
        primaries: [...(w?.querySelectorAll('.btn.primary') ?? [])].map((b) => b.textContent.trim()),
        title: t?.querySelector('h3')?.textContent.trim() ?? '',
        steps: [...(t?.querySelectorAll('.w-steps > li') ?? [])].map((l) => l.innerText.replace(/\\s+/g, ' ').trim()),
        hand: hand?.closest('p')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
        handAfter: !!t && !!hand && !!(t.compareDocumentPosition(hand) & 4),
        red: !!w?.querySelector('.warnbox'),
        reuse: !!w?.querySelector('.w-reuse'),
        firstButton: w?.querySelector('button')?.textContent.trim() ?? '',
      };
    })()`);
    check(same(wl.primaries, ["Copy link"]) && wl.firstButton === "Copy link" && !wl.reuse, "a fresh phone's welcome: the one primary button is Copy link, and it comes first (no 'already use Chit')", wl);
    check(wl.title === "Log by talking to Claude" && wl.steps.length === 3, "one card, 'Log by talking to Claude', three short steps", wl);
    check(
      /^1 Copy your Claude link /.test(wl.steps[0]) && wl.steps[0].endsWith("Copy link Keep it to yourself: it works like a key. Leaked? Revoke it in Group › My links.") && !wl.red,
      "step 1: the link, Copy link, 'Keep it to yourself: it works like a key', how to revoke it as a small link (no red box)",
      wl.steps[0],
    );
    check(
      wl.steps[1] === "2 Paste it into Claude claude.ai › Customize › Connectors › Add custom connector. Name it Chit. No such button in the Claude app? Use claude.ai in a browser, once.",
      "step 2: where to paste it in claude.ai, its name, the one line for the phone app",
      wl.steps[1],
    );
    check(wl.steps[2] === "Done. Tell Claude what you paid: I paid 60 for dinner, split evenly", "then: tell Claude what you paid, with one example", wl.steps[2]);
    check(wl.hand === "No assistant? Add an expense by hand" && wl.handAfter, "adding by hand is one quiet line under the Claude steps", wl);
    const fabOff = await ben.waitFor<boolean>(
      "(() => { const f = document.querySelector('.fab'); return !!f && !f.hidden && getComputedStyle(f).visibility === 'hidden' || null; })()",
      "no round + over the welcome",
    );
    check(fabOff, "no round + over the welcome (the page has one: it just stays out of the way)");
    mkdirSync(SCREENS, { recursive: true });
    await ben.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await ben.eval("(() => { const w = document.querySelector('.welcome'); window.scrollTo(0, w.getBoundingClientRect().top + window.scrollY - 12); return true; })()");
    await sleep(400);
    // the link is a key: the picture shows its shape, not one
    await ben.eval("(() => { const b = document.querySelector('.welcome .linkbox'); b.dataset.was = b.textContent; b.textContent = b.textContent.replace(/[^/]+$/, 'your-secret-key-goes-here'); return true; })()");
    await ben.screenshot(join(SCREENS, "welcome.png"));
    await ben.eval("(() => { const b = document.querySelector('.welcome .linkbox'); b.textContent = b.dataset.was; delete b.dataset.was; return true; })()");
    await reads(ben, "the welcome");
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
    await ben.tap({ button: "Add an expense by hand", within: ".welcome" });
    const opened = await ben.waitFor<Json>(`(() => { const f = document.querySelector('.add-card'); return f && f.open ? { tab: document.querySelector('.tabs [aria-selected="true"]')?.dataset.tab, focus: document.activeElement?.id } : null; })()`, "the add form to open from 'Add an expense by hand'");
    check(opened.tab === "history" && opened.focus === "add-desc", "'Add an expense by hand' opens the add form where Ben is (History, the first tab), cursor in 'What was it?'", opened);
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
  await step("e. Ana's dashboard: opens on History; badge, check codes = MCP's, 'who is in changed' strip, no confirm strip (History offers 'Tick off all N'), balances = chit_balances, notes, cash, dates/kind/place, void struck through", async () => {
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

    // nothing asks anyone to look things over: no strip; History (the tab a plain open lands on) shows the rows not
    // ticked off yet as they are, with one quiet "Tick off all N" over them
    const rec = await ok(anaMcp, "chit_record", { after_seq: 0, limit: 200 });
    check(!(await ana.eval<boolean>("!!document.querySelector('.confirm-strip, .confirm-card')")), "no 'look over what your assistant logged' strip, no confirm card");
    const open0 = await ana.eval<Json>(`({ tab: document.querySelector('.tabs [aria-selected="true"]')?.dataset.tab, order: [...document.querySelectorAll('.tabs .tab')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()) })`);
    check(open0.tab === "history" && same(open0.order, ["History", "Balances", "Group"]), "the page opens on History, first in the tab bar (History, Balances, Group)", open0);
    const bar = await ana.eval<Json>(`(() => { const b = document.querySelector('.history-sec .tick-all'); return { text: b?.textContent.trim() ?? null, ticks: document.querySelectorAll('.history-sec .trow > .tick').length, ticked: document.querySelectorAll('.history-sec .trow.ticked').length }; })()`);
    check(bar.ticks > 5 && bar.ticked === 0 && bar.text === `Tick off all ${bar.ticks}`, "everything the assistants logged since this phone last looked is not ticked off yet: 'Tick off all N' over it", bar);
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

    // the row's quiet line as written (on a row someone else added and this phone has not ticked off, "you owe …" sits
    // in front of it)
    const meta = (n: number) => ana.eval<string>(`(() => { const m = document.getElementById('e${n}')?.querySelector('.meta'); if (!m) return ''; const c = m.cloneNode(true); c.querySelector('.owe-tag')?.remove(); return c.textContent.replace(/\\s+/g, ' ').trim(); })()`);
    // the kind is the icon tile (its name is the tile's label), the row says when, who paid, where
    const kindOf = (n: number) => ana.eval<string>(`document.getElementById('e${n}')?.querySelector('.ic')?.getAttribute('aria-label') ?? ''`);
    const hm = await meta(d.hotelSeq);
    check(/^you paid · 5 Dec( 2026)? → 7 Dec( 2026)? · Hotel Salta$/.test(hm), "the hotel row: 'you paid · 5 Dec → 7 Dec · Hotel Salta'", hm);
    check((await kindOf(d.hotelSeq)) === "stay", "the hotel row's icon is labelled 'stay'", await kindOf(d.hotelSeq));
    const gm = await meta(d.grocSeq);
    check(gm === "Ben paid", "the groceries row: 'Ben paid' (the day is the heading over it)", gm);
    const gw = await ana.eval<string>(`document.getElementById('e${d.grocSeq}')?.querySelector('.ent-when')?.textContent ?? ''`);
    check(/^6 Dec( 2026)?, 18:30/.test(gw), "opened, the groceries say when: '6 Dec, 18:30'", gw);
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
    check(/Ana\s*YOU\s*ADMIN\s*joined · sealed up to #1 · 1 Claude link/i.test(members), "Members: Ana sealed up to #1 (her genesis)", members);
    check(!/key [A-Za-z0-9_-]{8}/.test(members), "Members no longer shows 'key XXXXXXXX' on the row", members);
    const membersAll = await secText(ana, "Members", false);
    check(/passkey [A-Za-z0-9_-]{8}/.test(membersAll), "the member's passkey id sits behind Details, labelled 'passkey'", membersAll);
    check(/New join link/.test(members) && /Cancel invite/.test(members), "Cy (invited) has 'New join link' and 'Cancel invite'", members);
    await ana.eval(`(() => { document.querySelector('#show-in [data-cur=""]').click(); return true; })()`);
    const marks = { dinner: await markOf(ana, d.dinnerSeq), taxi: await markOf(ana, d.amendSeq) };
    check(marks.dinner === "logged by assistant" && marks.taxi === "logged by assistant", "rows logged through Claude say 'logged by assistant' (in the opened card's technical line)", marks);
    const why = await ana.eval<string>(`document.getElementById('e${d.dinnerSeq}')?.querySelector('.foot .mark')?.title ?? ''`);
    check(/^Logged through your assistant link and not sealed with your passkey since\./.test(why), "the mark's title says what it means", why);
    await reviewShot(ana, "dashboard");
  });

  await step("e. Ana ticks off History until its third row (private): no passkey, nothing written to the group; her invites linked this phone already, with no question asked; that row and every row below it grey out, the two above don't, no card opens; Undo; a reload keeps the ticks", async () => {
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    await ana.eval("window.scrollTo(0, 0)");
    const signs = (await ana.passkeys()).signCount;
    const net = await recordRequests(ana);
    const rows0 = await tickRows(ana);
    must(rows0.length >= 6 && rows0.every((r) => !r.ticked), "no History row is ticked off yet", rows0);
    const HINT = "document.querySelector('.history-sec .tick-hint')?.textContent ?? null";
    check((await ana.eval<string | null>(HINT)) === "Tap a circle: seen from here down. Only you see it.", "first use on this phone: one quiet line under the title says what the circles do", await ana.eval(HINT));
    await ana.eval(`(() => { const h = document.getElementById('history-h'); window.scrollTo(0, h.getBoundingClientRect().top + window.scrollY - 86); return true; })()`);
    await tickShot(ana, "e-six-unticked");
    await ana.eval("window.scrollTo(0, 0)");
    const third = rows0[2]!.seq;
    const label = await ana.eval<string>(`document.querySelector('.trow[data-seq="${third}"] > .tick')?.getAttribute('aria-label') ?? ''`);
    check(/^Tick off until .+, \d{1,2} [A-Z][a-z]{2}( \d{4})?$/.test(label), "each tick is a real button, named 'Tick off until <row>, <day>'", label);
    const TOPS = "Object.fromEntries([...document.querySelectorAll('.history-sec .trow')].map((w) => { const b = w.getBoundingClientRect(); return [w.dataset.seq, [Math.round(b.top + scrollY), Math.round(b.height)]]; }))";
    const tops0 = await ana.eval<Json>(TOPS);
    const ON_SCREEN = `Math.round(document.querySelector('.trow[data-seq="${third}"]').getBoundingClientRect().top)`;
    // where the row is right before the finger comes down (aim scrolls it to the middle of the screen first)
    const at = await ana.aim(`.trow[data-seq="${third}"] > .tick`);
    const seen0 = await ana.eval<number>(ON_SCREEN);
    await ana.press(at);
    const rows1 = await ana.waitFor<Array<{ seq: number; ticked: boolean }>>(`(() => { const r = ${TICK_ROWS}; return r[2] && r[2].ticked ? r : null; })()`, "the rows to be ticked off");
    check(!rows1[0]!.ticked && !rows1[1]!.ticked && rows1.slice(2).every((r) => r.ticked), "the tapped row and every row below it are ticked off; the two above are not", rows1);
    check(!(await ana.eval<boolean>("!!document.querySelector('.history-sec details.ent[open]')")), "ticking opens no card");
    const tops1 = await ana.eval<Json>(TOPS);
    const seen1 = await ana.eval<number>(ON_SCREEN);
    // the seen line has a gap of its own now, so rows under it move down the page; the page scrolls with them, so the
    // row under the finger stays where it was on screen, and no row changes height
    const heights = (t: Json) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, (v as number[])[1]]));
    check(Math.abs(seen1 - seen0) <= 1 && same(heights(tops1), heights(tops0)), "the tapped row stays where it was on screen, and every row keeps its height, when rows are ticked off", { seen0, seen1, before: tops0, after: tops1 });
    const greyed = await ana.waitFor<string>("(() => { const e = document.querySelector('.history-sec .trow.ticked > .entry'); const c = e ? getComputedStyle(e).backgroundColor : ''; return /, 0\\)$|transparent/.test(c) ? c : null; })()", "a ticked card to settle into grey");
    check(!!greyed, "after the first tick the ticked cards are grey", greyed);
    // the announcement follows the toast by a short timer: wait for it, not for a fixed time (a busy machine is slower)
    for (let i = 0; i < 40 && !(await tickSaid(ana)).live; i++) await sleep(50);
    const said = await tickSaid(ana);
    const n = rows1.length - 2;
    check(said.toast === `Ticked off ${n}` && said.sub === "Only you see your ticks", `a short note: 'Ticked off ${n}', 'Only you see your ticks' (TICK_SYNC is on, and the invites she signed here linked this phone), with Undo`, said);
    check(!(await ana.eval<boolean>("!!document.querySelector('.tick-sync')")), "a linked phone has no 'only on this device' line");
    check(said.live === `Ticked off ${n} rows. Only you see them.`, "screen readers hear it once, politely", said);
    check(said.focus === String(rows1[1]!.seq), "the keyboard stays in the list: on the nearest row above not ticked off yet", said);
    const line0 = await ana.eval<Json>(`(() => { const l = document.querySelector('.history-sec .seen-line'); if (!l) return null; const prev = [...document.querySelectorAll('.history-sec .slips .trow')].filter((r) => r.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING); return { text: l.textContent.trim(), above: prev.length, h: l.getBoundingClientRect().height }; })()`);
    check(line0 && line0.text === "You've seen up to here" && line0.above === 2, "'You've seen up to here' sits under the two rows not ticked off yet", line0);
    check(line0?.h === 22, "the seen line takes a gap of its own: 22 px high, never on a card's edge", line0);
    // ticked rows recede, but the words and the money still read (4.5:1 or more), and they still open
    await sleep(500);
    const look = await ana.eval<Json>(`(() => { const t = document.querySelector('.trow[data-seq="${third}"]'); const e = t.querySelector(':scope > .entry'); const ic = getComputedStyle(e.querySelector('.ent-face .ic')); const u = document.querySelector('.trow:not(.ticked) > .entry'); const h2 = document.getElementById('history-h'); return { own: t.childElementCount, sr: e.querySelector('summary .sr')?.textContent ?? '', bg: getComputedStyle(e).backgroundColor, tile: ic.backgroundColor, outline: ic.boxShadow !== 'none', left: Math.round(e.getBoundingClientRect().left), unticked: Math.round(u.getBoundingClientRect().left), title: Math.round(h2.getBoundingClientRect().left) }; })()`);
    check(look.own === 1 && look.sr === " · ticked off" && look.bg === "rgba(0, 0, 0, 0)" && look.tile === "rgba(0, 0, 0, 0)" && look.outline, "a ticked row carries no mark of its own (screen readers hear 'ticked off'): no paper fill, its kind tile flat", look);
    check(look.left === look.title && look.unticked === look.title, "rows take the full width, their cards aligned with the History title", look);
    const light = await ana.eval<Json>(TICKED_CONTRAST);
    await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    await sleep(200);
    const dark = await ana.eval<Json>(TICKED_CONTRAST);
    await ana.send("Emulation.setEmulatedMedia", { features: [] });
    check(light && dark && light.min >= 4.5 && dark.min >= 4.5, "ticked rows' words, lines and amounts keep 4.5:1 contrast, light and dark", { light, dark });
    await ana.tap(`#e${third} > details.ent > summary`);
    await ana.waitFor(`!!document.querySelector('#e${third} > details.ent[open]')`, "a ticked card to open on a tap");
    await ana.eval(`(() => { document.querySelector('#e${third} > details.ent').open = false; return true; })()`);
    // Undo puts back exactly what was there
    await ana.tap(".tick-toast .tt-undo");
    const rows2 = await ana.waitFor<Array<{ seq: number; ticked: boolean }>>(`(() => { const r = ${TICK_ROWS}; return r.every((x) => !x.ticked) ? r : null; })()`, "Undo to put the ticks back");
    check(rows2.length === rows0.length, "after Undo no row is ticked off", rows2);
    const undone = await tickSaid(ana);
    check(undone.toast === null && undone.focus === String(third), "Undo closes the note; the keyboard is back on the tick that was tapped", undone);
    await ana.tap(`.trow[data-seq="${third}"] > .tick`);
    await ana.waitFor(`(() => { const r = ${TICK_ROWS}; return r[2] && r[2].ticked || null; })()`, "the ticks again");
    const kept = await ana.eval<string | null>(`localStorage.getItem('chit:tick:${a.group}')`);
    check((await ana.eval<string | null>("localStorage.getItem('chit:ticked-once')")) === "1", "this phone remembers it has ticked once");
    check(!!kept && JSON.parse(kept).v === 1, "the ticks are kept in this browser only (localStorage chit:tick:<group>)", kept);
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies again");
    const rows3 = await tickRows(ana);
    check(same(rows3, rows1), "a reload keeps the ticks as they were", { before: rows1, after: rows3 });
    check((await ana.eval<string | null>(HINT)) === null, "the first-use line stays gone (rows still wait, but this phone has ticked before)");
    net.stop();
    check((await ana.passkeys()).signCount === signs, "ticking asked for no passkey");
    const writes = net.list.filter((r) => r.method !== "GET" && !isTickSave(r));
    check(writes.length === 0 && net.list.some(isTickSave), "ticking wrote nothing to the group: only her private ticks went up", net.list.filter((r) => r.method !== "GET"));
    await reviewShot(ana, "ticked");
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
    check(await other.eval<boolean>(`(() => { ${PAGE_HELPERS} const s = secBy('Members'); const r = s?.querySelector('.invite-row > summary'); return !!r && r.textContent.trim() === 'Invite someone' && r.getClientRects().length > 0; })()`), "the admin's 'Invite someone' row shows under Members");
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
    // a plain open lands on History (the first tab) with its first two rows whole on a 390 x 844 screen
    const first2 = await ana.eval<Json>(`(() => { const rows = [...document.querySelectorAll('.history-sec .slips .trow')].slice(0, 2).map((r) => { const b = r.getBoundingClientRect(); return [Math.round(b.top), Math.round(b.bottom)]; }); return { tab: document.querySelector('.tabs [aria-selected="true"]')?.dataset.tab, rows, screen: innerHeight, y: Math.round(scrollY) }; })()`);
    check(first2.tab === "history" && first2.y === 0 && first2.rows.length === 2 && first2.rows.every(([t, b]: number[]) => t >= 0 && b <= first2.screen), "a plain open lands on History; at 390 x 844 its first two rows are on screen whole, no scrolling", first2);
    await ana.send("Emulation.setDeviceMetricsOverride", README_FRAME);
    await sleep(300);
    check(await ana.eval<boolean>(SEEN_LINE_WHOLE), "the README picture: the seen line is in it whole, or not at all");
    await ana.screenshot(join(SCREENS, "dashboard-light.png"));
    await reads(ana, "History at the top");
    const light = await ana.eval<string>("getComputedStyle(document.body).backgroundColor");
    await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    await sleep(400);
    const dark = await ana.eval<string>("getComputedStyle(document.body).backgroundColor");
    check(dark !== light, "dark mode changes the page background", { light, dark });
    await ana.screenshot(join(SCREENS, "dashboard-dark.png"));
    await ana.send("Emulation.setEmulatedMedia", { features: [] });
    await ana.send("Emulation.setDeviceMetricsOverride", PHONE);
    await sleep(300);
    // History on a phone: the "Add an expense" card leads the list, so the round + stays away until it is scrolled past
    const FAB_STATE = `(() => { const f = document.querySelector('.fab'), c = document.querySelector('.add-sec').getBoundingClientRect(), s = getComputedStyle(f); return { y: Math.round(window.scrollY), cardInView: c.height > 0 && c.bottom > 0 && c.top < innerHeight, shown: s.display !== 'none' && s.visibility !== 'hidden' && s.opacity === '1' }; })()`;
    const PAST_ADD = "(() => { const c = document.querySelector('.add-sec'); window.scrollTo(0, c.getBoundingClientRect().bottom + window.scrollY + 8); return Math.round(window.scrollY); })()";
    const atTop = await ana.eval<Json>(FAB_STATE);
    check(atTop.y === 0 && atTop.cardInView && !atTop.shown, "on History at the top, the 'Add an expense' card is on screen and the round + is hidden", atTop);
    await ana.eval(PAST_ADD);
    await sleep(700);
    const past = await ana.eval<Json>(FAB_STATE);
    check(!past.cardInView && past.shown, "on History scrolled past the 'Add an expense' card, the round + shows", past);
    // Balances is who owes whom: no add card and no +, at the top or scrolled
    await ana.tap('.tabs [data-tab="money"]');
    await ana.eval("window.scrollTo(0, 0)");
    await sleep(500);
    const balTop = await ana.eval<Json>(FAB_STATE);
    await reads(ana, "Balances");
    await ana.eval("window.scrollTo(0, 200)");
    await sleep(700);
    const balDown = await ana.eval<Json>(FAB_STATE);
    const balAdd = await ana.eval<boolean>("document.querySelector('.add-card').getClientRects().length > 0");
    check(balTop.y === 0 && !balTop.cardInView && !balTop.shown && !balDown.shown && !balAdd, "Balances has no 'Add an expense' card and no round +", { balTop, balDown, balAdd });
    await ana.eval("window.scrollTo(0, 0)");
    await ana.tap('.tabs [data-tab="group"]');
    await sleep(300);
    await reads(ana, "the Group tab");
    await ana.eval("window.scrollTo(0, 0)");
    await ana.tap('.tabs [data-tab="history"]');
    await sleep(300);
    // History: the cards with their kind tiles under their days, the top one opened by a tap (its shares and who added it)
    const firstId = await ana.eval<string>(`(() => { ${PAGE_HELPERS} return secBy('History')?.querySelector('article.entry')?.id ?? ''; })()`);
    await ana.tap(`#${firstId} > details.ent > summary`);
    await ana.waitFor(`!!document.querySelector('#${firstId} > details.ent[open]')`, "the top History card to open on a tap");
    await ana.eval(`(() => { ${PAGE_HELPERS} const s = secBy('History'); s && window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY - 72); return true; })()`);
    await sleep(400);
    await ana.screenshot(join(SCREENS, "dashboard-history.png"));
    await reads(ana, "History with its top card open");
    await ana.eval(`(() => { const e = document.querySelector('#${firstId} > details.ent'); if (e) e.open = false; window.scrollTo(0, 0); return true; })()`);
    // a laptop: two columns, the money on the left, History on the right
    await ana.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    await ana.screenshot(join(SCREENS, "dashboard-desktop.png"));
    await reads(ana, "the laptop layout (1280 px)");
    const wide = await ana.eval<Json>(`(() => { ${PAGE_HELPERS} const h = secBy('History'), st = secBy('Settle up') || secBy('Balances'); return { scroll: document.documentElement.scrollWidth, side: !!h && !!st && h.getBoundingClientRect().left > st.getBoundingClientRect().right }; })()`);
    check(wide.scroll <= 1280 && wide.side, "at 1280 px: no sideways scroll, History sits in its own column beside the money", wide);
    const wideAdd = await ana.eval<Json>(`(() => { ${PAGE_HELPERS} const b = (e) => { const r = e.getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), bottom: Math.round(r.bottom), right: Math.round(r.right) }; }; return { add: b(document.querySelector('.add-card')), history: b(secBy('History')), money: b(secBy('Settle up') || secBy('Balances')) }; })()`);
    check(wideAdd.add.left === wideAdd.history.left && wideAdd.add.right === wideAdd.history.right && wideAdd.add.bottom <= wideAdd.history.top && wideAdd.add.left > wideAdd.money.right, "at 1280 px: the 'Add an expense' card heads the History column, not the money", wideAdd);
    // the tab drawn as picked is the one marked picked, on both layouts and across a resize
    const TABS = `[...document.querySelectorAll('.tabs .tab')].map((b) => ({ tab: b.dataset.tab, shown: b.getClientRects().length > 0, selected: b.getAttribute('aria-selected') === 'true', drawn: getComputedStyle(b).backgroundColor !== 'rgba(0, 0, 0, 0)', text: b.innerText.replace(/\\s+/g, ' ').trim() }))`;
    const wideTabs = await ana.eval<Json[]>(TABS);
    const honest = (ts: Json[]) => ts.every((t) => t.selected === (t.shown && t.drawn)) && ts.filter((t) => t.selected).length === 1;
    check(honest(wideTabs) && wideTabs.find((t) => t.tab === "money").selected && wideTabs.find((t) => t.tab === "money").text === "Balances & History" && !wideTabs.find((t) => t.tab === "history").selected, "at 1280 px: History has no tab of its own; the one drawn picked, 'Balances & History', is the one aria-selected", wideTabs);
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
    const phoneTabs = await ana.eval<Json[]>(TABS);
    check(honest(phoneTabs) && phoneTabs.find((t) => t.tab === "history").selected && phoneTabs.find((t) => t.tab === "money").text === "Balances", "back at 390 px: History is the picked tab again, drawn and aria-selected", phoneTabs);
    // phones: on History the round + opens the add form right there (over the list) with the cursor in "What was
    // it?", and hides while it is open
    await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await ana.eval(PAST_ADD);
    await sleep(700);
    await ana.tap(".fab");
    const fab = await ana.waitFor<Json>(`(() => { const f = document.querySelector('.add-card'); return f && f.open ? { tab: document.querySelector('.tabs [aria-selected="true"]')?.dataset.tab, focus: document.activeElement?.id } : null; })()`, "the add form to open from the + button");
    await sleep(400);
    const fabGone = await ana.eval<string>("getComputedStyle(document.querySelector('.fab')).visibility");
    check(fab.tab === "history" && fab.focus === "add-desc" && fabGone === "hidden", "the + opens the add form on History (it stays there), cursor in 'What was it?'; the + hides while it is open", { ...fab, fabGone });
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
    await reads(ana, "the add form, More options open");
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
    await reads(ana, "the add form with an error");
    await ana.eval(`(() => { document.getElementById('add-desc').value = ''; document.getElementById('add-amt').value = ''; document.querySelector('.add-more').open = false; document.querySelector('.add-card').open = false; return true; })()`);
    // docs/screens/history-open.png: an opened card split three ways (light)
    await ana.tap(`#e${d.amendSeq} > details.ent > summary`);
    const openH = await ana.waitFor<number>(`(() => { const e = document.querySelector('#e${d.amendSeq} > details.ent[open]'); return e ? Math.round(e.parentElement.getBoundingClientRect().height) : null; })()`, "the taxi card to open on a tap");
    line("INFO", `   an opened card split three ways is ${openH} px tall at 390 px`);
    await ana.eval(`(() => { const e = document.getElementById('e${d.amendSeq}'); const day = e.closest('.day') || e; window.scrollTo(0, day.getBoundingClientRect().top + window.scrollY - 64); return true; })()`);
    await sleep(400);
    await ana.screenshot(join(SCREENS, "history-open.png"));
    await reads(ana, "a card split three ways, open");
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
    await reads(cy, "the join page");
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
      check(/you paid · 5 Dec( 2026)? → 7 Dec( 2026)? · Hotel Salta/.test(hm) && hk === "stay", "the corrected hotel keeps its dates, kind (the icon) and place", { hm, hk });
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
    check((await markOf(ana, seq)) === "sealed by you", "a note signed with the passkey says 'sealed by you' at once", await markOf(ana, seq));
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
    const set = await ana.eval<Json>(`(async () => { const c = await caches.open('chit-shell-v1'); const keys = (await c.keys()).map((k) => { const u = new URL(k.url); return u.pathname + u.search; }); const named = [...document.querySelectorAll('link[rel=stylesheet], script[type=module]')].map((e) => { const u = new URL(e.href || e.src); return u.pathname + u.search; }); return { keys, named }; })()`);
    check(set.named.length === 3 && set.named.every((n: string) => /\?v=[A-Za-z0-9_-]{12}$/.test(n) && set.keys.includes(n)), "the page names its script and styles by build, and the worker keeps exactly those (one set: a new script never meets old styles)", set);
    await ana.send("Network.enable");
    await ana.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    try {
      await ana.send("Page.reload");
      const text = await ana.waitFor<string>(`(() => { const t = document.body.innerText; return /Offline/.test(t) && /Settle up/.test(document.body.textContent) ? t : null; })()`, "the dashboard to open with no network", 30_000);
      check(/Offline: showing the copy on this phone/.test(text), "offline, the dashboard says it shows the copy on this phone", text.slice(0, 300));
    } finally {
      await ana.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    await ana.send("Page.reload");
    must((await dashboardReady(ana)).ok, "back online, the dashboard verifies again");
  });

  // ------------------------------------------------------------ add by hand
  await step("e4. Ana adds an expense by hand from History (the card above the list): a short form, one passkey signature; she stays on History, the new row on screen and ticked off already (her own, signed here)", async () => {
    await ana.goto(a.dash);
    const before = (await dashboardReady(ana)).badge;
    await ana.eval("window.scrollTo(0, 0)");
    await sleep(300);
    await ana.tap(".add-card > summary");
    await ana.waitFor("document.querySelector('.add-card[open]') || null", "the add form to open from its card on History");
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
    await sleep(500);
    const where = await ana.eval<Json>(`(() => { const e = ${NEWEST}; const r = e.getBoundingClientRect(); return { tab: document.querySelector('.tabs [aria-selected="true"]')?.dataset.tab, ticked: !!e.closest('.trow.ticked'), top: Math.round(r.top), bottom: Math.round(r.bottom), screen: innerHeight }; })()`);
    check(where.tab === "history" && where.top >= 0 && where.bottom <= where.screen, "she is still on History, the new row on screen", where);
    check(where.ticked, "her own row, signed with her passkey on this page, is ticked off already", where);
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
    // the view in one currency: every row has Mark paid too (a payment in that currency, see step r6)
    await ana.eval(`(() => { document.querySelector('#show-in [data-cur="EUR"]').click(); return true; })()`);
    const conv = await ana.eval<Json>(`({ rows: document.querySelectorAll('ul.transfers > li.transfer').length, marks: document.querySelectorAll('ul.transfers .t-mark').length, hint: document.querySelector('.settle-hint')?.textContent ?? '' })`);
    check(conv.rows > 0 && conv.marks === conv.rows && conv.hint === "", "in 'Show in EUR' every row offers Mark paid, with no line sending anyone elsewhere", conv);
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

  // ------------------------------------------------------------ something new, while Ana is on another tab
  const e6first = await step("e6. Something new: Ana has the page open on Balances; Ben's assistant adds an expense; when she comes back the History tab says 'History · 1'; on History the row is not ticked off, 'your share 1,500.00'; the count goes once she has looked; a first visit has everything ticked off", async () => {
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    await ana.eval("window.scrollTo(0, 0)");
    await sleep(2600);
    const head = (await ok(anaMcp2, "chit_group")).data.head_seq as number;
    const kept = await ana.eval<string | null>(`localStorage.getItem('chit:seen:${a.group}')`);
    check(kept === String(head), "after 2 s on History this browser keeps the highest record number it showed", { kept, head });
    await ana.tap('.tabs [data-tab="money"]');
    check(await ana.eval<boolean>("document.querySelector('.tabs .tab-n').hidden"), "on Balances, no count on the History tab: nothing new");

    const ice = await write(s.c.benMcp, "chit_add_expense", { desc: "Ice cream", currency: "ARS", total: "3000", paid_by: "Ben", split_equally: ["Ana", "Ben"] });
    const iceSeq = ice.done.data.seq as number;
    // back on the page (it pulls on focus, at most every 5 s)
    await sleep(5200);
    await ana.eval("window.dispatchEvent(new Event('focus'))");
    const tab = await ana.waitFor<string>(`(() => { const t = document.querySelector('.tabs [data-tab="history"]').textContent.replace(/\\s+/g, ' ').trim(); return t !== 'History' ? t : null; })()`, "the History tab to count the new row", 15_000);
    check(tab === "History · 1 new", "the History tab reads 'History · 1' (one new row, while Ana is on another tab)", tab);
    await ana.tap('.tabs [data-tab="history"]');
    check(await ana.eval<boolean>("document.querySelector('.tabs .tab-n').hidden"), "on History itself the tab has no count (the rows say it)");
    const row = await ana.eval<Json>(`(() => { const e = document.getElementById('e${iceSeq}'); if (!e) return null; return { ticked: !!e.closest('.trow.ticked'), tick: !!e.closest('.trow')?.querySelector(':scope > .tick'), tag: e.querySelector('.owe-tag')?.textContent ?? '', tags: document.querySelectorAll('.history-sec .owe-tag').length }; })()`);
    check(row && !row.ticked && row.tick && row.tag === "your share 1,500.00", "Ben's row is not ticked off yet and says 'your share 1,500.00'", row);
    await reviewShot(ana, "new-row");
    await sleep(2600);
    await ana.tap('.tabs [data-tab="money"]');
    check(await ana.eval<boolean>("document.querySelector('.tabs .tab-n').hidden"), "once looked at, the count is gone (the row stays not ticked off until she ticks it)");
    check(await ana.eval<boolean>(`!!document.querySelector('.trow[data-seq="${iceSeq}"]:not(.ticked) > .tick')`), "looking ticks nothing off by itself");

    // a first visit in this browser starts with everything so far ticked off (nothing to point at); no passkey here
    const first = await openPhone(ctx, "first visit");
    await first.goto(a.dash);
    must((await dashboardReady(first)).ok, "the dashboard verifies on a first visit");
    const fv = await first.eval<Json>(`({ ticks: document.querySelectorAll('.history-sec .trow > .tick').length, ticked: document.querySelectorAll('.history-sec .trow.ticked').length, bar: !!document.querySelector('.tick-all'), tab: document.querySelector('.tabs [data-tab="history"]').textContent.trim() })`);
    const PAPER = "(() => { const e = document.querySelector('.history-sec .trow.ticked > .entry'); return e ? getComputedStyle(e).backgroundColor : ''; })()";
    check(!/, 0\)$|transparent|^$/.test(await first.eval<string>(PAPER)), "nothing is grey before this phone's first tick: the cards keep their paper", await first.eval(PAPER));
    check(fv.ticks === 0 && fv.ticked > 5 && !fv.bar && fv.tab === "History", "a first visit: every row ticked off, no 'Tick off all', the tab says just 'History'", fv);
    check(!(await first.eval<boolean>("!!document.querySelector('.tick-hint')")), "nothing waits, so no first-use line either");
    return first;
  });

  // ------------------------------------------------------------ ticking off and the record
  await step("e8. Ticks and the record: Ben's assistant adds four rows (they come first, not ticked off); Ana ticks until the second; Tick off all + Undo; a backdated row shows further down; Ben voiding a ticked row leaves it ticked; a visitor ticks too; sealing in Group writes its one event and ticks everything off", async () => {
    const ben = s.c.benMcp;
    const signs = (await ana.passkeys()).signCount;
    // a clean start: everything Ana has so far ticked off (her own tap)
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    const net = await recordRequests(ana);
    if (await ana.eval<boolean>("!!document.querySelector('.tick-all')")) await ana.tap(".tick-all");
    await ana.waitFor("!document.querySelector('.history-sec .trow > .tick') || null", "every row to be ticked off");
    const four: number[] = [];
    for (const [desc, total] of [["Bus to the park", "8000"], ["Lunch at the lake", "21000"], ["Ferry to the glacier", "30000"], ["Museum entry", "6000"]] as const) {
      four.push((await write(ben, "chit_add_expense", { desc, kind: "other", currency: "ARS", total, paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"] })).done.data.seq as number);
    }
    const [bus, lunch, ferry, museum] = four as [number, number, number, number];
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies with Ben's rows");
    await ana.eval("window.scrollTo(0, 0)");
    const top = (await tickRows(ana)).slice(0, 5);
    check(same(top.map((r) => r.seq).slice(0, 4), [museum, ferry, lunch, bus]) && top.slice(0, 4).every((r) => !r.ticked) && top[4]?.ticked, "Ben's four rows come first, newest first, not ticked off; the rest stay ticked", top);
    const bar = await ana.eval<Json>(`(() => { const l = document.querySelector('.history-sec .seen-line'); const above = l ? [...document.querySelectorAll('.history-sec .slips .trow')].filter((r) => r.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING).length : null; return { all: document.querySelector('.tick-all')?.textContent.trim(), further: document.querySelector('.tick-further .further')?.textContent.trim() ?? null, above }; })()`);
    const ferryLine = await ana.eval<Json>(`(() => { const m = document.querySelector('#e${ferry} .ent-face .meta'); const tn = [...m.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).pop(); const r = document.createRange(); r.selectNodeContents(tn); const tops = new Set([...r.getClientRects()].map((x) => Math.round(x.top))); return { text: tn.textContent.trim(), tag: m.querySelector('.owe-tag')?.textContent ?? '', lines: tops.size, amount: document.querySelector('#e${ferry} .ent-amt .amt').textContent.trim() }; })()`);
    check(ferryLine.text === "Ben paid" && ferryLine.lines === 1 && ferryLine.amount === "30,000.00 ARS", "at 390 px the row's line ('Ben paid', no 'other') fits on one line beside a 5-digit amount", ferryLine);
    check(ferryLine.tag === "your share 10,000.00", "Ben's row says 'your share 10,000.00' (Ana's part), not a debt", ferryLine);
    check(bar.all === "Tick off all 4" && bar.further === null && bar.above === 4, "over the list: 'Tick off all 4', nothing further down; 'You've seen up to here' under the four", bar);
    // the picture: the new rows over the pencil line, the ticked ones under it
    await ana.eval("(() => { const l = document.querySelector('.history-sec .seen-line'); window.scrollTo(0, l.getBoundingClientRect().top + window.scrollY - innerHeight * 0.62); return true; })()");
    await sleep(300);
    await tickShot(ana, "a-new-rows");
    await ana.eval("window.scrollTo(0, 0)");
    await reviewShot(ana, "four-new");
    // two tabs of Ana's browser: tab 1 ticks Bus, tab 2 then ticks Lunch; tab 1's Undo takes back only its own tick
    // (Lunch stays ticked, in both tabs); tab 2's Undo then its own. Clicks go through the page: no waiting on frames.
    {
      const tab2 = await ana.secondTab();
      try {
        await tab2.goto(a.dash);
        must((await dashboardReady(tab2)).ok, "a second tab of Ana's browser verifies");
        const vis = { tab1: await ana.eval<string>("document.visibilityState"), tab2: await tab2.eval<string>("document.visibilityState") };
        must(vis.tab1 === "visible" && vis.tab2 === "visible", "both tabs are on screen", vis);
        const click = (p: Phone, sel: string) => p.eval<boolean>(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`);
        const isTicked = (seq: number) => `document.querySelector('.trow[data-seq="${seq}"]')?.classList.contains('ticked')`;
        const four2 = (p: Phone) => p.eval<boolean[]>(`[${[bus, lunch, ferry, museum].map(isTicked).join(", ")}]`);
        must(await click(ana, `.trow[data-seq="${bus}"] > .tick`), "tab 1 has Bus's tick");
        await tab2.waitFor(`${isTicked(bus)} || null`, "tab 2 to take over tab 1's tick");
        must(await click(tab2, `.trow[data-seq="${lunch}"] > .tick`), "tab 2 has Lunch's tick");
        await ana.waitFor(`${isTicked(lunch)} || null`, "tab 1 to take over tab 2's tick");
        must(await click(ana, ".tick-toast:not([hidden]) .tt-undo"), "tab 1 still offers Undo");
        await ana.waitFor(`!${isTicked(bus)} || null`, "tab 1's Undo");
        await tab2.waitFor(`!${isTicked(bus)} || null`, "tab 2 to take over tab 1's Undo");
        const afterA = { tab1: await four2(ana), tab2: await four2(tab2) };
        check(same(afterA.tab1, [false, true, false, false]) && same(afterA.tab2, afterA.tab1), "tab 1's Undo un-ticks only Bus (its own tap); Lunch, ticked in tab 2 since, stays ticked in both tabs", afterA);
        must(await click(tab2, ".tick-toast:not([hidden]) .tt-undo"), "tab 2 still offers Undo");
        await ana.waitFor(`!${isTicked(lunch)} || null`, "tab 1 to take over tab 2's Undo");
        const afterB = { tab1: await four2(ana), tab2: await four2(tab2) };
        check(same(afterB.tab1, [false, false, false, false]) && same(afterB.tab2, afterB.tab1), "tab 2's Undo un-ticks Lunch; all four wait again, in both tabs", afterB);
      } finally {
        await tab2.close();
      }
      await ana.goto(a.dash);
      must((await dashboardReady(ana)).ok, "the dashboard verifies again in one tab");
      must((await ana.eval<string>("document.visibilityState")) === "visible", "Ana's page is on screen");
      await ana.eval("window.scrollTo(0, 0)");
    }
    // tick until the second row: it and the two below it; the newest stays
    await ana.tap(`.trow[data-seq="${ferry}"] > .tick`);
    await ana.waitFor(`!!document.querySelector('.trow.ticked[data-seq="${ferry}"]') || null`, "Ferry to be ticked off");
    const mid = Object.fromEntries((await tickRows(ana)).filter((r) => four.includes(r.seq)).map((r) => [r.seq, r.ticked]));
    check(!mid[museum] && mid[ferry] && mid[lunch] && mid[bus], "ticking 'Ferry to the glacier' ticks it and the rows below it; 'Museum entry' above stays", mid);
    check((await tickSaid(ana)).focus === String(museum), "the keyboard moves to 'Museum entry', the row above still not ticked off", await tickSaid(ana));
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies after a reload");
    const kept = Object.fromEntries((await tickRows(ana)).filter((r) => four.includes(r.seq)).map((r) => [r.seq, r.ticked]));
    check(same(kept, mid), "a reload keeps them", { kept, mid });
    // Tick off all: the short note with Undo; Undo; again
    await ana.eval("window.scrollTo(0, 0)");
    await ana.tap(".tick-all");
    await ana.waitFor(`!!document.querySelector('.trow.ticked[data-seq="${museum}"]') || null`, "Tick off all to tick Museum");
    await sleep(450);
    const all1 = await tickSaid(ana);
    check(all1.toast === "Ticked off 1" && all1.focus === "undo", "Tick off all: 'Ticked off 1', the keyboard on Undo", all1);
    await tickShot(ana, "b-tick-all-undo");
    await ana.tap(".tick-toast .tt-undo");
    await ana.waitFor(`!!document.querySelector('.trow[data-seq="${museum}"]:not(.ticked) > .tick') || null`, "Undo to bring Museum back");
    check((await tickSaid(ana)).focus === "tick-all", "after Undo the keyboard is back on 'Tick off all'", await tickSaid(ana));
    await ana.tap(".tick-all");
    await ana.waitFor("!document.querySelector('.history-sec .trow > .tick') || null", "everything ticked off again");

    // a backdated row (a day long ticked off): not ticked off, where its date puts it; the top says it is further down
    const parking = (await write(ben, "chit_add_expense", { desc: "Parking at the trailhead", kind: "transport", date: "2026-12-06", currency: "ARS", total: "4500", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"] })).done.data.seq as number;
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies with the backdated row");
    await ana.eval("window.scrollTo(0, 0)");
    const rowsB = await tickRows(ana);
    const at = rowsB.findIndex((r) => r.seq === parking);
    check(at > 4 && !rowsB[at]!.ticked && rowsB.filter((r) => !r.ticked).length === 1 && rowsB[at - 1]!.ticked && rowsB[at + 1]?.ticked !== false, "the backdated row sits under its own day among ticked rows, the only one not ticked off", { at, rows: rowsB.slice(Math.max(0, at - 2), at + 3) });
    const barB = await ana.eval<Json>("({ all: document.querySelector('.tick-all')?.textContent.trim(), further: document.querySelector('.tick-further .further')?.textContent.trim() ?? null, line: !!document.querySelector('.history-sec .seen-line') })");
    check(barB.all === "Tick off all 1" && barB.further === "It's further down" && !barB.line, "over the list: 'Tick off all 1 · It's further down'", barB);
    await ana.tap(".tick-further .further");
    await sleep(900);
    const jumped = await ana.eval<Json>(`(() => { const e = document.getElementById('e${parking}'); const r = e.getBoundingClientRect(); return { focus: document.activeElement?.closest('.trow')?.dataset.seq, top: Math.round(r.top), bottom: Math.round(r.bottom), screen: innerHeight }; })()`);
    check(jumped.focus === String(parking) && jumped.top >= 0 && jumped.bottom <= jumped.screen, "'It's further down' scrolls to it and puts the keyboard on its tick", jumped);
    await tickShot(ana, "c-backdated");
    const ticked0 = rowsB.filter((r) => r.ticked).length;
    await ana.tap(`.trow[data-seq="${parking}"] > .tick`);
    await ana.waitFor(`!!document.querySelector('.trow.ticked[data-seq="${parking}"]') || null`, "the backdated row to be ticked off");
    check((await tickRows(ana)).filter((r) => r.ticked).length === ticked0 + 1, "its tick ticked just that row");

    // someone else changes a row Ana ticked off: it stays ticked, struck through; only what is new waits
    await write(ben, "chit_void", { seq: lunch, reason: "Cy paid it" });
    const postcards = (await write(ben, "chit_add_expense", { desc: "Postcards", kind: "other", currency: "ARS", total: "1200", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"] })).done.data.seq as number;
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies after Ben's void");
    const back = await ana.eval<Json>(`(() => { const e = document.getElementById('e${lunch}'); return { ticked: !!e.closest('.trow.ticked'), voided: e.classList.contains('voided'), open: [...document.querySelectorAll('.history-sec .trow > .tick')].map((b) => Number(b.parentElement.dataset.seq)) }; })()`);
    check(back && back.ticked && back.voided && same(back.open, [postcards]), "Ben voided 'Lunch at the lake', which Ana had ticked off: struck through, and still ticked off; only his new row waits", back);
    net.stop();
    check((await ana.passkeys()).signCount === signs, "no passkey for any of the ticks", { before: signs, after: (await ana.passkeys()).signCount });
    const writes = net.list.filter((r) => r.method !== "GET" && !isTickSave(r));
    check(writes.length === 0, "ticking wrote nothing to the group", writes);

    // a visitor (no passkey on this phone) ticks just the same
    const visitor = e6first;
    await visitor.goto(a.dash);
    must((await dashboardReady(visitor)).ok, "the dashboard verifies for the visitor");
    const vis0 = await tickRows(visitor);
    check(vis0.filter((r) => !r.ticked).length >= 5, "the visitor sees Ben's rows not ticked off", vis0.slice(0, 6));
    // (this page sits in the background of the headless browser: no animation frames, so a click, not a tap)
    await visitor.eval("(() => { document.querySelector('.tick-all').click(); return true; })()");
    await visitor.waitFor("!document.querySelector('.history-sec .trow > .tick') || null", "the visitor's Tick off all");
    check((await tickSaid(visitor)).toast !== null, "the visitor gets the same short note", await tickSaid(visitor));
    check(!(await visitor.eval<boolean>("!!document.querySelector('.history-sec.untouched')")), "the visitor's first tick turns the grey on");

    // sealing: folded away under My links, an optional extra; one passkey signature writes the same record as before
    // (type confirm) and ticks History off too
    const head0 = (await ok(anaMcp2, "chit_group")).data.head_seq as number;
    const fold = await ana.eval<Json>(`(() => { ${PAGE_HELPERS} showTab(document.querySelector('.seal-card')); const d = document.querySelector('.seal-card'); return d ? { open: d.open, sum: d.querySelector('summary').textContent.replace(/\\s+/g, ' ').trim(), inMine: !!d.closest('.sec')?.querySelector(':scope > h3')?.textContent.includes('My links') } : null; })()`);
    check(fold && !fold.open && /^Seal with your passkey\s*optional$/.test(fold.sum) && fold.inMine, "Group > My links: 'Seal with your passkey' (optional), folded away", fold);
    await ana.eval(`(() => { const d = document.querySelector('.seal-card'); const s = d.closest('.sec'); window.scrollTo(0, d.getBoundingClientRect().top + window.scrollY - 220); return true; })()`);
    await tickShot(ana, "d-seal-folded");
    await ana.tap(".seal-card > summary");
    await ana.waitFor("document.querySelector('.seal-card[open]') || null", "the seal fold to open");
    const sealText = await ana.eval<string>("document.querySelector('.seal-card').innerText.replace(/\\s+/g, ' ').trim()");
    check(sealText.includes("Worth it now and then: it proves to the others that you stand behind what your assistant logged up to now.") && sealText.includes("Seal with my passkey"), "it says in one sentence when it is worth it", sealText);
    await ana.eval(`(() => { const d = document.querySelector('.seal-card'); window.scrollTo(0, d.getBoundingClientRect().top + window.scrollY - 160); return true; })()`);
    await tickShot(ana, "d-seal-open");
    await ana.waitFor("document.querySelector('.history-sec .trow > .tick') || null", "a row not ticked off before sealing");
    const sb = await ana.passkeys();
    await ana.tap({ button: "Seal with my passkey" });
    const res = await ana.waitFor<string>(`(() => { const st = document.querySelector('.seal-card .status'); const t = st?.textContent.trim() ?? ''; if (st?.classList.contains('error') && t) return 'ERROR: ' + t; return st?.classList.contains('ok') && t ? t : null; })()`, "the seal to go through", 30_000);
    must(!res.startsWith("ERROR"), "sealing worked", res);
    check(res === `Sealed: your passkey stands behind everything up to #${head0}. History is ticked off too.`, `it says 'Sealed: your passkey stands behind everything up to #${head0}. History is ticked off too.'`, res);
    check((await ana.passkeys()).signCount === sb.signCount + 1, "one passkey signature");
    const g = await ok(anaMcp2, "chit_group");
    const m1 = (g.data.members as Json[]).find((m) => m.id === "m1");
    check(m1?.confirmed_seq === head0 && g.data.head_seq === head0 + 1, `the record: one confirm event (#${head0 + 1}), Ana's confirmed_seq ${head0}`, { m1, head: g.data.head_seq });
    const last = (await ok(anaMcp2, "chit_record", { after_seq: head0, limit: 5 })).data.events as Json[];
    check(last.length === 1 && last[0].type === "confirm" && last[0].sig?.alg === "webauthn", "the event is the same 'confirm' as before, signed with the passkey", last.map((e) => ({ type: e.type, alg: e.sig?.alg })));
    const marks = { dinner: await markOf(ana, d.dinnerSeq), cash: await markOf(ana, d.cashSeq), ben: await markOf(ana, museum) };
    check(marks.dinner === "sealed by you" && marks.cash === "sealed by you" && marks.ben === "logged by assistant", "Ana's assistant's rows now say 'sealed by you'; Ben's still 'logged by assistant'", marks);
    const members = await secText(ana, "Members");
    check(new RegExp(`Ana\\s*YOU\\s*ADMIN\\s*joined · sealed up to #${head0}`, "i").test(members), `Members: Ana sealed up to #${head0}`, members);
    check(!(await ana.eval<boolean>("!!document.querySelector('.history-sec .trow > .tick')")), "sealing ticked History off too");
    await reviewShot(ana, "sealed");
  });

  // ------------------------------------------------------------ the same ticks on each device (TICK_SYNC)
  await step("x. Ticks on every device (TICK_SYNC): Ana's phone, as it was before devices linked themselves, says on top of History that its ticks are on this device only, and links there with one passkey check, its ticks kept; her tablet, which has her passkey but doesn't know the group, shows 'This is me' where the add form goes; one check there brings the add form and the phone's ticks; a tick on the tablet reaches the phone's open page by itself, also one made right before the tablet closes the page, offline, or on a page opened with no connection; an Undo is taken back everywhere, though the answer to the tick's save was lost; a ticked row Ben voids stays ticked on both; 'Recap' shows History all in colour and stays so", async () => {
    const ben = s.c.benMcp;
    const two: number[] = [];
    for (const [desc, total] of [["Bike rental", "12000"], ["Empanadas", "9000"]] as const) {
      two.push((await write(ben, "chit_add_expense", { desc, kind: "other", currency: "ARS", total, paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"] })).done.data.seq as number);
    }
    const [bike, empanadas] = two as [number, number];
    // her phone as an older build left it: it knows her, it ticked, and nothing links it
    await ana.eval(`(() => { for (const k of Object.keys(localStorage)) { if (k.startsWith('chit:tick-sync:')) localStorage.removeItem(k); if (!k.startsWith('chit:g:')) continue; const g = JSON.parse(localStorage.getItem(k)); for (const f of ['tick_link', 'tabs_link', 'ticked_by', 'ticks_guess']) delete g[f]; localStorage.setItem(k, JSON.stringify(g)); } return true; })()`);
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the dashboard verifies");
    await ana.eval("window.scrollTo(0, 0)");
    const line = await ana.waitFor<string>("document.querySelector('.history-sec .tick-sync')?.innerText.replace(/\\s+/g, ' ').trim() || null", "the line on top of History on a phone that isn't linked");
    check(line === "Your ticks are only on this device. Same on all my devices", "it says the ticks are only here, with one button", line);
    await reviewShot(ana, "ticks-only-here");
    // Ana ticks the bike off on her phone (on this phone only so far); the empanadas stay new
    await ana.tap(`.trow[data-seq="${bike}"] > .tick`);
    await ana.waitFor(`document.querySelector('.trow[data-seq="${bike}"]')?.classList.contains('ticked') || null`, "the bike ticked off");
    const said = await tickSaid(ana);
    check(said.sub === "Only on this device so far", "the tick's note says where the ticks are", said);
    const head = await ana.eval<Json>(`(() => { const b = document.querySelector('.hist-head .tick-switch'); return b ? { text: b.textContent.trim(), role: b.getAttribute('role'), checked: b.getAttribute('aria-checked') } : null; })()`);
    check(head?.text === "Ticks" && head.role === "switch" && head.checked === "true", "History's title line has the 'Ticks' switch, on", head);
    await ana.tap('.tabs [data-tab="group"]');
    const card0 = await ana.eval<string>(`document.querySelector('.ticks-card')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''`);
    check(card0.startsWith("Your ticks What you tick off in History is on this device only."), "the Group tab offers to keep the ticks on all her devices", card0);
    const signs0 = (await ana.passkeys()).signCount;
    await ana.tap('.tabs [data-tab="history"]');
    await ana.tap({ button: "Same on all my devices", within: ".history-sec" });
    await ana.waitFor("!document.querySelector('.tick-sync') || null", "the line gone once linked");
    await ana.tap('.tabs [data-tab="group"]');
    const card1 = await ana.waitFor<string>(`(() => { const t = document.querySelector('.ticks-card')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''; return t.includes('The same on every device') ? t : null; })()`, "the ticks card once linked");
    check(card1 === "Your ticks The same on every device you linked with your passkey. Only you see them.", "linked: the card says so", card1);
    check((await ana.passkeys()).signCount === signs0 + 1, "one passkey check on the phone", await ana.passkeys());
    await ana.tap('.tabs [data-tab="history"]');
    const phoneTicks = await tickRows(ana);
    check(phoneTicks.find((r) => r.seq === bike)?.ticked === true && phoneTicks.find((r) => r.seq === empanadas)?.ticked === false, "the phone's ticks as they were", phoneTicks.slice(0, 3));
    await ana.waitFor(ticksSaved(a.group), "the phone's ticks to go up");

    // her tablet: her passkey (synced, as an iPhone's is to a Mac), no memory of the group
    const { credentials } = await ana.send("WebAuthn.getCredentials", { authenticatorId: ana.authenticatorId });
    const c0 = credentials[0];
    const tablet = await openPhone(ctx, "Ana's tablet");
    await tablet.send("WebAuthn.addCredential", {
      authenticatorId: tablet.authenticatorId,
      credential: { credentialId: c0.credentialId, isResidentCredential: true, rpId: c0.rpId, privateKey: c0.privateKey, userHandle: c0.userHandle, signCount: c0.signCount },
    });
    await tablet.goto(a.dash);
    must((await dashboardReady(tablet)).ok, "the dashboard verifies on the tablet");
    const before = await tablet.eval<Json>(`({ card: document.querySelector('.add-sec .me-card')?.innerText.replace(/\\s+/g, ' ').trim() ?? null, form: !!document.querySelector('.add-sec details'), untouched: document.querySelector('.history-sec').classList.contains('untouched') })`);
    check(typeof before.card === "string" && before.card.startsWith("Add expenses here too This device doesn't know you yet. One Face ID with your Chit passkey, and what you ticked off on your other devices comes along.") && !before.form, "History on the tablet: 'This is me' where the add form goes", before);
    check(before.untouched === true, "before: nothing in grey (this browser never ticked)", before);
    await reviewShot(tablet, "tablet-this-is-me");
    await tablet.tap({ button: "This is me: use my passkey", within: ".add-sec" });
    await tablet.waitFor("!!document.querySelector('.add-sec details') || null", "the add form after 'This is me'");
    const after = await tablet.eval<Json>(`({ untouched: document.querySelector('.history-sec').classList.contains('untouched'), recap: !!document.querySelector('.hist-head .tick-switch') })`);
    check(after.untouched === false && after.recap, "after: seen rows in grey, and the 'Ticks' switch on the title line", after);
    const tabletTicks = await tickRows(tablet);
    check(same(tabletTicks.map((r) => `${r.seq}${r.ticked ? "+" : "-"}`), phoneTicks.map((r) => `${r.seq}${r.ticked ? "+" : "-"}`)), "the tablet's ticks are the phone's, row for row", { tablet: tabletTicks.slice(0, 4), phone: phoneTicks.slice(0, 4) });
    await reviewShot(tablet, "tablet-linked");

    // a tick on the tablet reaches the phone
    await tablet.eval("window.scrollTo(0, 0)");
    await tablet.tap(`.trow[data-seq="${empanadas}"] > .tick`);
    await tablet.waitFor(`document.querySelector('.trow[data-seq="${empanadas}"]')?.classList.contains('ticked') || null`, "the empanadas ticked off on the tablet");
    check((await tickSaid(tablet)).sub === "Only you see your ticks", "a linked device's note: only you see them");
    const tickedOn = (p: Phone, seq: number, what: string) => p.waitFor(`document.querySelector('.trow[data-seq="${seq}"]')?.classList.contains('ticked') || null`, what, 40_000);
    await tickedOn(ana, empanadas, "the tablet's tick on the phone's open page, with nobody touching it");
    check(same((await tickRows(ana)).map((r) => r.ticked), (await tickRows(tablet)).map((r) => r.ticked)), "phone and tablet agree");

    // ticked and closed in the same breath; then one ticked offline: both arrive. A browser may drop a closing page's
    // last request (Chrome on Linux does, now and then): then the tick waits on the tablet and goes up on its next visit
    const next = async (desc: string) => (await write(ben, "chit_add_expense", { desc, kind: "other", currency: "ARS", total: "3000", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"] })).done.data.seq as number;
    const stamps = await next("Stamps");
    await tablet.goto(a.dash);
    must((await dashboardReady(tablet)).ok, "the tablet with Ben's stamps");
    // the worst moment for it: a fetch of the ticks is out and never comes back
    must(
      await tablet.eval<boolean>(`(() => { const real = window.fetch; window.__stuck = 0; window.fetch = (u, o) => String(u).endsWith('/ticks') && (o?.method ?? 'GET') === 'GET' ? (window.__stuck++, new Promise(() => {})) : real(u, o); window.dispatchEvent(new Event('online')); const b = document.querySelector('.trow[data-seq="${stamps}"] > .tick'); if (!b || window.__stuck !== 1) return false; b.click(); location.href = 'about:blank'; return true; })()`),
      "the stamps ticked with a fetch still out, the page closed at once",
    );
    const coffee = await next("Coffee to go");
    await tablet.goto(a.dash);
    must((await dashboardReady(tablet)).ok, "the tablet with Ben's coffee");
    check((await tickRows(tablet)).find((r) => r.seq === stamps)?.ticked === true, "the tablet kept the tick made right before closing");
    await tickedOn(ana, stamps, "a tick made right before closing, on the phone by the tablet's next visit");
    const tries = await recordRequests(tablet);
    await tablet.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await tablet.tap(`.trow[data-seq="${coffee}"] > .tick`);
    await tickedOn(tablet, coffee, "the coffee ticked offline");
    for (const until = Date.now() + 10_000; !tries.list.some(isTickSave) && Date.now() < until; ) await sleep(50);
    check(tries.list.some(isTickSave), "its save was tried, with no network");
    tries.stop();
    check(!(await tablet.eval<boolean | null>(ticksSaved(a.group))), "offline, the tick waits on the tablet");
    await tablet.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await tickedOn(ana, coffee, "the tick made offline, on the phone, once the tablet is back online");

    // opened with no connection (the page never hears what the server allows), ticked, then back online
    const tea = await next("Tea");
    const noConfig = await tablet.send("Page.addScriptToEvaluateOnNewDocument", { source: "(() => { const real = window.fetch; window.__cut = true; window.fetch = (u, o) => window.__cut && String(u).endsWith('/api/config') ? Promise.reject(new TypeError('offline')) : real(u, o); })()" });
    await tablet.goto(a.dash);
    must((await dashboardReady(tablet)).ok, "the tablet with Ben's tea");
    await tablet.tap(`.trow[data-seq="${tea}"] > .tick`);
    await tickedOn(tablet, tea, "the tea ticked");
    await tablet.eval("(() => { window.__cut = false; window.dispatchEvent(new Event('online')); return true; })()");
    await tickedOn(ana, tea, "a tick made on a page opened offline, on the phone, once the connection is back");
    await tablet.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: noConfig.identifier });

    // her own Undo is the one thing that un-ticks: taken back on the tablet after it went up, gone on the phone too
    const map = await next("Map");
    await tablet.goto(a.dash);
    must((await dashboardReady(tablet)).ok, "the tablet with Ben's map");
    const sent = (on: boolean) => `(async () => { const t = JSON.parse(localStorage.getItem('chit:g:${a.group}')).tick_link.token; const r = await fetch('/api/g/${a.group}/ticks', { headers: { 'x-view-key': JSON.parse(localStorage.getItem('chit:g:${a.group}')).view_key, 'x-tick-token': t } }); const s = JSON.parse((await r.json()).ticks); return (${map} <= s.upTo ? !s.holes.includes(${map}) : s.extra.includes(${map})) === ${on} || null; })()`;
    // the save arrives, its answer doesn't: the tablet can't know the server has the tick it now takes back
    await tablet.eval("(() => { const real = window.fetch; let once = true; window.fetch = async (u, o) => { const r = await real(u, o); if (once && String(u).endsWith('/ticks') && o?.method === 'PUT') { once = false; throw new TypeError('the answer was lost'); } return r; }; return true; })()");
    await tablet.tap(`.trow[data-seq="${map}"] > .tick`);
    await tablet.waitFor(sent(true), "the map's tick on the server");
    await tablet.tap({ button: "Undo", within: ".tick-toast" });
    await tablet.waitFor(sent(false), "the Undo on the server");
    await ana.goto(a.dash);
    must((await dashboardReady(ana)).ok, "the phone after the Undo");
    await ana.waitFor(ticksSaved(a.group), "the phone level with the server");
    check(!(await ana.eval<boolean>(`document.querySelector('.trow[data-seq="${map}"]').classList.contains('ticked')`)), "undone on the tablet: not ticked on the phone either");
    await ana.tap(`.trow[data-seq="${map}"] > .tick`);
    await tickedOn(tablet, map, "ticked again on the phone: on the tablet too");

    // Ben voids a row both have ticked: struck through, and ticked off on both all the same
    await write(ben, "chit_void", { seq: stamps, reason: "logged twice" });
    for (const p of [ana, tablet]) {
      await p.goto(a.dash);
      must((await dashboardReady(p)).ok, "the dashboard after Ben's void");
      const v = await p.eval<Json>(`(() => { const e = document.getElementById('e${stamps}'); return { voided: e.classList.contains('voided'), ticked: !!e.closest('.trow.ticked'), waiting: document.querySelectorAll('.history-sec .trow > .tick').length }; })()`);
      check(v.voided && v.ticked && v.waiting === 0, `${p.name}: the voided row stays ticked off, nothing waits`, v);
    }

    // Ticks off: all in colour, no ticks, no line; it stays so on this device
    await tablet.tap(".hist-head .tick-switch");
    const recap = await tablet.eval<Json>(`({ recap: document.querySelector('.history-sec').classList.contains('recap'), checked: document.querySelector('.hist-head .tick-switch')?.getAttribute('aria-checked'), ticked: document.querySelectorAll('.history-sec .trow.ticked').length, rings: document.querySelectorAll('.history-sec .trow > .tick').length, line: !!document.querySelector('.history-sec .seen-line'), all: !!document.querySelector('.history-sec .tick-all'), rows: document.querySelectorAll('.history-sec .slips .trow').length })`);
    check(recap.recap && recap.checked === "false" && recap.ticked === 0 && recap.rings === 0 && !recap.line && !recap.all && recap.rows > 0, "Ticks off: every row in colour, no rings, no seen line, no 'Tick off all'", recap);
    await reviewShot(tablet, "history-recap");
    await tablet.goto(a.dash);
    must((await dashboardReady(tablet)).ok, "the tablet again");
    check(await tablet.eval<boolean>("document.querySelector('.history-sec').classList.contains('recap')"), "Ticks stay off on this device after a reload");
    check(!(await ana.eval<boolean>("document.querySelector('.history-sec').classList.contains('recap')")), "the phone keeps its own look");
    await tablet.tap(".hist-head .tick-switch");
    check(await tablet.eval<boolean>("!document.querySelector('.history-sec').classList.contains('recap') && document.querySelectorAll('.history-sec .trow.ticked').length > 0"), "Ticks on again: the grey rows are back");

    // the keyboard: Space on the switch turns the ticks off and the focus stays on the switch (drawn again), so a second
    // Space turns them back on, not the page down
    await tablet.eval("(() => { const b = document.querySelector('.hist-head .tick-switch'); b.scrollIntoView({ block: 'center', behavior: 'instant' }); b.focus(); return true; })()");
    const SW = "(() => { const b = document.querySelector('.hist-head .tick-switch'); return { checked: b ? b.getAttribute('aria-checked') : null, focused: !!b && document.activeElement === b, y: Math.round(scrollY) }; })()";
    const k0 = await tablet.eval<Json>(SW);
    await tablet.space();
    const k1 = await tablet.waitFor<Json>(`(() => { const s = ${SW}; return s.checked === 'false' ? s : null; })()`, "Space to turn the ticks off");
    check(k0.checked === "true" && k0.focused && k1.focused, "Space on the Ticks switch turns them off, and the keyboard stays on the switch", { k0, k1 });
    await tablet.space();
    const k2 = await tablet.waitFor<Json>(`(() => { const s = ${SW}; return s.checked === 'true' ? s : null; })()`, "a second Space to turn them back on");
    check(k2.focused && k2.y === k0.y, "a second Space turns them back on, the focus still on the switch, the page where it was", { k0, k2 });

    // "Not you? Unlink this phone": the ticks go with the person. History, drawn again with no reload, has nothing in
    // grey and no Ticks switch, until whoever is here ticks
    await tablet.tap({ button: "Not you? Unlink this phone" });
    await tablet.waitFor("!!document.querySelector('.add-sec .me-card') || null", "'This is me' again once unlinked");
    await tablet.tap('.tabs [data-tab="history"]');
    const gone = await tablet.eval<Json>("({ untouched: document.querySelector('.history-sec').classList.contains('untouched'), sw: !!document.querySelector('.hist-head .tick-switch'), rows: document.querySelectorAll('.history-sec .slips .trow').length })");
    check(gone.untouched === true && !gone.sw && gone.rows > 0, "unlinked, with no reload: History in full colour and no Ticks switch", gone);

    // at the foot of the page: only the oldest row ticked, the seen line over it; the row above it ticked from the very
    // bottom of the page moves under the line, and stays where it was on screen though the page can't scroll further
    const LAST = "[...document.querySelectorAll('.history-sec .slips .trow')].filter((r) => !r.parentElement.closest('.trow'))";
    const SHOW_ALL = "(() => { const all = [...document.querySelectorAll('.history-sec button')].find((b) => /^Show all/.test(b.textContent.trim())); if (all) all.click(); return true; })()";
    await tablet.eval(SHOW_ALL);
    must(
      await tablet.eval<boolean>(`(() => { const k = 'chit:tick:${a.group}'; const t = JSON.parse(localStorage.getItem(k) || 'null'); const u = ${LAST}; const last = u[u.length - 1]; if (!t || !last || u.length < 3) return false; const g = last.querySelector('details.slip-group'); const seqs = (g ? g.dataset.seqs.split(',') : [last.dataset.seq]).map(Number); localStorage.setItem(k, JSON.stringify({ v: 1, upTo: 0, holes: [], extra: seqs, head: t.head })); return true; })()`),
      "the tablet's ticks set to the oldest row only",
    );
    await tablet.goto(a.dash);
    must((await dashboardReady(tablet)).ok, "the tablet, unlinked");
    await tablet.eval(SHOW_ALL);
    // History the last thing on the page, as in a group with no notes
    await tablet.eval("(() => { for (const s of ['.notes-sec', 'footer.foot-note']) { const e = document.querySelector(s); if (e) e.style.display = 'none'; } return true; })()");
    const foot = await tablet.eval<Json>(`(() => { const u = ${LAST}; const l = document.querySelector('.history-sec .seen-line'); return { seq: u[u.length - 2].dataset.seq, lineLast: !!l && !!(l.compareDocumentPosition(u[u.length - 1]) & Node.DOCUMENT_POSITION_FOLLOWING) && !(l.compareDocumentPosition(u[u.length - 2]) & Node.DOCUMENT_POSITION_FOLLOWING) }; })()`);
    must(foot.lineLast, "the seen line sits over the oldest row", foot);
    await tablet.eval("(() => { window.scrollTo(0, document.documentElement.scrollHeight); return true; })()");
    const ROW = `(() => { const r = document.querySelector('.trow[data-seq="${foot.seq}"]'); const b = r.getBoundingClientRect(); return { top: Math.round(b.top), y: Math.round(scrollY), vh: innerHeight, max: Math.round(document.documentElement.scrollHeight - innerHeight), ticked: r.classList.contains('ticked'), room: !document.querySelector('.still-room').hidden }; })()`;
    const aimAt = await tablet.aim(`.trow[data-seq="${foot.seq}"] > .tick`);
    const f0 = await tablet.eval<Json>(ROW);
    must(f0.y === f0.max && !f0.ticked, "the page at its very foot, the row not ticked yet", f0);
    await tablet.press(aimAt);
    const f1 = await tablet.waitFor<Json>(`(() => { const s = ${ROW}; return s.ticked ? s : null; })()`, "the row ticked at the foot of the page");
    check(Math.abs(f1.top - f0.top) <= 1 && f1.room && f1.y === f1.max, "ticked at the very foot of the page: the row stays where it was on screen (room is made under the page, just enough)", { f0, f1 });
    await tablet.eval("(() => { window.scrollBy(0, -innerHeight); return true; })()");
    const f2 = await tablet.waitFor<Json>(`(() => { const s = ${ROW}; return s.room ? null : s; })()`, "the room under the page to go once the page is scrolled back up");
    check(Math.abs(f2.y - (f1.y - f1.vh)) <= 1 && Math.abs(f2.top - (f1.top + f1.vh)) <= 1, "the room goes once the page is scrolled back up, and nothing on screen moves when it does: exactly one screen up", { f1, f2 });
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
    await later.tap({ button: "This is me: use my passkey", within: ".mine-sec" });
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
  const n = await step("n. Ana starts a second group, 'Ski week': its welcome leads with 'Already use Chit in Claude?' (this phone knows Test trip); she pastes her laptop link there (one passkey tap), and the Group tab's 'Use my existing link here too' says it works too; that link then lists both groups and writes to the one named", async () => {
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
    // the welcome: Invite someone first (she made the group), then the link Claude already has, open; a new link folded
    const wr = await ana.eval<Json>(`(() => {
      const w = document.querySelector('.welcome');
      const c = w?.querySelector('.w-reuse');
      const i = document.querySelector('#w-reuse-link');
      const more = w?.querySelector('details.w-more');
      const inv = [...(w?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Invite someone');
      return {
        title: c?.querySelector('h3')?.textContent.trim() ?? '',
        lede: c?.querySelector('.talk-lede')?.textContent.trim() ?? '',
        field: i && i.getClientRects().length ? { type: i.type, auto: i.autocomplete, label: i.closest('label')?.textContent.trim() } : null,
        more: more ? { open: more.open, summary: more.querySelector('summary')?.textContent.trim(), link: !!more.querySelector('.linkbox'), title: !!more.querySelector('h3') } : null,
        order: !!inv && !!c && !!more && !!(inv.compareDocumentPosition(c) & 4) && !!(c.compareDocumentPosition(more) & 4),
        primaries: [...(w?.querySelectorAll('.btn.primary') ?? [])].map((b) => b.textContent.trim()),
        hand: w?.querySelector('.w-hand')?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
      };
    })()`);
    check(wr.title === "Already use Chit in Claude?" && wr.lede === "Paste the link Claude already has. One Face ID, and Claude sees Ski week too.", "a phone that knows another of her groups: the welcome asks for the link Claude already has", wr);
    check(wr.field && wr.field.type === "password" && wr.field.auto === "off" && wr.field.label === "The link Claude has", "its field is open, masked, autocomplete off: 'The link Claude has'", wr.field);
    check(wr.more && !wr.more.open && wr.more.summary === "Or make a new link for another assistant" && wr.more.link && !wr.more.title, "the new link is folded under 'Or make a new link for another assistant'", wr.more);
    check(wr.order && same(wr.primaries, ["Invite someone", "Add it here with my passkey"]) && wr.hand === "No assistant? Add an expense by hand", "Invite someone first, then the link she already has, then the folded new link; adding by hand stays one quiet line", wr);
    await reads(ana, "the welcome that leads with the link Claude already has");
    if (SHOTS) {
      await ana.eval("(() => { const w = document.querySelector('.welcome'); window.scrollTo(0, w.getBoundingClientRect().top + window.scrollY - 12); return true; })()");
      for (const scheme of ["light", "dark"]) {
        await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        await sleep(300);
        await ana.screenshot(join(SHOTS, `welcome-reuse-admin-${scheme}.png`));
      }
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    }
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
    // she pastes it where the welcome asks (the same form as the Group tab's, open)
    const before = await ana.passkeys();
    await ana.type("#w-reuse-link", e2.link2);
    await ana.tap({ button: "Add it here with my passkey", within: ".welcome" });
    const said = await ana.waitFor<string>(
      errorOr(".welcome .w-reuse", "document.querySelector('.welcome .w-done')?.parentElement.innerText.replace(/\\s+/g, ' ').trim() || null"),
      "the welcome saying Claude sees Ski week too",
      30_000,
    );
    must(!said.startsWith("ERROR"), "using her link in Ski week worked", said);
    check(said === "Done: Claude sees Ski week too. Tell it what you paid: Ski week: I paid 60 for dinner, split evenly", "the welcome: 'Done: Claude sees Ski week too. Tell it what you paid', with the group named in the example", said);
    check(await ana.eval<boolean>("document.activeElement?.classList.contains('w-done') ?? false"), "the focus moves to what it says (the button it pressed is gone)");
    if (SHOTS) {
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await ana.eval("(() => { const w = document.querySelector('.welcome'); window.scrollTo(0, w.getBoundingClientRect().top + window.scrollY - 12); return true; })()");
      await sleep(300);
      await ana.screenshot(join(SHOTS, "welcome-reuse-done.png"));
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    }
    const done = await ana.waitFor<string>("document.querySelector('.reuse-card.done')?.textContent.replace(/\\s+/g, ' ').trim() || null", "the Group tab's card saying the link works here too");
    check(/^Your link works here too/.test(done) && /It adds entries here as Ana\./.test(done) && /say its name/.test(done), "the Group tab's card says the link works here too, as Ana, and to name the group in the chat", done);
    const after = await ana.passkeys();
    check(after.signCount === before.signCount + 1, "one passkey signature", { before: before.signCount, after: after.signCount });
    check(await ana.eval<boolean>(`!!JSON.parse(localStorage.getItem('chit:g:${ski}')).tick_link && !document.querySelector('.tick-sync')`), "that same signature linked this phone's ticks in Ski week too");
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

  // ------------------------------------------------------------ s. archiving
  await step("s. Archiving: in 'Beach day' (Ana, Eli invited), snacks split and Eli paying back leave everyone square: History suggests archiving; Not yet; Archive (one passkey); home lists it under Archived; a late expense reopens it; the Group tab's Archive with its confirm, and Reopen", async () => {
    await ana.goto(`${ctx.origin}/new#${ctx.env.createKey}`);
    await ana.waitFor("document.querySelector('#g-name') && document.querySelector('#me-name')", "the create form");
    await ana.type("#g-name", "Beach day");
    await ana.type("#me-name", "Ana");
    await ana.tap({ button: "Create group" });
    const link = await ana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Beach day's connector link", 30_000);
    must(!link.startsWith("ERROR"), "creating Beach day worked", link);
    const dash = await ana.eval<string>("location.href");
    await dashInvite(ana, "Eli");
    const beach = await connect(ctx, link);
    await ok(beach, "chit_add_expense", { desc: "Snacks", currency: "USD", total: "20", paid_by: "me", split_equally: ["me", "Eli"], confirmed: true });
    // spent, but nobody has paid anybody back yet: no suggestion
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Beach day verifies");
    await sleep(600);
    check(!(await ana.eval<boolean>("!!document.querySelector('.arch-slot .arch-card')")), "owed money: no archive suggestion");
    await ok(beach, "chit_record_payment", { from: "Eli", to: "me", amount: "10", currency: "USD", confirmed: true });

    const CARD = "(() => { const c = document.querySelector('.arch-slot .arch-card'); return c && c.getClientRects().length ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Beach day verifies after the payment");
    const said = await ana.waitFor<string>(CARD, "the archive suggestion on History");
    check(/^All settled up Is Beach day over\? Archive it: it moves under Archived on everyone's home page\. Nothing is deleted\. Archive Not yet$/.test(said), "History: 'All settled up', the question, Archive / Not yet", said);
    await reads(ana, "History with the archive suggestion");
    const onGroup = await ana.eval<number>("(() => { document.querySelector('.tabs [data-tab=\"group\"]').click(); return [...document.querySelectorAll('.arch-slot .arch-card')].filter((e) => e.getClientRects().length).length; })()");
    check(onGroup === 0, "not on the Group tab (it has its own Archive card)", onGroup);
    await ana.eval("document.querySelector('.tabs [data-tab=\"history\"]').click()");

    // Not yet: gone, and still gone after a reload (until something new is logged)
    await ana.tap({ button: "Not yet" });
    check((await ana.eval(CARD)) === null, "Not yet: the suggestion goes");
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Beach day verifies again");
    await sleep(600);
    check((await ana.eval(CARD)) === null, "and stays away after a reload");

    // asked again (as after something new): Archive, one passkey signature
    await ana.eval(`localStorage.removeItem('chit:arch-later:' + ${JSON.stringify(/\/g\/([A-Za-z0-9_-]+)#/.exec(dash)?.[1] ?? "")})`);
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Beach day verifies once more");
    await ana.waitFor(CARD, "the suggestion again");
    const s0 = (await ana.passkeys()).signCount;
    await ana.tap({ button: "Archive" });
    const archived = await ana.waitFor<string>("(() => { const c = document.querySelector('.arch-slot .arch-card.is-archived'); return c ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()", "the archived line", 30_000);
    check(/^Archived \d+ \w+, by you\. Everything stays readable, and a new entry or fix reopens it\. Reopen Archived\. Beach day is under Archived on the home page now\.$/.test(archived), "History: 'Archived · 16 Dec, by you', Reopen, and what happened", archived);
    check((await ana.passkeys()).signCount === s0 + 1, "one passkey signature");
    const grp = await ok(beach, "chit_group");
    check(/\nArchived: \d+ \w+ by Ana \(note #\d+\): the group is over\./.test(grp.text) && /: Archived: all settled\./.test(grp.text), "chit_group says it is archived, and the note reads 'Archived: all settled.'", grp.text.split("\n").filter((l) => /rchived/.test(l)));
    await reads(ana, "History, archived");
    await ana.eval("document.querySelector('.tabs [data-tab=\"group\"]').click()");
    const box = await ana.eval<string>("document.querySelector('.arch-sec')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''");
    check(/^Archive Archived \d+ \w+, by you\. Everything stays readable, and a new entry or fix reopens it\. Reopen with my passkey/.test(box), "the Group tab: Archived, since when, Reopen with my passkey", box);
    await reads(ana, "the Group tab, archived");

    // home: under Archived, out of the main list
    const HOME = `(() => { const links = (sel) => [...document.querySelectorAll(sel)].map((a) => a.textContent.trim()); return { main: links('.grouplist:not(.arch-fold .grouplist) .grouplink'), archived: links('.arch-fold .grouplink'), fold: document.querySelector('.arch-fold summary')?.textContent.trim() ?? '' }; })()`;
    await ana.goto(`${ctx.origin}/`);
    const home = await ana.waitFor<Json>(`(() => { const h = ${HOME}; return h.main.length ? h : null; })()`, "the home list");
    check(home.archived.join() === "Beach day" && home.fold === "Archived (1)" && !home.main.includes("Beach day") && home.main.includes("Test trip"), "home: Beach day under 'Archived (1)', the others above", home);
    await ana.eval("(() => { const d = document.querySelector('.arch-fold'); if (d) d.open = true; })()");
    await reads(ana, "home with Archived open");

    // a late expense (her assistant) reopens it: it says so; the page and home follow
    const late = await ok(beach, "chit_add_expense", { desc: "Ice cream", currency: "USD", total: "6", paid_by: "me", split_equally: ["me", "Eli"], confirmed: true });
    check(/\nThis reopens Beach day: it was archived on \d+ \w+\./.test(late.text), "the assistant: 'This reopens Beach day'", late.text.split("\n").slice(0, 3));
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Beach day verifies after the late expense");
    await sleep(600);
    check((await ana.eval(CARD)) === null, "open again: no archived line, no suggestion (Eli owes 3.00)");
    await ana.goto(`${ctx.origin}/`);
    const home2 = await ana.waitFor<Json>(`(() => { const h = ${HOME}; return h.main.length ? h : null; })()`, "the home list again");
    check(home2.main.includes("Beach day") && !home2.archived.length, "home: Beach day back in the main list", home2);

    // the Group tab's Archive: a confirm first (and it says not everyone is square), then Reopen
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Beach day verifies for the Group tab");
    await ana.eval("document.querySelector('.tabs [data-tab=\"group\"]').click()");
    await ana.tap({ button: "Archive this group" });
    const confirm = await ana.eval<string>("document.querySelector('.arch-sec')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''");
    check(/^Archive Archive Beach day\? It moves under Archived on everyone's home page\. Nothing is deleted, and a new entry or fix reopens it\. Not everyone is square yet\. Archive with my passkey Cancel$/.test(confirm), "the confirm says what happens and that not everyone is square yet", confirm);
    await reads(ana, "the Group tab's Archive confirm");
    await ana.tap({ button: "Archive with my passkey" });
    await ana.waitFor("!!document.querySelector('.arch-sec .btn') && /Reopen with my passkey/.test(document.querySelector('.arch-sec').innerText)", "archived from the Group tab", 30_000);
    check(/\nArchived: /.test((await ok(beach, "chit_group")).text) && /: Archived\.(\n|$)/m.test((await ok(beach, "chit_group")).text), "archived, with the plain note 'Archived.' (not settled)");
    await ana.tap({ button: "Reopen with my passkey" });
    await ana.waitFor("/Archive this group/.test(document.querySelector('.arch-sec')?.innerText ?? '')", "reopened", 30_000);
    check(!/\nArchived: /.test((await ok(beach, "chit_group")).text), "Reopen: open again (chit_group says nothing about archiving)");
    await beach.close();
  });

  // ------------------------------------------------------------ t. ways to pay
  const lakeT = await step("t. Ways to pay: in 'Lake weekend' (Ana, Ben joined), Ana adds Revolut, IBAN and USDC on Base on the Group tab (a bad IBAN is refused before any passkey; one signature for the list); Ben taps Pay on his row, picks IBAN, marks it paid (note 'Paid by bank transfer', via the IBAN); Ana changes her Revolut tag and Ben sees one calm line", async () => {
    const IBAN = "DE89370400440532013000";
    const ADDR = `0x4b1e${"0".repeat(32)}a07d`;
    await ana.goto(`${ctx.origin}/new#${ctx.env.createKey}`);
    await ana.waitFor("document.querySelector('#g-name') && document.querySelector('#me-name')", "the create form");
    await ana.type("#g-name", "Lake weekend");
    await ana.type("#me-name", "Ana");
    await ana.tap({ button: "Create group" });
    const link = await ana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Lake weekend's connector link", 30_000);
    must(!link.startsWith("ERROR"), "creating Lake weekend worked", link);
    const dash = await ana.eval<string>("location.href");
    const join = await dashInvite(ana, "Ben");
    await ben.goto(join);
    await ben.waitFor(hasButton("Join"), "the Join button for Lake weekend");
    await ben.tap({ button: "Join" });
    const benLink = await ben.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Ben's connector link for Lake weekend", 30_000);
    must(!benLink.startsWith("ERROR"), "Ben joined Lake weekend", benLink);
    // Ben's phone knows Test trip: his welcome leads with the link Claude already has; docs/screens/welcome-reuse.png
    const bw = await ben.eval<Json>(`(() => { const w = document.querySelector('.welcome'); return { title: w?.querySelector('.w-reuse h3')?.textContent.trim() ?? '', lede: w?.querySelector('.w-reuse .talk-lede')?.textContent.trim() ?? '', primaries: [...(w?.querySelectorAll('.btn.primary') ?? [])].map((b) => b.textContent.trim()), more: w?.querySelector('details.w-more:not([open]) summary')?.textContent.trim() ?? '' }; })()`);
    check(
      bw.title === "Already use Chit in Claude?" && bw.lede === "Paste the link Claude already has. One Face ID, and Claude sees Lake weekend too." && same(bw.primaries, ["Add it here with my passkey"]) && bw.more === "Or make a new link for another assistant",
      "joining from a phone that knows another of his groups: the welcome leads with the link Claude already has, a new link folded",
      bw,
    );
    await ben.eval("(() => { const w = document.querySelector('.welcome'); window.scrollTo(0, w.getBoundingClientRect().top + window.scrollY - 12); return true; })()");
    for (const scheme of SHOTS ? ["light", "dark"] : ["light"]) {
      await ben.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      await sleep(300);
      // (this step's own `join` is the invite link)
      await ben.screenshot(scheme === "light" ? `${SCREENS}/welcome-reuse.png` : `${SHOTS}/welcome-reuse-dark.png`);
    }
    await ben.send("Emulation.setEmulatedMedia", { features: [] });
    const benDash = await ben.eval<string>("location.href");
    const lake = await connect(ctx, link);
    await ok(lake, "chit_add_expense", { desc: "Boat rental", currency: "EUR", total: "80", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });

    // Ana's Settle up: Ben owes her and she lists no ways to be paid: one line says so, and takes her to the card
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Lake weekend verifies on Ana's phone");
    await ana.tap('.tabs [data-tab="money"]');
    const nudge = await ana.waitFor<string>("document.querySelector('.settle-ways')?.textContent.replace(/\\s+/g, ' ').trim() || null", "the 'no ways yet' line on Settle up");
    check(nudge === "They can't see how to pay you yet (Revolut, IBAN, crypto). Add your ways to be paid", "Settle up says she lists no ways to be paid, with a way there", nudge);
    await ana.tap(".settle-ways-go");
    check(await ana.eval<boolean>("document.querySelector('.dash').dataset.tab === 'group' || document.querySelector('#app').dataset.tab === 'group' || !!document.querySelector('.tabs [data-tab=\"group\"][aria-selected=\"true\"]')"), "the line opens the Group tab");
    // Ana's Group tab: the card, nothing listed yet
    const CARD = "(() => { const c = document.querySelector('.pt-sec'); return c && c.getClientRects().length ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    const empty = await ana.waitFor<string>(CARD, "the Ways to pay me card");
    check(/^Ways to pay me Everyone in the group sees these\. Only your passkey can change them\. Set them for all your groups and tabs at once on the start page\. None yet\. Add how people can pay you back\. Add a way$/.test(empty), "the card: who sees it, who can change it, the line to the start page (this phone knows her in other groups), none yet, Add a way", empty);
    check((await ana.eval<string | null>("document.querySelector('.pt-sec .pt-all a')?.getAttribute('href') ?? null")) === "/#ways", "that line links to the start page's Ways to pay me");
    const s0 = (await ana.passkeys()).signCount;
    // Revolut: typed with its @, kept without
    await ana.tap({ button: "Add a way", within: ".pt-sec" });
    await ana.type("#pt-handle", "@ana");
    await ana.tap({ button: "Add", within: ".pt-sec" });
    // IBAN: one digit wrong is refused here, before any passkey prompt
    await ana.tap({ button: "Add a way", within: ".pt-sec" });
    await ana.tap('.pt-kind[data-kind="iban"]');
    await ana.type("#pt-iban", "DE89 3704 0044 0532 0130 01");
    await ana.type("#pt-name", "Ana Example");
    await ana.tap({ button: "Add", within: ".pt-sec" });
    const bad = await ana.waitFor<string>("document.querySelector('.pt-sec .status.error')?.textContent.trim() || null", "the IBAN refusal");
    check(bad === "IBAN: the check digits don't match.", "a wrong IBAN: 'IBAN: the check digits don't match.'", bad);
    check((await ana.passkeys()).signCount === s0, "no passkey prompt for it");
    await ana.type("#pt-iban", "de89 3704 0044 0532 0130 00");
    await ana.tap({ button: "Add", within: ".pt-sec" });
    await ana.tap({ button: "Add a way", within: ".pt-sec" });
    await ana.tap('.pt-kind[data-kind="usdc-base"]');
    await ana.type("#pt-address", ADDR);
    await ana.tap({ button: "Add", within: ".pt-sec" });
    const listed = await ana.eval<string>(CARD);
    check(listed.includes("Revolut @ana Remove IBAN DE89 3704 0044 0532 0130 00 Ana Example Remove USDC on Base " + ADDR + " Remove") && /Save with my passkey Undo changes$/.test(listed), "three ways listed, nothing signed yet: Save with my passkey", listed);
    await reads(ana, "the Group tab's Ways to pay me");
    await paytoShot(ana, "group-card", ".pt-sec");
    await ana.tap({ button: "Save with my passkey", within: ".pt-sec" });
    const saved = await ana.waitFor<string>(errorOr(".pt-sec", "document.querySelector('.pt-sec .status.ok')?.textContent.trim() || null"), "the list saved", 30_000);
    check(saved === "Saved. Everyone in the group can see how to pay you now.", "saved, and it says who sees it", saved);
    check((await ana.passkeys()).signCount === s0 + 1, "one passkey signature for the whole list");
    const grp = await ok(lake, "chit_group");
    check(grp.text.includes(`\n  Ana (set ${grp.text.match(/Ana \(set ([^,]+),/)?.[1]}, signed by Ana's passkey): Revolut @ana · IBAN DE89 3704 0044 0532 0130 00 (Ana Example) · USDC on Base ${ADDR}\n`), "chit_group gives each way in full, signed by Ana's passkey", grp.text.split("\n").filter((l) => /Ways|Ana \(/.test(l)));

    // Ben: Pay on his row, the IBAN, Mark paid with the way filled in (one passkey signature)
    await ben.goto(benDash);
    must((await dashboardReady(ben)).ok, "Lake weekend verifies on Ben's phone");
    await ben.tap("li.transfer .t-pay");
    const SHEET = "(() => { const c = document.querySelector('li.transfer .t-sheet'); return c ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    const chips = await ben.waitFor<string>(SHEET, "the pay sheet");
    check(/^Pay Ana 40\.00 EUR Revolut IBAN USDC on Base Pick one\./.test(chips), "the sheet: Pay Ana 40.00 EUR, her three ways as chips", chips);
    await ben.tap('li.transfer .t-way[data-kind="crypto"]');
    const base = await ben.eval<string>(SHEET);
    check(base.includes(`USDC on Base: send on Base only. ${ADDR} Copy address`) && /No market rate here right now: owed 40\.00 EUR, in USDC at today's rate\./.test(base), "USDC on Base: the full address, Copy, and no rate here (this server has none)", base);
    await ben.tap('li.transfer .t-way[data-kind="iban"]');
    const iban = await ben.eval<string>(SHEET);
    check(/DE89 3704 0044 0532 0130 00 Ana Example Copy IBAN Copy name Signed by Ana's passkey · set \d+ \w+ Mark paid Close$/.test(iban), "IBAN: grouped in fours, the holder, Copy IBAN and Copy name, signed by Ana's passkey", iban);
    await reads(ben, "the open pay sheet");
    await paytoShot(ben, "pay-sheet", "li.transfer.paying");
    await ben.tap({ button: "Mark paid", within: "li.transfer .t-sheet" });
    const note = await ben.waitFor<string>("document.querySelector('#t-note')?.value ?? null", "the note, filled in");
    check(note === "Paid by bank transfer", "the note says 'Paid by bank transfer'", note);
    const b0 = (await ben.passkeys()).signCount;
    await ben.tap({ button: "Save with my passkey", within: "li.transfer" });
    const done = await ben.waitFor<string>(errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the payment saved", 30_000);
    check(/^Saved: You paid Ana 40\.00 EUR \(IBAN\)\./.test(done), "saved: 'You paid Ana 40.00 EUR (IBAN)'", done);
    check((await ben.passkeys()).signCount === b0 + 1, "one passkey signature for the payment");
    const last = (await ok(lake, "chit_history", { limit: 1 })).data.entries[0];
    check(last.type === "payment" && last.note === "Paid by bank transfer" && same(last.via, { kind: "iban", to: IBAN }) && last.amount === 4000, "one payment: note 'Paid by bank transfer', via the IBAN as Ana listed it", last);
    const card = await ben.waitFor<string>(`(() => { const r = [...document.querySelectorAll('.history-sec details.ent')].find((d) => /paid Ana/.test(d.innerText)); return r ? r.textContent.replace(/\\s+/g, ' ') : null; })()`, "the payment's card in History");
    check(/payment · via IBAN/.test(card) && /via IBAN · to DE89 3704 0044 0532 0130 00/.test(card), "History: the card says 'via IBAN · to DE89 …'", card);

    // Ana changes her Revolut tag (one signature); Ben sees one calm line, until Got it
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Lake weekend verifies for the change");
    await ana.eval("document.querySelector('.tabs [data-tab=\"group\"]').click()");
    await ana.waitFor(CARD, "the card again");
    await ana.tap('.pt-sec .pt-remove[aria-label="Remove Revolut"]');
    await ana.tap({ button: "Add a way", within: ".pt-sec" });
    await ana.tap('.pt-kind[data-kind="revolut"]');
    await ana.type("#pt-handle", "revolut.me/ana.example");
    await ana.tap({ button: "Add", within: ".pt-sec" });
    const s1 = (await ana.passkeys()).signCount;
    await ana.tap({ button: "Save with my passkey", within: ".pt-sec" });
    await ana.waitFor(errorOr(".pt-sec", "document.querySelector('.pt-sec .status.ok')?.textContent.trim() || null"), "the change saved", 30_000);
    check((await ana.passkeys()).signCount === s1 + 1 && (await ana.eval<string>(CARD)).includes("Revolut @ana.example"), "changed with one signature: Revolut @ana.example");
    await ana.eval("document.querySelector('.tabs [data-tab=\"history\"]').click()");
    await sleep(400);
    check(!(await ana.eval<boolean>("!!document.querySelector('.pt-slot .pt-strip')")), "Ana sees no line about her own change");
    const STRIP = "(() => { const c = document.querySelector('.pt-slot .pt-strip'); return c && c.getClientRects().length ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    await ben.goto(benDash);
    must((await dashboardReady(ben)).ok, "Lake weekend verifies on Ben's phone after the change");
    await ben.eval("document.querySelector('.tabs [data-tab=\"history\"]').click()");
    const strip = await ben.waitFor<string>(STRIP, "the change line on History");
    check(/^Ana changed their payment details on \d+ \w+, signed by their passkey\. Check with Ana before sending money\. Got it$/.test(strip), "Ben: 'Ana changed their payment details on …, signed by their passkey. Check with Ana before sending money.'", strip);
    await reads(ben, "History with the change line");
    await ben.tap({ button: "Got it", within: ".pt-slot" });
    check((await ben.eval(STRIP)) === null, "Got it: the line goes");
    await ben.goto(benDash);
    must((await dashboardReady(ben)).ok, "Lake weekend verifies once more");
    await sleep(600);
    check((await ben.eval(STRIP)) === null, "and stays away after a reload");
    const after = await ok(lake, "chit_group");
    check(/\n {2}Ana \(changed \d+ \w+, signed by Ana's passkey; check with Ana before sending\): IBAN DE89 3704 0044 0532 0130 00 \(Ana Example\) · USDC on Base 0x4b1e0+a07d · Revolut @ana\.example\n/.test(after.text), "chit_group: the new list in full, changed lately, check with Ana first", after.text.split("\n").filter((l) => /Ana \(/.test(l)));

    // Ana drops Revolut while Ben's confirm for it is open: his save never signs the old way; he is back on the sheet,
    // with her ways as they are now and the word why
    await ok(lake, "chit_add_expense", { desc: "Fuel", currency: "EUR", total: "20", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
    await ben.goto(benDash);
    must((await dashboardReady(ben)).ok, "Lake weekend verifies for a second payment");
    await ben.tap('.tabs [data-tab="money"]');
    await ben.tap("li.transfer .t-pay");
    await ben.waitFor(SHEET, "the pay sheet again");
    await ben.tap('li.transfer .t-way[data-kind="revolut"]');
    await ben.tap({ button: "Mark paid", within: "li.transfer .t-sheet" });
    const viaRev = await ben.waitFor<string>("document.querySelector('li.transfer .t-via')?.innerText.replace(/\\s+/g, ' ').trim() || null", "the confirm, by Revolut");
    check(viaRev === "To Ana · Revolut · @ana.example", "the confirm says 'To Ana · Revolut · @ana.example'", viaRev);
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Lake weekend verifies for the second change");
    await ana.eval("document.querySelector('.tabs [data-tab=\"group\"]').click()");
    await ana.waitFor(CARD, "the card, to drop Revolut");
    await ana.tap('.pt-sec .pt-remove[aria-label="Remove Revolut"]');
    await ana.tap({ button: "Save with my passkey", within: ".pt-sec" });
    await ana.waitFor(errorOr(".pt-sec", "document.querySelector('.pt-sec .status.ok')?.textContent.trim() || null"), "Revolut dropped", 30_000);
    await ben.tap({ button: "Save with my passkey", within: "li.transfer" });
    // Ben's page may know already (the save reads her list as it is), or not yet (the save meets a newer record and
    // asks to save again; that one reads it)
    const BACK = "(() => { const s = document.querySelector('li.transfer .t-sheet .status.error'); if (s) return 'sheet:' + s.closest('.t-sheet').innerText.replace(/\\s+/g, ' ').trim(); const e = document.querySelector('li.transfer .t-confirm .status.error'); return e ? 'confirm:' + e.textContent.trim() : null; })()";
    let back = await ben.waitFor<string>(BACK, "the save to meet the change", 30_000);
    if (back.startsWith("confirm:")) {
      line("INFO", `   Ben's save met the newer record first: ${back.slice(8)}`);
      await ben.tap({ button: "Save again", within: "li.transfer" });
      back = await ben.waitFor<string>("(() => { const s = document.querySelector('li.transfer .t-sheet .status.error'); return s ? 'sheet:' + s.closest('.t-sheet').innerText.replace(/\\s+/g, ' ').trim() : null; })()", "back on the sheet", 30_000);
    }
    check(
      /^sheet:Pay Ana 10\.00 EUR IBAN USDC on Base Pick one\./.test(back) && back.endsWith("Ana just changed their ways to be paid. Look at them again, then pay."),
      "back on the sheet: her ways as they are now (no Revolut), nothing picked, 'Ana just changed their ways to be paid. Look at them again, then pay.'",
      back,
    );
    const still = (await ok(lake, "chit_history", { limit: 1 })).data.entries[0];
    check(still.type === "expense" && still.desc === "Fuel", "nothing was recorded by the old way", still);
    // picked again (as the first time: Mark paid is greyed out, inactive, until a way is picked), then read
    await ben.tap('li.transfer .t-way[data-kind="iban"]');
    await reads(ben, "the pay sheet after her list changed");
    await ben.tap({ button: "Close", within: "li.transfer .t-sheet" });
    await lake.close();
    return { link, dash, benDash, ADDR, benLink };
  });

  await step("u. Found on chain (CHAIN_LOOKUP, a fake Base node): in Lake weekend Ben pays Ana 25.00 USD in USDC on Base from the sheet, no transaction given; the server finds a transfer of that amount (from a wallet Ben hasn't listed: 'a matching transfer'); Ana's History card says 'on Base · seen', then 'on Base ✓' once the node calls it final, with View tx and the quiet line; chit_history and chit_check_payment give the link", async () => {
    const { link, dash, benDash, ADDR } = lakeT;
    const BEN_WALLET = "0x0000000000000000000000000000000000000b0b";
    const TX = `0x${"5e".repeat(32)}`;
    const URL_TX = `https://basescan.org/tx/${TX}`;
    const lake = await connect(ctx, link);
    // Fuel voided, so Ben owes only what this step adds: 25.00 USD (this server has no market rates: a USD payment is
    // looked for as it is)
    const fuel = (await ok(lake, "chit_history", { limit: 1 })).data.entries[0];
    must(fuel.desc === "Fuel", "the last entry is Fuel", fuel);
    await write(lake, "chit_void", { seq: fuel.seq, reason: "logged in the wrong group" });
    await ok(lake, "chit_add_expense", { desc: "Kayaks", currency: "USD", total: "50", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
    // Ben's transfer is on the node already, a minute old
    chainNode.mined(TX, chainNode.at(Date.now() - 60_000), "25.00", ADDR, BEN_WALLET);

    await ben.goto(benDash);
    must((await dashboardReady(ben)).ok, "Lake weekend verifies on Ben's phone for the USDC payment");
    await ben.tap('.tabs [data-tab="money"]');
    await ben.tap("li.transfer .t-pay");
    const SHEET = "(() => { const c = document.querySelector('li.transfer .t-sheet'); return c ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    const sheet = await ben.waitFor<string>(SHEET, "the pay sheet for 25.00 USD");
    check(/^Pay Ana 25\.00 USD /.test(sheet), "the sheet: Pay Ana 25.00 USD", sheet);
    await ben.tap('li.transfer .t-way[data-kind="crypto"]');
    await ben.tap({ button: "Mark paid", within: "li.transfer .t-sheet" });
    await ben.waitFor("document.querySelector('#t-tx') ? true : null", "the confirm, with the optional transaction link");
    await ben.tap({ button: "Save with my passkey", within: "li.transfer" });
    const saved = await ben.waitFor<string>(errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the USDC payment saved", 30_000);
    check(/^Saved: You paid Ana 25\.00 USD \(USDC on Base\)\./.test(saved), "saved: 'You paid Ana 25.00 USD (USDC on Base)'", saved);
    const paid = (await ok(lake, "chit_history", { limit: 1 })).data.entries[0];
    check(paid.type === "payment" && same(paid.via, { kind: "crypto", network: "base", token: "USDC", to: ADDR }), "one payment, via USDC on Base to Ana's address, no tx", paid);
    const seq = paid.seq as number;

    // Ana's History: the chip on the row, then what was found inside the card
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Lake weekend verifies on Ana's phone for the chain lookup");
    await ana.eval("document.querySelector('.tabs [data-tab=\"history\"]').click()");
    line("INFO", `   Ana's page is ${await ana.eval<string>("document.visibilityState")}`);
    const CHIP = `document.querySelector('#e${seq} .chain-chip')?.textContent.trim() || null`;
    const seen = await ana.waitFor<string>(CHIP, "the chip on Ben's payment", 30_000);
    check(seen === "on Base · seen", "the row's chip: 'on Base · seen'", seen);
    await ana.tap(`#e${seq} summary`);
    const BODY = `(() => { const b = document.querySelector('#e${seq} .ent-body'); if (!b || !b.getClientRects().length) return null; const f = b.querySelector('.chain-found'); const q = b.querySelector('.chain-quiet'); const a = b.querySelector('a.chain-tx'); return f ? { found: f.textContent.replace(/\\s+/g, ' ').trim(), quiet: q ? q.textContent.trim() : null, href: a ? a.getAttribute('href') : null, target: a ? a.getAttribute('target') : null, rel: a ? a.getAttribute('rel') : null } : null; })()`;
    const open = await ana.waitFor<Json>(BODY, "the open card's chain line");
    check(/^A matching transfer on Base · 25\.00 USDC from 0x0000…0b0b · \d+ confirmations, not final yet · View tx ↗$/.test(open.found), "inside: 'A matching transfer on Base · 25.00 USDC from 0x0000…0b0b · N confirmations, not final yet · View tx ↗' (Ben listed no wallet)", open.found);
    check(open.quiet === "Found by the Chit server on a public node by amount and time: it may be someone else's, so check it's Ben's. View tx to check it yourself.", "the quiet line: found by amount and time, check it's Ben's", open.quiet);
    check(open.href === URL_TX && open.target === "_blank" && open.rel === "noopener noreferrer", "View tx opens basescan in a new tab", open);
    await reads(ana, "the payment found on chain (seen), open");
    await paytoShot(ana, "chain-seen", `#e${seq}`);

    // the node calls it final: the server's next look (every minute while seen) and the page's (every 15 s) show it
    chainNode.finalized = chainNode.head;
    const t0 = Date.now();
    const fin = await ana.waitFor<string>(`(() => { const c = ${CHIP}; return c === 'on Base · seen' ? null : c; })()`, "the chip to turn final", 150_000);
    check(fin === "on Base ✓", "the row's chip: 'on Base ✓'", fin);
    line("INFO", `   final on the page ${Math.round((Date.now() - t0) / 1000)} s after the node said so`);
    const done = await ana.waitFor<Json>(BODY, "the open card's chain line, final");
    check(done.found === "A matching transfer on Base · 25.00 USDC from 0x0000…0b0b · final · View tx ↗", "inside: 'A matching transfer on Base · 25.00 USDC from 0x0000…0b0b · final · View tx ↗'", done.found);
    await reads(ana, "the payment found on chain (final), open");
    await paytoShot(ana, "chain-final", `#e${seq}`);

    // the assistant: the line in chit_history, and chit_check_payment
    const hist = await ok(lake, "chit_history", { limit: 1 });
    check(hist.text.includes(`on chain: a matching transfer (not proven to be Ben's), final on Base: 25.00 USDC from 0x0000…0b0b · ${URL_TX}`), "chit_history: 'on chain: a matching transfer (not proven to be Ben's), final on Base: 25.00 USDC from 0x0000…0b0b · <link>'", hist.text.split("\n")[0]);
    const chk = await ok(lake, "chit_check_payment", { entry: seq });
    check(
      chk.data.status === "final" && chk.text.includes(`Transaction: ${URL_TX}`) && chk.text.includes("came from an address Ben hasn't listed") && chk.text.includes("Not looked up again: that answer is final") && chk.text.includes("Found by the server on a public node, not part of the signed record."),
      "chit_check_payment: final (from the row, no node asked), the link, not proven to be Ben's, found by the server on a public node",
      chk.text,
    );
    await lake.close();
  });

  // ------------------------------------------------------------ w. payment requests
  await step("w. Ask to pay (REQUEST_WRITES): in Lake weekend Ana taps 'Ask to pay' on 'Ben → you' (one passkey signature); Ben's assistant opens with ASKED TO PAY and her ways; Ben's page shows 'Ana asks you to pay 30.00 EUR' with her ways and Pay; a tapped notification's link flashes the card; Pay opens the sheet on his row, IBAN, Mark paid: the request is answered and gone everywhere", async () => {
    const { link, dash, benDash, benLink } = lakeT;
    const lake = await connect(ctx, link);
    const benAi = await connect(ctx, benLink);
    await ok(lake, "chit_add_expense", { desc: "Dinner", currency: "EUR", total: "60", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });

    // Ana: Ask to pay on the row Ben owes her, a confirm inside the row, one passkey signature
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Lake weekend verifies on Ana's phone for the request");
    await ana.tap('.tabs [data-tab="money"]');
    await ana.tap("li.transfer .t-ask");
    const ASK = "(() => { const c = document.querySelector('li.transfer .rq-confirm'); return c ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    const askBox = await ana.waitFor<string>(ASK, "the Ask to pay confirm");
    check(
      askBox === "Ask Ben to pay you back? They get a notification (if they turned them on) and their assistant tells them the next time it checks, with your ways to be paid. It stands for what Settle up shows when they look: no amount is fixed. Ask with my passkey Cancel",
      "the confirm: who is asked, how they hear of it, no fixed amount",
      askBox,
    );
    await reads(ana, "the Ask to pay confirm");
    await paytoShot(ana, "ask-confirm", "li.transfer.paying");
    const s0 = (await ana.passkeys()).signCount;
    await ana.tap({ button: "Ask with my passkey", within: "li.transfer" });
    const asked = await ana.waitFor<string>(errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the request saved", 30_000);
    check(asked === "Asked: Ben is told on their phone and by their assistant.", "saved: 'Asked: Ben is told on their phone and by their assistant.'", asked);
    check((await ana.passkeys()).signCount === s0 + 1, "one passkey signature for the request");
    const mark = await ana.waitFor<string>("document.querySelector('li.transfer .t-ask')?.textContent.trim() || null", "the row's button after asking");
    check(/^Asked · \d+ \w+$/.test(mark), "the row now says 'Asked · <day>'", mark);
    const req = (await ok(lake, "chit_history", { limit: 1 })).data.entries[0];
    check(req.type === "note" && same(req.request, { from: "m2", from_name: "Ben" }) && req.text === "Ana asks Ben to settle up", "one signed note with request: from Ben, as chit_request_payment writes it", req);
    const seq = req.seq as number;
    check(/\nAsked: Ana asked Ben to pay on \d+ \w+ \(#\d+\): 30\.00 EUR now\. A payment from them answers it\./.test((await ok(lake, "chit_group")).text), "Ana's assistant: 'Asked: Ana asked Ben to pay … 30.00 EUR now'");

    // Ben's assistant: first thing, with her ways in full
    const benGrp = await ok(benAi, "chit_group");
    check(new RegExp(`\\nASKED TO PAY: Ana asked you to pay them back on \\d+ \\w+ \\(#${seq}\\)\\. It is 30\\.00 EUR now \\(Settle up\\)\\. Tell the person this first\\.\\n`).test(benGrp.text), "Ben's assistant: 'ASKED TO PAY: Ana asked you to pay them back … It is 30.00 EUR now'", benGrp.text.split("\n").slice(0, 8));
    check(/Ana's ways to be paid \(signed by Ana's passkey; give them exactly as here\): IBAN DE89 3704 0044 0532 0130 00 \(Ana Example\) · USDC on Base 0x4b1e/.test(benGrp.text), "with Ana's ways in full", benGrp.text.split("\n").filter((l) => /ways/.test(l)));

    // Ben's page: the card, and a tapped notification's link (?entry=<the request>) flashes it
    const CARD = "(() => { const c = document.querySelector('.rq-slot .rq-card'); return c && c.getClientRects().length ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    const tapped = new URL(benDash);
    tapped.search = `?entry=${seq}`;
    await ben.goto(tapped.toString());
    must((await dashboardReady(ben)).ok, "Lake weekend verifies on Ben's phone for the request");
    const card = await ben.waitFor<string>(CARD, "the request card");
    check(/^Ana asks you to pay 30\.00 EUR What Settle up shows now · asked \d+ \w+ Ana's ways, signed by their passkey: IBAN or USDC on Base\. Pay$/.test(card), "Ben: 'Ana asks you to pay 30.00 EUR', her ways in a line (signed by her passkey: only a passkey sets them), Pay", card);
    const flashed = await ben.waitFor<boolean>(`document.querySelector('.rq-card[data-rq="${seq}"].flash') ? true : null`, "the tapped request's card to flash", 10_000);
    check(flashed === true, "the notification's link lands on the card");
    await reads(ben, "the request card");
    await paytoShot(ben, "request-card", ".rq-card");

    // Pay: the sheet on his row (Each currency), IBAN, Mark paid; one signature; the request is answered
    await ben.tap(".rq-card .rq-pay");
    const SHEET = "(() => { const c = document.querySelector('li.transfer .t-sheet'); return c ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    const sheet = await ben.waitFor<string>(SHEET, "the pay sheet from the card");
    check(/^Pay Ana 30\.00 EUR IBAN USDC on Base Pick one\./.test(sheet), "the card's Pay opens 'Pay Ana 30.00 EUR' with her ways", sheet);
    await ben.tap('li.transfer .t-way[data-kind="iban"]');
    await ben.tap({ button: "Mark paid", within: "li.transfer .t-sheet" });
    const field = await ben.waitFor<string>("document.getElementById('t-amt')?.value || null", "the amount field after the sheet");
    check(field === "30.00", "Mark paid from the sheet: the amount field, the whole prefilled", field);
    const b0 = (await ben.passkeys()).signCount;
    await ben.tap({ button: "Save with my passkey", within: "li.transfer" });
    const paid = await ben.waitFor<string>(errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the payment saved", 30_000);
    check(/^Saved: You paid Ana 30\.00 EUR \(IBAN\)\./.test(paid), "saved: 'You paid Ana 30.00 EUR (IBAN)'", paid);
    check((await ben.passkeys()).signCount === b0 + 1, "one passkey signature for the payment");
    await sleep(300);
    check((await ben.eval(CARD)) === null, "the card is gone: the payment answered it");
    check(!/ASKED TO PAY/.test((await ok(benAi, "chit_group")).text), "Ben's assistant: no ASKED TO PAY now");
    check(!/\nAsked:/.test((await ok(lake, "chit_group")).text), "Ana's assistant: nothing asked now");
    // History keeps it, worded as a request; the Notes do not list it
    await ben.tap('.tabs [data-tab="history"]');
    const row = await ben.waitFor<string>(`document.querySelector('#e${seq} summary')?.textContent.replace(/\\s+/g, ' ').trim() || null`, "the request's row in History");
    check(/Ana asked you to pay/.test(row) && /payment request/.test(row), "History: 'Ana asked you to pay · payment request'", row);
    check(!(await ben.eval<boolean>("[...document.querySelectorAll('.notes .n-text')].some((n) => /settle up/.test(n.textContent))")), "the Notes don't list it");

    // two currencies and no rate between them here: the figure is no single row, so Pay shows Ana's ways on the card
    await ok(lake, "chit_add_expense", { desc: "Ferry", currency: "USD", total: "20", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
    await ok(lake, "chit_add_expense", { desc: "Lunch", currency: "EUR", total: "20", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
    const again = await ok(lake, "chit_request_payment", { from: "Ben", confirmed: true });
    check(again.data.status === "recorded" && again.data.owed.length === 2, "Ana's assistant asks Ben again: two figures", again.text);
    await ben.goto(benDash);
    must((await dashboardReady(ben)).ok, "Lake weekend verifies on Ben's phone for the second request");
    const card2 = await ben.waitFor<string>(CARD, "the second request's card");
    check(/^Ana asks you to pay (10\.00 EUR \+ 10\.00 USD|10\.00 USD \+ 10\.00 EUR) What Settle up shows now/.test(card2), "the card: both figures", card2);
    await ben.tap(".rq-card .rq-pay");
    const RQ = "(() => { const c = document.querySelector('.rq-card .rq-sheet'); return c ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()";
    const ways1 = await ben.waitFor<string>(RQ, "Ana's ways on the card");
    check(/^IBAN USDC on Base Pick one\. Copy the details into your bank or wallet app\. Settle up has this in more than one currency, so there's no single row to mark\./.test(ways1), "Pay on the card: her ways as chips, and why there is no row to mark", ways1);
    await ben.tap('.rq-card .t-way[data-kind="iban"]');
    const ways2 = await ben.eval<string>(RQ);
    check(/DE89 3704 0044 0532 0130 00 Ana Example Copy IBAN Copy name Signed by Ana's passkey/.test(ways2), "the IBAN in full with Copy, signed by Ana's passkey", ways2);
    await reads(ben, "Ana's ways on the request card");
    await paytoShot(ben, "request-ways", ".rq-card");
    check(/Open Settle up Close$/.test(ways2), "and Open Settle up, Close", ways2);
    // USDC: the whole figure or no single amount, never the first part passed off as the whole (no rates on this server)
    await ben.tap('.rq-card .t-way[data-kind="crypto"]');
    const usdc = await ben.eval<string>(RQ);
    check(/No single amount here right now: owed (10\.00 USD \+ 10\.00 EUR|10\.00 EUR \+ 10\.00 USD), in USDC at today's rate\./.test(usdc), "USDC: no single amount without a EUR rate here, both parts named", usdc);
    await ben.tap({ button: "Close", within: ".rq-card" });
    check((await ben.eval(RQ)) === null, "Close folds the ways away");
    await benAi.close();
    await lake.close();
  });

  // ------------------------------------------------------------ w2. removing someone who joined
  await step("w2. In Lake weekend Ana removes Ben from the Group tab (his details, a question first, one passkey signature): his assistant's link stops, his balance stays; invited again he is a new member", async () => {
    const { link, dash, benLink } = lakeT;
    const lake = await connect(ctx, link);
    const before = (await ok(lake, "chit_balances")).text;
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Lake weekend verifies on Ana's phone");
    await ana.tap('.tabs [data-tab="group"]');
    must(!(await markMemberButton(ana, "Ana", "Remove from group", "out-ana")), "nobody removes the admin");
    must(await markMemberButton(ana, "Ben", "Remove from group", "out-ben"), "Ben's details have 'Remove from group'");
    await ana.eval(`document.querySelector('[data-e2e="out-ben"]').closest('details').open = true`);
    await reviewShot(ana, "member-remove");
    const dialogs = ana.dialogs.length;
    await ana.tap('[data-e2e="out-ben"]');
    await ana.waitFor("(() => { const li = [...document.querySelectorAll('ul.members > li.member.removed')]; return li.length === 1 && /^Ben/.test(li[0].querySelector('.m-name').textContent) ? true : null; })()", "Ben shown as removed", 30_000);
    const asked = ana.dialogs[dialogs] ?? "";
    check(ana.dialogs.length === dialogs + 1 && /owes or is owed stays as it is/.test(asked) && /come back as a new member/.test(asked), "it asked first: what stays, and how a lost passkey comes back", asked);
    const res = await fetch(`${ctx.origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${benLink.split("/").pop()}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    check(res.status === 401, "Ben's assistant link is refused from now on", res.status);
    // the rows and who settles with whom; the open "Asked:" line went with Ben, as it should
    const rows = (t: string) => t.split("\n").filter((l) => /^\s+(?:(?:Ana|Ben) [+-]|Settle:)/.test(l));
    const after = (await ok(lake, "chit_balances")).text;
    check(rows(before).length > 3 && same(rows(after), rows(before)), "the balances are what they were", { before: rows(before), after: rows(after) });
    check(/Asked: Ana asked Ben/.test(before) && !/Asked:/.test(after), "Ana's open request to Ben ends with him", after);
    await dashInvite(ana, "Ben");
    const names = await ana.eval<string[]>("[...document.querySelectorAll('ul.members > li.member')].map((l) => l.querySelector('.m-name').firstChild.textContent + (l.classList.contains('removed') ? ' (removed)' : ''))");
    check(same(names, ["Ana", "Ben (removed)", "Ben"]), "invited again: a new Ben beside the old one", names);
    await lake.close();
  });

  // ------------------------------------------------------------ v. uneven splits by hand
  await step("v. Split unevenly by hand: in 'Wine weekend' (Ana; Ben and Cy invited) Ana splits a dinner by shares (2 : 1, Cy not in) with − and +, then a bill by exact amounts: short by 30 is refused before any passkey, 'Give it to Ben' fills the rest; each is one signature and the record holds exactly what the form showed; the next one starts evenly again", async () => {
    await ana.goto(`${ctx.origin}/new#${ctx.env.createKey}`);
    await ana.waitFor("document.querySelector('#g-name') && document.querySelector('#me-name')", "the create form");
    await ana.type("#g-name", "Wine weekend");
    await ana.type("#me-name", "Ana");
    await ana.tap({ button: "Create group" });
    const link = await ana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Wine weekend's connector link", 30_000);
    must(!link.startsWith("ERROR"), "creating Wine weekend worked", link);
    const dash = await ana.eval<string>("location.href");
    await dashInvite(ana, "Ben");
    await dashInvite(ana, "Cy");
    const wine = await connect(ctx, link);
    const ids: Record<string, string> = Object.fromEntries(((await ok(wine, "chit_group")).data.members as Json[]).map((m) => [m.name, m.id]));
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Wine weekend verifies");
    await ana.eval("(() => { document.querySelector('.add-card').open = true; return true; })()");
    const FORM = `(() => { const t = (e) => (e?.innerText ?? '').replace(/\\s+/g, ' ').trim(); const on = (e) => !!e && e.getClientRects().length > 0; return {
      mode: document.querySelector('#add-mode [aria-pressed="true"]')?.dataset.mode, chips: on(document.querySelector('#add-split')),
      rows: [...document.querySelectorAll('#add-rows .sp-row')].filter(on).map((r) => ({ who: t(r.querySelector('.sp-n')), says: t(r.querySelector('.sp-amt')), typed: r.querySelector('.sp-in').value, out: r.classList.contains('out') })),
      line: t(document.querySelector('.add-each')), fold: document.querySelector('.more-sum').textContent }; })()`;
    const lookBoth = async (what: string, file: string) => {
      await ana.eval("(() => { document.activeElement?.blur(); const s = document.querySelector('.add-sec'); window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY - 72); return true; })()");
      await sleep(300);
      await reads(ana, what);
      if (!SHOTS) return;
      for (const scheme of ["light", "dark"]) {
        await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        await sleep(300);
        await ana.screenshot(join(SHOTS, `${file}-${scheme}.png`));
      }
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    };
    const save = async () => {
      await ana.tap({ button: "Add with my passkey" });
      return ana.waitFor<string>(`(() => { const t = document.querySelector('.add-actions .status')?.textContent.trim() ?? ''; return t && !/…/.test(t) ? t : null; })()`, "the form's answer", 30_000);
    };
    const newest = async () => ((await ok(wine, "chit_history", { limit: 1 })).data.entries as Json[])[0];
    const owes = (e: Json) => e.owed.map((o: Json) => [o.name, o.amount]);

    // by shares
    await ana.type("#add-desc", "Dinner");
    await ana.type("#add-amt", "120");
    await ana.eval("(() => { const c = document.getElementById('add-cur'); c.value = 'EUR'; c.dispatchEvent(new Event('change')); return true; })()");
    const even = await ana.eval<Json>(FORM);
    check(even.mode === "even" && !even.rows.length && /Split evenly$/.test(even.fold), "it starts evenly, and the closed fold says so: 'Split evenly'", even);
    await ana.eval("(() => { document.querySelector('.add-more').open = true; return true; })()");
    const open = await ana.eval<Json>(FORM);
    check(open.chips && /40\.00 EUR each, split evenly between 3/.test(open.line), "opened: the people as chips, '40.00 EUR each, split evenly between 3'", open);
    const tall = await ana.eval<number[]>("[...document.querySelectorAll('#add-mode .seg-btn')].map((b) => Math.round(b.getBoundingClientRect().height))");
    check(tall.length === 3 && tall.every((h) => h >= 44), "Evenly / Shares / Amounts, each at least 44 px tall", tall);
    await ana.tap('#add-mode [data-mode="shares"]');
    await ana.tap(`#add-rows [data-m="${ids.Ana}"] .sp-step:last-child`);
    await ana.tap(`#add-rows [data-m="${ids.Cy}"] .sp-step:first-child`);
    const sh = await ana.eval<Json>(FORM);
    check(!sh.chips && same(sh.rows, [{ who: "Ana", says: "80.00 EUR", typed: "2", out: false }, { who: "Ben", says: "40.00 EUR", typed: "1", out: false }, { who: "Cy", says: "not in", typed: "0", out: true }]) && sh.line === "3 shares in all.", "Shares: one each to start; + on Ana and − on Cy make it 2 : 1 : 0, each one's money under the name", sh);
    await lookBoth("the add form, split by shares", "split-shares");
    const signs = (await ana.passkeys()).signCount;
    const saidShares = await save();
    check(/^Added: Dinner, 120\.00 EUR/.test(saidShares) && (await ana.passkeys()).signCount === signs + 1, "saved with one passkey signature", saidShares);
    const dinner = await newest();
    check(dinner.desc === "Dinner" && same(owes(dinner), [["Ana", 8000], ["Ben", 4000]]), "the record: Ana 80.00, Ben 40.00, Cy not in it", dinner);
    const after = await ana.eval<Json>(FORM);
    check(after.mode === "even" && after.chips && !after.rows.length, "the next one starts evenly again", after);

    // by exact amounts
    await ana.waitFor(hasButton("Add with my passkey"), "the button to be ready again");
    await ana.type("#add-desc", "Wine bill");
    await ana.type("#add-amt", "150");
    await ana.eval("(() => { document.querySelector('.add-more').open = true; return true; })()");
    await ana.tap('#add-mode [data-mode="amounts"]');
    await ana.type(`#add-sp-${ids.Ana}`, "70");
    await ana.type(`#add-sp-${ids.Cy}`, "50");
    const short = await ana.eval<Json>(FORM);
    check(short.line === "30.00 EUR left to give out. Give it to Ben", "Amounts: 70 and 50 of 150 leave '30.00 EUR left to give out', and the one blank person can take it", short);
    await lookBoth("the add form, split by amounts, some left", "split-amounts");
    const refused = await save();
    const at = await ana.eval<Json>("({ focus: document.activeElement?.id, marked: document.activeElement?.getAttribute('aria-invalid') })");
    check(refused === "30.00 EUR left to give out: the amounts must add up to 150.00 EUR." && at.focus === `add-sp-${ids.Ben}` && at.marked === "true" && (await ana.passkeys()).signCount === signs + 1, "Add while it is short: refused beside the button, the blank field marked and focused, no passkey asked", { refused, at });
    await reads(ana, "the add form, amounts that don't add up");
    await ana.tap({ button: "Give it to Ben" });
    const full = await ana.eval<Json>(FORM);
    check(full.rows[1].typed === "30.00" && full.line === "Adds up to 150.00 EUR.", "'Give it to Ben' fills 30.00: 'Adds up to 150.00 EUR.'", full);
    await ana.type(`#add-sp-${ids.Cy}`, "60");
    const over = await ana.eval<Json>(FORM);
    check(over.line === "10.00 EUR too much.", "over: '10.00 EUR too much.'", over.line);
    await ana.type(`#add-sp-${ids.Cy}`, "50");
    const saidAmounts = await save();
    check(/^Added: Wine bill, 150\.00 EUR/.test(saidAmounts) && (await ana.passkeys()).signCount === signs + 2, "saved with one passkey signature", saidAmounts);
    const bill = await newest();
    check(bill.desc === "Wine bill" && same(owes(bill), [["Ana", 7000], ["Ben", 3000], ["Cy", 5000]]), "the record: Ana 70.00, Ben 30.00, Cy 50.00", bill);
  });

  await fixFlow(ctx, ana, ben);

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

// ---------------------------------------------------------------- market rates on (a second server, in this process)

/**
 * The public rate source for the rates-on run, faked: one fixed USD-based table for every day (1 USD = 950 CLP), the
 * latest table the same. `noDays`: days with no file (404: no market rate that day). `stalled`: no answer at all; a request ends only when its own timeout aborts it. Nothing
 * here reaches the network; the server under test gets it as its fetch (StartOptions.marketFetch), no env var.
 */
function fakeRateSource() {
  const state = { stalled: false, asked: [] as string[], noDays: new Set<string>() };
  const usd: Record<string, number> = { usd: 1, clp: 950, eur: 0.95, ars: 1450 };
  for (let i = 0; i < 100; i++) usd[`x${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`] = 2 + i;
  const fetchImpl = ((url: unknown, init?: RequestInit) => {
    const u = String(url);
    state.asked.push(u);
    if (state.stalled) {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    }
    if (u === "https://open.er-api.com/v6/latest/USD") {
      const rates = Object.fromEntries(Object.entries(usd).map(([k, v]) => [k.toUpperCase(), v]));
      return Promise.resolve(new Response(JSON.stringify({ result: "success", base_code: "USD", time_last_update_unix: Math.floor(Date.now() / 1000), rates })));
    }
    const day = /currency-api@(\d{4}-\d{2}-\d{2})\//.exec(u)?.[1] ?? /^https:\/\/(\d{4}-\d{2}-\d{2})\.currency-api\.pages\.dev\//.exec(u)?.[1];
    return Promise.resolve(day && !state.noDays.has(day) ? new Response(JSON.stringify({ date: day, usd })) : new Response("Not found", { status: 404 }));
  }) as typeof fetch;
  return { state, fetchImpl };
}

/** 1 CLP in USD at 950 CLP per USD, as the fx format writes it (12 significant digits). */
// ---------------------------------------------------------------- y. fix, delete and pay part, on the page

/** Steps y0-y2 in a group of their own ("Bike trip": Ana, Ben joined), so no earlier step's numbers move. */
async function fixFlow(ctx: Ctx, ana: Phone, ben: Phone): Promise<void> {
  const shots = async (what: string, file: string, scope: string) => {
    await ana.eval(`(() => { document.activeElement?.blur(); const el = document.querySelector(${JSON.stringify(scope)}); if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 90); return true; })()`);
    await sleep(400);
    await reads(ana, what, scope);
    if (!SHOTS) return;
    for (const scheme of ["light", "dark"]) {
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      await sleep(300);
      await ana.screenshot(join(SHOTS, `${file}-${scheme}.png`));
    }
    // a panel taller than the screen: its end too (what is kept, the buttons)
    const tall = await ana.eval<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(scope)}); if (!el) return false; const r = el.getBoundingClientRect(); if (r.bottom <= innerHeight) return false; window.scrollTo(0, r.bottom + window.scrollY - innerHeight + 24); return true; })()`);
    if (tall) {
      await sleep(300);
      await ana.screenshot(join(SHOTS, `${file}-end-dark.png`));
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await sleep(300);
      await ana.screenshot(join(SHOTS, `${file}-end-light.png`));
    }
    await ana.send("Emulation.setEmulatedMedia", { features: [] });
  };
  const signs = async () => (await ana.passkeys()).signCount;
  const shares = (list: Json[]) => Object.fromEntries(list.map((s) => [s.m, s.amt]));

  const y0 = await step("y0. 'Bike trip': Ana creates it, Ben joins; Ana's assistant adds a dinner (20:30, a place, a note); Ben's adds tickets, a market receipt with items, and a payment to Ana", async () => {
    await ana.goto(`${ctx.origin}/new#${ctx.env.createKey}`);
    await ana.waitFor("document.querySelector('#g-name') && document.querySelector('#me-name')", "the create form");
    await ana.type("#g-name", "Bike trip");
    await ana.type("#me-name", "Ana");
    await ana.tap({ button: "Create group" });
    const link = await ana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Bike trip's connector link", 30_000);
    must(!link.startsWith("ERROR"), "creating Bike trip worked", link);
    const dash = await ana.eval<string>("location.href");
    const join = await dashInvite(ana, "Ben");
    await ben.goto(join);
    await ben.waitFor(hasButton("Join"), "the Join button for Bike trip");
    await ben.tap({ button: "Join" });
    const benLink = await ben.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Ben's connector link for Bike trip", 30_000);
    must(!benLink.startsWith("ERROR"), "Ben joined Bike trip", benLink);
    const bike = await connect(ctx, link);
    const benAi = await connect(ctx, benLink);
    const ids: Record<string, string> = Object.fromEntries(((await ok(bike, "chit_group")).data.members as Json[]).map((m) => [m.name, m.id]));
    const add = async (c: Client, args: Json) => {
      const r = await ok(c, "chit_add_expense", { currency: "EUR", ...args, confirmed: true });
      must(r.data?.status === "recorded", `${args.desc} saved`, r.text);
      return r.data.seq as number;
    };
    const dinner = await add(bike, { desc: "Dinner", total: "45", paid_by: "me", split_equally: ["me", "Ben"], time: "20:30", place: "Trattoria Roma", note: "Wine included", kind: "food" });
    const tickets = await add(benAi, { desc: "Tickets", total: "30", paid_by: "me", split_equally: ["me", "Ana"], kind: "activities" });
    const market = await add(benAi, { desc: "Market", total: "20", paid_by: "me", items: [{ label: "Bread", amount: "8", for: ["Ana"] }, { label: "Cheese", amount: "12", for: ["Ana", "Ben"] }], kind: "groceries" });
    const pay = (await write(benAi, "chit_record_payment", { to: "Ana", currency: "EUR", amount: "10" })).done.data.seq as number;
    return { link, dash, bike, benAi, ids, dinner, tickets, market, pay };
  });
  const { dash, bike, benAi, ids } = y0;
  const head = async () => (await ok(bike, "chit_group")).data.head_seq as number;
  const event = async (n: number): Promise<Json> => ((await ok(bike, "chit_record", { after_seq: n - 1, limit: 3 })).data.events as Json[]).find((e) => e.seq === n);
  const openCard = async (n: number) => {
    if (!(await ana.eval<boolean>(`!!document.querySelector('#e${n} > details')?.open`))) await ana.tap(`#e${n} > details > summary`);
    await ana.waitFor(`document.querySelector('#e${n} > details')?.open || null`, `card #${n} to open`);
  };
  const said = (n: number) => ana.waitFor<string>(`(() => { const s = document.querySelector('#e${n} .ent-edit .status'); const t = s?.textContent.trim() ?? ''; return t && !/…$/.test(t) ? (s.classList.contains('error') ? 'ERROR: ' : '') + t : null; })()`, `the answer on card #${n}`, 30_000);

  await step("y1. Fix and Delete on an opened History card: Ana's own dinner (nothing changed: nothing to sign; then a new amount and note, the time and place kept), Ben's tickets (said whose, deleted with a reason), the market receipt (amount locked, the name changes), Ben's payment (amount); a dinner Ben deletes meanwhile is said and nothing is signed", async () => {
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Bike trip verifies on Ana's phone");
    await ana.tap('.tabs [data-tab="history"]');
    // Ana ticked in other groups on this phone, never in this one: nothing here is grey, and there is no Ticks switch
    const fresh = await ana.eval<Json>(`({ untouched: document.querySelector('.history-sec')?.classList.contains('untouched'), sw: !!document.querySelector('.hist-head .tick-switch'), ticked: localStorage.getItem('chit:ticked-once') })`);
    check(fresh.untouched === true && !fresh.sw && fresh.ticked === "1", "a group this phone never ticked in stays in full colour, though it ticked elsewhere", fresh);
    const errs = ana.errors.length;
    const s0 = await signs();
    await openCard(y0.dinner);
    const acts = await ana.eval<Json>(`[...document.querySelectorAll('#e${y0.dinner} .ent-acts button')].map((b) => ({ t: b.textContent.trim(), label: b.getAttribute('aria-label'), h: Math.round(b.getBoundingClientRect().height) }))`);
    check(same(acts.map((a: Json) => a.t), ["Fix", "Delete"]) && same(acts.map((a: Json) => a.label), ["Fix Dinner", "Delete Dinner"]) && acts.every((a: Json) => a.h >= 44), "the opened card ends with Fix and Delete, 44 px or more, named for the entry", acts);
    await ana.tap(`#e${y0.dinner} .ent-fix`);
    const form = await ana.waitFor<Json>(
      `(() => { const f = document.querySelector('#e${y0.dinner} .fix-form'); if (!f) return null; const v = (id) => document.getElementById(id)?.value ?? null; return { title: f.querySelector('.edit-t').textContent, who: f.querySelector('.edit-who')?.textContent ?? null, desc: v('fix-desc'), amt: v('fix-amt'), place: v('fix-place'), note: v('fix-note'), kept: [...f.querySelectorAll('.edit-kept')].map((p) => p.textContent), focus: document.activeElement?.id }; })()`,
      "the fix form in the card",
    );
    check(
      form.title === `Fix #${y0.dinner}` && form.who === null && form.desc === "Dinner" && form.amt === "45.00" && form.place === "Trattoria Roma" && form.note === "Wine included" && form.focus === "fix-desc",
      `'Fix #${y0.dinner}': the add form with the dinner's values, the keyboard on its name; her own entry, so no line on whose it is`,
      form,
    );
    check(same(form.kept, ["Kept as it is: the time, 20:30."]), "what the form doesn't show is named: 'Kept as it is: the time, 20:30.'", form.kept);
    await ana.tap({ button: "Save with my passkey", within: `#e${y0.dinner}` });
    const none = await said(y0.dinner);
    check(none === "ERROR: Nothing changed yet, so there is nothing to sign." && (await signs()) === s0, "Save with nothing changed: 'Nothing changed yet, so there is nothing to sign.', no passkey", none);
    await ana.type("#fix-amt", "48");
    await ana.type("#fix-note", "Wine and tip included");
    await shots("the fix form", "fix-form", `#e${y0.dinner} .fix-form`);
    await ana.tap({ button: "Save with my passkey", within: `#e${y0.dinner}` });
    const dinner2 = y0.pay + 1;
    const saved = await said(dinner2);
    check(saved === `Saved. It takes the place of #${y0.dinner}.`, `the new card says 'Saved. It takes the place of #${y0.dinner}.'`, saved);
    check((await signs()) === s0 + 1, "one passkey signature");
    const ev = await event(dinner2);
    const old = await event(y0.dinner);
    check(
      ev?.type === "expense" && ev.body.replaces === y0.dinner && ev.body.total === 4800 && same(shares(ev.body.owed), { [ids.Ana]: 2400, [ids.Ben]: 2400 }) && same(shares(ev.body.paid), { [ids.Ana]: 4800 }),
      `#${dinner2} replaces #${y0.dinner}: 48.00 EUR, still evenly (24.00 each), paid by Ana`,
      ev?.body,
    );
    check(
      ev && ev.body.time === "20:30" && ev.body.place === "Trattoria Roma" && ev.body.kind === "food" && ev.body.date === old.body.date && ev.body.desc === "Dinner" && ev.body.note === "Wine and tip included",
      "the time, place, kind, day and name are kept; the note is the new one",
      ev?.body,
    );
    check(await ana.eval<boolean>(`!!document.querySelector('#e${y0.dinner}.voided, .voided#e${y0.dinner}')`), `the old #${y0.dinner} stays, struck through`);

    // someone else's entry: said whose it is; Cancel puts the keyboard back on Fix
    await openCard(y0.tickets);
    await ana.tap(`#e${y0.tickets} .ent-fix`);
    const who = await ana.waitFor<string>(`document.querySelector('#e${y0.tickets} .fix-form .edit-who')?.textContent ?? null`, "the line on whose entry it is");
    check(who === "Ben added this. Everyone sees that you changed it.", "Ben's entry: 'Ben added this. Everyone sees that you changed it.'", who);
    await ana.tap({ button: "Cancel", within: `#e${y0.tickets} .fix-form` });
    const back = await ana.waitFor<string>(`!document.querySelector('#e${y0.tickets} .fix-form') ? (document.activeElement?.className ?? '') : null`, "the form to close");
    check(/ent-fix/.test(back), "Cancel closes it and the keyboard is back on Fix", back);
    await ana.tap(`#e${y0.tickets} .ent-del`);
    const del = await ana.waitFor<Json>(`(() => { const p = document.querySelector('#e${y0.tickets} .ent-edit'); if (!p || !p.querySelector('#del-${y0.tickets}-why')) return null; return { t: p.querySelector('.edit-t').textContent, sub: p.querySelector('.edit-sub').textContent, who: p.querySelector('.edit-who')?.textContent, buttons: [...p.querySelectorAll('.edit-btns button')].map((b) => b.textContent.trim()), focus: document.activeElement?.id }; })()`, "the delete panel");
    check(
      del.t === "Delete “Tickets”, 30.00 EUR?" && del.sub === "It stops counting and stays here, struck through." && del.who === "Ben added this. Everyone sees that you deleted it." && same(del.buttons, ["Delete with my passkey", "Keep it"]) && del.focus === `del-${y0.tickets}-why`,
      "a small panel in the card: 'Delete “Tickets”, 30.00 EUR?', whose it is, an optional reason (keyboard there), Delete with my passkey / Keep it",
      del,
    );
    await ana.type(`#del-${y0.tickets}-why`, "Logged twice");
    await shots("the delete panel", "delete-panel", `#e${y0.tickets} .ent-edit`);
    await ana.tap({ button: "Delete with my passkey", within: `#e${y0.tickets}` });
    const gone = await said(y0.tickets);
    check(gone === "Deleted. It no longer counts." && (await signs()) === s0 + 2, "'Deleted. It no longer counts.', one passkey signature", gone);
    const v = await event(dinner2 + 1);
    check(v?.type === "void" && same(v.body, { reason: "Logged twice", seq: y0.tickets }), "a void of the tickets with the reason given", v?.body);
    check(await ana.eval<boolean>(`!!document.querySelector('#e${y0.tickets}.voided')`), "the tickets stay, struck through");

    // a receipt with items: the money stays as it is, the name changes
    await openCard(y0.market);
    await ana.tap(`#e${y0.market} .ent-fix`);
    const lock = await ana.waitFor<Json>(`(() => { const f = document.querySelector('#e${y0.market} .fix-form'); if (!f) return null; return { amt: f.querySelector('.fix-amt')?.textContent, why: f.querySelector('.fix-why')?.textContent, input: !!document.getElementById('fix-amt') }; })()`, "the locked amount");
    check(
      lock.amt === "20.00 EUR" && lock.why === "It's split by the items of a receipt, so the amount, who paid and the split stay as they are here. To change that, tell your assistant." && !lock.input,
      "items: the amount shows as text, with one line why and the way to change it",
      lock,
    );
    await shots("the fix form with the amount kept", "fix-locked", `#e${y0.market} .fix-form`);
    await ana.type("#fix-desc", "Market, Saturday");
    await ana.tap({ button: "Save with my passkey", within: `#e${y0.market}` });
    const market2 = dinner2 + 2;
    check((await said(market2)) === `Saved. It takes the place of #${y0.market}.`, "saved in its place");
    const m0 = await event(y0.market);
    const m1 = await event(market2);
    const rest = (b: Json) => { const { desc: _d, replaces: _r, ...x } = b; return x; };
    check(m1?.body.desc === "Market, Saturday" && m1.body.replaces === y0.market && same(rest(m1.body), rest(m0.body)), "only the name changed: items, total, who paid and the split are the old ones exactly", { old: m0?.body, now: m1?.body });

    // Ben's payment: amount
    await openCard(y0.pay);
    await ana.tap(`#e${y0.pay} .ent-fix`);
    const pf = await ana.waitFor<Json>(`(() => { const f = document.querySelector('#e${y0.pay} .fix-form'); if (!f || !document.getElementById('fix-amt')) return null; return { sub: f.querySelector('.edit-sub')?.textContent, who: f.querySelector('.edit-who')?.textContent, amt: document.getElementById('fix-amt').value }; })()`, "the payment's fix form");
    check(pf.sub === "Ben paid you" && pf.who === "Ben added this. Everyone sees that you changed it." && pf.amt === "10.00", "a payment's form: who paid whom, whose it is, the amount", pf);
    await shots("the payment's fix form", "fix-payment", `#e${y0.pay} .fix-form`);
    await ana.type("#fix-amt", "12");
    await ana.tap({ button: "Save with my passkey", within: `#e${y0.pay}` });
    const pay2 = dinner2 + 3;
    check((await said(pay2)) === `Saved. It takes the place of #${y0.pay}.`, "saved in its place");
    const p0 = await event(y0.pay);
    const p1 = await event(pay2);
    const sorted = (o: Json) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
    check(p1?.type === "payment" && same(p1.body, sorted({ ...p0.body, amount: 1200, replaces: y0.pay })), "the payment: 12.00 now, the rest as it was", { old: p0?.body, now: p1?.body });

    // changed meanwhile: Ben's assistant deletes the dinner while Ana's form is open
    await openCard(dinner2);
    await ana.tap(`#e${dinner2} .ent-fix`);
    await ana.waitFor("document.getElementById('fix-desc')", "the dinner's fix form again");
    await ana.type("#fix-desc", "Dinner at Roma");
    await write(benAi, "chit_void", { seq: dinner2, reason: "Paid twice" });
    const h0 = await head();
    const s1 = await signs();
    // tapped in the page itself: the page may have heard of the delete already and put its line in the form's place
    await ana.eval(`(() => { document.querySelector('#e${dinner2} .fix-form .add-actions .btn.primary')?.click(); return true; })()`);
    const late = await said(dinner2);
    check(late === `ERROR: Ben deleted #${dinner2} meanwhile. Nothing was signed.` && (await signs()) === s1 && (await head()) === h0, `'Ben deleted #${dinner2} meanwhile. Nothing was signed.': no passkey, nothing written`, late);
    check(ana.errors.length === errs, "no console error on Ana's phone in all of it", ana.errors.slice(errs));
  });

  await step("y2. Mark paid for part of a row, on another day: the amount (the whole, prefilled) and the day; what is left, the request it closes; then more than owed says who then owes whom, and a day to come is pointed out", async () => {
    await ok(bike, "chit_add_expense", { desc: "Hotel", currency: "EUR", total: "100", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
    const asked = await ok(bike, "chit_request_payment", { from: "Ben", confirmed: true });
    check(asked.data?.status === "recorded", "Ana's assistant asks Ben to pay", asked.text);
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Bike trip verifies");
    await ana.tap('.tabs [data-tab="money"]');
    const row = await ana.waitFor<Json>(
      `(() => { ${PAGE_HELPERS} const li = [...document.querySelectorAll('ul.transfers > li.transfer.markable')].find((l) => l.querySelectorAll('.t-text > b')[0]?.dataset.name === 'Ben'); if (!li) return null; li.querySelector('.t-mark').setAttribute('data-e2e', 'mark-part'); return { amount: amt(li.querySelector(':scope > .amt').textContent) }; })()`,
      "the row 'Ben → you'",
    );
    check(row.amount === 2400, "Ben owes Ana 24.00 EUR", row);
    const CONF = `(() => { const r = document.querySelector('.transfer.paying'); if (!r) return null; return { q: r.querySelector('.t-q').textContent.replace(/\\s+/g, ' ').trim(), amt: document.getElementById('t-amt')?.value, h: Math.round(document.querySelector('.t-money')?.getBoundingClientRect().height ?? 0), day: document.querySelector('.t-pair .date-face')?.textContent, lines: [...r.querySelectorAll('.t-line')].map((p) => p.textContent) }; })()`;
    const h0 = await head();
    const s0 = await signs();
    await ana.tap('[data-e2e="mark-part"]');
    const c0 = await ana.waitFor<Json>(CONF, "the confirm");
    const day0 = dayText(await ana.eval<string>(LOCAL_DAY));
    const closes = `This closes your request of ${day0}, whatever the amount.`;
    check(c0.q === "Ben paid you 24.00 EUR today?" && c0.amt === "24.00" && c0.day === "Today" && c0.h >= 44, "the confirm: the whole amount prefilled, the day Today", c0);
    check(same(c0.lines, [closes]), `the open request is named: '${closes}'`, c0.lines);
    await ana.type("#t-amt", "20");
    const yesterday = await ana.eval<string>("(() => { const d = new Date(); d.setDate(d.getDate() - 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })()");
    await ana.eval(`(() => { const i = document.getElementById('t-day'); i.value = ${JSON.stringify(yesterday)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const c1 = await ana.eval<Json>(CONF);
    check(c1.q === "Ben paid you 20.00 EUR yesterday?" && c1.day === "Yesterday", "'Ben paid you 20.00 EUR yesterday?'", c1);
    check(same(c1.lines, ["4.00 EUR left after this.", `${closes} You can ask again for the rest.`]), "'4.00 EUR left after this.' and the request line", c1.lines);
    await shots("Mark paid for a part", "mark-part", ".transfer.paying");
    check((await signs()) === s0 && (await head()) === h0, "nothing signed yet");
    await ana.tap({ button: "Save with my passkey", within: ".transfer.paying" });
    const done = await ana.waitFor<string>(errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the payment saved", 30_000);
    check(done === "Saved: Ben paid you 20.00 EUR. It's in History under Yesterday.", "'Saved: Ben paid you 20.00 EUR. It's in History under Yesterday.'", done);
    check((await signs()) === s0 + 1, "one passkey signature");
    const ev = await event(h0 + 1);
    check(ev?.type === "payment" && same(ev.body, { amount: 2000, currency: "EUR", date: yesterday, from: ids.Ben, to: ids.Ana }), "a payment of 20.00 EUR, Ben to Ana, dated yesterday", ev?.body);
    check(!/\nAsked:/.test((await ok(bike, "chit_group")).text), "the request is answered");
    await sleep(900);
    const left = await ana.waitFor<Json>(
      `(() => { ${PAGE_HELPERS} const li = [...document.querySelectorAll('ul.transfers > li.transfer.markable')].find((l) => l.querySelectorAll('.t-text > b')[0]?.dataset.name === 'Ben'); if (!li) return null; li.querySelector('.t-mark').setAttribute('data-e2e', 'mark-part'); return { amount: amt(li.querySelector(':scope > .amt').textContent) }; })()`,
      "the row with what is left",
    );
    check(left.amount === 400, "Settle up: Ben → you 4.00 EUR", left);

    // more than owed, a day to come, an amount not readable: said; Cancel writes nothing
    await ana.tap('[data-e2e="mark-part"]');
    await ana.waitFor(CONF, "the confirm again");
    await ana.type("#t-amt", "9");
    const over = await ana.eval<Json>(CONF);
    check(over.q === "Ben paid you 9.00 EUR today?" && same(over.lines, ["That's 5.00 EUR more than owed: you then owe Ben 5.00 EUR."]), "'That's 5.00 EUR more than owed: you then owe Ben 5.00 EUR.'", over);
    const tomorrow = await ana.eval<string>("(() => { const d = new Date(); d.setDate(d.getDate() + 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })()");
    await ana.eval(`(() => { const i = document.getElementById('t-day'); i.value = ${JSON.stringify(tomorrow)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const later = await ana.eval<Json>(CONF);
    check(later.lines.includes("That day hasn't come yet."), "a day to come: 'That day hasn't come yet.'", later.lines);
    await shots("Mark paid for more than owed", "mark-over", ".transfer.paying");
    await ana.type("#t-amt", "abc");
    const bad = await ana.eval<Json>(CONF);
    check(bad.q === "How much did Ben pay you?", "an amount it can't read: 'How much did Ben pay you?'", bad.q);
    await ana.tap({ button: "Cancel", within: ".transfer.paying" });
    await ana.waitFor("!document.querySelector('.transfer.paying')", "the confirm to close");
    check((await head()) === h0 + 1, "Cancel writes nothing");
  });

  await step("y3. What the fix form says is what it signs, and what happens meanwhile stops it before the passkey: the odd cent of an even split stays with whoever had it, and says so; no connection: nothing signed, no passkey; a browser that can't sign: no Fix or Delete; an archived group: saving or deleting reopens it, said first", async () => {
    const snacks = (await ok(bike, "chit_add_expense", { desc: "Snacks", currency: "EUR", total: "10.01", paid_by: "me", owed: [{ who: "me", amount: "5.00" }, { who: "Ben", amount: "5.01" }], confirmed: true })).data.seq as number;
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Bike trip verifies");
    await ana.tap('.tabs [data-tab="history"]');
    const s0 = await signs();
    const h0 = await head();
    await openCard(snacks);
    await ana.tap(`#e${snacks} .ent-fix`);
    const EACH = `document.querySelector('#e${snacks} .fix-form .add-each')?.textContent.replace(/\\s+/g, ' ').trim() || null`;
    const each0 = await ana.waitFor<string>(EACH, "the line on each one's share");
    check(each0 === "5.00 EUR each, split evenly between 2 (Ben 5.01 EUR)", "10.01 split 5.00 / 5.01: the form says so, the odd cent with Ben as signed (not 5.01 each)", each0);
    await ana.type("#fix-amt", "10.03");
    const each1 = await ana.waitFor<string>(`(() => { const t = ${EACH}; return t && t !== ${JSON.stringify(each0)} ? t : null; })()`, "the line for 10.03");
    check(each1 === "5.01 EUR each, split evenly between 2 (Ana 5.02 EUR)", "10.03: 'Ana 5.02, 5.01 each'", each1);
    await shots("the fix form's split line", "fix-cents", `#e${snacks} .fix-form .add-each`);

    // no connection when Save is tapped: the latest entries can't be fetched, so nothing is signed and no passkey asked
    await ana.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    try {
      await ana.tap({ button: "Save with my passkey", within: `#e${snacks}` });
      const off = await said(snacks);
      check(off.startsWith("ERROR: ") && (await signs()) === s0, "offline: an error in the form, and no passkey asked", off);
    } finally {
      await ana.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    check((await head()) === h0, "nothing written");
    await ana.tap({ button: "Save with my passkey", within: `#e${snacks}` });
    const snacks2 = h0 + 1;
    check((await said(snacks2)) === `Saved. It takes the place of #${snacks}.` && (await signs()) === s0 + 1, "back online, saved with one passkey signature");
    const ev = await event(snacks2);
    check(ev?.body.total === 1003 && same(shares(ev.body.owed), { [ids.Ana]: 502, [ids.Ben]: 501 }), "signed just as the form said: Ana 5.02, Ben 5.01", ev?.body);

    // a browser that can't make or use a passkey: no Fix or Delete it could never finish
    const { identifier } = await ana.send("Page.addScriptToEvaluateOnNewDocument", { source: "delete window.PublicKeyCredential;" });
    try {
      await ana.goto(dash);
      must((await dashboardReady(ana)).ok, "Bike trip verifies there too");
      await ana.tap('.tabs [data-tab="history"]');
      await openCard(snacks2);
      check(!(await ana.eval<boolean>(`!!document.querySelector('#e${snacks2} .ent-acts')`)), "a browser that can't sign: the opened card has no Fix or Delete");
    } finally {
      await ana.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }

    // archived: still writable, and the first fix or delete reopens it; the panel says so before the passkey
    await write(bike, "chit_note", { text: "Archived: the trip is over", archive: true });
    await ana.goto(dash);
    must((await dashboardReady(ana)).ok, "Bike trip verifies, archived");
    await ana.tap('.tabs [data-tab="history"]');
    await openCard(snacks2);
    await ana.tap(`#e${snacks2} .ent-fix`);
    const fixWho = await ana.waitFor<string[]>(`(() => { const f = document.querySelector('#e${snacks2} .fix-form'); return f ? [...f.querySelectorAll('.edit-who')].map((p) => p.textContent) : null; })()`, "the archived fix form");
    check(same(fixWho, ["This group is archived: saving it reopens the group."]), "Fix: 'This group is archived: saving it reopens the group.'", fixWho);
    await shots("the fix form in an archived group", "fix-archived", `#e${snacks2} .fix-form`);
    await ana.tap({ button: "Cancel", within: `#e${snacks2} .fix-form` });
    await ana.waitFor(`!document.querySelector('#e${snacks2} .fix-form') || null`, "the form to close");
    await ana.tap(`#e${snacks2} .ent-del`);
    const delWho = await ana.waitFor<string[]>(`(() => { const p = document.querySelector('#e${snacks2} .ent-edit'); return p && p.querySelector('#del-${snacks2}-why') ? [...p.querySelectorAll('.edit-who')].map((x) => x.textContent) : null; })()`, "the archived delete panel");
    check(same(delWho, ["This group is archived: deleting it reopens the group."]), "Delete: 'This group is archived: deleting it reopens the group.'", delWho);
    await ana.tap({ button: "Keep it", within: `#e${snacks2}` });
    check((await signs()) === s0 + 1 && (await head()) === snacks2 + 1, "nothing more signed (the archive note is the one new entry)");
    await write(bike, "chit_note", { text: "Reopened", archive: false });
    await bike.close();
    await benAi.close();
  });
}

const CLP_USD = "0.00105263157895";
const DAY_SOURCE = "market rate (fawazahmed0 currency-api)";
const LOCAL_DAY = "(() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })()";

let ratesRunning: Running | null = null;

/** Every request a phone makes (for "nothing leaves this server"), and CSP violations the page itself sees. */
async function watchRequests(p: Phone): Promise<Array<{ url: string; referrerPolicy: string }>> {
  const seen: Array<{ url: string; referrerPolicy: string }> = [];
  p.cdp.on((msg) => {
    if (msg.sessionId === p.sessionId && msg.method === "Network.requestWillBeSent") seen.push({ url: msg.params.request.url, referrerPolicy: msg.params.request.referrerPolicy ?? "" });
  });
  await p.send("Network.enable");
  await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));",
  });
  return seen;
}

/** The dashboard is drawn and checked (no taps: the view stays as the page chose it). */
function ratesReady(p: Phone): Promise<string> {
  return p.waitFor<string>(
    "(() => { const b = document.querySelector('.badge'); return b && !document.querySelector('#app > .loading') ? b.innerText.replace(/\\s+/g, ' ').trim() : null; })()",
    "the dashboard to finish checking",
    30_000,
  );
}

async function ratesFlow(ctx: Ctx, tmp: string): Promise<void> {
  const src = fakeRateSource();
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const createKey = randomText(40);
  ratesRunning = await step(`r0. a second server with market rates on (in this process, a fixed day table, no network) on ${origin}`, () =>
    startInProcess({
      port,
      host: "127.0.0.1",
      dbPath: join(tmp, "rates.sqlite"),
      publicOrigin: origin,
      createKey,
      marketFetch: src.fetchImpl,
      autoRate: true,
      mainCurrencyWrites: true,
      log: (l) => serverLog.push(JSON.stringify(l)),
    }),
  );
  // the earlier steps' phones are done: closed first (with a dozen windows open, a new page's animation frames stop
  // after a few, and a tap that waits for them hangs); what their consoles said is kept for the report
  for (const p of ctx.phones) await ctx.cdp.send("Target.disposeBrowserContext", { browserContextId: p.contextId }).catch(() => {});
  const ana = await openPhone(ctx, "Ana (rates on)");
  const ben = await openPhone(ctx, "Ben (rates on)");
  const seenAna = await watchRequests(ana);
  const seenBen = await watchRequests(ben);
  const offServer = () => [...seenAna, ...seenBen].map((r) => r.url).filter((u) => !u.startsWith(`${origin}/`) && !/^(about:|data:|blob:)/.test(u));
  const quiet = async (what: string) => {
    check(ana.errors.length === 0 && ben.errors.length === 0, `${what}: no console error or warning on either phone`, [...ana.errors, ...ben.errors]);
    const csp = [...(await ana.eval<string[]>("window.__csp || []")), ...(await ben.eval<string[]>("window.__csp || []"))];
    check(csp.length === 0, `${what}: no CSP violation`, csp);
    check(offServer().length === 0, `${what}: no request to any host but this server`, offServer());
  };

  const r1 = await step("r1. Ana creates 'Valparaiso' with main currency USD on the rates-on server; Ben joins; both pages load with no console error, no CSP violation, no request off the server", async () => {
    await ana.goto(`${origin}/new#${createKey}`);
    await ana.waitFor("(() => { const i = document.getElementById('g-cur'); return !!document.querySelector('#g-name') && !!i && !i.closest('.field').hidden; })()", "the create form with 'Main currency'");
    await ana.type("#g-name", "Valparaiso");
    await ana.type("#me-name", "Ana");
    await ana.type("#g-cur", "USD");
    await ana.tap({ button: "Create group" });
    const link = await ana.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "the connector link after Create group", 30_000);
    must(!link.startsWith("ERROR"), "creating the group worked", link);
    const dash = await ana.eval<string>("location.href");
    check(/^VERIFIED 1 record\b/i.test(await ratesReady(ana)), "the dashboard verifies");
    const join = await dashInvite(ana, "Ben");
    await ben.goto(join);
    await ben.waitFor(hasButton("Join"), "the Join button");
    await ben.tap({ button: "Join" });
    const benLink = await ben.waitFor<string>(errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Ben's connector link after Join", 30_000);
    must(!benLink.startsWith("ERROR"), "Ben joined", benLink);
    await ratesReady(ben);
    const cfg = (await (await fetch(`${origin}/api/config`)).json()) as Json;
    check(cfg.auto_rate === true && cfg.market === true, "/api/config: auto_rate and market on", cfg);
    await quiet("after loading");
    return { link, dash };
  });

  const anaMcp = await connect(ctx, r1.link);
  const today = await ana.eval<string>(LOCAL_DAY);
  const recorded = async (seq: number): Promise<Json> => ((await ok(anaMcp, "chit_record", { after_seq: seq - 1, limit: 5 })).data.events as Json[]).find((e) => e.seq === seq);

  await step("r2. Ana's assistant adds 'Taxi 19,000 CLP, split with Ben': the server records today's market rate into USD, marked automatic, and says so", async () => {
    const taxi = await ok(anaMcp, "chit_add_expense", { desc: "Taxi", currency: "CLP", total: "19000", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
    must(taxi.data?.status === "recorded", "saved", taxi.text);
    const day = taxi.data.entry.date;
    check(same(taxi.data.entry.fx, [{ to: "USD", rate: CLP_USD, source: `${DAY_SOURCE}, ${day}, automatic` }]), "the entry carries the automatic fx item", taxi.data.entry.fx);
    check(/19,000 CLP = 20\.00 USD at today's market rate \(automatic; say what the bank charged to replace it\)/.test(taxi.text), "the answer says '19,000 CLP = 20.00 USD at today's market rate (automatic …)'", taxi.text);
  });

  await step("r3. Ana adds 'Dinner by hand, 38,000 CLP' in the add form: the quiet line '≈ 40.00 USD at today's market rate' shows before signing; the signed entry carries the automatic rate; its card says so; the header total is in USD and equals chit_balances", async () => {
    await ana.goto(r1.dash);
    await ratesReady(ana);
    const before = (await ok(anaMcp, "chit_group")).data.head_seq as number;
    await ana.tap(".add-card > summary"); // the page opens on History, the add card above the list
    await ana.waitFor("document.querySelector('.add-card[open]') || null", "the add form to open");
    await ana.type("#add-desc", "Dinner by hand");
    await ana.type("#add-amt", "38000");
    const picked = await ana.eval<boolean>("(() => { const c = document.getElementById('add-cur'); if (![...c.options].some((o) => o.value === 'CLP')) return false; c.value = 'CLP'; c.dispatchEvent(new Event('change')); return true; })()");
    must(picked, "the form offers CLP (in use in the group)");
    const line = await ana.waitFor<string>("(() => { const e = document.getElementById('add-auto'); return e && !e.hidden && e.textContent.trim() ? e.textContent.trim() : null; })()", "the quiet line under the amount");
    check(line === "≈ 40.00 USD at today's market rate", "the quiet line before signing: '≈ 40.00 USD at today's market rate'", line);
    check((await ok(anaMcp, "chit_group")).data.head_seq === before, "nothing signed yet");
    const signs = (await ana.passkeys()).signCount;
    await ana.tap({ button: "Add with my passkey" });
    const said = await ana.waitFor<string>(errorOr(".add-card", "(() => { const t = document.getElementById('add-status')?.textContent.trim() ?? ''; return /^Added/.test(t) ? t : null; })()"), "the add form to finish", 30_000);
    check(said === "Added: Dinner by hand, 38,000 CLP (40.00 USD at that day's market rate, recorded as automatic). It's in History under Today.", "the form says what it recorded", said);
    check((await ana.passkeys()).signCount === signs + 1, "one passkey signature");
    const seq = before + 1;
    const ev = await recorded(seq);
    check(ev?.type === "expense" && ev.sig?.alg === "webauthn" && ev.body.currency === "CLP" && ev.body.total === 38000, `#${seq}: an expense in CLP signed with Ana's passkey`, ev && { type: ev.type, alg: ev.sig?.alg, body: ev.body });
    // a signed event's keys are in canonical (sorted) order
    check(same(ev?.body.fx, [{ rate: CLP_USD, source: `${DAY_SOURCE}, ${today}, automatic`, to: "USD" }]), "the event carries the automatic fx item (today's market rate into USD)", ev?.body.fx);
    const card = await ana.eval<string>(`document.getElementById('e${seq}')?.querySelector('.fx-auto')?.textContent.replace(/\\s+/g, ' ').trim() ?? ''`);
    check(card.includes(`market rate, ${dayText(today)}, automatic`), `the card shows 'market rate, ${dayText(today)}, automatic'`, card);
    const hero = await ana.eval<string>("document.querySelector('.standing .st-amt')?.textContent.replace(/\\s+/g, ' ').trim() ?? ''");
    const bal = await ok(anaMcp, "chit_balances");
    const net = netMap(bal.data.converted?.net ?? []);
    const conv = await readConverted(ana);
    check(bal.data.converted?.currency === "USD" && / USD$/.test(hero), "the header total is in USD, as chit_balances", { hero, server: bal.data.converted?.currency });
    check(Number(hero.replace(/[^0-9]/g, "")) === Math.abs(net.Ana ?? NaN) && net.Ana === 3000, "the header's number = Ana's total in chit_balances (30.00 USD)", { hero, net });
    check(conv?.cur === "USD" && same(conv.net, net), "page USD balances = chit_balances", { page: conv?.net, server: net });
  });

  await step("r4. Ana taps 'Mark paid' on 'Ben → you' (28,500 CLP, Each currency): the row says '≈ 30.00 USD at today's market rate' before signing; the payment carries the automatic rate; everyone is even", async () => {
    await ana.eval("(() => { document.querySelector('#show-in [data-cur=\"\"]').click(); return true; })()");
    const row = await ana.waitFor<Json>(
      `(() => { ${PAGE_HELPERS} const li = [...document.querySelectorAll('ul.transfers > li.transfer.markable')].find((l) => l.dataset.cur === 'CLP'); if (!li) return null; li.querySelector('.t-mark').setAttribute('data-e2e', 'mark-paid-r'); return { text: li.querySelector(':scope > .amt').textContent.replace(/\\s+/g, ' ').trim(), amount: amt(li.querySelector(':scope > .amt').textContent) }; })()`,
      "the CLP row in Settle up",
    );
    check(row.amount === 28500, "Ben owes Ana 28,500 CLP", row);
    const before = (await ok(anaMcp, "chit_group")).data.head_seq as number;
    await ana.tap('[data-e2e="mark-paid-r"]');
    const line = await ana.waitFor<string>("document.querySelector('.transfer.paying .t-auto')?.textContent.trim() || null", "the quiet line in the confirm");
    check(line === "≈ 30.00 USD at today's market rate", "the confirm shows '≈ 30.00 USD at today's market rate'", line);
    await ana.tap({ button: "Save with my passkey", within: ".transfer.paying" });
    const said = await ana.waitFor<string>(errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the payment to be saved", 30_000);
    check(said === `Saved: Ben paid you ${row.text}. It's in History under Today.`, "the line under Settle up", said);
    const ev = await recorded(before + 1);
    check(ev?.type === "payment" && ev.body.currency === "CLP" && ev.body.amount === 28500 && ev.body.from === "m2" && ev.body.to === "m1", "a payment Ben to Ana, 28,500 CLP", ev?.body);
    check(same(ev?.body.fx, [{ rate: CLP_USD, source: `${DAY_SOURCE}, ${today}, automatic`, to: "USD" }]), "the payment carries the automatic fx item", ev?.body.fx);
    const bal = await ok(anaMcp, "chit_balances");
    const nets = [...((bal.data.converted?.net ?? []) as Json[]), ...((bal.data.currencies ?? []) as Json[]).flatMap((c) => c.net as Json[])];
    check(nets.every((r) => r.amount === 0), "chit_balances: everyone even", { converted: bal.data.converted, currencies: bal.data.currencies });
    const rates = [...seenAna, ...seenBen].filter((r) => r.url.startsWith(`${origin}/api/rates`));
    check(rates.length > 0 && rates.every((r) => r.referrerPolicy === "no-referrer"), "the page asked its own server for the day's table, with no referrer", rates.slice(0, 4));
    await quiet("after both writes");
  });

  await step("r6. In the view in USD (the main currency), Ana marks 'Ben → you' paid: the confirm says it is saved as a payment in USD beside what is open in CLP; one signature writes 15.00 USD with no rate; the USD view is even, Each currency shows what stands", async () => {
    await ok(anaMcp, "chit_add_expense", { desc: "Lunch", currency: "CLP", total: "19000", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
    await ok(anaMcp, "chit_add_expense", { desc: "Museum", currency: "USD", total: "10", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
    await ana.goto(r1.dash);
    await ratesReady(ana);
    await ana.tap('.tabs [data-tab="money"]');
    await ana.eval("(() => { document.querySelector('#show-in [data-cur=\"USD\"]').click(); return true; })()");
    const row = await ana.waitFor<Json>(
      `(() => { ${PAGE_HELPERS} const li = [...document.querySelectorAll('ul.transfers > li.transfer.markable')].find((l) => l.dataset.cur === 'USD'); if (!li) return null; li.querySelector('.t-mark').setAttribute('data-e2e', 'mark-conv'); return { amount: amt(li.querySelector(':scope > .amt').textContent), text: li.querySelector(':scope > .amt').textContent.replace(/\\s+/g, ' ').trim() }; })()`,
      "the USD row in the view in USD",
    );
    check(row.amount === 1500, "the view in USD: Ben → you 15.00 USD (10.00 from the lunch in CLP, 5.00 from the museum)", row);
    const before = (await ok(anaMcp, "chit_group")).data.head_seq as number;
    await ana.tap('[data-e2e="mark-conv"]');
    const c = await ana.waitFor<Json>("(() => { const r = document.querySelector('.transfer.paying'); if (!r) return null; return { q: r.querySelector('.t-q').textContent.replace(/\\s+/g, ' ').trim(), lines: [...r.querySelectorAll('.t-line')].map((p) => p.textContent), auto: r.querySelector('.t-auto')?.hidden === false ? r.querySelector('.t-auto').textContent : '' }; })()", "the confirm");
    check(c.q === "Ben paid you 15.00 USD today?" && same(c.lines, ["It's saved as a payment of 15.00 USD, beside what is open in CLP under Each currency."]) && c.auto === "", "the confirm says what is recorded: 'It's saved as a payment of 15.00 USD, beside what is open in CLP under Each currency.'", c);
    await reads(ana, "Mark paid in the view in one currency", ".transfer.paying");
    if (SHOTS) {
      await ana.eval("(() => { document.activeElement?.blur(); const r = document.querySelector('.transfer.paying'); window.scrollTo(0, r.getBoundingClientRect().top + window.scrollY - 140); return true; })()");
      for (const scheme of ["light", "dark"]) {
        await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        await sleep(300);
        await ana.screenshot(join(SHOTS, `mark-conv-${scheme}.png`));
      }
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    }
    await ana.tap({ button: "Save with my passkey", within: ".transfer.paying" });
    const said = await ana.waitFor<string>(errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the payment to be saved", 30_000);
    check(said === "Saved: Ben paid you 15.00 USD. It's in History under Today.", "the line under Settle up", said);
    const ev = await recorded(before + 1);
    check(ev?.type === "payment" && same(ev.body, { amount: 1500, currency: "USD", date: today, from: "m2", to: "m1" }), "a payment of 15.00 USD, Ben to Ana, with no rate (USD is the main currency)", ev?.body);
    const bal = await ok(anaMcp, "chit_balances");
    const conv = bal.data.converted?.currency === "USD" && ((bal.data.converted?.net ?? []) as Json[]).every((r) => r.amount === 0);
    const each = Object.fromEntries((((await ok(anaMcp, "chit_balances", { each_currency: true })).data.currencies ?? []) as Json[]).map((x) => [x.currency, netMap(x.net)]));
    check(conv && each.CLP?.Ana === 9500 && each.USD?.Ana === -1000, "chit_balances: even in USD; in each currency Ben still owes 9,500 CLP and Ana owes him 10.00 USD", { converted: bal.data.converted?.net, each });
    await ana.eval("(() => { document.querySelector('#show-in [data-cur=\"\"]').click(); return true; })()");
    await ana.tap('.tabs [data-tab="history"]');
  });

  await step("r7. A ferry in EUR on a day with no market rate shows apart in the view in USD; Mark paid on it says plainly that in USD the row stays open and the payment counts beside it at today's rate, and that Each currency settles it", async () => {
    const day = new Date(Date.parse(`${today}T00:00:00Z`) - 9 * 86_400_000).toISOString().slice(0, 10);
    src.state.noDays.add(day);
    const ferry = await ok(anaMcp, "chit_add_expense", { desc: "Ferry", currency: "EUR", total: "20", paid_by: "me", split_equally: ["me", "Ben"], date: day, confirmed: true });
    check(ferry.data?.status === "recorded" && ferry.data.entry.fx === undefined, "the ferry is saved with no rate (none for its day)", ferry.data?.entry);
    await ana.goto(r1.dash);
    await ratesReady(ana);
    await ana.tap('.tabs [data-tab="money"]');
    await ana.eval("(() => { document.querySelector('#show-in [data-cur=\"USD\"]').click(); return true; })()");
    const row = await ana.waitFor<Json>(
      `(() => { ${PAGE_HELPERS} const li = [...document.querySelectorAll('ul.transfers > li.transfer.markable')].find((l) => l.dataset.cur === 'EUR'); if (!li) return null; li.querySelector('.t-mark').setAttribute('data-e2e', 'mark-apart'); return { amount: amt(li.querySelector(':scope > .amt').textContent) }; })()`,
      "the EUR row apart in the view in USD",
    );
    check(row.amount === 1000, "the view in USD: the ferry's 'Ben → you 10.00 EUR' apart, as no rate is known for its day", row);
    const before = (await ok(anaMcp, "chit_group")).data.head_seq as number;
    await ana.tap('[data-e2e="mark-apart"]');
    const c = await ana.waitFor<Json>("(() => { const r = document.querySelector('.transfer.paying'); const l = r && [...r.querySelectorAll('.t-line')].map((p) => p.textContent); return l && l.length ? { q: r.querySelector('.t-q').textContent.replace(/\\s+/g, ' ').trim(), lines: l } : null; })()", "the confirm with its lines");
    const apart = /^This row has no rate for its day, so in USD it stays open as it is\. The payment counts there at today's rate, as (\d+\.\d\d) USD: Ben is then owed \1 USD in all there\. Under Each currency it settles this row\.$/;
    check(c.q === "Ben paid you 10.00 EUR today?" && c.lines.length === 1 && apart.test(c.lines[0]), "the confirm says the EUR row stays open in USD, the payment counts beside it (Ben then owed its USD amount there), and Each currency settles it", c);
    await reads(ana, "Mark paid on a row apart", ".transfer.paying");
    if (SHOTS) {
      await ana.eval("(() => { document.activeElement?.blur(); const r = document.querySelector('.transfer.paying'); window.scrollTo(0, r.getBoundingClientRect().top + window.scrollY - 140); return true; })()");
      for (const scheme of ["light", "dark"]) {
        await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        await sleep(300);
        await ana.screenshot(join(SHOTS, `mark-apart-${scheme}.png`));
      }
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
    }
    await ana.tap({ button: "Cancel", within: ".transfer.paying" });
    await ana.waitFor("!document.querySelector('.transfer.paying')", "the confirm to close");
    check((await ok(anaMcp, "chit_group")).data.head_seq === before, "Cancel writes nothing");
    src.state.noDays.delete(day);
    await ana.eval("(() => { document.querySelector('#show-in [data-cur=\"\"]').click(); return true; })()");
    await ana.tap('.tabs [data-tab="history"]');
  });

  await step("r5. The rate source stalls (never answers): an expense added by hand saves without a rate within about 3 s and says 'No market rate right now'; an assistant's write the same", async () => {
    src.state.stalled = true;
    const before = (await ok(anaMcp, "chit_group")).data.head_seq as number;
    const day = new Date(Date.parse(`${today}T00:00:00Z`) - 4 * 86_400_000).toISOString().slice(0, 10); // a day nobody asked for yet
    await ana.eval("(() => { const f = document.querySelector('.add-card'); if (!f.open) f.querySelector('summary').click(); return true; })()");
    await ana.type("#add-desc", "Bus by hand");
    await ana.type("#add-amt", "4750");
    await ana.eval(`(() => { const c = document.getElementById('add-cur'); c.value = 'CLP'; c.dispatchEvent(new Event('change')); const d = document.getElementById('add-day'); d.value = ${JSON.stringify(day)}; d.dispatchEvent(new Event('change')); return true; })()`);
    await ana.waitFor(hasButton("Add with my passkey"), "the add button to be ready again (it says 'Added' for a moment)");
    const started = Date.now();
    await ana.tap({ button: "Add with my passkey" });
    const said = await ana.waitFor<string>(errorOr(".add-card", "(() => { const t = document.getElementById('add-status')?.textContent.trim() ?? ''; return /^Added/.test(t) ? t : null; })()"), "the add form to finish", 30_000);
    const took = Date.now() - started;
    check(/^Added: Bus by hand, 4,750 CLP\. It's in History under [^.]+\. No market rate right now: saved without a rate; it shows at that day's rate\.$/.test(said), "it says 'No market rate right now: saved without a rate; it shows at that day's rate.'", said);
    check(took < 4000, `saved in ${took} ms (budget 2.5 s, then the passkey)`);
    const ev = await recorded(before + 1);
    check(ev?.type === "expense" && ev.body.date === day && ev.body.fx === undefined, "the entry has no fx: saved exactly as without the automatic rate", ev?.body);
    const t0 = Date.now();
    const mcpDay = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
    const snack = await ok(anaMcp, "chit_add_expense", { desc: "Snacks", currency: "CLP", total: "3800", paid_by: "me", split_equally: ["me", "Ben"], date: mcpDay, confirmed: true });
    const mcpTook = Date.now() - t0;
    check(snack.data?.status === "recorded" && snack.data.entry.fx === undefined, "the assistant's write: saved with no fx", snack.data?.entry);
    check(/No automatic rate: (the market rate source did not answer in time|no market rate is known for \d{4}-\d{2}-\d{2} yet); saved without a rate\./.test(snack.text), "its answer says it was saved without a rate", snack.text);
    check(mcpTook < 4000, `the assistant's write took ${mcpTook} ms`);
    line("INFO", `   page ${took} ms, assistant ${mcpTook} ms; console after the stall: ${ana.errors.length ? ana.errors.join(" | ") : "nothing"}`);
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
    if (ratesRunning) await ratesRunning.close().catch(() => {});
    if (chainHttp) await new Promise<void>((resolve) => chainHttp!.close(() => resolve()));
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
    // CHAIN_LOOKUP on, against the fake Base node in this process (step u)
    const chainUrl = await startChainNode();
    const env: ServerEnv = { port, origin: `http://localhost:${port}`, dbPath: join(tmp, "chit.sqlite"), createKey: randomText(40), extra: { CHAIN_LOOKUP: "on", CHAIN_RPC_BASE: chainUrl } };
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
    const only = process.env.E2E_ONLY ?? "";
    if (!only) {
      await flow(ctx);
      await ratesFlow(ctx, tmp);
    }
    const c = ctx;
    // the earlier phones are done: closed first, as before step r0 (a new page's animation frames stop otherwise)
    const closed = new Set<Phone>();
    const closePhones = async () => {
      for (const p of c.phones.filter((x) => !closed.has(x))) {
        closed.add(p); // still listed, so its console errors are shown at the end
        await c.cdp.send("Target.disposeBrowserContext", { browserContextId: p.contextId }).catch(() => {});
      }
    };
    await closePhones();
    const kit: TabKit = {
      step,
      check,
      must,
      line,
      openPhone: (name) => openPhone(c, name),
      connect: (link) => connect(c, link),
      tool,
      ok,
      startServer,
      stopProcess: (child) => stopProcess(child),
      freePort,
      randomText,
      sleep,
      dashboardReady: (p: PhoneLike) => dashboardReady(p as Phone),
      dashInvite: (p: PhoneLike, name: string) => dashInvite(p as Phone, name),
      errorOr,
      hasButton,
    };
    if (!only || only === "tabs") await tabsFlow(kit, tmp);
    if (!only || only === "groups") {
      await closePhones();
      await groupsFlow(kit, tmp, SCREENS);
    }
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
