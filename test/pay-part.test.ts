// Mark paid for a part of a debt, or more than it (web/pay-part.ts): what is left, who then owes whom, and whether
// Settle up will show just that. Fixture people: Ana (m1), Ben (m2), Cy (m3), Dana (m4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { balances, mergeNet, simplify } from "../src/core/ledger.ts";
import type { ExpenseBody } from "../src/core/types.ts";
import { viewIn, type MarketTable } from "../src/core/convert.ts";
import { afterPaying, afterText, apartText, openElsewhere, paidApart } from "../web/pay-part.ts";
import { makeGroup } from "./helpers.ts";

const t = (from: string, to: string, amount: number) => ({ from, to, amount });

test("part, whole, more: what is left or who then owes the difference", () => {
  const net = { m1: 4000, m2: -4000 };
  const row = t("m2", "m1", 4000);
  assert.deepEqual(afterPaying(net, row, 2000), { left: 2000, over: 0, exact: true, payer: -2000 });
  assert.deepEqual(afterPaying(net, row, 4000), { left: 0, over: 0, exact: true, payer: 0 });
  assert.deepEqual(afterPaying(net, row, 4500), { left: 0, over: 500, exact: true, payer: 500 });
  assert.equal(afterText(afterPaying(net, row, 2000), "EUR", "you", "Ana"), "20.00 EUR left after this.");
  assert.equal(afterText(afterPaying(net, row, 4000), "EUR", "you", "Ana"), "Nothing left after this.");
  assert.equal(afterText(afterPaying(net, row, 4500), "EUR", "you", "Ana"), "That's 5.00 EUR more than owed: Ana then owes you 5.00 EUR.");
  assert.equal(afterText(afterPaying(net, row, 4500), "EUR", "Cy", "you"), "That's 5.00 EUR more than owed: you then owe Cy 5.00 EUR.");
  assert.equal(afterText(afterPaying(net, row, 4500), "EUR", "you", "Ben + Cy"), "That's 5.00 EUR more than owed: Ben + Cy then owe you 5.00 EUR.");
});

test("with more people Settle up may pair them anew: said, and only then", () => {
  const net = { m1: -5000, m2: 4000, m3: 2000, m4: -1000 };
  const rows = simplify(net);
  assert.deepEqual(rows[0], t("m1", "m2", 4000));
  for (const amount of [100, 1000, 2500, 3999, 4000, 4100, 6000]) {
    const a = afterPaying(net, rows[0]!, amount);
    const now = simplify({ ...net, m1: net.m1 + amount, m2: net.m2 - amount });
    const pair = now.filter((r) => [r.from, r.to].every((m) => m === "m1" || m === "m2"));
    const shown = a.left ? [t("m1", "m2", a.left)] : a.over ? [t("m2", "m1", a.over)] : [];
    assert.equal(a.exact, JSON.stringify(pair) === JSON.stringify(shown), String(amount));
    assert.equal(/works out anew/.test(afterText(a, "EUR", "Ana", "Ben")), !a.exact && amount !== 4000, String(amount));
  }
  assert.ok(!afterPaying(net, rows[0]!, 2500).exact);
});

test("paired anew: nobody is named as owing the difference, only where the payer then stands", () => {
  // Ana -50, Ben +40, Cy +20, Dana -10. Ana pays Ben 41 on her 40 row: then Ben pays Cy 1, and Ana still owes Cy 9
  const net = { m1: -5000, m2: 4000, m3: 2000, m4: -1000 };
  const row = t("m1", "m2", 4000);
  const over = afterPaying(net, row, 4100);
  assert.ok(simplify({ ...net, m1: -900, m2: -100 }).some((r) => r.from === "m2" && r.to === "m3" && r.amount === 100), "Ben pays Cy 1");
  assert.equal(over.exact, false);
  const said = afterText(over, "EUR", "you", "Ben");
  assert.equal(said, "That's 1.00 EUR more than this row. You then owe 9.00 EUR in all; Settle up works out anew who pays whom.");
  assert.ok(!/Ben then owes/.test(said), "Ben is not said to owe Ana anything");
  assert.equal(afterText(afterPaying(net, row, 5000), "EUR", "Ana", "Ben"), "That's 10.00 EUR more than this row. Ana is then even; Settle up works out anew who pays whom.");
  assert.equal(afterText(afterPaying(net, row, 6000), "EUR", "Ben + Cy", "Dana"), "That's 20.00 EUR more than this row. Ben + Cy are then owed 10.00 EUR in all; Settle up works out anew who pays whom.");
  const part = afterPaying(net, row, 2500);
  assert.equal(afterText(part, "EUR", "you", "Ben"), "You then owe 25.00 EUR in all; Settle up works out anew who pays whom.");
});

