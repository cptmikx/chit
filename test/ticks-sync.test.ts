// Tick sync (TICK_SYNC, src/server/ticks.ts): a member links a device with their passkey and their ticks are kept for
// each linked device; and the page's merge helpers (web/ticks.ts tickDelta, mergeSynced, unionTicks).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webauthnChallenge } from "../src/core/codec.ts";
import { proofChallenge } from "../src/core/crypto.ts";
import { CHALLENGE_MS, ProofError } from "../src/server/proof.ts";
import { DEVICES_PER_MEMBER, TickError, TickSync, ticksShape } from "../src/server/ticks.ts";
import { startServer } from "../src/server/main.ts";
import { applyEvent } from "../src/core/chain.ts";
import type { SignedEvent, State } from "../src/core/types.ts";
import { assertWebAuthn, makeGroup, makePasskey, type GroupBuilder, type TestPasskey } from "./helpers.ts";
import { applyDelta, mergeSynced, parseTicks, reconcile, spans, tickedInGroup, ticker, tickDelta, ticksText, unionTicks, type TickRow, type Ticks } from "../web/ticks.ts";
import type { GroupStore } from "../web/store.ts";

const scratch = mkdtempSync(join(tmpdir(), "chit-ticks-test-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const dbFile = () => join(scratch, `t-${++n}.sqlite`);

function sync(g: GroupBuilder, clock: { t: number }, states?: Map<string, () => State>): TickSync {
  return new TickSync({
    path: ":memory:",
    state: async (group) => {
      const s = states?.get(group) ?? (group === g.group ? () => g.state : undefined);
      if (!s) throw new Error("unknown group");
      return s();
    },
    publicOrigin: g.origin,
    now: () => clock.t,
  });
}

async function proof(g: GroupBuilder, ts: TickSync, passkey: TestPasskey, group = g.group, over?: { origin?: string; rpId?: string }) {
  const { challenge } = ts.challenge(group);
  const sig = await assertWebAuthn(await proofChallenge("device", group, challenge), passkey, over?.origin ?? g.origin, over?.rpId ?? g.rpId);
  return { challenge, sig };
}

async function refused(p: Promise<unknown>, status: number, pattern?: RegExp): Promise<TickError & { code?: string }> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof TickError || err instanceof ProofError, String(err));
    assert.equal(err.status, status, err.message);
    if (pattern) assert.match(err.message, pattern);
    return err;
  }
  assert.fail(`expected a ${status}`);
}

const T = (upTo: number, head: number, holes: number[] = [], extra: number[] = []): string => JSON.stringify({ v: 1, upTo, holes, extra, head });

test("tick sync: a passkey links a device; ticks are kept with a revision; a stale save gets 409 with what is kept", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  await g.expense(g.admin, { desc: "Taxi", date: "2026-12-18", currency: "EUR", total: 3000, paid: [{ m: g.admin.id, amt: 3000 }], owed: [{ m: g.admin.id, amt: 1500 }, { m: ben.id, amt: 1500 }] } as never);
  const clock = { t: Date.now() };
  const ts = sync(g, clock);
  const head = g.state.head.seq;

  const phone = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
  assert.equal(phone.member, g.admin.id);
  assert.equal(phone.ticks, null);
  assert.equal(phone.rev, 0);
  assert.match(phone.token, /^[A-Za-z0-9_-]{43}$/);

  assert.deepEqual(await ts.put(g.group, phone.token, { ticks: T(head, head), rev: 0 }), { rev: 1 });
  // the laptop links with the same passkey: it gets what the phone kept
  const laptop = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
  assert.notEqual(laptop.token, phone.token);
  assert.equal(laptop.ticks, T(head, head));
  assert.equal(laptop.rev, 1);
  assert.deepEqual(await ts.put(g.group, laptop.token, { ticks: T(head - 1, head), rev: 1, off: [undo("undo-one", [head])] }), { rev: 2 });
  // the phone saves on top of what it last saw: refused, with what the laptop saved
  const stale = await refused(ts.put(g.group, phone.token, { ticks: T(head, head), rev: 1 }), 409);
  assert.deepEqual(stale.body, { ticks: T(head - 1, head), rev: 2, undone: ["undo-one"] });
  assert.deepEqual(await ts.get(g.group, phone.token), { member: g.admin.id, ticks: T(head - 1, head), rev: 2, undone: ["undo-one"] });

  // Ben's ticks are his own
  const bens = await ts.link(g.group, await proof(g, ts, ben.passkey));
  assert.equal(bens.member, ben.id);
  assert.equal(bens.ticks, null);
  await refused(ts.get(g.group, "not-a-token"), 401);
  await refused(ts.get(g.group, null), 401);
  ts.close();
});

