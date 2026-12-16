// Tabs in the fold (src/core/chain.ts): a ledger of exactly two people. The genesis invites the other person at once;
// nobody else can come in; nobody has power over the other person; `close` ends it for good and it stays readable.
// Fixture people: Ana (m1, starts the tab), Dana (m2), Ben (a third person who never gets in).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { activeSession, applyEvent, foldAll, groupFingerprint, ledgerFingerprint, membershipLog } from "../src/core/chain.ts";
import { canonical } from "../src/core/codec.ts";
import { ChainError } from "../src/core/errors.ts";
import { signEventWithSeed } from "../src/core/crypto.ts";
import { balances } from "../src/core/ledger.ts";
import type { SignedEvent, State } from "../src/core/types.ts";
import { makeGroup, makePasskey, pubOf, randomSeed, type GroupBuilder } from "./helpers.ts";

async function rejects(p: Promise<unknown>, code: string, message?: RegExp): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof ChainError, `expected a ChainError, got ${String(err)}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    if (message) assert.match(err.message, message);
    return true;
  });
}

const lunch = (paid: string, owed: Array<[string, number]>) => ({
  desc: "Lunch",
  date: "2026-12-16",
  currency: "EUR",
  total: owed.reduce((n, [, a]) => n + a, 0),
  paid: [{ m: paid, amt: owed.reduce((n, [, a]) => n + a, 0) }],
  owed: owed.map(([m, amt]) => ({ m, amt })),
});

async function tab(): Promise<GroupBuilder> {
  return makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
}

test("tab genesis: Ana joined, Dana invited at #1 by the genesis itself; one record, no session", async () => {
  const g = await tab();
  const st = g.state;
  assert.equal(st.tab, true);
  assert.equal(st.closed, undefined);
  assert.deepEqual(
    st.members.map((m) => [m.id, m.name, m.admin, m.joined_seq, m.invited_seq]),
    [
      ["m1", "Ana", true, 1, 1],
      ["m2", "Dana", false, null, 1],
    ],
  );
  assert.deepEqual(st.invites, [{ member: "m2", invite_key: await pubOf(g.tabInvite!), seq: 1, used_seq: null }]);
  assert.deepEqual(st.sessions, []);
  assert.deepEqual(membershipLog(st).map((r) => `#${r.seq} ${r.name} ${r.what}`), ["#1 Ana created", "#1 Dana invited"]);
  // the same fold from the raw events
  assert.deepEqual(await foldAll(g.events), st);
  // Ana can add entries before Dana joins (Dana is invited, so she can be named)
  await g.expense({ id: "m1", passkey: g.admin.passkey }, lunch("m1", [["m1", 1200], ["m2", 1200]]));
  assert.deepEqual(balances(g.state), { EUR: { m1: 1200, m2: -1200 } });
});

test("tab: Dana joins with her invite; the group check code moves only for the join", async () => {
  const g = await tab();
  const before = (await groupFingerprint(g.state)).fingerprint;
  const dana = await g.join("m2", g.tabInvite!);
  assert.equal(dana.name, "Dana");
  const after = (await groupFingerprint(g.state)).fingerprint;
  assert.notEqual(before, after);
  await g.expense(dana, lunch("m2", [["m1", 500], ["m2", 500]]));
  assert.deepEqual(balances(g.state), { EUR: { m1: -500, m2: 500 } });
});

test("tab: a third person is never invited, before or after Dana joins; Dana's own invite may be issued again until she joins", async () => {
  const g = await tab();
  const third = async () => {
    const u = g.next("m1", "invite", { member: "m3", name: "Ben", invite_key: await pubOf(randomSeed()) });
    return applyEvent(g.state, await g.signPasskey(u, g.admin.passkey));
  };
  await rejects(third(), "not_authorised", /two people/);
  // re-issue (the link got lost): same id, same name, a new key; the old seed stops working
  const fresh = await g.reinvite("m2");
  await rejects(g.join("m2", g.tabInvite!), "bad_sig");
  await g.join("m2", fresh);
  await rejects(third(), "not_authorised", /two people/);
  // re-issue after the join: already joined
  const again = g.next("m1", "invite", { member: "m2", name: "Dana", invite_key: await pubOf(randomSeed()) });
  await rejects(applyEvent(g.state, await g.signPasskey(again, g.admin.passkey)), "duplicate");
});

