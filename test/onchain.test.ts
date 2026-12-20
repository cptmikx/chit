// Payments found on chain (src/server/onchain.ts, CHAIN_LOOKUP): a crypto payment appended to the store is looked up
// at once on a fake Base node; each state; the amount looked for at the payment day's market rate; a transaction
// matched to one payment of a group only; the schedule (first checks, then backing off until 72 h after the payment);
// the lazy refresh on reads and its budget; the payee told once; a transaction's amount checked against the payment;
// the limits (a forced lookup, per group, per network, the queue); a correction keeping its transaction and not told
// twice; node text cleaned; "a matching transfer" unless it is the payer's. Nothing here reaches a network.
// Fixture people: Ana (m1), Ben (m2), Cy (m3).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PaymentBody, PayVia } from "../src/core/types.ts";
import type { ChainOptions } from "../src/server/chainscan/index.ts";
import { ChainLookups, chainText, cleanText, expectedAmount, FIRST_CHECKS_MS, foundMessage, rowView, SEEN_FAST_MS, WINDOW_MS } from "../src/server/onchain.ts";
import type { Market, RateTable } from "../src/server/rates.ts";
import { Store } from "../src/server/store.ts";
import { FakeBase, h, topic, USDC_BASE as USDC, usdc, word } from "./fake-base.ts";
import { makeGroup, type GroupBuilder, type MemberCtx } from "./helpers.ts";

const T0 = Date.UTC(2026, 11, 16, 12);
const ANA = "0x00000000000000000000000000000000000a11ce";
const BEN = "0x0000000000000000000000000000000000000b0b";
const OTHER = "0x00000000000000000000000000000000000000c7";

// ---------------------------------------------------------------- a group in a store

interface World {
  g: GroupBuilder;
  ben: MemberCtx;
  cy: MemberCtx;
  store: Store;
  chain: ChainLookups;
  node: FakeBase;
  clock: { t: number };
  found: Array<[string, number, string]>;
  pay(body: Partial<PaymentBody> & { via?: PayVia }): Promise<number>;
}

async function world(o: { market?: Market; firstChecksMs?: number[]; chain?: ChainOptions; limits?: { groupPerHour?: number; networkPerMinute?: number; queueMax?: number }; benListed?: boolean } = {}): Promise<World> {
  const clock = { t: T0 };
  const g = await makeGroup({ start: new Date(T0 - 3_600_000).toISOString() });
  const ben = await g.addMember("Ben");
  const cy = await g.addMember("Cy");
  await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: [{ kind: "crypto", network: "base", token: "USDC", address: ANA }] }), g.admin.passkey));
  // Ben lists his own wallet (a transfer from it is his), unless the test says not
  if (o.benListed !== false) await g.append(await g.signPasskey(g.next("m2", "pay_to", { ways: [{ kind: "crypto", network: "base", token: "USDC", address: BEN }] }), ben.passkey));
  await g.expense(g.admin, { desc: "Boat", date: "2026-12-16", currency: "USD", total: 9_000, paid: [{ m: "m1", amt: 9_000 }], owed: [{ m: "m1", amt: 3_000 }, { m: "m2", amt: 3_000 }, { m: "m3", amt: 3_000 }] });
  const store = Store.open(":memory:", { onchain: true });
  await store.createGroup(g.events[0]!, g.viewKey, g.events[0]!.ts);
  for (const e of g.events.slice(1)) await store.append(g.group, async () => e);
  const node = new FakeBase(clock);
  const found: Array<[string, number, string]> = [];
  const chain = new ChainLookups({
    store,
    ...(o.market ? { market: o.market } : {}),
    chain: { fetch: node.fetch, pace: false, retryDelayMs: 0, timeoutMs: 1000, now: () => clock.t, ...o.chain },
    now: () => clock.t,
    ...(o.firstChecksMs ? { firstChecksMs: o.firstChecksMs } : {}),
    ...o.limits,
  });
  chain.onFound = (group, seq, payee) => found.push([group, seq, payee]);
  const w: World = {
    g,
    ben,
    cy,
    store,
    chain,
    node,
    clock,
    found,
    async pay(body) {
      const e = await g.payment(ben, { from: "m2", to: "m1", currency: "USD", amount: 3_000, date: "2026-12-16", ...body } as PaymentBody);
      await store.append(g.group, async () => e);
      return e.seq;
    },
  };
  return w;
}

