// The web app's pure tab helpers (web/tab-view.ts, web/links.ts): the /tab route, the four choices of the add form
// from either person's side, the balance a fresh tab carries over in every currency. Fixture people: Ana, Dana.
import { test } from "node:test";
import assert from "node:assert/strict";
import { balances } from "../src/core/ledger.ts";
import { parseRoute, tabUrl } from "../web/links.ts";
import { SPLIT4, carryOver, choiceOf, emptyHere, freshIds, missingCarry, myShare, otherOf, split4, split4Label, standingText, tabMemo, tabName, waitingFor } from "../web/tab-view.ts";
import { makeGroup } from "./helpers.ts";

const G = "AbCdEfGhIjKlMnOpQrStUv";

test("/tab: with= and from= from the fragment only; a bad from is dropped; tabUrl builds the same", () => {
  assert.deepEqual(parseRoute("/tab", ""), { kind: "tab", with: "" });
  assert.deepEqual(parseRoute("/tab", "#with=Dana"), { kind: "tab", with: "Dana" });
  assert.deepEqual(parseRoute("/tab/", "#with=Dana%20Cy"), { kind: "tab", with: "Dana Cy" });
  assert.deepEqual(parseRoute("/tab", `#with=Dana&from=${G}`), { kind: "tab", with: "Dana", from: G });
  assert.deepEqual(parseRoute("/tab", "#with=Dana&from=../x"), { kind: "tab", with: "Dana" });
  const key = "8mpTxu4vVwOsJvC0SI5oaKhyIoNfn0PP4-Omay9lUDM";
  assert.deepEqual(parseRoute("/tab", `#with=Dana%20Cy&link=${key}`), { kind: "tab", with: "Dana Cy", link: key }, "the assistant's link, by its public key");
  assert.deepEqual(parseRoute("/tab", `#with=Dana&link=${key}x`), { kind: "tab", with: "Dana" }, "not a key: dropped");
  assert.deepEqual(parseRoute("/tab", "#with=%E0%A4%A"), { kind: "tab", with: "%E0%A4%A" }, "a broken escape stays as typed");
  assert.equal(parseRoute("/tab", `#with=${"x".repeat(200)}`).kind, "tab");
  assert.equal((parseRoute("/tab", `#with=${"x".repeat(200)}`) as { with: string }).with.length, 80);
  assert.equal(tabUrl("https://chit.example", "Dana Cy"), "https://chit.example/tab#with=Dana%20Cy");
  assert.equal(tabUrl("https://chit.example", ""), "https://chit.example/tab");
  assert.equal(tabUrl("https://chit.example", "Dana", G), `https://chit.example/tab#with=Dana&from=${G}`);
  assert.deepEqual(parseRoute("/tab", tabUrl("", "Dana", G).slice("/tab".length)), { kind: "tab", with: "Dana", from: G });
});

test("a tab the server no longer has leaves the list only when nothing here knows of an entry in it", () => {
  assert.equal(emptyHere([1, 1, undefined, null]), true);
  assert.equal(emptyHere([undefined, 0]), true);
  assert.equal(emptyHere([1, 1, 12]), false, "the copy shows the start only, but this phone noted #12");
  assert.equal(emptyHere([2]), false);
});

test("a group down to two people: the choice says what the ordinary form said, and each choice comes back as itself", () => {
  for (const c of SPLIT4) {
    const s = split4(c, "m1", "m2", 100);
    assert.equal(choiceOf(s.paid[0]!.m, s.owed.map((x) => x.m), "m1", "m2"), c);
  }
  assert.equal(choiceOf("m1", [], "m1", "m2"), "me-even", "nobody picked");
  assert.equal(choiceOf("m1", ["m1"], "m1", "m2"), "me-even", "paid for oneself: none of the four, so the plain one, on screen");
  assert.equal(choiceOf("m3", ["m1", "m2"], "m1", "m2"), "me-even", "the payer left");
});

