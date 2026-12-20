// Money math. Amounts are integer minor units (Minor = a JS safe integer). Every product and division runs in BigInt,
// rates are decimal strings read as exact fractions, so the server and every browser get the same answer to the unit.
// No floats on amounts, no Intl, no node: imports: this file runs unchanged in Node 24 and in browsers.
import type { CashBody, Currency, DecimalString, Entry, ExpenseBody, Item, Minor, Net, PaymentBody, Share } from "./types.ts";
import { ChainError } from "./errors.ts";
import { textProblem } from "./codec.ts";
import { checkVia } from "./payto.ts";

const EXP0 = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF"]);
const EXP3 = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/**
 * Largest amount accepted anywhere (parseAmount, every amount in an event, `charged`, and amount x rate when there is
 * no `charged`): 1e11 minor units (a billion dollars in cents). Invariant: a chain has at most MAX_EVENTS events
 * (chain.ts refuses seq > MAX_EVENTS), each entry moves at most MAX_MINOR per member, per party, per lot and per
 * converted total, so every sum the views make is at most 5e4 * 1e11 = 5e15 < 2^53 (~9.007e15): balances,
 * convertedView, mergeNet and cashLots can never overflow a safe integer. Raise one only if the product stays < 2^53.
 */
export const MAX_MINOR = 100_000_000_000;
const MAX_MINOR_BIG = BigInt(MAX_MINOR);
/** Most events one chain may hold (see MAX_MINOR). */
export const MAX_EVENTS = 50_000;
/** Most rows in one entry: items, fx items, lots per fx item, paid rows, owed rows. */
const MAX_ITEMS = 100;
const MAX_FX = 8;
const MAX_LOTS = 16;
const MAX_SHARES = 50;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const RATE_MAX_CHARS = 18;
const RATE_MAX_SIG = 12;
/** "0." + 16 digits = 18 chars: the finest rate that fits RATE_MAX_CHARS. */
const RATE_MAX_DECIMALS = 16;

const CURRENCY_RE = /^[A-Z]{3}$/;
/** Canonical decimal: no sign, no exponent, no spaces, no leading zeros ("00.1"), digits on both sides of "." ("1." ".5"). */
const DECIMAL_RE = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
const MEMBER_RE = /^m[1-9][0-9]*$/;
const DAY_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;

// said_by (who was speaking, when two people share one assistant account) is optional everywhere: a body without it
// is exactly what it was before, byte for byte, so no older event changes its hash.
const EXPENSE_KEYS = ["desc", "date", "time", "end_date", "kind", "place", "tz", "currency", "total", "paid", "items", "owed", "fx", "note", "replaces", "imported", "said_by"];
// via (how it was paid, PAY_TO_WRITES) likewise: absent, a payment is what it always was
const PAYMENT_KEYS = ["from", "to", "currency", "amount", "date", "time", "fx", "note", "replaces", "imported", "said_by", "via"];
/** "HH:MM", 00:00..23:59. */
const TIME_RE = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
/** An end_date is at most this many days after date. */
const MAX_SPAN_DAYS = 366;
const FX_KEYS = ["to", "rate", "source", "as_of", "charged", "lots"];
const CASH_KEYS = ["member", "currency", "amount", "cost_currency", "cost", "source", "date", "note", "replaces", "said_by"];

function fail(code: "bad_money" | "bad_shape", message: string): never {
  throw new ChainError(code, message);
}

