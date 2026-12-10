import { test } from "node:test";
import assert from "node:assert/strict";
import { balances, cashLots, convertedView, liveLotSeq, mainCurrencyOf, mergeNet, simplify } from "../src/core/ledger.ts";
import { apportion, computeShares, formatMinor, rateFrom, validateCash, validateExpense, validatePayment } from "../src/core/money.ts";
import { ChainError } from "../src/core/errors.ts";
import type { CashBody, CashLot, Entry, ExpenseBody, Fx, Item, Member, MemberId, Net, PaymentBody, State, Transfer, Voided } from "../src/core/types.ts";

// State and Entry values are built by hand (no chain fold). Fixture people: Ana = m1, Ben = m2, Cy = m3.
const ANA = "m1";
const BEN = "m2";
const CY = "m3";
const NAMES: Record<string, string> = { m1: "Ana", m2: "Ben", m3: "Cy" };

function member(id: MemberId, name: string, seq: number): Member {
  return { id, name, admin: id === "m1", passkey: null, pkh: null, invited_seq: seq, joined_seq: seq, removed_seq: null, confirmed_seq: seq };
}

function makeState(entries: Entry[], cash: CashLot[] = []): State {
  return {
    group: "g_test_0123456789ab",
    name: "Buenos Aires trip",
    origin: "https://chit.example",
    rp_id: "chit.example",
    view_hash: "vh",
    head: { seq: 99, hash: "h99", ts: "2026-12-09T23:00:00.000Z" },
    members: [member(ANA, "Ana", 1), member(BEN, "Ben", 2), member(CY, "Cy", 3)],
    sessions: [],
    invites: [],
    entries,
    cash,
    assumptions: [],
    together: [],
  };
}

const TS = "2026-12-09T01:00:00.000Z";
const VOIDED = (by: number, replaced = false): Voided =>
  replaced ? { by_seq: by, actor: ANA, ts: TS, replaced_by: by } : { by_seq: by, actor: ANA, ts: TS, reason: "logged twice" };

/** A validated expense entry (the fixture is checked by the real rules first). */
function expense(seq: number, body: ExpenseBody, voided: Voided | null = null): Entry {
  validateExpense(body);
  return { seq, hash: `h${seq}`, ts: TS, actor: body.paid[0]!.m, kind: "expense", body, voided };
}
function payment(seq: number, body: PaymentBody, voided: Voided | null = null): Entry {
  validatePayment(body);
  return { seq, hash: `h${seq}`, ts: TS, actor: body.from, kind: "payment", body, voided };
}
function lot(seq: number, body: CashBody, voided: Voided | null = null): CashLot {
  validateCash(body);
  return { seq, hash: `h${seq}`, ts: TS, actor: body.member, body, voided };
}

function throwsCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof ChainError && e.code === code);
}
function total(net: Net): bigint {
  return Object.values(net).reduce((s, v) => s + BigInt(v), 0n);
}
function say(t: Transfer, cur: string): string {
  const who = (k: string) => k.split("+").map((m) => NAMES[m] ?? m).join(" + ");
  return `${who(t.from)} pays ${who(t.to)} ${formatMinor(t.amount, cur)}`;
}

// ------------------------------------------------------------------------------------------- the real dinner
//
// 140,000.00 ARS, tip included; empanadas 18,000.00 for Ana; the rest 104,000.00 for Ben and Cy together; Ana paid;
// fx 0.000689 USD per ARS from Google Finance. Shares (worked by hand in test/money.test.ts):
//   Ana 20,655.74, Ben 59,672.13, Cy 59,672.13 ARS.  Net ARS: Ana +119,344.26, Ben -59,672.13, Cy -59,672.13.
//   In USD: total 96.46; owed 14.23 / 41.12 / 41.11 (the odd cent goes to Ben: tie with Cy, lower index).
//   Net USD: Ana +82.23, Ben -41.12, Cy -41.11.

const DINNER_ITEMS: Item[] = [
  { label: "empanadas", amt: 1_800_000, for: [ANA] },
  { label: "the rest", amt: 10_400_000, for: [BEN, CY] },
];
const GOOGLE: Fx = { to: "USD", rate: "0.000689", source: "Google Finance", as_of: "2026-12-08" };
const ATM: CashBody = { member: ANA, currency: "ARS", amount: 100_000_000, cost_currency: "EUR", cost: 40_000, source: "ATM Banco Nacion, Revolut, fee included", date: "2026-12-07" };
const WU: CashBody = { member: ANA, currency: "ARS", amount: 50_000_000, cost_currency: "EUR", cost: 19_000, source: "Western Union pickup", date: "2026-12-08" };

/** The dinner body; `fx` null = no fx recorded. */
function dinner(fx: Fx[] | null = [GOOGLE]): ExpenseBody {
  const b: ExpenseBody = {
    desc: "Dinner, tip included",
    date: "2026-12-08",
    currency: "ARS",
    total: 14_000_000,
    paid: [{ m: ANA, amt: 14_000_000 }],
    items: DINNER_ITEMS,
    owed: computeShares(DINNER_ITEMS, 14_000_000),
  };
  if (fx) b.fx = fx;
  return b;
}

