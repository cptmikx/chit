// The REST routes in docs/DESIGN.md "Server". Every failure becomes an Error with a message a person can read.
import { spans } from "./ticks.ts";
import type { SignedEvent, SigWebAuthn } from "../src/core/types.ts";

export class ApiError extends Error {
  status: number;
  code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** 409 from POST events: somebody appended first; refetch and sign again. */
export class StaleError extends Error {
  constructor() {
    super("Someone added an entry while you were signing, so yours no longer fits on top. Sign again to add it.");
    this.name = "StaleError";
  }
}

/** No answer, or only a broken one: what was sent may have been saved all the same. */
export function maybeSaved(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 0 || err.status >= 500);
}

export interface Head {
  seq: number;
  hash: string;
}

type Json = Record<string, unknown>;

async function call(url: string, init: RequestInit, what: string): Promise<Json> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, cache: "no-store" });
  } catch {
    throw new ApiError(0, `Could not reach the server to ${what}. Check your connection and try again.`);
  }
  let body: Json = {};
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === "object") body = parsed as Json;
  } catch {
    // not JSON
  }
  if (res.ok) return body;
  if (res.status === 409 && body.error === "stale") throw new StaleError();
  const serverMsg = typeof body.error === "string" ? body.error : typeof body.message === "string" ? body.message : "";
  const code = typeof body.code === "string" ? body.code : undefined;
  if (res.status === 400) {
    // these say the whole thing themselves
    if (code === "full" && serverMsg) throw new ApiError(400, serverMsg, code);
    throw new ApiError(400, `The server refused this: ${serverMsg || "bad request"}.`, code);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ApiError(res.status, `The key in this link doesn't open this ${what === "create the group" ? "server" : "group"}.`, code);
  }
  if (res.status === 404) throw new ApiError(404, "There is no group at this link. Check that you opened the whole link.", code);
  if (res.status === 413) throw new ApiError(413, "That is too big for the server.", code);
  if (res.status === 429) throw new ApiError(429, "Too many requests just now. Wait a minute and try again.", code);
  throw new ApiError(res.status, `The server had a problem (${res.status})${serverMsg ? `: ${serverMsg}` : ""}. Try again in a moment.`, code);
}

function asEvents(v: unknown): SignedEvent[] {
  if (!Array.isArray(v)) throw new ApiError(500, "The server sent something that is not a list of entries.");
  return v as SignedEvent[];
}

function asHead(v: unknown): Head | null {
  if (v && typeof v === "object" && typeof (v as Head).seq === "number" && typeof (v as Head).hash === "string") {
    return { seq: (v as Head).seq, hash: (v as Head).hash };
  }
  return null;
}

/** A page that is opening says so in its first read of the record: on a device that had no copy of the group yet
 * ("new") or one that had ("seen"). With STATS_KEY the server counts it, one per day, never by whom (src/server/usage.ts). */
export type Opening = "new" | "seen";

/**
 * ONE page of events after `after` (the server sends at most a few hundred at a time). `more` = more follow: ask
 * again from the last event's seq. Callers that want everything follow the pages (GroupData does, verifying each).
 */
export async function getEvents(group: string, viewKey: string, after: number, open?: Opening): Promise<{ events: SignedEvent[]; head: Head | null; more: boolean }> {
  const body = await call(
    `/api/g/${encodeURIComponent(group)}/events?after=${after}`,
    { method: "GET", headers: { "x-view-key": viewKey, ...(open ? { "x-chit-open": open } : {}) } },
    "load the group",
  );
  return { events: asEvents(body.events), head: asHead(body.head), more: body.more === true };
}

/** Whether a closed tab was started fresh, and by which of its two people (never which tab). null: not yet, or the
 * server can't say (unreachable, or an older server). */
