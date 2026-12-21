// The start page's numbers across groups and tabs (web/stats.ts): a ledger's slice in one currency, the sums across
// ledgers, the ranges and the columns, and the words a row and a group's header share. Fixture people only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { viewIn, type MarketTable } from "../src/core/convert.ts";
import type { ExpenseBody } from "../src/core/types.ts";
import { addDays, better, groupLine, onePerson, pickCurrency, rangesFor, rateDays, sliceOf, spendOf, standOf, type Row, type Slice } from "../web/stats.ts";
import { CARRY_MARK } from "../web/tab-view.ts";
import { makeGroup, makePasskey } from "./helpers.ts";

const TABLE = (day: string): MarketTable => ({ day, source: "market rate (test)", rates: { USD: 1, EUR: 0.8, CLP: 1000 } });
const every = (day: string) => TABLE(day);
const none = () => undefined;
/** what is open now, at today's rates: the euro went up since */
const LATEST: MarketTable = { day: "2026-12-19", source: "market rate (test)", rates: { USD: 1, EUR: 0.5, CLP: 1000 } };
const yes = () => true;
const spent = (desc: string, date: string, currency: string, total: number, payer: string, owed: Record<string, number>, o: Partial<ExpenseBody> = {}): ExpenseBody => ({
  desc,
  date,
  currency,
  total,
  paid: [{ m: payer, amt: total }],
  owed: Object.entries(owed).map(([m, amt]) => ({ m, amt })),
  ...o,
});

test("a slice: own shares by day and kind, what was paid, the standing as chit_balances has it", async () => {
  const g = await makeGroup({ name: "Patagonia", mainCurrency: "USD", session: true });
  const ben = await g.addMember("Ben");
  await g.expense(g.admin, spent("Dinner", "2026-12-01", "USD", 3000, "m1", { m1: 1000, m2: 2000 }, { kind: "food" }));
  await g.expense(ben, spent("Wine", "2026-12-01", "USD", 1000, "m2", { m1: 500, m2: 500 }, { kind: "food" }));
  await g.expense(g.admin, spent("Bus", "2026-12-02", "CLP", 20000, "m1", { m1: 10000, m2: 10000 }, { kind: "transport" }));
  await g.expense(ben, spent("Ben's own", "2026-12-03", "USD", 700, "m2", { m2: 700 }));
  const gone = await g.expense(g.admin, spent("Twice", "2026-12-03", "USD", 900, "m1", { m1: 900 }));
  await g.voidEntry(g.admin, gone.seq);
  await g.payment(ben, { date: "2026-12-04", currency: "USD", amount: 500, from: "m2", to: "m1" });
  const me = { member: "m1", cred: "c1" };
  const { slice, need } = sliceOf(g.state, me, "USD", every, LATEST, yes);
  assert.deepEqual(need, []);
  assert.deepEqual(slice.rows, [
    ["2026-12-01", "food", 1500, 3000, 2],
    ["2026-12-02", "transport", 1000, 2000, 1],
  ] satisfies Row[]);
  assert.equal(slice.stand, viewIn(g.state, "USD", {}, every).net["m1"], "the same number as the group's page and chit_balances");
  assert.equal(slice.stand, 2000 - 500 + 1000 - 500);
  assert.equal(slice.approx, true, "CLP went in at its day's market rate");
  assert.equal(slice.final, true);
  assert.equal(slice.who, "Ana");
  // a day's table not known here yet: asked for, the entry is left out and said so, and it is never kept as final
  const dark = sliceOf(g.state, me, "USD", none, LATEST, yes);
  assert.deepEqual(dark.need, ["2026-12-02"]);
  assert.equal(dark.slice.left, 1);
  assert.deepEqual([dark.slice.rest, dark.slice.stand, dark.slice.out], [[], 2000 - 500 - 500 + 1000, 1], "as on the group's page the pesos stay apart, here at today's rate, and it counts as missing");
  const noRates = sliceOf(g.state, me, "USD", none, null, yes).slice;
  assert.deepEqual([noRates.rest, noRates.stand, noRates.out], [[["CLP", 10000]], 1000, 2]);
  assert.equal(dark.slice.final, false);
  assert.equal(sliceOf(g.state, me, "USD", every, LATEST, (d) => d !== "2026-12-02").slice.final, false, "today's table may still change");
  // a rate on the entry itself is not "about", and needs no table
  const own = await makeGroup({ mainCurrency: "USD", session: true });
  await own.expense(own.admin, spent("Bus", "2026-12-02", "CLP", 20000, "m1", { m1: 20000 }, { fx: [{ to: "USD", rate: "0.002", source: "my bank" }] }));
  const o = sliceOf(own.state, me, "USD", none, LATEST, yes).slice;
  assert.deepEqual([o.rows, o.approx, o.left, o.final], [[["2026-12-02", "transport", 4000, 4000, 1]], false, 0, true]);
});

