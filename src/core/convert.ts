// Views in one currency: chit_balances and chit_history with in_currency on the server, "Show in" and the header on
// the dashboard. The SAME functions on both sides, so the page and the assistant always show the same total. Read-only:
// nothing here is stored. Runs in Node and in the browser (no node: imports).
//
// One entry into the view currency, the entry's own rate first. In this order:
//   (a) a rate recorded on the entry straight into the view currency (or what was charged; an automatic rate too);
//   (b) a rate the PERSON gave for this view, for the entry's currency;
//   (c) ONE hop: a rate recorded on the entry into another currency, then that currency's rate into the view currency
//       (one the person gave, else the market rate of the ENTRY'S OWN DAY): an ARS entry with its own ARS→EUR rate,
//       then EUR→CZK, rounding half to even;
//   (d) the market rate of the ENTRY'S OWN DAY for its currency, straight into the view currency.
// So a market rate never overrides a rate the entry carries, and an entry with no rate of its own is shown at the rate
// of the day it happened, never at another day's: a day whose market table is not known (yet) leaves the entry
// unconverted, and says so. Anything that would pass MAX_MINOR stays unconverted.
//
// Also here, shared the same way: the AUTOMATIC rate a new entry records (autoTarget, autoFx, autoSource, isAutoRate):
// with no rate of its own, an entry in another currency than the group's main currency records the market rate of its
// day into the main currency, its source marked ", automatic".
import { convertedView, mainCurrencyOf } from "./ledger.ts";
import { apportion, convertMinor, entryNet, entryNetFx, MAX_MINOR, rateOfRatio } from "./money.ts";
import type { ConvertedView, Currency, Day, DecimalString, Entry, Fx, MemberId, Minor, Net, State } from "./types.ts";

/** Rates for one view: units of the view currency for ONE unit of `from`, with where they came from. `market: true`
 * marks one filled in from a market table (marketRates); without it, the person gave it for this view. */
export type ViewRates = Record<Currency, { rate: DecimalString; source: string; market?: true }>;

/** A rate a view used: given, or a market rate (`market`), of one day (`day`) when it came from a day's table. */
export interface UsedRate {
  rate: DecimalString;
  source: string;
  market?: true;
  day?: Day;
}

export interface EntryIn {
  /** the entry's total in the view currency */
  total: Minor;
  net: Net;
  /** how it was converted, e.g. "ARS→EUR recorded, EUR→CZK view rate (ECB)" */
  via: string;
  /** set when the conversion chained through a recorded rate */
  through?: Currency;
  /** the view rate it used, straight from its currency (b, d) or for the hop (c); none for (a) and "already in" */
  rate?: UsedRate;
}

/** Why an entry is not in the view currency; `unknownDay`: the market table of its day is not known (yet). */
export interface NotIn {
  reason: string;
  unknownDay?: Day;
}

/** A table of market rates: units of each currency for one unit of the table's base (the server's RateTable, and the
 * dashboard's copy of /api/rates). */
export interface MarketTable {
  day: string;
  source: string;
  rates: Record<string, number>;
}

/** The market table of one calendar day, as known where the view is made (the server's store, the page's copy).
 * undefined or null: not known (yet); the entries that would need it stay unconverted. */
export type DayTables = (day: Day) => MarketTable | null | undefined;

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

/** Only a real positive number counts: zero, negative, NaN or Infinity in a table gives no rate (never a wrong one). */
function okNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

/** A table value as the exact decimal it was written as (its shortest form, "1027.75", "2.0777982e-05"): n / d. */
function exactOf(v: number): { n: bigint; d: bigint } | undefined {
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(v));
  if (!m) return undefined;
  const frac = m[2] ?? "";
  const exp = Number(m[3] ?? 0) - frac.length;
  const digits = BigInt(m[1]! + frac);
  return exp >= 0 ? { n: digits * 10n ** BigInt(exp), d: 1n } : { n: digits, d: 10n ** BigInt(-exp) };
}

/**
 * One market rate from one table: units of `to` for ONE `from`. Divided exactly (BigInt, from the two values' decimal
 * forms, no float noise), written like every stored rate: 12 significant digits at most, at most 16 decimals, rounded
 * half to even, never an exponent (money.ts rateOfRatio, checked by its rate parser). undefined when either currency is
 * missing or not a positive number, or the rate would round to 0. The server and the page use this same function.
 */
