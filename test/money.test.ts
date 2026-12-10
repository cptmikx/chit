import { test } from "node:test";
import assert from "node:assert/strict";
import {
  apportion,
  computeShares,
  convertMinor,
  entryNet,
  entryNetFx,
  entryNetIn,
  exponentOf,
  formatMinor,
  MAX_EVENTS,
  MAX_MINOR,
  parseAmount,
  rateFrom,
  validateCash,
  validateExpense,
  validatePayment,
} from "../src/core/money.ts";
import { ChainError } from "../src/core/errors.ts";
import type { CashBody, Entry, ExpenseBody, Item, PaymentBody } from "../src/core/types.ts";

// Fixture people: Ana = m1, Ben = m2, Cy = m3.
const ANA = "m1";
const BEN = "m2";
const CY = "m3";

function throwsCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof ChainError && e.code === code);
}

function sum(xs: number[]): bigint {
  return xs.reduce((s, x) => s + BigInt(x), 0n);
}

/** mulberry32: a tiny seeded PRNG, same sequence on every machine. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Uniform-ish integer in [lo, hi] (hi up to 2^53 - 1), using 53 random bits. */
function int(r: () => number, lo: number, hi: number): number {
  const bits = Math.floor(r() * 2 ** 21) * 2 ** 32 + Math.floor(r() * 2 ** 32);
  return lo + (bits % (hi - lo + 1));
}
/** A positive amount of random magnitude: 1 .. 10^k for a random k in 0..digits. */
function amt(r: () => number, digits: number): number {
  return int(r, 1, 10 ** int(r, 0, digits));
}
function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[int(r, 0, xs.length - 1)]!;
}
function subset(r: () => number, pool: readonly string[]): string[] {
  const xs = [...pool];
  for (let i = xs.length - 1; i > 0; i--) {
    const j = int(r, 0, i);
    [xs[i], xs[j]] = [xs[j]!, xs[i]!];
  }
  return xs.slice(0, int(r, 1, xs.length));
}

// ------------------------------------------------------------------------------------------- the real dinner
//
// 140,000.00 ARS, tip included. Items: empanadas 18,000.00 for Ana; the rest 104,000.00 for Ben and Cy together.
// Ana paid. Rate 0.000689 USD per ARS ("Google Finance"). ARS has 2 decimals, so minor units are centavos.
//
// Items: empanadas 1,800,000 -> Ana 1,800,000. Rest 10,400,000 over [Ben, Cy] -> 5,200,000 each.
// S = 12,200,000. Tip = 14,000,000 - 12,200,000 = 1,800,000, spread by sub (W = 12,200,000):
//   Ana: 1,800,000 * 1,800,000 = 3,240,000,000,000 / W = 265,573 rem 9,400,000
//   Ben: 1,800,000 * 5,200,000 = 9,360,000,000,000 / W = 767,213 rem 1,400,000
//   Cy : same as Ben               767,213 rem 1,400,000
//   bases sum 1,799,999 -> 1 unit left -> largest remainder (Ana, 9,400,000) -> Ana 265,574.
// Owed: Ana 1,800,000 + 265,574 = 2,065,574 (20,655.74 ARS = 140,000 * 18/122 = 20,655.7377)
//       Ben 5,200,000 + 767,213 = 5,967,213 (59,672.13 ARS = 140,000 * 52/122 = 59,672.1311)
//       Cy  5,967,213 (59,672.13 ARS). Sum 2,065,574 + 2 * 5,967,213 = 14,000,000.
// Net ARS: Ana +14,000,000 - 2,065,574 = +11,934,426 (+119,344.26); Ben -5,967,213; Cy -5,967,213.
//
// In USD: T' = 14,000,000 * 0.000689 = 9,646 cents exactly (140,000 * 0.000689 = 96.46 USD).
//   paid' = [9,646] (Ana). owed' = apportion(9,646, [2,065,574, 5,967,213, 5,967,213]) (W = 14,000,000):
//   Ana: 9,646 * 2,065,574 = 19,924,526,804 / W = 1,423 rem 2,526,804
//   Ben: 9,646 * 5,967,213 = 57,559,736,598 / W = 4,111 rem 5,736,598
//   Cy : same                                     4,111 rem 5,736,598
//   bases 9,645 -> 1 cent left -> largest remainder: Ben and Cy tie -> lower index, Ben -> 4,112.
// owed' Ana 14.23, Ben 41.12, Cy 41.11 (sum 96.46). Net USD: Ana +82.23, Ben -41.12, Cy -41.11.

const DINNER_ITEMS: Item[] = [
  { label: "empanadas", amt: 1_800_000, for: [ANA] },
  { label: "the rest", amt: 10_400_000, for: [BEN, CY] },
];

function dinnerBody(): ExpenseBody {
  return {
    desc: "Dinner, tip included",
    date: "2026-12-08",
    tz: "America/Argentina/Buenos_Aires",
    currency: "ARS",
    total: 14_000_000,
    paid: [{ m: ANA, amt: 14_000_000 }],
    items: DINNER_ITEMS,
    owed: [
      { m: ANA, amt: 2_065_574 },
      { m: BEN, amt: 5_967_213 },
      { m: CY, amt: 5_967_213 },
    ],
    fx: [{ to: "USD", rate: "0.000689", source: "Google Finance", as_of: "2026-12-08" }],
  };
}

function entry(body: ExpenseBody | PaymentBody, kind: "expense" | "payment", seq = 5): Entry {
  return { seq, hash: `h${seq}`, ts: "2026-12-09T01:00:00.000Z", actor: ANA, kind, body, voided: null } as Entry;
}

test("real dinner: amounts parse, shares to the cent, validation, nets in ARS and USD", () => {
  assert.equal(parseAmount("140000", "ARS"), 14_000_000);
  assert.equal(parseAmount("18000", "ARS"), 1_800_000);
  assert.equal(parseAmount("104000", "ARS"), 10_400_000);
  const shares = computeShares(DINNER_ITEMS, 14_000_000);
  assert.deepEqual(shares, dinnerBody().owed);
  assert.deepEqual(shares.map((s) => formatMinor(s.amt, "ARS")), ["20,655.74 ARS", "59,672.13 ARS", "59,672.13 ARS"]);
  validateExpense(dinnerBody());

  const e = entry(dinnerBody(), "expense");
  assert.deepEqual(entryNet(e), { m1: 11_934_426, m2: -5_967_213, m3: -5_967_213 });
  assert.equal(formatMinor(11_934_426, "ARS"), "119,344.26 ARS");

  assert.equal(convertMinor(14_000_000, "ARS", "USD", "0.000689"), 9_646);
  assert.equal(formatMinor(9_646, "USD"), "96.46 USD");
  assert.deepEqual(entryNetIn(e, "USD", "0.000689"), { m1: 8_223, m2: -4_112, m3: -4_111 });
});

// ------------------------------------------------------------------------------------------- exponentOf

test("exponentOf: 0, 2 and 3 decimal currencies; bad codes throw", () => {
  assert.equal(exponentOf("ARS"), 2);
  assert.equal(exponentOf("USD"), 2);
  assert.equal(exponentOf("CLP"), 0);
  assert.equal(exponentOf("JPY"), 0);
  assert.equal(exponentOf("KWD"), 3);
  assert.equal(exponentOf("BHD"), 3);
  for (const bad of ["usd", "US", "USDX", "", " USD", "U$D", "__proto__"]) throwsCode(() => exponentOf(bad), "bad_money");
  throwsCode(() => exponentOf(undefined as unknown as string), "bad_money");
});

// ------------------------------------------------------------------------------------------- parseAmount