async function done(w: World): Promise<void> {
  await w.chain.close();
  w.store.close();
}

const BASE_VIA = (extra: Partial<Extract<PayVia, { kind: "crypto" }>> = {}): PayVia => ({ kind: "crypto", network: "base", token: "USDC", to: ANA, ...extra });

/** Every lookup the append started, done (the hook makes the row a moment after the write). */
async function settle(w: World): Promise<void> {
  await new Promise((r) => setTimeout(r, 5));
  await w.chain.idle();
}

// ---------------------------------------------------------------- tests

test("a crypto payment with no transaction: searched at once, found (seen, exact), the payee told once; final later; a payment without via is never looked up", async () => {
  const w = await world();
  try {
    w.node.mined(h(0xa1), w.node.at(T0 - 600_000), "30.00", ANA, BEN);
    await w.pay({}); // no via: nothing
    const seq = await w.pay({ via: BASE_VIA() });
    await settle(w);
    const rows = w.chain.rows(w.g.group);
    assert.equal(rows.length, 1, "only the crypto payment has a row");
    const r = rows[0]!;
    assert.equal(r.seq, seq);
    assert.equal(r.state, "seen");
    assert.equal(r.tx, h(0xa1));
    assert.equal(r.url, `https://basescan.org/tx/${h(0xa1)}`);
    assert.equal(r.amount, "30.00");
    assert.equal(r.expected, "30.00", "a USD payment: the amount as it is, no market needed");
    assert.equal(r.match, "exact");
    assert.equal(r.from_addr, BEN);
    assert.equal(r.confirmations, 301);
    assert.equal(r.tries, 1);
    assert.equal(r.next_at, T0 + SEEN_FAST_MS, "seen: again in a minute");
    assert.deepEqual(w.found, [[w.g.group, seq, "m1"]], "the payee (Ana) is told once");
    const st = await w.store.state(w.g.group);
    assert.equal(chainText(r, st, T0), `seen on Base, not final (301 confirmations): 30.00 USDC from 0x0000…0b0b · https://basescan.org/tx/${h(0xa1)}`);
    assert.deepEqual(foundMessage(r, st), { title: "Ben's payment is on Base", body: "30.00 USDC to your address · not final yet" });
    assert.ok(!w.node.calls.includes("eth_getTransactionByHash"), "no hash to check: a search");

    // a minute later the block is final: the next lookup checks the matched transaction (no new search)
    w.node.finalized = w.node.head;
    w.clock.t += SEEN_FAST_MS;
    w.node.calls.length = 0;
    await w.chain.refresh(w.g.group);
    const f = w.chain.rows(w.g.group)[0]!;
    assert.equal(f.state, "final");
    assert.equal(f.next_at, null, "final: no more lookups");
    assert.equal(f.match, "exact", "kept from the search");
    assert.ok(w.node.calls.includes("eth_getTransactionByHash") && !w.node.calls.includes("eth_getLogs"));
    assert.equal(chainText(f, st, w.clock.t), `final on Base: 30.00 USDC from 0x0000…0b0b · https://basescan.org/tx/${h(0xa1)}`);
    assert.equal(w.found.length, 1, "told once, not again when final");
    // nothing more is looked up
    w.node.calls.length = 0;
    w.clock.t += 3_600_000;
    await w.chain.refresh(w.g.group);
    assert.equal(w.node.calls.length, 0);
  } finally {
    await done(w);
  }
});