/** A value quoted for an error message, cut short so a huge input cannot blow up the message. */
function q(v: unknown): string {
  let s: string;
  try {
    s = typeof v === "bigint" ? `${v}n` : (JSON.stringify(v) ?? String(v));
  } catch {
    s = String(v);
  }
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

function obj(v: unknown, allowed: readonly string[], required: readonly string[], what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail("bad_shape", `${what} must be an object`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("bad_shape", `${what}: unknown key ${q(k)}`);
  for (const k of required) if (o[k] === undefined) fail("bad_shape", `${what}: missing ${k}`);
  return o;
}

/** Free text: min..max characters, none of the characters codec.BAD_TEXT_RE refuses, no leading/trailing space. */
function text(v: unknown, min: number, max: number, what: string): void {
  if (typeof v !== "string") fail("bad_shape", `${what} must be a string`);
  if (v.length < min || v.length > max) fail("bad_shape", `${what} must be ${min}..${max} characters`);
  const problem = textProblem(v);
  if (problem) fail("bad_shape", `${what} ${problem}`);
}

function memberId(v: unknown, what: string): string {
  if (typeof v !== "string" || !MEMBER_RE.test(v)) fail("bad_shape", `${what} must be a member id like "m2", got ${q(v)}`);
  return v;
}

/** An amount stored in an event: a safe integer, 1..MAX_MINOR minor units. */
function amount(v: unknown, what: string): number {
  if (typeof v !== "number") fail("bad_shape", `${what} must be a number of minor units`);
  if (!Number.isSafeInteger(v)) fail("bad_money", `${what} must be a whole number of minor units, got ${q(v)}`);
  if (v <= 0) fail("bad_money", `${what} must be more than 0, got ${v}`);
  if (v > MAX_MINOR) fail("bad_money", `${what} is too large (at most ${MAX_MINOR} minor units)`);
  return v;
}

function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}

/** A real day YYYY-MM-DD; returns its day number (days since 1970-01-01, proleptic Gregorian, plain arithmetic). */
function day(v: unknown, what: string): number {
  if (typeof v !== "string") fail("bad_shape", `${what} must be a YYYY-MM-DD string`);
  const m = DAY_RE.exec(v);
  if (!m) fail("bad_shape", `${what} must be YYYY-MM-DD, got ${q(v)}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dim = [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > dim[mo - 1]!) fail("bad_shape", `${what} is not a real day: ${v}`);
  // days_from_civil (H. Hinnant): no Date, so years below 100 are not shifted to 19xx
  const yy = mo <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (mo + (mo > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function time(v: unknown, what: string): void {
  if (typeof v !== "string" || !TIME_RE.test(v)) fail("bad_shape", `${what} must be HH:MM, 00:00..23:59, got ${q(v)}`);
}

function seqNo(v: unknown, what: string): void {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) fail("bad_shape", `${what} must be a positive whole number`);
}

/** BigInt -> safe-integer number, or bad_money. */
function toSafe(b: bigint, what: string): number {
  if (b > MAX_SAFE_BIG || b < -MAX_SAFE_BIG) fail("bad_money", `${what} is too large to represent exactly`);
  return Number(b);
}

function big(v: unknown, what: string): bigint {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) fail("bad_money", `${what} must be a safe integer, got ${q(v)}`);
  return BigInt(v);
}

/** Member ids in member-number order ("m2" before "m10"); anything else after them, by code unit. Deterministic. */
function memberCmp(a: string, b: string): number {
  const x = MEMBER_RE.test(a);
  const y = MEMBER_RE.test(b);
  if (x && y && a.length !== b.length) return a.length - b.length;
  if (x !== y) return x ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Accumulated BigInt net -> Net: zero rows dropped, members in member order, values checked safe. */
function toNet(acc: Map<string, bigint>): Net {
  const rows: Array<[string, number]> = [];
  for (const [m, v] of acc) if (v !== 0n) rows.push([m, toSafe(v, `net of ${m}`)]);
  rows.sort((a, b) => memberCmp(a[0], b[0]));
  return Object.fromEntries(rows);
}

function add(acc: Map<string, bigint>, m: string, v: bigint): void {
  acc.set(m, (acc.get(m) ?? 0n) + v);
}

/** a / d rounded half to even (symmetric for negatives). d > 0. */
function divHalfEven(a: bigint, d: bigint): bigint {
  const neg = a < 0n;
  const n = neg ? -a : a;
  let quo = n / d;
  const twice = (n % d) * 2n;
  if (twice > d || (twice === d && quo % 2n === 1n)) quo += 1n;
  return neg ? -quo : quo;
}

/** Rate string -> exact fraction num/den. Canonical decimal, > 0, at most 12 significant digits, at most 18 chars. */
function parseRate(rate: unknown): { num: bigint; den: bigint } {
  if (typeof rate !== "string") fail("bad_shape", "rate must be a decimal string");
  if (rate.length < 1 || rate.length > RATE_MAX_CHARS) fail("bad_money", `rate must be 1..${RATE_MAX_CHARS} characters, got ${q(rate)}`);
  const m = DECIMAL_RE.exec(rate);
  if (!m) fail("bad_money", `rate must be a plain decimal like "0.000689" or "1450" (no sign, exponent, spaces or extra zeros), got ${q(rate)}`);
  const frac = m[2] ?? "";
  // significant digits of the value: from the first to the last non-zero digit ("0.000689" = 3, "1450" = 3, "1.50" = 2)
  const sig = (m[1]! + frac).replace(/^0+/, "").replace(/0+$/, "");
  if (sig === "") fail("bad_money", "rate must be more than 0");
  if (sig.length > RATE_MAX_SIG) fail("bad_money", `rate has more than ${RATE_MAX_SIG} significant digits: ${q(rate)}`);
  return { num: BigInt(m[1]! + frac), den: 10n ** BigInt(frac.length) };
}

/**
 * Largest-remainder split in BigInt. total >= 0, every weight >= 0, sum of weights > 0 (callers guarantee it).
 * base_i = floor(total*w_i/W); the leftover units go one each to the largest (total*w_i) mod W, ties to the lower index.
 */
function apportionBig(total: bigint, weights: bigint[]): bigint[] {
  let W = 0n;
  for (const w of weights) W += w;
  if (W <= 0n) fail("bad_money", "weights are all zero");
  const parts: bigint[] = [];
  const rems: bigint[] = [];
  let given = 0n;
  for (const w of weights) {
    const p = total * w;
    const b = p / W;
    parts.push(b);
    rems.push(p % W);
    given += b;
  }
  let left = total - given; // = sum(rems) / W, so 0 <= left < number of non-zero remainders
  if (left > 0n) {
    const order = weights.map((_, i) => i);
    order.sort((i, j) => (rems[i]! > rems[j]! ? -1 : rems[i]! < rems[j]! ? 1 : i - j));
    for (let k = 0; left > 0n; k++, left--) parts[order[k]!]! += 1n;
  }
  return parts;
}

function checkItems(items: unknown): asserts items is Item[] {
  if (!Array.isArray(items)) fail("bad_shape", "items must be a list");
  if (items.length === 0) fail("bad_shape", "items must not be empty");
  if (items.length > MAX_ITEMS) fail("bad_shape", `at most ${MAX_ITEMS} items in one entry`);
  items.forEach((it, i) => {
    const o = obj(it, ["label", "amt", "for"], ["label", "amt", "for"], `items[${i}]`);
    text(o.label, 1, 200, `items[${i}].label`);
    amount(o.amt, `items[${i}].amt`);
    if (!Array.isArray(o.for) || o.for.length === 0) fail("bad_shape", `items[${i}].for must be a non-empty list of members`);
    const seen = new Set<string>();
    for (const m of o.for) {
      memberId(m, `items[${i}].for`);
      if (seen.has(m)) fail("bad_money", `items[${i}].for lists ${m} twice`);
      seen.add(m);
    }
  });
}

/** paid / owed rows: non-empty, {m, amt} only, amounts > 0, no member twice, sum = total. */
function checkShares(v: unknown, total: number, what: string): Share[] {
  if (!Array.isArray(v) || v.length === 0) fail("bad_shape", `${what} must be a non-empty list`);
  if (v.length > MAX_SHARES) fail("bad_shape", `${what}: at most ${MAX_SHARES} rows`);
  const seen = new Set<string>();
  let sum = 0n;
  v.forEach((s, i) => {
    const o = obj(s, ["m", "amt"], ["m", "amt"], `${what}[${i}]`);
    const m = memberId(o.m, `${what}[${i}].m`);
    if (seen.has(m)) fail("bad_money", `${what} lists ${m} twice`);
    seen.add(m);
    sum += BigInt(amount(o.amt, `${what}[${i}].amt`));
  });
  if (sum !== BigInt(total)) fail("bad_money", `${what} sums to ${sum}, not the total ${total}`);
  return v as Share[];
}

function checkFx(v: unknown, currency: Currency, amt: number): void {
  if (v === undefined) return;
  if (!Array.isArray(v)) fail("bad_shape", "fx must be a list");
  if (v.length > MAX_FX) fail("bad_shape", `at most ${MAX_FX} fx items in one entry`);
  const seen = new Set<string>();
  let withLots = -1;
  v.forEach((f, i) => {
    const o = obj(f, FX_KEYS, ["to", "rate", "source"], `fx[${i}]`);
    if (typeof o.to !== "string") fail("bad_shape", `fx[${i}].to must be a currency code`);
    exponentOf(o.to);
    if (o.to === currency) fail("bad_money", `fx[${i}] converts ${currency} into itself`);
    if (seen.has(o.to)) fail("bad_money", `more than one fx into ${o.to}`);
    seen.add(o.to);
    text(o.source, 1, 120, `fx[${i}].source`);
    if (o.as_of !== undefined) day(o.as_of, `fx[${i}].as_of`);
    parseRate(o.rate);
    if (o.charged !== undefined) {
      const charged = amount(o.charged, `fx[${i}].charged`);
      // the stored rate is only for display; it must be the one derived from charged, so nobody is shown a
      // different rate from the one the money moves at
      const want = rateFrom(charged, o.to, amt, currency);
      if (o.rate !== want) fail("bad_money", `fx[${i}].rate must be the rate derived from charged: "${want}"`);
    } else {
      // every later conversion of this entry stays a valid amount
      const converted = convertMinor(amt, currency, o.to, o.rate as string);
      if (converted > MAX_MINOR) fail("bad_money", `fx[${i}]: the converted amount is too large`);
    }
    if (o.lots !== undefined) {
      if (!Array.isArray(o.lots) || o.lots.length === 0) fail("bad_shape", `fx[${i}].lots must be a non-empty list`);
      if (o.lots.length > MAX_LOTS) fail("bad_shape", `fx[${i}].lots: at most ${MAX_LOTS} cash lots`);
      // the cash an entry was paid from is one fact about the entry, not one per conversion: naming it twice would
      // count it twice in cashLots
      if (withLots >= 0) fail("bad_money", `fx[${i}].lots: cash lots may be named on one fx item only (already on fx[${withLots}])`);
      withLots = i;
      const lotSeqs = new Set<number>();
      let used = 0n;
      o.lots.forEach((l, j) => {
        const lo = obj(l, ["seq", "amt"], ["seq", "amt"], `fx[${i}].lots[${j}]`);
        seqNo(lo.seq, `fx[${i}].lots[${j}].seq`);
        if (lotSeqs.has(lo.seq as number)) fail("bad_money", `fx[${i}].lots lists cash #${lo.seq} twice`);
        lotSeqs.add(lo.seq as number);
        used += BigInt(amount(lo.amt, `fx[${i}].lots[${j}].amt`));
      });
      if (used > BigInt(amt)) fail("bad_money", `fx[${i}].lots use ${used}, more than the entry's ${amt}`);
    }
  });
}

