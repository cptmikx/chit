// A group that invites people in its own first entry (genesis `invites`, MEMBER_GROUPS): the creator's one passkey
// signature makes the group and invites everyone named, exactly as `invite` events would. Older records fold as before.
// Fixture people: Ana (m1, starts it), Ben, Cy, Dana, Eli.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvent, foldAll, groupFingerprint, MAX_GENESIS_INVITES, membershipLog } from "../src/core/chain.ts";
import { canonical } from "../src/core/codec.ts";
import { ChainError } from "../src/core/errors.ts";
import { balances } from "../src/core/ledger.ts";
import { pkhOf, signEventWithSeed } from "../src/core/crypto.ts";
import { makeGroup, makePasskey, pubOf, randomSeed, type GroupBuilder } from "./helpers.ts";

async function rejects(p: Promise<unknown>, code: string, message?: RegExp): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof ChainError, `expected a ChainError, got ${String(err)}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    if (message) assert.match(err.message, message);
    return true;
  });
}

const FOUR = ["Ben", "Cy", "Dana", "Eli"];

/** The genesis of `g` with its body changed, signed again by Ana's passkey, folded alone. */
async function tweak(g: GroupBuilder, change: (body: Record<string, unknown>) => void) {
  const genesis = g.events[0]!;
  const body = JSON.parse(JSON.stringify(genesis.body)) as Record<string, unknown>;
  change(body);
  const { sig: _sig, ...rest } = genesis;
  return applyEvent(null, await g.signPasskey({ ...rest, body } as never, g.admin.passkey));
}

test("genesis invites: Ana is the admin, joined; Ben, Cy, Dana and Eli are m2..m5, invited at #1, not joined", async () => {
  const g = await makeGroup({ name: "Rio Carnival", invites: FOUR });
  const st = g.state;
  assert.equal("tab" in st, false, "an ordinary group");
  assert.deepEqual(
    st.members.map((m) => [m.id, m.name, m.admin, m.invited_seq, m.joined_seq, m.pkh === null]),
    [
      ["m1", "Ana", true, 1, 1, false],
      ["m2", "Ben", false, 1, null, true],
      ["m3", "Cy", false, 1, null, true],
      ["m4", "Dana", false, 1, null, true],
      ["m5", "Eli", false, 1, null, true],
    ],
  );
  assert.deepEqual(
    st.invites,
    await Promise.all(g.genesisInvites!.map(async (seed, i) => ({ member: `m${i + 2}`, invite_key: await pubOf(seed), seq: 1, used_seq: null }))),
  );
  assert.deepEqual(membershipLog(st).map((r) => `#${r.seq} ${r.name} ${r.what}`), ["#1 Ana created", "#1 Ben invited", "#1 Cy invited", "#1 Dana invited", "#1 Eli invited"]);
  assert.deepEqual(await foldAll(g.events), st, "the same from the raw events");
  assert.equal(st.sessions.length, 1, "the session in the same genesis");
});

test("the flights: Ana logs them for Ana, Ben, Cy and Dana (not Eli) before anyone joined; then Ben joins with his link", async () => {
  const g = await makeGroup({ name: "Rio Carnival", invites: FOUR });
  // by the connector link of the genesis (an entry may name invited people)
  await g.expense(g.admin, {
    desc: "Plane tickets",
    date: "2026-12-20",
    currency: "USD",
    total: 400_000,
    paid: [{ m: "m1", amt: 400_000 }],
    owed: ["m1", "m2", "m3", "m4"].map((m) => ({ m, amt: 100_000 })),
  });
  assert.deepEqual(balances(g.state), { USD: { m1: 300_000, m2: -100_000, m3: -100_000, m4: -100_000 } });
  const before = (await groupFingerprint(g.state)).fingerprint;
  const ben = await g.join("m2", g.genesisInvites![0]!);
  assert.equal(ben.name, "Ben");
  assert.notEqual((await groupFingerprint(g.state)).fingerprint, before, "the group check code moves when Ben joins");
  // Ben's invite is used; the others still wait
  assert.deepEqual(g.state.invites.map((i) => [i.member, i.used_seq]), [["m2", 3], ["m3", null], ["m4", null], ["m5", null]]);
  // a seed opens only its own person's place
  await rejects(g.join("m3", g.genesisInvites![3]!), "bad_sig");
  // and the group goes on as any other: a later invite is m6, a re-issued one keeps the name
  const { member } = await g.invite("Ana B");
  assert.equal(member, "m6");
  await g.reinvite("m5");
  await rejects(g.invite("dana"), "duplicate", /already a member called/);
});