test("real dinner: balances in ARS, converted view in USD, simplify", () => {
  const state = makeState([expense(5, dinner())]);
  assert.deepEqual(dinner().owed, [{ m: ANA, amt: 2_065_574 }, { m: BEN, amt: 5_967_213 }, { m: CY, amt: 5_967_213 }]);

  const bal = balances(state);
  assert.deepEqual(bal, { ARS: { m1: 11_934_426, m2: -5_967_213, m3: -5_967_213 } });
  const ars = simplify(bal.ARS!);
  assert.deepEqual(ars, [
    { from: BEN, to: ANA, amount: 5_967_213 },
    { from: CY, to: ANA, amount: 5_967_213 },
  ]);
  assert.deepEqual(ars.map((t) => say(t, "ARS")), ["Ben pays Ana 59,672.13 ARS", "Cy pays Ana 59,672.13 ARS"]);

  const usd = convertedView(state, "USD");
  assert.deepEqual(usd, {
    currency: "USD",
    net: { m1: 8_223, m2: -4_112, m3: -4_111 },
    unconverted: {},
    missing: [],
    used: [{ from: "ARS", entries: 1, rates: [{ rate: "0.000689", source: "Google Finance", entries: 1 }] }],
  });
  assert.deepEqual(simplify(usd.net).map((t) => say(t, "USD")), ["Ben pays Ana 41.12 USD", "Cy pays Ana 41.11 USD"]);

  // the view in the entry's own currency is just the balance
  assert.deepEqual(convertedView(state, "ARS").net, bal.ARS);
});

test("Ben and Cy taken together: one line in ARS and in USD", () => {
  const state = makeState([expense(5, dinner())]);
  const together = [[BEN, CY]];
  const ars = mergeNet(balances(state).ARS!, together);
  assert.deepEqual(ars, { m1: 11_934_426, "m2+m3": -11_934_426 });
  assert.deepEqual(simplify(ars), [{ from: "m2+m3", to: ANA, amount: 11_934_426 }]);
  assert.deepEqual(simplify(ars).map((t) => say(t, "ARS")), ["Ben + Cy pays Ana 119,344.26 ARS"]);
  // in USD the 1-cent Ben/Cy rounding difference disappears inside the party
  const usd = mergeNet(convertedView(state, "USD").net, together);
  assert.deepEqual(usd, { m1: 8_223, "m2+m3": -8_223 });
  assert.deepEqual(simplify(usd), [{ from: "m2+m3", to: ANA, amount: 8_223 }]);
  // listed order names the key
  assert.deepEqual(mergeNet(balances(state).ARS!, [[CY, BEN]]), { m1: 11_934_426, "m3+m2": -11_934_426 });
  // the state's parties are not applied by balances(): views merge explicitly
  assert.deepEqual(balances({ ...makeState([expense(5, dinner())]), together }), balances(state));
});

test("mergeNet: a party that cancels out disappears; others unchanged; sum kept; bad parties throw", () => {
  const net: Net = { m1: 1_000, m2: -400, m3: 400, m4: -1_000 };
  assert.deepEqual(mergeNet(net, [[BEN, CY]]), { m1: 1_000, m4: -1_000 });
  assert.deepEqual(mergeNet(net, [[ANA, "m4"]]), { m2: -400, m3: 400 });
  assert.deepEqual(mergeNet(net, [[BEN, "m5"]]), { m1: 1_000, "m2+m5": -400, m3: 400, m4: -1_000 }); // m5 has no row
  assert.deepEqual(mergeNet(net, []), net);
  assert.deepEqual(mergeNet({ m1: 0, m2: 5, m3: -5 }, []), { m2: 5, m3: -5 }); // zero rows dropped
  assert.deepEqual(mergeNet(net, [[ANA, BEN], [CY, "m4"]]), { "m1+m2": 600, "m3+m4": -600 });
  assert.equal(total(mergeNet(net, [[BEN, "m4"]])), 0n);
  // one-member party: just that member
  assert.deepEqual(mergeNet(net, [[BEN]]), net);
  throwsCode(() => mergeNet(net, [[BEN, CY], [CY, "m4"]]), "bad_shape"); // Cy in two parties
  throwsCode(() => mergeNet(net, [[BEN, BEN]]), "bad_shape");
  throwsCode(() => mergeNet(net, [[]]), "bad_shape");
  throwsCode(() => mergeNet(net, [["Ben", CY]]), "bad_shape");
  throwsCode(() => mergeNet(net, "m2+m3" as unknown as MemberId[][]), "bad_shape");
  throwsCode(() => mergeNet({ m1: 0.5, m2: -0.5 }, []), "bad_money");
});

// ------------------------------------------------------------------------------------------- simplify

