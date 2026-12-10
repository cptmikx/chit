// Ledger views over the folded State: balances per currency, one-currency view at recorded rates, simplified
// transfers. Pure and deterministic (BigInt accumulation, fixed orderings); runs in Node 24 and browsers.
import type { Assumption, CashLot, CashLotView, ConvertedView, Currency, DecimalString, Entry, MemberId, Net, State, Transfer } from "./types.ts";
import { ChainError } from "./errors.ts";
import { convertMinor, entryNet, entryNetFx, exponentOf, MAX_MINOR, rateFrom } from "./money.ts";

const MEMBER_RE = /^m[1-9][0-9]*$/;
/** A net key: a member id, or a party of member ids joined by "+" ("m2+m3"). Captures the first member's number. */
const KEY_RE = /^m([1-9][0-9]*)(?:\+m[1-9][0-9]*)*$/;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

function fail(code: "bad_money" | "bad_shape", message: string): never {
  throw new ChainError(code, message);
}

function codeCmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Net keys in order of their (first) member's number: "m2" before "m10", a party "m2+m3" sorts as m2. Keys that are
 * not member ids or parties come last. Remaining ties (only possible for odd input such as "m2" next to "m2+m3")
 * fall back to code-unit order, so the order is total and the same everywhere.
 */
function keyCmp(a: string, b: string): number {
  const x = KEY_RE.exec(a)?.[1];
  const y = KEY_RE.exec(b)?.[1];
  if (x !== undefined && y !== undefined) {
    if (x.length !== y.length) return x.length - y.length;
    if (x !== y) return codeCmp(x, y);
  } else if (x !== y) {
    return x !== undefined ? -1 : 1;
  }
  return codeCmp(a, b);
}

function toSafe(b: bigint, what: string): number {
  if (b > MAX_SAFE_BIG || b < -MAX_SAFE_BIG) fail("bad_money", `${what} is too large to represent exactly`);
  return Number(b);
}

type Acc = Map<string, bigint>;

function addNet(acc: Acc, net: Net): void {
  for (const [m, v] of Object.entries(net)) acc.set(m, (acc.get(m) ?? 0n) + BigInt(v));
}

/** Acc -> Net: checks the sum is 0, drops zero rows, member order. */
function finish(acc: Acc, what: string): Net {
  let sum = 0n;
  const rows: Array<[string, number]> = [];
  for (const [m, v] of acc) {
    sum += v;
    if (v !== 0n) rows.push([m, toSafe(v, `${what} net of ${m}`)]);
  }
  if (sum !== 0n) fail("bad_money", `${what} balances do not sum to zero (off by ${sum})`);
  rows.sort((a, b) => keyCmp(a[0], b[0]));
  return Object.fromEntries(rows);
}

/** Per-currency nets, currencies in code order, empty ones dropped. */
function finishAll(byCur: Map<Currency, Acc>): Record<Currency, Net> {
  const out: Array<[Currency, Net]> = [];
  for (const cur of [...byCur.keys()].sort(codeCmp)) {
    const net = finish(byCur.get(cur)!, cur);
    if (Object.keys(net).length > 0) out.push([cur, net]);
  }
  return Object.fromEntries(out);
}

function live(e: Entry): boolean {
  return !e.voided;
}

function accFor(byCur: Map<Currency, Acc>, cur: Currency): Acc {
  let acc = byCur.get(cur);
  if (!acc) byCur.set(cur, (acc = new Map()));
  return acc;
}

/** Net per currency over live (not voided) entries. Every Net sums to 0; zero rows and empty currencies dropped. */
export function balances(state: State): Record<Currency, Net> {
  const byCur = new Map<Currency, Acc>();
  for (const e of state.entries) if (live(e)) addNet(accFor(byCur, e.body.currency), entryNet(e));
  return finishAll(byCur);
}