test("parseAmount: decimal strings by hand, never rounding", () => {
  assert.equal(parseAmount("140000", "ARS"), 14_000_000);
  assert.equal(parseAmount("12.5", "USD"), 1_250);
  assert.equal(parseAmount("12.50", "USD"), 1_250);
  assert.equal(parseAmount("0.05", "USD"), 5);
  assert.equal(parseAmount("0", "USD"), 0);
  assert.equal(parseAmount("1500", "CLP"), 1_500);
  assert.equal(parseAmount("1.234", "KWD"), 1_234);
  assert.equal(parseAmount("1.2", "KWD"), 1_200);
  assert.equal(parseAmount("1000000000.00", "USD"), 1e11); // the cap (MAX_MINOR) itself is fine
  assert.equal(parseAmount("100000000000", "JPY"), 1e11);
  assert.equal(MAX_MINOR, 1e11);
  throwsCode(() => parseAmount("1000000000.01", "USD"), "bad_money"); // 1e11 + 1
  throwsCode(() => parseAmount("100000000001", "JPY"), "bad_money");
  throwsCode(() => parseAmount(100_000_000_001, "JPY"), "bad_money");
  throwsCode(() => parseAmount("100000000000.00", "USD"), "bad_money"); // the old 1e13 cap
  throwsCode(() => parseAmount("12.505", "USD"), "bad_money"); // more decimals than USD has
  throwsCode(() => parseAmount("12.500", "USD"), "bad_money"); // even trailing zeros: the spec says error
  throwsCode(() => parseAmount("1500.5", "CLP"), "bad_money");
  throwsCode(() => parseAmount("1500.0", "CLP"), "bad_money");
  for (const bad of ["", " 1", "1 ", "1.", ".5", "00.1", "01", "-1", "+1", "1e5", "1E5", "1,000", "1_000", "0x10", "Infinity", "NaN", "1.2.3", "١٢", "1\n"]) {
    throwsCode(() => parseAmount(bad, "USD"), "bad_money");
  }
  throwsCode(() => parseAmount("9".repeat(400), "USD"), "bad_money");
  throwsCode(() => parseAmount("1", "usd"), "bad_money");
});

test("parseAmount: JS numbers only when exact", () => {
  assert.equal(parseAmount(12, "USD"), 1_200);
  assert.equal(parseAmount(12.5, "USD"), 1_250);
  assert.equal(parseAmount(0.1, "USD"), 10);
  assert.equal(parseAmount(19.99, "USD"), 1_999);
  assert.equal(parseAmount(1.005, "KWD"), 1_005);
  assert.equal(parseAmount(140000, "CLP"), 140_000);
  assert.equal(parseAmount(-0, "USD"), 0);
  throwsCode(() => parseAmount(0.1 + 0.2, "USD"), "bad_money"); // 0.30000000000000004
  throwsCode(() => parseAmount(1.005, "USD"), "bad_money"); // 3 decimals
  throwsCode(() => parseAmount(1e-7, "USD"), "bad_money");
  throwsCode(() => parseAmount(12.5, "CLP"), "bad_money");
  throwsCode(() => parseAmount(-1, "USD"), "bad_money");
  throwsCode(() => parseAmount(-0.5, "USD"), "bad_money");
  throwsCode(() => parseAmount(NaN, "USD"), "bad_money");
  throwsCode(() => parseAmount(Infinity, "USD"), "bad_money");
  throwsCode(() => parseAmount(1e16, "USD"), "bad_money");
  throwsCode(() => parseAmount(2 ** 53, "JPY"), "bad_money");
  throwsCode(() => parseAmount(1e21, "USD"), "bad_money");
  throwsCode(() => parseAmount(100000000000.01, "USD"), "bad_money"); // just over the cap
  throwsCode(() => parseAmount(null as unknown as string, "USD"), "bad_shape");
  throwsCode(() => parseAmount(10n as unknown as string, "USD"), "bad_shape");
});

// ------------------------------------------------------------------------------------------- formatMinor

test("formatMinor: sign, thousands commas, currency decimals", () => {
  assert.equal(formatMinor(14_000_000, "ARS"), "140,000.00 ARS");
  assert.equal(formatMinor(-5_967_213, "ARS"), "-59,672.13 ARS");
  assert.equal(formatMinor(0, "USD"), "0.00 USD");
  assert.equal(formatMinor(-0, "USD"), "0.00 USD");
  assert.equal(formatMinor(5, "USD"), "0.05 USD");
  assert.equal(formatMinor(-5, "USD"), "-0.05 USD");
  assert.equal(formatMinor(99_999, "USD"), "999.99 USD");
  assert.equal(formatMinor(100_000, "USD"), "1,000.00 USD");
  assert.equal(formatMinor(1_500, "CLP"), "1,500 CLP");
  assert.equal(formatMinor(999, "CLP"), "999 CLP");
  assert.equal(formatMinor(1_000_000, "CLP"), "1,000,000 CLP");
  assert.equal(formatMinor(1_234, "KWD"), "1.234 KWD");
  assert.equal(formatMinor(7, "KWD"), "0.007 KWD");
  assert.equal(formatMinor(1_234_567_890, "KWD"), "1,234,567.890 KWD");
  assert.equal(formatMinor(Number.MAX_SAFE_INTEGER, "USD"), "90,071,992,547,409.91 USD");
  throwsCode(() => formatMinor(1.5, "USD"), "bad_money");
  throwsCode(() => formatMinor(2 ** 53, "USD"), "bad_money");
  throwsCode(() => formatMinor(1, "Usd"), "bad_money");
});

// ------------------------------------------------------------------------------------------- apportion