test("simplify: largest debtor pays largest creditor; ties to the lower member number, m2 before m10", () => {
  assert.deepEqual(simplify({ m10: -100, m1: 200, m2: -100 }), [
    { from: "m2", to: "m1", amount: 100 },
    { from: "m10", to: "m1", amount: 100 },
  ]);
  assert.deepEqual(simplify({ m10: 100, m2: 100, m1: -200 }), [
    { from: "m1", to: "m2", amount: 100 },
    { from: "m1", to: "m10", amount: 100 },
  ]);
  // party keys sort as their first member: "m2+m3" as m2, "m3+m2" as m3
  assert.deepEqual(simplify({ m10: -100, "m2+m3": -100, m1: 200 })[0], { from: "m2+m3", to: "m1", amount: 100 });
  assert.deepEqual(simplify({ m4: -100, "m3+m2": -100, m1: 200 })[0], { from: "m3+m2", to: "m1", amount: 100 });
  assert.deepEqual(simplify({ m11: -100, "m10+m2": -100, m1: 200 })[0], { from: "m10+m2", to: "m1", amount: 100 });
  // the larger amount goes first
  assert.deepEqual(simplify({ m1: 500, m2: -100, m3: -400 }), [
    { from: "m3", to: "m1", amount: 400 },
    { from: "m2", to: "m1", amount: 100 },
  ]);
  // m3 (tie with m4) pays m1 250; then m4 pays m2 200; then m4 pays m1 50: n - 1 = 3 transfers
  assert.deepEqual(simplify({ m1: 300, m2: 200, m3: -250, m4: -250 }), [
    { from: "m3", to: "m1", amount: 250 },
    { from: "m4", to: "m2", amount: 200 },
    { from: "m4", to: "m1", amount: 50 },
  ]);
  assert.deepEqual(simplify({}), []);
  assert.deepEqual(simplify({ m1: 0, m2: 0 }), []);
  // huge but safe amounts stay exact
  const M = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(simplify({ m1: M, m2: -M }), [{ from: "m2", to: "m1", amount: M }]);
});

test("simplify: refuses nets that do not sum to zero or are not whole numbers", () => {
  throwsCode(() => simplify({ m1: 100, m2: -99 }), "bad_money");
  throwsCode(() => simplify({ m1: 100 }), "bad_money");
  throwsCode(() => simplify({ m1: 0.5, m2: -0.5 }), "bad_money");
  throwsCode(() => simplify({ m1: "100", m2: -100 } as unknown as Net), "bad_money");
  throwsCode(() => simplify({ m1: 2 ** 53, m2: -(2 ** 53) }), "bad_money");
  throwsCode(() => simplify(null as unknown as Net), "bad_shape");
});

// ------------------------------------------------------------------------------------------- balances

test("balances: voided and replaced entries do not count; zero rows and empty currencies dropped", () => {
  const taxi: ExpenseBody = { desc: "Taxi", date: "2026-12-08", currency: "USD", total: 3_000, paid: [{ m: BEN, amt: 3_000 }], owed: [{ m: ANA, amt: 1_500 }, { m: CY, amt: 1_500 }] };
  const wrongPay: PaymentBody = { from: BEN, to: ANA, currency: "ARS", amount: 5_000_000, date: "2026-12-09" };
  const rightPay: PaymentBody = { ...wrongPay, amount: 5_967_213, replaces: 8 };
  const coffee: ExpenseBody = { desc: "Coffee", date: "2026-12-09", currency: "EUR", total: 450, paid: [{ m: CY, amt: 450 }], owed: [{ m: CY, amt: 450 }] };
  const state = makeState([
    expense(5, dinner()),
    expense(6, taxi, VOIDED(7)),
    payment(8, wrongPay, VOIDED(9, true)),
    payment(9, rightPay),
    expense(10, coffee),
  ]);
  // Ben settled his part: only Cy still owes Ana. No USD (voided), no EUR (Cy paid for herself only).
  assert.deepEqual(balances(state), { ARS: { m1: 5_967_213, m3: -5_967_213 } });
  assert.deepEqual(simplify(balances(state).ARS!), [{ from: CY, to: ANA, amount: 5_967_213 }]);
  // un-voiding the taxi brings USD back
  const live = makeState([expense(5, dinner()), expense(6, taxi)]);
  assert.deepEqual(balances(live).USD, { m1: -1_500, m2: 3_000, m3: -1_500 });
  assert.deepEqual(balances(makeState([])), {});
});

// ------------------------------------------------------------------------------------------- the main currency

/** A plain expense: `whole` units of `cur`, Ana paid, split between Ana and Ben; `imported` marks it imported. */
function plain(seq: number, cur: string, imported = false, voided: Voided | null = null): Entry {
  const total = cur === "CLP" ? 1_000 : 10_000;
  const body: ExpenseBody = {
    desc: `thing ${seq}`,
    date: "2026-12-08",
    currency: cur,
    total,
    paid: [{ m: ANA, amt: total }],
    owed: [{ m: ANA, amt: total / 2 }, { m: BEN, amt: total / 2 }],
  };
  if (imported) body.imported = `Splitwise export, row ${seq}`;
  return expense(seq, body, voided);
}

test("mainCurrencyOf: 5 imported in USD and 7 logged here in ARS -> USD, the imported history's currency", () => {
  const entries = [1, 2, 3, 4, 5].map((s) => plain(s, "USD", true)).concat([6, 7, 8, 9, 10, 11, 12].map((s) => plain(s, "ARS")));
  assert.deepEqual(mainCurrencyOf(makeState(entries)), { currency: "USD", how: "imported" });
});

test("mainCurrencyOf: imported in two currencies and more ARS -> ARS, the currency most entries are in", () => {
  const entries = [plain(1, "USD", true), plain(2, "EUR", true), plain(3, "USD", true), plain(4, "ARS"), plain(5, "ARS"), plain(6, "ARS")];
  assert.deepEqual(mainCurrencyOf(makeState(entries)), { currency: "ARS", how: "most" });
});