test("not spending: money moved around, and a closed tab's balance carried into the fresh one", async () => {
  const g = await makeGroup({ name: "Ana and Dana", tab: "Dana" });
  await g.expense(g.admin, spent("Balance from before", "2026-12-01", "EUR", 1200, "m2", { m1: 1200 }, { kind: "other", imported: `${CARRY_MARK}#6 · ABCD-EFGH` }));
  await g.expense(g.admin, spent("Settle up, revolut", "2026-12-01", "EUR", 300, "m1", { m2: 300 }, { imported: "Splitwise" }));
  await g.expense(g.admin, spent("Opening balance", "2026-12-01", "EUR", 700, "m1", { m2: 700 }, { kind: "other", imported: "Splitwise, as of 2026-12-01" }));
  await g.expense(g.admin, spent("Opening balance for rent", "2026-12-01", "EUR", 50, "m1", { m1: 50 }, { kind: "stay", imported: "Splitwise" }));
  await g.expense(g.admin, spent("Lunch", "2026-12-02", "EUR", 2400, "m1", { m1: 1200, m2: 1200 }, { kind: "food" }));
  await g.expense(g.admin, spent("Old dinner, settled", "2026-12-02", "EUR", 200, "m1", { m1: 100, m2: 100 }, { kind: "food", imported: "Splitwise" }));
  await g.expense(g.admin, spent("Revolut card", "2026-12-03", "EUR", 600, "m1", { m1: 600 }));
  const { slice } = sliceOf(g.state, { member: "m1", cred: "c" }, "EUR", none, LATEST, yes);
  assert.deepEqual(slice.rows.map((r) => [r[0], r[2], r[3], r[4]]), [["2026-12-02", 1300, 2600, 2], ["2026-12-03", 600, 600, 1]], "brought in with a kind, or logged here: spending, whatever it is called");
  assert.equal(slice.stand, -1200 + 300 + 700 + 1200 + 100, "the standing counts every one of them");
});

