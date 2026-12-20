// Fixing an entry on the page (web/fix.ts): what the correction carries over, what the form may not touch, which rates
// stay and which are looked up, and what is said when the entry went meanwhile. Every body made here is signed with a
// passkey and folded by the real chain. Fixture people: Ana (m1, admin), Ben (m2), Cy (m3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { isAutoRate } from "../src/core/convert.ts";
import { balances, cashLots } from "../src/core/ledger.ts";
import { rateFrom } from "../src/core/money.ts";
import type { Entry, ExpenseBody, Fx, PaymentBody } from "../src/core/types.ts";
import { evenParts, fixedExpense, fixedPayment, goneText, isEven, keptParts, locksOf, ratesAfter, saidAfter, unchanged, type AutoRate, type ExpenseFix } from "../web/fix.ts";
import { makeGroup, type GroupBuilder, type MemberCtx } from "./helpers.ts";

type Exp = Extract<Entry, { kind: "expense" }>;
type Pay = Extract<Entry, { kind: "payment" }>;

const none: AutoRate = () => undefined;
const autoSrc = (day: string) => `market rate (test table), ${day}, automatic`;
const market: AutoRate = (_c, _a, day) => ({ to: "EUR", rate: "0.5", source: autoSrc(day) });

const full: ExpenseBody = {
  desc: "Cabin",
  date: "2026-12-05",
  end_date: "2026-12-07",
  time: "20:30",
  tz: "America/Santiago",
  kind: "cabin by the lake",
  place: "Puerto Varas",
  currency: "USD",
  total: 10_000,
  paid: [{ m: "m1", amt: 10_000 }],
  owed: [{ m: "m1", amt: 3333 }, { m: "m2", amt: 3334 }, { m: "m3", amt: 3333 }],
  note: "Two nights,  cleaning included",
  imported: "Splitwise, as of 2026-12-04",
};

/** What the form says when nothing was touched. */
const asIs = (b: ExpenseBody): ExpenseFix => ({
  desc: b.desc,
  date: b.date,
  ...(b.end_date ? { end_date: b.end_date } : {}),
  kind: b.kind ?? "",
  place: b.place ?? "",
  note: b.note ?? "",
  money: { currency: b.currency, total: b.total, paid: b.paid, owed: b.owed, evenly: false },
});

async function three(): Promise<{ g: GroupBuilder; ben: MemberCtx; cy: MemberCtx }> {
  const g = await makeGroup({ mainCurrency: "EUR" });
  return { g, ben: await g.addMember("Ben"), cy: await g.addMember("Cy") };
}
const entry = <T extends Entry = Exp>(g: GroupBuilder, seq: number): T => g.state.entries.find((e) => e.seq === seq) as T;
/** Signed by `by`'s passkey, as the page does, and folded. */
const save = (g: GroupBuilder, by: MemberCtx, type: "expense" | "payment", body: ExpenseBody | PaymentBody) =>
  g.signPasskey(g.next(by.id, type, body as never), by.passkey).then((e) => g.append(e));

test("a fix of one thing keeps everything else, to the byte", async () => {
  const { g, ben } = await three();
  const { seq } = await g.expense(g.admin, full);
  const e = entry(g, seq);
  const body = fixedExpense(e, "m2", { ...asIs(full), place: "Frutillar" }, none);
  assert.deepEqual(body, { ...full, place: "Frutillar", replaces: seq });
  const before = balances(g.state);
  await save(g, ben, "expense", body);
  assert.deepEqual(balances(g.state), before, "no money moved");
  assert.equal(entry(g, seq).voided?.replaced_by, g.state.head.seq);
  assert.equal(entry(g, seq).voided?.actor, "m2");
  assert.deepEqual(full.owed.map((s) => s.amt), [3333, 3334, 3333], "the old entry itself is not touched");
});

test("nothing changed: nothing to sign, whoever looks; one letter is a change", async () => {
  const { g } = await three();
  const { seq } = await g.expense(g.admin, { ...full, said_by: "m3" });
  const e = entry(g, seq);
  for (const me of ["m1", "m2", "m3"]) assert.ok(unchanged(e, fixedExpense(e, me, asIs(e.body), none)), me);
  assert.ok(!unchanged(e, fixedExpense(e, "m1", { ...asIs(e.body), desc: "Cabins" }, none)));
  assert.ok(!unchanged(e, fixedExpense(e, "m1", { ...asIs(e.body), note: "" }, none)));
  // an end day on the day itself, and an empty note: odd, but the record took them, and looking changes nothing
  const odd = await g.expense(g.admin, { ...full, end_date: full.date, note: "" });
  const o = entry(g, odd.seq);
  assert.ok(unchanged(o, fixedExpense(o, "m1", asIs(o.body), none)));
});