test("mainCurrencyOf: no imports -> the currency most live entries are in; a tie goes to the newest entry's", () => {
  assert.equal(mainCurrencyOf(makeState([])), undefined);
  assert.deepEqual(mainCurrencyOf(makeState([plain(1, "CLP"), plain(2, "ARS"), plain(3, "CLP")])), { currency: "CLP", how: "most" });
  // two each: the newest entry is ARS
  assert.deepEqual(mainCurrencyOf(makeState([plain(1, "CLP"), plain(2, "ARS"), plain(3, "CLP"), plain(4, "ARS")])), { currency: "ARS", how: "most" });
  assert.deepEqual(mainCurrencyOf(makeState([plain(1, "ARS"), plain(2, "CLP"), plain(3, "ARS"), plain(4, "CLP")])), { currency: "CLP", how: "most" });
  // two each, and the newest entry is a third currency: the tied one whose own newest entry is newer
  assert.deepEqual(mainCurrencyOf(makeState([plain(1, "CLP"), plain(2, "ARS"), plain(3, "ARS"), plain(4, "CLP"), plain(5, "EUR")])), { currency: "CLP", how: "most" });
  // voided and replaced entries do not count, nor does a voided import
  const voidedOnes = [plain(1, "ARS"), plain(2, "CLP", false, VOIDED(9)), plain(3, "CLP", false, VOIDED(9, true)), plain(4, "USD", true, VOIDED(9)), plain(5, "EUR", true)];
  assert.deepEqual(mainCurrencyOf(makeState(voidedOnes)), { currency: "EUR", how: "imported" });
});

test("mainCurrencyOf: a main currency a note chose wins over every fallback, even one nothing is paid in", () => {
  const entries = [1, 2, 3].map((s) => plain(s, "USD", true)).concat([plain(4, "ARS")]);
  const note = { seq: 6, actor: BEN, ts: TS, text: "Main currency: CLP", main_currency: "CLP" };
  const st: State = { ...makeState(entries), mainCurrency: "CLP", assumptions: [{ seq: 5, actor: ANA, ts: TS, text: "Ben and Cy share a room" }, note] };
  assert.deepEqual(mainCurrencyOf(st), { currency: "CLP", how: "set", note });
  // with nothing logged too
  assert.deepEqual(mainCurrencyOf({ ...makeState([]), mainCurrency: "EUR", assumptions: [] }), { currency: "EUR", how: "set", note: null });
});

test("balances and views never mutate the state", () => {
  const state = makeState([expense(5, dinner()), expense(6, dinner(null))], [lot(3, ATM)]);
  const before = structuredClone(state);
  balances(state);
  convertedView(state, "USD", { ARS: { rate: "0.0007", source: "test" } });
  cashLots(state);
  mergeNet(balances(state).ARS!, [[BEN, CY]]);
  assert.deepEqual(state, before);
});

// ------------------------------------------------------------------------------------------- convertedView

test("convertedView: recorded rate, then a supplied rate, else unconverted; exponents ARS 2, CLP 0, KWD 3", () => {
  // CLP 30,000 dinner paid by Ben, equal split, no rate recorded
  const clp: ExpenseBody = { desc: "Completos", date: "2026-12-10", currency: "CLP", total: 30_000, paid: [{ m: BEN, amt: 30_000 }], owed: [{ m: ANA, amt: 10_000 }, { m: BEN, amt: 10_000 }, { m: CY, amt: 10_000 }] };
  // Cy pays Ana 20.00 USD
  const usdPay: PaymentBody = { from: CY, to: ANA, currency: "USD", amount: 2_000, date: "2026-12-10" };
  // KWD 12.000 paid by Ana for Ben and Cy, rate 3.25 USD per KWD: 12.000 * 3.25 = 39.00 USD (3,900 cents)
  const kwd: ExpenseBody = { desc: "Airport", date: "2026-12-11", currency: "KWD", total: 12_000, paid: [{ m: ANA, amt: 12_000 }], owed: [{ m: BEN, amt: 6_000 }, { m: CY, amt: 6_000 }], fx: [{ to: "USD", rate: "3.25", source: "bank app" }] };
  const state = makeState([expense(5, dinner()), expense(6, clp), payment(7, usdPay), expense(8, kwd)]);

  // dinner {Ana 8,223, Ben -4,112, Cy -4,111} + payment {Ana -2,000, Cy +2,000} + KWD {Ana 3,900, Ben -1,950, Cy -1,950}
  const v = convertedView(state, "USD");
  assert.deepEqual(v.net, { m1: 10_123, m2: -6_062, m3: -4_061 });
  assert.deepEqual(v.unconverted, { CLP: { m1: -10_000, m2: 20_000, m3: -10_000 } });
  assert.deepEqual(v.missing, [6]);
  assert.deepEqual(v.used, [
    { from: "ARS", entries: 1, rates: [{ rate: "0.000689", source: "Google Finance", entries: 1 }] },
    { from: "KWD", entries: 1, rates: [{ rate: "3.25", source: "bank app", entries: 1 }] },
  ]);

  // a supplied CLP rate (view only): 30,000 CLP * 0.00105 = 31.50 USD -> 10.50 each, Ben +21.00.
  // A supplied ARS rate is ignored: the dinner's recorded rate wins.
  const w = convertedView(state, "USD", { CLP: { rate: "0.00105", source: "xe.com mid-market" }, ARS: { rate: "0.001", source: "ignored" } });
  assert.deepEqual(w.net, { m1: 10_123 - 1_050, m2: -6_062 + 2_100, m3: -4_061 - 1_050 });
  assert.deepEqual(w.unconverted, {});
  assert.deepEqual(w.missing, []);
  assert.deepEqual(w.used.map((u) => [u.from, u.rates.map((r) => r.source)]), [["ARS", ["Google Finance"]], ["CLP", ["xe.com mid-market"]], ["KWD", ["bank app"]]]);
  assert.equal(total(w.net), 0n);

  // into CLP nothing has a rate except CLP itself
  const c = convertedView(state, "CLP");
  assert.deepEqual(c.net, { m1: -10_000, m2: 20_000, m3: -10_000 });
  assert.deepEqual(c.missing, [5, 7, 8]);
  assert.deepEqual(Object.keys(c.unconverted), ["ARS", "KWD", "USD"]);
  assert.deepEqual(c.unconverted.KWD, { m1: 12_000, m2: -6_000, m3: -6_000 });

  // into KWD with supplied rates from ARS (2 decimals -> 3) and USD
  const k = convertedView(state, "KWD", { ARS: { rate: "0.000212", source: "test" }, USD: { rate: "0.307", source: "test" }, CLP: { rate: "0.000325", source: "test" } });
  assert.equal(total(k.net), 0n);
  assert.deepEqual(k.missing, []);
  // ARS dinner: 140,000.00 * 0.000212 = 29.680 KWD = 29,680 fils; CLP: 30,000 * 0.000325 = 9.750 KWD = 9,750 fils
  assert.equal(k.used.find((u) => u.from === "ARS")!.entries, 1);
});

