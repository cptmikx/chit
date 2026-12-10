// Views in one currency: chit_balances and chit_history with in_currency on the server, "Show in" and the header on
// the dashboard. The SAME functions on both sides, so the page and the assistant always show the same total. Read-only:
// nothing here is stored. Runs in Node and in the browser (no node: imports).
//
// One entry into the view currency, the entry's own rate first. In this order:
//   (a) a rate recorded on the entry straight into the view currency (or what was charged);
//   (b) a rate the PERSON gave for this view, for the entry's currency;
//   (c) ONE hop: a rate recorded on the entry into another currency, then that currency's view rate (given or market):
//       an ARS entry with its own ARS→EUR rate, then EUR→CZK, rounding half to even;
//   (d) today's MARKET rate for the entry's currency, straight into the view currency.
// So a market rate never overrides a rate the entry carries. Anything that would pass MAX_MINOR stays unconverted.
import { convertedView } from "./ledger.ts";
import { apportion, convertMinor, entryNet, entryNetFx, MAX_MINOR } from "./money.ts";
import type { ConvertedView, Currency, DecimalString, Entry, MemberId, Minor, Net, State } from "./types.ts";

/** Rates for one view: units of the view currency for ONE unit of `from`, with where they came from. `market: true`
 * marks one filled in from a market table (marketRates); without it, the person gave it for this view. */
export type ViewRates = Record<Currency, { rate: DecimalString; source: string; market?: true }>;

export interface EntryIn {
  /** the entry's total in the view currency */
  total: Minor;
  net: Net;
  /** how it was converted, e.g. "ARS→EUR recorded, EUR→CZK view rate (ECB)" */
  via: string;
  /** set when the conversion chained through a recorded rate */
  through?: Currency;
  /** the view rate it used, straight from its currency (b, d) or for the hop (c); none for (a) and "already in" */
  rate?: { rate: DecimalString; source: string; market?: true };
}

/** The rates the person gave (b): what the ledger's convertedView may apply straight to an entry. */
function givenOnly(rates: ViewRates): ViewRates {
  const out: ViewRates = {};
  for (const [cur, r] of Object.entries(rates)) if (!r.market) out[cur] = { rate: r.rate, source: r.source };
  return out;
}