test("apportion: largest remainder, ties to the lower index, exact past 2^53", () => {
  assert.deepEqual(apportion(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(apportion(2, [1, 1, 1]), [1, 1, 0]);
  assert.deepEqual(apportion(10, [0, 1]), [0, 10]);
  assert.deepEqual(apportion(0, [3, 5]), [0, 0]);
  assert.deepEqual(apportion(7, [5]), [7]);
  // remainders 1*10 mod 6 = 4, 2*10 mod 6 = 2, 3*10 mod 6 = 0 -> bases 1, 3, 5 = 9; 1 left -> index 0
  assert.deepEqual(apportion(10, [1, 2, 3]), [2, 3, 5]);
  // total * weight is ~8e31: floats would be off, BigInt is exact. MAX_SAFE_INTEGER is odd: halves are .5 each.
  const M = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(apportion(M, [M, M]), [4503599627370496, 4503599627370495]);
  assert.deepEqual(apportion(M, [M, 0, M]), [4503599627370496, 0, 4503599627370495]);
  // weights summing past 2^53 are fine
  assert.equal(Number(sum(apportion(1_000_003, [M, M, M]))), 1_000_003);
  throwsCode(() => apportion(10, []), "bad_money");
  throwsCode(() => apportion(10, [0, 0]), "bad_money");
  throwsCode(() => apportion(10, [1, -1]), "bad_money");
  throwsCode(() => apportion(-1, [1]), "bad_money");
  throwsCode(() => apportion(1.5, [1]), "bad_money");
  throwsCode(() => apportion(10, [0.5, 1]), "bad_money");
  throwsCode(() => apportion(2 ** 53, [1]), "bad_money");
  throwsCode(() => apportion(10, [NaN]), "bad_money");
});

// ------------------------------------------------------------------------------------------- computeShares

test("computeShares: equal split leftovers go to the first listed", () => {
  // 100.00 over three: 33.34, 33.33, 33.33; listed order decides who gets the extra cent
  assert.deepEqual(computeShares([{ label: "pizza", amt: 10_000, for: [CY, ANA, BEN] }], 10_000), [
    { m: CY, amt: 3_334 },
    { m: ANA, amt: 3_333 },
    { m: BEN, amt: 3_333 },
  ]);
});

test("computeShares: members in order of first appearance, across items", () => {
  const items: Item[] = [
    { label: "wine", amt: 3_000, for: [BEN, CY] },
    { label: "steak", amt: 5_000, for: [ANA] },
    { label: "dessert", amt: 1_000, for: [CY, ANA] },
  ];
  // subs: Ben 1500, Cy 1500 + 500, Ana 5000 + 500; S = 9000, tip 900 -> Ben 150, Cy 200, Ana 550
  assert.deepEqual(computeShares(items, 9_900), [
    { m: BEN, amt: 1_650 },
    { m: CY, amt: 2_200 },
    { m: ANA, amt: 6_050 },
  ]);
});

test("computeShares: a discount (items sum past total) shrinks shares and drops a zero row", () => {
  // items 0.01 for Ana and 9.99 for Ben, paid 5.00. Discount 500 over subs [1, 999]: exact 0.5 and 499.5,
  // bases 0 and 499, one unit left, remainders tie (500 each) -> Ana. Ana owes 1 - 1 = 0 -> dropped; Ben 999 - 499.
  const shares = computeShares(
    [
      { label: "mint", amt: 1, for: [ANA] },
      { label: "lunch", amt: 999, for: [BEN] },
    ],
    500,
  );
  assert.deepEqual(shares, [{ m: BEN, amt: 500 }]);
  // a discount down to 1 unit: one person pays it all
  assert.deepEqual(computeShares([{ label: "x", amt: 1_000, for: [ANA, BEN, CY] }], 1), [{ m: ANA, amt: 1 }]);
  // an item worth less than its people: zero parts vanish
  assert.deepEqual(computeShares([{ label: "gum", amt: 1, for: [ANA, BEN, CY] }], 1), [{ m: ANA, amt: 1 }]);
});

test("computeShares: bad items throw", () => {
  throwsCode(() => computeShares([], 100), "bad_shape");
  throwsCode(() => computeShares([{ label: "x", amt: 0, for: [ANA] }], 100), "bad_money");
  throwsCode(() => computeShares([{ label: "x", amt: -5, for: [ANA] }], 100), "bad_money");
  throwsCode(() => computeShares([{ label: "x", amt: 1.5, for: [ANA] }], 100), "bad_money");
  throwsCode(() => computeShares([{ label: "x", amt: 100, for: [] }], 100), "bad_shape");
  throwsCode(() => computeShares([{ label: "x", amt: 100, for: [ANA, ANA] }], 100), "bad_money");
  throwsCode(() => computeShares([{ label: "x", amt: 100, for: ["Ana"] }], 100), "bad_shape");
  throwsCode(() => computeShares([{ label: "", amt: 100, for: [ANA] }], 100), "bad_shape");
  throwsCode(() => computeShares([{ label: "x", amt: 100, for: [ANA], extra: 1 } as Item], 100), "bad_shape");
  throwsCode(() => computeShares([{ label: "x", amt: 100, for: [ANA] }], 0), "bad_money");
  throwsCode(() => computeShares([{ label: "x", amt: 100, for: [ANA] }], -100), "bad_money");
  throwsCode(() => computeShares([{ label: "x", amt: 100, for: [ANA] }], 1e13 + 1), "bad_money");
});

// ------------------------------------------------------------------------------------------- validateExpense

function plainBody(): ExpenseBody {
  return {
    desc: "Taxi",
    date: "2026-12-09",
    currency: "USD",
    total: 3_000,
    paid: [{ m: BEN, amt: 3_000 }],
    owed: [
      { m: CY, amt: 1_000 },
      { m: ANA, amt: 1_000 },
      { m: BEN, amt: 1_000 },
    ],
  };
}

function mutate(base: () => ExpenseBody, f: (b: Record<string, unknown>) => void): ExpenseBody {
  const b = structuredClone(base()) as unknown as Record<string, unknown>;
  f(b);
  return b as unknown as ExpenseBody;
}

test("validateExpense: good bodies pass (owed order is free without items)", () => {
  validateExpense(dinnerBody());
  validateExpense(plainBody());
  validateExpense(mutate(dinnerBody, (b) => delete b.fx));
  validateExpense(mutate(dinnerBody, (b) => (b.note = "")));
  validateExpense(mutate(dinnerBody, (b) => (b.replaces = 4)));
  validateExpense(mutate(dinnerBody, (b) => (b.fx = [])));
  validateExpense(mutate(plainBody, (b) => (b.date = "2024-02-29")));
  validateExpense(mutate(plainBody, (b) => (b.desc = "x".repeat(200))));
  validateExpense(mutate(plainBody, (b) => (b.tz = undefined))); // undefined = absent (canonical drops it)
});

test("validateExpense: owed must equal computeShares exactly (members, order, amounts)", () => {
  const swapped = mutate(dinnerBody, (b) => {
    const o = b.owed as unknown[];
    [o[1], o[2]] = [o[2], o[1]]; // Ben and Cy owe the same, only the order differs
  });
  throwsCode(() => validateExpense(swapped), "bad_money");
  // shifting one cent keeps every sum right, still refused
  const shifted = mutate(dinnerBody, (b) => {
    const o = b.owed as Array<{ m: string; amt: number }>;
    o[0]!.amt += 1;
    o[1]!.amt -= 1;
  });
  throwsCode(() => validateExpense(shifted), "bad_money");
  // an extra zero-free row the items do not produce
  const extraRow = mutate(dinnerBody, (b) => {
    const o = b.owed as Array<{ m: string; amt: number }>;
    o[0]!.amt -= 1;
    o.push({ m: "m4", amt: 1 });
  });
  throwsCode(() => validateExpense(extraRow), "bad_money");
  throwsCode(() => validateExpense(mutate(dinnerBody, (b) => (b.items = []))), "bad_shape");
});

test("validateExpense: sums, signs, duplicates, sizes", () => {
  const bad: Array<[string, (b: Record<string, unknown>) => void]> = [
    ["paid sum", (b) => ((b.paid as Array<{ amt: number }>)[0]!.amt = 2_999)],
    ["owed sum", (b) => ((b.owed as Array<{ amt: number }>)[0]!.amt = 999)],
    ["zero row", (b) => (b.owed = [{ m: CY, amt: 0 }, { m: ANA, amt: 3_000 }])],
    ["negative row", (b) => (b.owed = [{ m: CY, amt: -1_000 }, { m: ANA, amt: 4_000 }])],
    ["float row", (b) => (b.owed = [{ m: CY, amt: 1_500.5 }, { m: ANA, amt: 1_499.5 }])],
    ["member twice", (b) => (b.owed = [{ m: CY, amt: 1_500 }, { m: CY, amt: 1_500 }])],
    ["paid twice", (b) => (b.paid = [{ m: BEN, amt: 1_500 }, { m: BEN, amt: 1_500 }])],
    ["zero total", (b) => { b.total = 0; b.paid = []; b.owed = []; }],
    ["huge", (b) => { b.total = 2e13; b.paid = [{ m: BEN, amt: 2e13 }]; b.owed = [{ m: ANA, amt: 2e13 }]; }],
    ["past 2^53", (b) => { b.total = 2 ** 53 + 2; b.paid = [{ m: BEN, amt: 2 ** 53 + 2 }]; b.owed = [{ m: ANA, amt: 2 ** 53 + 2 }]; }],
    ["fx to itself", (b) => (b.fx = [{ to: "USD", rate: "1", source: "x" }])],
    ["fx twice", (b) => (b.fx = [{ to: "EUR", rate: "0.9", source: "x" }, { to: "EUR", rate: "0.91", source: "y" }])],
    ["fx rate 0", (b) => (b.fx = [{ to: "EUR", rate: "0", source: "x" }])],
    ["fx too large", (b) => (b.fx = [{ to: "EUR", rate: "999999999999", source: "x" }])],
    ["bad currency", (b) => (b.currency = "usd")],
  ];
  for (const [name, f] of bad) {
    assert.throws(() => validateExpense(mutate(plainBody, f)), (e: unknown) => e instanceof ChainError && e.code === "bad_money", name);
  }
});

test("validateExpense: shapes", () => {
  const bad: Array<[string, (b: Record<string, unknown>) => void]> = [
    ["unknown key", (b) => (b.split = "equal")],
    ["unknown share key", (b) => ((b.paid as Array<Record<string, unknown>>)[0]!.name = "Ben")],
    ["desc empty", (b) => (b.desc = "")],
    ["desc long", (b) => (b.desc = "x".repeat(201))],
    ["no desc", (b) => delete b.desc],
    ["no owed", (b) => delete b.owed],
    ["empty paid", (b) => (b.paid = [])],
    ["null note", (b) => (b.note = null)],
    ["long note", (b) => (b.note = "x".repeat(1001))],
    ["day 29 Feb 2026", (b) => (b.date = "2026-02-29")],
    ["month 13", (b) => (b.date = "2026-13-01")],
    ["day 31 Nov", (b) => (b.date = "2026-11-31")],
    ["short month", (b) => (b.date = "2026-1-01")],
    ["datetime", (b) => (b.date = "2026-12-09T00:00:00Z")],
    ["member by name", (b) => (b.owed = [{ m: "Ana", amt: 3_000 }])],
    ["member m0", (b) => (b.owed = [{ m: "m0", amt: 3_000 }])],
    ["replaces 0", (b) => (b.replaces = 0)],
    ["fx source empty", (b) => (b.fx = [{ to: "EUR", rate: "0.9", source: "" }])],
    ["fx source long", (b) => (b.fx = [{ to: "EUR", rate: "0.9", source: "x".repeat(121) }])],
    ["fx bad as_of", (b) => (b.fx = [{ to: "EUR", rate: "0.9", source: "x", as_of: "yesterday" }])],
    ["fx unknown key", (b) => (b.fx = [{ to: "EUR", rate: "0.9", source: "x", via: "y" }])],
    ["fx number rate", (b) => (b.fx = [{ to: "EUR", rate: 0.9, source: "x" }])],
    ["array body", (b) => (b.paid = {})],
    ["string amount", (b) => (b.total = "3000")],
  ];
  for (const [name, f] of bad) {
    assert.throws(() => validateExpense(mutate(plainBody, f)), (e: unknown) => e instanceof ChainError && e.code === "bad_shape", name);
  }
  throwsCode(() => validateExpense(null as unknown as ExpenseBody), "bad_shape");
  throwsCode(() => validateExpense([] as unknown as ExpenseBody), "bad_shape");
});

test("validatePayment", () => {
  const good: PaymentBody = { from: BEN, to: ANA, currency: "ARS", amount: 5_967_213, date: "2026-12-10" };
  validatePayment(good);
  validatePayment({ ...good, fx: [{ to: "USD", rate: "0.000689", source: "Google Finance" }], note: "cash", replaces: 7 });
  throwsCode(() => validatePayment({ ...good, to: BEN }), "bad_money");
  throwsCode(() => validatePayment({ ...good, amount: 0 }), "bad_money");
  throwsCode(() => validatePayment({ ...good, amount: -1 }), "bad_money");
  throwsCode(() => validatePayment({ ...good, amount: 0.5 }), "bad_money");
  throwsCode(() => validatePayment({ ...good, amount: 1e13 + 1 }), "bad_money");
  throwsCode(() => validatePayment({ ...good, currency: "ars" }), "bad_money");
  throwsCode(() => validatePayment({ ...good, fx: [{ to: "ARS", rate: "1", source: "x" }] }), "bad_money");
  throwsCode(() => validatePayment({ ...good, date: "2026-02-30" }), "bad_shape");
  throwsCode(() => validatePayment({ ...good, from: "Ben" }), "bad_shape");
  throwsCode(() => validatePayment({ ...good, desc: "x" } as PaymentBody), "bad_shape");
});

test("optional time, end_date, kind, place: time HH:MM, end_date a real day, kind/place free text; no effect on money", () => {
  const b = plainBody();
  validateExpense({ ...b, time: "00:00", end_date: b.date, kind: "hotel", place: "Hotel Llao Llao, Bariloche" });
  validateExpense({ ...b, time: "23:59", end_date: "2027-12-10", kind: "Car rental (Hertz), 3 days" }); // 2026-12-09 + 366 days
  validateExpense({ ...b, date: "2028-02-29", end_date: "2029-03-01", kind: "Café ☕" }); // leap year: 366 days
  validateExpense({ ...b, kind: "k".repeat(60), place: "p".repeat(120), note: "n".repeat(1000) });
  validateExpense({ ...b, date: "0001-01-01", end_date: "0001-12-31" });
  const badShape: Array<[string, Partial<ExpenseBody> & Record<string, unknown>]> = [
    ["time 24:00", { time: "24:00" }],
    ["time 9:30", { time: "9:30" }],
    ["time 09:60", { time: "09:60" }],
    ["time with seconds", { time: "09:30:00" }],
    ["time number", { time: 930 as unknown as string }],
    ["end before date", { end_date: "2026-12-08" }],
    ["end 367 days on", { end_date: "2027-12-11" }],
    ["end not a day", { end_date: "2026-02-30" }],
    ["kind empty", { kind: "" }],
    ["kind long", { kind: "a".repeat(61) }],
    ["kind trailing space", { kind: "hotel " }],
    ["kind zero-width", { kind: "ho\u200btel" }],
    ["note long", { note: "n".repeat(1001) }],
    ["place empty", { place: "" }],
    ["place long", { place: "x".repeat(121) }],
    ["place bidi", { place: "Bariloche\u202e" }],
    ["place padded", { place: " Bariloche" }],
  ];
  for (const [name, over] of badShape) {
    assert.throws(() => validateExpense({ ...b, ...over } as ExpenseBody), (e: unknown) => e instanceof ChainError && e.code === "bad_shape", name);
  }
  // payments take time only
  const pay: PaymentBody = { from: BEN, to: ANA, currency: "USD", amount: 3_000, date: "2026-12-10" };
  validatePayment({ ...pay, time: "18:05" });
  throwsCode(() => validatePayment({ ...pay, time: "18:5" }), "bad_shape");
  for (const k of ["end_date", "kind", "place"]) throwsCode(() => validatePayment({ ...pay, [k]: "x" } as PaymentBody), "bad_shape");
  // no effect on the net
  const e = (body: ExpenseBody): Entry => ({ seq: 5, hash: "h5", ts: "2026-12-09T01:00:00.000Z", actor: BEN, kind: "expense", body, voided: null });
  assert.deepEqual(entryNet(e({ ...b, time: "12:00", kind: "food", place: "x" })), entryNet(e(b)));
});

test("the 1e11 cap: every amount, charged, and amount x rate; MAX_EVENTS x MAX_MINOR < 2^53", () => {
  assert.ok(MAX_EVENTS * MAX_MINOR < Number.MAX_SAFE_INTEGER);
  const pay: PaymentBody = { from: BEN, to: ANA, currency: "USD", amount: 1e11, date: "2026-12-10" };
  validatePayment(pay);
  throwsCode(() => validatePayment({ ...pay, amount: 1e11 + 1 }), "bad_money");
  const one = (amt: number): ExpenseBody => ({ desc: "Yacht", date: "2026-12-09", currency: "USD", total: amt, paid: [{ m: BEN, amt }], owed: [{ m: ANA, amt }] });
  validateExpense(one(1e11));
  throwsCode(() => validateExpense(one(1e11 + 1)), "bad_money");
  throwsCode(() => computeShares([{ label: "x", amt: 1e11 + 1, for: [ANA] }], 1e11 + 1), "bad_money");
  // charged at the cap is fine, one more is not; so is amount x rate without charged
  validateExpense({ ...one(1e11), fx: [{ to: "EUR", rate: rateFrom(1e11, "EUR", 1e11, "USD"), source: "bank", charged: 1e11 }] });
  throwsCode(() => validateExpense({ ...one(1e11), fx: [{ to: "EUR", rate: "1.00000000001", source: "bank", charged: 1e11 + 1 }] }), "bad_money");
  validateExpense({ ...one(1e11), fx: [{ to: "EUR", rate: "1", source: "x" }] });
  throwsCode(() => validateExpense({ ...one(1e11), fx: [{ to: "EUR", rate: "1.01", source: "x" }] }), "bad_money");
  validateExpense({ ...one(1e10), fx: [{ to: "JPY", rate: "1000", source: "x" }] }); // 1e8 USD -> 1e11 JPY: the cap
  throwsCode(() => validateExpense({ ...one(1e10), fx: [{ to: "JPY", rate: "1001", source: "x" }] }), "bad_money");
  const cash: CashBody = { member: ANA, currency: "ARS", amount: 1e11, cost_currency: "EUR", cost: 1e11, source: "x", date: "2026-12-08" };
  validateCash(cash);
  throwsCode(() => validateCash({ ...cash, amount: 1e11 + 1 }), "bad_money");
  throwsCode(() => validateCash({ ...cash, cost: 1e11 + 1 }), "bad_money");
  // entryNetFx refuses a charged past the cap too
  const e: Entry = { seq: 5, hash: "h5", ts: "2026-12-09T01:00:00.000Z", actor: BEN, kind: "payment", body: pay, voided: null };
  throwsCode(() => entryNetFx(e, { rate: "1", charged: 1e11 + 1 }, "EUR"), "bad_money");
});

test("row limits: 100 items, 50 paid or owed rows, 8 fx items, 16 lots", () => {
  const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `m${i + 1}`);
  const split = (n: number, what: "paid" | "owed"): ExpenseBody => {
    const rows = ids(n).map((m) => ({ m, amt: 100 }));
    const other = [{ m: "m1", amt: 100 * n }];
    return { desc: "Group dinner", date: "2026-12-09", currency: "USD", total: 100 * n, paid: what === "paid" ? rows : other, owed: what === "owed" ? rows : other };
  };
  validateExpense(split(50, "paid"));
  validateExpense(split(50, "owed"));
  throwsCode(() => validateExpense(split(51, "paid")), "bad_shape");
  throwsCode(() => validateExpense(split(51, "owed")), "bad_shape");
  const itemised = (n: number): ExpenseBody => {
    const items = Array.from({ length: n }, (_, i) => ({ label: `dish ${i}`, amt: 100, for: [ANA] }));
    return { desc: "Tapas", date: "2026-12-09", currency: "USD", total: 100 * n, paid: [{ m: BEN, amt: 100 * n }], items, owed: [{ m: ANA, amt: 100 * n }] };
  };
  validateExpense(itemised(100));
  throwsCode(() => validateExpense(itemised(101)), "bad_shape");
  const curs = ["EUR", "GBP", "JPY", "CHF", "ARS", "CLP", "BRL", "MXN", "CAD"];
  const fxs = (n: number) => curs.slice(0, n).map((to) => ({ to, rate: "2", source: "x" }));
  validateExpense({ ...plainBody(), fx: fxs(8) });
  throwsCode(() => validateExpense({ ...plainBody(), fx: fxs(9) }), "bad_shape");
  const lots = (n: number) => Array.from({ length: n }, (_, i) => ({ seq: 10 + i, amt: 1 }));
  validateExpense({ ...plainBody(), fx: [{ to: "EUR", rate: "0.9", source: "cash", lots: lots(16) }] });
  throwsCode(() => validateExpense({ ...plainBody(), fx: [{ to: "EUR", rate: "0.9", source: "cash", lots: lots(17) }] }), "bad_shape");
});

test("lots may be named on one fx item of an entry only", () => {
  const withLots = (to: string, seq: number) => ({ to, rate: "0.9", source: "cash", lots: [{ seq, amt: 1_000 }] });
  validateExpense({ ...plainBody(), fx: [withLots("EUR", 6), { to: "GBP", rate: "0.8", source: "x" }] });
  throwsCode(() => validateExpense({ ...plainBody(), fx: [withLots("EUR", 6), withLots("GBP", 6)] }), "bad_money");
  throwsCode(() => validateExpense({ ...plainBody(), fx: [withLots("EUR", 6), withLots("GBP", 7)] }), "bad_money");
  const pay: PaymentBody = { from: BEN, to: ANA, currency: "USD", amount: 3_000, date: "2026-12-10" };
  validatePayment({ ...pay, fx: [withLots("EUR", 6)] });
  throwsCode(() => validatePayment({ ...pay, fx: [withLots("EUR", 6), withLots("GBP", 7)] }), "bad_money");
});

test("free text: no control, invisible or bidi characters, no leading/trailing space, in every field", () => {
  const bad = ["\u0000", "\u0007", "\u007f", "\u0085", "\u00ad", "\u034f", "\u061c", "\u115f", "\u1160", "\u17b4", "\u17b5",
    "\u180b", "\u180e", "\u200b", "\u200d", "\u200e", "\u200f", "\u2028", "\u202a", "\u202e", "\u2060", "\u2066", "\u2069",
    "\u206f", "\u3164", "\ufe00", "\ufe0f", "\ufeff", "\uffa0", "\ufff9", "\ufffb", "\udb40\udc01", "\udb40\udc7f", "\udb43\udfff",
    "\ud800", "\udc00"];
  const fine = ["Café", "Ñandú", "東京", "😀", "İstanbul", " "];
  const fields: Array<[string, (b: Record<string, unknown>, s: string) => void]> = [
    ["desc", (b, s) => (b.desc = `Taxi${s}x`)],
    ["note", (b, s) => (b.note = `n${s}`)],
    ["tz", (b, s) => (b.tz = `Europe/Paris${s}`)],
    ["imported", (b, s) => (b.imported = `Splitwise${s}`)],
    ["fx source", (b, s) => (b.fx = [{ to: "EUR", rate: "0.9", source: `bank${s}` }])],
  ];
  for (const [field, set] of fields) {
    for (const s of bad) {
      assert.throws(() => validateExpense(mutate(plainBody, (b) => set(b, s))), (e: unknown) => e instanceof ChainError && e.code === "bad_shape", `${field} ${JSON.stringify(s)}`);
    }
    for (const s of fine) validateExpense(mutate(plainBody, (b) => set(b, s)));
  }
  // leading / trailing ASCII space; inner spaces are fine
  for (const desc of [" Taxi", "Taxi ", " "]) throwsCode(() => validateExpense({ ...plainBody(), desc }), "bad_shape");
  validateExpense({ ...plainBody(), desc: "Taxi to the airport" });
  validateExpense({ ...plainBody(), note: "" });
  // item labels, payment notes, cash source and note
  const items = [{ label: "wine\u202e", amt: 3_000, for: [ANA] }];
  throwsCode(() => validateExpense({ ...plainBody(), items, owed: [{ m: ANA, amt: 3_000 }] }), "bad_shape");
  const pay: PaymentBody = { from: BEN, to: ANA, currency: "USD", amount: 3_000, date: "2026-12-10" };
  throwsCode(() => validatePayment({ ...pay, note: "cash\u200b" }), "bad_shape");
  throwsCode(() => validatePayment({ ...pay, imported: "row 1\n" }), "bad_shape");
  const cash: CashBody = { member: ANA, currency: "ARS", amount: 1_000, cost_currency: "EUR", cost: 1_000, source: "ATM", date: "2026-12-08" };
  throwsCode(() => validateCash({ ...cash, source: "ATM\u2066" }), "bad_shape");
  throwsCode(() => validateCash({ ...cash, note: " x" }), "bad_shape");
});

// ------------------------------------------------------------------------------------------- rates + convertMinor

test("rate strings: canonical decimals only, > 0, <= 12 significant digits, <= 18 chars", () => {
  // significant digits = from the first to the last non-zero digit of the value
  const ok = ["1", "0.000689", "1450", "1.0", "1.50", "0.5", "10", "0.000000000001", "123456789012", "1234567.89012", "999999999999",
    "1000000000000" /* 1 significant digit */, "0.0000000000000001" /* 18 chars */, "12345678901200000" /* 12 sig, 17 chars */];
  for (const r of ok) assert.equal(convertMinor(0, "USD", "EUR", r), 0); // parses; 0 so even the huge rate fits
  const bad = ["0", "0.0", "0.000", "1e5", "1E5", " 1", "1 ", "1.", ".5", "00.1", "01", "-1", "+1", "1,5", "", "1.2.3", "0x1",
    "Infinity", "NaN", "1\n", "1234567890123" /* 13 sig */, "1.234567890123" /* 13 sig */,
    "0.00000000000000001" /* 19 chars */, "1".repeat(1000)];
  for (const r of bad) throwsCode(() => convertMinor(100, "USD", "EUR", r), "bad_money");
  throwsCode(() => convertMinor(100, "USD", "EUR", 0.5 as unknown as string), "bad_shape");
});

test("convertMinor: exponent differences ARS 2 -> CLP 0 -> KWD 3 and back", () => {
  // 123.45 ARS at 0.95 CLP/ARS = 117.2775 CLP -> 117
  assert.equal(convertMinor(12_345, "ARS", "CLP", "0.95"), 117);
  // 1,000,000 CLP at 0.000325 KWD/CLP = 325 KWD = 325,000 fils
  assert.equal(convertMinor(1_000_000, "CLP", "KWD", "0.000325"), 325_000);
  // 1.234 KWD at 3500 ARS/KWD = 4,319 ARS = 431,900 centavos
  assert.equal(convertMinor(1_234, "KWD", "ARS", "3500"), 431_900);
  // 0.001 KWD at 1 -> 0.001 USD -> rounds to 0 cents (0.1 of a cent)
  assert.equal(convertMinor(1, "KWD", "USD", "1"), 0);
  // 1 JPY at 0.0067 USD = 0.67 cents -> 1 cent
  assert.equal(convertMinor(1, "JPY", "USD", "0.0067"), 1);
  // same currency, rate 1: identity
  assert.equal(convertMinor(14_000_000, "ARS", "ARS", "1"), 14_000_000);
});

test("convertMinor: round half to even, symmetric for negatives", () => {
  // USD cents -> JPY at 1: 0.50 -> 0, 1.50 -> 2, 2.50 -> 2, 3.50 -> 4, 2.51 -> 3, 2.49 -> 2
  const cases: Array<[number, number]> = [[50, 0], [150, 2], [250, 2], [350, 4], [251, 3], [249, 2], [0, 0], [-50, 0], [-150, -2], [-250, -2], [-251, -3]];
  for (const [a, want] of cases) assert.equal(convertMinor(a, "USD", "JPY", "1"), want, `${a}`);
  // half at a deeper position: 3 cents * 0.5 = 1.5 cents -> 2; 5 cents * 0.5 = 2.5 -> 2
  assert.equal(convertMinor(3, "USD", "EUR", "0.5"), 2);
  assert.equal(convertMinor(5, "USD", "EUR", "0.5"), 2);
  // floats would get this wrong: 1.005 * 1000 style. 1,005 fils KWD -> USD at 1 = 100.5 cents -> 100 (even)
  assert.equal(convertMinor(1_005, "KWD", "USD", "1"), 100);
  assert.equal(convertMinor(1_015, "KWD", "USD", "1"), 102);
});

test("convertMinor: overflow throws, never loses precision", () => {
  throwsCode(() => convertMinor(1e13, "USD", "VND", "999999999999"), "bad_money");
  throwsCode(() => convertMinor(1.5, "USD", "EUR", "1"), "bad_money");
  throwsCode(() => convertMinor(2 ** 53, "USD", "EUR", "1"), "bad_money");
  // 1e13 cents at 900.123456789 into a 0-decimal currency: 9.00123456789e13 exact, still safe
  assert.equal(convertMinor(1e13, "USD", "JPY", "900.123456789"), 90_012_345_678_900);
});

test("entryNet / entryNetIn: payments", () => {
  const p = entry({ from: BEN, to: ANA, currency: "ARS", amount: 5_967_213, date: "2026-12-10" }, "payment", 7);
  assert.deepEqual(entryNet(p), { m1: -5_967_213, m2: 5_967_213 });
  // 59,672.13 ARS * 0.000689 = 41.1141 USD -> 41.11
  assert.deepEqual(entryNetIn(p, "USD", "0.000689"), { m1: -4_111, m2: 4_111 });
  // a payment converted to 0 leaves no rows
  const tiny = entry({ from: BEN, to: ANA, currency: "ARS", amount: 1, date: "2026-12-10" }, "payment", 8);
  assert.deepEqual(entryNetIn(tiny, "USD", "0.000689"), {});
});

test("entryNet: someone who paid for themselves only nets to zero (row dropped)", () => {
  const b: ExpenseBody = { desc: "Coffee", date: "2026-12-09", currency: "USD", total: 300, paid: [{ m: CY, amt: 300 }], owed: [{ m: CY, amt: 300 }] };
  assert.deepEqual(entryNet(entry(b, "expense")), {});
});

// ------------------------------------------------------------------------------------------- properties

test("property: apportion sums exactly and every part is within 1 unit of its exact share", () => {
  const r = prng(20261209);
  for (let n = 0; n < 4000; n++) {
    const k = int(r, 1, 9);
    const weights = Array.from({ length: k }, () => (r() < 0.25 ? 0 : amt(r, 13)));
    // (w): boolean, not an inferred type predicate: `w is 0` would narrow weights to 0[] inside the if
    if (weights.every((w): boolean => w === 0)) weights[int(r, 0, k - 1)] = amt(r, 6);
    const total = r() < 0.1 ? int(r, 0, Number.MAX_SAFE_INTEGER) : r() < 0.2 ? int(r, 0, 5) : amt(r, 13);
    const parts = apportion(total, weights);
    assert.equal(parts.length, k);
    assert.equal(sum(parts), BigInt(total));
    const W = sum(weights);
    parts.forEach((p, i) => {
      assert.ok(Number.isSafeInteger(p) && p >= 0);
      if (weights[i] === 0) assert.equal(p, 0);
      // |p - total*w/W| < 1  <=>  |p*W - total*w| < W
      const diff = BigInt(p) * W - BigInt(total) * BigInt(weights[i]!);
      assert.ok((diff < 0n ? -diff : diff) < W, `case ${n}: part ${i}`);
    });
    assert.deepEqual(apportion(total, weights), parts); // deterministic
  }
});

const POOL = ["m1", "m2", "m3", "m4", "m5", "m6", "m10", "m11"];

test("property: computeShares sums to total, no zero rows, first-appearance order; validateExpense agrees", () => {
  const r = prng(4242);
  for (let n = 0; n < 3000; n++) {
    const items: Item[] = Array.from({ length: int(r, 1, 6) }, (_, i) => ({
      label: `item ${i}`,
      amt: r() < 0.3 ? int(r, 1, 10) : amt(r, 9),
      for: subset(r, POOL),
    }));
    const S = Number(sum(items.map((i) => i.amt)));
    const mode = int(r, 0, 3);
    const total = mode === 0 ? S : mode === 1 ? S + int(r, 0, S) : mode === 2 ? int(r, 1, S) : int(r, 1, 3);
    const shares = computeShares(items, total);
    assert.equal(sum(shares.map((s) => s.amt)), BigInt(total));
    assert.ok(shares.every((s) => Number.isSafeInteger(s.amt) && s.amt > 0));
    assert.equal(new Set(shares.map((s) => s.m)).size, shares.length);
    const firstSeen = [...new Set(items.flatMap((i) => i.for))];
    const positions = shares.map((s) => firstSeen.indexOf(s.m));
    assert.ok(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]!)));
    if (total === S) {
      // no tip and no discount: each person owes exactly their item parts
      const sub = new Map<string, number>();
      for (const it of items) apportion(it.amt, it.for.map(() => 1)).forEach((p, i) => sub.set(it.for[i]!, (sub.get(it.for[i]!) ?? 0) + p));
      for (const s of shares) assert.equal(s.amt, sub.get(s.m));
    }

    const payers = subset(r, POOL).slice(0, 3);
    const paidAmts = apportion(total, payers.map(() => int(r, 1, 100)));
    const paid = payers.map((m, i) => ({ m, amt: paidAmts[i]! })).filter((s) => s.amt > 0);
    const body: ExpenseBody = { desc: "random", date: "2026-12-09", currency: pick(r, ["ARS", "CLP", "KWD", "USD"]), total, paid, items, owed: shares };
    validateExpense(body);
    if (shares.length >= 2 && shares[0]!.amt > 1) {
      const bent = structuredClone(body);
      bent.owed[0]!.amt -= 1;
      bent.owed[1]!.amt += 1;
      throwsCode(() => validateExpense(bent), "bad_money");
    }
  }
});