test("with the payment's own transaction: checked; pending, seen, a transfer to someone else (its note kept), a failed one", async () => {
  const w = await world();
  try {
    const n = w.node.at(T0 - 60_000);
    w.node.mined(h(1), n, "30.00", ANA, BEN);
    w.node.mined(h(2), n, "30.00", OTHER, BEN);
    w.node.mined(h(3), n, "30.00", ANA, BEN);
    w.node.receipts[h(3)]!.status = "0x0";
    w.node.txs[h(4)] = { from: BEN, to: USDC, input: `0xa9059cbb${topic(ANA).slice(2)}${word(usdc("30.03")).slice(2)}`, n: null };
    const seen = await w.pay({ via: BASE_VIA({ tx: h(1) }) });
    const wrong = await w.pay({ amount: 3_001, via: BASE_VIA({ tx: h(2) }) });
    const failed = await w.pay({ amount: 3_002, via: BASE_VIA({ tx: h(3) }) });
    const pending = await w.pay({ amount: 3_003, via: BASE_VIA({ tx: h(4) }) });
    await settle(w);
    const by = new Map(w.chain.rows(w.g.group).map((r) => [r.seq, r]));
    assert.equal(by.get(seen)!.state, "seen");
    assert.equal(by.get(seen)!.match, "exact", "a hash the payer gave: its amount checked against the payment");
    assert.equal(by.get(seen)!.expected, "30.00");
    assert.equal(by.get(wrong)!.state, "wrong_transfer");
    assert.equal(by.get(wrong)!.note, "moved 30.00 USDC to 0x0000…00c7, none to this address");
    assert.equal(by.get(wrong)!.next_at, null);
    assert.equal(by.get(failed)!.state, "failed");
    assert.equal(by.get(failed)!.next_at, null);
    assert.equal(by.get(pending)!.state, "pending");
    assert.equal(by.get(pending)!.amount, "30.03");
    assert.notEqual(by.get(pending)!.next_at, null);
    const st = await w.store.state(w.g.group);
    assert.equal(chainText(by.get(wrong)!, st, T0), `that transaction moved no USDC to Ana's address: moved 30.00 USDC to 0x0000…00c7, none to this address · https://basescan.org/tx/${h(2)}`);
    assert.equal(chainText(by.get(pending)!, st, T0), `pending on Base: not in a block yet: 30.03 USDC from 0x0000…0b0b · https://basescan.org/tx/${h(4)}`);
    assert.deepEqual(foundMessage(by.get(pending)!, st), { title: "Ben's payment is on Base", body: "30.03 USDC to your address · not in a block yet" });
    // told for the seen and the pending one only: never for a wrong transfer or a failed one
    assert.deepEqual(w.found.map((f) => f[1]).sort(), [seen, pending].sort());
    assert.equal(foundMessage(by.get(wrong)!, st), null);
  } finally {
    await done(w);
  }
});

test("a transaction pays one payment: a second payment of the same amount doesn't take the one the first found", async () => {
  const w = await world();
  try {
    w.node.mined(h(0xb1), w.node.at(T0 - 300_000), "30.00", ANA, BEN);
    const first = await w.pay({ via: BASE_VIA() });
    await settle(w);
    const second = await w.pay({ via: BASE_VIA(), note: "the second half" });
    await settle(w);
    let by = new Map(w.chain.rows(w.g.group).map((r) => [r.seq, r]));
    assert.equal(by.get(first)!.tx, h(0xb1));
    assert.equal(by.get(second)!.state, "not_found", "the only transfer is the first payment's");
    assert.equal(by.get(second)!.tx, null);
    // a second transfer arrives: the next lookup of the second payment takes it
    w.node.mined(h(0xb2), w.node.at(T0 - 60_000), "30.00", ANA, BEN);
    w.clock.t += FIRST_CHECKS_MS[1]!;
    await w.chain.refresh(w.g.group);
    by = new Map(w.chain.rows(w.g.group).map((r) => [r.seq, r]));
    assert.equal(by.get(second)!.state, "seen");
    assert.equal(by.get(second)!.tx, h(0xb2));
    assert.equal(by.get(first)!.tx, h(0xb1));
  } finally {
    await done(w);
  }
});