export async function getContinued(group: string, viewKey: string): Promise<{ by: string | null } | null> {
  try {
    const res = await fetch(`/api/g/${encodeURIComponent(group)}/continued`, { cache: "no-store", headers: { "x-view-key": viewKey } });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const by = body && typeof body === "object" ? (body as { by?: unknown }).by : undefined;
    return { by: typeof by === "string" ? by : null };
  } catch {
    return null;
  }
}

/** What this server allows (rollout switches, the automatic rate). Unreachable or older server: all off. */
export async function getConfig(): Promise<{ said_by: boolean; link_reuse: boolean; main_currency: boolean; archive: boolean; request: boolean; pay_to: boolean; chain_lookup: boolean; tick_sync: boolean; auto_rate: boolean; market: boolean; tabs: boolean; member_tabs: boolean; member_groups: boolean; reached: boolean }> {
  const off = { said_by: false, link_reuse: false, main_currency: false, archive: false, request: false, pay_to: false, chain_lookup: false, tick_sync: false, auto_rate: false, market: false, tabs: false, member_tabs: false, member_groups: false, reached: false };
  try {
    const res = await fetch("/api/config", { headers: { accept: "application/json" }, cache: "no-store" });
    if (!res.ok) return off;
    const b = (await res.json()) as { said_by?: unknown; link_reuse?: unknown; main_currency?: unknown; archive?: unknown; request?: unknown; pay_to?: unknown; chain_lookup?: unknown; tick_sync?: unknown; auto_rate?: unknown; market?: unknown; tabs?: unknown; member_tabs?: unknown; member_groups?: unknown };
    // an older server says nothing about `market`: it may still have the latest table, so the page asks (true)
    return {
      said_by: b.said_by === true,
      link_reuse: b.link_reuse === true,
      main_currency: b.main_currency === true,
      archive: b.archive === true,
      request: b.request === true,
      pay_to: b.pay_to === true,
      chain_lookup: b.chain_lookup === true,
      tick_sync: b.tick_sync === true,
      auto_rate: b.auto_rate === true,
      market: b.market !== false,
      tabs: b.tabs === true,
      member_tabs: b.member_tabs === true,
      member_groups: b.member_groups === true,
      reached: true,
    };
  } catch {
    return off;
  }
}

/** One UTC day of the usage counts (STATS_KEY; src/server/usage.ts UsageDay). */
export interface UsageDay {
  day: string;
  opens: number;
  showcase_opens: number;
  showcase_new: number;
  landing: number;
  by_key: number;
  by_code: number;
  by_member: number;
  tabs: number;
  joins: number;
  entries: number;
}

export interface Usage {
  days: UsageDay[];
  totals: { groups: number; tabs: number; members: number; entries: number };
  showcase: number;
  landing: boolean;
}

/** The usage counts, with the key from /stats#<key>. "refused": the key doesn't open them (or the server counts
 * nothing); throws when the server can't be reached or sends something else. */
export async function getUsage(key: string): Promise<Usage | "refused"> {
  const res = await fetch("/api/stats", { cache: "no-store", headers: { "x-stats-key": key } }).catch(() => null);
  if (!res) throw new ApiError(0, "Could not reach the server. Check your connection and try again.");
  if (res.status === 401 || res.status === 404) return "refused";
  const b = (await res.json().catch(() => null)) as Usage | null;
  if (res.ok && b && Array.isArray(b.days) && b.totals && typeof b.totals === "object") return b;
  throw new ApiError(res.status, `The server had a problem (${res.status}). Try again in a moment.`);
}

/** What the Chit server found on chain for a crypto payment (CHAIN_LOOKUP; src/server/onchain.ts rowView). */
export interface OnchainCheck {
  seq: number;
  state: "looking" | "pending" | "seen" | "final" | "not_found" | "wrong_transfer" | "wrong_amount" | "taken" | "failed";
  network: string;
  token: string;
  tx?: string;
  url?: string;
  expected?: string;
  amount?: string;
  from?: string;
  at?: string;
  confirmations?: number;
  match?: string;
  note?: string;
  checked_at?: string;
  paid_at: string;
  /** no more lookups to come */
  done: boolean;
  /** found, and the payer's (their transaction, or from one of their listed addresses); else only a matching transfer */
  proven?: boolean;
}

