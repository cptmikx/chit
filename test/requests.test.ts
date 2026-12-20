// Payment requests (REQUEST_WRITES), folded: a note with `request` asks a member's side to pay the speaker's side; a
// newer one between the same sides replaces it; cancel withdraws it; a new payment from the asked side to the asking
// side answers it; a removal drops it. What it stands for is Settle up's figure now (core/requests.ts owedNow).
// Fixture people: Ana (m1, admin), Ben (m2), Cy (m3), Dana (m4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChainError } from "../src/core/errors.ts";
import { owedNow, requestBetween, requestsBy, requestsTo, sideAt } from "../src/core/requests.ts";
import type { ExpenseBody, MemberId } from "../src/core/types.ts";
import { makeGroup } from "./helpers.ts";

const dinner = (total: number, paid: MemberId, owed: Array<[MemberId, number]>, currency = "USD"): ExpenseBody => ({
  desc: "Dinner",
  date: "2026-12-19",
  currency,
  total,
  paid: [{ m: paid, amt: total }],
  owed: owed.map(([m, amt]) => ({ m, amt })),
});

async function refused(p: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof ChainError && pattern.test(e.message));
}

test("a request: asked, reminded, answered by a payment, withdrawn; one open per pair of sides", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const cy = await g.addMember("Cy");
  const ana = g.admin;
  await g.expense(ana, dinner(6000, "m1", [["m1", 2000], ["m2", 2000], ["m3", 2000]]));
  assert.ok(!("requests" in g.state), "no key at all until the first request: older records fold as before");

  const asked = await g.assumption(ana, { text: "Ana asks Ben to settle up", request: { from: "m2" } });
  assert.deepEqual(g.state.requests, [{ seq: asked.seq, by: "m1", from: "m2", ts: asked.ts }]);
  assert.equal(g.state.assumptions.at(-1)!.request!.from, "m2");
  assert.deepEqual(requestsTo(g.state, "m2").map((r) => r.seq), [asked.seq]);
  assert.deepEqual(requestsTo(g.state, "m3"), [], "Cy is not asked");
  assert.deepEqual(requestsBy(g.state, "m1").map((r) => r.seq), [asked.seq]);
  assert.deepEqual(owedNow(g.state, "m2", "m1"), { rows: [{ amt: 2000, cur: "USD" }] });

  // asking again is a reminder: it takes the old one's place
  const again = await g.assumption(ana, { text: "Ana asks Ben to settle up", request: { from: "m2" } });
  assert.deepEqual(g.state.requests!.map((r) => r.seq), [again.seq]);

  // a correction of an older payment does not answer it; a new payment from Ben to Ana does, whatever the amount
  const old = await g.payment(cy, { from: "m3", to: "m1", currency: "USD", amount: 500, date: "2026-12-19" });
  await g.payment(cy, { from: "m3", to: "m1", currency: "USD", amount: 600, date: "2026-12-19", replaces: old.seq });
  assert.equal(g.state.requests!.length, 1, "Cy's payment is not Ben's");
  await g.payment(ben, { from: "m2", to: "m1", currency: "USD", amount: 1000, date: "2026-12-19" });
  assert.deepEqual(g.state.requests, [], "answered by a payment from Ben to Ana");

  // withdrawn; withdrawing what is not open is refused
  await g.assumption(ana, { text: "Ana asks Cy to settle up", request: { from: "m3" } });
  await g.assumption(ana, { text: "Ana withdrew the request to Cy", request: { from: "m3", cancel: "yes" } });
  assert.deepEqual(g.state.requests, []);
  await refused(g.assumption(ana, { text: "x", request: { from: "m3", cancel: "yes" } }), /no open request to Cy/);
  // nobody asks themselves
  await refused(g.assumption(ana, { text: "x", request: { from: "m1" } }), /nobody can ask themselves/);

  // several at once, each pair its own: Ana asks Ben, Cy asks Ben
  await g.assumption(ana, { text: "Ana asks Ben", request: { from: "m2" } });
  await g.assumption(cy, { text: "Cy asks Ben", request: { from: "m2" } });
  assert.deepEqual(requestsTo(g.state, "m2").map((r) => r.by), ["m1", "m3"]);
  // a payment from Ben to Cy answers Cy's only
  await g.payment(ben, { from: "m2", to: "m3", currency: "USD", amount: 100, date: "2026-12-19" });
  assert.deepEqual(requestsTo(g.state, "m2").map((r) => r.by), ["m1"]);
  // a removed person is neither asked nor asking
  await g.append(await g.signPasskey(g.next("m1", "remove_member", { member: "m2" }), ana.passkey));
  assert.deepEqual(g.state.requests, []);
});