test("convertedView: bad arguments throw", () => {
  const state = makeState([expense(5, dinner())]);
  throwsCode(() => convertedView(state, "usd"), "bad_money");
  throwsCode(() => convertedView(state, "EUR", { ARS: { rate: "1e5", source: "x" } }), "bad_money");
  throwsCode(() => convertedView(state, "EUR", { ARS: { rate: "0", source: "x" } }), "bad_money");
  throwsCode(() => convertedView(state, "EUR", { ars: { rate: "0.001", source: "x" } }), "bad_money");
  throwsCode(() => convertedView(state, "EUR", { ARS: { rate: "0.001", source: "" } }), "bad_shape");
  throwsCode(() => convertedView(state, "EUR", { ARS: null } as unknown as Record<string, { rate: string; source: string }>), "bad_shape");
});

test("convertedView: a supplied rate that would take an entry past 1e11 leaves it unconverted, never throws", () => {
  const state = makeState([expense(5, dinner()), payment(6, { from: BEN, to: ANA, currency: "ARS", amount: 10, date: "2026-12-10" })]);
  // 14,000,000 ARS minor at 999999999999 into VND: ~1.4e17, past 2^53 (this used to throw)
  const huge = convertedView(state, "VND", { ARS: { rate: "999999999999", source: "x" } });
  assert.deepEqual(huge.missing, [5]); // the dinner stays in ARS; the 0.10 ARS payment converts to exactly 1e11 VND
  assert.deepEqual(huge.unconverted, { ARS: { m1: 11_934_426, m2: -5_967_213, m3: -5_967_213 } });
  assert.deepEqual(huge.net, { m1: -100_000_000_000, m2: 100_000_000_000 });
  // just past the cap (but a safe integer): also unconverted; at the cap: converted (EUR: the dinner has no EUR fx)
  const past = convertedView(state, "EUR", { ARS: { rate: "7142.86", source: "x" } }); // 140,000.00 ARS -> 1,000,000,400.00 EUR
  assert.deepEqual(past.missing, [5]);
  const at = convertedView(state, "EUR", { ARS: { rate: "7142.857", source: "x" } }); // -> 999,999,980.00 EUR
  assert.deepEqual(at.missing, []);
  assert.equal(total(at.net), 0n);
});