test("not found: looked up again at +15 s, +45 s, … (on reads too, when the machine slept), more rarely later, and never past 72 h after the payment", async () => {
  const w = await world();
  try {
    const seq = await w.pay({ via: BASE_VIA() });
    await settle(w);
    let r = w.store.onchainRow(w.g.group, seq)!;
    assert.equal(r.state, "not_found");
    assert.equal(r.tries, 1);
    assert.equal(r.next_at, r.created_at + 15_000);
    const st = await w.store.state(w.g.group);
    assert.equal(chainText(r, st, T0 + 120_000), "not found on Base yet (looked 2 min ago)");
    // a read before it is due looks nothing up
    w.node.calls.length = 0;
    w.clock.t += 10_000;
    await w.chain.refresh(w.g.group);
    assert.equal(w.node.calls.length, 0, "not due yet");
    // due: a read runs it (the timer may never fire on a machine that sleeps)
    w.clock.t = r.created_at + 15_000;
    await w.chain.refresh(w.g.group);
    r = w.store.onchainRow(w.g.group, seq)!;
    assert.equal(r.tries, 2);
    assert.equal(r.next_at, r.created_at + 45_000);
    // asleep for an hour: the next one is the ladder's next gap from now, not a burst of catch-up lookups
    w.clock.t = r.created_at + 3_600_000;
    await w.chain.refresh(w.g.group);
    r = w.store.onchainRow(w.g.group, seq)!;
    assert.equal(r.tries, 3);
    assert.equal(r.next_at, w.clock.t + (FIRST_CHECKS_MS[3]! - FIRST_CHECKS_MS[2]!));
    // past the first checks: every 90 minutes, then 3 h, 6 h ...
    for (let i = r.tries; i < FIRST_CHECKS_MS.length; i++) {
      w.clock.t = r.next_at!;
      await w.chain.refresh(w.g.group);
      r = w.store.onchainRow(w.g.group, seq)!;
    }
    assert.equal(r.tries, FIRST_CHECKS_MS.length);
    assert.equal(r.next_at, w.clock.t + 90 * 60_000);
    w.clock.t = r.next_at!;
    await w.chain.refresh(w.g.group);
    r = w.store.onchainRow(w.g.group, seq)!;
    assert.equal(r.next_at, w.clock.t + 180 * 60_000);
    // 72 h after the payment: the last lookup, then none (not_found stays)
    w.clock.t = r.paid_at + WINDOW_MS - 60_000;
    await w.chain.refresh(w.g.group);
    r = w.store.onchainRow(w.g.group, seq)!;
    assert.equal(r.state, "not_found");
    assert.equal(r.next_at, null);
    assert.equal(chainText(r, st, w.clock.t), "not found on Base (looked just now)");
    assert.deepEqual(w.found, []);
  } finally {
    await done(w);
  }
});

test("a read waits at most its budget for a slow node; a node that fails is tried again later, the row keeps its state", async () => {
  const w = await world();
  try {
    w.node.hang = true;
    const seq = await w.pay({ via: BASE_VIA() });
    await new Promise((r) => setTimeout(r, 5));
    const t = Date.now();
    const rows = await w.chain.refresh(w.g.group, 150);
    assert.ok(Date.now() - t < 1000, "the read answered within its budget");
    assert.equal(rows[0]!.state, "looking");
    assert.equal(chainText(rows[0]!, await w.store.state(w.g.group), T0), "looking on Base…");
    // the node times out (1 s here): the row stays "looking", says why, and is tried again
    await w.chain.idle();
    const r = w.store.onchainRow(w.g.group, seq)!;
    assert.equal(r.state, "looking");
    assert.match(r.note ?? "", /^Base: the public node did not answer within 1 s; try again later$/);
    assert.equal(r.next_at, r.created_at + 15_000);
  } finally {
    await done(w);
  }
});

test("a corrected payment: the old row stops, the correction gets its own; a voided one stops", async () => {
  const w = await world();
  try {
    const seq = await w.pay({ via: BASE_VIA() });
    await settle(w);
    const fixed = await w.pay({ replaces: seq, amount: 3_100, via: BASE_VIA() });
    await settle(w);
    w.clock.t += 15_000;
    await w.chain.refresh(w.g.group);
    assert.equal(w.store.onchainRow(w.g.group, seq)!.next_at, null, "the replaced payment is looked up no more");
    assert.equal(w.store.onchainRow(w.g.group, fixed)!.state, "not_found");
    assert.equal(w.store.onchainRow(w.g.group, fixed)!.expected, "31.00");
    await w.store.append(w.g.group, async () => w.g.voidEntry(w.ben, fixed, "paid in cash after all"));
    await w.chain.refresh(w.g.group);
    assert.equal(w.store.onchainRow(w.g.group, fixed)!.next_at, null, "a voided payment is looked up no more");
  } finally {
    await done(w);
  }
});