/** T' of an entry: exactly `charged` when known, else amount * rate. */
function convertedTotal(amt: Minor, from: Currency, to: Currency, fx: { rate: DecimalString; charged?: Minor }): bigint {
  if (typeof fx !== "object" || fx === null) fail("bad_shape", "fx must be {rate, charged?}");
  if (fx.charged !== undefined) {
    if (typeof fx.charged !== "number" || !Number.isSafeInteger(fx.charged) || fx.charged <= 0 || fx.charged > MAX_MINOR) {
      fail("bad_money", `charged must be a whole number of minor units, 1..${MAX_MINOR}`);
    }
    exponentOf(to);
    return BigInt(fx.charged);
  }
  return BigInt(convertMinor(amt, from, to, fx.rate));
}

// ---------------------------------------------------------------------------------------------------- public API

export function exponentOf(c: Currency): number {
  if (typeof c !== "string" || !CURRENCY_RE.test(c)) fail("bad_money", `currency must be a 3-letter upper-case code like "USD", got ${q(c)}`);
  return EXP0.has(c) ? 0 : EXP3.has(c) ? 3 : 2;
}

/**
 * Major-unit decimal ("140000", "12.5", "12.50") or JS number -> minor units. Never rounds: more decimals than the
 * currency has is an error. A number is taken only if it is a safe integer, or if it survives a round trip through
 * toFixed(exponent) unchanged (12.5 yes; 0.1 + 0.2 no). Rejects negatives, NaN, and more than MAX_MINOR (1e11)
 * minor units.
 */