test("four choices: the words, the shares, and the same entry from both sides", () => {
  assert.deepEqual(
    SPLIT4.map((c) => split4Label(c, "Dana")),
    [
      { paid: "I paid", how: "split evenly" },
      { paid: "I paid", how: "Dana owes all" },
      { paid: "Dana paid", how: "split evenly" },
      { paid: "Dana paid", how: "I owe all" },
    ],
  );
  // lunch 24.00: Ana is m1, Dana m2
  assert.deepEqual(split4("me-even", "m1", "m2", 2400), { paid: [{ m: "m1", amt: 2400 }], owed: [{ m: "m1", amt: 1200 }, { m: "m2", amt: 1200 }] });
  assert.deepEqual(split4("me-all", "m1", "m2", 2400), { paid: [{ m: "m1", amt: 2400 }], owed: [{ m: "m2", amt: 2400 }] });
  assert.deepEqual(split4("them-even", "m1", "m2", 2400), { paid: [{ m: "m2", amt: 2400 }], owed: [{ m: "m1", amt: 1200 }, { m: "m2", amt: 1200 }] });
  assert.deepEqual(split4("them-all", "m1", "m2", 2400), { paid: [{ m: "m2", amt: 2400 }], owed: [{ m: "m1", amt: 2400 }] });
  // Ana's "I paid" is Dana's "Ana paid": the same shares from the other phone
  const mirror = { "me-even": "them-even", "me-all": "them-all", "them-even": "me-even", "them-all": "me-all" } as const;
  for (const c of SPLIT4) {
    for (const total of [1, 2399, 2400, 2401]) {
      assert.deepEqual(split4(c, "m1", "m2", total), split4(mirror[c], "m2", "m1", total), `${c} ${total}`);
      const s = split4(c, "m1", "m2", total);
      assert.equal(s.owed.reduce((n, x) => n + x.amt, 0), total, "shares sum to the total");
      assert.equal(s.paid.reduce((n, x) => n + x.amt, 0), total);
    }
  }
  // an odd minor unit goes to the lower member id, whoever paid and whichever side is asking
  assert.deepEqual(split4("me-even", "m2", "m1", 2401).owed, [{ m: "m1", amt: 1201 }, { m: "m2", amt: 1200 }]);
  assert.equal(myShare("me-even", "m1", "m2", 2400), 1200);
  assert.equal(myShare("me-all", "m1", "m2", 2400), 0);
  assert.equal(myShare("them-all", "m1", "m2", 2400), 2400);
});

test("a tab's people, words and standing, from each side", async () => {
  const g = await makeGroup({ name: tabName("Ana", "Dana"), tab: "Dana", session: false });
  const ana = { id: "m1", passkey: g.admin.passkey };
  assert.equal(g.state.name, "Ana and Dana");
  assert.equal(tabName("A".repeat(40), "D".repeat(40)), "D".repeat(40), "too long for both: the other's name");
  assert.equal(otherOf(g.state, "m1")?.name, "Dana");
  assert.equal(otherOf(g.state, "m2")?.name, "Ana");
  assert.equal(waitingFor(g.state, "m1")?.name, "Dana");
  assert.equal(standingText(g.state, "m1", "Dana"), "Settled");
  await g.expense(ana, { desc: "Lunch", date: "2026-12-16", currency: "EUR", total: 2400, ...split4("me-even", "m1", "m2", 2400) });
  assert.equal(standingText(g.state, "m1", "Dana"), "Dana owes you 12.00 EUR");
  assert.equal(standingText(g.state, "m2", "Ana"), "You owe Ana 12.00 EUR");
  await g.join("m2", g.tabInvite!);
  assert.equal(waitingFor(g.state, "m1"), undefined);
});