test("bounds: 50,000 entries of 1e11 each never overflow balances, convertedView, mergeNet or cashLots", () => {
  const N = 50_000;
  const MAX = 100_000_000_000;
  const entries: Entry[] = [];
  const atm: CashBody = { member: ANA, currency: "ARS", amount: MAX, cost_currency: "EUR", cost: MAX, source: "ATM", date: "2026-12-07" };
  for (let seq = 2; seq <= N; seq++) {
    // everyone else pays, Cy owes it all; each in ARS, converted at charged = MAX, drawn on lot #1
    const payer = seq % 2 === 0 ? ANA : BEN;
    const fx: Fx[] = [{ to: "EUR", rate: "1", source: "cash", charged: MAX, lots: [{ seq: 1, amt: MAX }] }];
    const body: ExpenseBody = { desc: "x", date: "2026-12-08", currency: "ARS", total: MAX, paid: [{ m: payer, amt: MAX }], owed: [{ m: CY, amt: MAX }], fx };
    entries.push({ seq, hash: `h${seq}`, ts: TS, actor: payer, kind: "expense", body, voided: null });
  }
  validateExpense(entries[0]!.body as ExpenseBody);
  const state = { ...makeState(entries, [lot(1, atm)]), head: { seq: N, hash: `h${N}`, ts: TS } };
  const cyOwes = -(N - 1) * MAX; // -4.9999e15: within 2^53
  assert.ok(Number.isSafeInteger(cyOwes));
  const ars = balances(state).ARS!;
  assert.equal(ars[CY], cyOwes);
  assert.equal(total(ars), 0n);
  const eur = convertedView(state, "EUR");
  assert.equal(eur.net[CY], cyOwes);
  assert.deepEqual(eur.missing, []);
  const merged = mergeNet(ars, [[ANA, BEN]]);
  assert.deepEqual(merged, { "m1+m2": -cyOwes, m3: cyOwes });
  assert.deepEqual(simplify(merged), [{ from: CY, to: "m1+m2", amount: -cyOwes }]);
  const [l] = cashLots(state);
  assert.equal(l!.used, (N - 1) * MAX);
  assert.equal(l!.remaining, MAX - (N - 1) * MAX);
});

// ------------------------------------------------------------------------------------------- cash lots

test("worked case: cash dinner from the ATM lot, EUR view sums to exactly 56.00, 860,000.00 ARS left", () => {
  // charged = 400.00 EUR * 140,000 / 1,000,000 = 56.00 EUR; rate 0.0004
  const cashFx: Fx = { to: "EUR", rate: "0.0004", source: "cash: ATM #3", charged: 5_600, lots: [{ seq: 3, amt: 14_000_000 }] };
  const state = makeState([expense(5, dinner([GOOGLE, cashFx]))], [lot(3, ATM)]);

  const lots = cashLots(state);
  assert.deepEqual(lots, [
    { seq: 3, member: ANA, currency: "ARS", amount: 100_000_000, cost_currency: "EUR", cost: 40_000, rate: "0.0004", source: ATM.source, date: "2026-12-07", used: 14_000_000, remaining: 86_000_000 },
  ]);
  assert.equal(formatMinor(lots[0]!.remaining, "ARS"), "860,000.00 ARS");

  // EUR shares: Ana 8.26, Ben 23.87, Cy 23.87 (worked by hand in test/money.test.ts) -> nets
  const eur = convertedView(state, "EUR");
  assert.deepEqual(eur.net, { m1: 4_774, m2: -2_387, m3: -2_387 });
  const owedEur = { m1: 5_600 - eur.net.m1!, m2: -eur.net.m2!, m3: -eur.net.m3! };
  assert.deepEqual(owedEur, { m1: 826, m2: 2_387, m3: 2_387 });
  assert.equal(owedEur.m1 + owedEur.m2 + owedEur.m3, 5_600);
  assert.deepEqual(eur.used, [{ from: "ARS", entries: 1, rates: [{ rate: "0.0004", source: "cash: ATM #3", entries: 1 }] }]);
  // the USD view still uses the Google rate recorded on the same entry
  assert.deepEqual(convertedView(state, "USD").net, { m1: 8_223, m2: -4_112, m3: -4_111 });
  // Ben + Cy as one party owe Ana 47.74 EUR
  assert.deepEqual(simplify(mergeNet(eur.net, [[BEN, CY]])).map((t) => say(t, "EUR")), ["Ben + Cy pays Ana 47.74 EUR"]);
});

test("a second lot at a better rate; an asado drawing on both; voided and overdrawn lots", () => {
  const cashFx: Fx = { to: "EUR", rate: "0.0004", source: "cash: ATM #3", charged: 5_600, lots: [{ seq: 3, amt: 14_000_000 }] };
  // asado 960,000.00 ARS: ATM's last 860,000.00 (344.00 EUR) + 100,000.00 from WU at 0.00038 (38.00 EUR) = 382.00 EUR
  const asadoFx: Fx = { to: "EUR", rate: rateFrom(38_200, "EUR", 96_000_000, "ARS"), source: "cash: ATM #3 + WU #4", charged: 38_200, lots: [{ seq: 3, amt: 86_000_000 }, { seq: 4, amt: 10_000_000 }] };
  assert.equal(asadoFx.rate, "0.000397916666667");
  const asado: ExpenseBody = { desc: "Asado", date: "2026-12-09", currency: "ARS", total: 96_000_000, paid: [{ m: ANA, amt: 96_000_000 }], owed: [{ m: ANA, amt: 32_000_000 }, { m: BEN, amt: 32_000_000 }, { m: CY, amt: 32_000_000 }], fx: [asadoFx] };
  const entries = [expense(5, dinner([cashFx])), expense(7, asado)];
  const state = makeState(entries, [lot(3, ATM), lot(4, WU)]);

  assert.deepEqual(cashLots(state).map((l) => [l.seq, l.rate, l.used, l.remaining]), [
    [3, "0.0004", 100_000_000, 0],
    [4, "0.00038", 10_000_000, 40_000_000],
  ]);
  // EUR: dinner {Ana 47.74, Ben -23.87, Cy -23.87} + asado 382.00 / 3 = 127.34 / 127.33 / 127.33 -> {Ana +254.66, ...}
  const eur = convertedView(state, "EUR");
  assert.deepEqual(eur.net, { m1: 4_774 + 25_466, m2: -2_387 - 12_733, m3: -2_387 - 12_733 });
  assert.deepEqual(eur.used, [{ from: "ARS", entries: 2, rates: [{ rate: "0.0004", source: "cash: ATM #3", entries: 1 }, { rate: "0.000397916666667", source: "cash: ATM #3 + WU #4", entries: 1 }] }]);

  // a voided entry's lots do not count; a voided lot is not listed; overdrawing goes negative
  const extra: ExpenseBody = { desc: "Wine", date: "2026-12-10", currency: "ARS", total: 50_000_000, paid: [{ m: ANA, amt: 50_000_000 }], owed: [{ m: BEN, amt: 50_000_000 }], fx: [{ to: "EUR", rate: "0.00038", source: "cash: WU #4", charged: 19_000, lots: [{ seq: 4, amt: 50_000_000 }] }] };
  const voidedWine = makeState([...entries, expense(8, extra, VOIDED(9))], [lot(3, ATM), lot(4, WU)]);
  assert.deepEqual(cashLots(voidedWine), cashLots(state));
  const liveWine = makeState([...entries, expense(8, extra)], [lot(3, ATM), lot(4, WU)]);
  assert.deepEqual(cashLots(liveWine).map((l) => [l.seq, l.remaining]), [[3, 0], [4, -10_000_000]]);
  const voidedLot = makeState(entries, [lot(3, ATM), lot(4, WU, VOIDED(10))]);
  assert.deepEqual(cashLots(voidedLot).map((l) => l.seq), [3]);
  assert.deepEqual(cashLots(makeState([])), []);
});

