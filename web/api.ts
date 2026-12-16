// The REST routes in docs/DESIGN.md "Server". Every failure becomes an Error with a message a person can read.
import type { SignedEvent } from "../src/core/types.ts";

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

/**
 * ONE page of events after `after` (the server sends at most a few hundred at a time). `more` = more follow: ask
 * again from the last event's seq. Callers that want everything follow the pages (GroupData does, verifying each).
 */
export async function getEvents(group: string, viewKey: string, after: number): Promise<{ events: SignedEvent[]; head: Head | null; more: boolean }> {
  const body = await call(
    `/api/g/${encodeURIComponent(group)}/events?after=${after}`,
    { method: "GET", headers: { "x-view-key": viewKey } },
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
export async function getConfig(): Promise<{ said_by: boolean; link_reuse: boolean; main_currency: boolean; auto_rate: boolean; market: boolean; tabs: boolean; member_tabs: boolean }> {
  const off = { said_by: false, link_reuse: false, main_currency: false, auto_rate: false, market: false, tabs: false, member_tabs: false };
  try {
    const res = await fetch("/api/config", { headers: { accept: "application/json" }, cache: "no-store" });
    if (!res.ok) return off;
    const b = (await res.json()) as { said_by?: unknown; link_reuse?: unknown; main_currency?: unknown; auto_rate?: unknown; market?: unknown; tabs?: unknown; member_tabs?: unknown };
    // an older server says nothing about `market`: it may still have the latest table, so the page asks (true)
    return {
      said_by: b.said_by === true,
      link_reuse: b.link_reuse === true,
      main_currency: b.main_currency === true,
      auto_rate: b.auto_rate === true,
      market: b.market !== false,
      tabs: b.tabs === true,
      member_tabs: b.member_tabs === true,
    };
  } catch {
    return off;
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
export async function postEvent(group: string, viewKey: string, event: SignedEvent, linkProof?: string): Promise<Head | null> {
  const body = await call(
    `/api/g/${encodeURIComponent(group)}/events`,
    {
      method: "POST",
      headers: { "x-view-key": viewKey, "content-type": "application/json" },
      body: JSON.stringify(linkProof === undefined ? { event } : { event, link_proof: linkProof }),
    },
    "save the entry",
  );
  return asHead(body.head);
}

/** How this phone may create a group: the server's create key (the owner's /new#<key> link), or a one-time create
 *  code (a friend's /new#code=<code> link). */
export type CreateAuth = { key: string } | { code: string };

/** A tab a person starts with their own passkey (MEMBER_TABS): no key, no code; the server checks the passkey is in a
 * group there. 403: not, 429: a cap. */
export async function createTab(event: SignedEvent, viewKey: string): Promise<Head | null> {
  let res: Response;
  try {
    res = await fetch("/api/groups", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ event, view_key: viewKey }) });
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
  if (res.ok) return asHead(body.head);
  const msg = typeof body.error === "string" ? body.error : "";
  const code = typeof body.code === "string" ? body.code : undefined;
  // the caps' own words ("You started 3 … Try again tomorrow."), and who may start one, as the server says them
  if (res.status === 429 && code === "rate_limited" && msg) throw new ApiError(429, msg, code);
  if (res.status === 403 && code === "not_eligible") throw new ApiError(403, msg, code);
  // a fresh start from a closed tab that was started fresh already (by either of the two): nothing was made
  if (res.status === 409 && code === "already_continued") throw new ApiError(409, msg, code);
  if (res.status === 401) throw new ApiError(401, "This server doesn't let people start these yet.", "off");
  if (res.status === 400) throw new ApiError(400, `The server refused this: ${msg || "bad request"}.`, code);
  throw new ApiError(res.status, `The server had a problem (${res.status})${msg ? `: ${msg}` : ""}. Try again in a moment.`, code);
}

export async function createGroup(auth: CreateAuth, event: SignedEvent, viewKey: string): Promise<Head | null> {
  const body = await call(
    "/api/groups",
    {
      method: "POST",
      headers: { ...("code" in auth ? { "x-create-code": auth.code } : { "x-create-key": auth.key }), "content-type": "application/json" },
      body: JSON.stringify({ event, view_key: viewKey }),
    },
    "create the group",
  );
  return asHead(body.head);
}
