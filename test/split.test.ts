// The add form's uneven splits (web/split.ts): by shares and by exact amounts, from what a person types. What these
// return is what gets signed, so every split here sums to the total to the cent. Fixture people: Ana, Ben, Cy (m1-m3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAmount, validateExpense } from "../src/core/money.ts";
import type { Share } from "../src/core/types.ts";
import { amountText, readAs, shareWeight, splitByAmounts, splitByShares, stepShares, typedAmount } from "../web/split.ts";

const rows = (...texts: string[]) => texts.map((text, i) => ({ m: `m${i + 1}`, text }));
const sum = (owed: Share[]) => owed.reduce((a, s) => a + s.amt, 0);
/** the record takes it as it is */
const takes = (total: number, owed: Share[], currency = "EUR") =>
  validateExpense({ desc: "Dinner", date: "2026-12-17", currency, total, paid: [{ m: "m1", amt: total }], owed });

test("shares: typed numbers as weights, a comma or a dot, nothing = none, anything else refused", () => {
  assert.deepEqual(["2", "1.5", "1,5", "0.25", "", " 3 ", "0"].map(shareWeight), [200, 150, 150, 25, 0, 300, 0]);
  for (const bad of ["-1", "two", "1.234", "1e3", "1,000.5", "12345", ".5", "1.", "∞"]) assert.equal(shareWeight(bad), null, bad);
  assert.equal(stepShares("1", 1), "2");
  assert.equal(stepShares("1.5", 1), "2.5");
  assert.equal(stepShares("0.5", -1), "0", "never below none");
  assert.equal(stepShares("", -1), "0");
  assert.equal(stepShares("x", 1), "1", "not a number: starts over");
  assert.equal(stepShares("9999", 1), "9999", "never past what the field takes");
});

test("by shares: 2 : 1 : 1, none = not in, leftover cents land on someone and the split sums exactly", () => {
  const s = splitByShares(12_000, rows("2", "1", "1"));
  assert.deepEqual(s, { owed: [{ m: "m1", amt: 6000 }, { m: "m2", amt: 3000 }, { m: "m3", amt: 3000 }], shares: "4" });
  takes(12_000, s.owed);
  assert.deepEqual(splitByShares(1000, rows("1", "0", "2")).owed, [{ m: "m1", amt: 333 }, { m: "m3", amt: 667 }]);
  assert.deepEqual(splitByShares(900, rows("", "1", "")).owed, [{ m: "m2", amt: 900 }], "all of it on one");
  for (const total of [1, 2, 7, 100, 9_999, 100_000_000_000]) {
    const { owed } = splitByShares(total, rows("1", "1.5", "0.33"));
    assert.equal(sum(owed), total, `${total}`);
    assert.ok(owed.every((x) => x.amt > 0), "no empty shares in the record");
    takes(total, owed);
  }
  assert.deepEqual(splitByShares(null, rows("2", "1.5", "")), { owed: [], shares: "3.5" }, "no amount yet: the shares still add up");
  assert.deepEqual(splitByShares(500, rows("0", "", "0")), { owed: [], shares: "0" }, "nobody has a share");
  assert.deepEqual(splitByShares(500, rows("1", "x", "y")), { owed: [], shares: "", bad: "m2" }, "the first bad row is named");
});

test("by shares, equal ones: the same cents as the form's even split", () => {
  assert.deepEqual(splitByShares(1000, rows("1", "1", "1")).owed.map((s) => s.amt), [334, 333, 333]);
  assert.deepEqual(splitByShares(1000, rows("2", "2", "2")).owed.map((s) => s.amt), [334, 333, 333]);
});