test("genesis invites shapes: strict keys, name rules, 32-byte distinct keys, 1..50 people, never the creator's name, never in a tab", async () => {
  const g = await makeGroup({ name: "Rio Carnival", invites: FOUR });
  const inv = (b: Record<string, unknown>) => b.invites as Array<Record<string, unknown>>;
  await rejects(tweak(g, (b) => (inv(b)[0]!.extra = 1)), "bad_shape", /invites\[0\]: unknown key/);
  await rejects(tweak(g, (b) => delete inv(b)[1]!.invite_key), "bad_shape", /missing invite_key/);
  await rejects(tweak(g, (b) => (inv(b)[1]!.invite_key = "AAAA")), "bad_shape", /32 bytes/);
  await rejects(tweak(g, (b) => (inv(b)[2]!.name = "m7")), "bad_shape", /member id/);
  await rejects(tweak(g, (b) => (inv(b)[2]!.name = "Dana\u200b")), "bad_shape");
  await rejects(tweak(g, (b) => (inv(b)[2]!.name = "")), "bad_shape");
  await rejects(tweak(g, (b) => (inv(b)[3]!.name = "ana")), "duplicate", /already someone called/);
  await rejects(tweak(g, (b) => (inv(b)[3]!.name = "BEN")), "duplicate", /already someone called/);
  await rejects(tweak(g, (b) => (inv(b)[3]!.invite_key = inv(b)[0]!.invite_key)), "duplicate", /used twice/);
  await rejects(tweak(g, (b) => (b.invites = [])), "bad_shape", /1\.\.50/);
  await rejects(tweak(g, (b) => (b.invites = { name: "Ben" })), "bad_shape", /1\.\.50/);
  const many = await Promise.all(Array.from({ length: MAX_GENESIS_INVITES + 1 }, async (_, i) => ({ name: `Guest ${i + 1}`, invite_key: await pubOf(randomSeed()) })));
  await rejects(tweak(g, (b) => (b.invites = many)), "bad_shape", /1\.\.50/);
  const fifty = await tweak(g, (b) => (b.invites = many.slice(0, MAX_GENESIS_INVITES)));
  assert.equal(fifty.members.length, 51, "50 people fit in one genesis");
  // an invite key may not be the genesis's own session key
  await rejects(tweak(g, (b) => (inv(b)[0]!.invite_key = (b.session as { key: string }).key)), "duplicate", /session key/);
  // a tab has its own one other person: never invites too
  const t = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
  const benKey = await pubOf(randomSeed());
  await rejects(tweak(t, (b) => (b.invites = [{ name: "Ben", invite_key: benKey }])), "bad_shape", /a tab invites only its other person/);
});

test("genesis invites are passkey-signed like any genesis: a session key cannot make such a group", async () => {
  const g = await makeGroup({ name: "Rio Carnival", invites: FOUR });
  const { sig: _sig, ...rest } = g.events[0]!;
  await rejects(applyEvent(null, await signEventWithSeed(rest as never, g.admin.seed!)), "not_authorised", /passkey/);
  // and the body is covered by the signature: another name for Eli breaks it
  const swapped = JSON.parse(JSON.stringify(g.events[0]!));
  swapped.body.invites[3].name = "Eve";
  await rejects(applyEvent(null, swapped), "bad_sig");
});

test("records without genesis invites fold exactly as before; a genesis without the key has the same bytes", async () => {
  const passkey = await makePasskey();
  const g = await makeGroup({ passkey });
  assert.equal(canonical(g.events[0]).includes('"invites"'), false);
  assert.deepEqual(g.state.members.map((m) => m.id), ["m1"]);
  assert.deepEqual(g.state.invites, []);
  // a tab folds as it always did: m2 invited by its genesis
  const t = await makeGroup({ passkey, tab: "Dana", session: false });
  assert.deepEqual(t.state.members.map((m) => [m.id, m.name, m.invited_seq, m.joined_seq]), [["m1", "Ana", 1, 1], ["m2", "Dana", 1, null]]);
  assert.deepEqual(t.state.invites, [{ member: "m2", invite_key: await pubOf(t.tabInvite!), seq: 1, used_seq: null }]);
});