/** A random valid rate string, or null when the draw is not one. */
function randomRate(r: () => number): string | null {
  const digits = String(amt(r, 12));
  const shift = int(r, -12, 4); // places the decimal point
  let s: string;
  if (shift >= 0) s = digits + "0".repeat(Math.min(shift, 18 - digits.length));
  else {
    const p = digits.length + shift;
    s = p > 0 ? `${digits.slice(0, p)}.${digits.slice(p)}` : `0.${"0".repeat(-p)}${digits}`;
  }
  s = s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
  try {
    convertMinor(0, "USD", "EUR", s);
    return s;
  } catch {
    return null;
  }
}

test("property: converted entries sum to exactly zero and stay within 3 units of the exact value", () => {
  const r = prng(777);
  const curs = ["ARS", "CLP", "KWD", "USD", "JPY", "EUR", "BHD"];
  let ran = 0;
  for (let n = 0; n < 4000; n++) {
    const from = pick(r, curs);
    let to = pick(r, curs);
    if (to === from) to = from === "USD" ? "EUR" : "USD";
    const rate = randomRate(r);
    if (rate === null) continue;
    const total = amt(r, 12);
    let e: Entry;
    if (r() < 0.25) {
      const [a, b] = subset(r, POOL.slice(0, 4)).concat(POOL.slice(4)).slice(0, 2);
      e = entry({ from: a!, to: b!, currency: from, amount: total, date: "2026-12-09" }, "payment");
    } else {
      const payers = subset(r, POOL).slice(0, int(r, 1, 3));
      const owers = subset(r, POOL);
      const pa = apportion(total, payers.map(() => int(r, 1, 1000)));
      const oa = apportion(total, owers.map(() => (r() < 0.5 ? 1 : int(r, 1, 1_000_000))));
      e = entry(
        {
          desc: "random",
          date: "2026-12-09",
          currency: from,
          total,
          paid: payers.map((m, i) => ({ m, amt: pa[i]! })).filter((s) => s.amt > 0),
          owed: owers.map((m, i) => ({ m, amt: oa[i]! })).filter((s) => s.amt > 0),
        },
        "expense",
      );
    }
    let net: Record<string, number>;
    try {
      net = entryNetIn(e, to, rate);
    } catch (err) {
      // only an honest overflow may throw (huge amount times a huge rate)
      assert.ok(err instanceof ChainError && err.code === "bad_money");
      continue;
    }
    ran++;
    assert.equal(sum(Object.values(net)), 0n, `case ${n}`);
    assert.ok(Object.values(net).every((v) => Number.isSafeInteger(v) && v !== 0));
    // faithfulness: |net'[m] - net[m] * rate * 10^shift| <= 3 units
    const [ip, fp = ""] = rate.split(".");
    let N = BigInt(ip! + fp);
    let D = 10n ** BigInt(fp.length);
    const shift = exponentOf(to) - exponentOf(from);
    if (shift > 0) N *= 10n ** BigInt(shift);
    else D *= 10n ** BigInt(-shift);
    const orig = entryNet(e);
    for (const m of new Set([...Object.keys(orig), ...Object.keys(net)])) {
      const diff = BigInt(net[m] ?? 0) * D - BigInt(orig[m] ?? 0) * N;
      assert.ok((diff < 0n ? -diff : diff) <= 3n * D, `case ${n}: ${m}`);
    }
  }
  assert.ok(ran > 3000, `only ${ran} cases ran`);
});