test("by amounts: adds up, short, over, a blank one; nothing is rounded or filled in", () => {
  const ok = splitByAmounts(12_000, rows("70", "50.00", ""), "EUR");
  assert.deepEqual(ok, { owed: [{ m: "m1", amt: 7000 }, { m: "m2", amt: 5000 }], left: 0, blank: ["m3"] });
  takes(12_000, ok.owed);
  assert.equal(splitByAmounts(12_000, rows("70", "", ""), "EUR").left, 5000);
  assert.equal(splitByAmounts(12_000, rows("70", "60", ""), "EUR").left, -1000);
  assert.equal(splitByAmounts(12_000, rows("119.99", "0", "0"), "EUR").left, 1, "a cent short is short");
  assert.equal(splitByAmounts(null, rows("70", "", ""), "EUR").left, null);
  const zero = splitByAmounts(500, rows("5", "0", ""), "EUR");
  assert.deepEqual([zero.owed, zero.blank, zero.left], [[{ m: "m1", amt: 500 }], ["m3"], 0], "a typed 0 is an answer, not a blank");
});

test("by amounts: typed as people type, in the currency's own decimals; a bad one is named with why", () => {
  assert.equal(splitByAmounts(12_345_600, rows("100,000", "23.456,00"), "ARS").left, 0);
  assert.equal(splitByAmounts(19_000, rows("9,500", "9500"), "CLP").left, 0);
  const half = splitByAmounts(19_000, rows("9500", "9499.5"), "CLP");
  assert.equal(half.bad?.m, "m2");
  assert.match(String((half.bad?.error as Error).message), /CLP has 0 decimals/);
  for (const bad of ["-5", "abc", "5 EUR", "1.234"]) assert.equal(splitByAmounts(500, rows("5", bad), "EUR").bad?.m, "m2", bad);
});

test("the rest, as it goes into a field, reads back as the same amount", () => {
  assert.equal(typedAmount(123_456_700, "ARS"), "1234567.00");
  assert.equal(typedAmount(1500, "CLP"), "1500");
  assert.equal(typedAmount(0, "EUR"), "0.00");
  const short = splitByAmounts(1_234_567, rows("10000.50", ""), "EUR");
  assert.equal(splitByAmounts(1_234_567, rows("10000.50", typedAmount(short.left!, "EUR")), "EUR").left, 0);
  assert.equal(amountText("1 234,50", "EUR"), "1234.50");
});

test("a comma and three digits: thousands, except in a currency with three decimals, which says how it was read", () => {
  const minor = (s: string, c: string) => parseAmount(amountText(s, c), c);
  for (const c of ["EUR", "ARS"]) assert.equal(minor("12,500", c), 1_250_000, c);
  assert.equal(minor("12,500", "CLP"), 12_500);
  for (const c of ["TND", "KWD", "BHD", "JOD", "OMR"]) {
    assert.equal(minor("12,500", c), 12_500, `twelve and a half, as the field reads it back: ${c}`);
    assert.equal(minor("0,250", c), 250, c);
    assert.equal(minor("12.500", c), 12_500, c);
    assert.equal(minor("12500", c), 12_500_000, c);
    assert.equal(minor("1,234.500", c), 1_234_500, c);
    assert.equal(minor("1,234,500", c), 1_234_500_000, "two commas can only be thousands");
  }
  assert.equal(readAs("12,500", "KWD"), "12,500 is read as 12.500 KWD. For 12,500.000 KWD, type 12500.");
  assert.equal(readAs("0,250", "TND"), "0,250 is read as 0.250 TND. For 250.000 TND, type 250.");
  for (const [s, c] of [["12,500", "EUR"], ["12,500", "CLP"], ["12,50", "KWD"], ["12.500", "KWD"], ["1,234,500", "KWD"], ["", "KWD"], ["12,500", ""]] as const) assert.equal(readAs(s, c), "", `${s} ${c}`);
  // the same for what each one owes: the rows and the total never read the same text differently
  assert.deepEqual(splitByAmounts(minor("12,500", "JOD"), rows("10,000", "2,500"), "JOD"), { owed: [{ m: "m1", amt: 10_000 }, { m: "m2", amt: 2_500 }], left: 0, blank: [] });
});

test("the hint never stops the form: an amount that is none gets no hint", () => {
  for (const t of ["00,500", "012,500", "000,000"]) assert.equal(readAs(t, "TND"), "");
});