test("the amount looked for: the payment at its day's market rate into USD (USDC); USD as it is; no rate: why", async () => {
  const asked: string[][] = [];
  const table = (day: string): RateTable => ({ base: "USD", day, source: "test", rates: { USD: 1, EUR: 0.9 } });
  const market: Market = {
    latest: async () => table("2026-12-16"),
    today: () => "2026-12-16",
    async days(days) {
      asked.push(days);
      return new Map(days.map((d) => [d, d === "2026-12-14" ? table(d) : null]));
    },
  };
  assert.deepEqual(await expectedAmount(market, { amount: 4_000, currency: "EUR", date: "2026-12-14" }, "USDC"), { amount: "44.44" });
  assert.deepEqual(asked, [["2026-12-14"]], "the payment day's table, not today's");
  assert.deepEqual(await expectedAmount(undefined, { amount: 12_882, currency: "USD", date: "2026-12-14" }, "USDC"), { amount: "128.82" });
  assert.deepEqual(await expectedAmount(market, { amount: 4_000, currency: "EUR", date: "2026-12-15" }, "USDC"), { why: "no market rate of 2026-12-15 from EUR into USD here" });
  assert.deepEqual(await expectedAmount(undefined, { amount: 4_000, currency: "EUR", date: "2026-12-14" }, "USDC"), { why: "no market rate of 2026-12-14 from EUR into USD here" });

  // in a lookup: a EUR payment searched at its day's rate (27.00 EUR at 0.9 = 30.00 USD), found exact
  const eur = (day: string): RateTable => ({ base: "USD", day, source: "test", rates: { USD: 1, EUR: 0.9 } });
  const w = await world({ market: { latest: async () => eur("2026-12-16"), today: () => "2026-12-16", days: async (d) => new Map(d.map((x) => [x, eur(x)])) } });
  try {
    w.node.mined(h(0xc1), w.node.at(T0 - 60_000), "30.00", ANA, BEN);
    const seq = await w.pay({ currency: "EUR", amount: 2_700, via: BASE_VIA() });
    await settle(w);
    const r = w.store.onchainRow(w.g.group, seq)!;
    assert.equal(r.expected, "30.00");
    assert.equal(r.state, "seen");
    assert.equal(r.match, "exact");
  } finally {
    await done(w);
  }
});

test("a start sets the timers of the lookups still to come; a closed one looks nothing up", async () => {
  const w = await world({ firstChecksMs: [0, 40] });
  try {
    const seq = await w.pay({ via: BASE_VIA() });
    await settle(w);
    assert.equal(w.store.onchainRow(w.g.group, seq)!.tries, 1);
    await w.chain.close();
    // a new process on the same file
    const again = new ChainLookups({ store: w.store, chain: { fetch: w.node.fetch, pace: false, now: () => w.clock.t }, now: () => w.clock.t, firstChecksMs: [0, 40] });
    w.clock.t += 40;
    again.start();
    await new Promise((r) => setTimeout(r, 80));
    await again.idle();
    assert.equal(w.store.onchainRow(w.g.group, seq)!.tries, 2, "the timer set again at start ran it");
    await again.close();
    w.node.calls.length = 0;
    await again.refresh(w.g.group);
    assert.equal(w.node.calls.length, 0);
  } finally {
    w.store.close();
  }
});

// ---------------------------------------------------------------- the review's points