test("a request to someone in a party asks the whole party; a payment from either answers it; nobody asks their own party", async () => {
  const g = await makeGroup();
  await g.addMember("Ben");
  const cy = await g.addMember("Cy");
  const ana = g.admin;
  await g.assumption(ana, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  await g.expense(ana, dinner(9000, "m1", [["m1", 3000], ["m2", 3000], ["m3", 3000]]));
  await g.assumption(ana, { text: "Ana asks Ben + Cy", request: { from: "m2" } });
  // Cy is asked too, and Settle up's figure is the party's
  assert.equal(requestsTo(g.state, "m3").length, 1);
  assert.deepEqual(owedNow(g.state, "m3", "m1"), { rows: [{ amt: 6000, cur: "USD" }] });
  // asking Cy now is a reminder of the same request (one per pair of sides)
  const again = await g.assumption(ana, { text: "Ana asks Cy", request: { from: "m3" } });
  assert.deepEqual(g.state.requests!.map((r) => r.seq), [again.seq]);
  // Cy pays: answered for both
  await g.payment(cy, { from: "m3", to: "m1", currency: "USD", amount: 6000, date: "2026-12-19" });
  assert.deepEqual(requestsTo(g.state, "m2"), []);
  // Cy can't ask Ben: one party
  await refused(g.assumption(cy, { text: "x", request: { from: "m2" } }), /settles as one with you/);
  assert.equal(requestBetween(g.state, "m1", "m2"), undefined);
  // owed nothing now: no rows
  assert.deepEqual(owedNow(g.state, "m2", "m1").rows, []);
});

test("what a request stands for: the main currency when rates allow; each currency as paid when nothing converts", async () => {
  const g = await makeGroup();
  await g.addMember("Ben");
  const ana = g.admin;
  // two currencies, no rate anywhere: the main currency (here the fallback, CLP: most entries... or the last) first,
  // and the other as paid after it: a request never hides money that has no rate
  await g.expense(ana, dinner(4000, "m1", [["m1", 2000], ["m2", 2000]], "EUR"));
  await g.expense(ana, dinner(30000, "m1", [["m1", 15000], ["m2", 15000]], "CLP"));
  await g.expense(ana, dinner(30000, "m1", [["m1", 15000], ["m2", 15000]], "CLP"));
  assert.deepEqual(owedNow(g.state, "m2", "m1"), { rows: [{ amt: 30000, cur: "CLP" }, { amt: 2000, cur: "EUR" }] });
  // a main currency and a market table for the days: one figure
  await g.assumption(ana, { text: "Main currency: EUR", main_currency: "EUR" });
  const table = { EUR: 1, USD: 1, CLP: 1000 } as Record<string, number>;
  const one = owedNow(g.state, "m2", "m1", (day) => ({ day, source: "test table", rates: table }));
  assert.deepEqual(one, { rows: [{ amt: 5000, cur: "EUR" }] });
});

test("a request is a note of its own; parties settling as one later keep one request per pair, none inside a party", async () => {
  const g = await makeGroup();
  await g.addMember("Ben");
  const cy = await g.addMember("Cy");
  const ana = g.admin;
  await g.expense(ana, dinner(6000, "m1", [["m1", 2000], ["m2", 2000], ["m3", 2000]]));
  // nothing it says may hide a change of parties, currency or archive
  for (const extra of [{ together: [["m2", "m3"]] }, { main_currency: "USD" }, { archive: "on" }]) {
    await refused(g.assumption(ana, { text: "x", request: { from: "m2" }, ...extra } as never), /a payment request is a note of its own/);
  }
  // Ana asks Ben and Cy apart; then Ben and Cy settle as one: one request stays, the newest
  await g.assumption(ana, { text: "Ana asks Ben", request: { from: "m2" } });
  const cyAsk = await g.assumption(ana, { text: "Ana asks Cy", request: { from: "m3" } });
  await g.assumption(ana, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  assert.deepEqual(g.state.requests!.map((r) => r.seq), [cyAsk.seq]);
  // withdrawn: nothing left between the two sides
  await g.assumption(ana, { text: "Ana withdrew", request: { from: "m2", cancel: "yes" } });
  assert.deepEqual(g.state.requests, []);
  // Cy asks Ana; then Ana joins their party: a request inside one party is dropped
  await g.assumption(cy, { text: "Cy asks Ana", request: { from: "m1" } });
  assert.equal(g.state.requests!.length, 1);
  await g.assumption(ana, { text: "All three as one", together: [["m1", "m2", "m3"]] });
  assert.deepEqual(g.state.requests, []);
});

test("sideAt: a side as it was then, parties set by notes before it, less anyone removed in between", async () => {
  const g = await makeGroup();
  await g.addMember("Ben");
  await g.addMember("Cy");
  const ana = g.admin;
  const parties = await g.assumption(ana, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  assert.equal(sideAt(g.state, "m2", parties.seq), "m2", "not yet, at the note itself");
  assert.equal(sideAt(g.state, "m2", parties.seq + 1), "m2+m3");
  const removal = await g.removeMember("m3");
  assert.equal(sideAt(g.state, "m2", removal.seq), "m2+m3", "just before the removal");
  assert.equal(sideAt(g.state, "m2", removal.seq + 1), "m2", "a party left with one person is gone, as the fold has it");
  assert.deepEqual(g.state.together, []);
});