test("optional parts: emptied ones go, filled ones come, an end day stays while it is there", async () => {
  const { g } = await three();
  const { seq } = await g.expense(g.admin, full);
  const e = entry(g, seq);
  const bare = fixedExpense(e, "m1", { ...asIs(full), kind: "", place: "", note: "", end_date: undefined }, none);
  for (const k of ["kind", "place", "note", "end_date"]) assert.ok(!(k in bare), k);
  assert.equal(bare.time, "20:30");
  assert.equal(bare.tz, "America/Santiago");
  const moved = fixedExpense(e, "m1", { ...asIs(full), date: "2026-12-06" }, none);
  assert.deepEqual([moved.date, moved.end_date], ["2026-12-06", "2026-12-07"]);
  assert.ok(!("end_date" in fixedExpense(e, "m1", { ...asIs(full), date: "2026-12-07" }, none)), "one day: no end day");
  await save(g, g.admin, "expense", bare);
});

test("split evenly: the same people and total keep their cents; a new total is split anew", async () => {
  const { g } = await three();
  const { seq } = await g.expense(g.admin, full);
  const e = entry(g, seq);
  const evenly = (total: number, owed: ExpenseBody["owed"]) => ({ currency: "USD", total, paid: [{ m: "m1", amt: total }], owed, evenly: true });
  // the form's own even split puts the odd cent on the first; the entry had it on the second
  const first = [{ m: "m1", amt: 3334 }, { m: "m2", amt: 3333 }, { m: "m3", amt: 3333 }];
  assert.ok(unchanged(e, fixedExpense(e, "m1", { ...asIs(full), money: evenly(10_000, first) }, none)));
  // told one by one, the odd cent is meant
  assert.deepEqual(fixedExpense(e, "m1", { ...asIs(full), money: { ...evenly(10_000, first), evenly: false } }, none).owed, first);
  const two = [{ m: "m1", amt: 5000 }, { m: "m2", amt: 5000 }];
  assert.deepEqual(fixedExpense(e, "m1", { ...asIs(full), money: evenly(10_000, two) }, none).owed, two);
  const more = [{ m: "m1", amt: 4000 }, { m: "m2", amt: 4000 }, { m: "m3", amt: 4000 }];
  const body = fixedExpense(e, "m1", { ...asIs(full), money: evenly(12_000, more) }, none);
  assert.deepEqual([body.total, body.paid, body.owed], [12_000, [{ m: "m1", amt: 12_000 }], more]);
  await save(g, g.admin, "expense", body);
  assert.deepEqual(balances(g.state).USD, { m1: 8000, m2: -4000, m3: -4000 });
  assert.ok(isEven(full.owed));
  assert.ok(!isEven([{ m: "m1", amt: 1 }, { m: "m2", amt: 3 }]));
});