/** The group's main currency and where it comes from (mainCurrencyOf). */
export type MainCurrency =
  /** chosen: by the newest note that carries main_currency, or (note null) by the creator in the genesis */
  | { currency: Currency; how: "set"; note: Assumption | null }
  /** not set: the live imported entries are all in this one currency (an import converted into one currency is a choice) */
  | { currency: Currency; how: "imported" }
  /** not set: the currency most live entries are in (ties: the newest entry's) */
  | { currency: Currency; how: "most" };

/**
 * The currency a group's totals are shown in by default: chit_balances with no in_currency, the dashboard's "Show in"
 * and its header number. ONE function, so the server and the web app cannot drift. The choice on record
 * (state.mainCurrency: a note's, or the creator's in the genesis) when there is one; else (1) the currency of the live imported entries, when there are some and
 * they are all in one currency; else (2) the currency most live entries (expenses and payments) are in, ties to the
 * newest entry's. undefined: no note set one and nothing live is logged.
 */
export function mainCurrencyOf(state: State): MainCurrency | undefined {
  if (state.mainCurrency !== undefined) {
    const notes = state.assumptions ?? [];
    let note: Assumption | null = null;
    for (let i = notes.length - 1; i >= 0 && !note; i--) if (notes[i]!.main_currency !== undefined) note = notes[i]!;
    return { currency: state.mainCurrency, how: "set", note };
  }
  const imported = new Set<Currency>();
  const count = new Map<Currency, number>();
  let best: Currency | undefined;
  for (const e of state.entries) {
    if (!live(e)) continue;
    const c = e.body.currency;
    if (e.body.imported !== undefined) imported.add(c);
    const n = (count.get(c) ?? 0) + 1;
    count.set(c, n);
    // entries are in seq order: the last currency to reach the top count is the one whose newest entry is newest
    if (best === undefined || n >= count.get(best)!) best = c;
  }
  if (imported.size === 1) return { currency: [...imported][0]!, how: "imported" };
  return best === undefined ? undefined : { currency: best, how: "most" };
}

/** Whether the entry's amount at `rate` stays a valid amount (<= MAX_MINOR) in `to`. Never throws. */
function fitsAt(e: Entry, to: Currency, rate: DecimalString): boolean {
  const amt = e.kind === "expense" ? e.body.total : e.body.amount;
  try {
    return convertMinor(amt, e.body.currency, to, rate) <= MAX_MINOR;
  } catch {
    return false;
  }
}

/**
 * Everything in currency `to`. Per live entry, in seq order: already in `to` -> as is; an fx into `to` recorded on
 * the entry -> that fx (its `charged` when present, else its rate); else `extra[currency]` (a rate the caller
 * supplies for this view only) -> that rate, unless it would make the entry's converted total more than MAX_MINOR;
 * else the entry stays in its own currency under `unconverted`, and its seq goes to `missing`.
 */