const CHECK_STATES = new Set(["looking", "pending", "seen", "final", "not_found", "wrong_transfer", "wrong_amount", "taken", "failed"]);

/** The group's chain lookups (CHAIN_LOOKUP on). null: unreachable, off, or an answer the page can't read. */
export async function getOnchain(group: string, viewKey: string): Promise<OnchainCheck[] | null> {
  try {
    const res = await fetch(`/api/g/${encodeURIComponent(group)}/onchain`, { cache: "no-store", headers: { "x-view-key": viewKey } });
    if (!res.ok) return null;
    const b = (await res.json()) as { checks?: unknown };
    if (!Array.isArray(b.checks)) return null;
    // only well-formed rows; a link only to https (it opens in a new tab)
    return b.checks.filter(
      (c): c is OnchainCheck =>
        !!c && typeof c === "object" && Number.isInteger((c as OnchainCheck).seq) && CHECK_STATES.has((c as OnchainCheck).state) && typeof (c as OnchainCheck).network === "string" && typeof (c as OnchainCheck).token === "string" &&
        ((c as OnchainCheck).url === undefined || /^https:\/\/[^\s]+$/.test(String((c as OnchainCheck).url))),
    );
  } catch {
    return null;
  }
}

/**
 * Until when a pasted connector link works, and its name, asked with the link itself (its seed goes in the
 * Authorization header, as an assistant sends it; never in a URL, never kept). null: it works in no group.
 */
export async function linkInfo(seed: string): Promise<{ expires: string; label: string } | null> {
  let res: Response;
  try {
    res = await fetch("/api/link-info", { method: "POST", headers: { authorization: `Bearer ${seed}` }, cache: "no-store" });
  } catch {
    throw new ApiError(0, "Could not reach the server to check the link. Check your connection and try again.");
  }
  if (res.status === 401) return null;
  if (!res.ok) throw new ApiError(res.status, `The server could not check the link (${res.status}). Try again in a moment.`);
  const b = (await res.json()) as { expires?: unknown; label?: unknown };
  if (typeof b.expires !== "string" || typeof b.label !== "string") throw new ApiError(500, "The server sent something unexpected about the link.");
  return { expires: b.expires, label: b.label };
}

/**
 * Market rates (units per 1 USD), for views and the automatic rate: the latest table, or (`day`) the table of that day.
 * null when the server has none (for that day: "none known"); undefined when the server could not be reached, so the
 * page can tell "no table" from "offline".
 */