test("what the form can't show stays and says why; what is safe can still change", async () => {
  const { g, ben } = await three();
  const lot = await g.cash(g.admin, { member: "m1", currency: "ARS", amount: 100_000, cost_currency: "EUR", cost: 8000, source: "ATM, fee included", date: "2026-12-01" });
  const items = [{ label: "Steak", amt: 6000, for: ["m1"] }, { label: "Pasta", amt: 4000, for: ["m2", "m3"] }];
  const base = { desc: "Dinner", date: "2026-12-05", currency: "ARS", total: 10_000, paid: [{ m: "m1", amt: 10_000 }], owed: [{ m: "m1", amt: 6000 }, { m: "m2", amt: 2000 }, { m: "m3", amt: 2000 }] };
  const cases: Array<[RegExp, ExpenseBody]> = [
    [/items of a receipt/, { ...base, items }],
    [/More than one person paid/, { ...base, paid: [{ m: "m1", amt: 7000 }, { m: "m2", amt: 3000 }] }],
    [/paid from cash/, { ...base, fx: [{ to: "EUR", rate: rateFrom(800, "EUR", 10_000, "ARS"), source: "cash", charged: 800, lots: [{ seq: lot.seq, amt: 10_000 }] }] }],
    [/bank charged/, { ...base, fx: [{ to: "EUR", rate: rateFrom(123, "EUR", 10_000, "ARS"), source: "bank", charged: 123 }] }],
  ];
  for (const [why, b] of cases) {
    const { seq } = await g.expense(g.admin, b);
    const e = entry(g, seq);
    const l = locksOf(e);
    assert.match(l.money!, why);
    assert.match(l.money!, /tell your assistant/);
    assert.equal(l.currency, null, "one line is enough");
    const sneaky = { currency: "USD", total: 1, paid: [{ m: "m2", amt: 1 }], owed: [{ m: "m2", amt: 1 }], evenly: true };
    const body = fixedExpense(e, "m2", { ...asIs(b), desc: "Dinner at Don Julio", date: "2026-12-06", kind: "food", note: "Late", money: sneaky }, market);
    assert.deepEqual(body, { ...b, desc: "Dinner at Don Julio", date: "2026-12-06", kind: "food", note: "Late", replaces: seq }, String(why));
    await save(g, ben, "expense", body);
  }
  assert.equal(cashLots(g.state)[0]!.remaining, 90_000, "the cash it was paid from still counts once");
  const { seq } = await g.payment(ben, { from: "m2", to: "m1", currency: "ARS", amount: 500, date: "2026-12-05", fx: [{ to: "EUR", rate: rateFrom(7, "EUR", 500, "ARS"), source: "bank", charged: 7 }] });
  const p = entry<Pay>(g, seq);
  assert.match(locksOf(p).money!, /the amount stays as it is here/);
  assert.equal(fixedPayment(p, "m2", { date: p.body.date, note: "x", amount: 900 }, none).amount, 500);
});

test("rates: an automatic one stays on its day, is looked up on another; a given one is never touched", async () => {
  const auto: Fx = { to: "EUR", rate: "0.0007", source: autoSrc("2026-12-05") };
  const given: Fx = { to: "EUR", rate: "0.0008", source: "blue dollar, agreed", as_of: "2026-12-04" };
  const old = { date: "2026-12-05", currency: "ARS" };
  assert.deepEqual(ratesAfter({ ...old, fx: [auto] }, "ARS", "2026-12-05"), { kept: [auto], fresh: false });
  assert.deepEqual(ratesAfter({ ...old, fx: [auto] }, "ARS", "2026-12-06"), { kept: [], fresh: true });
  assert.deepEqual(ratesAfter({ ...old, fx: [auto] }, "USD", "2026-12-05"), { kept: [], fresh: true });
  assert.deepEqual(ratesAfter({ ...old, fx: [given] }, "ARS", "2026-12-06"), { kept: [given], fresh: false });
  assert.deepEqual(ratesAfter(old, "ARS", "2026-12-06"), { kept: [], fresh: false }, "it had none: a fix of the day gives it none");
  assert.deepEqual(ratesAfter(old, "USD", "2026-12-05"), { kept: [], fresh: true });
  assert.deepEqual(ratesAfter({ ...old, imported: "Splitwise" }, "USD", "2026-12-05"), { kept: [], fresh: false }, "imported history gets none");

  const { g } = await three();
  const body: ExpenseBody = { desc: "Taxi", date: "2026-12-05", currency: "ARS", total: 9000, paid: [{ m: "m1", amt: 9000 }], owed: [{ m: "m2", amt: 9000 }], fx: [auto] };
  const a = entry(g, (await g.expense(g.admin, body)).seq);
  const bigger = { ...asIs(body), money: { currency: "ARS", total: 18_000, paid: [{ m: "m1", amt: 18_000 }], owed: [{ m: "m2", amt: 18_000 }], evenly: true } };
  assert.deepEqual(fixedExpense(a, "m1", bigger, market).fx, [auto], "a new amount at the rate it had");
  const moved = fixedExpense(a, "m1", { ...asIs(body), date: "2026-12-06" }, market);
  assert.deepEqual(moved.fx, [{ to: "EUR", rate: "0.5", source: autoSrc("2026-12-06") }]);
  assert.ok(isAutoRate(moved.fx![0]!));
  assert.ok(!("fx" in fixedExpense(a, "m1", { ...asIs(body), date: "2026-12-06" }, none)), "no table for that day: none, never the old day's");
  await save(g, g.admin, "expense", moved);

  const b = entry(g, (await g.expense(g.admin, { ...body, fx: [given] })).seq);
  assert.match(locksOf(b).currency!, /rate by hand/);
  assert.equal(locksOf(b).money, null);
  assert.equal(locksOf(a).currency, null);
  assert.deepEqual(fixedExpense(b, "m1", { ...bigger, date: "2026-12-09" }, market).fx, [given]);
});