test("a genesis invite may name the passkey of someone the creator shares a group with: that passkey joins by its own signature alone", async () => {
  const ben = await makePasskey();
  const benPkh = await pkhOf(ben.spki);
  const g = await makeGroup({ name: "Ski week", invites: ["Ben", "Eli"], invitePkhs: [benPkh, undefined] });
  assert.deepEqual(g.state.invites.map((i) => [i.member, i.pkh ?? null]), [["m2", benPkh], ["m3", null]]);
  // nobody is in by the genesis: Ben is invited, not joined, until his own passkey signs
  assert.equal(g.state.members.find((m) => m.id === "m2")!.joined_seq, null);
  // another passkey without the link's proof: refused; Eli (no named passkey) without it: refused
  await rejects(g.join("m2", null), "not_authorised", /names another passkey/);
  await rejects(g.join("m3", null), "not_authorised");
  const joined = await g.join("m2", null, { passkey: ben });
  assert.equal(joined.name, "Ben");
  assert.equal(g.state.members.find((m) => m.id === "m2")!.pkh, benPkh);
  // the link still works for someone not named (Eli joins as ever)
  await g.join("m3", g.genesisInvites![1]!);
});

test("a named invite takes its passkey only: a link with any other passkey is refused, a wrong proof never; never the admin, never twice", async () => {
  const ben = await makePasskey();
  const benPkh = await pkhOf(ben.spki);
  const g = await makeGroup({ name: "Ski week", invites: ["Ben"], invitePkhs: [benPkh] });
  // the join link's seed with someone else's passkey (a "Send a link" forwarded, a stolen one): refused
  await rejects(g.join("m2", g.genesisInvites![0]!), "not_authorised", /names another passkey/);
  await rejects(g.join("m2", randomSeed(), { passkey: ben }), "bad_sig");
  await g.join("m2", g.genesisInvites![0]!, { passkey: ben }); // his own passkey with the link: fine
  const admin = await makePasskey();
  const adminPkh = await pkhOf(admin.spki);
  await assert.rejects(makeGroup({ name: "Odd", passkey: admin, invites: ["Ben"], invitePkhs: [adminPkh] }), /the admin's own passkey/);
  await assert.rejects(makeGroup({ name: "Odd", invites: ["Ben", "Cy"], invitePkhs: [benPkh, benPkh] }), /invited twice/);
  await assert.rejects(makeGroup({ name: "Odd", invites: ["Ben"], invitePkhs: ["short"] }), /pkh/);
});

test("a named invite re-issued names nobody (its link works for any passkey); cancelled, nobody joins; a named passkey can't take another member's invite", async () => {
  const ben = await makePasskey();
  const cy = await makePasskey();
  const g = await makeGroup({ name: "Ski week", invites: ["Ben", "Eli", "Cy"], invitePkhs: [await pkhOf(ben.spki), undefined, await pkhOf(cy.spki)] });
  // Ben's passkey on Eli's invite (names nobody) with no proof, and on Cy's (names Cy): refused
  await rejects(g.join("m3", null, { passkey: ben }), "not_authorised", /unless the invite names this passkey/);
  await rejects(g.join("m4", null, { passkey: ben }), "not_authorised", /names another passkey/);
  // "Send a link instead": a new invite for Ben's seat, naming no passkey
  const seed = await g.reinvite("m2");
  assert.equal(g.state.invites.find((i) => i.member === "m2" && i.used_seq === null)!.pkh, undefined);
  await rejects(g.join("m2", null, { passkey: ben }), "not_authorised");
  await g.join("m2", seed); // whoever has the new link (a new passkey here)
  // Cy's invite cancelled: her passkey can't join any more
  await g.removeMember("m4");
  await rejects(g.join("m4", null, { passkey: cy }), "not_authorised", /removed/);
});

test("a build from before named invites refuses such a record at its first entry, loudly (the rollback floor)", async (t) => {
  // the fold as it was before genesis invites (862d5e7), from git; skipped where that history isn't there
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  let files: string[];
  try {
    files = execFileSync("git", ["ls-tree", "--name-only", "862d5e7", "src/core/"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
  } catch {
    t.skip("no git history here");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "chit-old-fold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  for (const f of files) writeFileSync(join(dir, f), execFileSync("git", ["show", `862d5e7:${f}`]));
  const old = (await import(join(dir, "src", "core", "chain.ts"))) as typeof import("../src/core/chain.ts");
  const ben = await makePasskey();
  const g = await makeGroup({ name: "Ski week", invites: ["Ben"], invitePkhs: [await pkhOf(ben.spki)] });
  await g.join("m2", null, { passkey: ben });
  await assert.rejects(old.foldAll(g.events), (err: Error & { code?: string; seq?: number }) => /invites/.test(err.message));
  // and the same record folds here
  assert.equal((await foldAll(g.events)).members.find((m) => m.id === "m2")!.joined_seq, 2);
});