export async function getRates(day?: string, signal?: AbortSignal): Promise<{ day: string; source: string; rates: Record<string, number>; final?: boolean } | null | undefined> {
  try {
    // only the day travels: no cookies, no referrer (the page's URL holds the group's view key in its #, never sent,
    // but its path names the group)
    const res = await fetch(day ? `/api/rates?day=${encodeURIComponent(day)}` : "/api/rates", {
      headers: { accept: "application/json" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      ...(signal ? { signal } : {}),
    });
    if (res.status === 404 || res.status === 400) return null;
    if (!res.ok) return undefined;
    const b = (await res.json()) as { day?: unknown; source?: unknown; rates?: unknown; checked?: unknown };
    if (typeof b.day !== "string" || typeof b.source !== "string" || typeof b.rates !== "object" || b.rates === null) return null;
    if (day && b.day !== day) return null;
    const rates: Record<string, number> = {};
    for (const [k, v] of Object.entries(b.rates as Record<string, unknown>)) if (typeof v === "number" && v > 0 && Number.isFinite(v)) rates[k] = v;
    // final: a past day the server keeps for good (corroborated); only those are kept on this phone
    return { day: b.day, source: b.source, rates, ...(typeof b.checked === "string" ? { final: true } : {}) };
  } catch {
    return undefined;
  }
}

/** A write waits at most this long for the automatic rate's table; past it the entry is signed without a rate. */
export const RATE_BUDGET_MS = 2500;

/** getRates(day) within `ms`: the table, null (the server has none for that day), undefined (offline, an error, or no
 * answer in time; the request is dropped). A write never waits on the rate source longer than this. */
export async function getRatesWithin(day: string, ms: number = RATE_BUDGET_MS): ReturnType<typeof getRates> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([getRates(day, AbortSignal.timeout(ms)), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** `linkProof`: only with a delegate that adds the person's connector link from another group of theirs. */
export async function postEvent(group: string, viewKey: string, event: SignedEvent, o: { linkProof?: string; link?: boolean } = {}): Promise<{ head: Head | null; device: LinkedDevice | null }> {
  const body = await call(
    `/api/g/${encodeURIComponent(group)}/events`,
    {
      method: "POST",
      headers: { "x-view-key": viewKey, "content-type": "application/json" },
      body: JSON.stringify({ event, ...(o.linkProof === undefined ? {} : { link_proof: o.linkProof }), ...(o.link ? { link: true } : {}) }),
    },
    "save the entry",
  );
  const head = asHead(body.head);
  // a login page or a proxy can answer 200 too: only the record's own word for it counts as saved
  if (!head || head.seq < event.seq) throw new ApiError(502, "The server's answer couldn't be read.");
  return { head, device: asDevice(body.device) };
}

/** How this phone may create a group: the server's create key (the owner's /new#<key> link), or a one-time create
 *  code (a friend's /new#code=<code> link). */
export type CreateAuth = { key: string } | { code: string };

/** A tab a person starts with their own passkey (MEMBER_TABS): no key, no code; the server checks the passkey is in a
 * group there. 403: not, 429: a cap. `once`: not if they have an open one with that friend already (HaveTabError).
 * `link`: that passkey check links this device too (TICK_SYNC), as with postEvent. */
export async function createTab(event: SignedEvent, viewKey: string, once: boolean, link = false): Promise<LinkedDevice | null> {
  let res: Response;
  try {
    res = await fetch("/api/groups", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ event, view_key: viewKey, ...(once ? { once: true } : {}), ...(link ? { link: true } : {}) }) });
  } catch {
    throw new ApiError(0, "Could not reach the server. Check your connection and try again.");
  }
  let body: Json = {};
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === "object") body = parsed as Json;
  } catch {
    // not JSON
  }
  if (res.ok) return created(body);
  const msg = typeof body.error === "string" ? body.error : "";
  const code = typeof body.code === "string" ? body.code : undefined;
  const have = res.status === 409 && code === "have_tab" ? asTabs(body.tabs) : null;
  if (have?.length) throw new HaveTabError(have);
  // the caps' own words ("You started 3 … Try again tomorrow."), and who may start one, as the server says them
  if (res.status === 429 && code === "rate_limited" && msg) throw new ApiError(429, msg, code);
  if (res.status === 403 && code === "not_eligible") throw new ApiError(403, msg, code);
  // a fresh start from a closed tab that was started fresh already (by either of the two): nothing was made
  if (res.status === 409 && code === "already_continued") throw new ApiError(409, msg, code);
  if (res.status === 401) throw new ApiError(401, "This server doesn't let people start these yet.", "off");
  if (res.status === 400) throw new ApiError(400, `The server refused this: ${msg || "bad request"}.`, code);
  throw new ApiError(res.status, `The server had a problem (${res.status})${msg ? `: ${msg}` : ""}. Try again in a moment.`, code);
}

/** A group a person starts with their own passkey (MEMBER_GROUPS): no key, no code, the same answers as createTab (403
 * not_eligible, 429 a cap, 409 duplicate when an earlier try whose answer was lost made it). The passkey check links
 * this device too (TICK_SYNC). */
export function createOwnGroup(event: SignedEvent, viewKey: string): Promise<LinkedDevice | null> {
  return createTab(event, viewKey, false, true);
}