export function parseAmount(v: string | number, c: Currency): Minor {
  const exp = exponentOf(c);
  let s: string;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) fail("bad_money", `amount must be a finite number, got ${q(v)}`);
    if (v < 0) fail("bad_money", `amount must not be negative, got ${v}`);
    if (Number.isSafeInteger(v)) s = String(v); // plain digits; -0 prints "0"
    else if (Number.isInteger(v)) fail("bad_money", "amount is too large");
    else {
      if (exp === 0) fail("bad_money", `${c} has no minor units: give a whole number, got ${v}`);
      s = v.toFixed(exp);
      if (Number(s) !== v) fail("bad_money", `amount ${v} has more than ${exp} decimals for ${c}; pass it as a string`);
    }
  } else if (typeof v === "string") {
    s = v;
  } else {
    fail("bad_shape", "amount must be a decimal string or a number");
  }
  if (s.length > 32) fail("bad_money", "amount is too long");
  const m = DECIMAL_RE.exec(s);
  if (!m) fail("bad_money", `amount must be a plain decimal like "140000" or "12.50" (no sign, commas, spaces or exponent), got ${q(s)}`);
  const frac = m[2] ?? "";
  if (frac.length > exp) fail("bad_money", `${c} has ${exp} decimal${exp === 1 ? "" : "s"}; ${q(s)} has ${frac.length}`);
  const minor = BigInt(m[1]!) * 10n ** BigInt(exp) + BigInt(frac.padEnd(exp, "0") || "0");
  if (minor > MAX_MINOR_BIG) fail("bad_money", `amount is too large (at most ${MAX_MINOR} minor units)`);
  return Number(minor);
}