test("what is open now is worth today's rate: settled is nothing, whatever the rates did between the lunch and the payment", async () => {
  const me = { member: "m1", cred: "c" };
  const g = await makeGroup({ name: "Ana and Dana", tab: "Dana" });
  const rate = (day: string): MarketTable => ({ day, source: "t", rates: { USD: 1, EUR: day < "2026-12-05" ? 0.9 : 0.8 } });
  await g.expense(g.admin, spent("Lent", "2026-12-01", "EUR", 10000, "m1", { m2: 10000 }));
  assert.equal(sliceOf(g.state, me, "USD", rate, LATEST, yes).slice.stand, 20000, "100 EUR at today's 2 USD, as a person would say it");
  assert.equal(sliceOf(g.state, me, "USD", rate, LATEST, yes).slice.final, false, "and again tomorrow, at tomorrow's");
  await g.payment(g.admin, { date: "2026-12-08", currency: "EUR", amount: 10000, from: "m2", to: "m1" });
  const s = sliceOf(g.state, me, "USD", rate, LATEST, yes).slice;
  assert.deepEqual([s.stand, s.rest, s.about], [0, [], false]);
  // the same in a group kept in euros, seen in dollars; and its own number, not one worked out anew, is what is converted
  const e = await makeGroup({ mainCurrency: "EUR", session: true });
  const ben = await e.addMember("Ben");
  await e.expense(e.admin, spent("Lent", "2026-12-01", "EUR", 10000, "m1", { m2: 10000 }));
  await e.expense(ben, spent("Bus", "2026-12-02", "USD", 1000, "m2", { m1: 1000 }));
  assert.equal(groupLine(e.state, "m1", rate).text, "Ben owes you 91.00 EUR");
  const x = sliceOf(e.state, me, "USD", rate, LATEST, yes).slice;
  assert.deepEqual([x.stand, x.about], [18200, true]);
  assert.equal(sliceOf(e.state, me, "EUR", rate, LATEST, yes).slice.stand, 9100, "in its own currency: the row's number");
  await e.payment(ben, { date: "2026-12-09", currency: "EUR", amount: 9100, from: "m2", to: "m1" });
  assert.deepEqual([groupLine(e.state, "m1", rate).text, sliceOf(e.state, me, "USD", rate, LATEST, yes).slice.stand], ["You're all square", 0]);
});

test("a rate outage is never read as square, and every open balance of a group is in its row", async () => {
  const me = { member: "m1", cred: "c" };
  const rate = (day: string): MarketTable => ({ day, source: "t", rates: { USD: 1, EUR: day < "2026-12-05" ? 0.9 : 0.8 } });
  const g = await makeGroup({ mainCurrency: "EUR", session: true });
  const ben = await g.addMember("Ben");
  await g.payment(g.admin, { date: "2026-12-01", currency: "USD", amount: 10000, from: "m1", to: "m2" });
  await g.payment(ben, { date: "2026-12-08", currency: "USD", amount: 10000, from: "m2", to: "m1" });
  const whole = sliceOf(g.state, me, "EUR", rate, LATEST, yes).slice;
  const outage = sliceOf(g.state, me, "EUR", none, LATEST, yes).slice;
  assert.deepEqual([whole.stand, whole.out, outage.stand, outage.out], [1000, 0, 0, 2]);
  assert.equal(better(whole, outage), whole, "the dollars cancel out, the euros they were worth don't");
  // a debt with no rate stays in its own currency, after the main one: both are in the total, so both are in the row
  await g.expense(g.admin, spent("Bread", "2026-12-09", "EUR", 1000, "m1", { m2: 1000 }));
  await g.expense(ben, spent("Bus", "2026-12-10", "USD", 5000, "m2", { m1: 5000 }));
  assert.equal(groupLine(g.state, "m1", none).text, "Ben owes you 10.00 EUR · You owe Ben 50.00 USD");
  const s = sliceOf(g.state, me, "USD", none, LATEST, yes).slice;
  assert.deepEqual([s.stand, s.rest], [2000 - 5000, []]);
});

test("the days asked for are those of the person's own spending: payments need no rate of their day", async () => {
  const g = await makeGroup({ name: "Ana and Dana", tab: "Dana" });
  await g.payment(g.admin, { date: "2026-12-01", currency: "EUR", amount: 1000, from: "m1", to: "m2" });
  await g.payment(g.admin, { date: "2026-12-02", currency: "EUR", amount: 1000, from: "m2", to: "m1" });
  assert.deepEqual(rateDays(g.state, "m1", "USD"), []);
  assert.equal(sliceOf(g.state, { member: "m1", cred: "c" }, "USD", none, LATEST, () => false).slice.final, true);
  await g.expense(g.admin, spent("Lunch", "2026-12-03", "EUR", 2000, "m1", { m1: 1000, m2: 1000 }));
  await g.expense(g.admin, spent("Hers alone", "2026-12-04", "EUR", 2000, "m2", { m2: 2000 }));
  assert.deepEqual([rateDays(g.state, "m1", "USD"), rateDays(g.state, "m2", "USD")], [["2026-12-03"], ["2026-12-04", "2026-12-03"]]);
});