export function marketRate(table: MarketTable | null | undefined, from: Currency, to: Currency): DecimalString | undefined {
  if (!table || from === to) return undefined;
  const into = Object.hasOwn(table.rates, to) ? table.rates[to] : undefined;
  const per = Object.hasOwn(table.rates, from) ? table.rates[from] : undefined;
  if (!okNum(into) || !okNum(per)) return undefined;
  const a = exactOf(into);
  const b = exactOf(per);
  if (!a || !b) return undefined;
  try {
    // (a.n / a.d) / (b.n / b.d)
    return rateOfRatio(a.n * b.d, a.d * b.n);
  } catch {
    return undefined;
  }
}

/** One entry in `to`: already in it, or (a)-(d) above, the first that applies and fits. `market`: the day tables. */
export function entryIn(e: Entry, to: Currency, rates: ViewRates, market?: DayTables): EntryIn | NotIn {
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
  let unknown = false;
  const day = e.body.date;
  /** the market rate of the entry's own day from `from` into `to`; none (and the day noted) without that day's table */
  const marketAt = (from: Currency): UsedRate | undefined => {
    if (!market) return undefined;
    const table = market(day);
    if (!table) {
      unknown = true;
      return undefined;
    }
    const rate = marketRate(table, from, to);
    return rate ? { rate, source: `${table.source}, ${day}, view only`, market: true, day } : undefined;
  };
  const straight = (r: UsedRate): EntryIn | undefined => {
    const total = convertSafe(amount, cur, to, r.rate);
    if (total === undefined) {
      tooLarge = true;
      return undefined;
    }
    return { total, net: entryNetFx(e, { rate: r.rate }, to), via: `${cur}→${to} ${r.day ? `market rate of ${r.day}` : "view rate"} (${r.source})`, rate: r };
  };
  // (b) a rate the person gave for this view
  const direct = rates[cur];
  if (direct && !direct.market) {
    const r = straight(direct);
    if (r) return r;
  }
  // (c) the entry's own rate into another currency, then that currency's rate (given, else its day's market rate)
  for (const f of e.body.fx ?? []) {
    if (f.to === to) continue;
    const hop: UsedRate | undefined = rates[f.to] ?? marketAt(f.to);
    if (!hop) continue;
    const mid = f.charged ?? convertSafe(amount, cur, f.to, f.rate);
    const total = mid === undefined ? undefined : convertSafe(mid, f.to, to, hop.rate);
    if (total === undefined) {
      tooLarge = true;
      continue;
    }
    const how = hop.day ? `market rate of ${hop.day}` : "view rate";
    return { total, net: netAt(e, total, to), via: `${cur}→${f.to} recorded, ${f.to}→${to} ${how} (${hop.source})`, through: f.to, rate: hop };
  }
  // (d) the market rate of the entry's day, only where the entry carries no rate that leads to `to`
  const m = direct?.market ? direct : marketAt(cur);
  if (m) {
    const r = straight(m);
    if (r) return r;
  }
  if (tooLarge) return { reason: `too large in ${to} at that rate` };
  if (unknown) return { reason: `no market rate known for ${day} yet`, unknownDay: day };
  return { reason: `no rate from ${cur} to ${to} recorded or given` };
}

/** "my share" of an expense converted: its converted total apportioned by the shares, as balances do it. */
export function shareIn(e: Entry, me: MemberId, total: Minor): Minor {
  if (e.kind !== "expense") return 0;
  const i = e.body.owed.findIndex((s) => s.m === me);
  return i >= 0 && total > 0 ? apportion(total, e.body.owed.map((s) => s.amt))[i]! : 0;
}

export interface ViewIn extends ConvertedView {
  /** entries converted through one recorded hop, then a rate the person gave, grouped by route and rate */
  chained: Array<{ from: Currency; through: Currency; rate: DecimalString; source: string; entries: number }>;
  /** entries with no rate of their own into the view currency, each at the market rate of its OWN day (a view only):
   * straight from its currency, or (`through`) after the entry's own recorded rate into another currency. One row per
   * route, with the days it covers and the tables' sources. */
  daily: Array<{ from: Currency; through?: Currency; entries: number; first: Day; last: Day; sources: string[] }>;
  /** days whose market table was needed but is not known (yet), newest first: their entries are in `missing` */
  unknownDays: Day[];
}

function addInto(acc: Map<string, number>, net: Net, sign: 1 | -1): void {
  for (const [k, v] of Object.entries(net)) acc.set(k, (acc.get(k) ?? 0) + sign * v);
}