export function convertedView(
  state: State,
  to: Currency,
  extra?: Record<Currency, { rate: DecimalString; source: string }>,
): ConvertedView {
  exponentOf(to);
  const supplied = new Map<Currency, { rate: DecimalString; source: string }>();
  if (extra !== undefined) {
    if (typeof extra !== "object" || extra === null || Array.isArray(extra)) fail("bad_shape", "extra rates must be an object");
    for (const [cur, r] of Object.entries(extra)) {
      if (typeof r !== "object" || r === null) fail("bad_shape", `extra rate for ${cur} must be {rate, source}`);
      if (typeof r.source !== "string" || r.source.length < 1 || r.source.length > 120) {
        fail("bad_shape", `extra rate for ${cur}: source must be 1..120 characters`);
      }
      convertMinor(0, cur, to, r.rate); // validates both currency codes and the rate string; converts nothing
      if (cur !== to) supplied.set(cur, { rate: r.rate, source: r.source });
    }
  }

  const net: Acc = new Map();
  const unconverted = new Map<Currency, Acc>();
  const missing: number[] = [];
  const used = new Map<Currency, { entries: number; rates: Map<string, { rate: DecimalString; source: string; entries: number }> }>();
  const note = (from: Currency, rate: DecimalString, source: string): void => {
    let u = used.get(from);
    if (!u) used.set(from, (u = { entries: 0, rates: new Map() }));
    u.entries++;
    const key = JSON.stringify([rate, source]);
    const r = u.rates.get(key);
    if (r) r.entries++;
    else u.rates.set(key, { rate, source, entries: 1 });
  };

  for (const e of state.entries) {
    if (!live(e)) continue;
    const cur = e.body.currency;
    if (cur === to) {
      addNet(net, entryNet(e));
      continue;
    }
    const fx = e.body.fx?.find((f) => f.to === to);
    const s = fx ? undefined : supplied.get(cur);
    // a recorded fx was checked by the fold (converted total <= MAX_MINOR); a supplied rate is checked here, and
    // one that would take this entry past MAX_MINOR leaves it unconverted, so a valid state never makes this throw
    const r = fx ?? (s && fitsAt(e, to, s.rate) ? s : undefined);
    if (r) {
      // a recorded fx keeps its `charged`; a supplied rate has none
      addNet(net, entryNetFx(e, fx ? { rate: fx.rate, charged: fx.charged } : { rate: r.rate }, to));
      note(cur, r.rate, r.source);
    } else {
      addNet(accFor(unconverted, cur), entryNet(e));
      missing.push(e.seq);
    }
  }

  return {
    currency: to,
    net: finish(net, to),
    unconverted: finishAll(unconverted),
    missing,
    used: [...used.keys()].sort(codeCmp).map((from) => {
      const u = used.get(from)!;
      return { from, entries: u.entries, rates: [...u.rates.values()] };
    }),
  };
}

/** seq -> cash lot, built once per state.cash array (the fold never changes an array, it makes a new one). */
const LOT_INDEX = new WeakMap<object, Map<number, CashLot>>();

function lotIndex(state: State): Map<number, CashLot> {
  const cash = state.cash ?? [];
  let idx = LOT_INDEX.get(cash);
  if (!idx) {
    idx = new Map(cash.map((c) => [c.seq, c]));
    LOT_INDEX.set(cash, idx);
  }
  return idx;
}

function liveLotIn(idx: Map<number, CashLot>, seq: number): number | null {
  let lot = idx.get(seq);
  // replaced_by always points later in the chain, so this ends; the bound only guards a hand-made state
  for (let hops = 0; lot && hops <= idx.size; hops++) {
    if (!lot.voided) return lot.seq;
    const next = lot.voided.replaced_by;
    if (next === undefined) return null; // voided outright: the cash is gone
    lot = idx.get(next);
  }
  return null;
}

/**
 * The live cash lot that a lot reference `seq` (an `fx[].lots[].seq`) now stands for: the lot itself while it is
 * live, else the end of its `voided.replaced_by` chain (a corrected lot keeps what was already drawn from it). null
 * if the chain ends in a plain void, or `seq` is not a cash event.
 */
export function liveLotSeq(state: State, seq: number): number | null {
  return liveLotIn(lotIndex(state), seq);
}

/**
 * Live (not voided) cash sources in seq order, with how much of each the live entries used: `used` sums every
 * `fx[].lots[].amt` whose seq leads to the lot (liveLotSeq: a reference to a lot that was corrected counts on the
 * correction); `remaining = amount - used`, may go negative when more was logged than the lot held. `rate` =
 * rateFrom(cost, cost_currency, amount, currency).
 */
export function cashLots(state: State): CashLotView[] {
  const idx = lotIndex(state);
  const used = new Map<number, bigint>();
  for (const e of state.entries) {
    if (!live(e)) continue;
    for (const f of e.body.fx ?? []) {
      for (const l of f.lots ?? []) {
        const at = liveLotIn(idx, l.seq);
        if (at !== null) used.set(at, (used.get(at) ?? 0n) + BigInt(l.amt));
      }
    }
  }
  return [...(state.cash ?? [])]
    .filter((lot) => !lot.voided)
    .sort((a, b) => a.seq - b.seq)
    .map((lot) => {
      const b = lot.body;
      const u = used.get(lot.seq) ?? 0n;
      return {
        seq: lot.seq,
        member: b.member,
        currency: b.currency,
        amount: b.amount,
        cost_currency: b.cost_currency,
        cost: b.cost,
        rate: rateFrom(b.cost, b.cost_currency, b.amount, b.currency),
        source: b.source,
        date: b.date,
        used: toSafe(u, `cash #${lot.seq} used`),
        remaining: toSafe(BigInt(b.amount) - u, `cash #${lot.seq} remaining`),
      };
    });
}