test("a closed tab has no standing; its spending still counts", async () => {
  const g = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
  await g.append(await g.signPasskey(g.next("m1", "expense", spent("Lunch", "2026-12-02", "EUR", 2400, "m1", { m1: 1200, m2: 1200 })), g.admin.passkey!));
  await g.append(await g.signPasskey(g.next("m1", "close", {}), g.admin.passkey!));
  const { slice } = sliceOf(g.state, { member: "m1", cred: "c" }, "EUR", none, LATEST, yes);
  assert.equal(slice.stand, null);
  assert.equal(slice.rows.length, 1);
  assert.deepEqual(standOf([slice]), { get: 0, owe: 0, net: 0, approx: false, rest: [] });
});

test("people who settle together count as one, as on the group's page", async () => {
  const g = await makeGroup({ mainCurrency: "USD", session: true });
  await g.addMember("Ben");
  await g.addMember("Cy");
  await g.expense(g.admin, spent("Cabin", "2026-12-01", "USD", 9000, "m2", { m1: 3000, m2: 3000, m3: 3000 }));
  await g.assumption(g.admin, { text: "Ana and Cy settle together", together: [["m1", "m3"]] });
  const { slice } = sliceOf(g.state, { member: "m1", cred: "c" }, "USD", none, LATEST, yes);
  assert.deepEqual([slice.stand, slice.party], [-6000, "Cy"]);
  assert.equal(groupLine(g.state, "m1", none).text, "You + Cy owe Ben 60.00 USD");
});

test("a group's row: its main currency, each currency as paid when nothing converts, and the days it waits for", async () => {
  const g = await makeGroup({ session: true });
  const ben = await g.addMember("Ben");
  assert.deepEqual(groupLine(g.state, "m1", none), { text: "Nothing logged yet", need: [] });
  await g.expense(g.admin, spent("Dinner", "2026-12-01", "USD", 3000, "m1", { m1: 1000, m2: 2000 }));
  assert.equal(groupLine(g.state, "m1", none).text, "Ben owes you 20.00 USD");
  await g.expense(g.admin, spent("Lunch", "2026-12-01", "USD", 1000, "m1", { m1: 500, m2: 500 }));
  await g.expense(ben, spent("Bus", "2026-12-02", "EUR", 800, "m2", { m1: 800 }));
  assert.deepEqual(groupLine(g.state, "m1", none).need, ["2026-12-02"]);
  assert.deepEqual(groupLine(g.state, "m1", every), { text: "Ben owes you 15.00 USD", need: [] });
  await g.payment(ben, { date: "2026-12-04", currency: "USD", amount: 1500, from: "m2", to: "m1" });
  assert.equal(groupLine(g.state, "m1", every).text, "You're all square");
});

const slice = (o: Partial<Slice>): Slice => ({ cred: "c1", member: "m1", who: "Ana", seq: 1, hash: "h", cur: "EUR", stand: 0, rest: [], rows: [], left: 0, out: 0, approx: false, about: false, live: 1, final: true, ...o });

test("across ledgers: what is owed to you and what you owe stay apart; what has no rate is named, never added", () => {
  const s = standOf([slice({ stand: 5000 }), slice({ stand: -36660, about: true }), slice({ stand: null }), slice({ stand: 100, rest: [["USD", -500]] }), slice({ rest: [["USD", 200], ["CLP", 9]] })]);
  assert.deepEqual(s, { get: 5100, owe: 36660, net: -31560, approx: true, rest: [["CLP", 9, 0], ["USD", 200, 500]] }, "two open debts in dollars never cancel out of sight");
});

