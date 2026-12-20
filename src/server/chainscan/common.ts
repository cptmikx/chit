// What the three readers share: the result types, the error, one HTTP client (timeout, one retry, a request budget),
// exact amounts, and how a found transfer is matched against the amount asked.

import { cappedText } from "../capped.ts";
import type { Network, NetworkName, TokenInfo } from "./networks.ts";

export type TxState = "pending" | "seen" | "final" | "failed" | "not_found" | "wrong_transfer";

/** What checkTx says about one transaction. */
export interface TxCheck {
  state: TxState;
  /** the hash or signature, as the chain writes it */
  tx: string;
  /** the explorer page of the transaction (given even when it is not found, so a person can look) */
  url: string;
  /** what reached `to`, in token units ("131.20"); set for pending, seen and final when known */
  amount?: string;
  from?: string;
  to?: string;
  /** the block's time, ISO */
  at?: string;
  /** blocks on top of the transaction's block, its own included */
  confirmations?: number;
  /** one plain sentence: what a wrong transfer moved instead, why a pending one shows no amount, ... */
  note?: string;
  /** set when the node answered something that could not be read; the state is then not_found */
  error?: string;
}

/** One incoming transfer findTransfer found. */
export interface Candidate {
  tx: string;
  url: string;
  amount: string;
  from?: string;
  at?: string;
  state: "seen" | "final";
  confirmations?: number;
  /** exact: the amount asked, at Chit's precision; close: within the tolerance */
  match: "exact" | "close";
}

export interface FindResult {
  /** most likely first */
  candidates: Candidate[];
  /** true when the whole window was searched */
  complete: boolean;
  /** ISO time from which on the window was searched (its start, when complete) */
  searchedFrom: string;
  /** a plain sentence when the search fell short of the window, or found nothing to search */
  note?: string;
  /** set when the node answered something that could not be read */
  error?: string;
}

export interface ChainOptions {
  /** injected so tests run offline; the global fetch otherwise */
  fetch?: typeof fetch;
  /** an endpoint per network, overriding the keyless defaults (see endpointsFromEnv) */
  endpoints?: Partial<Record<NetworkName, string>>;
  /** per request; default 8 s */
  timeoutMs?: number;
  /** the wait before the one retry after a 429 or 5xx; default 1 s (a Retry-After up to 10 s is honoured) */
  retryDelayMs?: number;
  /** findTransfer: the most requests one call may send, retries included; default 30 */
  maxRequests?: number;
  /** findTransfer: how far from the amount asked a transfer may be and still be a candidate; default 0.03 (3 %) */
  tolerance?: number;
  /** EVM: blocks per eth_getLogs request, for an endpoint with another cap than the default one */
  logRange?: number;
  /** keep to the default endpoint's per-method limits (Solana: getTransaction 10 per 10 s) by waiting; default on
   * with the default endpoint, off with an override (its limits are its own; a 429 is still retried once) */
  pace?: boolean;
  now?: () => number;
  signal?: AbortSignal;
}

export type ChainScanErrorKind = "input" | "rate_limit" | "timeout" | "unreachable" | "refused" | "aborted";

/** A lookup that could not be done, with a message that can be shown as it is. Named apart from core's ChainError
 * (src/core/errors.ts), which is about Chit's own record. */
export class ChainScanError extends Error {
  kind: ChainScanErrorKind;
  network: NetworkName | undefined;
  constructor(kind: ChainScanErrorKind, message: string, network?: NetworkName) {
    super(message);
    this.name = "ChainScanError";
    this.kind = kind;
    this.network = network;
  }
}

/** Thrown inside a search when the request budget is spent; the search stops and says how far it got. */
export class OutOfRequests extends Error {
  constructor() {
    super("request budget spent");
    this.name = "OutOfRequests";
  }
}