/** The passkey that signed the group's first entry links this device too (TICK_SYNC): its token, as with postEvent. */
export async function createGroup(auth: CreateAuth, event: SignedEvent, viewKey: string): Promise<LinkedDevice | null> {
  const body = await call(
    "/api/groups",
    {
      method: "POST",
      headers: { ...("code" in auth ? { "x-create-code": auth.code } : { "x-create-key": auth.key }), "content-type": "application/json" },
      body: JSON.stringify({ event, view_key: viewKey, link: true }),
    },
    "create the group",
  );
  return created(body);
}

/** The server's yes to a new record names its head; any other 200 (a login page, a proxy) is no answer. */
function created(body: Json): LinkedDevice | null {
  if (!asHead(body.head)) throw new ApiError(502, "The server's answer couldn't be read. Try again.");
  return asDevice(body.device);
}

// ---------------------------------------------------------------- tick sync (TICK_SYNC; src/server/ticks.ts)

/** The ticks the server keeps for this member: `ticks` as web/ticks.ts writes them (null: none yet), and their rev. */
export interface SyncedTicks {
  member: string;
  ticks: string | null;
  rev: number;
  /** the Undos the server has counted already (their ids): a device drops them */
  undone: string[];
}

/** One Undo, as a save names it: the server counts it once, however often it comes. */
export interface Undone {
  id: string;
  rows: number[];
}

const asIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** 401 on a linked device: its link ended (the member left, or their passkey changed). Link again with the passkey. */
export class UnlinkedError extends Error {
  constructor() {
    super("This device's tick sync ended.");
    this.name = "UnlinkedError";
  }
}

/** 409 on a save: another device saved first; what it saved comes with it. */
export class TicksMovedError extends Error {
  ticks: string | null;
  rev: number;
  undone: string[];
  constructor(ticks: string | null, rev: number, undone: string[]) {
    super("Ticks changed on another device.");
    this.name = "TicksMovedError";
    this.ticks = ticks;
    this.rev = rev;
    this.undone = undone;
  }
}

function ticksUrl(group: string, sub = ""): string {
  return `/api/g/${encodeURIComponent(group)}/ticks${sub}`;
}

/** A one-time nonce for the passkey's proof (passkey.ts provePasskey; good for five minutes). */
export async function tickChallenge(group: string, viewKey: string): Promise<string> {
  const b = await call(ticksUrl(group, "/challenge"), { method: "POST", headers: { "x-view-key": viewKey } }, "start syncing ticks");
  if (typeof b.challenge !== "string") throw new ApiError(500, "The server sent no challenge.");
  return b.challenge;
}

/** This device, proved the person's: its own token, and the ticks kept so far. */
export type LinkedDevice = SyncedTicks & { token: string };

function asDevice(v: unknown): LinkedDevice | null {
  const b = v as Record<string, unknown> | null | undefined;
  if (!b || typeof b !== "object" || typeof b.token !== "string" || typeof b.member !== "string") return null;
  return { member: b.member, token: b.token, ticks: typeof b.ticks === "string" ? b.ticks : null, rev: typeof b.rev === "number" ? b.rev : 0, undone: asIds(b.undone) };
}

/** The passkey signed the challenge: this device gets its own token, and the ticks kept so far. */
export async function tickLink(group: string, viewKey: string, challenge: string, sig: SigWebAuthn): Promise<LinkedDevice> {
  const b = await call(
    ticksUrl(group, "/link"),
    { method: "POST", headers: { "x-view-key": viewKey, "content-type": "application/json" }, body: JSON.stringify({ challenge, sig }) },
    "link this device",
  );
  const d = asDevice(b);
  if (!d) throw new ApiError(500, "The server sent no token.");
  return d;
}