/** "140,000.00 ARS", "-59,672.13 ARS", "1,500 CLP", "1.234 KWD". Plain ASCII, no Intl. */
export function formatMinor(a: Minor, c: Currency): string {
  const exp = exponentOf(c);
  if (typeof a !== "number" || !Number.isSafeInteger(a)) fail("bad_money", `amount must be a safe integer, got ${q(a)}`);
  const digits = String(Math.abs(a)).padStart(exp + 1, "0");
  const int = digits.slice(0, digits.length - exp).replace(/\B(?=(\d{3})+$)/g, ",");
  const frac = exp > 0 ? `.${digits.slice(digits.length - exp)}` : "";
  return `${a < 0 ? "-" : ""}${int}${frac} ${c}`;
}

/** Largest-remainder split of total >= 0 by integer weights (each >= 0, sum > 0). Exact; sums to total. */
export function apportion(total: Minor, weights: number[]): Minor[] {
  const t = big(total, "total");
  if (t < 0n) fail("bad_money", "cannot apportion a negative total");
  if (!Array.isArray(weights) || weights.length === 0) fail("bad_money", "apportion needs at least one weight");
  const ws = weights.map((w, i) => {
    const b = big(w, `weight ${i}`);
    if (b < 0n) fail("bad_money", `weight ${i} is negative`);
    return b;
  });
  if (ws.every((w) => w === 0n)) fail("bad_money", "weights are all zero");
  return apportionBig(t, ws).map((p) => Number(p)); // each part <= total, so safe
}