export const DEFAULT_MAX_REQUESTS = 30;
export const DEFAULT_TOLERANCE = 0.03;
const DEFAULT_RETRY_MS = 1000;
/** a Retry-After longer than this is not waited for: the caller hears "try again in a minute" instead */
const MAX_RETRY_AFTER_MS = 10_000;

export function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

// ------------------------------------------------------------------------------------------------------------ HTTP

/** One lookup's connection to one network's endpoint. */
export interface Ctx {
  net: Network;
  url: string;
  fetch: typeof fetch;
  timeoutMs: number;
  retryDelayMs: number;
  signal: AbortSignal | undefined;
  /** requests this call may still send; Infinity for checkTx (it sends a fixed handful) */
  budget: { left: number };
  pace: boolean;
}

export function makeCtx(net: Network, opts: ChainOptions, maxRequests: number): Ctx {
  return {
    net,
    url: (opts.endpoints?.[net.name] ?? net.endpoint).replace(/\/+$/, ""),
    fetch: opts.fetch ?? fetch,
    timeoutMs: opts.timeoutMs ?? net.timeoutMs,
    retryDelayMs: opts.retryDelayMs ?? DEFAULT_RETRY_MS,
    signal: opts.signal,
    budget: { left: maxRequests },
    pace: opts.pace ?? opts.endpoints?.[net.name] === undefined,
  };
}

/** When each paced method was last called, per endpoint: the limits are per IP, so shared by all lookups of the
 * process. */
const recent = new Map<string, number[]>();
const PACE_WINDOW_MS = 10_000;