test("a transaction's amount: exact or close counts (said as ≈); 0.01 USDC for a 30 USD payment is a wrong amount (no chip, no push); no rate for the day: found, the amount unchecked, nobody told", async () => {
  const w = await world();
  try {
    const n = w.node.at(T0 - 60_000);
    w.node.mined(h(0x11), n, "0.01", ANA, BEN);
    w.node.mined(h(0x12), n, "29.40", ANA, BEN);
    w.node.mined(h(0x13), n, "40.00", ANA, BEN);
    const dust = await w.pay({ via: BASE_VIA({ tx: h(0x11) }) });
    const close = await w.pay({ via: BASE_VIA({ tx: h(0x12) }), note: "the boat" });
    const eur = await w.pay({ currency: "EUR", amount: 3_700, via: BASE_VIA({ tx: h(0x13) }) });
    await settle(w);
    const st = await w.store.state(w.g.group);
    const by = new Map(w.chain.rows(w.g.group).map((r) => [r.seq, r]));
    const d = by.get(dust)!;
    assert.equal(d.state, "wrong_amount");
    assert.equal(d.amount, "0.01");
    assert.equal(d.expected, "30.00");
    assert.equal(d.next_at, null, "a settled answer: no more lookups");
    assert.equal(chainText(d, st, T0), `that transaction moved 0.01 USDC to Ana's address; the payment is 30.00 USD (≈ 30.00 USDC) · https://basescan.org/tx/${h(0x11)}`);
    assert.equal(foundMessage(d, st), null);
    assert.equal(rowView(d, st).proven, false);
    const c = by.get(close)!;
    assert.equal(c.state, "seen");
    assert.equal(c.match, "close");
    assert.equal(chainText(c, st, T0), `seen on Base, not final (31 confirmations): 29.40 USDC (≈ 30.00 USDC expected) from 0x0000…0b0b · https://basescan.org/tx/${h(0x12)}`);
    assert.deepEqual(foundMessage(c, st), { title: "Ben's payment is on Base", body: "29.40 USDC (≈ 30.00 USDC expected) to your address · not final yet" });
    // EUR with no market here: found, but its amount can't be compared; no chip on the page, nobody told yet
    const u = by.get(eur)!;
    assert.equal(u.state, "seen");
    assert.equal(u.match, "unchecked");
    assert.equal(u.note, "the amount isn't checked: no market rate of 2026-12-16 from EUR into USD here");
    assert.equal(chainText(u, st, T0), `seen on Base, not final (31 confirmations): 40.00 USDC from 0x0000…0b0b (the amount isn't checked: no market rate of 2026-12-16 from EUR into USD here) · https://basescan.org/tx/${h(0x13)}`);
    assert.equal(foundMessage(u, st), null);
    assert.deepEqual(w.found.map((f) => f[1]), [close], "told only for the one at its amount");
  } finally {
    await done(w);
  }
});

test("found by amount and time from an address the payer hasn't listed: 'a matching transfer', 'check it's Ben's'; from Ben's own listed address: 'Ben's payment'", async () => {
  const w = await world({ benListed: false });
  try {
    w.node.mined(h(0x21), w.node.at(T0 - 60_000), "30.00", ANA, OTHER);
    const seq = await w.pay({ via: BASE_VIA() });
    await settle(w);
    const st = await w.store.state(w.g.group);
    const r = w.store.onchainRow(w.g.group, seq)!;
    assert.equal(r.state, "seen");
    assert.equal(rowView(r, st).proven, false);
    assert.equal(chainText(r, st, T0), `a matching transfer (not proven to be Ben's), seen on Base, not final (31 confirmations): 30.00 USDC from 0x0000…00c7 · https://basescan.org/tx/${h(0x21)}`);
    assert.deepEqual(foundMessage(r, st), { title: "A matching transfer is on Base", body: "30.00 USDC to your address from 0x0000…00c7 · not final yet · check it's Ben's" });
    assert.equal(w.found.length, 1, "the payee still hears of it (worded as a match)");
    // Ben lists that wallet later: the same transfer is now his
    const listed = await w.g.append(await w.g.signPasskey(w.g.next("m2", "pay_to", { ways: [{ kind: "crypto", network: "base", token: "USDC", address: OTHER }] }), w.ben.passkey));
    await w.store.append(w.g.group, async () => listed);
    const st2 = await w.store.state(w.g.group);
    assert.equal(rowView(r, st2).proven, true);
    assert.equal(foundMessage(r, st2)!.title, "Ben's payment is on Base");
  } finally {
    await done(w);
  }
});