test("tab: the creator may cancel the invite before Dana joins; once she joined nobody is removed", async () => {
  const early = await tab();
  await early.removeMember("m2");
  assert.equal(early.state.members[1]!.removed_seq, 2);
  await rejects(early.join("m2", early.tabInvite!), "not_authorised");

  const g = await tab();
  await g.join("m2", g.tabInvite!);
  await rejects(g.removeMember("m2"), "not_authorised", /nobody can be removed once they joined/);
});

test("tab: nobody has power over the other person's links or boxes; each revokes their own", async () => {
  const g = await tab();
  const dana = await g.join("m2", g.tabInvite!);
  const anaSeed = await g.delegate(g.admin);
  // Ana (m1, the 'admin' in the record) cannot revoke Dana's link, by passkey or by link
  const byPasskey = g.next("m1", "revoke", { key: await pubOf(dana.seed) });
  await rejects(applyEvent(g.state, await g.signPasskey(byPasskey, g.admin.passkey)), "not_authorised", /only the link's owner/);
  const byLink = g.next("m1", "revoke", { key: await pubOf(dana.seed) });
  await rejects(applyEvent(g.state, await signEventWithSeed(byLink, anaSeed)), "not_authorised", /only the link's owner/);
  // nor drop Dana's device box
  const box = await pubOf(randomSeed());
  await g.append(await g.signPasskey(g.next("m2", "box", { key: box, label: "Dana's phone" }), dana.passkey));
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m1", "unbox", { key: box }), g.admin.passkey)), "not_authorised", /only the box's owner/);
  // each person's own: fine
  await g.revoke(dana, await pubOf(dana.seed));
  await g.append(await g.signPasskey(g.next("m2", "unbox", { key: box }), dana.passkey));
  await g.add({ id: "m1", seed: anaSeed }, "revoke", { key: await pubOf(anaSeed) });
});

test("close: passkey only, a tab only, by either joined person; nothing after it; every link stops; the record still folds", async () => {
  // an ordinary group cannot be closed
  const plain = await makeGroup();
  await rejects(applyEvent(plain.state, await plain.signPasskey(plain.next("m1", "close", {}), plain.admin.passkey)), "bad_target", /only a tab/);

  const g = await tab();
  const dana = await g.join("m2", g.tabInvite!);
  await g.expense({ id: "m1", passkey: g.admin.passkey }, lunch("m1", [["m1", 1200], ["m2", 1200]]));
  // never with a connector link
  await rejects(applyEvent(g.state, await signEventWithSeed(g.next("m2", "close", {}), dana.seed)), "not_authorised", /passkey/);
  // the body is empty
  const withBody = { ...g.next("m2", "close", {}), body: { why: "lost" } } as never;
  await rejects(applyEvent(g.state, await g.signPasskey(withBody, dana.passkey)), "bad_shape", /unknown key/);
  // Dana closes it (Ana lost her passkey, say)
  const close = await g.append(await g.signPasskey(g.next("m2", "close", {}), dana.passkey));
  assert.deepEqual(g.state.closed, { seq: close.seq, actor: "m2", ts: close.ts });
  assert.equal(activeSession(g.state, await pubOf(dana.seed), g.tick()), null, "no connector link works in a closed tab");
  // nothing is accepted after it: an entry by a link, by a passkey, a confirm, another close
  await rejects(applyEvent(g.state, await signEventWithSeed(g.next("m2", "expense", lunch("m2", [["m2", 100]])), dana.seed)), "not_authorised", /closed at #4/);
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m1", "expense", lunch("m1", [["m1", 100]])), g.admin.passkey)), "not_authorised", /closed/);
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m1", "confirm", {}), g.admin.passkey)), "not_authorised", /closed/);
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m1", "close", {}), g.admin.passkey)), "not_authorised", /closed/);
  // the record stays readable: it folds to the same state, balance included
  const again = await foldAll(g.events);
  assert.deepEqual(again, g.state);
  assert.deepEqual(balances(again), { EUR: { m1: 1200, m2: -1200 } });
});

test("close before Dana joined: the creator may close it too", async () => {
  const g = await tab();
  await g.append(await g.signPasskey(g.next("m1", "close", {}), g.admin.passkey));
  assert.equal(g.state.closed?.actor, "m1");
  await rejects(g.join("m2", g.tabInvite!), "not_authorised", /closed/);
});

test("tab shapes: strict keys, the other person's name rules, a 32-byte invite key", async () => {
  const g = await tab();
  const genesis = g.events[0]!;
  const tweak = async (change: (body: Record<string, unknown>) => void) => {
    const body = JSON.parse(JSON.stringify(genesis.body)) as Record<string, unknown>;
    change(body);
    const { sig: _sig, ...rest } = genesis;
    return applyEvent(null, await g.signPasskey({ ...rest, body } as never, g.admin.passkey));
  };
  await rejects(tweak((b) => ((b.tab as Record<string, unknown>).extra = 1)), "bad_shape", /tab: unknown key/);
  await rejects(tweak((b) => ((b.tab as Record<string, unknown>).name = "ana")), "duplicate", /creator's own name/);
  await rejects(tweak((b) => ((b.tab as Record<string, unknown>).name = "m2")), "bad_shape", /member id/);
  await rejects(tweak((b) => ((b.tab as Record<string, unknown>).name = "Dana\u200b")), "bad_shape");
  await rejects(tweak((b) => ((b.tab as Record<string, unknown>).invite_key = "AAAA")), "bad_shape", /32 bytes/);
  await rejects(tweak((b) => delete (b.tab as Record<string, unknown>).invite_key), "bad_shape", /missing invite_key/);
  // the invite key may not be the genesis's own session key
  await rejects(
    tweak((b) => {
      b.session = { key: (b.tab as { invite_key: string }).invite_key, label: "Claude connector", expires: new Date(Date.parse(genesis.ts) + 86_400_000).toISOString() };
    }),
    "duplicate",
    /invite key is the session key/,
  );
});

test("ordinary records fold exactly as before: no tab or closed key, the same hashes and check codes (the Dec 10 fixture)", async () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/old-v1-db.json", import.meta.url), "utf8"));
  for (const want of fixture.expected.groups as Array<{ id: string; head: { seq: number; hash: string }; ledger_fp: string; group_fp: string; balances: unknown }>) {
    const events = (fixture.tables.events as Array<{ group_id: string; seq: number; json: string }>)
      .filter((r) => r.group_id === want.id)
      .sort((a, b) => a.seq - b.seq)
      .map((r) => JSON.parse(r.json) as SignedEvent);
    const st: State = await foldAll(events);
    assert.equal("tab" in st, false);
    assert.equal("closed" in st, false);
    assert.deepEqual({ seq: st.head.seq, hash: st.head.hash }, want.head);
    assert.equal(ledgerFingerprint(st.head.seq, st.head.hash), want.ledger_fp);
    assert.equal((await groupFingerprint(st)).fingerprint, want.group_fp);
    assert.deepEqual(balances(st), want.balances);
  }
  // a genesis without `tab` is the same bytes as ever: the key is simply not there
  const g = await makeGroup();
  assert.equal(canonical(g.events[0]).includes('"tab"'), false);
});

test("a tab started with a passkey Ana already uses elsewhere: the same pkh in both records (one person, linkable)", async () => {
  const passkey = await makePasskey();
  const group = await makeGroup({ passkey });
  const t = await makeGroup({ passkey, tab: "Dana", session: false });
  assert.equal(group.state.members[0]!.pkh, t.state.members[0]!.pkh);
});

test("tab.from: a fresh tab names its closed one (id and head), strictly; it folds into tab_from; never itself; absent everywhere else", async () => {
  const head = (await makeGroup({ tab: "Dana", session: false })).state.head.hash;
  const from = { group: "AbCdEfGhIjKlMnOpQrStUv", head };
  const g = await makeGroup({ tab: "Dana", session: false, tabFrom: from });
  assert.deepEqual(g.state.tab_from, from);
  assert.equal("tab_from" in (await makeGroup({ tab: "Dana", session: false })).state, false);
  assert.equal("tab_from" in (await makeGroup()).state, false);
  const bad = async (tabFrom: unknown, code: string, what: RegExp) => {
    await assert.rejects(makeGroup({ tab: "Dana", session: false, tabFrom: tabFrom as { group: string; head: string } }), (e: unknown) => e instanceof ChainError && e.code === code && what.test(e.message));
  };
  await bad({ group: "short", head }, "bad_shape", /tab\.from\.group must be a group id/);
  await bad({ group: from.group, head: "abc" }, "bad_shape", /tab\.from\.head/);
  await bad({ group: from.group, head, seq: 3 }, "bad_shape", /tab\.from/);
  await bad({ group: from.group }, "bad_shape", /tab\.from/);
  await assert.rejects(makeGroup({ group: from.group, tab: "Dana", session: false, tabFrom: from }), (e: unknown) => e instanceof ChainError && e.code === "bad_target");
});
