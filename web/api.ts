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

/** Today's market rates (units per 1 USD), for views only. null when the server has none or there is no network. */
/** What this server allows (three rollout switches). Unreachable or older server: all off. */
export async function getConfig(): Promise<{ said_by: boolean; link_reuse: boolean; main_currency: boolean }> {
  const off = { said_by: false, link_reuse: false, main_currency: false };
  try {
    const res = await fetch("/api/config", { headers: { accept: "application/json" }, cache: "no-store" });
    if (!res.ok) return off;
    const b = (await res.json()) as { said_by?: unknown; link_reuse?: unknown; main_currency?: unknown };
    return { said_by: b.said_by === true, link_reuse: b.link_reuse === true, main_currency: b.main_currency === true };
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

export async function getRates(): Promise<{ day: string; source: string; rates: Record<string, number> } | null> {
  try {
    const res = await fetch("/api/rates", { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const b = (await res.json()) as { day?: unknown; source?: unknown; rates?: unknown };
    if (typeof b.day !== "string" || typeof b.source !== "string" || typeof b.rates !== "object" || b.rates === null) return null;
    const rates: Record<string, number> = {};
    for (const [k, v] of Object.entries(b.rates as Record<string, unknown>)) if (typeof v === "number" && v > 0 && Number.isFinite(v)) rates[k] = v;
    return { day: b.day, source: b.source, rates };
  } catch {
    return null;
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