test("a phone two people share never adds them up", () => {
  const a = { id: "a", slice: slice({ live: 5 }) };
  const b = { id: "b", slice: slice({ cred: "c2", who: "Ben", live: 7 }) };
  const c = { id: "c", slice: slice({ cred: "c3", who: "ana ", live: 4 }) };
  const one = onePerson([a, b, c]);
  assert.deepEqual([one.who, one.mine.map((x) => x.id), one.others], ["Ana", ["a", "c"], ["Ben"]], "Ana with two passkeys is one person");
  // two people called Ana in one group: the same name is not enough there
  const other = { id: "e", slice: slice({ cred: "c3", who: "Ana", live: 4 }) };
  assert.deepEqual([onePerson([a, other], [["c1", "c3"]]).mine.map((x) => x.id), onePerson([a, other], [["c1", "c3"]]).others], [["a"], ["Ana"]]);
  assert.deepEqual(onePerson([a, other], [["c3", "c7", "c1"]], ["c1", "c3"]).mine.map((x) => x.id), ["a"], "nor is saying so");
  // two names, both theirs (said here)
  assert.deepEqual([onePerson([a, b]).others, onePerson([a, b], [], ["c1", "c2"]).others, onePerson([a, b], [], ["c1", "c2"]).mine.length], [["Ana"], [], 2]);
  // Ana and Ben are in one group together (seen from Cy's): a passkey that goes by both names never joins them
  const n = { id: "n", slice: slice({ cred: "c9", who: "Cy", live: 1 }) };
  const both = [{ id: "x", slice: slice({ cred: "c4", who: "Ben" }) }, { id: "y", slice: slice({ cred: "c4", who: "Ana" }) }];
  for (const order of [[a, b, ...both, n], [...both, n, b, a], [b, ...both, a, n]]) {
    const got = onePerson(order, [["c9", "c1", "c2"]]);
    assert.ok(!(got.mine.includes(a) && got.mine.includes(b)), order.map((x) => x.id).join());
  }
  // a passkey that ties two names together joins them
  const d = { id: "d", slice: slice({ cred: "c2", who: "Ana", live: 1 }) };
  assert.deepEqual(onePerson([a, b, d]).others, []);
  assert.deepEqual(onePerson([]), { who: "", mine: [], others: [] });
});

test("the currency: the one most entries are kept in, and it stays", async () => {
  const a = await makeGroup({ mainCurrency: "USD", session: true });
  const b = await makeGroup({ mainCurrency: "EUR", session: true });
  await a.expense(a.admin, spent("x", "2026-12-01", "USD", 100, "m1", { m1: 100 }));
  assert.equal(pickCurrency([a.state, b.state]), "USD");
  assert.equal(pickCurrency([a.state, b.state], "EUR"), "USD", "nothing in it yet: never stuck there");
  await b.expense(b.admin, spent("y", "2026-12-01", "EUR", 100, "m1", { m1: 100 }));
  assert.equal(pickCurrency([a.state, b.state], "EUR"), "EUR", "as many: the one shown stays");
  assert.equal(pickCurrency([a.state, b.state], "USD"), "USD", "either way");
  await b.expense(b.admin, spent("y", "2026-12-01", "EUR", 100, "m1", { m1: 100 }));
  assert.equal(pickCurrency([a.state, b.state], "USD"), "USD");
  await b.expense(b.admin, spent("y", "2026-12-01", "EUR", 100, "m1", { m1: 100 }));
  assert.equal(pickCurrency([a.state, b.state], "USD"), "EUR", "three times as many: it moves over");
  assert.equal(pickCurrency([a.state], "EUR"), "USD");
  assert.equal(pickCurrency([]), undefined);
});