async function tickFetch(group: string, viewKey: string, token: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(ticksUrl(group), { ...init, cache: "no-store", headers: { ...(init.headers as Record<string, string> | undefined), "x-view-key": viewKey, "x-tick-token": token } });
  } catch {
    throw new ApiError(0, "Could not reach the server to sync ticks.");
  }
  let body: Record<string, unknown> = {};
  try {
    const v: unknown = await res.json();
    if (v && typeof v === "object") body = v as Record<string, unknown>;
  } catch {
    // not JSON
  }
  if (res.status === 401) throw new UnlinkedError();
  return { status: res.status, body };
}

/** The ticks kept for this device's member. */
export async function tickGet(group: string, viewKey: string, token: string): Promise<SyncedTicks> {
  const { status, body } = await tickFetch(group, viewKey, token, { method: "GET" });
  if (status !== 200 || typeof body.member !== "string") throw new ApiError(status, "Could not read the synced ticks.");
  return { member: body.member, ticks: typeof body.ticks === "string" ? body.ticks : null, rev: typeof body.rev === "number" ? body.rev : 0, undone: asIds(body.undone) };
}

/** A tab of the person this device is proved to be, as the server lists them (store.ts tabsOf). */
export interface MyTab {
  group: string;
  view_key: string;
  member: string;
  name: string;
  with: string;
  closed: boolean;
  from?: string;
}

/** A list of tabs as the server sent it. null: one of them can't be read, so it is not the whole list (nothing here may
 * be dropped for missing from it). */
function asTabs(v: unknown): MyTab[] | null {
  const ok = (t: unknown): t is MyTab => {
    const x = t as Record<string, unknown> | null;
    return !!x && typeof x === "object" && (["group", "view_key", "member", "name", "with"] as const).every((k) => typeof x[k] === "string" && x[k] !== "");
  };
  if (!Array.isArray(v) || !v.every(ok)) return null;
  return v.map((t: MyTab) => ({ group: t.group, view_key: t.view_key, member: t.member, name: t.name, with: t.with, closed: t.closed === true, ...(typeof t.from === "string" ? { from: t.from } : {}) }));
}

/** Nothing was started: the person has an open tab with that friend already, made in another browser. */
export class HaveTabError extends Error {
  tabs: MyTab[];
  constructor(tabs: MyTab[]) {
    super("You already have one with that friend.");
    this.name = "HaveTabError";
    this.tabs = tabs;
  }
}

/** Every tab of the person a device token stands for (GET /my-tabs). null: this server doesn't offer it. */
/** A group whose first entry added this person by their passkey (MEMBER_GROUPS), not joined or declined yet; no view
 * key (it comes with the join). `by`: the starter as this person knows them, from `by_group`, a group they share. */
export interface AddedInvite {
  group: string;
  name: string;
  by: string;
  by_group: string;
  member: string;
  as: string;
  head: { seq: number; hash: string; ts: string };
}

/** The groups that added the person this device proved to be (`token`, in `group`): GET /my-invites. null: no
 * answer (offline, the switch off, an older server): the caller keeps what it had. */