test("who said it: kept on the link owner's fix, never put in the mouth of someone else's", async () => {
  const { g, ben, cy } = await three();
  const { seq } = await g.expense(g.admin, { ...full, said_by: "m3" });
  const e = entry(g, seq);
  assert.deepEqual([saidAfter(e, "m1"), saidAfter(e, "m2"), saidAfter(e, "m3")], ["m3", undefined, undefined]);
  for (const by of [g.admin, ben, cy]) {
    const at = g.state.entries.at(-1) as Exp;
    await save(g, by, "expense", fixedExpense(at, by.id, { ...asIs(at.body), desc: `Cabin ${by.name}` }, none));
  }
  assert.deepEqual(g.state.entries.map((x) => x.body.said_by), ["m3", "m3", undefined, undefined]);
  const name = (m: string) => ({ m1: "Ana", m2: "Ben", m3: "Cy" })[m]!;
  assert.deepEqual(keptParts(e, "m1", name), ["the time, 20:30", "imported from Splitwise, as of 2026-12-04", "said by Cy"]);
  assert.deepEqual(keptParts(e, "m2", name), ["the time, 20:30", "imported from Splitwise, as of 2026-12-04"]);
});

test("someone removed since: an old dinner they were part of can still be fixed", async () => {
  const { g } = await three();
  const { seq } = await g.expense(g.admin, full);
  await g.removeMember("m3");
  const e = entry(g, seq);
  await save(g, g.admin, "expense", fixedExpense(e, "m1", { ...asIs(full), desc: "The cabin" }, none));
  assert.equal((g.state.entries.at(-1) as Exp).body.owed.length, 3);
});

test("a payment: amount, day and note change; who paid whom and how stay, also after the payee's list changed", async () => {
  const { g, ben } = await three();
  const way = { kind: "revolut" as const, handle: "anaexample" };
  await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: [way] } as never), g.admin.passkey));
  const pay: PaymentBody = { from: "m2", to: "m1", currency: "USD", amount: 4000, date: "2026-12-05", time: "09:15", note: "Paid by Revolut", via: { kind: "revolut", to: "anaexample" }, fx: [{ to: "EUR", rate: "0.9", source: autoSrc("2026-12-05") }] };
  const { seq } = await g.payment(ben, pay);
  await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: [] } as never), g.admin.passkey));
  const e = entry<Pay>(g, seq);
  assert.ok(unchanged(e, fixedPayment(e, "m1", { date: pay.date, note: pay.note!, amount: 4000 }, market)));
  const body = fixedPayment(e, "m2", { date: "2026-12-06", note: "", amount: 2500 }, market);
  const { note: _gone, ...rest } = pay;
  assert.deepEqual(body, { ...rest, date: "2026-12-06", amount: 2500, fx: [{ to: "EUR", rate: "0.5", source: autoSrc("2026-12-06") }], replaces: seq });
  await save(g, ben, "payment", body);
  assert.deepEqual(balances(g.state).USD, { m1: -2500, m2: 2500 });
  assert.deepEqual(keptParts(e, "m2", (m) => m), ["the time, 09:15", "via Revolut"]);
});

