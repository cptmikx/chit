// Mark paid for a part of a debt, or more than it (web/pay-part.ts): what is left, who then owes whom, and whether
// Settle up will show just that. Fixture people: Ana (m1), Ben (m2), Cy (m3), Dana (m4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { balances, mergeNet, simplify } from "../src/core/ledger.ts";
import type { ExpenseBody } from "../src/core/types.ts";
import { afterPaying, afterText, openElsewhere } from "../web/pay-part.ts";
import { makeGroup } from "./helpers.ts";

const t = (from: string, to: string, amount: number) => ({ from, to, amount });

test("part, whole, more: what is left or who then owes the difference", () => {
  const net = { m1: 4000, m2: -4000 };
  const row = t("m2", "m1", 4000);
  assert.deepEqual(afterPaying(net, row, 2000), { left: 2000, over: 0, exact: true });
  assert.deepEqual(afterPaying(net, row, 4000), { left: 0, over: 0, exact: true });
  assert.deepEqual(afterPaying(net, row, 4500), { left: 0, over: 500, exact: true });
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