test("a correction may keep the transaction its payment found, and the payee isn't told again; any other payment can't take it, even after the first is voided; a given transaction already found elsewhere is 'taken'", async () => {
  const w = await world();
  try {
    w.node.mined(h(0x31), w.node.at(T0 - 120_000), "30.00", ANA, BEN);
    const first = await w.pay({ via: BASE_VIA() });
    await settle(w);
    assert.equal(w.store.onchainRow(w.g.group, first)!.tx, h(0x31));
    assert.equal(w.found.length, 1);
    // Ben corrects the note: the correction is the same payment, it finds the same transfer, nobody is told twice
    const fixed = await w.pay({ replaces: first, note: "boat, corrected", via: BASE_VIA() });
    await settle(w);
    const f = w.store.onchainRow(w.g.group, fixed)!;
    assert.equal(f.state, "seen");
    assert.equal(f.tx, h(0x31), "the correction claims its own payment's transaction");
    assert.equal(w.found.length, 1, "told once for the whole chain");
    assert.equal(f.notified, 1);
    // a correction of the correction, then a void: still one chain, still not told again
    const again = await w.pay({ replaces: fixed, via: BASE_VIA() });
    await settle(w);
    assert.equal(w.store.onchainRow(w.g.group, again)!.tx, h(0x31));
    assert.equal(w.found.length, 1);
    const v = await w.g.voidEntry(w.ben, again, "paid twice by mistake");
    await w.store.append(w.g.group, async () => v);
    // a new payment (not a correction) of the same amount: the transaction stays reserved for that chain
    const other = await w.pay({ via: BASE_VIA(), note: "another" });
    await settle(w);
    assert.equal(w.store.onchainRow(w.g.group, other)!.state, "not_found");
    // naming that transaction itself: taken, without asking a node, nobody told
    w.node.calls.length = 0;
    const named = await w.pay({ via: BASE_VIA({ tx: h(0x31) }), note: "named" });
    await settle(w);
    const t = w.store.onchainRow(w.g.group, named)!;
    assert.equal(t.state, "taken");
    assert.equal(t.next_at, null);
    assert.equal(chainText(t, await w.store.state(w.g.group), T0), `that transaction is already matched to payment #${again} · https://basescan.org/tx/${h(0x31)}`);
    assert.equal(w.found.length, 1);
  } finally {
    await done(w);
  }
});

