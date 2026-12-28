/**
 * The whole HTTP surface as one web-standard handler.
 *
 *   GET  /health                      {ok:true}
 *   GET  /api/rates                   the latest market rates (USD-based); 404 when the server has none
 *   GET  /api/rates?day=YYYY-MM-DD    the market rates of that day (views at an entry's own day's rate, the page's
 *                                     automatic rate); 404 when none is known (a future day, the source down, no file);
 *                                     a past day kept for good (corroborated) is cached for a year, one used for an hour
 *                                     only for an hour
 *   GET  /api/config                  what this server allows: {said_by, link_reuse, main_currency, archive?, request?,
 *                                     pay_to?, chain_lookup?, tick_sync?, auto_rate, market, push_key?, tabs?,
 *                                     member_tabs?, member_groups?} (a key with ? only while its feature is on; push_key:
 *                                     the VAPID public key; with TAB_WRITES, tabs: true and member_tabs true or false;
 *                                     member_groups: true only with MEMBER_GROUPS)
 *   POST /api/link-info               Authorization: Bearer <secret> -> {expires, label} of that connector link (LINK_REUSE
 *                                     only, else 404): "Use my existing link here too" checks a pasted link
 *   POST /api/groups                  x-create-key, or x-create-code (an unused create code, used up by this);
 *                                     {event: genesis, view_key, once?, link?} -> {group, head, device?}
 *                                     (GROUPS_PER_HOUR in all); with MEMBER_TABS a tab's genesis needs neither: its
 *                                     passkey must be in a group here (once: refused if that person has an open tab
 *                                     with a friend of that name); a fresh start (tab.from) only by one of the closed
 *                                     tab's two people, once (409 already_continued). link (TICK_SYNC): the signing
 *                                     passkey also proves this device, and the answer brings its token (device).
 *                                     With MEMBER_GROUPS an ordinary group's genesis needs neither too (its passkey
 *                                     must be in a group here), may invite people itself (`invites`; refused with the
 *                                     switch off) and may carry the person's own connector link (their passkey granted it)
 *   POST /api/create-codes            x-create-key; {label?} -> {code, link, label, created} (the code is shown only here)
 *   GET  /api/create-codes            x-create-key -> {codes: [{label, created, used, group}]} (never a code)
 *   GET  /api/g/:g/events?after=N     x-view-key -> {events (at most EVENTS_PAGE), head, more}; x-chit-open: new | seen
 *                                     from a page that is opening (STATS_KEY: one more page open today, usage.ts)
 *   GET  /api/g/:g/continued          x-view-key -> {by: member id | null}: a closed tab started fresh, by whom (never
 *                                     the fresh tab's id or link); always null without MEMBER_TABS
 *   POST /api/g/:g/events             x-view-key; {event, link_proof?, link?} (passkey-signed by the dashboard; never a
 *                                     session-key event; link_proof only with a delegate that reuses the person's link
 *                                     from another group; link as for /api/groups) -> {head, device?} | 409 stale (that
 *                                     seq is taken) | 400 {error, code} | 429 (REST_WRITES_PER_HOUR per group + actor)
 *   GET  /api/g/:g/onchain            x-view-key -> {checks: [...]} (CHAIN_LOOKUP only, else 404): what the server found on
 *                                     chain for the group's crypto payments; the due lookups run first (at most ~3 s)
 *   POST /api/g/:g/push               x-view-key; {member, endpoint, keys, mode} -> 201 {on, mode, member} (phone
 *                                     notifications, src/server/push.ts; 404 without a VAPID key). A new device needs
 *                                     the member's own proof: x-tick-token, or {challenge, sig} in the body (proof.ts);
 *                                     without one 401 {code: "prove"}
 *   POST /api/g/:g/push/challenge     x-view-key -> {challenge}, for that proof
 *   DELETE /api/g/:g/push             x-view-key; {endpoint} -> {on: false} (this device, this group)
 *   POST /api/g/:g/push/check         x-view-key; {endpoint} -> {on, mode?, member?}
 *   POST /api/g/:g/ticks/challenge    x-view-key -> {challenge} (TICK_SYNC only, else 404; src/server/ticks.ts)
 *   POST /api/g/:g/ticks/link         x-view-key; {challenge, sig}: the member's passkey signed it -> 201 {member, token,
 *                                     ticks, rev}
 *   GET  /api/g/:g/ticks              x-view-key, x-tick-token -> {member, ticks, rev}
 *   PUT  /api/g/:g/ticks              x-view-key, x-tick-token; {ticks, rev, off?, on?} -> {rev, ...} | 409 {error,
 *                                     ticks, rev} (Undo, `on` and the answer's fields: src/server/ticks.ts)
 *   GET  /api/g/:g/my-tabs            x-view-key, x-tick-token -> {member, tabs} (TICK_SYNC and MEMBER_TABS, else 404):
 *                                     every tab of the person the device was proved for, with its link
 *   GET  /api/stats                   x-stats-key -> {days, totals, showcase} (STATS_KEY only, else 404; src/server/usage.ts):
 *                                     counts per UTC day for the last 30 days, and totals; never a group, a person or
 *                                     a time of day
 *   POST /api/landing                 no key, no body; only from the landing page's own Origin (STATS_LANDING, else 404):
 *                                     one more landing page visit today, a number and nothing else -> 204
 *   POST /mcp/:seed, /mcp + Bearer     MCP streamable HTTP, stateless, as the session's member, in every group the link works in
 *   GET  /, /new, /tab, /g/:g, /join/:g   web/index.html;  /app.js -> web/dist/app.js;  /app.css -> web/app.css;  /sw.js -> web/sw.js
 *                                     /notify.css -> web/notify.css (the Notify me card)
 *   GET  /stats                       web/index.html too, STATS_KEY only (else 404): the counts, the key in the fragment
 *   GET  /icon.svg, /apple-touch-icon.png, /icon-512.png, /manifest.webmanifest (a day's cache); /favicon.ico -> 302 /icon.svg
 *
 * Logs: one line per request with method, a route NAME, status and ms. Never a path, header, key or body. A landing page
 * visit (POST /api/landing, 204) logs nothing: a line would keep when it came, and only the day's number is kept.
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { activeSession } from "../core/chain.ts";
import { b64, sha256, textProblem, unb64, utf8 } from "../core/codec.ts";
import { ed25519PublicKey } from "../core/crypto.ts";
import { ChainError } from "../core/errors.ts";
import type { SignedEvent, State } from "../core/types.ts";
import {
  AMENDS_PER_HOUR,
  BATCH_CALLS_PER_HOUR,
  CLOCK_SKEW_MS,
  CREATE_CODE_BYTES,
  CREATE_CODE_LABEL_MAX,
  EVENTS_PAGE,
  EVENTS_PAGE_BYTES,
  GROUP_CAPS,
  GROUPS_PER_HOUR,
  IMPORTS_PER_HOUR,
  Lanes,
  TAB_CAPS,
  MAX_BODY_BYTES,
  MCP_AT_ONCE,
  MCP_BATCH,
  MCP_MAX_BODY_BYTES,
  MCP_WAITING,
  REST_WRITES_PER_HOUR,
  WriteLimiter,
} from "./limits.ts";
import { parseSeed, secretEquals, seedFromAuthorization } from "./links.ts";
import { createMcpServer, type LinkGroup, type UnverifiedGroup } from "./mcp.ts";
import { ProofError, Proofs } from "./proof.ts";
import { PushError, type Pusher } from "./push.ts";
import { TickError, type TickSync } from "./ticks.ts";
import type { ChainLookups } from "./onchain.ts";
import type { Usage } from "./usage.ts";
import type { Handler } from "./node.ts";
import {
  BrokenError,
  CreateCodeError,
  FullError,
  GroupTakenError,
  HaveTabError,
  NotFoundError,
  StaleError,
  TabStartError,
  TooLargeError,
  type Store,
  type TabCaps,
} from "./store.ts";

import { isDay, type Market } from "./rates.ts";
export type LogLine = Record<string, string | number | boolean>;

export interface AppOptions {
  store: Store;
  /** e.g. https://chit.example, no trailing slash */
  publicOrigin: string;
  /** CREATE_KEY; unset = group creation is refused */
  createKey?: string;
  /** folder holding index.html, app.css and dist/app.js */
  webRoot?: string;
  now?: () => number;
  limiter?: WriteLimiter;
  /** confirmed chit_import calls per session key per hour (default IMPORTS_PER_HOUR) */
  importLimiter?: WriteLimiter;
  /** confirmed chit_amend calls per session key per hour (default AMENDS_PER_HOUR) */
  amendLimiter?: WriteLimiter;
  /** accepted passkey-signed REST writes per group + actor per hour (default REST_WRITES_PER_HOUR) */
  restLimiter?: WriteLimiter;
  /** market rates (src/server/rates.ts): views at each entry's own day's rate, the automatic rate; unset = none at
   * all (MARKET_RATES=off: GET /api/rates answers 404, nothing is fetched) */
  market?: Market;
  /** AUTO_RATE: a new entry in another currency than the group's main one records its day's market rate (default off
   * here; main() turns it on unless AUTO_RATE=off). Needs `market`. */
  autoRate?: boolean;
  /** how long a write waits for the automatic rate's table (default 2.5 s; tests shorten it) */
  rateBudgetMs?: number;
  /** group creations per hour on the whole server (default GROUPS_PER_HOUR) */
  groupLimiter?: WriteLimiter;
  log?: (line: LogLine) => void;
  /** SAID_BY_WRITES: the MCP tools take said_by (default off; reading it is always on) */
  saidByWrites?: boolean;
  /** LINK_REUSE: a connector link may be added to another of its owner's groups (default off) */
  linkReuse?: boolean;
  /** MAIN_CURRENCY_WRITES: a note may set the group's main currency (default off; reading it is always on) */
  mainCurrencyWrites?: boolean;
  /** ARCHIVE_WRITES: a note may archive or reopen the group (default off; reading it is always on) */
  archiveWrites?: boolean;
  /** REQUEST_WRITES: a note may ask someone to pay (default off; reading requests is always on) */
  requestWrites?: boolean;
  /** PAY_TO_WRITES: a member's ways to be paid (`pay_to`, passkey-only) and a payment's `via` (default off; reading
   * them is always on) */
  payToWrites?: boolean;
  /** phone notifications (VAPID_PRIVATE_KEY set); unset = off everywhere: the routes are 404, no push_key */
  pusher?: Pusher;
  /** CHAIN_LOOKUP: the chain lookups; unset = off: no route, no lookup, nothing reaches a node */
  chain?: ChainLookups;
  /** TICK_SYNC: a member's History ticks kept for their linked devices; unset = off: no route */
  ticks?: TickSync;
  /** TAB_WRITES: a tab (two people, no group) may be started and closed, and may take its person's own connector link
   * by passkey (default off; reading tabs is always on) */
  tabWrites?: boolean;
  /** MEMBER_TABS: with TAB_WRITES, a person in a group here may start a tab with their own passkey, no key or code */
  memberTabs?: boolean;
  /** the caps on tabs people start themselves (default TAB_CAPS) */
  tabCaps?: TabCaps;
  /** MEMBER_GROUPS: a person in a group here may start a group with their own passkey, no key or code; its genesis
   * may invite people (`invites`) and bring the person's own connector link in (default off) */
  memberGroups?: boolean;
  /** the caps on groups people start themselves (default GROUP_CAPS) */
  groupCaps?: TabCaps;
  /** STATS_KEY: usage counts (src/server/usage.ts), read with this key alone; unset = off: /stats and /api/stats are
   * 404 and nothing is counted. `landing` (STATS_LANDING): the origin whose page visits are counted; unset =
   * /api/landing is 404 */
  stats?: { key: string; usage: Usage; landing?: string };
}