// ------------------------------------------------------------------------------------------- cash, charged, rateFrom
//
// A worked case. Ana withdrew 1,000,000.00 ARS; the bank says it cost 400.00 EUR with the fee.
//   rate = 400 / 1,000,000 = 0.0004 EUR per ARS.
// The 140,000.00 ARS dinner is paid from that cash: charged = 400.00 * 140,000 / 1,000,000 = 56.00 EUR (5,600 cents).
// EUR shares: apportion(5,600, owed [2,065,574, 5,967,213, 5,967,213]), W = 14,000,000:
//   Ana: 5,600 * 2,065,574 = 11,567,214,400 / W =   826 rem  3,214,400
//   Ben: 5,600 * 5,967,213 = 33,416,392,800 / W = 2,386 rem 12,392,800
//   Cy : same                                     2,386 rem 12,392,800
//   bases 5,598 -> 2 cents left -> the two largest remainders, Ben then Cy -> 2,387 each.
// Owed in EUR: Ana 8.26, Ben 23.87, Cy 23.87 = 56.00 exactly. Net EUR: Ana +47.74, Ben -23.87, Cy -23.87.
// (By hand: 20,655.74 * 0.0004 = 8.2623; 59,672.13 * 0.0004 = 23.8689.)

const ATM: CashBody = {
  member: ANA,
  currency: "ARS",
  amount: 100_000_000,
  cost_currency: "EUR",
  cost: 40_000,
  source: "ATM Banco Nacion, Revolut, fee included",
  date: "2026-12-07",
};