test("a payment marked in one currency: which others stay open beside it, for either side", async () => {
  const g = await makeGroup();
  await g.addMember("Ben");
  await g.addMember("Cy");
  await g.addMember("Dana");
  const exp = (currency: string, paid: string, owes: string): ExpenseBody => ({ desc: "Lunch", date: "2026-12-05", currency, total: 100, paid: [{ m: paid, amt: 100 }], owed: [{ m: owes, amt: 100 }] });
  await g.expense(g.admin, exp("EUR", "m1", "m2"));
  await g.expense(g.admin, exp("ARS", "m1", "m2"));
  await g.expense(g.admin, exp("CLP", "m3", "m4"));
  await g.expense(g.admin, exp("USD", "m1", "m2"));
  await g.expense(g.admin, exp("USD", "m2", "m1")); // even again
  assert.deepEqual(openElsewhere(g.state, "m2", "m1", "EUR"), ["ARS"]);
  assert.deepEqual(openElsewhere(g.state, "m3", "m1", "EUR"), ["ARS", "CLP"]);
  // Cy and Dana settle as one: nothing is open between them and anyone
  await g.assumption(g.admin, { text: "Cy and Dana settle as one", together: [["m3", "m4"]] });
  assert.deepEqual(openElsewhere(g.state, "m3+m4", "m1", "EUR"), ["ARS"]);
  assert.deepEqual(mergeNet(balances(g.state).CLP!, g.state.together), {});
});

test("a row the view in one currency shows apart (no rate for its day): the payment counts beside it, said plainly", async () => {
  const g = await makeGroup({ mainCurrency: "USD" });
  await g.addMember("Ben");
  const lunch: ExpenseBody = { desc: "Lunch", date: "2026-12-05", currency: "EUR", total: 1000, paid: [{ m: "m1", amt: 1000 }], owed: [{ m: "m2", amt: 1000 }] };
  await g.expense(g.admin, lunch);
  await g.expense(g.admin, { ...lunch, desc: "Taxi", date: "2026-12-06", currency: "USD", total: 3000, paid: [{ m: "m1", amt: 3000 }], owed: [{ m: "m2", amt: 3000 }] });
  // 1 EUR = 1.25 USD on Dec 8; no table at all for Dec 5 or 6 (null), Dec 9 not known yet (undefined)
  const table: MarketTable = { day: "2026-12-08", source: "test table", rates: { USD: 1, EUR: 0.8 } };
  const market = (d: string) => (d === "2026-12-08" ? table : d === "2026-12-09" ? undefined : null);
  const cv = viewIn(g.state, "USD", {}, market);
  assert.deepEqual([cv.net, cv.unconverted.EUR], [{ m1: 3000, m2: -3000 }, { m1: 1000, m2: -1000 }], "the lunch is apart in EUR");
  const conv = { net: cv.net, transfers: simplify(cv.net) };
  const row = t("m2", "m1", 1000);
  const pay = { from: "m2", to: "m1", currency: "EUR", amount: 1000, date: "2026-12-08" };
  const p = paidApart(pay, "USD", market, conv, row)!;
  assert.equal(p.inView, 1250);
  assert.equal(
    apartText(p, "USD", "2026-12-08", "2026-12-08", "Ben"),
    "This row has no rate for its day, so in USD it stays open as it is. The payment counts there at today's rate, as 12.50 USD: Ben then owes 17.50 USD in all there. Under Each currency it settles this row.",
  );
  assert.equal(paidApart({ ...pay, date: "2026-12-07" }, "USD", market, conv, row), null, "no rate that day either: it joins the row, apart");
  assert.equal(paidApart({ ...pay, date: "2026-12-09" }, "USD", market, conv, row), undefined, "the day's table isn't known yet: nothing said");
  // signed, the view shows just what was said: the EUR row still open, Ben at -17.50 USD; each currency settles it
  await g.payment(g.admin, pay);
  const after = viewIn(g.state, "USD", {}, market);
  assert.deepEqual([after.net, after.unconverted.EUR], [{ m1: 1750, m2: -1750 }, { m1: 1000, m2: -1000 }]);
  assert.ok(Object.values(balances(g.state).EUR ?? {}).every((n) => n === 0), "under Each currency the EUR row is settled");
});