test("carry over: a fresh tab stands exactly where the closed one did, in every currency, for both people (whoever starts it)", async () => {
  const g = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
  const ana = { id: "m1", passkey: g.admin.passkey };
  const dana = await g.join("m2", g.tabInvite!);
  // EUR: Dana owes Ana 12.00; USD: Ana owes Dana 30.00; ARS: square again after a payment
  await g.expense(ana, { desc: "Lunch", date: "2026-12-10", currency: "EUR", total: 2400, ...split4("me-even", "m1", "m2", 2400) });
  await g.expense(dana, { desc: "Taxi", date: "2026-12-11", currency: "USD", total: 3000, ...split4("me-all", "m2", "m1", 3000) });
  await g.expense(dana, { desc: "Empanadas", date: "2026-12-12", currency: "ARS", total: 2000000, ...split4("me-even", "m2", "m1", 2000000) });
  await g.add(dana, "payment", { from: "m1", to: "m2", currency: "ARS", amount: 1000000, date: "2026-12-13" });
  const before = balances(g.state);
  assert.ok(!before.ARS || Object.values(before.ARS).every((a) => a === 0), "ARS is square");
  const from = { group: g.state.group, seq: g.state.head.seq, hash: g.state.head.hash, code: "#5 · ABCD-EFGH" };

  for (const [starter, other] of [
    ["m1", "m2"],
    ["m2", "m1"],
  ] as const) {
    // the starter is m1 in the fresh tab, the other m2
    const ids = { [starter]: "m1", [other]: "m2" };
    const bodies = carryOver(g.state, ids, from, "2026-12-16");
    assert.deepEqual(bodies.map((b) => b.currency), ["EUR", "USD"], "nothing for a square currency");
    for (const b of bodies) {
      assert.equal(b.imported, "the closed tab, record #5 · ABCD-EFGH");
      assert.equal(b.note, `Carried over from the closed tab ${g.state.group} at #${g.state.head.seq}, head ${g.state.head.hash}.`);
    }
    const fresh = await makeGroup({ name: "fresh", tab: "Other", session: false });
    for (const b of bodies) await fresh.expense({ id: "m1", passkey: fresh.admin.passkey }, b);
    const after = balances(fresh.state);
    for (const cur of ["EUR", "USD"]) {
      assert.equal(after[cur]![ids[starter]!], before[cur]![starter], `${cur}: the starter stands where they stood`);
      assert.equal(after[cur]![ids[other]!], before[cur]![other], `${cur}: the other person too`);
    }
  }
});

/** Ana and Dana's tab, closed, standing at: EUR Dana owes Ana 12.00; USD Ana owes Dana 30.00; GBP Dana owes Ana 0.07;
 * ARS square. */
async function closedWithBalances() {
  const g = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
  const ana = { id: "m1", passkey: g.admin.passkey };
  const dana = await g.join("m2", g.tabInvite!);
  await g.expense(ana, { desc: "Lunch", date: "2026-12-10", currency: "EUR", total: 2400, ...split4("me-even", "m1", "m2", 2400) });
  await g.expense(dana, { desc: "Taxi", date: "2026-12-11", currency: "USD", total: 3000, ...split4("me-all", "m2", "m1", 3000) });
  await g.expense(ana, { desc: "Stamps", date: "2026-12-11", currency: "GBP", total: 7, ...split4("me-all", "m1", "m2", 7) });
  await g.expense(dana, { desc: "Empanadas", date: "2026-12-12", currency: "ARS", total: 2000000, ...split4("me-even", "m2", "m1", 2000000) });
  await g.add(dana, "payment", { from: "m1", to: "m2", currency: "ARS", amount: 1000000, date: "2026-12-13" });
  await g.add({ id: "m2", passkey: dana.passkey }, "close", {});
  return { g, ana: g.admin, dana };
}