const GROUP_ID = /^[A-Za-z0-9_-]{16,32}$/;
const VIEW_KEY = /^[A-Za-z0-9_-]{16,128}$/;
/** A link proof: a 64-byte ed25519 signature, base64url. */
const LINK_PROOF = /^[A-Za-z0-9_-]{86}$/;
/** A create code as it may arrive in x-create-code; anything else is simply a wrong code. */
const CREATE_CODE = /^[A-Za-z0-9_-]{22,128}$/;

/** A create code is stored and looked up only as this. */
async function createCodeHash(code: string): Promise<string> {
  return b64(await sha256(utf8(code)));
}

export const SECURITY_HEADERS: Record<string, string> = {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; " +
    "manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../web/", import.meta.url));

/** The brand's icons and manifest, served from web/ and cached for a day. */
const ASSETS: Record<string, { file: string; type: string }> = {
  "/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/icon-512.png": { file: "icon-512.png", type: "image/png" },
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json; charset=utf-8" },
};

class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

function withSecurityHeaders(response: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
}

/** Reads a JSON body of at most `limit` bytes, counting while it streams. An empty body is `empty` if given. */
async function readJson(request: Request, empty?: unknown, limit = MAX_BODY_BYTES): Promise<unknown> {
  const tooLarge = () => new HttpError(413, `request too large (${limit / 1024} KB at most)`);
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) throw tooLarge();
  if (!request.body) {
    if (empty !== undefined) return empty;
    throw new HttpError(400, "a JSON body is required");
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  if (size === 0 && empty !== undefined) return empty;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, "the body is not valid JSON");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The event's ts must be a real instant within CLOCK_SKEW_MS of the server's clock. */
function checkFresh(event: Record<string, unknown>, nowMs: number): void {
  const ts = typeof event.ts === "string" ? Date.parse(event.ts) : Number.NaN;
  if (!Number.isFinite(ts) || Math.abs(ts - nowMs) > CLOCK_SKEW_MS) {
    throw new HttpError(400, "the event's time (ts) must be within 10 minutes of now: check the device clock", "bad_time");
  }
}