/** A group with `n` lunches Ben logged: their seqs. */
async function lunches(n: number): Promise<{ g: GroupBuilder; rows: number[] }> {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const rows: number[] = [];
  for (let i = 0; i < n; i++) {
    await g.expense(ben, { desc: `Lunch ${i}`, date: "2026-12-18", currency: "EUR", total: 1000, paid: [{ m: ben.id, amt: 1000 }], owed: [{ m: g.admin.id, amt: 500 }, { m: ben.id, amt: 500 }] } as never);
    rows.push(g.state.head.seq);
  }
  return { g, rows };
}
const undo = (id: string, rows: unknown) => ({ id, rows });
const kept = (text: string | null, rows: number[]) => rows.filter(ticker(parseTicks(text)!));

test("tick sync: a row ticked stays ticked whatever a device sends, unless it says the person undid it", async () => {
  const { g, rows } = await lunches(4);
  const [a, b, c, d] = rows as [number, number, number, number];
  const head = g.state.head.seq;
  const ts = sync(g, { t: Date.now() });
  const { token } = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
  assert.deepEqual(await ts.put(g.group, token, { ticks: T(c, head), rev: 0 }), { rev: 1 });
  // an older page (it un-ticked rows by itself), or one that lost a tick: it sends b as not ticked, and d as ticked.
  // Both ticks are kept, and the answer is a revision short, so that page fetches them at its next look
  const answer = await ts.put(g.group, token, { ticks: T(c, head, [b], [d]), rev: 1 });
  const now = await ts.get(g.group, token);
  assert.deepEqual(answer, { rev: 2, kept: { ticks: now.ticks, rev: 3 } }, "a page of today is told at once what is kept");
  assert.equal(now.rev, 3);
  assert.deepEqual(kept(now.ticks, rows), [a, b, c, d]);
  // its next save is told so
  assert.equal((await refused(ts.put(g.group, token, { ticks: T(c, head, [b], [d]), rev: 2 }), 409)).body?.ticks, now.ticks);
  // one with nothing new (an older page that can't read the stored ticks sends its own again and again): nothing moves
  for (let i = 0; i < 3; i++) assert.deepEqual(await ts.put(g.group, token, { ticks: T(a, head), rev: 3 }), { rev: 2, kept: { ticks: now.ticks, rev: 3 } });
  assert.equal((await ts.get(g.group, token)).rev, 3);
  // the person's own Undo of b: un-ticked, and nothing else with it
  assert.deepEqual(await ts.put(g.group, token, { ticks: T(a, head), rev: 3, off: [undo("undo-b-1", [b])] }).then((r) => r.rev), 4);
  const after = await ts.get(g.group, token);
  assert.deepEqual(kept(after.ticks, rows), [a, c, d]);
  // places in the record that are no row (joins, invites) never count as a tick lost
  assert.deepEqual(await ts.put(g.group, token, { ticks: T(0, head, [], [a, c, d]), rev: 5 }), { rev: 6 });
  assert.equal((await ts.get(g.group, token)).rev, 6);
  ts.close();
});

test("tick sync: an Undo of every row of a long record fits in one save; one whose tick's answer was lost still counts", async () => {
  assert.deepEqual(spans([3, 1, 2, 7, 9, 10]), [[1, 3], 7, [9, 10]]);
  assert.deepEqual(spans([]), []);
  assert.deepEqual(spans(Array.from({ length: 50_000 }, (_, i) => i + 1)), [[1, 50_000]]);
  const { g, rows } = await lunches(3);
  const [a, b, c] = rows as [number, number, number];
  const head = g.state.head.seq;
  const ts = sync(g, { t: Date.now() });
  const { token } = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
  assert.deepEqual(await ts.put(g.group, token, { ticks: T(head, head), rev: 0 }), { rev: 1 });
  assert.deepEqual(await ts.put(g.group, token, { ticks: T(0, head), rev: 1, off: [undo("undo-all", spans(rows))] }), { rev: 2 });
  assert.deepEqual(kept((await ts.get(g.group, token)).ticks, rows), []);
  // b ticked, the answer lost (the phone still thinks rev 2); undone there; its next save says so, a stretch over it all
  await ts.put(g.group, token, { ticks: T(0, head, [], [b]), rev: 2 });
  await refused(ts.put(g.group, token, { ticks: T(0, head), rev: 2, off: [undo("undo-b-1", [b])] }), 409);
  assert.equal((await ts.put(g.group, token, { ticks: T(0, head, [], [a]), rev: 3, off: [undo("undo-b-1", [[b, c]])] })).rev, 4);
  assert.deepEqual(kept((await ts.get(g.group, token)).ticks, rows), [a]);
  ts.close();
});