function cashDinnerBody(): ExpenseBody {
  const b = dinnerBody();
  b.fx = [{ to: "EUR", rate: "0.0004", source: "cash: ATM #3", charged: 5_600, lots: [{ seq: 3, amt: 14_000_000 }] }];
  return b;
}

test("worked case: ATM cash at 400.00 EUR per 1,000,000.00 ARS, a cash dinner charged 56.00 EUR", () => {
  validateCash(ATM);
  assert.equal(rateFrom(ATM.cost, ATM.cost_currency, ATM.amount, ATM.currency), "0.0004");
  // what the server does for cash_from: the lot's cost share of the 140,000.00 used
  assert.equal(convertMinor(14_000_000, "ARS", "EUR", "0.0004"), 5_600);
  assert.equal(rateFrom(5_600, "EUR", 14_000_000, "ARS"), "0.0004");
  validateExpense(cashDinnerBody());
  const e = entry(cashDinnerBody(), "expense");
  const net = entryNetFx(e, cashDinnerBody().fx![0]!, "EUR");
  assert.deepEqual(net, { m1: 4_774, m2: -2_387, m3: -2_387 });
  // Ana paid 56.00 EUR and owes 8.26 of it; the three EUR shares sum to exactly 56.00
  assert.equal(5_600 - net.m1!, 826);
  assert.equal(826 + 2_387 + 2_387, 5_600);
  assert.equal(formatMinor(5_600, "EUR"), "56.00 EUR");
});