test("changed or deleted meanwhile: said in words, by whom, and nothing to sign", async () => {
  const { g, ben } = await three();
  const name = (m: string) => ({ m1: "Ana", m2: "Ben" })[m]!;
  const a = (await g.expense(g.admin, full)).seq;
  const b = (await g.expense(g.admin, full)).seq;
  assert.equal(goneText(g.state, a, "m1", name), null);
  await g.voidEntry(ben, a);
  const by = (await g.expense(ben, { ...full, desc: "Hut", replaces: b })).seq;
  assert.deepEqual(goneText(g.state, a, "m1", name), { mine: false, text: `Ben deleted #${a} meanwhile. Nothing was signed.` });
  assert.deepEqual(goneText(g.state, b, "m1", name), { mine: false, text: `Ben changed #${b} meanwhile: #${by} is in its place. Nothing was signed.` });
  assert.deepEqual(goneText(g.state, b, "m2", name), { mine: true, text: `You changed #${b} already: #${by} is in its place.` });
  await assert.rejects(save(g, g.admin, "expense", fixedExpense(entry(g, b), "m1", { ...asIs(full), desc: "Late" }, none)), "and the record refuses a late one");
});

test("an entry with an empty rate list, saved untouched: nothing to sign (the list stays as it was)", async () => {
  const { g, ben } = await three();
  const b: ExpenseBody = { ...full, imported: undefined, fx: [] };
  delete b.imported;
  const { seq } = await g.expense(g.admin, b);
  const e = entry(g, seq);
  assert.deepEqual(e.body.fx, [], "the record keeps the empty list");
  assert.equal(unchanged(e, fixedExpense(e, "m2", asIs(b), market)), true);
  assert.deepEqual(fixedExpense(e, "m2", { ...asIs(b), place: "Frutillar" }, market).fx, [], "a fix of another part keeps it too");
  const p = await save(g, ben, "payment", { from: "m2", to: "m1", currency: "USD", amount: 500, date: "2026-12-05", fx: [] });
  const pe = entry<Pay>(g, p.seq);
  assert.equal(unchanged(pe, fixedPayment(pe, "m1", { date: pe.body.date, note: "" }, market)), true);
});

test("a record replaced meanwhile: the number is another entry, so nothing is signed for it", async () => {
  const name = (m: string) => ({ m1: "Ana", m2: "Ben" })[m]!;
  const one = await three();
  const two = await three();
  const taxi = (await one.g.expense(one.g.admin, { ...full, desc: "Taxi", total: 1000, paid: [{ m: "m1", amt: 1000 }], owed: [{ m: "m2", amt: 1000 }] })).seq;
  const hotel = (await two.g.expense(two.g.admin, { ...full, desc: "Hotel", total: 50_000, paid: [{ m: "m1", amt: 50_000 }], owed: [{ m: "m2", amt: 50_000 }] })).seq;
  assert.equal(taxi, hotel, "the same number in both");
  const opened = entry(one.g, taxi).hash;
  assert.equal(goneText(one.g.state, taxi, "m1", name, opened), null, "the record it was opened on: still there");
  assert.deepEqual(goneText(two.g.state, hotel, "m1", name, opened), { mine: false, text: `#${hotel} is another entry now: the record was replaced. Nothing was signed.` });
});

test("a closed tab: nothing more, whoever closed it", async () => {
  const g = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
  const dana = await g.join("m2", g.tabInvite!);
  const name = (m: string) => ({ m1: "Ana", m2: "Dana" })[m]!;
  const { seq } = await g.expense({ id: "m1", passkey: g.admin.passkey }, { ...full, imported: undefined, paid: [{ m: "m1", amt: 10_000 }], owed: [{ m: "m1", amt: 5000 }, { m: "m2", amt: 5000 }] } as ExpenseBody);
  assert.equal(goneText(g.state, seq, "m1", name), null);
  await g.add({ id: "m2", passkey: dana.passkey }, "close", {});
  assert.deepEqual(goneText(g.state, seq, "m1", name), { mine: false, text: "Dana closed this tab, so nothing more can be added. Nothing was signed." });
  assert.deepEqual(goneText(g.state, seq, "m2", name), { mine: false, text: "You closed this tab, so nothing more can be added. Nothing was signed." });
});

test("an even split as it will be signed: who has the odd cent", () => {
  assert.deepEqual(evenParts([{ m: "m1", amt: 500 }, { m: "m2", amt: 501 }]), { lo: 500, hi: 501, more: ["m2"] });
  assert.deepEqual(evenParts([{ m: "m1", amt: 334 }, { m: "m2", amt: 333 }, { m: "m3", amt: 333 }]), { lo: 333, hi: 334, more: ["m1"] });
  assert.deepEqual(evenParts([{ m: "m1", amt: 400 }, { m: "m2", amt: 400 }]), { lo: 400, hi: 400, more: [] });
});