/**
 * Parties as one line. Each party's members' nets are summed under the key `ids.join("+")` (listed order, e.g.
 * "m2+m3"); everyone else is unchanged; zero rows dropped (a party whose members cancel out disappears). The sum is
 * unchanged. A party must be a non-empty list of different member ids, and a member may be in at most one party
 * (otherwise the merge would be ambiguous). A one-member party is just that member.
 */
export function mergeNet(net: Net, together: MemberId[][]): Net {
  if (typeof net !== "object" || net === null || Array.isArray(net)) fail("bad_shape", "net must be an object");
  if (!Array.isArray(together)) fail("bad_shape", "together must be a list of parties");
  const partyOf = new Map<string, string>();
  together.forEach((party, i) => {
    if (!Array.isArray(party) || party.length === 0) fail("bad_shape", `party ${i} must be a non-empty list of members`);
    for (const m of party) {
      if (typeof m !== "string" || !MEMBER_RE.test(m)) fail("bad_shape", `party ${i}: not a member id: ${JSON.stringify(m)}`);
      if (partyOf.has(m)) fail("bad_shape", `${m} is listed twice in the parties`);
      partyOf.set(m, party.join("+"));
    }
  });
  const acc: Acc = new Map();
  for (const [k, v] of Object.entries(net)) {
    if (typeof v !== "number" || !Number.isSafeInteger(v)) fail("bad_money", `net of ${k} must be a safe integer`);
    const key = partyOf.get(k) ?? k;
    acc.set(key, (acc.get(key) ?? 0n) + BigInt(v));
  }
  const rows: Array<[string, number]> = [];
  for (const [k, v] of acc) if (v !== 0n) rows.push([k, toSafe(v, `net of ${k}`)]);
  rows.sort((a, b) => keyCmp(a[0], b[0]));
  return Object.fromEntries(rows);
}

/**
 * Fewest-transfers greedy: repeatedly the largest debtor pays the largest creditor min(debt, credit), ties to the
 * lower member number ("m2" before "m10"; a party key "m2+m3" counts as its first member, m2). Each transfer settles
 * at least one side and the last settles two, so n non-zero keys need at most n - 1 transfers. Throws if the net
 * does not sum to 0.
 */
export function simplify(net: Net): Transfer[] {
  if (typeof net !== "object" || net === null || Array.isArray(net)) fail("bad_shape", "net must be an object");
  const people: Array<{ m: string; v: bigint }> = [];
  let sum = 0n;
  for (const [m, v] of Object.entries(net)) {
    if (typeof v !== "number" || !Number.isSafeInteger(v)) fail("bad_money", `net of ${m} must be a safe integer`);
    sum += BigInt(v);
    if (v !== 0) people.push({ m, v: BigInt(v) });
  }
  if (sum !== 0n) fail("bad_money", `net does not sum to zero (off by ${sum})`);
  people.sort((a, b) => keyCmp(a.m, b.m)); // so a strict comparison below keeps the lower member on ties

  const out: Transfer[] = [];
  for (;;) {
    let d = -1;
    let c = -1;
    for (let i = 0; i < people.length; i++) {
      const v = people[i]!.v;
      if (v < 0n && (d < 0 || v < people[d]!.v)) d = i;
      if (v > 0n && (c < 0 || v > people[c]!.v)) c = i;
    }
    if (d < 0 || c < 0) break; // sum is 0, so both are gone together
    const debtor = people[d]!;
    const creditor = people[c]!;
    const amt = -debtor.v < creditor.v ? -debtor.v : creditor.v;
    debtor.v += amt;
    creditor.v -= amt;
    out.push({ from: debtor.m, to: creditor.m, amount: Number(amt) });
  }
  return out;
}