/**
 * Shares of an itemised bill. (1) each item is split equally over `for` (listed order breaks ties); (2) sub[m] sums
 * those parts, members in order of first appearance; (3) extra = total - sum(items) (tip/tax, or a discount if
 * negative) is apportioned by sub with extra's sign; (4) owed = sub + extra share, zero rows dropped. Sums to total.
 */
export function computeShares(items: Item[], total: Minor): Share[] {
  checkItems(items);
  amount(total, "total");
  const sub = new Map<string, bigint>(); // insertion order = first appearance
  let S = 0n;
  for (const it of items) {
    const parts = apportionBig(BigInt(it.amt), it.for.map(() => 1n));
    it.for.forEach((m, i) => add(sub, m, parts[i]!));
    S += BigInt(it.amt);
  }
  const extra = BigInt(total) - S;
  const members = [...sub.keys()];
  const subs = members.map((m) => sub.get(m)!);
  const ext = apportionBig(extra < 0n ? -extra : extra, subs); // W = S > 0
  const out: Share[] = [];
  let sum = 0n;
  members.forEach((m, i) => {
    const v = extra < 0n ? subs[i]! - ext[i]! : subs[i]! + ext[i]!;
    if (v < 0n) fail("bad_money", `the discount makes ${m}'s share negative`);
    if (v > 0n) out.push({ m, amt: Number(v) }); // v <= total
    sum += v;
  });
  if (sum !== BigInt(total)) fail("bad_money", "shares do not sum to the total"); // unreachable: apportion is exact
  return out;
}

export function validateExpense(b: ExpenseBody): void {
  const o = obj(b, EXPENSE_KEYS, ["desc", "date", "currency", "total", "paid", "owed"], "expense");
  text(o.desc, 1, 200, "desc");
  const start = day(o.date, "date");
  if (o.time !== undefined) time(o.time, "time");
  if (o.end_date !== undefined) {
    const end = day(o.end_date, "end_date");
    if (end < start) fail("bad_shape", "end_date must not be before date");
    if (end - start > MAX_SPAN_DAYS) fail("bad_shape", `end_date is more than ${MAX_SPAN_DAYS} days after date`);
  }
  if (o.kind !== undefined) text(o.kind, 1, 60, "kind");
  if (o.place !== undefined) text(o.place, 1, 120, "place");
  if (o.tz !== undefined) text(o.tz, 1, 64, "tz");
  if (typeof o.currency !== "string") fail("bad_shape", "currency must be a string");
  exponentOf(o.currency);
  const total = amount(o.total, "total");
  checkShares(o.paid, total, "paid");
  const owed = checkShares(o.owed, total, "owed");
  if (o.items !== undefined) {
    const want = computeShares(o.items as Item[], total);
    const same = want.length === owed.length && want.every((s, i) => s.m === owed[i]!.m && s.amt === owed[i]!.amt);
    if (!same) {
      const show = want.map((s) => `${s.m} ${s.amt}`).join(", ");
      fail("bad_money", `owed must equal the shares computed from items, in this order: ${show}`);
    }
  }
  checkFx(o.fx, o.currency, total);
  if (o.note !== undefined) text(o.note, 0, 1000, "note");
  if (o.imported !== undefined) text(o.imported, 1, 120, "imported");
  if (o.replaces !== undefined) seqNo(o.replaces, "replaces");
  if (o.said_by !== undefined) memberId(o.said_by, "said_by");
}