test("charged wins over the rate: the converted total is exactly what the bank took", () => {
  const e = entry(dinnerBody(), "expense");
  // the bank took 56.37 EUR, not 140,000 * 0.0004 = 56.00. owed' = apportion(5,637, owed):
  //   Ana 831 rem 9,640,638; Ben 2,402 rem 9,179,681; Cy 2,402 rem 9,179,681; 2 left -> Ana, then Ben (tie, lower index)
  assert.deepEqual(apportion(5_637, [2_065_574, 5_967_213, 5_967_213]), [832, 2_403, 2_402]);
  const net = entryNetFx(e, { rate: "0.0004", charged: 5_637 }, "EUR");
  assert.deepEqual(net, { m1: 5_637 - 832, m2: -2_403, m3: -2_402 });
  assert.equal(sum(Object.values(net)), 0n);
  // without charged the rate decides
  assert.deepEqual(entryNetFx(e, { rate: "0.0004" }, "EUR"), { m1: 4_774, m2: -2_387, m3: -2_387 });
  assert.deepEqual(entryNetIn(e, "EUR", "0.0004"), { m1: 4_774, m2: -2_387, m3: -2_387 });
  // a payment converts to exactly charged
  const p = entry({ from: BEN, to: ANA, currency: "ARS", amount: 5_967_213, date: "2026-12-10" }, "payment", 7);
  assert.deepEqual(entryNetFx(p, { rate: "0.0004", charged: 2_390 }, "EUR"), { m1: -2_390, m2: 2_390 });
  throwsCode(() => entryNetFx(e, { rate: "0.0004", charged: 0 }, "EUR"), "bad_money");
  throwsCode(() => entryNetFx(e, { rate: "0.0004", charged: 1.5 }, "EUR"), "bad_money");
});

test("a second lot at a better rate, one dinner drawing on both", () => {
  // Western Union: 500,000.00 ARS for 190.00 EUR -> 0.00038 EUR per ARS (better than the ATM's 0.0004)
  const wu: CashBody = { member: ANA, currency: "ARS", amount: 50_000_000, cost_currency: "EUR", cost: 19_000, source: "Western Union pickup", date: "2026-12-08" };
  validateCash(wu);
  assert.equal(rateFrom(wu.cost, wu.cost_currency, wu.amount, wu.currency), "0.00038");
  // asado 960,000.00 ARS: the ATM's last 860,000.00 + 100,000.00 from Western Union
  //   charged = 400.00 * 860,000 / 1,000,000 + 190.00 * 100,000 / 500,000 = 344.00 + 38.00 = 382.00 EUR
  //   rate = 382 / 960,000 = 0.000397916666666... -> 12 significant digits, half-even: 0.000397916666667
  assert.equal(convertMinor(86_000_000, "ARS", "EUR", "0.0004") + convertMinor(10_000_000, "ARS", "EUR", "0.00038"), 38_200);
  const rate = rateFrom(38_200, "EUR", 96_000_000, "ARS");
  assert.equal(rate, "0.000397916666667");
  const asado: ExpenseBody = {
    desc: "Asado",
    date: "2026-12-09",
    currency: "ARS",
    total: 96_000_000,
    paid: [{ m: ANA, amt: 96_000_000 }],
    owed: [{ m: ANA, amt: 32_000_000 }, { m: BEN, amt: 32_000_000 }, { m: CY, amt: 32_000_000 }],
    fx: [{ to: "EUR", rate, source: "cash: ATM #3 + WU #4", charged: 38_200, lots: [{ seq: 3, amt: 86_000_000 }, { seq: 4, amt: 10_000_000 }] }],
  };
  validateExpense(asado);
  // 382.00 / 3 = 127.333.. -> 127.34, 127.33, 127.33
  assert.deepEqual(entryNetFx(entry(asado, "expense", 7), asado.fx![0]!, "EUR"), { m1: 38_200 - 12_734, m2: -12_733, m3: -12_733 });
});