test("a fresh tab's people: its starter is the closed tab's member with the same passkey; nobody else", async () => {
  const { g, ana, dana } = await closedWithBalances();
  const from = { group: g.state.group, head: g.state.head.hash };
  const byDana = await makeGroup({ name: "Dana and Ana", adminName: "Dana", tab: "Ana", session: false, passkey: dana.passkey, tabFrom: from });
  assert.deepEqual(freshIds(g.state, byDana.state), { m2: "m1", m1: "m2" });
  assert.deepEqual(byDana.state.tab_from, from, "the fold keeps the signed source");
  assert.deepEqual(tabMemo(byDana.state, "Ana"), { with: "Ana", from: g.state.group });
  const byAna = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false, passkey: ana.passkey, tabFrom: from });
  assert.deepEqual(freshIds(g.state, byAna.state), { m1: "m1", m2: "m2" });
  // Ben on a shared phone, with his own passkey: not one of the two, so nothing comes over to him
  const byBen = await makeGroup({ name: "Ben and Dana", adminName: "Ben", tab: "Dana", session: false, tabFrom: from });
  assert.equal(freshIds(g.state, byBen.state), null);
  assert.deepEqual(missingCarry(g.state, byBen.state, "2026-12-16"), []);
  // a fresh tab that names another head, or none, takes nothing from this one
  const wrongHead = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false, passkey: ana.passkey, tabFrom: { ...from, head: g.state.entries[0]!.hash } });
  assert.deepEqual(missingCarry(g.state, wrongHead.state, "2026-12-16"), []);
  const plain = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false, passkey: ana.passkey });
  assert.deepEqual(missingCarry(g.state, plain.state, "2026-12-16"), []);
});

test("bringing the balance over, cut short and finished later: exactly the missing currencies, never one twice (voided or not), both people where they stood, with opposite signs", async () => {
  const { g, ana, dana } = await closedWithBalances();
  const before = balances(g.state);
  const from = { group: g.state.group, head: g.state.head.hash };
  for (const [starter, key] of [
    ["m1", ana.passkey],
    ["m2", dana.passkey],
  ] as const) {
    const names = starter === "m1" ? ["Ana", "Dana"] : ["Dana", "Ana"];
    const fresh = await makeGroup({ name: `${names[0]} and ${names[1]}`, adminName: names[0], tab: names[1], session: false, passkey: key, tabFrom: from });
    const me = { id: "m1", passkey: key };
    const all = missingCarry(g.state, fresh.state, "2026-12-16");
    assert.deepEqual(all.map((b) => b.currency), ["EUR", "GBP", "USD"], "ARS is square: nothing for it");
    // the first Face ID went through, the second was cancelled: the page is closed
    await fresh.expense(me, all[0]!);
    const left = missingCarry(g.state, fresh.state, "2026-12-17");
    assert.deepEqual(left.map((b) => b.currency), ["GBP", "USD"], "finishing later offers exactly what is missing");
    // someone adds a lunch meanwhile: not a carried balance, nothing changes in what is missing
    await fresh.expense(me, { desc: "Lunch", date: "2026-12-17", currency: "EUR", total: 1000, ...split4("me-even", "m1", "m2", 1000) });
    assert.deepEqual(missingCarry(g.state, fresh.state, "2026-12-17").map((b) => b.currency), ["GBP", "USD"]);
    for (const b of left) await fresh.expense(me, b);
    assert.deepEqual(missingCarry(g.state, fresh.state, "2026-12-17"), [], "all here: nothing more to bring");
    // a carried entry voided by hand is not offered again
    const eur = fresh.state.entries.find((e) => e.kind === "expense" && e.body.currency === "EUR" && e.body.desc === "Balance from before")!;
    const after = balances(fresh.state);
    await fresh.voidEntry(me, eur.seq);
    assert.deepEqual(missingCarry(g.state, fresh.state, "2026-12-17"), [], "never a second time");
    // both people stand where they stood in the closed tab, in every carried currency (the lunch aside)
    const ids = freshIds(g.state, fresh.state)!;
    for (const cur of ["GBP", "USD"]) {
      for (const old of ["m1", "m2"]) assert.equal(after[cur]![ids[old]!], before[cur]![old], `${starter} started it: ${cur} for ${old}`);
    }
    // the starter paid the lunch: their half of it is on top (Ana +5.00 when she started it, -5.00 when Dana did)
    assert.equal(after.EUR![ids.m1!]! - (starter === "m1" ? 500 : -500), before.EUR!.m1, `${starter} started it: EUR for Ana, the lunch aside`);
  }
});