test("chit_check_payment's limits: a final row and a row looked at within 30 s are answered from the row; past the network's per-minute cap or the group's hourly cap a forced lookup says so and a scheduled one waits, nothing queued", async () => {
  const w = await world({ limits: { groupPerHour: 4, networkPerMinute: 2 } });
  try {
    w.node.mined(h(0x41), w.node.at(T0 - 60_000), "30.00", ANA, BEN);
    const seq = await w.pay({ via: BASE_VIA({ tx: h(0x41) }) });
    await settle(w); // lookup 1 (T0)
    assert.equal(w.store.onchainRow(w.g.group, seq)!.state, "seen");
    // within 30 s of that lookup: from the row
    w.node.calls.length = 0;
    w.clock.t = T0 + 10_000;
    let r = await w.chain.checkNow(w.g.group, seq);
    assert.equal(r!.why, "recent");
    assert.equal(r!.looked, false);
    assert.equal(w.node.calls.length, 0);
    // past 30 s: it looks (lookup 2, T0+35 s): the network's cap of 2 a minute is reached
    w.clock.t = T0 + 35_000;
    r = await w.chain.checkNow(w.g.group, seq);
    assert.equal(r!.looked, true);
    assert.ok(w.node.calls.length > 0);
    // a new payment now: its lookup is put off until the minute frees, nothing asked
    w.node.calls.length = 0;
    const later = await w.pay({ via: BASE_VIA(), note: "later" });
    await settle(w);
    let lr = w.store.onchainRow(w.g.group, later)!;
    assert.equal(lr.state, "looking", "nothing asked yet");
    assert.equal(lr.tries, 0);
    assert.equal(lr.next_at, T0 + 60_000, "put off until the oldest lookup of the minute is a minute old");
    r = await w.chain.checkNow(w.g.group, later);
    assert.equal(r!.why, "capped");
    assert.equal(w.node.calls.length, 0, "nothing reached the node");
    // the minute frees: a read runs it (lookup 3, T0+61 s)
    w.clock.t = T0 + 61_000;
    await w.chain.refresh(w.g.group);
    lr = w.store.onchainRow(w.g.group, later)!;
    assert.equal(lr.tries, 1);
    // final: lookup 4 (the group's last this hour); then never asked again
    w.node.finalized = w.node.head;
    w.clock.t = T0 + 96_000;
    r = await w.chain.checkNow(w.g.group, seq);
    assert.equal(r!.row.state, "final");
    w.node.calls.length = 0;
    w.clock.t = T0 + 130_000;
    r = await w.chain.checkNow(w.g.group, seq);
    assert.equal(r!.why, "settled");
    // 4 lookups this hour: the group's cap holds a forced one and a read's
    r = await w.chain.checkNow(w.g.group, later);
    assert.equal(r!.why, "capped");
    await w.chain.refresh(w.g.group);
    assert.equal(w.node.calls.length, 0, "nothing reached the node");
    assert.equal(w.store.onchainRow(w.g.group, later)!.next_at, T0 + 3_600_000, "the read's lookup waits until the hour frees");
  } finally {
    await done(w);
  }
});

test("a slow node: at most QUEUE_MAX lookups wait per network; the rest are put off, not queued", async () => {
  const w = await world({ limits: { queueMax: 1 }, chain: { timeoutMs: 300 } });
  try {
    w.node.hang = true;
    const a = await w.pay({ via: BASE_VIA(), note: "a" });
    const b = await w.pay({ via: BASE_VIA(), note: "b" });
    const c = await w.pay({ via: BASE_VIA(), note: "c" });
    await settle(w);
    const rows = new Map(w.chain.rows(w.g.group).map((r) => [r.seq, r]));
    // a ran (and timed out), b waited behind it, c found the queue full and was put off
    assert.equal(rows.get(a)!.tries, 1);
    assert.equal(rows.get(b)!.tries, 1);
    assert.equal(rows.get(c)!.tries, 0);
    assert.ok(rows.get(c)!.next_at! >= T0 + 30_000);
  } finally {
    await done(w);
  }
});

test("text from a node is one line of printable characters, at most 160, before it is stored or shown", async () => {
  assert.equal(cleanText("bad\nnode\t\u202eanswer\u0000 \u200b here"), "bad node answer here");
  const long = cleanText(`x${"y".repeat(400)}`)!;
  assert.equal(Array.from(long).length, 160);
  assert.ok(long.endsWith("…"));
  assert.equal(cleanText("\u0007\u202e"), null);
  // a node that answers with a long, multi-line error: the stored note is clean
  const w = await world();
  try {
    const evil = `rate\r\nlimit \u202edenied ${"z".repeat(500)}`;
    w.node.fetch = (async (_i: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: evil } }), { status: 200 });
    }) as typeof fetch;
    // the lookups use the node's fetch as it was at the start: a second world shares the store instead
    const chain = new ChainLookups({ store: w.store, chain: { fetch: w.node.fetch, pace: false, retryDelayMs: 0, timeoutMs: 500, now: () => w.clock.t }, now: () => w.clock.t });
    await w.chain.close();
    const seq = await w.pay({ via: BASE_VIA({ tx: h(0x51) }) });
    await new Promise((r) => setTimeout(r, 5));
    await chain.idle();
    const row = w.store.onchainRow(w.g.group, seq)!;
    assert.ok(row.note, "a note was kept");
    assert.ok(!/[\r\n\u202e]/.test(row.note!), row.note!);
    assert.ok(Array.from(row.note!).length <= 160, row.note!);
    await chain.close();
  } finally {
    w.store.close();
  }
});