function convertSafe(amount: Minor, from: Currency, to: Currency, rate: DecimalString): Minor | undefined {
  try {
    const v = convertMinor(amount, from, to, rate);
    return Math.abs(v) <= MAX_MINOR ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The entry's net with its total set to `total` in `to` (apportioned like the core does; 0 moves nothing). */
function netAt(e: Entry, total: Minor, to: Currency): Net {
  return total > 0 ? entryNetFx(e, { rate: "1", charged: total }, to) : {};
}

/** One entry in `to`: already in it, or (a)-(d) above, the first that applies and fits. */
export function entryIn(e: Entry, to: Currency, rates: ViewRates): EntryIn | { reason: string } {
  const cur = e.body.currency;
  const amount = e.kind === "expense" ? e.body.total : e.body.amount;
  if (cur === to) return { total: amount, net: entryNet(e), via: `already in ${to}` };
  // (a) the entry's own rate into `to`
  const fx = e.body.fx?.find((f) => f.to === to);
  if (fx) {
    const total = fx.charged ?? convertMinor(amount, cur, to, fx.rate);
    return { total, net: entryNetFx(e, { rate: fx.rate, ...(fx.charged !== undefined ? { charged: fx.charged } : {}) }, to), via: `${cur}→${to} recorded (${fx.source})` };
  }
  let tooLarge = false;
  const straight = (r: { rate: DecimalString; source: string; market?: true }): EntryIn | undefined => {
    const total = convertSafe(amount, cur, to, r.rate);
    if (total === undefined) {
      tooLarge = true;
      return undefined;
    }
    return { total, net: entryNetFx(e, { rate: r.rate }, to), via: `${cur}→${to} view rate (${r.source})`, rate: r };
  };
  // (b) a rate the person gave for this view
  const direct = rates[cur];
  if (direct && !direct.market) {
    const r = straight(direct);
    if (r) return r;
  }
  // (c) the entry's own rate into another currency, then that currency's view rate
  for (const f of e.body.fx ?? []) {
    const hop = rates[f.to];
    if (!hop || f.to === to) continue;
    const mid = f.charged ?? convertSafe(amount, cur, f.to, f.rate);
    const total = mid === undefined ? undefined : convertSafe(mid, f.to, to, hop.rate);
    if (total === undefined) {
      tooLarge = true;
      continue;
    }
    return { total, net: netAt(e, total, to), via: `${cur}→${f.to} recorded, ${f.to}→${to} view rate (${hop.source})`, through: f.to, rate: hop };
  }
  // (d) today's market rate, only where the entry carries no rate that leads to `to`
  if (direct?.market) {
    const r = straight(direct);
    if (r) return r;
  }
  return { reason: tooLarge ? `too large in ${to} at that rate` : `no rate from ${cur} to ${to} recorded or given` };
}

/** "my share" of an expense converted: its converted total apportioned by the shares, as balances do it. */
export function shareIn(e: Entry, me: MemberId, total: Minor): Minor {
  if (e.kind !== "expense") return 0;
  const i = e.body.owed.findIndex((s) => s.m === me);
  return i >= 0 && total > 0 ? apportion(total, e.body.owed.map((s) => s.amt))[i]! : 0;
}

export interface ViewIn extends ConvertedView {
  /** entries converted through one recorded hop, grouped by route and view rate */
  chained: Array<{ from: Currency; through: Currency; rate: DecimalString; source: string; entries: number }>;
}

function addInto(acc: Map<string, number>, net: Net, sign: 1 | -1): void {
  for (const [k, v] of Object.entries(net)) acc.set(k, (acc.get(k) ?? 0) + sign * v);
}

function toNet(acc: Map<string, number>): Net {
  const out: Net = {};
  for (const [k, v] of [...acc.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) if (v !== 0) out[k] = v;
  return out;
}

/**
 * Everything in `to`, each entry by entryIn's order: the ledger's convertedView with only the rates the person gave
 * ((a) and (b)), then, for each entry it left unconverted, (c) one recorded hop and (d) the market rate.
 */
export function viewIn(state: State, to: Currency, rates: ViewRates): ViewIn {
  const cv = convertedView(state, to, givenOnly(rates));
  if (!cv.missing.length) return { ...cv, chained: [] };
  const net = new Map(Object.entries(cv.net));
  const left = new Map(Object.entries(cv.unconverted).map(([c, n]) => [c, new Map(Object.entries(n))]));
  const missing: number[] = [];
  const chained = new Map<string, ViewIn["chained"][number]>();
  // (d) market rates straight from the entry's currency join the ledger's `used` list
  const used = new Map(cv.used.map((u) => [u.from, { entries: u.entries, rates: new Map(u.rates.map((r) => [JSON.stringify([r.rate, r.source]), { ...r }])) }]));
  const bySeq = new Map(state.entries.map((e) => [e.seq, e]));
  for (const seq of cv.missing) {
    const e = bySeq.get(seq);
    const r = e ? entryIn(e, to, rates) : { reason: "not found" };
    if (!e || "reason" in r || !r.rate) {
      missing.push(seq);
      continue;
    }
    const cur = e.body.currency;
    addInto(net, r.net, 1);
    // its currency may net to zero over the entries left out (the ledger then lists none): what stays still counts
    let acc = left.get(cur);
    if (!acc) left.set(cur, (acc = new Map()));
    addInto(acc, entryNet(e), -1);
    if (r.through) {
      const key = JSON.stringify([cur, r.through, r.rate.rate, r.rate.source]);
      const c = chained.get(key);
      if (c) c.entries++;
      else chained.set(key, { from: cur, through: r.through, rate: r.rate.rate, source: r.rate.source, entries: 1 });
    } else {
      let u = used.get(cur);
      if (!u) used.set(cur, (u = { entries: 0, rates: new Map() }));
      u.entries++;
      const key = JSON.stringify([r.rate.rate, r.rate.source]);
      const x = u.rates.get(key);
      if (x) x.entries++;
      else u.rates.set(key, { rate: r.rate.rate, source: r.rate.source, entries: 1 });
    }
  }
  const unconverted: Record<Currency, Net> = {};
  for (const [cur, acc] of left) {
    const n = toNet(acc);
    if (missing.some((s) => bySeq.get(s)?.body.currency === cur)) unconverted[cur] = n;
  }
  return {
    ...cv,
    net: toNet(net),
    unconverted,
    missing,
    used: [...used.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([from, u]) => ({ from, entries: u.entries, rates: [...u.rates.values()] })),
    chained: [...chained.values()],
  };
}

/** Every entry made it into the view currency. Only then may a view say "that is everything" in one currency: an entry
 * left out whose currency nets to zero is in `missing` but leaves no `unconverted` balance behind. */
export function allConverted(cv: ViewIn): boolean {
  return cv.missing.length === 0;
}

/** The entries left out of the view, by currency. `even`: they net to zero in their own currency (e.g. one person paid
 * an expense that was only theirs), so they leave no balance behind, yet they are still not in the converted total. */
export function notConverted(state: State, cv: ViewIn): Array<{ currency: Currency; entries: number[]; even: boolean }> {
  const curOf = new Map(state.entries.map((e) => [e.seq, e.body.currency]));
  const by = new Map<Currency, number[]>();
  for (const seq of cv.missing) {
    const cur = curOf.get(seq) ?? "?";
    by.set(cur, [...(by.get(cur) ?? []), seq]);
  }
  return [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, entries]) => ({ currency, entries, even: !cv.unconverted[currency] }));
}

/** A table of market rates: units of each currency for one unit of the table's base (the server's RateTable, and the
 * dashboard's copy of /api/rates). */
export interface MarketTable {
  day: string;
  source: string;
  rates: Record<string, number>;
}

/**
 * Today's market rates into `to`, for a view only (never stored): one for every currency a live entry is in or records
 * a rate into (so a recorded ARS→EUR rate can go on EUR→CZK), except `to` itself and any currency `given` already has a
 * rate for (a rate the person gave wins). Empty without a table or without `to` in it.
 */
export function marketRates(state: State, to: Currency, table: MarketTable | null | undefined, given: ViewRates = {}): ViewRates {
  const out: ViewRates = {};
  // only a real positive number counts: zero, negative, NaN or Infinity in a table gives no rate (never a wrong one)
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  const into = table?.rates[to];
  if (!table || !ok(into)) return out;
  const from = new Set<Currency>();
  for (const e of state.entries) {
    if (e.voided) continue;
    from.add(e.body.currency);
    for (const f of e.body.fx ?? []) from.add(f.to);
  }
  for (const cur of [...from].sort()) {
    const per = table.rates[cur];
    if (cur === to || given[cur] || !ok(per)) continue;
    const r = into / per;
    if (!ok(r)) continue;
    const text = Number(r >= 1 ? r.toFixed(4) : r.toPrecision(6)).toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
    if (/^\d+(\.\d+)?$/.test(text) && ok(Number(text))) out[cur] = { rate: text, source: `${table.source}, ${table.day}, view only`, market: true };
  }
  return out;
}

/**
 * The view by default (none asked for) and not one entry is in `to` or converts into it: show each currency as paid,
 * not an empty total that would read as "all settled".
 */
export function nothingConverts(state: State, cv: ViewIn): boolean {
  return !cv.used.length && !cv.chained.length && !state.entries.some((e) => !e.voided && e.body.currency === cv.currency);
}

/** "View rates: EUR→CZK 25 (ECB). The record itself is unchanged." */
export function viewRatesLine(to: Currency, rates: ViewRates): string {
  const list = Object.keys(rates)
    .sort()
    .map((from) => `${from}→${to} ${rates[from]!.rate} (${rates[from]!.source})`);
  return `${list.length ? `View rates (for this answer only): ${list.join(", ")}.` : "Only the rates recorded on the entries."} The record itself is unchanged.`;
}