export function validatePayment(b: PaymentBody): void {
  const o = obj(b, PAYMENT_KEYS, ["from", "to", "currency", "amount", "date"], "payment");
  const from = memberId(o.from, "from");
  const to = memberId(o.to, "to");
  if (from === to) fail("bad_money", "a payment needs two different people");
  if (typeof o.currency !== "string") fail("bad_shape", "currency must be a string");
  exponentOf(o.currency);
  const amt = amount(o.amount, "amount");
  day(o.date, "date");
  if (o.time !== undefined) time(o.time, "time");
  checkFx(o.fx, o.currency, amt);
  if (o.note !== undefined) text(o.note, 0, 1000, "note");
  if (o.imported !== undefined) text(o.imported, 1, 120, "imported");
  if (o.replaces !== undefined) seqNo(o.replaces, "replaces");
  if (o.said_by !== undefined) memberId(o.said_by, "said_by");
  if (o.via !== undefined) checkVia(o.via);
}

/**
 * amount (minor units of `from`) * rate * 10^(exp_to - exp_from), exact in BigInt, rounded half to even.
 * rate = units of `to` per ONE major unit of `from`. Negative amounts round symmetrically.
 */
export function convertMinor(a: Minor, from: Currency, to: Currency, rate: DecimalString): Minor {
  const n0 = big(a, "amount");
  const shift = exponentOf(to) - exponentOf(from);
  const { num, den } = parseRate(rate);
  let n = n0 * num;
  let d = den;
  if (shift > 0) n *= 10n ** BigInt(shift);
  else if (shift < 0) d *= 10n ** BigInt(-shift);
  return toSafe(divHalfEven(n, d), "converted amount");
}

/** expense: net[m] = paid[m] - owed[m]; payment: net[from] += amount, net[to] -= amount. Zero rows dropped. */
export function entryNet(e: Entry): Net {
  const acc = new Map<string, bigint>();
  if (e.kind === "expense") {
    for (const p of e.body.paid) add(acc, p.m, big(p.amt, "paid amount"));
    for (const s of e.body.owed) add(acc, s.m, -big(s.amt, "owed amount"));
  } else if (e.kind === "payment") {
    const a = big(e.body.amount, "payment amount");
    add(acc, e.body.from, a);
    add(acc, e.body.to, -a);
  } else {
    fail("bad_shape", "entry must be an expense or a payment");
  }
  return toNet(acc);
}

/**
 * The entry's net in currency `to`, summing to exactly 0. The converted total is exactly `fx.charged` when present
 * (what the bank took, or the cost share of the cash used), else convertMinor(total, fx.rate). Expense: paid' and
 * owed' each apportion T' by the original amounts, net' = paid' - owed'. Payment: a' moves from `to` to `from`.
 */
export function entryNetFx(e: Entry, fx: { rate: DecimalString; charged?: Minor }, to: Currency): Net {
  const acc = new Map<string, bigint>();
  if (e.kind === "expense") {
    const b = e.body;
    const t = convertedTotal(b.total, b.currency, to, fx);
    const paid = apportionBig(t, b.paid.map((s) => big(s.amt, "paid amount")));
    const owed = apportionBig(t, b.owed.map((s) => big(s.amt, "owed amount")));
    b.paid.forEach((s, i) => add(acc, s.m, paid[i]!));
    b.owed.forEach((s, i) => add(acc, s.m, -owed[i]!));
  } else if (e.kind === "payment") {
    const b = e.body;
    const a = convertedTotal(b.amount, b.currency, to, fx);
    add(acc, b.from, a);
    add(acc, b.to, -a);
  } else {
    fail("bad_shape", "entry must be an expense or a payment");
  }
  return toNet(acc);
}

/** entryNetFx at a bare rate (no `charged`). */
export function entryNetIn(e: Entry, to: Currency, rate: DecimalString): Net {
  return entryNetFx(e, { rate }, to);
}