export async function myInvites(group: string, viewKey: string, token: string): Promise<AddedInvite[] | null> {
  let res: Response;
  try {
    res = await fetch(`/api/g/${encodeURIComponent(group)}/my-invites`, { cache: "no-store", headers: { "x-view-key": viewKey, "x-tick-token": token } });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const b = (await res.json().catch(() => null)) as { invites?: unknown } | null;
  if (!b || !Array.isArray(b.invites)) return null;
  const str = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 200;
  const head = (x: unknown) => !!x && typeof x === "object" && Number.isSafeInteger((x as { seq?: unknown }).seq) && str((x as { hash?: unknown }).hash) && str((x as { ts?: unknown }).ts);
  return b.invites.filter(
    (x): x is AddedInvite => !!x && typeof x === "object" && ["group", "name", "by", "by_group", "member", "as"].every((k) => str((x as Record<string, unknown>)[k])) && head((x as { head?: unknown }).head),
  );
}

/** The person's join for an invite that names their passkey, sent through a record this device proved theirs: the
 * group's view key once the join is in. StaleError when an entry landed first (signed again on top of it). */
export async function joinInvite(
  via: { group: string; viewKey: string; token: string },
  group: string,
  event: SignedEvent | null,
): Promise<{ view_key: string; head: { seq: number; hash: string }; device?: LinkedDevice }> {
  let res: Response;
  try {
    res = await fetch(`/api/g/${encodeURIComponent(via.group)}/my-invites/join`, {
      method: "POST",
      headers: { "x-view-key": via.viewKey, "x-tick-token": via.token, "content-type": "application/json" },
      // no event: only asks for the key of a join of this person's that landed already
      body: JSON.stringify({ group, ...(event ? { event, link: true } : {}) }),
    });
  } catch {
    throw new ApiError(0, "Could not reach the server. Check the connection and try again.");
  }
  const b = (await res.json().catch(() => ({}))) as { error?: string; code?: string; view_key?: unknown; head?: { seq: number; hash: string }; device?: LinkedDevice };
  if (res.status === 409 && b.error === "stale") throw new StaleError();
  if (!res.ok || typeof b.view_key !== "string" || !b.head) throw new ApiError(res.status, b.error ?? "The join didn't go through.", b.code);
  return { view_key: b.view_key, head: b.head, ...(b.device ? { device: b.device } : {}) };
}

/** Decline an invite: off the person's start page on every device. Whether the server took it. */
export async function declineInvite(group: string, viewKey: string, token: string, invited: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/g/${encodeURIComponent(group)}/my-invites/decline`, {
      method: "POST",
      headers: { "x-view-key": viewKey, "x-tick-token": token, "content-type": "application/json" },
      body: JSON.stringify({ group: invited }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function myTabs(group: string, viewKey: string, token: string): Promise<{ member: string; tabs: MyTab[] } | null> {
  let res: Response;
  try {
    res = await fetch(`/api/g/${encodeURIComponent(group)}/my-tabs`, { cache: "no-store", headers: { "x-view-key": viewKey, "x-tick-token": token } });
  } catch {
    throw new ApiError(0, "Could not reach the server to look for your tabs.");
  }
  if (res.status === 404) return null;
  if (res.status === 401) throw new UnlinkedError();
  if (!res.ok) throw new ApiError(res.status, "Could not look for your tabs.");
  const b = (await res.json()) as { member?: unknown; tabs?: unknown };
  const tabs = asTabs(b.tabs);
  return typeof b.member === "string" && tabs ? { member: b.member, tabs } : null;
}

/** Save this device's ticks on top of `rev`; another device saved first: TicksMovedError with what it saved. `off`: the
 * person's Undos since (nothing else un-ticks). `on`: the rows ticked since, with a save on the way
 * out: it is added to whatever the server has by then. `kept`: the server had ticks this device didn't send (and no Undo
 * took back): what it keeps. */
export async function tickPut(group: string, viewKey: string, token: string, ticks: string, rev: number, o: { off?: Undone[]; on?: number[] } = {}): Promise<{ rev: number; kept: { ticks: string; rev: number } | null }> {
  // keepalive: a save on the way out (the app closed right after a tick) still arrives
  const { status, body } = await tickFetch(group, viewKey, token, { method: "PUT", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ ticks, rev, ...(o.off?.length ? { off: o.off.map((u) => ({ id: u.id, rows: spans(u.rows) })) } : {}), ...(o.on ? { on: spans(o.on) } : {}) }) });
  if (status === 409) throw new TicksMovedError(typeof body.ticks === "string" ? body.ticks : null, typeof body.rev === "number" ? body.rev : 0, asIds(body.undone));
  if (status !== 200 || typeof body.rev !== "number") throw new ApiError(status, "Could not save the ticks.");
  const k = body.kept as { ticks?: unknown; rev?: unknown } | undefined;
  return { rev: body.rev, kept: k && typeof k.ticks === "string" && typeof k.rev === "number" ? { ticks: k.ticks, rev: k.rev } : null };
}