function toNet(acc: Map<string, number>): Net {
  const out: Net = {};
  for (const [k, v] of [...acc.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) if (v !== 0) out[k] = v;
  return out;
}

const codeOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Everything in `to`, each entry by entryIn's order: the ledger's convertedView with only the rates the person gave
 * ((a) and (b)), then, for each entry it left unconverted, (c) one recorded hop and (d) the market rate of its day.
 */
export function viewIn(state: State, to: Currency, rates: ViewRates, market?: DayTables): ViewIn {
  const cv = convertedView(state, to, givenOnly(rates));
  if (!cv.missing.length) return { ...cv, chained: [], daily: [], unknownDays: [] };
  const net = new Map(Object.entries(cv.net));
  const left = new Map(Object.entries(cv.unconverted).map(([c, n]) => [c, new Map(Object.entries(n))]));
  const missing: number[] = [];
  const unknownDays = new Set<Day>();
  const chained = new Map<string, ViewIn["chained"][number]>();
  const daily = new Map<string, ViewIn["daily"][number]>();
  // (b) given and (d) legacy market rates straight from the entry's currency join the ledger's `used` list
  const used = new Map(cv.used.map((u) => [u.from, { entries: u.entries, rates: new Map(u.rates.map((r) => [JSON.stringify([r.rate, r.source]), { ...r }])) }]));
  const bySeq = new Map(state.entries.map((e) => [e.seq, e]));
  for (const seq of cv.missing) {
    const e = bySeq.get(seq);
    const r: EntryIn | NotIn = e ? entryIn(e, to, rates, market) : { reason: "not found" };
    if (!e || "reason" in r || !r.rate) {
      missing.push(seq);
      if (r && "unknownDay" in r && r.unknownDay) unknownDays.add(r.unknownDay);
      continue;
    }
    const cur = e.body.currency;
    addInto(net, r.net, 1);
    // its currency may net to zero over the entries left out (the ledger then lists none): what stays still counts
    let acc = left.get(cur);
    if (!acc) left.set(cur, (acc = new Map()));
    addInto(acc, entryNet(e), -1);
    if (r.rate.day) {
      const key = JSON.stringify([cur, r.through ?? ""]);
      const d = daily.get(key);
      const source = r.rate.source.replace(/, \d{4}-\d{2}-\d{2}, view only$/, "");
      if (d) {
        d.entries++;
        if (r.rate.day < d.first) d.first = r.rate.day;
        if (r.rate.day > d.last) d.last = r.rate.day;
        if (!d.sources.includes(source)) d.sources.push(source);
      } else {
        daily.set(key, { from: cur, ...(r.through ? { through: r.through } : {}), entries: 1, first: r.rate.day, last: r.rate.day, sources: [source] });
      }
    } else if (r.through) {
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
    used: [...used.entries()].sort(([a], [b]) => codeOrder(a, b)).map(([from, u]) => ({ from, entries: u.entries, rates: [...u.rates.values()] })),
    chained: [...chained.values()],
    daily: [...daily.values()].sort((a, b) => codeOrder(a.from, b.from) || codeOrder(a.through ?? "", b.through ?? "")),
    unknownDays: [...unknownDays].sort().reverse(),
  };
}

/**
 * The days whose market table a view into `to` may need: the dates of the live entries (of `entries`) not in `to`
 * that carry no rate into it and have no rate the person gave for their currency. Newest first, so a bounded fetch
 * gets the recent days first.
 */
export function marketDays(entries: Entry[], to: Currency, rates: ViewRates = {}): Day[] {
  const days = new Set<Day>();
  for (const e of entries) {
    if (e.voided || e.body.currency === to) continue;
    if (e.body.fx?.some((f) => f.to === to)) continue;
    const given = rates[e.body.currency];
    if (given && !given.market) continue;
    days.add(e.body.date);
  }
  return [...days].sort().reverse();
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
    .sort(([a], [b]) => codeOrder(a, b))
    .map(([currency, entries]) => ({ currency, entries, even: !cv.unconverted[currency] }));
}

/**
 * One market table's rates into `to`, for a view only (never stored): one for every currency a live entry is in or
 * records a rate into, except `to` itself and any currency `given` already has a rate for (a rate the person gave
 * wins). Empty without a table or without `to` in it. The views take each entry's OWN day's table instead (DayTables);
 * this stays for callers that hold one table.
 */
export function marketRates(state: State, to: Currency, table: MarketTable | null | undefined, given: ViewRates = {}): ViewRates {
  const out: ViewRates = {};
  if (!table || !okNum(table.rates[to])) return out;
  const from = new Set<Currency>();
  for (const e of state.entries) {
    if (e.voided) continue;
    from.add(e.body.currency);
    for (const f of e.body.fx ?? []) from.add(f.to);
  }
  for (const cur of [...from].sort()) {
    if (cur === to || given[cur]) continue;
    const rate = marketRate(table, cur, to);
    if (rate) out[cur] = { rate, source: `${table.source}, ${table.day}, view only`, market: true };
  }
  return out;
}

/**
 * The view by default (none asked for) and not one entry is in `to` or converts into it: show each currency as paid,
 * not an empty total that would read as "all settled".
 */
export function nothingConverts(state: State, cv: ViewIn): boolean {
  return !cv.used.length && !cv.chained.length && !cv.daily.length && !state.entries.some((e) => !e.voided && e.body.currency === cv.currency);
}

/** "View rates: EUR→CZK 25 (ECB). The record itself is unchanged." `daily`: some entry went in at its day's market rate. */
export function viewRatesLine(to: Currency, rates: ViewRates, daily = false): string {
  const list = Object.keys(rates)
    .sort()
    .map((from) => `${from}→${to} ${rates[from]!.rate} (${rates[from]!.source})`);
  const parts: string[] = [];
  if (list.length) parts.push(`View rates (for this answer only): ${list.join(", ")}.`);
  if (daily) parts.push("An entry with no rate of its own: the market rate of its own day (view only).");
  if (!parts.length) parts.push("Only the rates recorded on the entries.");
  return `${parts.join(" ")} The record itself is unchanged.`;
}

// ---------------------------------------------------------------------------------------- the automatic rate

const AUTO_RE = /^market rate \((.+)\), (\d{4}-\d{2}-\d{2}), automatic$/;

/** A source text a person's rate may not carry: it would read as the server's automatic rate ("market rate (…), …,
 * automatic", in any letter case or spacing). */
export function reservedSource(source: string): boolean {
  return /^\s*market\s+rate\b[\s\S]*\bautomatic\W*$/i.test(source);
}

/** The source an automatic rate records: "market rate (<the table's provider>), <day>, automatic", at most 120 chars. */
export function autoSource(table: MarketTable, day: Day): string {
  const provider = /^market rate \((.+)\)$/.exec(table.source)?.[1] ?? table.source;
  const tail = `), ${day}, automatic`;
  const room = 120 - "market rate (".length - tail.length;
  return `market rate (${provider.slice(0, room).trim() || "market"}${tail}`;
}

/** A recorded rate whose source READS as an automatic one: for showing it ("market rate, 10 Dec, automatic") and for
 * what a correction keeps. Never trusted for the confirm token or the double-send guard: those know an automatic rate
 * only from the build that computed it (build.ts Built.auto). */
export function isAutoRate(f: Fx): boolean {
  return f.charged === undefined && !f.lots?.length && AUTO_RE.test(f.source);
}

/** The day an automatic rate is of ("2026-12-10"), from its source. */
export function autoRateDay(f: Fx): Day | undefined {
  return AUTO_RE.exec(f.source)?.[2];
}

/**
 * The currency an automatic rate would convert a new entry into: the group's main currency (set, or what it falls back
 * to), when the entry is in another currency, carries no rate of its own and is not imported history. undefined: no
 * automatic rate (no main currency yet, already in it, a rate of its own, or imported).
 */
export function autoTarget(state: State, body: { currency: Currency; fx?: Fx[]; imported?: string }): Currency | undefined {
  if (body.imported !== undefined || body.fx?.length) return undefined;
  const main = mainCurrencyOf(state)?.currency;
  return main !== undefined && main !== body.currency ? main : undefined;
}

/**
 * The automatic rate for an entry of `amount` in `from` dated `day`: that day's market rate into `to`, as an fx item
 * {to, rate, source} (the shape every server build reads). undefined without that day's table, when either currency is
 * missing from it, or when the rate or the converted amount could not be stored.
 */
export function autoFx(table: MarketTable | null | undefined, from: Currency, to: Currency, amount: Minor, day: Day): { fx: Fx; converted: Minor } | undefined {
  if (!table) return undefined;
  const rate = marketRate(table, from, to);
  if (!rate) return undefined;
  const converted = convertSafe(amount, from, to, rate);
  if (converted === undefined || converted < 0) return undefined;
  return { fx: { to, rate, source: autoSource(table, day) }, converted };
}