test("ranges: a shorter one is offered only when it says something else than all of it", () => {
  const today = "2026-12-19";
  const row = (d: string): Row => [d, "food", 100, 0, 1];
  assert.deepEqual(rangesFor([row("2026-12-01"), row("2026-12-18")], today), ["all"]);
  assert.deepEqual(rangesFor([row("2026-11-01"), row("2026-12-18")], today), ["30d", "all"]);
  assert.deepEqual(rangesFor([row("2026-03-01"), row("2026-04-18")], today), ["all"], "nothing in the last 30 days");
  assert.deepEqual(rangesFor([row("2025-03-01"), row("2026-11-30"), row("2026-12-18")], today), ["30d", "12m", "all"]);
  assert.deepEqual(rangesFor([], today), ["all"]);
  // a friend in a later time zone already dates it tomorrow: still in the last 30 days and 12 months, no extra range
  assert.deepEqual(rangesFor([row("2026-11-07"), row("2026-12-18"), row("2026-12-20")], today), ["30d", "all"]);
  assert.deepEqual(rangesFor([row("2026-12-18"), row("2026-12-20")], today), ["all"]);
  const tomorrow = spendOf([{ id: "g", rows: [row("2026-11-07"), row("2026-12-20")] }], "30d", today)!;
  assert.deepEqual([tomorrow.from, tomorrow.to, tomorrow.days, tomorrow.buckets.length], ["2026-11-21", "2026-12-20", 30, 30], "still 30 days, one later");
  assert.equal(tomorrow.share, 100, "tomorrow's entry is in the 30 days, the one from November is not");
  // 12 months stay 12 calendar months when tomorrow is a new month
  const spring = spendOf([{ id: "g", rows: [row("2023-03-15"), row("2023-06-01"), row("2024-04-01")] }], "12m", "2024-03-31")!;
  assert.deepEqual([spring.from, spring.to, spring.share], ["2023-05-01", "2024-04-01", 200], "June and tomorrow are in, March is not");
  // tomorrow only paid for others: the ranges offered are the ones the card can show
  const paidOnly: Row = ["2026-12-20", "food", 0, 500, 0];
  const offered = rangesFor([row("2026-11-01"), row("2026-11-20"), paidOnly], today);
  for (const r of offered) assert.ok(spendOf([{ id: "g", rows: [row("2026-11-01"), row("2026-11-20"), paidOnly] }], r, today), `${r} is offered, so it shows something`);
  // a typo far ahead stays out of the short ranges: they never stretch past tomorrow
  assert.deepEqual(rangesFor([row("2026-12-18"), row("2027-06-01")], today), ["30d", "12m", "all"]);
  assert.equal(spendOf([{ id: "g", rows: [row("2026-12-18"), row("2027-06-01")] }], "30d", today)!.to, today);
});

test("columns: days, weeks from Monday, months, years; every day in exactly one, and they add up", () => {
  const today = "2026-12-19";
  const many = (from: string, n: number, step = 1): Row[] => Array.from({ length: n }, (_, i): Row => [addDays(from, i * step), i % 2 ? "food" : "stay", 100 + i, 50, 1]);
  for (const [rows, unit] of [[many("2026-12-01", 10), "day"], [many("2026-11-01", 48), "week"], [many("2026-01-05", 300), "month"], [many("2021-06-01", 200, 10), "year"]] as const) {
    const s = spendOf([{ id: "g", rows }], "all", today)!;
    assert.equal(s.unit, unit);
    assert.equal(s.buckets.reduce((n, b) => n + b.share, 0), s.share);
    assert.equal(s.share, rows.reduce((n, r) => n + r[2], 0));
    assert.equal(s.buckets[0]!.from, s.from);
    assert.equal(s.buckets.at(-1)!.to, s.to);
    for (let i = 1; i < s.buckets.length; i++) assert.equal(s.buckets[i]!.from, addDays(s.buckets[i - 1]!.to, 1), "no day twice, none missing");
    assert.ok(s.buckets.length <= 37, `${unit}: ${s.buckets.length}`);
  }
  const w = spendOf([{ id: "g", rows: many("2026-11-01", 48) }], "all", today)!;
  assert.deepEqual([w.buckets[0], w.buckets[1]!.from], [{ from: "2026-11-01", to: "2026-11-01", share: 100, n: 1 }, "2026-11-02"], "1 Nov 2026 is a Sunday");
});

