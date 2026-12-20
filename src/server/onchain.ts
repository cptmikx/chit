/**
 * Payments found on chain (CHAIN_LOOKUP, off by default: it makes outbound calls). Ben records "paid Ana in USDC on
 * Base" (a payment with a crypto `via`); the server then looks for that transfer on a public node of that network
 * (src/server/chainscan) and keeps what it found in `onchain_checks` (store.ts), one row per payment:
 *
 * - The amount: the payment's amount at its day's market rate (into USD for USDC; a payment already in
 *   USD is taken as it is). A transfer counts only at that amount (exact) or within the tolerance (close, "≈").
 * - With via.tx: that transaction, checked (checkTx): pending, seen, final, failed, not found, a wrong transfer (it
 *   moved nothing to the payee's address; its note says what it did move), or a wrong amount (it moved the token to
 *   the payee, but not the payment's amount: a 0.01 USDC transaction proves no 30 USD payment). No market rate for
 *   the day: found, its amount said as not checked, and nobody is told until it is.
 * - Without: a search (findTransfer) for a transfer to via.to of that amount, from 72 h before the payment to 72 h
 *   after, the payer's own listed address of that pair ranked first. Such a find may be someone else's payment of the
 *   same amount: it is said to be the payer's only when it came from one of the payer's own listed addresses of that
 *   pair (or the payer gave the transaction); else "a matching transfer".
 * - One transfer pays one payment: a transaction a row found stays reserved for that row's payment and its
 *   corrections (a correction may claim it; any other payment, even after the first is voided, may not: "taken").
 * - When: a crypto payment appended on any route is looked up at once, then at FIRST_CHECKS_MS after it; once seen,
 *   every minute for 30 minutes, then every 10, until final; not found, ever more rarely, until 72 h after the payment
 *   (not_found then stays). The machine may sleep when idle: reads (the page's GET /api/g/:g/onchain, chit_history,
 *   chit_group) look up the rows that are due first, waiting at most READ_BUDGET_MS, and a start sets every timer
 *   again. One lookup at a time per network in this process; each search keeps to the engine's request cap.
 * - Limits, counted in memory: at most GROUP_PER_HOUR lookups an hour per group, NETWORK_PER_MINUTE a minute per
 *   network (below the public nodes' own limits), QUEUE_MAX waiting per network; past one, a lookup is put off (never
 *   queued without bound) and a forced one (chit_check_payment) says so. A forced lookup never asks a node about a
 *   row that has its final answer, nor twice within FORCE_GAP_MS.
 * - The first time a lookup finds the transfer at its amount (pending, seen or final), the payee is told once
 *   (push.ts); not again for a correction of a payment they were told about.
 * - Text a node sends (errors, notes) is made one line of printable characters, at most NOTE_MAX long, before it is
 *   stored or shown.
 * - What leaves the server: the payee's address (and, for a token, its contract, mint or token account), the
 *   transaction hash or signature, and the search window (block numbers, or Solana's paging cursors), to the public node of that network (or the one CHAIN_RPC_* names). The amount is
 *   compared here and never sent. No name, nothing about the group. Never logged.
 *
 * What is found is not part of any record: nothing is signed, folded or hashed from it, and the page and the assistant
 * say it was found by the server on a public node.
 */
import { marketRate } from "../core/convert.ts";
import { convertMinor, exponentOf } from "../core/money.ts";
import { pairOf } from "../core/payto.ts";
import type { Currency, Entry, MemberId, PaymentBody, PayVia, State } from "../core/types.ts";
import { ChainScanError, checkTx, findTransfer, NETWORKS, parseUnits, shortAddress, txUrl, type ChainOptions, type NetworkName } from "./chainscan/index.ts";
import { DEFAULT_TOLERANCE, matchOf, wantedOf } from "./chainscan/common.ts";
import { money, nameOf } from "./format.ts";
import { cryptoPayments, type CryptoPayment, type OnChain } from "./payto.ts";
import type { Market } from "./rates.ts";
import { KeyedMutex, type OnchainRow, type Store } from "./store.ts";

export type { OnchainRow } from "./store.ts";

/** After a crypto payment is appended: a lookup at once, then at these times after it. */
export const FIRST_CHECKS_MS = [0, 15_000, 45_000, 120_000, 300_000, 900_000, 2_700_000];
/** Past the first checks, the wait starts here and doubles, up to LATER_MAX_MS. */
export const LATER_MS = 90 * 60_000;
export const LATER_MAX_MS = 24 * 3_600_000;
/** Seen (or pending): looked at again this often for SEEN_FAST_FOR_MS after it was found, then every SEEN_SLOW_MS. */
export const SEEN_FAST_MS = 60_000;
export const SEEN_FAST_FOR_MS = 30 * 60_000;
export const SEEN_SLOW_MS = 10 * 60_000;
/** A search covers this long before and after the payment; lookups stop this long after it (after the find, if any). */
export const WINDOW_MS = 72 * 3_600_000;
/** A read waits at most this long for the due lookups (the rest go on after it answered). */
export const READ_BUDGET_MS = 3_000;
/** chit_check_payment waits at most this long. */
export const FORCE_BUDGET_MS = 20_000;
/** A forced lookup asks a node about a row at most this often. */
export const FORCE_GAP_MS = 30_000;
/** Lookups per group per hour, per network per minute (a search is up to 30 requests: 12 a minute stays under the
 * public nodes' 100 requests per 10 s), and waiting per network; counted in this process's memory. */
