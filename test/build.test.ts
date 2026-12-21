// The lenient readers in src/server/build.ts that need no server: relative days; and what a correction keeps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mainCurrencyOf } from "../src/core/ledger.ts";
import { buildExpense, buildPayment, parseDay } from "../src/server/build.ts";
import { makeGroup } from "./helpers.ts";

test("parseDay: relative days and weekdays, in English, Slovak and Spanish", () => {
  const today = "2026-12-09"; // a Wednesday
  assert.equal(new Date(`${today}T00:00:00Z`).getUTCDay(), 3);
  const cases: Array<[string, string]> = [
    ["today", "2026-12-09"],
    ["dnes", "2026-12-09"],
    ["hoy", "2026-12-09"],
    ["yesterday", "2026-12-08"],
    ["Yesterday", "2026-12-08"],
    ["last night", "2026-12-08"],
    ["včera", "2026-12-08"],
    ["vcera", "2026-12-08"],
    ["ayer", "2026-12-08"],
    ["anoche", "2026-12-08"],
    ["predvčerom", "2026-12-07"],
    ["anteayer", "2026-12-07"],
    ["tomorrow", "2026-12-10"],
    // a weekday: the most recent such day, today included
    ["Wednesday", "2026-12-09"],
    ["Tuesday", "2026-12-08"],
    ["Friday", "2026-12-04"],
    ["fri", "2026-12-04"],
    ["on Monday", "2026-12-07"],
    ["Thursday", "2026-12-03"],
    ["piatok", "2026-12-04"],
    ["v piatok", "2026-12-04"],
    ["štvrtok", "2026-12-03"],
    ["nedeľa", "2026-12-06"],
    ["viernes", "2026-12-04"],
    ["el sábado", "2026-12-05"],
    ["miércoles", "2026-12-09"],
    // the absolute forms read as before
    ["2026-12-05", "2026-12-05"],
    ["Dec 5", "2026-12-05"],
    ["5.12.2026", "2026-12-05"],
  ];
  for (const [raw, want] of cases) assert.equal(parseDay(raw, today), want, raw);
  // an end date: the first such day on or after the start
  assert.equal(parseDay("Sunday", today, "2026-12-04"), "2026-12-06");
  assert.equal(parseDay("Friday", today, "2026-12-04"), "2026-12-04");
  // still unreadable: unknown words, day/month order unknown, "last friday" (ambiguous), "mañana" (tomorrow or morning)
  for (const raw of ["someday", "05/12/2026", "last friday", "mañana"]) assert.equal(parseDay(raw, today), undefined, raw);
});

test("a correction by the assistant keeps imported history imported, as a fix on the dashboard does", async () => {
  const g = await makeGroup();
  await g.addMember("Ben");
  const ana = { id: "m1", passkey: g.admin.passkey };
  const from = "Splitwise, as of 2026-12-09";
  const opening = await g.expense(ana, {
    desc: "Opening balance",
    date: "2026-12-01",
    currency: "USD",
    total: 23_000,
    paid: [{ m: "m1", amt: 23_000 }],
    owed: [{ m: "m2", amt: 23_000 }],
    imported: from,
  });
  const back = await g.payment(ana, { from: "m2", to: "m1", currency: "USD", amount: 5_000, date: "2026-12-02", imported: from });
  for (const [desc, day] of [["Bus", "2026-12-10"], ["Empanadas", "2026-12-11"]]) {
    await g.expense(ana, { desc: desc!, date: day!, currency: "ARS", total: 2_000_000, paid: [{ m: "m1", amt: 2_000_000 }], owed: [{ m: "m1", amt: 1_000_000 }, { m: "m2", amt: 1_000_000 }] });
  }
  assert.deepEqual(mainCurrencyOf(g.state), { currency: "USD", how: "imported" });

  // chit_add_expense / chit_record_payment with replaces, and each change of chit_amend: only what changes is sent
  const now = Date.now();
  const expense = buildExpense(g.state, "m1", { replaces: opening.seq, note: "Ben's share of the flat" }, now).body;
  const payment = buildPayment(g.state, "m1", { replaces: back.seq, amount: "60" }, now).body;
  assert.equal(expense.imported, from);
  assert.equal(payment.imported, from);
  // another source, when the correction gives one
  assert.equal(buildExpense(g.state, "m1", { replaces: opening.seq, imported: "Tricount" }, now).body.imported, "Tricount");
  assert.equal(buildPayment(g.state, "m1", { replaces: back.seq, imported: "Tricount" }, now).body.imported, "Tricount");
  // an entry logged here stays without
  assert.equal(buildExpense(g.state, "m1", { desc: "Taxi", currency: "ARS", total: "5000", split_equally: ["Ana", "Ben"] }, now).body.imported, undefined);

  // signed: the history is still imported, so the group's totals stay in its currency
  await g.expense(ana, expense);
  await g.payment(ana, payment);
  assert.deepEqual(mainCurrencyOf(g.state), { currency: "USD", how: "imported" });
});