test("any day the ledger takes, a typo's too, ends in a few columns", () => {
  const row = (d: string): Row => [d, "food", 100, 0, 1];
  for (const days of [["9999-12-31"], ["2026-12-01", "9999-12-31"], ["0001-01-01", "2026-12-01"], ["0001-01-01", "9999-12-31"], ["0099-12-31", "0100-01-01"], ["2026-12-01", "2126-12-01"]]) {
    const s = spendOf([{ id: "g", rows: days.map(row) }], "all", "2026-12-19")!;
    assert.ok(s.buckets.length <= 45, `${days}: ${s.buckets.length}`);
    assert.equal(s.buckets.reduce((n, b) => n + b.share, 0), 100 * days.length, String(days));
    assert.deepEqual([s.buckets[0]!.from, s.buckets.at(-1)!.to], [days[0], days.at(-1)]);
  }
});

test("what is kept: never an older record, never the same one with more missing", () => {
  const kept = slice({ seq: 5, hash: "h5", stand: 100 });
  assert.equal(better(kept, slice({ seq: 4, hash: "h4" })).seq, 5);
  assert.equal(better(kept, slice({ seq: 5, hash: "h5", stand: 0, out: 2 })).stand, 100, "its rates could not be had just now: two dollar payments that cancel out leave no rest, and are missing all the same");
  assert.equal(better(slice({ seq: 5, hash: "h5", left: 2 }), slice({ seq: 5, hash: "h5", left: 1 })).left, 1);
  assert.equal(better(kept, slice({ seq: 6, hash: "h6", left: 1 })).seq, 6, "a newer record, even with something missing (it says so)");
  assert.equal(better(kept, slice({ seq: 4, cur: "USD" })).cur, "USD");
  assert.equal(better(kept, slice({ seq: 4, cred: "c2" })).cred, "c2", "someone else's");
});

test("a range cuts everything; a picked kind or ledger narrows only the columns", () => {
  const today = "2026-12-19";
  const a: Row[] = [["2026-01-01", "stay", 9000, 0, 1], ["2026-12-01", "food", 300, 600, 2], ["2026-12-02", "stay", 700, 0, 1]];
  const b: Row[] = [["2026-12-02", "food", 1000, 0, 1], ["2026-12-24", "flight", 5000, 5000, 1]];
  const L = [{ id: "a", rows: a }, { id: "b", rows: b }];
  const s = spendOf(L, "30d", today)!;
  assert.deepEqual([s.from, s.to, s.days, s.share, s.paid, s.n], ["2026-11-20", "2026-12-19", 30, 2000, 600, 4], "booked for later is not in the last 30 days");
  assert.deepEqual(s.kinds, [{ kind: "food", share: 1300, n: 3 }, { kind: "stay", share: 700, n: 1 }]);
  assert.deepEqual(s.ledgers, [{ id: "a", share: 1000, n: 3 }, { id: "b", share: 1000, n: 1 }]);
  const food = spendOf(L, "30d", today, { kind: "food" })!;
  assert.deepEqual([food.share, food.buckets.reduce((n, x) => n + x.share, 0)], [2000, 1300]);
  assert.equal(spendOf(L, "30d", today, { ledger: "b" })!.buckets.reduce((n, x) => n + x.share, 0), 1000);
  assert.equal(spendOf(L, "all", today)!.to, "2026-12-24");
  assert.equal(spendOf([{ id: "a", rows: [["2026-12-01", "food", 0, 600, 0]] }], "all", today), null, "only paid for others: nothing spent");
  const gift = spendOf([{ id: "a", rows: [["2026-12-01", "food", 0, 3000, 0], ["2026-12-02", "food", 500, 1000, 1]] }], "all", today)!;
  assert.deepEqual([gift.from, gift.paid, gift.share], ["2026-12-01", 4000, 500], "a dinner paid all for someone else is in what was paid");
});

test("the start page's class names are its own: none is used on another page (the split form once shared one)", () => {
  const css = readFileSync(new URL("../web/app.css", import.meta.url), "utf8");
  const ts = ["dashboard", "render", "tab", "create", "join", "welcome", "split", "notify"].map((f) => readFileSync(new URL(`../web/${f}.ts`, import.meta.url), "utf8")).join("\n");
  assert.ok(/\.hs-row/.test(css));
  assert.equal(/["'` ]hs-[a-z]/.test(ts), false);
});