export const GROUP_PER_HOUR = 60;
export const NETWORK_PER_MINUTE = 12;
export const QUEUE_MAX = 8;
/** A lookup put off by a limit waits at least this long. */
const MIN_DEFER_MS = 15_000;
/** Text from a node, at most this many characters. */
export const NOTE_MAX = 160;

/** The states that mean the transfer was found. */
export const FOUND = new Set<OnchainRow["state"]>(["pending", "seen", "final"]);
/** The states with their final answer: no more lookups, a forced one included. */
export const SETTLED = new Set<OnchainRow["state"]>(["final", "wrong_transfer", "wrong_amount", "taken", "failed"]);

/** Why a forced lookup answered from the row: its answer is final, it was looked up a moment ago, or a limit. */
export type ForcedWhy = "settled" | "recent" | "capped";
type Outcome = "looked" | "capped" | "skip";

type Timer = ReturnType<typeof setTimeout>;
type CryptoVia = Extract<PayVia, { kind: "crypto" }>;

function later(fn: () => void, ms: number): Timer {
  const t = setTimeout(fn, Math.max(0, ms));
  t.unref?.();
  return t;
}

/** `p`, or nothing more to wait for after `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let t: Timer | undefined;
  await Promise.race([p.catch(() => {}), new Promise<void>((resolve) => (t = setTimeout(resolve, Math.max(0, ms))))]);
  clearTimeout(t);
}

/** Minor units as a plain decimal in token units: 12882 at 2 decimals -> "128.82". */
function decimalOf(minor: number, exp: number): string {
  const digits = String(Math.abs(minor)).padStart(exp + 1, "0");
  return exp > 0 ? `${digits.slice(0, digits.length - exp)}.${digits.slice(digits.length - exp)}` : digits;
}

/**
 * Text from a node (an error, a note) as one line of printable characters, at most `max` long: it is stored, shown on
 * the page and read by the assistant. Line breaks and other spaces become one space; control, format (bidi, zero
 * width) and unassigned characters go.
 */