test("tick sync: a save on the way out is added to whatever another device saved meanwhile", async () => {
  const { g, rows } = await lunches(4);
  const [a, b, c, d] = rows as [number, number, number, number];
  const head = g.state.head.seq;
  const ts = sync(g, { t: Date.now() });
  const phone = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
  const laptop = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
  assert.deepEqual(await ts.put(g.group, phone.token, { ticks: T(b, head), rev: 0 }), { rev: 1 });
  // the laptop ticks c; the phone, still on rev 1, ticks d, takes a back, and is closed
  assert.deepEqual(await ts.put(g.group, laptop.token, { ticks: T(c, head), rev: 1 }), { rev: 2 });
  const out = { ticks: T(b, head, [a], [d]), rev: 1, on: [d], off: [undo("undo-a-1", [a])] };
  const { rev } = await ts.put(g.group, phone.token, out);
  const now = await ts.get(g.group, phone.token);
  assert.deepEqual(kept(now.ticks, rows), [b, c, d]);
  assert.ok(rev < now.rev, "the phone fetches the rest when it is back");
  // sent twice (hidden, then closed): the same
  await ts.put(g.group, phone.token, out);
  const same = await ts.get(g.group, phone.token);
  assert.deepEqual(kept(same.ticks, rows), [b, c, d]);
  assert.deepEqual(same.undone, ["undo-a-1"], "the phone learns its Undo was counted, and drops it");
  // the laptop ticks a again; that Undo comes a third time, late, on any revision: the newer tick stays
  const { rev: at } = await ts.put(g.group, laptop.token, { ticks: T(d, head), rev: same.rev });
  await ts.put(g.group, phone.token, out);
  assert.deepEqual(kept((await ts.get(g.group, phone.token)).ticks, rows), rows);
  const last = await ts.get(g.group, phone.token);
  assert.ok(last.rev > at);
  const answer = await ts.put(g.group, phone.token, { ticks: T(b, head, [a], [d]), rev: last.rev, off: out.off });
  assert.deepEqual(kept(answer.kept!.ticks, rows), rows, "and the phone is told what is kept");
  // an Undo called off by ticking the row again: named with no rows, so the first save of it, still on its way, is void
  const early = { ticks: T(d, head, [c]), rev: last.rev, on: [], off: [undo("undo-c-1", [c])] };
  const called = await ts.put(g.group, phone.token, { ticks: T(d, head), rev: last.rev, off: [undo("undo-c-1", [])] });
  assert.deepEqual(called, { rev: last.rev + 1 });
  await ts.put(g.group, phone.token, early);
  const still = await ts.get(g.group, phone.token);
  assert.deepEqual(kept(still.ticks, rows), rows);
  // a new Undo of the same row is another one: it counts
  await ts.put(g.group, phone.token, { ticks: T(d, head, [a]), rev: still.rev, off: [undo("undo-a-2", [a])] });
  assert.deepEqual(kept((await ts.get(g.group, phone.token)).ticks, rows), [b, c, d]);
  ts.close();
});

test("tick sync: a save on the way out fits however many rows it ticks, or takes back", async () => {
  // only the rows matter here: a record of 12,000, each a note
  const g = await makeGroup();
  const n = 12_000;
  const rows = Array.from({ length: n }, (_, i) => i + 2);
  const long = { ...g.state, head: { ...g.state.head, seq: n + 1 }, entries: [], cash: [], assumptions: rows.map((seq) => ({ seq })) } as unknown as State;
  const ts = sync(g, { t: Date.now() }, new Map([[g.group, () => long]]));
  const { token } = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
  const head = n + 1;
  await ts.put(g.group, token, { ticks: T(0, head), rev: 0 });
  await ts.put(g.group, token, { ticks: T(2, head), rev: 1 });
  await ts.put(g.group, token, { ticks: T(head, head), rev: 1, on: spans(rows) }); // on an old revision
  assert.equal(kept((await ts.get(g.group, token)).ticks, rows).length, n);
  await ts.put(g.group, token, { ticks: T(0, head), rev: 1, on: [], off: [undo("undo-all", spans(rows))] });
  assert.equal(kept((await ts.get(g.group, token)).ticks, rows).length, 0);
  ts.close();
});

test("tick sync: the ticks file of a server from before Undos had ids is taken as it is", async () => {
  const { g, rows } = await lunches(2);
  const path = dbFile();
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE tick_state (group_id TEXT NOT NULL, member TEXT NOT NULL, ticks TEXT NOT NULL, rev INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (group_id, member))");
  const head = g.state.head.seq;
  old.prepare("INSERT INTO tick_state VALUES (?, ?, ?, 7, 0)").run(g.group, g.admin.id, T(rows[0]!, head));
  old.close();
  for (const rev of [7, 8]) {
    // the second time it is there already
    const ts = new TickSync({ path, state: async () => g.state, publicOrigin: g.origin });
    const dev = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
    assert.equal(dev.rev, rev);
    assert.deepEqual(dev.undone, []);
    assert.deepEqual(await ts.put(g.group, dev.token, { ticks: T(head, head), rev }), { rev: rev + 1 });
    ts.close();
  }
});