test("a corrected lot keeps what was drawn from it: lot refs follow replaced_by; liveLotSeq", () => {
  // #3 the ATM lot, corrected by #10 (the fee was wrong), corrected again by #12; #4 WU lot voided outright at #11
  const cashFx = (seq: number, amt: number): Fx => ({ to: "EUR", rate: "0.0004", source: "cash", lots: [{ seq, amt }] });
  const entries = [expense(5, dinner([cashFx(3, 14_000_000)])), expense(6, dinner([cashFx(4, 14_000_000)])), expense(13, dinner([cashFx(10, 1_000_000)]))];
  const fixed = { ...ATM, cost: 41_000, replaces: 3 };
  const lots = [lot(3, ATM, VOIDED(10, true)), lot(4, WU, VOIDED(11)), lot(10, fixed, VOIDED(12, true)), lot(12, { ...fixed, replaces: 10 })];
  const state = makeState(entries, lots);
  assert.equal(liveLotSeq(state, 3), 12);
  assert.equal(liveLotSeq(state, 10), 12);
  assert.equal(liveLotSeq(state, 12), 12);
  assert.equal(liveLotSeq(state, 4), null); // voided outright: that cash is gone
  assert.equal(liveLotSeq(state, 5), null); // not a cash event
  assert.equal(liveLotSeq(state, 99), null);
  const views = cashLots(state);
  assert.equal(views.length, 1);
  assert.equal(views[0]!.seq, 12);
  assert.equal(views[0]!.used, 15_000_000); // 14,000,000 drawn on #3 + 1,000,000 on #10, both now #12
  assert.equal(views[0]!.remaining, 85_000_000);
  assert.equal(views[0]!.rate, "0.00041");
});

test("convertedView uses charged, not total * rate, when both are recorded", () => {
  // built raw (validateExpense would insist the display rate match charged): the bank took 56.37 EUR
  const body = { ...dinner(), fx: [{ to: "EUR", rate: "0.0004", source: "bank statement", charged: 5_637 }] };
  const raw: Entry = { seq: 5, hash: "h5", ts: TS, actor: ANA, kind: "expense", body, voided: null };
  // owed' = apportion(5,637, [2,065,574, 5,967,213, 5,967,213]) = [832, 2,403, 2,402]
  assert.deepEqual(apportion(5_637, [2_065_574, 5_967_213, 5_967_213]), [832, 2_403, 2_402]);
  assert.deepEqual(convertedView(makeState([raw]), "EUR").net, { m1: 5_637 - 832, m2: -2_403, m3: -2_402 });
});

// ------------------------------------------------------------------------------------------- properties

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
function int(r: () => number, lo: number, hi: number): number {
  const bits = Math.floor(r() * 2 ** 21) * 2 ** 32 + Math.floor(r() * 2 ** 32);
  return lo + (bits % (hi - lo + 1));
}
function shuffle<T>(r: () => number, xs: T[]): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = int(r, 0, i);
    [xs[i], xs[j]] = [xs[j]!, xs[i]!];
  }
  return xs;
}

/** Applies transfers to a net: everyone must end at zero. */
function settle(net: Net, ts: Transfer[]): Map<string, bigint> {
  const left = new Map(Object.entries(net).map(([k, v]) => [k, BigInt(v)]));
  for (const t of ts) {
    left.set(t.from, (left.get(t.from) ?? 0n) + BigInt(t.amount));
    left.set(t.to, (left.get(t.to) ?? 0n) - BigInt(t.amount));
  }
  return left;
}