test("fx.charged and fx.lots validation", () => {
  const withFx = (fx: unknown) => mutate(dinnerBody, (b) => (b.fx = [fx]));
  const base = { to: "EUR", rate: "0.0004", source: "cash: ATM #3" };
  validateExpense(withFx({ ...base, charged: 5_600 }));
  validateExpense(withFx({ ...base, lots: [{ seq: 3, amt: 14_000_000 }] })); // lots without charged: bookkeeping only
  validateExpense(withFx({ ...base, charged: 5_600, lots: [{ seq: 3, amt: 1 }, { seq: 4, amt: 13_999_999 }] }));
  const money: Array<[string, unknown]> = [
    ["charged 0", { ...base, charged: 0 }],
    ["charged negative", { ...base, charged: -5_600 }],
    ["charged float", { ...base, charged: 56.5 }],
    ["charged huge", { ...base, charged: 1e13 + 1 }],
    ["rate not derived from charged", { ...base, charged: 5_637 }],
    ["lot twice", { ...base, lots: [{ seq: 3, amt: 1 }, { seq: 3, amt: 2 }] }],
    ["lot amt 0", { ...base, lots: [{ seq: 3, amt: 0 }] }],
    ["lot amt float", { ...base, lots: [{ seq: 3, amt: 0.5 }] }],
    ["lots past the total", { ...base, lots: [{ seq: 3, amt: 10_000_000 }, { seq: 4, amt: 4_000_001 }] }],
  ];
  for (const [name, fx] of money) {
    assert.throws(() => validateExpense(withFx(fx)), (e: unknown) => e instanceof ChainError && e.code === "bad_money", name);
  }
  const shape: Array<[string, unknown]> = [
    ["charged string", { ...base, charged: "56.00" }],
    ["lots empty", { ...base, lots: [] }],
    ["lots not a list", { ...base, lots: { seq: 3, amt: 1 } }],
    ["lot seq 0", { ...base, lots: [{ seq: 0, amt: 1 }] }],
    ["lot seq float", { ...base, lots: [{ seq: 3.5, amt: 1 }] }],
    ["lot unknown key", { ...base, lots: [{ seq: 3, amt: 1, cost: 1 }] }],
    ["lot missing amt", { ...base, lots: [{ seq: 3 }] }],
    ["rate missing", { to: "EUR", source: "x", charged: 5_600 }],
  ];
  for (const [name, fx] of shape) {
    assert.throws(() => validateExpense(withFx(fx)), (e: unknown) => e instanceof ChainError && e.code === "bad_shape", name);
  }
  // payments: lots are capped by the amount
  const pay: PaymentBody = { from: BEN, to: ANA, currency: "ARS", amount: 1_000, date: "2026-12-10" };
  validatePayment({ ...pay, fx: [{ to: "EUR", rate: rateFrom(1, "EUR", 1_000, "ARS"), source: "x", charged: 1, lots: [{ seq: 3, amt: 1_000 }] }] });
  throwsCode(() => validatePayment({ ...pay, fx: [{ to: "EUR", rate: "0.001", source: "x", lots: [{ seq: 3, amt: 1_001 }] }] }), "bad_money");
});

test("rateFrom: 12 significant digits half-even, at most 16 decimals, no trailing zeros", () => {
  assert.equal(rateFrom(40_000, "EUR", 100_000_000, "ARS"), "0.0004");
  assert.equal(rateFrom(100, "EUR", 300, "USD"), "0.333333333333");
  assert.equal(rateFrom(200, "EUR", 300, "USD"), "0.666666666667");
  assert.equal(rateFrom(300, "EUR", 300, "USD"), "1");
  assert.equal(rateFrom(145_000, "ARS", 100, "USD"), "1450");
  assert.equal(rateFrom(325_000, "KWD", 1_000_000, "CLP"), "0.000325"); // 325 KWD for 1,000,000 CLP
  assert.equal(rateFrom(1_000_000, "CLP", 1_000, "KWD"), "1000000"); // 1,000,000 CLP for 1 KWD
  // exactly half at the 13th digit: to even
  assert.equal(rateFrom(1_234_567_890_125, "JPY", 10_000_000_000_000, "JPY"), "0.123456789012");
  assert.equal(rateFrom(1_234_567_890_135, "JPY", 10_000_000_000_000, "JPY"), "0.123456789014");
  // large: 1e13 VND for 0.001 KWD = 1e16, 1 significant digit, 17 chars
  assert.equal(rateFrom(10_000_000_000_000, "VND", 1, "KWD"), "10000000000000000");
  // tiny: capped at 16 decimals so the rate still fits 18 characters
  assert.equal(rateFrom(1, "EUR", 300_000_000_000, "VND"), "0.0000000000000333");
  assert.equal(rateFrom(1, "KWD", 10_000_000_000_000, "JPY"), "0.0000000000000001");
  throwsCode(() => rateFrom(1, "KWD", 4_000_000_000_000_000, "JPY"), "bad_money"); // 2.5e-19 -> would be "0"
  throwsCode(() => rateFrom(0, "EUR", 100, "ARS"), "bad_money");
  throwsCode(() => rateFrom(-1, "EUR", 100, "ARS"), "bad_money");
  throwsCode(() => rateFrom(1, "EUR", 0, "ARS"), "bad_money");
  throwsCode(() => rateFrom(1.5, "EUR", 100, "ARS"), "bad_money");
  throwsCode(() => rateFrom(1, "eur", 100, "ARS"), "bad_money");
});

test("validateCash", () => {
  validateCash(ATM);
  validateCash({ ...ATM, note: "fee 12 EUR", replaces: 3 });
  const money: Array<[string, Record<string, unknown>]> = [
    ["same currency", { cost_currency: "ARS" }],
    ["amount 0", { amount: 0 }],
    ["cost 0", { cost: 0 }],
    ["cost float", { cost: 400.5 }],
    ["amount huge", { amount: 1e13 + 1 }],
    ["bad currency", { currency: "ars" }],
  ];
  for (const [name, patch] of money) {
    assert.throws(() => validateCash({ ...ATM, ...patch } as CashBody), (e: unknown) => e instanceof ChainError && e.code === "bad_money", name);
  }
  const shape: Array<[string, Record<string, unknown>]> = [
    ["member by name", { member: "Ana" }],
    ["source empty", { source: "" }],
    ["source long", { source: "x".repeat(121) }],
    ["bad date", { date: "2026-02-30" }],
    ["note null", { note: null }],
    ["replaces 0", { replaces: 0 }],
    ["unknown key", { fee: 1_200 }],
    ["missing source", { source: undefined }],
  ];
  for (const [name, patch] of shape) {
    assert.throws(() => validateCash({ ...ATM, ...patch } as CashBody), (e: unknown) => e instanceof ChainError && e.code === "bad_shape", name);
  }
});

test("property: rateFrom always gives a valid stored rate within half a unit in its last digit", () => {
  const r = prng(99);
  const curs = ["ARS", "CLP", "KWD", "USD", "JPY", "EUR", "BHD", "VND"];
  for (let n = 0; n < 3000; n++) {
    const cost = amt(r, 13);
    const amount = amt(r, 13);
    const cc = pick(r, curs);
    const c = pick(r, curs);
    const s = rateFrom(cost, cc, amount, c);
    convertMinor(0, "USD", "EUR", s); // parses as a valid fx rate (<= 18 chars, <= 12 significant digits, > 0)
    assert.ok(!/\.\d*0$/.test(s) && !s.endsWith("."), s);
    const [ip, fp = ""] = s.split(".");
    const A = BigInt(ip! + fp);
    const a = 10n ** BigInt(fp.length);
    const N = BigInt(cost) * 10n ** BigInt(exponentOf(c));
    const D = BigInt(amount) * 10n ** BigInt(exponentOf(cc));
    const diff0 = A * D - N * a;
    const diff = diff0 < 0n ? -diff0 : diff0;
    // |s - N/D| <= max(5e-12 * N/D, 5e-17)
    assert.ok(diff * 10n ** 12n <= 5n * N * a || diff * 10n ** 17n <= 5n * a * D, `case ${n}: ${cost} ${cc} / ${amount} ${c} -> ${s}`);
  }
});