test("tick sync: one proof holds in every record that passkey is in, and only there", async () => {
  const g = await makeGroup();
  const ana = g.admin.passkey;
  // Ana's other group, and a tab, made with the same passkey; Ben's group, which she isn't in
  const ski = await makeGroup({ name: "Ski week", passkey: ana });
  const bens = await makeGroup({ name: "Ben's", adminName: "Ben" });
  // a trap: someone else's group that writes down Ana's credential id with a key of its own
  const trapKey = { ...(await makePasskey()), cred: ana.cred };
  const trap = await makeGroup({ name: "Trap", adminName: "Ana", passkey: trapKey });
  // Ana is only invited here: she hasn't joined
  const invited = await makeGroup({ name: "Later", adminName: "Cy" });
  await invited.invite("Ana");
  const all = [g, ski, bens, trap, invited];
  const ts = sync(g, { t: Date.now() }, new Map(all.map((x) => [x.group, () => x.state])));
  const phone = await ts.link(g.group, await proof(g, ts, ana));
  const head = ski.state.head.seq;
  assert.deepEqual(await ts.get(ski.group, phone.token), { member: "m1", ticks: null, rev: 0, undone: [] });
  assert.deepEqual(await ts.put(ski.group, phone.token, { ticks: T(head, head), rev: 0 }), { rev: 1 });
  assert.equal((await ts.get(g.group, phone.token)).ticks, null, "each record has its own ticks");
  for (const x of [bens, trap, invited]) await refused(ts.get(x.group, phone.token), 401);
  // the other way round: the trap's owner links there with their own key, and gets nothing of Ana's
  const thief = await ts.link(trap.group, await proof(trap, ts, trapKey));
  for (const x of [g, ski]) {
    await refused(ts.get(x.group, thief.token), 401);
    await refused(ts.put(x.group, thief.token, { ticks: T(1, 1), rev: 1 }), 401);
  }
  // still hers after the refusals
  assert.equal((await ts.get(g.group, phone.token)).member, "m1");
  ts.close();
});

test("tick sync over HTTP: an entry just signed with the passkey links its device, when it asks; sent again, or with the switch off, it links nothing", async () => {
  for (const on of [true, false]) {
    const g = await makeGroup();
    const running = await startServer({ port: 0, host: "127.0.0.1", dbPath: dbFile(), publicOrigin: g.origin, createKey: "k".repeat(40), tickSync: on, log: () => {} });
    try {
      const url = running.url;
      const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        fetch(url + path, { method: "POST", headers: { "content-type": "application/json", "x-view-key": g.viewKey, ...headers }, body: JSON.stringify(body) });
      assert.equal((await post("/api/groups", { event: g.events[0], view_key: g.viewKey }, { "x-create-key": "k".repeat(40) })).status, 201);
      // not asked for: nothing but the head
      const quiet = await post(`/api/g/${g.group}/events`, { event: await g.confirm(g.admin) });
      assert.equal(quiet.status, 200);
      assert.deepEqual(Object.keys((await quiet.json()) as object), ["head"]);
      const signed = await g.confirm(g.admin);
      const res = await post(`/api/g/${g.group}/events`, { event: signed, link: true });
      assert.equal(res.status, 200);
      const { device } = (await res.json()) as { device?: { member: string; token: string; ticks: string | null; rev: number } };
      if (!on) {
        assert.equal(device, undefined);
        continue;
      }
      assert.equal(device?.member, g.admin.id);
      assert.equal(device?.rev, 0);
      const mine = await fetch(`${url}/api/g/${g.group}/ticks`, { headers: { "x-view-key": g.viewKey, "x-tick-token": device!.token } });
      assert.deepEqual(await mine.json(), { member: g.admin.id, ticks: null, rev: 0, undone: [] });
      // anyone in the group can read that entry: sending it again gives them nothing
      const replay = await post(`/api/g/${g.group}/events`, { event: signed, link: true });
      assert.equal(replay.status, 409);
      assert.equal(((await replay.json()) as { device?: unknown }).device, undefined);
      // nor does one whose signature doesn't check out
      const forged = { ...g.next(g.admin.id, "confirm", {}), sig: signed.sig };
      const bad = await post(`/api/g/${g.group}/events`, { event: forged, link: true });
      assert.ok(bad.status >= 400, String(bad.status));
      assert.equal(((await bad.json()) as { device?: unknown }).device, undefined);
    } finally {
      await running.close();
    }
  }
});

test("tick sync over HTTP: who starts a group with their passkey has that device linked, when it asks", async () => {
  for (const [on, link] of [[true, true], [true, false], [false, true]] as const) {
    const g = await makeGroup();
    const running = await startServer({ port: 0, host: "127.0.0.1", dbPath: dbFile(), publicOrigin: g.origin, createKey: "k".repeat(40), tickSync: on, log: () => {} });
    try {
      const create = () =>
        fetch(`${running.url}/api/groups`, { method: "POST", headers: { "content-type": "application/json", "x-create-key": "k".repeat(40) }, body: JSON.stringify({ event: g.events[0], view_key: g.viewKey, ...(link ? { link: true } : {}) }) });
      const res = await create();
      assert.equal(res.status, 201);
      const { device } = (await res.json()) as { device?: { member: string; token: string } };
      assert.equal(device?.member, on && link ? g.admin.id : undefined);
      if (device) {
        const mine = await fetch(`${running.url}/api/g/${g.group}/ticks`, { headers: { "x-view-key": g.viewKey, "x-tick-token": device.token } });
        assert.equal(mine.status, 200);
      }
      // sent again, it links nothing
      const again = await create();
      assert.equal(again.status, 409);
      assert.equal(((await again.json()) as { device?: unknown }).device, undefined);
    } finally {
      await running.close();
    }
  }
});