function defaultLog(line: LogLine): void {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...line })}\n`);
}

export function createApp(options: AppOptions): Handler {
  const { store, publicOrigin } = options;
  const now = options.now ?? Date.now;
  const limiter = options.limiter ?? new WriteLimiter(undefined, now);
  const importLimiter = options.importLimiter ?? new WriteLimiter(IMPORTS_PER_HOUR, now);
  const amendLimiter = options.amendLimiter ?? new WriteLimiter(AMENDS_PER_HOUR, now);
  const restLimiter = options.restLimiter ?? new WriteLimiter(REST_WRITES_PER_HOUR, now);
  const groupLimiter = options.groupLimiter ?? new WriteLimiter(GROUPS_PER_HOUR, now);
  const batchLimiter = new WriteLimiter(BATCH_CALLS_PER_HOUR, now);
  /** MCP requests of one person (their passkey), whichever links they come in on */
  const mcpLanes = new Lanes(MCP_AT_ONCE, MCP_WAITING);
  /** a member's passkey proves a phone theirs, for its notifications */
  const proofs = new Proofs({ state: (g) => store.rights(g), publicOrigin, now });
  const log = options.log ?? defaultLog;
  const webRoot = options.webRoot ?? DEFAULT_WEB_ROOT;
  const createKey = options.createKey?.trim() || undefined;
  const saidByWrites = options.saidByWrites === true;
  const linkReuse = options.linkReuse === true;
  const mainCurrencyWrites = options.mainCurrencyWrites === true;
  const archiveWrites = options.archiveWrites === true;
  const requestWrites = options.requestWrites === true;
  const payToWrites = options.payToWrites === true;
  const tabWrites = options.tabWrites === true;
  const memberTabs = tabWrites && options.memberTabs === true;
  const memberGroups = options.memberGroups === true;
  const autoRate = options.autoRate === true && options.market !== undefined;

  // ------------------------------------------------------------ REST

  /** The owner's routes: x-create-key. No CREATE_KEY on the server: 403; a wrong or missing key: 401. */
  function ownerAuth(request: Request): void {
    if (!createKey) throw new HttpError(403, "group creation is turned off on this server (no CREATE_KEY)");
    if (!secretEquals(request.headers.get("x-create-key"), createKey)) throw new HttpError(401, "unauthorized");
  }

  /**
   * Who may create a group: the create key (exactly as before), or an unused create code in x-create-code. A wrong
   * key, a wrong code and a used code all get the same 401. A code is looked up by its SHA-256 (nothing to compare
   * in constant time: the stored value is a hash and the lookup is by the hash of what was sent); it is used up only
   * when the group is written (Store.createGroup), so a creation that fails keeps it. Returns the code's hash.
   */
  async function createAuth(request: Request): Promise<string | undefined> {
    const code = request.headers.get("x-create-code");
    if (code === null || request.headers.has("x-create-key")) {
      ownerAuth(request);
      return undefined;
    }
    if (!createKey) throw new HttpError(403, "group creation is turned off on this server (no CREATE_KEY)");
    const hash = CREATE_CODE.test(code) ? await createCodeHash(code) : "";
    if (!hash || !store.createCodeUsable(hash)) throw new HttpError(401, "unauthorized");
    return hash;
  }

  async function mintCreateCode(request: Request): Promise<Response> {
    ownerAuth(request);
    const body = await readJson(request, {});
    if (!isObject(body)) throw new HttpError(400, "body must be {label?}", "bad_shape");
    let label: string | null = null;
    if (body.label !== undefined && body.label !== null) {
      if (typeof body.label !== "string") throw new HttpError(400, "label must be text", "bad_shape");
      const text = body.label.trim();
      if (text.length > CREATE_CODE_LABEL_MAX) throw new HttpError(400, `label: at most ${CREATE_CODE_LABEL_MAX} characters`, "bad_shape");
      const problem = text ? textProblem(text) : null;
      if (problem) throw new HttpError(400, `label ${problem}`, "bad_shape");
      label = text || null;
    }
    const code = b64(crypto.getRandomValues(new Uint8Array(CREATE_CODE_BYTES)));
    const created = now();
    store.addCreateCode(await createCodeHash(code), label, created);
    return json({ code, link: `${publicOrigin}/new#code=${code}`, label, created: new Date(created).toISOString() }, 201);
  }

  function listCreateCodes(request: Request): Response {
    ownerAuth(request);
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    const codes = store.createCodes().map((c) => ({ label: c.label, created: iso(c.created_at), used: iso(c.used_at), group: c.used_group }));
    return json({ codes });
  }

  async function createGroup(request: Request): Promise<Response> {
    // MEMBER_TABS, MEMBER_GROUPS: a tab or a group someone starts with their own passkey comes with no key and no code;
    // anything else needs one, exactly as before (with both switches off, nothing changes here at all)
    const own = (memberTabs || memberGroups) && !request.headers.has("x-create-key") && !request.headers.has("x-create-code");
    const codeHash = own ? undefined : await createAuth(request);
    const body = await readJson(request);
    if (!isObject(body) || !isObject(body.event) || typeof body.view_key !== "string") {
      throw new HttpError(400, "body must be {event, view_key}", "bad_shape");
    }
    const event = body.event;
    const viewKey = body.view_key;
    if (!VIEW_KEY.test(viewKey)) throw new HttpError(400, "view_key must be 16-128 base64url characters", "bad_shape");
    if (event.type !== "genesis" || !isObject(event.body)) throw new HttpError(400, "event must be a genesis event", "bad_shape");
    // MAIN_CURRENCY_WRITES: a group born with a main currency, only while the server takes one (an older server could
    // not fold such a genesis); refused before anything is written, so a create code stays unused
    if (!mainCurrencyWrites && "main_currency" in event.body) {
      throw new HttpError(400, "main_currency is not switched on on this server: create the group without it", "bad_shape");
    }
    // TAB_WRITES: a tab's genesis only while the server takes one (an older server could not fold it); refused before
    // anything is written, so a create code stays unused
    const isTab = "tab" in event.body;
    if (!tabWrites && isTab) throw new HttpError(400, "tabs are not switched on on this server", "bad_shape");
    // MEMBER_GROUPS: the same kind of gate for a genesis that invites people itself
    if (!memberGroups && "invites" in event.body) {
      throw new HttpError(400, "inviting people in the first entry is not switched on on this server", "bad_shape");
    }
    // and for one that adds someone by their passkey (no join link): they only see it on their start page, which needs
    // their devices' proof (TICK_SYNC)
    if (!options.ticks && Array.isArray(event.body.invites) && event.body.invites.some((x) => isObject(x) && "pkh" in x)) {
      throw new HttpError(400, "adding people by their passkey isn't switched on on this server: send them a join link", "bad_shape");
    }
    // no key and no code: only the kind whose switch is on; anything else is unauthorised as before
    if (own && (isTab ? !memberTabs : !memberGroups)) ownerAuth(request);
    if (typeof event.group !== "string" || !GROUP_ID.test(event.group)) {
      throw new HttpError(400, "group id must be 16-32 base64url characters", "bad_shape");
    }
    if (event.body.origin !== publicOrigin) throw new HttpError(400, `origin must be ${publicOrigin}`, "bad_shape");
    if (event.body.view_hash !== b64(await sha256(utf8(viewKey)))) throw new HttpError(400, "view_hash does not match view_key", "bad_shape");
    checkFresh(event, now());
    const state = await groupLimiter.admitted(
      "all",
      () => new HttpError(429, `too many groups were created in the last hour (${groupLimiter.limit} at most); try again later`, "rate_limited"),
      (admit) =>
        store.createGroup(
          event as unknown as SignedEvent,
          viewKey,
          new Date(now()).toISOString(),
          codeHash === undefined ? undefined : { hash: codeHash, at: now() },
          own ? { at: now(), caps: isTab ? (options.tabCaps ?? TAB_CAPS) : (options.groupCaps ?? GROUP_CAPS), ...(body.once === true ? { once: true } : {}) } : undefined,
          admit,
        ),
    );
    // the passkey that just signed this very genesis is its device's (TICK_SYNC), as for any entry (postEvent)
    const device = body.link === true && options.ticks ? options.ticks.grant(state.group, state, event as unknown as SignedEvent) : null;
    // MEMBER_GROUPS: people added by their passkey hear of it on the phones where they turned notifications on
    if (options.pusher) {
      for (const inv of state.invites) if (inv.pkh !== undefined) void options.pusher.added(state.group, inv.member, inv.pkh).catch(() => false);
    }
    return json({ group: state.group, head: state.head, ...(device ? { device } : {}) }, 201);
  }

  /** The group from the path, authorised by x-view-key. Unknown group and wrong key look the same. */
  function viewAuth(request: Request, group: string): void {
    const viewKey = GROUP_ID.test(group) ? store.viewKeyOf(group) : undefined;
    if (!secretEquals(request.headers.get("x-view-key"), viewKey)) throw new HttpError(401, "unauthorized");
  }

  /** Whether a closed tab was started fresh, and by which of its two people: never which tab, nor its link. */
  async function continuedBy(request: Request, group: string): Promise<Response> {
    viewAuth(request, group);
    return json({ by: await store.continuedBy(group) });
  }

  function listEvents(request: Request, group: string): Response {
    viewAuth(request, group);
    const param = new URL(request.url).searchParams.get("after");
    const after = param === null || param === "" ? 0 : Number(param);
    if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, "after must be a whole number >= 0");
    // One page at a time: {events (at most EVENTS_PAGE, and EVENTS_PAGE_BYTES), more, head}. The client asks again from
    // the last seq. The stored text goes out an event at a time, as fast as the client reads it.
    const { to, head, more } = store.pageAfter(group, after, EVENTS_PAGE, EVENTS_PAGE_BYTES);
    // Only a successful first GET can be a page open. Later pages and HEAD never count.
    if (options.stats && request.method === "GET" && after === 0) {
      const open = request.headers.get("x-chit-open");
      if (open === "new" || open === "seen") options.stats.usage.opened(group, open === "new");
    }
    const text = (function* () {
      let sep = '{"events":[';
      for (const event of store.storedJson(group, after, to)) {
        yield sep + event;
        sep = ",";
      }
      yield `${sep === "," ? "" : sep}],"more":${more},"head":${JSON.stringify(head)}}`;
    })();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          try {
            const { done, value } = text.next();
            if (done) controller.close();
            else controller.enqueue(utf8(value));
          } catch (error) {
            controller.error(error); // cut short: the client sees a failed read, never half a page
          }
        },
        cancel() {
          text.return();
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }

  /**
   * The dashboard's own writes: passkey-signed (WebAuthn) events only. A session-key (ed25519) event is the
   * connector's, built and signed by the MCP tools with their checks (preview, duplicate guard, write cap); it never
   * comes in here. Accepted writes are capped per group + actor.
   */
  async function postEvent(request: Request, group: string): Promise<Response> {
    viewAuth(request, group);
    return appendPosted(group, await readJson(request));
  }

  /** A passkey-signed entry from a page (`body`: {event, link?, link_proof?}), after its caller checked who may send it. */
  async function appendPosted(group: string, body: unknown): Promise<Response> {
    if (!isObject(body) || !isObject(body.event)) throw new HttpError(400, "body must be {event}", "bad_shape");
    const event = body.event;
    // with a delegate of a connector link the person already uses in another group: the link's own signature for this
    // delegate. With LINK_REUSE off it is not read at all, so such a delegate is refused exactly as before.
    let linkProof: string | undefined;
    if (linkReuse && body.link_proof !== undefined) {
      if (typeof body.link_proof !== "string" || !LINK_PROOF.test(body.link_proof)) throw new HttpError(400, "link_proof must be a signature", "bad_shape");
      if (event.type !== "delegate") throw new HttpError(400, "link_proof goes only with a delegate", "bad_shape");
      linkProof = body.link_proof;
    }
    if (event.group !== group) throw new HttpError(400, "the event is for another group", "bad_shape");
    if (event.type === "genesis") throw new HttpError(400, "a genesis event goes to POST /api/groups", "bad_shape");
    // SAID_BY_WRITES off is a real write gate on every route: an older server cannot read an entry that carries
    // said_by, so none may be written until the switch is on (rollback stays safe).
    if (!saidByWrites && isObject(event.body) && "said_by" in event.body) {
      throw new HttpError(400, "said_by is not switched on on this server", "bad_shape");
    }
    // MAIN_CURRENCY_WRITES: the same kind of gate, for a note that sets the main currency
    if (!mainCurrencyWrites && isObject(event.body) && "main_currency" in event.body) {
      throw new HttpError(400, "main_currency is not switched on on this server", "bad_shape");
    }
    // ARCHIVE_WRITES: and for a note that archives or reopens the group
    if (!archiveWrites && isObject(event.body) && "archive" in event.body) {
      throw new HttpError(400, "archiving is not switched on on this server", "bad_shape");
    }
    // REQUEST_WRITES: and for a note that asks someone to pay (or withdraws that)
    if (!requestWrites && isObject(event.body) && "request" in event.body) {
      throw new HttpError(400, "payment requests are not switched on on this server", "bad_shape");
    }
    // PAY_TO_WRITES: and for ways to be paid, and a payment that says how it was paid
    if (!payToWrites && event.type === "pay_to") throw new HttpError(400, "ways to pay are not switched on on this server", "bad_shape");
    if (!payToWrites && isObject(event.body) && "via" in event.body) {
      throw new HttpError(400, "how a payment was made (via) is not switched on on this server", "bad_shape");
    }
    // TAB_WRITES: and for closing a tab (a tab already stored keeps working otherwise)
    if (!tabWrites && event.type === "close") throw new HttpError(400, "closing a tab is not switched on on this server", "bad_shape");
    if (!isObject(event.sig) || event.sig.alg !== "webauthn") {
      throw new HttpError(400, "connector-signed entries go through the connector", "not_authorised");
    }
    if (typeof event.actor !== "string" || event.actor.length > 16) throw new HttpError(400, "the event has no valid actor", "bad_shape");
    checkFresh(event, now());
    try {
      const { state } = await restLimiter.admitted(
        `${group}:${event.actor}`,
        () => new HttpError(429, `too many entries from this member in the last hour (${restLimiter.limit} at most); try again later`, "rate_limited"),
        (admit) =>
          store.append(
            group,
            async (current) => {
              if (typeof event.seq === "number" && event.seq <= current.head.seq) throw new StaleError(current.head);
              return event as unknown as SignedEvent;
            },
            { admit, ...(linkProof !== undefined ? { linkProof } : {}), ...(tabWrites ? { tabCoverage: true } : {}), ...(memberGroups ? { joinCoverage: true } : {}) },
          ),
      );
      // TICK_SYNC: the passkey that signed this new entry proves the device it came from, if that device asks
      const device = body.link === true && options.ticks ? options.ticks.grant(group, state, { actor: event.actor, sig: event.sig }) : null;
      return json({ head: state.head, ...(device ? { device } : {}) });
    } catch (error) {
      if (error instanceof StaleError) return json({ error: "stale", head: error.head }, 409);
      throw error;
    }
  }

  /** What the server found on chain for the group's crypto payments (CHAIN_LOOKUP), behind the view key. */
  async function onchainRoute(request: Request, group: string): Promise<Response> {
    viewAuth(request, group);
    return json({ checks: await options.chain!.view(group) });
  }

  /** The phone-notification routes (push.ts): the view key opens them, as it opens the group's reads. */
  async function pushRoute(request: Request, group: string, action: "subscribe" | "unsubscribe" | "check" | "challenge"): Promise<Response> {
    const pusher = options.pusher!;
    viewAuth(request, group);
    if (action === "challenge") return json(proofs.challenge("notify", group));
    const body = await readJson(request);
    /** whose device this is: a linked device's token says it quietly, else a passkey that answered a nonce */
    const prove = async (): Promise<string | null> => {
      if (isObject(body) && body.challenge !== undefined) return (await proofs.check("notify", group, body)).id;
      const token = request.headers.get("x-tick-token");
      if (!token || !options.ticks) return null;
      try {
        return (await options.ticks.person(group, token)).member;
      } catch (error) {
        // that link ended, or the group it was made in can't be read now: the passkey is asked for
        if (error instanceof TickError || error instanceof BrokenError || error instanceof TooLargeError || error instanceof NotFoundError) return null;
        throw error;
      }
    };
    try {
      if (action === "subscribe") return json(await pusher.subscribe(group, body, prove), 201);
      return json(action === "unsubscribe" ? pusher.unsubscribe(group, body) : pusher.check(group, body));
    } catch (error) {
      if (error instanceof PushError) return json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
      throw error;
    }
  }

  async function ticksRoute(request: Request, group: string, action: "challenge" | "link" | "get" | "put"): Promise<Response> {
    const ticks = options.ticks!;
    viewAuth(request, group);
    try {
      if (action === "challenge") return json(ticks.challenge(group));
      if (action === "link") return json(await ticks.link(group, await readJson(request)), 201);
      const token = request.headers.get("x-tick-token");
      if (action === "get") return json(await ticks.get(group, token));
      return json(await ticks.put(group, token, await readJson(request)));
    } catch (error) {
      if (error instanceof TickError) return json({ error: error.message, ...(error.body ?? {}) }, error.status);
      throw error;
    }
  }

  /**
   * GET /api/g/:g/my-tabs, x-view-key and x-tick-token (TICK_SYNC and MEMBER_TABS): every tab of the person this device
   * was linked for with their passkey, with its link: a tab started in one browser is on the start page of the others.
   */
  /**
   * GET /api/g/:g/my-invites, x-view-key and x-tick-token (TICK_SYNC and MEMBER_GROUPS): the groups whose first entry
   * added the person this device proved to be (by their passkey), not joined or declined yet; never their view keys.
   * POST /api/g/:g/my-invites/decline {group}: Decline: off their start page on every device. The record is untouched.
   * POST /api/g/:g/my-invites/join {group, event, link?}: their join, signed by that very passkey (the fold checks it
   * again); once it is in the record, and only then, the group's view key. Sent again after the join landed (a lost
   * answer), with or without the event, the key again for the member who joined by that very passkey.
   */
  async function myInvites(request: Request, group: string, action: "list" | "decline" | "join"): Promise<Response> {
    viewAuth(request, group);
    try {
      const { member, pkh } = await options.ticks!.person(group, request.headers.get("x-tick-token"));
      if (action === "list") return json({ member, invites: await store.invitesFor(pkh) }, 200, { "cache-control": "no-store" });
      const body = (await readJson(request)) as { group?: unknown; event?: unknown; link?: unknown };
      if (typeof body?.group !== "string" || !GROUP_ID.test(body.group)) throw new HttpError(400, "group must be a group id", "bad_shape");
      if (action === "decline") return json({ declined: await store.decline(pkh, body.group) });
      const invite = (await store.invitesFor(pkh)).find((i) => i.group === body.group);
      if (!invite) {
        // their join by this very passkey landed already (an answer lost on the way, a page reloaded): a member gets
        // the key again, so a phone is never left joined without it
        const back = await store.joinedByInvite(pkh, body.group);
        if (back) return json({ view_key: back.viewKey, head: back.head, already: true }, 200, { "cache-control": "no-store" });
        throw new HttpError(404, "This invite isn't open for you.", "not_found");
      }
      const event = body.event;
      if (!isObject(event) || event.type !== "join" || !isObject(event.body) || event.body.member !== invite.member || event.actor !== invite.member) {
        throw new HttpError(400, "event must be your join for this invite", "bad_shape");
      }
      // the passkey in it is this person's: a device token for someone else never lands a join for this pkh
      const spki = isObject(event.body.passkey) ? event.body.passkey.spki : undefined;
      let joining: string | null = null;
      try {
        joining = typeof spki === "string" ? b64(await sha256(unb64(spki))) : null;
      } catch {
        joining = null;
      }
      if (!joining || !secretEquals(joining, pkh)) throw new HttpError(403, "That passkey isn't the one this invite names.", "not_authorised");
      const res = await appendPosted(invite.group, { event, ...(body.link === true ? { link: true } : {}) });
      if (res.status !== 200) return res;
      const done = (await res.json()) as Record<string, unknown>;
      return json({ ...done, view_key: store.viewKeyOf(invite.group) }, 200, { "cache-control": "no-store" });
    } catch (error) {
      if (error instanceof TickError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  async function myTabs(request: Request, group: string): Promise<Response> {
    viewAuth(request, group);
    try {
      const { member, pkh } = await options.ticks!.person(group, request.headers.get("x-tick-token"));
      return json({ member, tabs: await store.tabsOf(pkh) }, 200, { "cache-control": "no-store" });
    } catch (error) {
      if (error instanceof TickError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  /** GET /api/stats (STATS_KEY): daily counts and totals, without group ids. A wrong or missing
   * key gets the create-code routes' answer. */
  function statsRoute(request: Request): Response {
    const stats = options.stats!;
    if (!secretEquals(request.headers.get("x-stats-key"), stats.key)) throw new HttpError(401, "unauthorized");
    return json(stats.usage.report());
  }

  /** POST /api/landing (STATS_LANDING): the landing page opened. Open to anyone, so it does one thing: add one to today's
   * number, in memory (capped, usage.ts). The body is never read. A browser says which site its page is on (Origin), so a
   * copy of the page elsewhere is not counted; the header back only keeps that browser's console quiet. */
  function landingRoute(request: Request, landing: string): Response {
    if (request.headers.get("origin") !== landing) throw new HttpError(403, "only the landing page is counted here");
    options.stats!.usage.landed();
    return new Response(null, { status: 204, headers: { "cache-control": "no-store", "access-control-allow-origin": landing } });
  }

  // ------------------------------------------------------------ MCP

  async function mcp(request: Request, seedText: string | undefined): Promise<Response> {
    const seed = seedText !== undefined ? parseSeed(seedText) : seedFromAuthorization(request.headers.get("authorization"));
    if (!seed) return unauthorized();
    try {
      const key = b64(await ed25519PublicKey(seed));
      // every group this link works in now: revoked or expired in one group, it goes on in the others
      const at = new Date(now()).toISOString();
      const groups: LinkGroup[] = [];
      // groups whose stored record does not verify: named to the assistant, never read or written
      const unverified: UnverifiedGroup[] = [];
      let broken: BrokenError | TooLargeError | undefined;
      let person = "";
      for (const group of store.groupsOfSession(key)) {
        let state: State;
        try {
          state = await store.rights(group);
        } catch (error) {
          if (!(error instanceof BrokenError) && !(error instanceof TooLargeError)) throw error;
          broken ??= error;
          // named to this link only if it still worked there at the last entry that verifies; a group it was taken
          // out of stays invisible (and does not make a one-group link a several-group one)
          const good = store.lastVerified(group);
          if (good && activeSession(good, key, good.head.ts)) unverified.push({ group, name: store.firstName(group), error: error.message });
          // too large to be read here: whether the link still works in it can't be told, so it has no name. It counts
          // all the same: a write that names no group must never slip into another one
          else if (error instanceof TooLargeError) unverified.push({ group, name: "", error: error.message, why: "its record is too large for this server" });
          continue;
        }
        const session = activeSession(state, key, at);
        const member = session ? state.members.find((m) => m.id === session.member) : undefined;
        if (!session || !member || member.removed_seq !== null) continue;
        // a tab is named by the other person ("just you and Dana")
        person ||= member.pkh ?? key;
        const other = state.tab ? state.members.find((m) => m.id !== member.id) : undefined;
        groups.push({
          group,
          member: member.id,
          viewKey: store.viewKeyOf(group) ?? "",
          name: state.name,
          since: store.eventTs(group, session.granted_seq),
          ...(other ? { tab: { other: other.name } } : {}),
        });
      }
      if (!groups.length) {
        // a link whose only group no longer verifies answers as it always did
        if (broken) throw broken;
        return unauthorized();
      }
      if (request.method !== "POST") {
        // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
        return json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, 405, { allow: "POST" });
      }
      // a person's turn comes before their request is even read: those that wait take no memory
      const answer = async (): Promise<Response> => {
        const server = createMcpServer({
          store,
          groups,
          unverified,
          saidByWrites,
          mainCurrencyWrites,
          archiveWrites,
          requestWrites,
          payToWrites,
          ...(options.chain ? { chain: options.chain } : {}),
          notify: options.pusher !== undefined,
          ...(options.market ? { market: options.market } : {}),
          autoRate,
          ...(options.rateBudgetMs !== undefined ? { rateBudgetMs: options.rateBudgetMs } : {}),
          linkReuse,
          tabWrites,
          memberTabs,
          ...(memberGroups ? { memberGroups: true } : {}),
          ...(memberGroups && options.ticks ? { addByPasskey: true } : {}),
          sessionKey: key,
          seed,
          publicOrigin,
          now,
          limiter,
          importLimiter,
          amendLimiter,
          batchLimiter,
          log: (fields) => log({ route: "mcp.tool", ...fields }),
        });
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        // read here, to count the messages of a batch before any of them runs
        let parsedBody: unknown;
        try {
          parsedBody = await readJson(request, undefined, MCP_MAX_BODY_BYTES);
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          return json({ jsonrpc: "2.0", error: { code: error.status === 413 ? -32000 : -32700, message: error.message }, id: null }, error.status);
        }
        if (Array.isArray(parsedBody) && parsedBody.length > MCP_BATCH) {
          return json({ jsonrpc: "2.0", error: { code: -32600, message: `Invalid Request: at most ${MCP_BATCH} messages in one batch` }, id: null }, 400);
        }
        await server.connect(transport);
        try {
          return await transport.handleRequest(request, { parsedBody });
        } finally {
          await transport.close().catch(() => {});
          await server.close().catch(() => {});
        }
      };
      return await mcpLanes.run(person, answer, () => new HttpError(429, "too many requests at once from this person; try again in a moment", "rate_limited"));
    } finally {
      seed.fill(0);
    }
  }

  /**
   * POST /api/link-info, Authorization: Bearer <seed> (LINK_REUSE only): until when a connector link works and under
   * which name, read with the link itself, so the dashboard can add it to another group without outliving it. Nothing
   * about any group; never logged. Unknown, revoked or expired everywhere: 401, as on /mcp.
   */
  async function linkInfo(request: Request): Promise<Response> {
    const seed = seedFromAuthorization(request.headers.get("authorization"));
    if (!seed) return unauthorized();
    try {
      const key = b64(await ed25519PublicKey(seed));
      const reach = await store.linkReach(key, new Date(now()).toISOString());
      return reach ? json({ expires: reach.expires, label: reach.label }, 200, { "cache-control": "no-store" }) : unauthorized();
    } finally {
      seed.fill(0);
    }
  }

  function unauthorized(): Response {
    return json(
      { error: "unauthorized", message: "This connector link is not valid: unknown, revoked or expired. Make a new one on the group's dashboard." },
      401,
    );
  }

  // ------------------------------------------------------------ static

  async function serveFile(file: string, type: string, cache: string, extra: Record<string, string> = {}): Promise<Response> {
    try {
      const body = await readFile(join(webRoot, file));
      return new Response(body, { status: 200, headers: { "content-type": type, "cache-control": cache, ...extra } });
    } catch {
      return json({ error: "not found" }, 404);
    }
  }

  /**
   * The page's own script and styles go out as one set: the page names them with a fingerprint of this build
   * (`/app.css?v=<build>`), and the phone's service worker keeps each by that full name. A page kept on the phone then
   * loads its own build's files, and a fresh page fetches the fresh ones: never a new script with old styles (on a
   * slow network the worker used to take whichever copy came first, file by file). Recomputed when a file changes.
   */
  const BUILT = ["dist/app.js", "app.css", "notify.css"] as const;
  let built: { key: string; v: string } | null = null;
  async function buildVersion(): Promise<string> {
    const times = await Promise.all(BUILT.map((f) => stat(join(webRoot, f)).then((s) => `${s.size}:${s.mtimeMs}`, () => "-")));
    const key = times.join("|");
    if (built?.key === key) return built.v;
    const parts = await Promise.all(BUILT.map((f) => readFile(join(webRoot, f)).catch(() => new Uint8Array())));
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length + 1, 0));
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.length + 1;
    }
    built = { key, v: b64(await sha256(all)).slice(0, 12) };
    return built.v;
  }

  /** app.js, app.css, notify.css: kept for good by the phone when asked under this build's name, checked each time
   * otherwise (an older page, or a page from before the build name). The answer says which build it is. */
  async function serveBuilt(request: Request, file: (typeof BUILT)[number], type: string): Promise<Response> {
    const v = await buildVersion();
    const asked = new URL(request.url).searchParams.get("v");
    return serveFile(file, type, asked === v ? "public, max-age=31536000, immutable" : "no-cache", { "x-chit-build": v });
  }

  /**
   * The page shell, the same for every path: link previews (Open Graph) want an absolute image URL, so the one
   * relative `/icon-512.png` preview image becomes `<PUBLIC_ORIGIN>/icon-512.png`. Nothing about any group goes in.
   */
  async function serveShell(): Promise<Response> {
    try {
      const v = await buildVersion();
      const html = (await readFile(join(webRoot, "index.html"), "utf8"))
        .replaceAll('content="/icon-512.png"', `content="${publicOrigin}/icon-512.png"`)
        .replace('href="/app.css"', `href="/app.css?v=${v}"`)
        .replace('href="/notify.css"', `href="/notify.css?v=${v}"`)
        .replace('src="/app.js"', `src="/app.js?v=${v}"`);
      return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    } catch {
      return json({ error: "not found" }, 404);
    }
  }

  // ------------------------------------------------------------ routing

  interface Route {
    name: string;
    run: () => Promise<Response> | Response;
  }

  function route(request: Request): Route {
    const path = new URL(request.url).pathname;
    const method = request.method;
    const read = method === "GET" || method === "HEAD";
    const notAllowed = (name: string, allow: string): Route => ({
      name,
      run: () => json({ error: "method not allowed" }, 405, { allow }),
    });

    if (path === "/health") return read ? { name: "health", run: () => json({ ok: true }) } : notAllowed("health", "GET, HEAD");
    if (path === "/mcp") return { name: "mcp", run: () => mcp(request, undefined) };
    const mcpMatch = /^\/mcp\/([^/]+)\/?$/.exec(path);
    if (mcpMatch) return { name: "mcp", run: () => mcp(request, mcpMatch[1]) };
    // market rates: public numbers, nothing about any group; a view never writes them into a record
    if (path === "/api/rates") {
      if (!read) return notAllowed("api.rates", "GET, HEAD");
      const day = new URL(request.url).searchParams.get("day");
      if (day !== null) {
        return {
          name: "api.rates.day",
          run: async () => {
            if (!isDay(day)) return json({ error: "day must be a calendar day like 2026-12-08" }, 400);
            const m = options.market;
            // one day, so at most one fetch per request
            const table = m ? ((await m.days([day], 1)).get(day) ?? null) : null;
            if (!table) return json({ error: "no rates for that day" }, 404, { "cache-control": "no-store" });
            // a past day kept for good (corroborated) never changes; one used for an hour only may still be replaced
            const final = day < m!.today() && table.checked !== undefined;
            return json(table, 200, { "cache-control": final ? "public, max-age=31536000, immutable" : "public, max-age=3600" });
          },
        };
      }
      return {
        name: "api.rates",
        run: async () => {
          const table = options.market ? await options.market.latest() : null;
          return table ? json(table, 200, { "cache-control": "public, max-age=3600" }) : json({ error: "no rates" }, 404);
        },
      };
    }
    // what this server allows, for the web app: the rollout switches and the automatic rate, nothing secret
    if (path === "/api/config") {
      if (!read) return notAllowed("api.config", "GET, HEAD");
      return {
        name: "api.config",
        run: () =>
          json(
            {
              said_by: saidByWrites,
              link_reuse: linkReuse,
              main_currency: mainCurrencyWrites,
              // only while on: with the switch off the answer is exactly what it always was
              ...(archiveWrites ? { archive: true } : {}),
              ...(requestWrites ? { request: true } : {}),
              ...(payToWrites ? { pay_to: true } : {}),
              ...(options.chain ? { chain_lookup: true } : {}),
              ...(options.ticks ? { tick_sync: true } : {}),
              auto_rate: autoRate,
              market: options.market !== undefined,
              // phone notifications: the VAPID public key; absent = off (as from an older server)
              ...(options.pusher ? { push_key: options.pusher.publicKey } : {}),
              // only while on: with the switch off the answer is exactly what it always was
              ...(tabWrites ? { tabs: true, member_tabs: memberTabs } : {}),
              // MEMBER_GROUPS: only while on, as above
              ...(memberGroups ? { member_groups: true } : {}),
            },
            200,
            { "cache-control": "no-cache" },
          ),
      };
    }
    if (path === "/api/link-info" && linkReuse) {
      return method === "POST" ? { name: "api.link-info", run: () => linkInfo(request) } : notAllowed("api.link-info", "POST");
    }
    if (path === "/api/groups") {
      return method === "POST" ? { name: "api.groups.post", run: () => createGroup(request) } : notAllowed("api.groups", "POST");
    }
    // usage counts (STATS_KEY): off, these are what any unknown path is
    if (path === "/api/stats" && options.stats) {
      return read ? { name: "api.stats", run: () => statsRoute(request) } : notAllowed("api.stats", "GET, HEAD");
    }
    const landing = options.stats?.landing;
    if (path === "/api/landing" && landing) {
      return method === "POST" ? { name: "api.landing", run: () => landingRoute(request, landing) } : notAllowed("api.landing", "POST");
    }
    // the counts' page: the app's own shell, never kept by the service worker (sw.js serves only the app's pages)
    if (path === "/stats" && options.stats) {
      return read ? { name: "static.stats", run: () => serveShell() } : notAllowed("static", "GET, HEAD");
    }
    if (path === "/api/create-codes") {
      if (method === "POST") return { name: "api.create-codes.post", run: () => mintCreateCode(request) };
      if (read) return { name: "api.create-codes.get", run: () => listCreateCodes(request) };
      return notAllowed("api.create-codes", "GET, POST");
    }
    const push = /^\/api\/g\/([^/]+)\/push(?:\/(check|challenge))?$/.exec(path);
    if (push) {
      if (!options.pusher) return { name: "notfound", run: () => json({ error: "not found" }, 404) };
      const group = push[1]!;
      const sub = push[2] as "check" | "challenge" | undefined;
      if (sub) return method === "POST" ? { name: `api.push.${sub}`, run: () => pushRoute(request, group, sub) } : notAllowed(`api.push.${sub}`, "POST");
      if (method === "POST") return { name: "api.push.post", run: () => pushRoute(request, group, "subscribe") };
      if (method === "DELETE") return { name: "api.push.delete", run: () => pushRoute(request, group, "unsubscribe") };
      return notAllowed("api.push", "POST, DELETE");
    }
    const tick = /^\/api\/g\/([^/]+)\/ticks(?:\/(challenge|link))?$/.exec(path);
    if (tick) {
      if (!options.ticks) return { name: "notfound", run: () => json({ error: "not found" }, 404) };
      const group = tick[1]!;
      const sub = tick[2] as "challenge" | "link" | undefined;
      if (sub) return method === "POST" ? { name: `api.ticks.${sub}`, run: () => ticksRoute(request, group, sub) } : notAllowed(`api.ticks.${sub}`, "POST");
      if (read) return { name: "api.ticks.get", run: () => ticksRoute(request, group, "get") };
      if (method === "PUT") return { name: "api.ticks.put", run: () => ticksRoute(request, group, "put") };
      return notAllowed("api.ticks", "GET, PUT");
    }
    const mine = /^\/api\/g\/([^/]+)\/my-tabs$/.exec(path);
    if (mine) {
      if (!options.ticks || !memberTabs) return { name: "notfound", run: () => json({ error: "not found" }, 404) };
      const group = mine[1]!;
      return read ? { name: "api.mytabs.get", run: () => myTabs(request, group) } : notAllowed("api.mytabs", "GET");
    }
    const invites = /^\/api\/g\/([^/]+)\/my-invites(?:\/(decline|join))?$/.exec(path);
    if (invites) {
      if (!options.ticks || !memberGroups) return { name: "notfound", run: () => json({ error: "not found" }, 404) };
      const group = invites[1]!;
      const sub = invites[2] as "decline" | "join" | undefined;
      if (sub) return method === "POST" ? { name: `api.myinvites.${sub}`, run: () => myInvites(request, group, sub) } : notAllowed(`api.myinvites.${sub}`, "POST");
      return read ? { name: "api.myinvites.get", run: () => myInvites(request, group, "list") } : notAllowed("api.myinvites", "GET");
    }
    const onchain = /^\/api\/g\/([^/]+)\/onchain$/.exec(path);
    if (onchain) {
      if (!options.chain) return { name: "notfound", run: () => json({ error: "not found" }, 404) };
      const group = onchain[1]!;
      return read ? { name: "api.onchain.get", run: () => onchainRoute(request, group) } : notAllowed("api.onchain", "GET");
    }
    const continued = /^\/api\/g\/([^/]+)\/continued$/.exec(path);
    if (continued) {
      const group = continued[1]!;
      return read ? { name: "api.continued.get", run: () => continuedBy(request, group) } : notAllowed("api.continued", "GET");
    }
    const events = /^\/api\/g\/([^/]+)\/events$/.exec(path);
    if (events) {
      const group = events[1]!;
      if (read) return { name: "api.events.get", run: () => listEvents(request, group) };
      if (method === "POST") return { name: "api.events.post", run: () => postEvent(request, group) };
      return notAllowed("api.events", "GET, POST");
    }
    if (path === "/" || path === "/new" || path === "/tab" || /^\/(g|join)\/[A-Za-z0-9_-]{1,64}\/?$/.test(path)) {
      return read ? { name: "static.html", run: () => serveShell() } : notAllowed("static", "GET, HEAD");
    }
    if (path === "/app.js") {
      return read ? { name: "static.js", run: () => serveBuilt(request, "dist/app.js", "text/javascript; charset=utf-8") } : notAllowed("static", "GET, HEAD");
    }
    const asset = ASSETS[path];
    if (asset) {
      return read ? { name: "static.icon", run: () => serveFile(asset.file, asset.type, "public, max-age=86400") } : notAllowed("static", "GET, HEAD");
    }
    if (path === "/favicon.ico") {
      return read
        ? { name: "static.icon", run: () => new Response(null, { status: 302, headers: { location: "/icon.svg", "cache-control": "public, max-age=86400" } }) }
        : notAllowed("static", "GET, HEAD");
    }
    // the service worker (offline shell); always re-checked, so a new one takes over at the next visit
    if (path === "/sw.js") {
      return read ? { name: "static.sw", run: () => serveFile("sw.js", "text/javascript; charset=utf-8", "no-cache") } : notAllowed("static", "GET, HEAD");
    }
    if (path === "/app.css") {
      return read ? { name: "static.css", run: () => serveBuilt(request, "app.css", "text/css; charset=utf-8") } : notAllowed("static", "GET, HEAD");
    }
    if (path === "/notify.css") {
      return read ? { name: "static.css", run: () => serveBuilt(request, "notify.css", "text/css; charset=utf-8") } : notAllowed("static", "GET, HEAD");
    }
    return { name: "notfound", run: () => json({ error: "not found" }, 404) };
  }

  return async (request: Request): Promise<Response> => {
    const started = now();
    let name = "unknown";
    let response: Response;
    try {
      const r = route(request);
      name = r.name;
      response = await r.run();
    } catch (error) {
      if (error instanceof HttpError || error instanceof ProofError) {
        response = json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
      } else if (error instanceof ChainError) {
        response = json({ error: error.message, code: error.code }, 400);
      } else if (error instanceof BrokenError) {
        response = json({ error: error.message, code: "broken" }, 409);
      } else if (error instanceof GroupTakenError) {
        response = json({ error: error.message, code: "duplicate" }, 409);
      } else if (error instanceof FullError || error instanceof TooLargeError) {
        response = json({ error: error.message, code: "full" }, 400);
      } else if (error instanceof NotFoundError) {
        response = json({ error: "not found" }, 404);
      } else if (error instanceof CreateCodeError) {
        response = json({ error: "unauthorized" }, 401);
      } else if (error instanceof HaveTabError) {
        response = json({ error: error.message, code: "have_tab", tabs: error.tabs }, 409, { "cache-control": "no-store" });
      } else if (error instanceof TabStartError) {
        const code = error.kind === "limit" ? "rate_limited" : error.kind === "used" ? "already_continued" : "not_eligible";
        response = json({ error: error.message, code }, error.kind === "limit" ? 429 : error.kind === "used" ? 409 : 403);
      } else {
        log({ route: name, error: error instanceof Error ? error.name : "unknown" });
        response = json({ error: "internal error" }, 500);
      }
    }
    // a landing page visit is only a number: no line that says when it came (and a flood of them fills no log)
    if (name !== "api.landing" || response.status !== 204) log({ method: request.method, route: name, status: response.status, ms: Math.round(now() - started) });
    return withSecurityHeaders(response);
  };
}