/** Waits until one more call of `method` stays within the endpoint's limit for it, then counts the call. */
async function pace(ctx: Ctx, method: string): Promise<void> {
  const limit = ctx.net.perTenSeconds?.[method];
  if (!ctx.pace || !limit) return;
  const key = `${ctx.url} ${method}`;
  for (;;) {
    const now = Date.now();
    const list = (recent.get(key) ?? []).filter((t) => now - t < PACE_WINDOW_MS);
    if (list.length < limit) {
      list.push(now);
      recent.set(key, list);
      return;
    }
    await sleep(PACE_WINDOW_MS - (now - list[0]!) + 50, ctx.signal);
    if (ctx.signal?.aborted) return;
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** A JSON-RPC error that means "slow down" (Base's -32011 "request limit reached", "rate limit exceeded", ...). */
function rateLimitedBody(json: unknown): boolean {
  if (!isRec(json) || !isRec(json.error)) return false;
  return json.error.code === 429 || /rate.?limit|too many requests|request limit/i.test(String(json.error.message ?? ""));
}

function retryAfterMs(res: Response, fallback: number): number {
  const h = res.headers.get("retry-after");
  const s = h !== null && /^\d+$/.test(h.trim()) ? Number(h.trim()) : NaN;
  return Number.isFinite(s) && s * 1000 <= MAX_RETRY_AFTER_MS ? Math.max(fallback, s * 1000) : fallback;
}

/** One answer of a node: the lookups ask for a few transfers at a time. */
const ANSWER_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One HTTP exchange, JSON in and out. Each attempt counts against the budget. A 429 (or a JSON-RPC "rate limit"
 * error) or a 5xx is retried once after a pause; a second one, a timeout, or no connection at all throws a
 * ChainScanError with a message that can be shown as it is. Any other status comes back for the caller to read;
 * a body that is not JSON comes back as json undefined.
 */
export async function request(ctx: Ctx, url: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const label = ctx.net.label;
  for (let attempt = 0; ; attempt++) {
    if (ctx.budget.left <= 0) throw new OutOfRequests();
    ctx.budget.left--;
    if (ctx.signal?.aborted) throw new ChainScanError("aborted", `${label}: the lookup was cancelled`, ctx.net.name);
    const timeout = AbortSignal.timeout(ctx.timeoutMs);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    let res: Response;
    let text: string;
    try {
      res = await ctx.fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        // the node this server was set to use, and no other
        redirect: "error",
      });
      text = await cappedText(res, ANSWER_MAX_BYTES);
    } catch {
      if (ctx.signal?.aborted) throw new ChainScanError("aborted", `${label}: the lookup was cancelled`, ctx.net.name);
      if (timeout.aborted) {
        const within = ctx.timeoutMs < 1000 ? `${ctx.timeoutMs} ms` : `${Math.round(ctx.timeoutMs / 100) / 10} s`;
        throw new ChainScanError("timeout", `${label}: the public node did not answer within ${within}; try again later`, ctx.net.name);
      }
      throw new ChainScanError("unreachable", `${label}: the public node could not be reached; try again later`, ctx.net.name);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const limited = res.status === 429 || rateLimitedBody(json);
    if ((limited || res.status >= 500) && attempt === 0) {
      await sleep(retryAfterMs(res, ctx.retryDelayMs), ctx.signal);
      continue;
    }
    if (limited) throw new ChainScanError("rate_limit", `${label}: the public node refused (rate limit); try again in a minute`, ctx.net.name);
    if (res.status >= 500) throw new ChainScanError("refused", `${label}: the public node is failing (HTTP ${res.status}); try again later`, ctx.net.name);
    return { status: res.status, json };
  }
}

export type RpcAnswer = { ok: true; result: unknown } | { ok: false; message: string; code?: number };

/** A JSON-RPC call. A node's error object comes back as { ok: false } (some nodes send it with HTTP 403), as does
 * an answer with neither a result nor an error; a 4xx without a JSON-RPC body throws. */
export async function rpc(ctx: Ctx, method: string, params: unknown[]): Promise<RpcAnswer> {
  if (ctx.budget.left <= 0) throw new OutOfRequests(); // before waiting for a slot that would not be used
  await pace(ctx, method);
  const { status, json } = await request(ctx, ctx.url, { jsonrpc: "2.0", id: 1, method, params });
  if (isRec(json) && isRec(json.error)) {
    // the code stays out of the message: "range too large" answers are read for the block count they name
    const code = typeof json.error.code === "number" ? json.error.code : undefined;
    return { ok: false, message: String(json.error.message ?? "error").slice(0, 300), ...(code !== undefined ? { code } : {}) };
  }
  if (status >= 400) throw new ChainScanError("refused", `${ctx.net.label}: the public node refused the request (HTTP ${status})`, ctx.net.name);
  if (isRec(json) && "result" in json) return { ok: true, result: json.result };
  return { ok: false, message: "not a JSON-RPC answer" };
}

/** The error string of a result built from an answer we could not read. */
export const unreadable = (net: Network, what: string): string => `${net.label}: the node's answer could not be read (${what})`;

// --------------------------------------------------------------------------------------------------------- amounts

const AMOUNT_RE = /^(\d{1,30})(?:\.(\d{1,30}))?$/;

/** "131.20" -> 131200000n at 6 decimals; null when it is not a plain decimal or has more decimals than the token. */
export function parseUnits(text: string, decimals: number): { raw: bigint; places: number } | null {
  const m = typeof text === "string" ? AMOUNT_RE.exec(text.trim()) : null;
  if (!m) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  return { raw: BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0"), places: frac.length };
}

/** 131200000n at 6 decimals -> "131.20": exact, trailing zeros dropped down to `minPlaces`. */
export function formatUnits(raw: bigint, decimals: number, minPlaces = 2): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const unit = 10n ** BigInt(decimals);
  let frac = (v % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  if (frac.length < minPlaces) frac = frac.padEnd(Math.min(minPlaces, decimals), "0");
  return `${neg ? "-" : ""}${v / unit}${frac ? `.${frac}` : ""}`;
}

/** A 0x hex quantity or 32-byte word to a bigint; null when it is not hex. */
export function hexBig(v: unknown): bigint | null {
  return typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null;
}

export function hexNum(v: unknown): number | null {
  const b = hexBig(v);
  return b !== null && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : null;
}

/** A raw token amount sent as a decimal string ("40601464") or a safe integer. */
export function decBig(v: unknown): bigint | null {
  if (typeof v === "string" && /^\d{1,40}$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return null;
}

// -------------------------------------------------------------------------------------------------------- matching

/** What findTransfer compares every transfer against. */
export interface Wanted {
  raw: bigint;
  /** the precision "exact" compares at: the token's (2 for USDC), or the amount's own if finer */
  places: number;
  /** the tolerance in millionths */
  tolPpm: bigint;
  from: string | undefined;
}

/** A findTransfer request, checked and normalised; times in unix seconds. */
export interface Search {
  to: string;
  after: number;
  before: number;
  want: Wanted;
  token: TokenInfo;
  maxRequests: number;
}

export function wantedOf(token: TokenInfo, amount: string, tolerance: number, from: string | undefined): Wanted | null {
  const p = parseUnits(amount, token.decimals);
  if (!p || p.raw <= 0n) return null;
  return { raw: p.raw, places: Math.max(token.exactDecimals, p.places), tolPpm: BigInt(Math.round(tolerance * 1e6)), from };
}

/** exact: the transfer rounded half up to the compared precision equals the amount; close: within the tolerance. */
export function matchOf(raw: bigint, w: Wanted, token: TokenInfo): "exact" | "close" | null {
  const unit = 10n ** BigInt(token.decimals - w.places);
  const rounded = ((raw + unit / 2n) / unit) * unit;
  if (rounded === w.raw) return "exact";
  const diff = raw > w.raw ? raw - w.raw : w.raw - raw;
  return diff * 1_000_000n <= w.raw * w.tolPpm ? "close" : null;
}

/** Most likely first: exact before close, then from the payer's own address, then nearest the amount, then newest. */
export function rank(cands: Array<Candidate & { raw: bigint }>, w: Wanted, sameAddress: (a: string, b: string) => boolean): Candidate[] {
  const dist = (c: { raw: bigint }): bigint => (c.raw > w.raw ? c.raw - w.raw : w.raw - c.raw);
  const fromHit = (c: Candidate): number => (w.from && c.from && sameAddress(c.from, w.from) ? 0 : 1);
  return [...cands]
    .sort((a, b) => {
      if (a.match !== b.match) return a.match === "exact" ? -1 : 1;
      if (fromHit(a) !== fromHit(b)) return fromHit(a) - fromHit(b);
      const d = dist(a) - dist(b);
      if (d !== 0n) return d < 0n ? -1 : 1;
      return (b.at ?? "").localeCompare(a.at ?? "");
    })
    .map(({ raw: _raw, ...c }) => c);
}

// ------------------------------------------------------------------------------------------------------ small text

/** "0x9f3a…1c12", "7xKX…gAsU": enough to recognise an address in a sentence. */
export function shortAddress(a: string): string {
  if (a.startsWith("0x")) return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
  return a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

/** 5400 -> "1.5 hours", 30 -> "minute"; for "searched only the last ...". */
export function spanText(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 90) return "minute";
  if (s < 90 * 60) return `${Math.round(s / 60)} minutes`;
  if (s < 48 * 3600) {
    const h = Math.round(s / 360) / 10;
    return `${h % 1 === 0 ? h.toFixed(0) : h} hours`;
  }
  return `${Math.round(s / 8640) / 10} days`;
}

export const iso = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString();

export type Settled<R> = { ok: true; value: R } | { ok: false; error: unknown } | undefined;

/** Runs fn over items, at most `n` at once, in order of the items; stops starting new ones once one throws (those
 * never started stay undefined). */
export async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<Array<Settled<R>>> {
  const out: Array<Settled<R>> = Array.from({ length: items.length }, () => undefined);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = { ok: true, value: await fn(items[i]!) };
      } catch (error) {
        out[i] = { ok: false, error };
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}