test("tick sync: a challenge is made here, for this group, answered once and within five minutes", async () => {
  const g = await makeGroup();
  const clock = { t: Date.now() };
  const ts = sync(g, clock);
  const p = await proof(g, ts, g.admin.passkey);
  await ts.link(g.group, p);
  await refused(ts.link(g.group, p), 400, /already used/);
  // another group's challenge
  const other = ts.challenge("anotherGroupId00000000").challenge;
  await refused(ts.link(g.group, { challenge: other, sig: await assertWebAuthn(other, g.admin.passkey, g.origin, g.rpId) }), 400, /not one of ours/);
  // made up, or from another server (its own key)
  const elsewhere = sync(g, clock).challenge(g.group).challenge;
  await refused(ts.link(g.group, { challenge: elsewhere, sig: await assertWebAuthn(elsewhere, g.admin.passkey, g.origin, g.rpId) }), 400, /not one of ours/);
  await refused(ts.link(g.group, { challenge: "AAAA", sig: {} }), 400);
  // too late
  const late = await proof(g, ts, g.admin.passkey);
  clock.t += CHALLENGE_MS + 1;
  await refused(ts.link(g.group, late), 400, /ran out/);
  ts.close();
});

test("tick sync: only a member's own passkey, signing this challenge for this site, links a device", async () => {
  const g = await makeGroup();
  const clock = { t: Date.now() };
  const ts = sync(g, clock);
  // a passkey that isn't a member's
  await refused(ts.link(g.group, await proof(g, ts, await makePasskey())), 403, /isn't a member/);
  // the member's passkey, but for another site
  await refused(ts.link(g.group, await proof(g, ts, g.admin.passkey, g.group, { origin: "https://evil.example" })), 403, /doesn't check out/);
  await refused(ts.link(g.group, await proof(g, ts, g.admin.passkey, g.group, { rpId: "evil.example" })), 403, /doesn't check out/);
  // a signature over another challenge
  const { challenge } = ts.challenge(g.group);
  const other = ts.challenge(g.group).challenge;
  await refused(ts.link(g.group, { challenge, sig: await assertWebAuthn(other, g.admin.passkey, g.origin, g.rpId) }), 403, /doesn't check out/);
  // a passkey assertion naming the member's credential, signed by another key
  const fake = await makePasskey();
  const c2 = ts.challenge(g.group).challenge;
  await refused(ts.link(g.group, { challenge: c2, sig: { ...(await assertWebAuthn(c2, fake, g.origin, g.rpId)), cred: g.admin.passkey.cred } }), 403, /doesn't check out/);
  await refused(ts.link(g.group, { challenge: ts.challenge(g.group).challenge, sig: { alg: "ed25519" } }), 400);
  await refused(ts.link(g.group, null), 400);
  ts.close();
});

test("tick sync: a member who leaves loses their devices' links", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const clock = { t: Date.now() };
  const ts = sync(g, clock);
  const dev = await ts.link(g.group, await proof(g, ts, ben.passkey));
  assert.equal((await ts.get(g.group, dev.token)).member, ben.id);
  await g.removeMember(ben.id);
  await refused(ts.get(g.group, dev.token), 401);
  await refused(ts.put(g.group, dev.token, { ticks: T(1, 1), rev: 0 }), 401);
  await refused(ts.link(g.group, await proof(g, ts, ben.passkey)), 403);
  ts.close();
});

test("tick sync: saves are checked for shape; a member keeps at most DEVICES_PER_MEMBER linked devices", async () => {
  const g = await makeGroup();
  const clock = { t: Date.now() };
  const ts = sync(g, clock);
  const head = g.state.head.seq;
  const dev = await ts.link(g.group, await proof(g, ts, g.admin.passkey));
  for (const bad of [
    "{",
    "[]",
    JSON.stringify({ v: 2, upTo: 0, holes: [], extra: [], head }),
    T(head + 1, head + 1), // ahead of the record
    T(0, head, [], [head + 1]),
    T(2, 1),
    JSON.stringify({ v: 1, upTo: 0, holes: [], extra: [], head, more: "x" }),
    JSON.stringify({ v: 1, upTo: 0, holes: new Array(5001).fill(1), extra: [], head }),
    "x".repeat(40_001),
    42,
  ]) {
    await refused(ts.put(g.group, dev.token, { ticks: bad, rev: 0 }), 400);
  }
  await refused(ts.put(g.group, dev.token, { ticks: T(head, head), rev: -1 }), 400);
  await refused(ts.put(g.group, dev.token, { ticks: T(head, head) }), 400);
  for (const bad of ["1", [0], [head + 1], [1.5], ["1"], { 0: 1 }, [[2, 1]], [[1]], [[1, head + 1]], [[1, head], [1, head], [1, head]]]) {
    await refused(ts.put(g.group, dev.token, { ticks: T(head, head), rev: 0, off: bad }), 400);
    await refused(ts.put(g.group, dev.token, { ticks: T(head, head), rev: 0, off: [undo("undo-bad", bad)] }), 400);
    await refused(ts.put(g.group, dev.token, { ticks: T(head, head), rev: 0, off: [undo("short", [1])] }), 400);
    await refused(ts.put(g.group, dev.token, { ticks: T(head, head), rev: 0, on: bad }), 400);
  }
  assert.equal(ticksShape(T(head, head, [], []), head), T(head, head));

  const tokens = [dev.token];
  for (let i = 0; i < DEVICES_PER_MEMBER; i++) {
    clock.t += 1000;
    tokens.push((await ts.link(g.group, await proof(g, ts, g.admin.passkey))).token);
  }
  // the first (and least recently used) went; the newest work
  await refused(ts.get(g.group, tokens[0]!), 401);
  for (const t of tokens.slice(1)) assert.equal((await ts.get(g.group, t)).member, g.admin.id);
  ts.close();
});

test("tick sync over HTTP: on with TICK_SYNC (config says so, the view key is needed); off: no route", async () => {
  const g = await makeGroup();
  const head = g.state.head.seq;
  for (const on of [true, false]) {
    const running = await startServer({ port: 0, host: "127.0.0.1", dbPath: dbFile(), publicOrigin: g.origin, createKey: "k".repeat(40), tickSync: on, log: () => {} });
    try {
      const url = running.url;
      const created = await fetch(`${url}/api/groups`, { method: "POST", headers: { "content-type": "application/json", "x-create-key": "k".repeat(40) }, body: JSON.stringify({ event: g.events[0], view_key: g.viewKey }) });
      assert.equal(created.status, 201, await created.clone().text());
      const config = (await (await fetch(`${url}/api/config`)).json()) as Record<string, unknown>;
      assert.equal(config.tick_sync, on ? true : undefined);
      const vk = { "x-view-key": g.viewKey };
      const ch = await fetch(`${url}/api/g/${g.group}/ticks/challenge`, { method: "POST", headers: vk });
      if (!on) {
        assert.equal(ch.status, 404);
        assert.equal((await fetch(`${url}/api/g/${g.group}/ticks`, { headers: vk })).status, 404);
        continue;
      }
      assert.equal(ch.status, 200);
      assert.equal((await fetch(`${url}/api/g/${g.group}/ticks/challenge`, { method: "POST" })).status, 401);
      assert.equal((await fetch(`${url}/api/g/${g.group}/ticks/challenge`, { method: "GET", headers: vk })).status, 405);
      const { challenge } = (await ch.json()) as { challenge: string };
      const sig = await assertWebAuthn(await proofChallenge("device", g.group, challenge), g.admin.passkey, g.origin, g.rpId);
      const link = await fetch(`${url}/api/g/${g.group}/ticks/link`, { method: "POST", headers: { ...vk, "content-type": "application/json" }, body: JSON.stringify({ challenge, sig }) });
      assert.equal(link.status, 201);
      const { token, member, rev } = (await link.json()) as { token: string; member: string; rev: number };
      assert.equal(member, g.admin.id);
      assert.equal(rev, 0);
      const tk = { ...vk, "x-tick-token": token };
      const put = await fetch(`${url}/api/g/${g.group}/ticks`, { method: "PUT", headers: { ...tk, "content-type": "application/json" }, body: JSON.stringify({ ticks: T(head, head), rev: 0 }) });
      assert.deepEqual(await put.json(), { rev: 1 });
      const again = await fetch(`${url}/api/g/${g.group}/ticks`, { method: "PUT", headers: { ...tk, "content-type": "application/json" }, body: JSON.stringify({ ticks: T(0, head), rev: 0 }) });
      assert.equal(again.status, 409);
      assert.deepEqual(await again.json(), { error: "changed on another device", ticks: T(head, head), rev: 1, undone: [] });
      assert.deepEqual(await (await fetch(`${url}/api/g/${g.group}/ticks`, { headers: tk })).json(), { member: g.admin.id, ticks: T(head, head), rev: 1, undone: [] });
      // the view key is needed with the token
      assert.equal((await fetch(`${url}/api/g/${g.group}/ticks`, { headers: { "x-tick-token": token } })).status, 401);
      assert.equal((await fetch(`${url}/api/g/${g.group}/ticks`, { headers: vk })).status, 401);
      assert.equal((await fetch(`${url}/api/g/${g.group}/ticks`, { method: "DELETE", headers: tk })).status, 405);
    } finally {
      await running.close();
    }
  }
});

// ---------------------------------------------------------------- the page's merge (web/ticks.ts)

const t = (upTo: number, head: number, holes: number[] = [], extra: number[] = []): Ticks => ({ upTo, head, holes, extra });
const seen = (x: Ticks, rows: number[]) => rows.filter(ticker(x));

test("tick merge: a device's own changes since it last agreed are made again on another device's ticks", () => {
  const rows = [1, 2, 3, 4, 5, 6, 7, 8];
  const base = t(4, 8);
  // this device ticked 6 and un-ticked 2
  const mine = t(4, 8, [2], [6]);
  assert.deepEqual(tickDelta(base, mine, rows), { on: [6], off: [2] });
  assert.deepEqual(seen(applyDelta(base, tickDelta(base, mine, rows)), rows), [1, 3, 4, 6]);
  // meanwhile the other device ticked 5 and 7
  const theirs = t(4, 8, [], [5, 7]);
  const merged = mergeSynced(theirs, mine, tickDelta(base, mine, rows), rows, 8);
  assert.deepEqual(seen(merged, rows), [1, 3, 4, 5, 6, 7]);
  assert.equal(merged.head, 8);
  // nothing changed here: the other device's ticks as they are
  assert.deepEqual(seen(mergeSynced(theirs, base, tickDelta(base, base, rows), rows, 8), rows), [1, 2, 3, 4, 5, 7]);
});

test("tick merge: a server copy that saw more of the record is not squeezed into the rows this page knows", () => {
  const rows = [1, 2, 3];
  // the other device saw up to #5 and left 4 and 5 un-ticked
  const server = t(3, 5);
  const merged = mergeSynced(server, t(3, 3), { on: [], off: [] }, rows, 3);
  assert.equal(merged.head, 5);
  assert.ok(!ticker(merged)(4) && !ticker(merged)(5), ticksText(merged));
  const u = unionTicks(server, t(3, 3), rows, 3);
  assert.ok(!ticker(u)(4) && !ticker(u)(5), ticksText(u));
});

test("tick merge: two devices linking for the first time keep what either ticked", () => {
  const rows = [1, 2, 3, 4, 5, 6];
  const phone = t(3, 6, [2], [5]);
  const laptop = t(1, 6, [], [2, 6]);
  const u = unionTicks(phone, laptop, rows, 6);
  assert.deepEqual(seen(u, rows), [1, 2, 3, 5, 6]);
  assert.equal(u.head, 6);
});

test("tick merge: a tick made offline holds, though the row was voided meanwhile and the other devices hadn't ticked it", () => {
  // rows 1-4; row 2 voided by Ben at #4. The laptop ticked row 2 offline when it knew up to #3; the phone saw the void.
  const info: TickRow[] = [1, 2, 3, 4].map((seq) => ({ seq, actor: "m2", passkey: false }));
  const rows = info.map((r) => r.seq);
  const up = (x: Ticks) => reconcile(x, info, "m1", 4);
  const base = t(3, 3, [2]); // agreed at #3: row 2 not ticked
  const laptop = t(3, 3); // then ticked row 2
  const server = up(t(3, 3, [2])); // the phone, brought up to #4
  const merged = mergeSynced(up(server), up(laptop), tickDelta(up(base), up(laptop), rows), rows, 4);
  assert.equal(ticker(merged)(4), false, "a row no device saw is news");
  assert.deepEqual(seen(merged, rows), [1, 2, 3]);
});

test("tick merge: a tick another tab made on a row this page doesn't know yet is kept", () => {
  // this tab knows #1-#3; a newer tab of this browser ticked #5 (and left #4). Another device saved #2 meanwhile
  const local = t(1, 5, [], [5]);
  const base = t(1, 3);
  const server = t(2, 3);
  const rows = [1, 2, 3, 4, 5]; // the page's rows, and every place past them a copy knows of (dashboard.ts rowsTo)
  const merged = mergeSynced(server, local, { on: tickDelta(base, local, rows).on, off: [] }, rows, 3);
  assert.deepEqual(seen(merged, rows), [1, 2, 5]);
  assert.equal(merged.head, 5);
});

test("tick merge: a page behind another tab of its browser invents no ticks on rows it doesn't know", () => {
  const rows = [1, 2, 3];
  // this tab knows #1-#3; its stored ticks came from a tab that saw #5 and left #4 and #5 not ticked
  const local = t(3, 5);
  const merged = mergeSynced(t(3, 3), local, { on: [], off: [] }, rows, 3);
  assert.equal(merged.head, 5);
  assert.ok(!ticker(merged)(4) && !ticker(merged)(5), ticksText(merged));
  // the union keeps the copy that saw more as its base
  const u = unionTicks(t(2, 3), local, rows, 3);
  assert.ok(!ticker(u)(4) && !ticker(u)(5) && ticker(u)(3), ticksText(u));
});

test("tick sync: only a member's own good answer uses up anything, so nobody can keep another from linking", async () => {
  const g = await makeGroup();
  const ts = sync(g, { t: Date.now() });
  // wrong answers of every kind, more than any hour's limit: the last of them to Ana's own nonce
  const { challenge } = ts.challenge(g.group);
  const sig = await assertWebAuthn(await proofChallenge("device", g.group, challenge), g.admin.passkey, g.origin, g.rpId);
  const stranger = await makePasskey();
  const forged = { ...(await assertWebAuthn(await proofChallenge("device", g.group, challenge), stranger, g.origin, g.rpId)), cred: g.admin.passkey.cred };
  for (let i = 0; i < 400; i++) {
    await refused(ts.link(g.group, i % 4 === 0 ? {} : i % 4 === 1 ? { challenge: "AAAA", sig } : i % 4 === 2 ? { challenge } : { challenge, sig: forged }), i % 4 === 3 ? 403 : 400);
  }
  assert.equal((await ts.link(g.group, { challenge, sig })).member, g.admin.id);
  ts.close();
});

test("a nonce is never signed as it comes: one that is an entry's own challenge gives no signature for that entry, and an older page is told to reload", async () => {
  const g = await makeGroup();
  const ts = sync(g, { t: Date.now() });
  // what a page signs for a nonce a server chose to be the hash of an entry it would like signed
  const entry = g.next("m1", "confirm", {});
  const wanted = await webauthnChallenge(entry);
  assert.notEqual(await proofChallenge("device", g.group, wanted), wanted);
  const sig = await assertWebAuthn(await proofChallenge("device", g.group, wanted), g.admin.passkey, g.origin, g.rpId);
  await assert.rejects(applyEvent(g.state, { ...entry, sig } as SignedEvent), /signature/);
  // the same nonce for another use or group is another challenge
  const all = await Promise.all([proofChallenge("device", g.group, "n"), proofChallenge("notify", g.group, "n"), proofChallenge("device", "other", "n"), proofChallenge("device", g.group, "o")]);
  assert.equal(new Set(all).size, 4);
  // a page from before this signed the nonce itself: told to reload, and the nonce is still good after it
  const { challenge } = ts.challenge(g.group);
  const old = await refused(ts.link(g.group, { challenge, sig: await assertWebAuthn(challenge, g.admin.passkey, g.origin, g.rpId) }), 400, /[Rr]eload/);
  assert.equal(old.code, "reload");
  const now = await assertWebAuthn(await proofChallenge("device", g.group, challenge), g.admin.passkey, g.origin, g.rpId);
  assert.equal((await ts.link(g.group, { challenge, sig: now })).member, g.admin.id);
  ts.close();
});

test("grey is per group: ticking in one group leaves a group never ticked in, like a sample, in full colour", () => {
  // opened here for the first time: its ticks are this device's guess, whatever was ticked in other groups
  assert.equal(tickedInGroup({ ticks_guess: true }), false);
  assert.equal(tickedInGroup(undefined), false);
  assert.equal(tickedInGroup(null), false);
  // ticked by hand here (a member, or a visitor ""), even when the start was a guess
  assert.equal(tickedInGroup({ ticks_guess: true, ticked_by: "m2" }), true);
  assert.equal(tickedInGroup({ ticked_by: "" }), true);
  // the person's ticks came down from the server (they ticked on another device), unless only a guess
  assert.equal(tickedInGroup({ ticks_of: "m2", ticks_guess: false }), true);
  assert.equal(tickedInGroup({ ticks_of: "m2" }), true);
  assert.equal(tickedInGroup({ ticks_of: "m2", ticks_guess: true }), false);
});

test("a group saved before ticks were noted per group stays in full colour until the person ticks in it", () => {
  // as an older build left it: it knows the person, keeps ticks (stored under chit:tick:<group>, a guess or not, nobody
  // can tell) and a link, but none of ticked_by, ticks_guess, ticks_of. Grey nobody chose is the bug: no grey, no switch
  const legacy: GroupStore = { view_key: "vk", name: "Sample trip", me: { member: "m1", cred: "c1" }, tick_link: { token: "t", member: "m1", cred: "c1" }, head: { seq: 12, hash: "h" } };
  assert.equal(tickedInGroup(legacy), false);
  const bare: GroupStore = { view_key: "vk" };
  assert.equal(tickedInGroup(bare), false);
  // the person ticks something in it: from then on it counts (ownTicks notes ticked_by)
  assert.equal(tickedInGroup({ ...legacy, ticked_by: "m1" }), true);
  // or their ticks come down from the server (ticksOf notes ticks_of)
  assert.equal(tickedInGroup({ ...legacy, ticks_of: "m1", ticks_guess: false }), true);
});