/**
 * The rate `cost / amount` in major units (units of costCurrency per ONE unit of currency), exact in BigInt, rounded
 * half to even to 12 significant digits and to at most 16 decimals (so it always fits the 18-character rate rule),
 * trailing zeros dropped. Throws if the cost is 0 or the rate would round to "0".
 */
export function rateFrom(cost: Minor, costCurrency: Currency, amount: Minor, currency: Currency): DecimalString {
  const c = big(cost, "cost");
  const a = big(amount, "amount");
  if (c < 0n) fail("bad_money", "cost must not be negative");
  if (a <= 0n) fail("bad_money", "amount must be more than 0");
  // value = (c / 10^ec) / (a / 10^ea) = N / D
  const N = c * 10n ** BigInt(exponentOf(currency));
  const D = a * 10n ** BigInt(exponentOf(costCurrency));
  if (N === 0n) fail("bad_money", "the rate would be 0");
  return rateOfRatio(N, D);
}

/**
 * The exact ratio N / D (both > 0) as a stored rate: rounded half to even to 12 significant digits and to at most 16
 * decimals (so it always fits the 18-character rate rule), trailing zeros dropped, never an exponent. Throws if it would
 * round to "0". rateFrom and the market rates (core/convert.ts marketRate) both write rates this way.
 */
export function rateOfRatio(N: bigint, D: bigint): DecimalString {
  if (N <= 0n || D <= 0n) fail("bad_money", "the rate must be more than 0");
  // p = decimals that leave exactly 12 digits before the point: 10^11 <= floor(N * 10^p / D) < 10^12
  const at = (p: number): bigint => (p >= 0 ? (N * 10n ** BigInt(p)) / D : N / (D * 10n ** BigInt(-p)));
  let p = RATE_MAX_SIG - 1 - (N.toString().length - D.toString().length);
  while (at(p) >= 10n ** BigInt(RATE_MAX_SIG)) p--;
  while (at(p) < 10n ** BigInt(RATE_MAX_SIG - 1)) p++;
  if (p > RATE_MAX_DECIMALS) p = RATE_MAX_DECIMALS;
  const units = p >= 0 ? divHalfEven(N * 10n ** BigInt(p), D) : divHalfEven(N, D * 10n ** BigInt(-p));
  if (units === 0n) fail("bad_money", "the rate is too small to write with 16 decimals");
  let s: string;
  if (p <= 0) s = (units * 10n ** BigInt(-p)).toString();
  else {
    const digits = units.toString().padStart(p + 1, "0");
    const frac = digits.slice(digits.length - p).replace(/0+$/, "");
    s = digits.slice(0, digits.length - p) + (frac ? `.${frac}` : "");
  }
  parseRate(s); // self-check: always a valid stored rate
  return s;
}

/** A cash source: who got how much of one currency, at what total cost in another (fees included). */
export function validateCash(b: CashBody): void {
  const o = obj(b, CASH_KEYS, ["member", "currency", "amount", "cost_currency", "cost", "source", "date"], "cash");
  memberId(o.member, "member");
  if (typeof o.currency !== "string") fail("bad_shape", "currency must be a string");
  if (typeof o.cost_currency !== "string") fail("bad_shape", "cost_currency must be a string");
  exponentOf(o.currency);
  exponentOf(o.cost_currency);
  if (o.currency === o.cost_currency) fail("bad_money", "cash and its cost must be in different currencies");
  const amt = amount(o.amount, "amount");
  const cost = amount(o.cost, "cost");
  text(o.source, 1, 120, "source");
  day(o.date, "date");
  if (o.note !== undefined) text(o.note, 0, 1000, "note");
  if (o.replaces !== undefined) seqNo(o.replaces, "replaces");
  if (o.said_by !== undefined) memberId(o.said_by, "said_by");
  rateFrom(cost, o.cost_currency, amt, o.currency); // the lot's rate must be writable
}