export function cleanText(v: unknown, max = NOTE_MAX): string | null {
  if (typeof v !== "string") return null;
  const one = v
    .replace(/[\s\p{Z}]+/gu, " ")
    .replace(/\p{C}/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  if (!one) return null;
  const chars = Array.from(one);
  return chars.length <= max ? one : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/** The currency a token is compared in: USDC is dollars. */
function intoOf(token: string): Currency {
  return token === "USDC" ? "USD" : token;
}

/**
 * The amount a transfer should be, in token units: the payment's amount at its day's market rate (src/server/rates.ts)
 * into USD (USDC); a payment already in that currency as it is. `why`: why it isn't known.
 */
export async function expectedAmount(market: Market | undefined, b: Pick<PaymentBody, "amount" | "currency" | "date">, token: string): Promise<{ amount: string } | { why: string }> {
  const into = intoOf(token);
  if (b.currency === into) return { amount: decimalOf(b.amount, exponentOf(into)) };
  let table = null;
  if (market) {
    try {
      table = (await market.days([b.date], 1)).get(b.date) ?? null;
    } catch {
      table = null;
    }
  }
  const rate = marketRate(table, b.currency, into);
  if (!rate) return { why: `no market rate of ${b.date} from ${b.currency} into ${into} here` };
  try {
    return { amount: decimalOf(convertMinor(b.amount, b.currency, into, rate), exponentOf(into)) };
  } catch {
    return { why: `the amount in ${into} can't be worked out` };
  }
}

/** The network's name as people read it: "Base". */
export function networkLabel(network: string): string {
  return Object.hasOwn(NETWORKS, network) ? NETWORKS[network as NetworkName].label : network;
}

/** How a transfer's amount compares with the payment's: exact, close (within the tolerance), or null (neither). */
export function compareAmount(network: string, token: string, got: string, want: string, tolerance = DEFAULT_TOLERANCE): "exact" | "close" | null {
  const t = Object.hasOwn(NETWORKS, network) ? NETWORKS[network as NetworkName].tokens[token] : undefined;
  if (!t) return null;
  const w = wantedOf(t, want, tolerance, undefined);
  const g = parseUnits(got, t.decimals);
  return w && g ? matchOf(g.raw, w, t) : null;
}

/** Two addresses of a pair the same (an EVM address in any letter case). */
function sameAddress(network: string, token: string, a: string, b: string): boolean {
  return pairOf(network, token)?.caseless ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** A transaction as rows compare it (EVM hashes in any letter case; a Solana signature as it is). */
function txKey(network: string, tx: string): string {
  return network === "solana" ? tx : tx.toLowerCase();
}

function paymentOf(state: State, seq: number): Extract<Entry, { kind: "payment" }> | undefined {
  const e = state.entries.find((x) => x.seq === seq);
  return e?.kind === "payment" ? e : undefined;
}

/**
 * Whether a found transfer is the payer's: they gave its transaction, or it came from one of their own listed
 * addresses of that pair. Else it is only "a matching transfer" (the amount and the time fit; it may be someone
 * else's).
 */
export function provenOf(row: OnchainRow, state: State): boolean {
  const e = paymentOf(state, row.seq);
  if (!e) return false;
  const via = e.body.via;
  if (via?.kind === "crypto" && via.tx && row.tx && txKey(row.network, via.tx) === txKey(row.network, row.tx)) return true;
  if (!row.from_addr) return false;
  const ways = state.members.find((m) => m.id === e.body.from)?.pay_to?.ways ?? [];
  return ways.some((w) => w.kind === "crypto" && w.network === row.network && w.token === row.token && sameAddress(row.network, row.token, w.address, row.from_addr!));
}

/** "25.00 USDC", or within the tolerance "29.40 USDC (≈ 30.00 USDC expected)". */
export function amountText(row: OnchainRow): string {
  return row.match === "close" && row.expected ? `${row.amount} ${row.token} (≈ ${row.expected} ${row.token} expected)` : `${row.amount} ${row.token}`;
}

/** The payment's own amount ("30.00 USD"). */
function paidText(state: State, seq: number): string {
  const e = paymentOf(state, seq);
  return e ? money(e.body.amount, e.body.currency) : "the payment's amount";
}

/** The payment's root: the payment a chain of corrections started from (follows `replaces`). */
function lineageOf(state: State): (seq: number) => number {
  const bySeq = new Map(state.entries.map((e) => [e.seq, e]));
  return (seq) => {
    let cur = seq;
    for (let i = 0; i < 10_000; i++) {
      const e = bySeq.get(cur);
      const r = e?.kind === "payment" ? e.body.replaces : undefined;
      if (r === undefined || !bySeq.has(r)) return cur;
      cur = r;
    }
    return cur;
  };
}

/** "2 min ago", "3 h ago": when a lookup last ran. */
export function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/**
 * The assistant's words for a row, after "on chain: " (format.ts entryLine), with the full link:
 * "seen on Base, not final (2 confirmations): 128.82 USDC from 0x9f3a…1c12 · https://basescan.org/tx/0x…".
 */
export function chainText(row: OnchainRow, state: State, nowMs: number): string {
  const net = networkLabel(row.network);
  const link = row.url ? ` · ${row.url}` : "";
  const note = cleanText(row.note);
  const p = paymentOf(state, row.seq);
  const payer = p ? nameOf(state, p.body.from) : "the payer";
  const payee = p ? nameOf(state, p.body.to) : "the payee";
  const what = row.amount ? `: ${amountText(row)}${row.from_addr ? ` from ${shortAddress(row.from_addr)}` : ""}` : "";
  const unchecked = row.match === "unchecked" ? ` (${note ?? "the amount isn't checked"})` : "";
  // found by amount and time only: say so, it may be someone else's payment of the same amount
  const lead = FOUND.has(row.state) && !provenOf(row, state) ? `a matching transfer (not proven to be ${payer}'s), ` : "";
  const conf = row.confirmations !== null ? ` (${row.confirmations} confirmation${row.confirmations === 1 ? "" : "s"})` : "";
  switch (row.state) {
    case "final":
      return `${lead}final on ${net}${what}${unchecked}${link}`;
    case "seen":
      return `${lead}seen on ${net}, not final${conf}${what}${unchecked}${link}`;
    case "pending":
      return `${lead}pending on ${net}: not in a block yet${what}${unchecked}${link}`;
    case "looking":
      return `looking on ${net}…`;
    case "not_found": {
      const looked = row.checked_at !== null ? ` (looked ${agoText(nowMs - row.checked_at)})` : "";
      const more = row.next_at === null ? `not found on ${net}${looked}` : `not found on ${net} yet${looked}`;
      return `${more}${note ? `: ${note}` : ""}${link}`;
    }
    case "wrong_transfer":
      return `that transaction moved no ${row.token} to ${payee}'s address${note ? `: ${note}` : ""}${link}`;
    case "wrong_amount":
      return `that transaction moved ${row.amount ?? "another amount of"} ${row.token} to ${payee}'s address; the payment is ${paidText(state, row.seq)}${row.expected ? ` (≈ ${row.expected} ${row.token})` : ""}${link}`;
    case "taken":
      return `that transaction is ${note ?? "already matched to another payment"}${link}`;
    case "failed":
      return `failed on ${net}${note ? `: ${note}` : ""}${link}`;
  }
}

/** A row as the page reads it (GET /api/g/:g/onchain): what was found, nothing about the schedule. `proven`: the
 * transfer is the payer's (their transaction, or from one of their listed addresses), not only a matching one. */
export function rowView(row: OnchainRow, state: State): Record<string, unknown> {
  const note = cleanText(row.note);
  return {
    seq: row.seq,
    state: row.state,
    network: row.network,
    token: row.token,
    ...(row.tx ? { tx: row.tx } : {}),
    ...(row.url ? { url: row.url } : {}),
    ...(row.expected ? { expected: row.expected } : {}),
    ...(row.amount ? { amount: row.amount } : {}),
    ...(row.from_addr ? { from: row.from_addr } : {}),
    ...(row.at ? { at: row.at } : {}),
    ...(row.confirmations !== null ? { confirmations: row.confirmations } : {}),
    ...(row.match ? { match: row.match } : {}),
    ...(note ? { note } : {}),
    ...(row.checked_at !== null ? { checked_at: new Date(row.checked_at).toISOString() } : {}),
    paid_at: new Date(row.paid_at).toISOString(),
    done: row.next_at === null,
    proven: FOUND.has(row.state) && provenOf(row, state),
  };
}

/**
 * The push message to the payee the first time the transfer is found at its amount: "Ben's payment is on Base" when
 * it is the payer's (provenOf), else "A matching transfer is on Base" with where it came from and "check it's Ben's".
 */
export function foundMessage(row: OnchainRow, state: State): { title: string; body: string } | null {
  if (!FOUND.has(row.state) || row.match === "unchecked") return null;
  const e = paymentOf(state, row.seq);
  if (!e || e.voided) return null; // voided or corrected before the message went: nothing to say
  const net = networkLabel(row.network);
  const payer = nameOf(state, e.body.from);
  const what = row.amount ? amountText(row) : `A ${row.token} transfer`;
  const when = row.state === "final" ? "final" : row.state === "pending" ? "not in a block yet" : "not final yet";
  if (provenOf(row, state)) return { title: `${payer}'s payment is on ${net}`, body: `${what} to your address · ${when}` };
  const from = row.from_addr ? ` from ${shortAddress(row.from_addr)}` : "";
  return { title: `A matching transfer is on ${net}`, body: `${what} to your address${from} · ${when} · check it's ${payer}'s` };
}

export interface ChainLookupOptions {
  store: Store;
  /** the server's market rates: the amount a search looks for, at the payment day's rate */
  market?: Market;
  /** the engine's options: CHAIN_RPC_* endpoints; tests pass a fake fetch and short timeouts */
  chain?: ChainOptions;
  now?: () => number;
  log?: (line: Record<string, string | number | boolean>) => void;
  /** tests: the first checks' times and the seen interval */
  firstChecksMs?: number[];
  seenFastMs?: number;
  /** the limits (tests set them low) */
  groupPerHour?: number;
  networkPerMinute?: number;
  queueMax?: number;
}

/** The chain lookups of one server process (CHAIN_LOOKUP on). */
export class ChainLookups {
  private readonly store: Store;
  private readonly market: Market | undefined;
  private readonly chain: ChainOptions;
  private readonly now: () => number;
  private readonly log: (line: Record<string, string | number | boolean>) => void;
  private readonly firstChecks: number[];
  private readonly seenFast: number;
  private readonly timers = new Map<string, Timer>();
  /** lookups under way, by group and seq: a second ask waits for the same one */
  private readonly running = new Map<string, Promise<Outcome>>();
  private readonly groupPerHour: number;
  private readonly networkPerMinute: number;
  private readonly queueMax: number;
  /** when lookups asked a node, per group (the last hour) and per network (the last minute) */
  private readonly groupLooks = new Map<string, number[]>();
  private readonly netLooks = new Map<string, number[]>();
  /** lookups waiting for their network's lane */
  private readonly waiting = new Map<string, number>();
  /** one lookup at a time per network (the public nodes' limits are per IP) */
  private readonly lanes = new KeyedMutex();
  private readonly work = new Set<Promise<unknown>>();
  private readonly stop = new AbortController();
  private closed = false;
  /** told the first time a payment's transfer is found (push.ts chainFound): the payee's member id */
  onFound: ((group: string, seq: number, payee: MemberId) => void) | undefined;

  constructor(o: ChainLookupOptions) {
    this.store = o.store;
    this.market = o.market;
    this.chain = o.chain ?? {};
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.firstChecks = o.firstChecksMs?.length ? o.firstChecksMs : FIRST_CHECKS_MS;
    this.seenFast = o.seenFastMs ?? SEEN_FAST_MS;
    this.groupPerHour = o.groupPerHour ?? GROUP_PER_HOUR;
    this.networkPerMinute = o.networkPerMinute ?? NETWORK_PER_MINUTE;
    this.queueMax = o.queueMax ?? QUEUE_MAX;
    o.store.onAppend((a) => this.noted(a.group, a.events));
  }

  /** On boot: every lookup still to come gets its timer again (a past one runs now). */
  start(): void {
    for (const r of this.store.onchainScheduled()) this.schedule(r.group_id, r.seq, r.next_at!);
  }

  /** Stops every timer and lookup; waits at most `ms` for those under way. */
  async close(ms = 2000): Promise<void> {
    this.closed = true;
    this.stop.abort();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    await within(Promise.allSettled([...this.work]), ms);
  }

  /** Every lookup under way done (tests). */
  async idle(): Promise<void> {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  /** The group's rows as stored (no lookup). */
  rows(group: string): OnchainRow[] {
    return this.store.onchainRows(group);
  }

  /**
   * For a read: rows made for the group's live crypto payments of the last WINDOW_MS that have none (a server that got
   * the switch later), the due lookups run, waiting at most `budgetMs`; then the rows as they are.
   */
  async refresh(group: string, budgetMs = READ_BUDGET_MS): Promise<OnchainRow[]> {
    if (this.closed) return this.store.onchainRows(group);
    let state: State;
    try {
      state = await this.store.state(group);
    } catch {
      return this.store.onchainRows(group);
    }
    const now = this.now();
    const have = new Set(this.store.onchainRows(group).map((r) => r.seq));
    for (const p of cryptoPayments(group, state)) if (!have.has(p.seq) && now - Date.parse(p.ts) < WINDOW_MS) this.ensure(p);
    const due: OnchainRow[] = [];
    for (const r of this.store.onchainRows(group)) {
      if (r.next_at === null) continue;
      if (!liveCrypto(state, r.seq)) this.halt(r); // voided or corrected since: no lookup needed to know that
      else if (r.next_at <= now) due.push(r);
    }
    if (due.length) await within(Promise.all(due.map((r) => this.run(group, r.seq, false))), budgetMs);
    return this.store.onchainRows(group);
  }

  /** The page's read (GET /api/g/:g/onchain): the rows after a refresh, as rowView makes them. */
  async view(group: string, budgetMs = READ_BUDGET_MS): Promise<Array<Record<string, unknown>>> {
    const rows = await this.refresh(group, budgetMs);
    let state: State;
    try {
      state = await this.store.state(group);
    } catch {
      return [];
    }
    return rows.map((r) => rowView(r, state));
  }

  /** What the assistant's read shows on payment lines: the rows after a refresh (within the read budget). */
  async onChainFor(group: string, state: State, budgetMs = READ_BUDGET_MS): Promise<{ text: OnChain; rows: Map<number, OnchainRow> }> {
    const rows = new Map((await this.refresh(group, budgetMs)).map((r) => [r.seq, r]));
    const now = this.now();
    return { text: (seq) => (rows.has(seq) ? chainText(rows.get(seq)!, state, now) : undefined), rows };
  }

  /**
   * A lookup now, for one live crypto payment (chit_check_payment), waiting at most `budgetMs`. Answered from the row,
   * without asking a node, when its answer is final, when it was looked up within FORCE_GAP_MS, or past a limit
   * (`why`). null: no such payment.
   */
  async checkNow(group: string, seq: number, budgetMs = FORCE_BUDGET_MS): Promise<{ row: OnchainRow; looked: boolean; why?: ForcedWhy } | null> {
    if (this.closed) return null;
    const state = await this.store.state(group);
    const p = cryptoPayments(group, state).find((x) => x.seq === seq);
    if (!p) return null;
    this.ensure(p);
    const row = this.store.onchainRow(group, seq);
    if (!row) return null;
    if (SETTLED.has(row.state)) return { row, looked: false, why: "settled" };
    if (row.checked_at !== null && this.now() - row.checked_at < FORCE_GAP_MS) return { row, looked: false, why: "recent" };
    const out: { o: Outcome } = { o: "looked" };
    await within(
      this.run(group, seq, true).then((o) => {
        out.o = o;
      }),
      budgetMs,
    );
    const after = this.store.onchainRow(group, seq) ?? row;
    return out.o === "capped" ? { row: after, looked: false, why: "capped" } : { row: after, looked: true };
  }

  // ---------------------------------------------------------------- scheduling

  /** The append hook, inside the write: memory and a timer only; the row is made after the write returned. */
  private noted(group: string, events: Array<{ type: string; seq: number; body: unknown }>): void {
    if (this.closed) return;
    const seqs = events.filter((e) => e.type === "payment" && (e.body as PaymentBody).via?.kind === "crypto").map((e) => e.seq);
    if (!seqs.length) return;
    later(() => {
      for (const seq of seqs) this.track(this.begin(group, seq));
    }, 0);
  }

  private async begin(group: string, seq: number): Promise<void> {
    if (this.closed) return;
    let state: State;
    try {
      state = await this.store.state(group);
    } catch {
      return;
    }
    const p = cryptoPayments(group, state).find((x) => x.seq === seq);
    if (!p) return;
    this.ensure(p);
    await this.run(group, seq, false);
  }

  /** The payment's row, made (to look up now) when it has none. */
  private ensure(p: CryptoPayment): void {
    const now = this.now();
    const made = this.store.addOnchain({
      group_id: p.group,
      seq: p.seq,
      network: p.via.network,
      token: p.via.token,
      to_addr: p.via.to,
      tx: p.via.tx ?? null,
      state: "looking",
      expected: null,
      amount: null,
      from_addr: null,
      at: null,
      confirmations: null,
      url: p.via.tx && Object.hasOwn(NETWORKS, p.via.network) ? txUrl(p.via.network as NetworkName, p.via.tx) : null,
      match: null,
      note: null,
      paid_at: Date.parse(p.ts),
      created_at: now,
      found_at: null,
      checked_at: null,
      next_at: now,
      tries: 0,
      notified: 0,
    });
    if (made) this.schedule(p.group, p.seq, now);
  }

  /** No more lookups for this row (its payment was voided or corrected). */
  private halt(r: OnchainRow): void {
    const key = `${r.group_id}:${r.seq}`;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.store.putOnchain({ ...r, next_at: null });
  }

  private schedule(group: string, seq: number, at: number): void {
    if (this.closed) return;
    const key = `${group}:${seq}`;
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      later(() => {
        this.timers.delete(key);
        this.track(this.run(group, seq, false));
      }, at - this.now()),
    );
  }

  private track(p: Promise<unknown>): void {
    const done = p.catch(() => {}).finally(() => this.work.delete(done));
    this.work.add(done);
  }

  /** One lookup of a row (shared by whoever asks while it runs), in its network's lane; past a limit, put off. */
  private run(group: string, seq: number, force: boolean): Promise<Outcome> {
    const key = `${group}:${seq}`;
    const under = this.running.get(key);
    if (under) return under;
    const row = this.store.onchainRow(group, seq);
    if (!row) return Promise.resolve("skip");
    const net = row.network;
    const cap = this.capOf(group, net, true);
    if (cap) {
      if (!force) this.defer(row, cap);
      return Promise.resolve("capped");
    }
    this.waiting.set(net, (this.waiting.get(net) ?? 0) + 1);
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      const w = (this.waiting.get(net) ?? 1) - 1;
      if (w > 0) this.waiting.set(net, w);
      else this.waiting.delete(net);
    };
    const p: Promise<Outcome> = this.lanes
      .run(net, () => {
        leave();
        return this.lookup(group, seq, force);
      })
      .catch((error: unknown): Outcome => {
        this.log({ route: "onchain", error: error instanceof Error ? error.name : "unknown" });
        return "skip";
      })
      .finally(() => {
        leave();
        this.running.delete(key);
      });
    this.running.set(key, p);
    this.track(p);
    return p;
  }

  /** The limit a lookup of this group on this network is past now (and how long until it frees), or null. */
  private capOf(group: string, network: string, queue: boolean): { why: "group" | "network" | "queue"; waitMs: number } | null {
    const now = this.now();
    const g = recent(this.groupLooks, group, now - 3_600_000);
    if (g.length >= this.groupPerHour) return { why: "group", waitMs: g[0]! + 3_600_000 - now };
    const n = recent(this.netLooks, network, now - 60_000);
    if (n.length >= this.networkPerMinute) return { why: "network", waitMs: n[0]! + 60_000 - now };
    if (queue && (this.waiting.get(network) ?? 0) >= this.queueMax) return { why: "queue", waitMs: 30_000 };
    return null;
  }

  /** A lookup that asks a node, counted against the limits. */
  private counted(group: string, network: string): void {
    const now = this.now();
    if (this.groupLooks.size > 1000) for (const k of [...this.groupLooks.keys()]) recent(this.groupLooks, k, now - 3_600_000);
    for (const [map, key] of [
      [this.groupLooks, group],
      [this.netLooks, network],
    ] as const) {
      const list = map.get(key) ?? [];
      list.push(now);
      map.set(key, list);
    }
  }

  /** A scheduled or read's lookup past a limit: its row waits until the limit frees (at least MIN_DEFER_MS). */
  private defer(row: OnchainRow, cap: { why: string; waitMs: number }): void {
    if (row.next_at === null) return;
    const at = this.now() + Math.max(cap.waitMs, MIN_DEFER_MS);
    if (row.next_at >= at) return;
    this.store.putOnchain({ ...row, next_at: at });
    this.schedule(row.group_id, row.seq, at);
    this.log({ route: "onchain", capped: cap.why });
  }

  /** When the next lookup of a row is due, after one that left it so; null: no more. */
  private nextAt(r: OnchainRow, now: number): number | null {
    if (SETTLED.has(r.state)) return null;
    if (r.state === "pending" || r.state === "seen") {
      const found = r.found_at ?? now;
      if (now > found + WINDOW_MS) return null;
      return now + (now - found < SEEN_FAST_FOR_MS ? this.seenFast : SEEN_SLOW_MS);
    }
    const first = this.firstChecks;
    let at: number;
    if (r.tries < first.length) {
      at = r.created_at + first[r.tries]!;
      // the machine slept past it: the same gap from now, not a burst of catch-up lookups
      if (at <= now) at = now + (first[r.tries]! - first[r.tries - 1]!);
    } else {
      at = now + Math.min(LATER_MAX_MS, LATER_MS * 2 ** (r.tries - first.length));
    }
    return at > r.paid_at + WINDOW_MS ? null : at;
  }

  private async lookup(group: string, seq: number, force: boolean): Promise<Outcome> {
    if (this.closed) return "skip";
    const row = this.store.onchainRow(group, seq);
    if (!row) return "skip";
    const now0 = this.now();
    // a timer and a read both asked: the first one did it
    if (!force && (row.next_at === null || row.next_at > now0)) return "skip";
    let state: State;
    try {
      state = await this.store.state(group);
    } catch {
      return "skip"; // a record that does not verify: nothing is looked up for it
    }
    const e = paymentOf(state, seq);
    const via = e?.body.via;
    if (!e || e.voided || via?.kind !== "crypto") {
      // voided, or corrected (the correction has its own row): no more lookups
      this.halt(row);
      return "skip";
    }
    const tx = via.tx ?? (row.tx && FOUND.has(row.state) ? row.tx : null);
    // a transaction the payer gave that another payment (not of this one's correction chain) found first: no node needed
    const holder = via.tx ? this.holderOf(state, row, via.tx) : null;
    let found: Partial<OnchainRow>;
    if (holder !== null) {
      found = { state: "taken", tx: via.tx!, note: `already matched to payment #${holder}`, amount: null, from_addr: null, confirmations: null, match: null };
    } else {
      // the limits again: lookups ahead of this one in the lane may have used them up
      const cap = this.capOf(group, row.network, false);
      if (cap) {
        if (!force) this.defer(row, cap);
        return "capped";
      }
      this.counted(group, row.network);
      try {
        found = tx ? await this.byTx(row, state, e, via, tx, !via.tx) : await this.bySearch(row, state, e, via);
      } catch (error) {
        if (this.closed) return "skip";
        const message = cleanText(error instanceof ChainScanError ? error.message : "the lookup failed");
        // a question the engine can't take never gets better; a node that is slow or down might
        found = error instanceof ChainScanError && error.kind === "input" ? { state: "failed", note: message } : { note: message };
      }
    }
    if (this.closed) return "skip";
    const now = this.now();
    const next: OnchainRow = { ...row, ...found, checked_at: now, tries: row.tries + 1 };
    if (FOUND.has(next.state) && next.found_at === null) next.found_at = now;
    next.next_at = this.nextAt(next, now);
    // the payee hears once: found at its amount (not unchecked), and not already told for an earlier payment of this
    // correction chain
    let tell = FOUND.has(next.state) && next.match !== "unchecked" && !next.notified;
    if (tell) {
      next.notified = 1;
      const root = lineageOf(state);
      const mine = root(seq);
      if (this.store.onchainRows(group).some((o) => o.seq !== seq && o.notified && root(o.seq) === mine)) tell = false;
    }
    this.store.putOnchain(next);
    if (next.next_at !== null) this.schedule(group, seq, next.next_at);
    if (tell) {
      try {
        this.onFound?.(group, seq, e.body.to);
      } catch {
        // a notification never fails a lookup
      }
    }
    return "looked";
  }

  /** The payment (seq) of another correction chain whose row found `tx`, or null: one transfer pays one payment. */
  private holderOf(state: State, row: OnchainRow, tx: string): number | null {
    const root = lineageOf(state);
    const mine = root(row.seq);
    const key = txKey(row.network, tx);
    const others = this.store.onchainRows(row.group_id).filter((o) => o.seq !== row.seq && o.tx && FOUND.has(o.state) && txKey(o.network, o.tx) === key && root(o.seq) !== mine);
    if (!others.length) return null;
    // named by the payment that still counts, else the newest of that chain
    return (others.find((o) => liveCrypto(state, o.seq)) ?? others.reduce((a, b) => (b.seq > a.seq ? b : a))).seq;
  }

  /** The transactions other correction chains of the group found (voided and replaced payments' too). */
  private reserved(state: State, row: OnchainRow): Set<string> {
    const root = lineageOf(state);
    const mine = root(row.seq);
    return new Set(
      this.store
        .onchainRows(row.group_id)
        .filter((o) => o.seq !== row.seq && o.tx && FOUND.has(o.state) && root(o.seq) !== mine)
        .map((o) => txKey(o.network, o.tx!)),
    );
  }

  /**
   * One transaction: the payment's own via.tx, or one a search matched earlier (`matched`: a search's, so a lost one
   * goes back to searching). Found only at the payment's amount (exact, or close: within the tolerance); another
   * amount is wrong_amount; no market rate for the day: found, the amount unchecked.
   */
  private async byTx(row: OnchainRow, state: State, e: Extract<Entry, { kind: "payment" }>, via: CryptoVia, tx: string, matched: boolean): Promise<Partial<OnchainRow>> {
    const r = await checkTx({ network: via.network, token: via.token, to: via.to, tx }, this.options());
    const note = cleanText(r.note ?? r.error);
    if (matched && (r.state === "not_found" || r.state === "wrong_transfer")) {
      return { state: "not_found", tx: null, url: null, amount: null, from_addr: null, at: null, confirmations: null, match: null, note };
    }
    const out: Partial<OnchainRow> = {
      state: r.state,
      tx: r.tx,
      url: r.url,
      amount: r.amount ?? null,
      from_addr: r.from ?? null,
      at: r.at ?? null,
      confirmations: r.confirmations ?? null,
      note,
      match: null,
    };
    if (!FOUND.has(r.state) || !r.amount) return out;
    const want = await expectedAmount(this.market, e.body, via.token);
    if ("why" in want) return { ...out, expected: null, match: "unchecked", note: cleanText(`the amount isn't checked: ${want.why}`) };
    const match = compareAmount(via.network, via.token, r.amount, want.amount, this.chain.tolerance ?? DEFAULT_TOLERANCE);
    if (!match) return { ...out, state: "wrong_amount", expected: want.amount, match: null, note: null };
    return { ...out, expected: want.amount, match, note: null };
  }

  /** A search for the transfer the payment says was made: its amount at the day's rate, around its time. */
  private async bySearch(row: OnchainRow, state: State, e: Extract<Entry, { kind: "payment" }>, via: CryptoVia): Promise<Partial<OnchainRow>> {
    const want = await expectedAmount(this.market, e.body, via.token);
    if ("why" in want) return { state: "not_found", expected: null, note: cleanText(`${want.why}, so the amount to look for isn't known`) };
    const payer = state.members.find((m) => m.id === e.body.from)?.pay_to?.ways.find((w) => w.kind === "crypto" && w.network === via.network && w.token === via.token);
    const paid = row.paid_at;
    const res = await findTransfer(
      {
        network: via.network,
        token: via.token,
        to: via.to,
        amount: want.amount,
        after: paid - WINDOW_MS,
        before: paid + WINDOW_MS,
        ...(payer?.kind === "crypto" ? { from: payer.address } : {}),
      },
      this.options(),
    );
    // one transfer pays one payment: a transaction another correction chain found is not this one's
    const taken = this.reserved(state, row);
    const c = res.candidates.find((x) => !taken.has(txKey(via.network, x.tx)));
    const note = cleanText(res.note ?? res.error);
    if (!c) return { state: "not_found", tx: null, url: null, amount: null, from_addr: null, at: null, confirmations: null, match: null, expected: want.amount, note };
    return {
      state: c.state,
      tx: c.tx,
      url: c.url,
      amount: c.amount,
      from_addr: c.from ?? null,
      at: c.at ?? null,
      confirmations: c.confirmations ?? null,
      match: c.match,
      expected: want.amount,
      note: null,
    };
  }

  private options(): ChainOptions {
    // the search's "now" is the server's (its tests run on a clock of their own)
    return { now: this.now, ...this.chain, signal: this.stop.signal };
  }
}

/** The times in `map[key]` after `since` (older ones dropped; an empty list leaves the map). */
function recent(map: Map<string, number[]>, key: string, since: number): number[] {
  const list = map.get(key);
  if (!list) return [];
  let i = 0;
  while (i < list.length && list[i]! <= since) i++;
  if (i) list.splice(0, i);
  if (!list.length) map.delete(key);
  return list;
}

/** Whether `seq` is a live payment with a crypto via in this state. */
function liveCrypto(state: State, seq: number): boolean {
  const e = state.entries.find((x) => x.seq === seq);
  return e?.kind === "payment" && !e.voided && e.body.via?.kind === "crypto";
}