test("property: simplify settles everyone with at most n - 1 transfers", () => {
  const r = prng(31337);
  const ids = Array.from({ length: 20 }, (_, i) => `m${i + 1}`);
  for (let n = 0; n < 4000; n++) {
    const people = shuffle(r, [...ids]).slice(0, int(r, 1, 15));
    const vals = people.map(() => (r() < 0.15 ? 0 : (r() < 0.5 ? -1 : 1) * int(r, 1, 10 ** int(r, 0, 12))));
    // make it sum to zero by putting the balance on someone
    const s = vals.reduce((a, b) => a + b, 0);
    vals[int(r, 0, vals.length - 1)]! -= s;
    // sometimes merge a random party first
    let net: Net = Object.fromEntries(people.map((m, i) => [m, vals[i]!]));
    if (r() < 0.3 && people.length >= 3) net = mergeNet(net, [people.slice(0, int(r, 2, people.length - 1))]);
    const nonzero = Object.values(net).filter((v) => v !== 0).length;
    const ts = simplify(net);
    assert.ok(ts.length <= Math.max(0, nonzero - 1), `case ${n}: ${ts.length} transfers for ${nonzero} people`);
    for (const t of ts) {
      assert.ok(Number.isSafeInteger(t.amount) && t.amount > 0);
      assert.ok(net[t.from]! < 0 && net[t.to]! > 0, `case ${n}: only debtors pay, only creditors get paid`);
    }
    for (const [k, v] of settle(net, ts)) assert.equal(v, 0n, `case ${n}: ${k} not settled`);
    assert.deepEqual(simplify(net), ts); // deterministic
  }
});

test("property: random ledgers: every balance and converted view sums to zero; entries accounted for once", () => {
  const r = prng(2026);
  const curs = ["ARS", "CLP", "KWD", "USD"];
  const pool = ["m1", "m2", "m3", "m4", "m10"];
  const rates: Record<string, string> = { ARS: "0.000689", CLP: "0.00105", KWD: "3.25" };
  for (let n = 0; n < 300; n++) {
    const entries: Entry[] = [];
    const count = int(r, 0, 12);
    for (let seq = 2; seq < 2 + count; seq++) {
      const currency = curs[int(r, 0, curs.length - 1)]!;
      const voided = r() < 0.2 ? VOIDED(seq + 100) : null;
      const total = int(r, 1, 10 ** int(r, 0, 10));
      let fx: Fx[] | undefined;
      if (currency !== "USD" && r() < 0.6) {
        if (r() < 0.5) fx = [{ to: "USD", rate: rates[currency]!, source: "test" }];
        else {
          const charged = int(r, 1, 1_000_000);
          fx = [{ to: "USD", rate: rateFrom(charged, "USD", total, currency), source: "bank", charged }];
        }
      }
      if (r() < 0.25) {
        const [from, to] = shuffle(r, [...pool]);
        const p: PaymentBody = { from: from!, to: to!, currency, amount: total, date: "2026-12-09" };
        if (fx) p.fx = fx;
        entries.push(payment(seq, p, voided));
      } else {
        const payers = shuffle(r, [...pool]).slice(0, int(r, 1, 3));
        const pa = apportion(total, payers.map(() => int(r, 1, 100)));
        const items: Item[] = Array.from({ length: int(r, 1, 4) }, (_, i) => ({ label: `i${i}`, amt: int(r, 1, total), for: shuffle(r, [...pool]).slice(0, int(r, 1, 5)) }));
        const b: ExpenseBody = {
          desc: "random",
          date: "2026-12-09",
          currency,
          total,
          paid: payers.map((m, i) => ({ m, amt: pa[i]! })).filter((s) => s.amt > 0),
          items,
          owed: computeShares(items, total),
        };
        if (fx) b.fx = fx;
        entries.push(expense(seq, b, voided));
      }
    }
    const state = makeState(entries);
    const live = entries.filter((e) => !e.voided);
    const bal = balances(state);
    for (const net of Object.values(bal)) assert.equal(total(net), 0n);
    assert.deepEqual(Object.keys(bal), [...Object.keys(bal)].sort());

    const extra = r() < 0.5 ? { CLP: { rate: "0.0011", source: "supplied" } } : undefined;
    const v = convertedView(state, "USD", extra);
    assert.equal(total(v.net), 0n, `case ${n}`);
    for (const net of Object.values(v.unconverted)) assert.equal(total(net), 0n);
    const inUsd = live.filter((e) => e.body.currency === "USD").length;
    const converted = v.used.reduce((s, u) => s + u.entries, 0);
    assert.equal(inUsd + converted + v.missing.length, live.length, `case ${n}: every live entry exactly once`);
    assert.ok(v.missing.every((seq) => live.some((e) => e.seq === seq && e.body.currency !== "USD")));
    for (const u of v.used) assert.equal(u.rates.reduce((s, x) => s + x.entries, 0), u.entries);

    const ts = simplify(v.net);
    for (const [, left] of settle(v.net, ts)) assert.equal(left, 0n);
    const merged = mergeNet(v.net, [["m2", "m3"]]);
    assert.equal(total(merged), 0n);
    for (const [, left] of settle(merged, simplify(merged))) assert.equal(left, 0n);
  }
});
