// The fold (src/core/chain.ts): the happy path through every event type, then every rejection in DESIGN.md
// "Fold rules". Fixture people: Ana (m1, admin), Ben, Cy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { activeSession, applyEvent, findMember, foldAll, foldLog, groupFingerprint, ledgerFingerprint, membershipLog } from "../src/core/chain.ts";
import { ChainError } from "../src/core/errors.ts";
import { b64, canonical, eventHash, sha256, unb64, utf8, webauthnChallenge } from "../src/core/codec.ts";
import { ed25519Sign, joinMessage, pkhOf, signEventWithSeed } from "../src/core/crypto.ts";
import type { CashBody, ExpenseBody, PaymentBody, SignedEvent, SigWebAuthn, State, UnsignedEvent } from "../src/core/types.ts";
import {
  assertWebAuthn,
  DAY_MS,
  makeGroup,
  makePasskey,
  pubOf,
  randomId,
  randomSeed,
  signWebAuthn,
  type GroupBuilder,
  type MemberCtx,
  type TestPasskey,
} from "./helpers.ts";

// ---------------------------------------------------------------- fixtures

async function rejects(p: Promise<unknown>, code: string, message?: RegExp): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof ChainError, `expected a ChainError, got ${String(err)}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    if (message) assert.match(err.message, message);
    return true;
  });
}

function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** Every append checks that the state it started from was not changed (deep-frozen, and the same JSON after). */
function guardPurity(g: GroupBuilder): void {
  const append = g.append;
  g.append = async (e) => {
    const before = deepFreeze(g.state);
    const snap = JSON.stringify(before);
    const r = await append(e);
    assert.equal(JSON.stringify(before), snap, "applyEvent changed its input state");
    assert.notEqual(g.state, before);
    return r;
  };
}

async function trio(): Promise<{ g: GroupBuilder; ana: MemberCtx; ben: MemberCtx; cy: MemberCtx }> {
  const g = await makeGroup();
  guardPurity(g);
  const ben = await g.addMember("Ben");
  const cy = await g.addMember("Cy");
  return { g, ana: g.admin, ben, cy };
}

function dinner(over: Partial<ExpenseBody> = {}): ExpenseBody {
  return {
    desc: "Dinner at La Cabrera",
    date: "2026-12-08",
    currency: "ARS",
    total: 3_000_000,
    paid: [{ m: "m1", amt: 3_000_000 }],
    owed: [
      { m: "m1", amt: 1_000_000 },
      { m: "m2", amt: 1_000_000 },
      { m: "m3", amt: 1_000_000 },
    ],
    ...over,
  };
}

function payBack(over: Partial<PaymentBody> = {}): PaymentBody {
  return { from: "m2", to: "m1", currency: "ARS", amount: 1_000_000, date: "2026-12-09", ...over };
}

function atm(over: Partial<CashBody> = {}): CashBody {
  return {
    member: "m1",
    currency: "ARS",
    amount: 100_000_000,
    cost_currency: "EUR",
    cost: 40_000,
    source: "ATM Banco Nacion, Revolut, fee included",
    date: "2026-12-08",
    ...over,
  };
}

/** Sign an unsigned event with a seed and try it on the current state (not appended). */
async function trySeed(g: GroupBuilder, u: UnsignedEvent, seed: Uint8Array): Promise<State> {
  return applyEvent(g.state, await signEventWithSeed(u, seed));
}

// ---------------------------------------------------------------- happy path

test("happy path: genesis -> invite -> join -> delegate -> entries -> revoke -> remove_member", async () => {
  const g = await makeGroup({ name: "Patagonia", adminName: "Ana" });
  guardPurity(g);
  const ana = g.admin;

  // genesis
  let s = g.state;
  assert.equal(s.group, g.group);
  assert.equal(s.name, "Patagonia");
  assert.equal(s.origin, "http://localhost:5173");
  assert.equal(s.rp_id, "localhost");
  assert.equal(s.head.seq, 1);
  assert.equal(s.head.hash, await eventHash(g.events[0]!));
  assert.deepEqual(s.members, [
    {
      id: "m1",
      name: "Ana",
      admin: true,
      passkey: { cred: ana.passkey.cred, spki: ana.passkey.spki },
      pkh: await pkhOf(ana.passkey.spki),
      invited_seq: 1,
      joined_seq: 1,
      removed_seq: null,
      confirmed_seq: 1,
    },
  ]);
  assert.equal(s.sessions.length, 1);
  assert.equal(s.sessions[0]!.key, await pubOf(ana.seed));
  assert.equal(s.sessions[0]!.member, "m1");

  // invite (seq 2) + join (seq 3)
  const { member, inviteSeed } = await g.invite("Ben");
  assert.equal(member, "m2");
  s = g.state;
  assert.equal(s.members[1]!.joined_seq, null);
  assert.equal(s.members[1]!.passkey, null);
  assert.equal(s.members[1]!.confirmed_seq, null);
  assert.deepEqual(s.invites, [{ member: "m2", invite_key: await pubOf(inviteSeed), seq: 2, used_seq: null }]);
  const ben = await g.join("m2", inviteSeed);
  s = g.state;
  assert.equal(s.members[1]!.joined_seq, 3);
  assert.equal(s.members[1]!.confirmed_seq, 3);
  assert.equal(s.members[1]!.pkh, await pkhOf(ben.passkey.spki));
  assert.equal(s.invites[0]!.used_seq, 3);
  assert.equal(s.sessions[1]!.member, "m2");

  const cy = await g.addMember("Cy"); // 4, 5

  // delegate (6): a second session for Ben
  const benSeed2 = await g.delegate(ben, { label: "Ben's laptop" });
  const sess = g.state.sessions.find((x) => x.label === "Ben's laptop")!;
  assert.equal(sess.member, "m2");
  assert.equal(sess.granted_seq, 6);
  assert.equal(sess.key, await pubOf(benSeed2));

  // expense (7), signed by Ana's session
  await g.expense({ id: "m1", seed: ana.seed }, dinner());
  assert.equal(g.state.entries.length, 1);
  assert.equal(g.state.entries[0]!.kind, "expense");
  assert.equal(g.state.entries[0]!.seq, 7);
  assert.equal(g.state.entries[0]!.hash, await eventHash(g.events.at(-1)!));

  // payment (8) with Ben's second session
  await g.payment({ id: "m2", seed: benSeed2 }, payBack());
  assert.equal(g.state.entries[1]!.kind, "payment");

  // void (9) the payment; Cy may void anything
  await g.voidEntry(cy, 8, "Ben paid in cash, not by transfer");
  assert.deepEqual(g.state.entries[1]!.voided, {
    by_seq: 9,
    actor: "m3",
    ts: g.events.at(-1)!.ts,
    reason: "Ben paid in cash, not by transfer",
  });

  // amend (10): replaces the dinner
  await g.expense(ana, dinner({ total: 3_300_000, paid: [{ m: "m1", amt: 3_300_000 }], owed: [{ m: "m1", amt: 1_100_000 }, { m: "m2", amt: 1_100_000 }, { m: "m3", amt: 1_100_000 }], replaces: 7 }));
  assert.equal(g.state.entries[0]!.voided?.replaced_by, 10);
  assert.equal(g.state.entries[0]!.voided?.by_seq, 10);
  assert.equal(g.state.entries[2]!.voided, null);

  // passkey-signed entries are fine too (11): assumption with together
  await g.assumption({ id: "m1", passkey: ana.passkey }, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  assert.deepEqual(g.state.together, [["m2", "m3"]]);
  assert.equal(g.state.assumptions.length, 1);
  assert.deepEqual(g.state.assumptions[0]!.together, [["m2", "m3"]]);
  // an assumption without together keeps the parties
  await g.assumption(cy, { text: "tips are split equally" }); // 12
  assert.deepEqual(g.state.together, [["m2", "m3"]]);
  assert.equal(g.state.assumptions[1]!.together, undefined);

  // cash (13) and an expense paid from it (14)
  await g.cash(ana, atm());
  assert.equal(g.state.cash.length, 1);
  assert.equal(g.state.cash[0]!.seq, 13);
  await g.expense(ana, dinner({ desc: "Empanadas", fx: [{ to: "EUR", rate: "0.0004", source: "cash: ATM #13", lots: [{ seq: 13, amt: 3_000_000 }] }] }));
  assert.deepEqual(g.state.entries.at(-1)!.body.fx, [{ to: "EUR", rate: "0.0004", source: "cash: ATM #13", lots: [{ seq: 13, amt: 3_000_000 }] }]);

  // cash replaced (15) and voided (16)
  await g.cash(ana, atm({ cost: 41_000, replaces: 13 }));
  assert.equal(g.state.cash[0]!.voided?.replaced_by, 15);
  await g.voidEntry(ana, 15, "duplicate");
  assert.equal(g.state.cash[1]!.voided?.reason, "duplicate");

  // revoke (17): Ben revokes his own second session
  await g.revoke(ben, await pubOf(benSeed2));
  assert.equal(g.state.sessions.find((x) => x.key === sess.key)!.revoked_seq, 17);

  // remove_member (18): Cy leaves; her sessions are revoked, the party disappears
  await g.removeMember("m3");
  s = g.state;
  assert.equal(s.members[2]!.removed_seq, 18);
  assert.ok(s.sessions.filter((x) => x.member === "m3").every((x) => x.revoked_seq === 18));
  assert.deepEqual(s.together, []);
  assert.equal(s.head.seq, 18);

  // foldAll from scratch gives the same state
  assert.deepEqual(await foldAll(g.events), g.state);
  // and every event round-trips through JSON (what the server stores)
  assert.deepEqual(await foldAll(JSON.parse(JSON.stringify(g.events))), g.state);
});

// ---------------------------------------------------------------- common rules

const ORIGIN = "http://localhost:5173";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Same bytes, different string: flips an unused trailing bit (32-byte values have 2 of them). */
function nonCanonical(s: string): string {
  const i = ALPHABET.indexOf(s.at(-1)!);
  return s.slice(0, -1) + ALPHABET[i ^ 1];
}

function genesisOf(pk: TestPasskey, over: Record<string, unknown> = {}, body: Record<string, unknown> = {}): UnsignedEvent {
  return {
    v: 1,
    group: randomId(),
    seq: 1,
    prev: "",
    ts: new Date().toISOString(),
    actor: "m1",
    type: "genesis",
    body: {
      name: "Patagonia",
      origin: ORIGIN,
      rp_id: "localhost",
      admin_name: "Ana",
      passkey: { cred: pk.cred, spki: pk.spki },
      view_hash: b64(new Uint8Array(32)),
      ...body,
    },
    ...over,
  } as UnsignedEvent;
}

test("common: seq, prev, group, ts", async () => {
  const { g, ana } = await trio();
  const u = g.next("m1", "expense", dinner());
  await rejects(trySeed(g, { ...u, seq: u.seq + 1 }, ana.seed), "bad_seq");
  await rejects(trySeed(g, { ...u, seq: u.seq - 1 }, ana.seed), "bad_seq");
  await rejects(trySeed(g, { ...u, prev: g.state.head.hash.replace(/^./, (c) => (c === "A" ? "B" : "A")) }, ana.seed), "bad_prev");
  await rejects(trySeed(g, { ...u, prev: await eventHash(g.events[0]!) }, ana.seed), "bad_prev");
  await rejects(trySeed(g, { ...u, prev: "" }, ana.seed), "bad_prev");
  await rejects(trySeed(g, { ...u, group: randomId() }, ana.seed), "bad_shape", /group/);
  await rejects(trySeed(g, { ...u, ts: new Date(Date.parse(g.state.head.ts) - 1).toISOString() }, ana.seed), "bad_time");
  for (const ts of ["2026-12-09T18:30:00Z", "2026-12-09 18:30:00.000Z", "2099-02-30T00:00:00.000Z", "2099-12-09T24:00:00.000Z", "2099-12-09T18:30:00.000+00:00"]) {
    await rejects(trySeed(g, { ...u, ts }, ana.seed), "bad_time", undefined);
  }
  // genesis only first; the first event only genesis
  await rejects(applyEvent(g.state, g.events[0]!), "bad_seq");
  await rejects(applyEvent(null, g.events[1]!), "bad_seq");
  await rejects(foldAll([]), "bad_seq");
  await rejects(foldAll([g.events[0]!, g.events[2]!]), "bad_seq");
  // the same ts as the head is fine
  await g.append(await signEventWithSeed({ ...u, ts: g.state.head.ts }, ana.seed));
});

test("replay of an event from another group", async () => {
  // b first, so a's events are never older than b's head and the time rule cannot answer first
  const b = await makeGroup();
  const a = await makeGroup();
  await a.invite("Ben");
  await rejects(applyEvent(b.state, a.events[1]!), "bad_shape", /group/);
  // relabelled for b: Ana-of-a's session key is nobody's in b
  await rejects(applyEvent(b.state, { ...a.events[1]!, group: b.group, prev: b.state.head.hash }), "not_authorised");
  // the same passkey in two groups: a passkey-signed event replayed with b's group no longer matches its challenge
  const c = await makeGroup();
  const pk = c.admin.passkey;
  const d = await makeGroup();
  // same ts as d's head, so the time rule passes and the signature is what gets judged
  const u = { ...c.next("m1", "assumption", { text: "Ben and Cy settle as one" }), ts: d.state.head.ts };
  const signed = await c.signPasskey(u, pk);
  const dState: State = { ...d.state, members: d.state.members.map((m) => ({ ...m, passkey: { cred: pk.cred, spki: pk.spki } })) };
  await rejects(applyEvent(dState, { ...signed, group: d.group, prev: d.state.head.hash }), "bad_sig");
});

test("strict shapes: unknown keys, wrong types, nulls, at every level", async () => {
  const { g, ana, ben } = await trio();
  const good = await signEventWithSeed(g.next("m1", "expense", dinner()), ana.seed);
  const cases: Array<[string, (e: any) => void]> = [
    ["top-level key", (e) => (e.extra = 1)],
    ["body key", (e) => (e.body.extra = "x")],
    ["paid row key", (e) => (e.body.paid[0].note = "x")],
    ["fx key", (e) => (e.body.fx = [{ to: "EUR", rate: "0.0004", source: "x", bank: "y" }])],
    ["lot key", (e) => (e.body.fx = [{ to: "EUR", rate: "0.0004", source: "x", lots: [{ seq: 1, amt: 1, x: 1 }] }])],
    ["sig key", (e) => (e.sig.extra = "x")],
    ["__proto__ key", (e) => Object.defineProperty(e.body, "__proto__", { value: { x: 1 }, enumerable: true })],
    ["null note", (e) => (e.body.note = null)],
    ["null actor", (e) => (e.actor = null)],
    ["null fx", (e) => (e.body.fx = null)],
    ["null in a list", (e) => (e.body.owed[0] = null)],
    ["v 2", (e) => (e.v = 2)],
    ["v string", (e) => (e.v = "1")],
    ["seq string", (e) => (e.seq = String(e.seq))],
    ["seq fraction", (e) => (e.seq = e.seq + 0.5)],
    ["total string", (e) => (e.body.total = "3000000")],
    ["total huge", (e) => (e.body.total = 2 ** 60)],
    ["boolean", (e) => (e.body.note = true)],
    ["unknown type", (e) => (e.type = "gift")],
    ["missing body", (e) => delete e.body],
    ["missing sig", (e) => delete e.sig],
    ["body a list", (e) => (e.body = [])],
    ["actor not an id", (e) => (e.actor = "M1")],
    ["prev a number", (e) => (e.prev = 5)],
    ["sig alg", (e) => (e.sig.alg = "rsa")],
    ["sig key short", (e) => (e.sig.key = e.sig.key.slice(0, 40))],
    ["sig key non-canonical", (e) => (e.sig.key = nonCanonical(e.sig.key))],
    ["sig with padding", (e) => (e.sig.sig = e.sig.sig + "==")],
    ["undefined-only fn", (e) => (e.body.note = () => 1)],
  ];
  for (const [what, mutate] of cases) {
    const e = structuredClone(good) as any;
    mutate(e);
    await rejects(applyEvent(g.state, e), "bad_shape").catch((err) => {
      throw new Error(`${what}: ${err.message}`);
    });
  }
  // other bodies are strict too
  const bodies: Array<[string, any]> = [
    ["delegate", { key: await pubOf(randomSeed()), label: "x", expires: new Date(Date.now() + DAY_MS).toISOString(), member: "m1" }],
    ["revoke", { key: await pubOf(ben.seed), why: "x" }],
    ["void", { seq: 1, reason: "x", by: "m1" }],
    ["void", { seq: "1", reason: "x" }],
    ["assumption", { text: "x", together: [["m2", "m3"]], note: "x" }],
    ["assumption", { text: "x", together: [[2, 3]] }],
    ["assumption", { text: "x", together: ["m2"] }],
    ["remove_member", { member: "m2", reason: "x" }],
    ["invite", { member: "m4", name: "Ben2", invite_key: await pubOf(randomSeed()), admin: 1 }],
    ["cash", { ...atm(), fee: 1 }],
    ["payment", { ...payBack(), to: undefined, at: "m1" }],
  ];
  for (const [type, body] of bodies) {
    const u = { ...g.next("m1", "expense", dinner()), type, body } as UnsignedEvent;
    await rejects(applyEvent(g.state, await signEventWithSeed(u, ana.seed)), "bad_shape").catch((err) => {
      throw new Error(`${type} ${JSON.stringify(body)}: ${err.message}`);
    });
  }
  // nothing above was appended
  assert.equal(g.state.head.seq, 5);
});

test("signatures: tampering, the wrong actor's session, expiry, revocation", async () => {
  const { g, ana, ben } = await trio();
  // tampered after signing
  const e = await signEventWithSeed(g.next("m1", "expense", dinner()), ana.seed);
  await rejects(applyEvent(g.state, { ...e, body: { ...e.body, desc: "Dinner (cheaper)" } } as SignedEvent), "bad_sig");
  const sigBytes = unb64((e.sig as any).sig);
  sigBytes[0]! ^= 1;
  await rejects(applyEvent(g.state, { ...e, sig: { ...e.sig, sig: b64(sigBytes) } } as SignedEvent), "bad_sig");
  // Ben's session key used for an event by Ana
  await rejects(trySeed(g, g.next("m1", "expense", dinner()), ben.seed), "not_authorised", /not a session of m1/);
  // a key nobody was granted
  await rejects(trySeed(g, g.next("m1", "expense", dinner()), randomSeed()), "not_authorised");
  // an invite key is not a session key
  const { inviteSeed } = await g.invite("Cy2");
  await rejects(trySeed(g, g.next("m1", "expense", dinner()), inviteSeed), "not_authorised");

  // revoked
  const seed2 = await g.delegate(ben, { label: "laptop" });
  await g.payment({ id: "m2", seed: seed2 }, payBack());
  await g.revoke(ben, await pubOf(seed2));
  await rejects(trySeed(g, g.next("m2", "payment", payBack()), seed2), "not_authorised", /revoked/);

  // expiry: event.ts >= expires is refused; one ms before is fine
  const seed3 = await g.delegate(ben, { expiresInMs: 60_000 });
  const expires = g.state.sessions.at(-1)!.expires;
  await rejects(trySeed(g, g.next("m2", "payment", payBack(), expires), seed3), "not_authorised", /expired/);
  await rejects(trySeed(g, g.next("m2", "payment", payBack(), new Date(Date.parse(expires) + DAY_MS).toISOString()), seed3), "not_authorised");
  await g.append(await signEventWithSeed(g.next("m2", "payment", payBack(), new Date(Date.parse(expires) - 1).toISOString()), seed3));
});

test("ed25519 is refused on genesis, join and delegate", async () => {
  const { g, ben } = await trio();
  const pk = await makePasskey();
  await rejects(applyEvent(null, await signEventWithSeed(genesisOf(pk), randomSeed())), "not_authorised", /passkey/);
  await rejects(trySeed(g, g.next("m2", "delegate", { key: await pubOf(randomSeed()), label: "x", expires: new Date(Date.now() + DAY_MS).toISOString() }), ben.seed), "not_authorised", /passkey/);
  const { member, inviteSeed } = await g.invite("Cy2");
  const p = await makePasskey();
  const body = { member, passkey: { cred: p.cred, spki: p.spki }, invite_sig: b64(await ed25519Sign(inviteSeed, joinMessage(g.group, member, await pkhOf(p.spki)))) };
  await rejects(trySeed(g, g.next(member, "join", body), inviteSeed), "not_authorised", /passkey/);
});

test("webauthn: another origin, rp_id, challenge, credential; flags and type", async () => {
  const { g, ana, ben } = await trio();
  const u = g.next("m1", "expense", dinner());
  const ch = await webauthnChallenge(u);
  const withSig = (sig: SigWebAuthn) => applyEvent(g.state, { ...u, sig } as SignedEvent);
  await rejects(withSig(await assertWebAuthn(ch, ana.passkey, "https://evil.example", "localhost")), "bad_sig");
  await rejects(withSig(await assertWebAuthn(ch, ana.passkey, "http://localhost:5174", "localhost")), "bad_sig");
  await rejects(withSig(await assertWebAuthn(ch, ana.passkey, ORIGIN, "evil.example")), "bad_sig");
  const other = await webauthnChallenge({ ...u, body: dinner({ desc: "Lunch" }) } as UnsignedEvent);
  await rejects(withSig(await assertWebAuthn(other, ana.passkey, ORIGIN, "localhost")), "bad_sig");
  await rejects(withSig(await assertWebAuthn(ch, ana.passkey, ORIGIN, "localhost", { type: "webauthn.create" })), "bad_sig");
  await rejects(withSig(await assertWebAuthn(ch, ana.passkey, ORIGIN, "localhost", { flags: 0x04 })), "bad_sig");
  await rejects(withSig(await assertWebAuthn(ch, ana.passkey, ORIGIN, "localhost", { crossOrigin: true })), "bad_sig");
  // Ben's passkey for Ana's event
  await rejects(withSig(await assertWebAuthn(ch, ben.passkey, ORIGIN, "localhost")), "not_authorised", /passkey/);
  // Ben's key behind Ana's credential id
  await rejects(withSig({ ...(await assertWebAuthn(ch, ben.passkey, ORIGIN, "localhost")), cred: ana.passkey.cred }), "bad_sig");
  // the right one passes
  await g.append(await signWebAuthn(u, ana.passkey, ORIGIN, "localhost"));
  // genesis: checked against its own body's origin and rp_id
  const pk = await makePasskey();
  const gen = genesisOf(pk);
  await rejects(applyEvent(null, await signWebAuthn(gen, pk, "https://evil.example", "localhost")), "bad_sig");
  await rejects(applyEvent(null, await signWebAuthn(gen, pk, ORIGIN, "evil.example")), "bad_sig");
  const pk2 = await makePasskey();
  await rejects(applyEvent(null, await signWebAuthn(gen, pk2, ORIGIN, "localhost")), "not_authorised");
  await rejects(applyEvent(null, await signWebAuthn(gen, { ...pk2, cred: pk.cred }, ORIGIN, "localhost")), "bad_sig");
  const s = await applyEvent(null, await signWebAuthn(gen, pk, ORIGIN, "localhost"));
  assert.equal(s.head.seq, 1);
});

test("genesis rules", async () => {
  const pk = await makePasskey();
  const tryGen = async (over: Record<string, unknown>, body: Record<string, unknown> = {}, origin = ORIGIN, rpId = "localhost") =>
    applyEvent(null, await signWebAuthn(genesisOf(pk, over, body), pk, origin, rpId));
  await rejects(tryGen({ seq: 2 }), "bad_seq");
  await rejects(tryGen({ prev: "abc" }), "bad_prev");
  await rejects(tryGen({ actor: "m2" }), "not_authorised");
  await rejects(tryGen({ group: "short" }), "bad_shape", /group/);
  await rejects(tryGen({ group: "has a space in it ok" }), "bad_shape", /group/);
  await rejects(tryGen({}, { origin: "http://localhost:5173/app" }), "bad_shape", /origin/);
  await rejects(tryGen({}, { origin: "http://localhost:5173/" }), "bad_shape", /origin/);
  await rejects(tryGen({}, { origin: "http://chit.example", rp_id: "chit.example" }, "http://chit.example", "chit.example"), "bad_shape", /https/);
  await rejects(tryGen({}, { origin: "https://chit.example", rp_id: "example" }, "https://chit.example", "example"), "bad_shape", /rp_id/);
  await rejects(tryGen({}, { origin: "https://CHIT.example", rp_id: "chit.example" }), "bad_shape", /origin/);
  await rejects(tryGen({}, { name: "" }), "bad_shape");
  await rejects(tryGen({}, { name: "x".repeat(81) }), "bad_shape");
  await rejects(tryGen({}, { admin_name: "  " }), "bad_shape");
  await rejects(tryGen({}, { view_hash: "abc" }), "bad_shape");
  await rejects(tryGen({}, { passkey: { cred: pk.cred, spki: pk.spki, extra: 1 } }), "bad_shape");
  const ts = new Date().toISOString();
  const grant = async (ms: number) => ({ key: await pubOf(randomSeed()), label: "Claude connector", expires: new Date(Date.parse(ts) + ms).toISOString() });
  await rejects(tryGen({ ts }, { session: await grant(0) }), "bad_time");
  await rejects(tryGen({ ts }, { session: await grant(401 * DAY_MS) }), "bad_time");
  const s = await tryGen({ ts }, { origin: "https://chit.example", rp_id: "chit.example", session: await grant(400 * DAY_MS) }, "https://chit.example", "chit.example");
  assert.equal(s.sessions.length, 1);
  assert.equal(s.origin, "https://chit.example");
});

// ---------------------------------------------------------------- members

test("invite: admin only, next id, unique name, unused key", async () => {
  const { g, ana, ben } = await trio();
  const inv = async (body: Record<string, unknown>, by: MemberCtx = ana) =>
    applyEvent(g.state, await g.signPasskey(g.next(by.id, "invite", { member: "m4", name: "Ana B", invite_key: await pubOf(randomSeed()), ...body } as any), by.passkey));
  await rejects(inv({}, ben), "not_authorised", /admin/);
  await rejects(inv({ member: "m5" }), "bad_shape", /m4/);
  await rejects(inv({ member: "m3" }), "duplicate", /already joined/); // an existing member: only a re-issue, before joining
  for (const name of ["Ben", "ben", "BEN", "cy"]) await rejects(inv({ name }), "duplicate", /already a member/);
  for (const name of [" ben ", "Ben ", " "]) await rejects(inv({ name }), "bad_shape", /space/);
  await rejects(inv({ name: "m7" }), "bad_shape", /member id/);
  await rejects(inv({ name: "M7" }), "bad_shape", /member id/);
  await rejects(inv({ name: "   " }), "bad_shape");
  await rejects(inv({ name: "Ben\u0000" }), "bad_shape");
  // invisible and bidi characters: "Ben" with a zero-width space would look like Ben (this was allowed before)
  for (const name of ["Be\u200bn", "Ben\u200d", "\u202eneB", "Ben\u2066", "Ben\ufe0f", "\u3164", "Ben\udb40\udc20"]) {
    await rejects(inv({ name }), "bad_shape", /invisible|control/);
  }
  await rejects(inv({ invite_key: await pubOf(ana.seed) }), "duplicate");
  await rejects(inv({ invite_key: g.state.invites[0]!.invite_key }), "duplicate");
  // a removed member's name is free again; findMember then means the current one
  await g.removeMember("m2");
  const { member } = await g.invite("Ben");
  assert.equal(member, "m4");
  assert.equal(findMember(g.state, " ben ").id, "m4"); // the query's ASCII spaces are ignored
  assert.equal(findMember(g.state, "BEN").id, "m4");
  assert.equal(findMember(g.state, "m2").id, "m2");
  assert.equal(findMember(g.state, "M3").id, "m3");
  assert.equal(findMember(g.state, "CY").id, "m3");
  assert.throws(() => findMember(g.state, "Eli"), (err: unknown) => err instanceof ChainError && err.code === "unknown_member");
  assert.throws(() => findMember(g.state, "m9"), (err: unknown) => err instanceof ChainError && err.code === "unknown_member");
  // only ASCII letters fold, the same way in every engine: "Émile" and "émile" are two names (toLowerCase would
  // merge them), while "ÉMILE" is the same name as "Émile" (only M, I, L, E fold)
  await g.invite("Émile"); // m5
  await g.invite("émile"); // m6
  assert.equal(findMember(g.state, "ÉMILE").id, "m5");
  assert.equal(findMember(g.state, "émILE").id, "m6");
  await rejects(inv({ member: "m7", name: "ÉmILE" }), "duplicate", /already a member/);
});

test("join: bad invite_sig, reused invite, passkey reuse, wrong actor or signer", async () => {
  const g = await makeGroup();
  guardPurity(g);
  const ben = await g.addMember("Ben");
  const { member, inviteSeed } = await g.invite("Cy");
  const pk = await makePasskey();
  const joinWith = async (o: { seed?: Uint8Array; pkh?: string; passkey?: TestPasskey; actor?: string; signer?: TestPasskey; group?: string } = {}) => {
    const p = o.passkey ?? pk;
    const body = {
      member,
      passkey: { cred: p.cred, spki: p.spki },
      invite_sig: b64(await ed25519Sign(o.seed ?? inviteSeed, joinMessage(o.group ?? g.group, member, o.pkh ?? (await pkhOf(p.spki))))),
    };
    return applyEvent(g.state, await g.signPasskey(g.next(o.actor ?? member, "join", body), o.signer ?? p));
  };
  await rejects(joinWith({ seed: randomSeed() }), "bad_sig", /invite_sig/);
  await rejects(joinWith({ pkh: await pkhOf(ben.passkey.spki) }), "bad_sig", /invite_sig/);
  await rejects(joinWith({ group: randomId() }), "bad_sig", /invite_sig/);
  await rejects(joinWith({ passkey: ben.passkey }), "duplicate", /passkey/);
  await rejects(joinWith({ passkey: { ...ben.passkey, cred: b64(randomSeed()) } }), "duplicate", /passkey/);
  await rejects(joinWith({ passkey: { ...(await makePasskey()), cred: ben.passkey.cred } }), "duplicate", /passkey/);
  await rejects(joinWith({ actor: "m2" }), "not_authorised");
  await rejects(joinWith({ signer: ben.passkey }), "not_authorised");
  // m1 and m2 have no unused invite (and have joined)
  const m1 = await g.signPasskey(g.next("m1", "join", { member: "m1", passkey: { cred: pk.cred, spki: pk.spki }, invite_sig: b64(new Uint8Array(64)) }), pk);
  await rejects(applyEvent(g.state, m1), "duplicate");
  // the good join; then the same invite once more
  const cy = await g.join(member, inviteSeed, { passkey: pk });
  assert.equal(cy.id, "m3");
  await rejects(joinWith({ passkey: await makePasskey() }), "duplicate");
  // a join with an invite seed made for someone else
  const g2 = await makeGroup();
  const a = await g2.invite("Ben");
  const b = await g2.invite("Cy");
  await rejects(g2.join(b.member, a.inviteSeed), "bad_sig");
  await g2.join(b.member, b.inviteSeed);
  // a session key in a join must be new
  const p3 = await makePasskey();
  const body = {
    member: a.member,
    passkey: { cred: p3.cred, spki: p3.spki },
    invite_sig: b64(await ed25519Sign(a.inviteSeed, joinMessage(g2.group, a.member, await pkhOf(p3.spki)))),
    session: { key: await pubOf(g2.admin.seed), label: "x", expires: new Date(Date.now() + DAY_MS).toISOString() },
  };
  await rejects(applyEvent(g2.state, await g2.signPasskey(g2.next(a.member, "join", body), p3)), "duplicate");
});

test("join for a removed member; invited-not-joined members cannot sign", async () => {
  const g = await makeGroup();
  guardPurity(g);
  await g.addMember("Ben");
  const { member, inviteSeed } = await g.invite("Cy");
  // not joined yet: cannot act (whatever key)
  await rejects(trySeed(g, g.next(member, "payment", payBack({ from: "m3" })), g.admin.seed), "not_authorised", /not joined/);
  // but may be named in entries
  await g.expense(g.admin, dinner());
  await g.removeMember(member);
  assert.equal(g.state.invites.find((i) => i.member === member)!.used_seq, g.state.head.seq);
  await rejects(g.join(member, inviteSeed), "not_authorised", /removed/);
});

test("delegate and revoke", async () => {
  const { g, ana, ben, cy } = await trio();
  const deleg = async (body: Record<string, unknown>, by: MemberCtx = ben) => {
    const ts = g.tick();
    const full = { key: await pubOf(randomSeed()), label: "laptop", expires: new Date(Date.parse(ts) + DAY_MS).toISOString(), ...body };
    return applyEvent(g.state, await g.signPasskey(g.next(by.id, "delegate", full as any, ts), by.passkey));
  };
  await rejects(deleg({ key: await pubOf(ana.seed) }), "duplicate");
  await rejects(deleg({ key: await pubOf(ben.seed) }), "duplicate");
  await rejects(deleg({ key: g.state.invites[0]!.invite_key }), "duplicate");
  await rejects(deleg({ label: "" }), "bad_shape");
  await rejects(deleg({ expires: "2020-01-01T00:00:00.000Z" }), "bad_time");
  await rejects(deleg({ expires: new Date(Date.now() + 401 * DAY_MS).toISOString() }), "bad_time");
  // Ben's passkey cannot delegate for Cy
  const ts = g.tick();
  const body = { key: await pubOf(randomSeed()), label: "x", expires: new Date(Date.parse(ts) + DAY_MS).toISOString() };
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m3", "delegate", body, ts), ben.passkey)), "not_authorised");

  // revoke: the owner or the admin; not someone else; only live sessions
  const benKey = await pubOf(ben.seed);
  await rejects(trySeed(g, g.next("m3", "revoke", { key: benKey }), cy.seed), "not_authorised", /owner or the admin/);
  await rejects(trySeed(g, g.next("m3", "revoke", { key: await pubOf(randomSeed()) }), cy.seed), "bad_target");
  await rejects(trySeed(g, g.next("m3", "revoke", { key: g.state.invites[0]!.invite_key }), cy.seed), "bad_target");
  await g.revoke(ana, benKey);
  await rejects(g.revoke(ana, benKey), "bad_target", /already revoked/);
  assert.equal(activeSession(g.state, benKey, g.tick()), null);
  // a revoked session cannot revoke or sign anything
  await rejects(trySeed(g, g.next("m2", "revoke", { key: benKey }), ben.seed), "not_authorised");
  // Cy revokes her own with that very key
  await g.revoke(cy, await pubOf(cy.seed));
});

test("activeSession", async () => {
  const { g, ben, cy } = await trio();
  const key = await pubOf(ben.seed);
  const s = activeSession(g.state, key, g.tick());
  assert.equal(s?.member, "m2");
  assert.equal(activeSession(g.state, key, s!.expires), null);
  assert.equal(activeSession(g.state, key, new Date(Date.parse(s!.expires) - 1).toISOString())?.key, key);
  assert.equal(activeSession(g.state, await pubOf(randomSeed()), g.tick()), null);
  assert.equal(activeSession(g.state, g.state.invites[0]!.invite_key, g.tick()), null);
  await g.removeMember("m3");
  assert.equal(activeSession(g.state, await pubOf(cy.seed), g.tick()), null);
});

test("remove_member: admin only, never m1, not twice; removed members cannot sign", async () => {
  const { g, ana, ben, cy } = await trio();
  const rm = async (member: string, by: MemberCtx = ana) => applyEvent(g.state, await g.signPasskey(g.next(by.id, "remove_member", { member }), by.passkey));
  await rejects(rm("m1"), "not_authorised", /m1/);
  await rejects(rm("m3", ben), "not_authorised", /admin/);
  await rejects(rm("m9"), "unknown_member");
  const cySeed2 = await g.delegate(cy);
  await g.removeMember("m3");
  assert.ok(g.state.sessions.filter((s) => s.member === "m3").every((s) => s.revoked_seq === g.state.head.seq));
  await rejects(g.removeMember("m3"), "bad_target", /already removed/);
  // Cy signs: with her sessions, or her passkey
  await rejects(trySeed(g, g.next("m3", "payment", payBack({ from: "m3" })), cySeed2), "not_authorised", /removed/);
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m3", "payment", payBack({ from: "m3" })), cy.passkey)), "not_authorised", /removed/);
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m3", "delegate", { key: await pubOf(randomSeed()), label: "x", expires: new Date(Date.now() + DAY_MS).toISOString() }), cy.passkey)), "not_authorised");
  // unknown actor
  await rejects(trySeed(g, g.next("m9", "payment", payBack()), ana.seed), "unknown_member");
});

test("remove_member drops the member from state.together", async () => {
  const { g, ana } = await trio();
  await g.assumption(ana, { text: "Ana, Ben and Cy share one card", together: [["m1", "m2", "m3"]] });
  await g.removeMember("m3");
  assert.deepEqual(g.state.together, [["m1", "m2"]]);
  await g.assumption(ana, { text: "Ana and Ben settle as one", together: [["m2", "m1"]] });
  assert.deepEqual(g.state.together, [["m2", "m1"]]);
  await g.removeMember("m2");
  assert.deepEqual(g.state.together, []);
  // the assumption records keep what was said
  assert.deepEqual(g.state.assumptions[0]!.together, [["m1", "m2", "m3"]]);
});

// ---------------------------------------------------------------- entries

test("void: live entries and cash only, reason 1..300", async () => {
  const { g, ana, cy } = await trio();
  await g.expense(ana, dinner()); // 6
  await g.assumption(ana, { text: "tips split equally" }); // 7
  await g.cash(ana, atm()); // 8
  const v = (seq: number, reason = "wrong") => trySeed(g, g.next("m3", "void", { seq, reason }), cy.seed);
  for (const seq of [1, 2, 3, 7, 99]) await rejects(v(seq), "bad_target");
  await rejects(v(6, ""), "bad_shape");
  await rejects(v(6, "x".repeat(301)), "bad_shape");
  await rejects(v(0), "bad_shape");
  await g.voidEntry(cy, 6);
  await rejects(g.voidEntry(cy, 6), "bad_target", /already voided/);
  await g.voidEntry(cy, 8);
  await rejects(g.voidEntry(ana, 8), "bad_target", /already voided/);
  // the void event itself is not an entry
  await rejects(v(g.state.head.seq), "bad_target");
});

test("replaces: live target of the same kind only", async () => {
  const { g, ana } = await trio();
  await g.expense(ana, dinner()); // 6
  await g.payment(ana, payBack({ from: "m1", to: "m2" })); // 7
  await g.cash(ana, atm()); // 8
  await g.assumption(ana, { text: "x" }); // 9
  const ex = (replaces: number) => trySeed(g, g.next("m1", "expense", dinner({ replaces })), ana.seed);
  const pay = (replaces: number) => trySeed(g, g.next("m1", "payment", payBack({ from: "m1", to: "m2", replaces })), ana.seed);
  const cash = (replaces: number) => trySeed(g, g.next("m1", "cash", atm({ replaces })), ana.seed);
  await rejects(ex(7), "bad_target");
  await rejects(ex(8), "bad_target");
  await rejects(ex(9), "bad_target");
  await rejects(ex(2), "bad_target");
  await rejects(pay(6), "bad_target");
  await rejects(pay(8), "bad_target");
  await rejects(cash(6), "bad_target");
  await rejects(cash(7), "bad_target");
  await rejects(cash(99), "bad_target");
  await g.expense(ana, dinner({ replaces: 6 })); // 10
  await rejects(ex(6), "bad_target", /already voided/);
  await g.voidEntry(ana, 7);
  await rejects(pay(7), "bad_target", /already voided/);
  await g.cash(ana, atm({ replaces: 8 }));
  await rejects(cash(8), "bad_target", /already voided/);
});

test("entries name only current members", async () => {
  const { g, ana } = await trio();
  const ex = (b: ExpenseBody) => trySeed(g, g.next("m1", "expense", b), ana.seed);
  await rejects(ex(dinner({ paid: [{ m: "m9", amt: 3_000_000 }] })), "unknown_member");
  await rejects(ex(dinner({ owed: [{ m: "m1", amt: 1_500_000 }, { m: "m9", amt: 1_500_000 }] })), "unknown_member");
  const items = [{ label: "steak", amt: 3_000_000, for: ["m1", "m9"] }];
  await rejects(ex(dinner({ items, owed: [{ m: "m1", amt: 1_500_000 }, { m: "m9", amt: 1_500_000 }] })), "unknown_member");
  await rejects(trySeed(g, g.next("m1", "payment", payBack({ to: "m9" })), ana.seed), "unknown_member");
  await rejects(trySeed(g, g.next("m1", "payment", payBack({ from: "m9" })), ana.seed), "unknown_member");
  await rejects(trySeed(g, g.next("m1", "cash", atm({ member: "m9" })), ana.seed), "unknown_member");
  // money rules surface as bad_money
  await rejects(ex(dinner({ total: 2_999_999 })), "bad_money");
  // invited, not joined: fine
  await g.invite("Ben2");
  await g.expense(ana, dinner({ owed: [{ m: "m1", amt: 1_500_000 }, { m: "m4", amt: 1_500_000 }] }));
  await g.removeMember("m3");
  await rejects(ex(dinner()), "unknown_member", /removed/);
  await rejects(ex(dinner({ paid: [{ m: "m3", amt: 3_000_000 }], owed: [{ m: "m1", amt: 3_000_000 }] })), "unknown_member", /removed/);
  await rejects(ex(dinner({ items: [{ label: "wine", amt: 3_000_000, for: ["m2", "m3"] }], owed: [{ m: "m2", amt: 1_500_000 }, { m: "m3", amt: 1_500_000 }] })), "unknown_member");
  await rejects(trySeed(g, g.next("m1", "cash", atm({ member: "m3" })), ana.seed), "unknown_member");
  // a payment needs its people to exist only: settling up with a removed member works (see the next test)
  await rejects(trySeed(g, g.next("m1", "payment", payBack({ from: "m3", to: "m9" })), ana.seed), "unknown_member");
});

test("a removed member can still be settled with, and old entries naming them amended", async () => {
  const { g, ana, ben } = await trio();
  const dinnerSeq = (await g.expense(ana, dinner())).seq; // Ana pays for Ana, Ben and Cy
  await g.removeMember("m3"); // Cy leaves
  // Cy (removed, cannot sign) pays Ana back: Ana logs it
  await g.payment(ana, payBack({ from: "m3", to: "m1" }));
  assert.deepEqual(g.state.entries.at(-1)!.body, payBack({ from: "m3", to: "m1" }));
  // and the other way round, and a correction of that payment
  const refund = await g.payment(ben, payBack({ from: "m1", to: "m3", amount: 1_000 }));
  await g.payment(ben, payBack({ from: "m1", to: "m3", amount: 2_000, replaces: refund.seq }));
  // amending the old dinner keeps Cy's share
  const amended = dinner({ total: 3_300_000, paid: [{ m: "m1", amt: 3_300_000 }], owed: [{ m: "m1", amt: 1_100_000 }, { m: "m2", amt: 1_100_000 }, { m: "m3", amt: 1_100_000 }], replaces: dinnerSeq });
  const fixed = await g.expense(ana, amended);
  // an amendment of the amendment, with Cy in an item, still works
  const items = [{ label: "steak", amt: 3_300_000, for: ["m1", "m2", "m3"] }];
  await g.expense(ana, dinner({ ...amended, items, replaces: fixed.seq }));
  // a brand-new dinner naming Cy does not; nor an amendment that brings Cy into an entry that did not name her
  await rejects(trySeed(g, g.next("m1", "expense", dinner()), ana.seed), "unknown_member", /removed/);
  const lunch = await g.expense(ana, dinner({ desc: "Lunch", owed: [{ m: "m1", amt: 1_500_000 }, { m: "m2", amt: 1_500_000 }] }));
  await rejects(trySeed(g, g.next("m1", "expense", dinner({ desc: "Lunch", replaces: lunch.seq })), ana.seed), "unknown_member", /removed/);
  // the payments count in the balances
  assert.deepEqual(await foldAll(g.events), g.state);
});

test("fx.lots: cash events in the entry's currency only", async () => {
  const { g, ana } = await trio();
  await g.cash(ana, atm()); // 6, ARS
  await g.cash(ana, atm({ currency: "USD", amount: 50_000, cost_currency: "EUR", cost: 46_000 })); // 7, USD
  await g.expense(ana, dinner()); // 8
  const fx = (lots: Array<{ seq: number; amt: number }>) => [{ to: "EUR", rate: "0.0004", source: "cash", lots }];
  const ex = (lots: Array<{ seq: number; amt: number }>) => trySeed(g, g.next("m1", "expense", dinner({ fx: fx(lots) })), ana.seed);
  await rejects(ex([{ seq: 8, amt: 1_000 }]), "bad_target", /not a cash event/);
  await rejects(ex([{ seq: 2, amt: 1_000 }]), "bad_target");
  await rejects(ex([{ seq: 99, amt: 1_000 }]), "bad_target");
  await rejects(ex([{ seq: 7, amt: 1_000 }]), "bad_target", /USD/);
  await rejects(ex([{ seq: 6, amt: 1_000 }, { seq: 6, amt: 1_000 }]), "bad_money");
  await rejects(ex([{ seq: 6, amt: 0 }]), "bad_money");
  await rejects(trySeed(g, g.next("m1", "payment", payBack({ fx: fx([{ seq: 7, amt: 1_000 }]) })), ana.seed), "bad_target");
  // a voided lot is still a valid reference; overdrawing is allowed
  await g.voidEntry(ana, 6);
  await g.expense(ana, dinner({ fx: fx([{ seq: 6, amt: 3_000_000 }]) }));
  await g.payment(ana, payBack({ fx: [{ to: "EUR", rate: "0.0004", source: "cash", lots: [{ seq: 6, amt: 1_000_000 }] }] }));
});

test("assumption: parties of 2+ current members, each in one party at most", async () => {
  const { g, ana } = await trio();
  const as = (together: string[][], text = "parties") => trySeed(g, g.next("m1", "assumption", { text, together }), ana.seed);
  await rejects(as([["m2"]]), "bad_shape", /2 or more/);
  await rejects(as([[]]), "bad_shape");
  await rejects(as([["m2", "m2"]]), "duplicate");
  await rejects(as([["m1", "m2"], ["m2", "m3"]]), "duplicate");
  await rejects(as([["m2", "m9"]]), "unknown_member");
  await rejects(as([["m2", "m3"]], ""), "bad_shape");
  await rejects(as([["m2", "m3"]], "x".repeat(1001)), "bad_shape");
  await rejects(as([["m2", "m3"]], "Ben and Cy\u202e settle"), "bad_shape");
  await g.assumption(ana, { text: "x".repeat(1000) }); // the group's general signed note: up to 1000 characters
  await g.assumption(ana, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  assert.deepEqual(g.state.together, [["m2", "m3"]]);
  await g.assumption(ana, { text: "back to per person", together: [] });
  assert.deepEqual(g.state.together, []);
  await g.removeMember("m3");
  await rejects(as([["m2", "m3"]]), "unknown_member", /removed/);
});

test("imported: an expense and a payment carrying it fold fine", async () => {
  const { g, ana, ben } = await trio();
  await g.expense(ana, dinner({ imported: "Splitwise export, row 14" }));
  assert.equal((g.state.entries.at(-1)!.body as ExpenseBody).imported, "Splitwise export, row 14");
  await g.payment(ben, payBack({ imported: "Splitwise export, row 15" }));
  assert.equal((g.state.entries.at(-1)!.body as PaymentBody).imported, "Splitwise export, row 15");
  assert.deepEqual(await foldAll(g.events), g.state);
});

test("said_by: an optional label on expenses, payments, cash and notes; balances and older hashes never move", async () => {
  const { g, ana, ben, cy } = await trio();
  // Cy says it through Ben's link: Ben signs, the body says Cy
  const plain = dinner({ paid: [{ m: "m3", amt: 3_000_000 }] });
  const said = { ...plain, said_by: "m3" };
  const u = g.next("m2", "expense", said);
  // the label is part of what is signed, and an event without it hashes exactly as before (no said_by key at all)
  const withLabel = await signEventWithSeed(u, ben.seed);
  const withoutLabel = await signEventWithSeed({ ...u, body: plain } as UnsignedEvent, ben.seed);
  assert.ok(canonical(withLabel).includes('"said_by":"m3"'));
  assert.ok(!canonical(withoutLabel).includes("said_by"));
  assert.notEqual(await eventHash(withLabel), await eventHash(withoutLabel));
  const a = await applyEvent(g.state, withLabel);
  const b = await applyEvent(g.state, withoutLabel);
  // the fold ignores it for money: the same balances either way
  const { balances } = await import("../src/core/ledger.ts");
  assert.deepEqual(balances(a), balances(b));
  assert.equal((a.entries.at(-1)!.body as ExpenseBody).said_by, "m3");
  await g.append(withLabel);
  await g.payment(ben, payBack({ from: "m3", said_by: "m3" }));
  await g.cash(ben, atm({ member: "m3", said_by: "m3" }));
  await g.assumption(ben, { text: "Cy pays her own taxis", said_by: "m3" });
  assert.equal(g.state.assumptions.at(-1)!.said_by, "m3");
  // a note without it folds to a record without the key (older notes fold to the same state)
  await g.assumption(ana, { text: "no label" });
  assert.ok(!("said_by" in g.state.assumptions.at(-1)!));
  assert.deepEqual(await foldAll(g.events), g.state);

  // refused: the actor itself (leave it out), someone not in the group, not a member id, a removed member
  await rejects(trySeed(g, g.next("m2", "expense", { ...plain, said_by: "m2" }), ben.seed), "bad_shape", /actor itself/);
  await rejects(trySeed(g, g.next("m2", "payment", payBack({ said_by: "m9" })), ben.seed), "unknown_member", /said_by/);
  await rejects(trySeed(g, g.next("m2", "cash", atm({ member: "m2", said_by: "Cy" })), ben.seed), "bad_shape");
  await rejects(trySeed(g, g.next("m2", "assumption", { text: "x", said_by: 3 } as never), ben.seed), "bad_shape");
  await rejects(trySeed(g, g.next("m2", "assumption", { text: "x", said_by: "m2" }), ben.seed), "bad_shape", /actor itself/);
  const dinnerSeq = g.state.entries[0]!.seq;
  await g.removeMember("m3");
  await rejects(trySeed(g, g.next("m2", "assumption", { text: "x", said_by: "m3" }), ben.seed), "unknown_member", /removed/);
  // a correction of an entry Cy said may keep her label after she left (as an old entry may still name her)
  await g.expense(ben, { ...dinner({ paid: [{ m: "m3", amt: 3_000_000 }], total: 3_000_000 }), replaces: dinnerSeq, said_by: "m3" });
  assert.equal((g.state.entries.at(-1)!.body as ExpenseBody).said_by, "m3");
  void cy;
});

test("main_currency: a note sets it, a newer one changes it, one without it keeps it; older hashes never move", async () => {
  const { g, ana, ben } = await trio();
  await g.expense(ana, dinner());
  // no note has set one: the key is absent (older logs fold to the same state)
  assert.ok(!("mainCurrency" in g.state));
  const balBefore = (await import("../src/core/ledger.ts")).balances(g.state);

  // the field is part of what is signed; a note without it hashes exactly as before (no main_currency key at all)
  const u = g.next("m2", "assumption", { text: "Main currency: CLP", main_currency: "CLP" });
  const withField = await signEventWithSeed(u, ben.seed);
  const without = await signEventWithSeed({ ...u, body: { text: "Main currency: CLP" } } as UnsignedEvent, ben.seed);
  assert.ok(canonical(withField).includes('"main_currency":"CLP"'));
  assert.ok(!canonical(without).includes("main_currency"));
  assert.notEqual(await eventHash(withField), await eventHash(without));
  const plainState = await applyEvent(g.state, without);
  assert.ok(!("mainCurrency" in plainState));
  assert.ok(!("main_currency" in plainState.assumptions.at(-1)!));

  await g.append(withField);
  assert.equal(g.state.mainCurrency, "CLP");
  assert.equal(g.state.assumptions.at(-1)!.main_currency, "CLP");
  // money never moves: it is how totals are shown, not what anyone owes
  assert.deepEqual((await import("../src/core/ledger.ts")).balances(g.state), balBefore);

  // any member may change it, in the open; a note without the field keeps it; parties and it are independent
  await g.assumption(ana, { text: "From now on totals in USD", main_currency: "USD" });
  assert.equal(g.state.mainCurrency, "USD");
  await g.assumption(ben, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  assert.equal(g.state.mainCurrency, "USD");
  assert.equal(g.state.together.length, 1);
  await g.assumption(ben, { text: "Back to pesos", main_currency: "ARS", said_by: "m3" });
  assert.equal(g.state.mainCurrency, "ARS");
  assert.equal(g.state.together.length, 1);
  assert.deepEqual(
    g.state.assumptions.filter((n) => n.main_currency).map((n) => [n.actor, n.main_currency]),
    [["m2", "CLP"], ["m1", "USD"], ["m2", "ARS"]],
  );
  assert.deepEqual(await foldAll(g.events), g.state);

  // notes cannot be voided (void targets an expense, payment or cash only): the newest note's choice stands
  const noteSeq = g.state.assumptions.at(-1)!.seq;
  await rejects(trySeed(g, g.next("m1", "void", { seq: noteSeq, reason: "x" }), ana.seed), "bad_target", /not an expense, payment or cash/);

  // refused: not a 3-letter upper-case code (the same rule as every entry's currency)
  for (const bad of ["clp", "CL", "CLPX", "C1P", 152, "", ["CLP"]]) {
    await rejects(trySeed(g, g.next("m2", "assumption", { text: "x", main_currency: bad } as never), ben.seed), "bad_shape", /main_currency/);
  }
  assert.equal(g.state.mainCurrency, "ARS");
});

test("main_currency in the genesis: a group born with its creator's currency; a note changes it; without it the genesis hashes as before", async () => {
  const g = await makeGroup({ mainCurrency: "USD" });
  assert.equal(g.state.mainCurrency, "USD");
  assert.equal((g.events[0]!.body as { main_currency?: string }).main_currency, "USD");
  const { mainCurrencyOf } = await import("../src/core/ledger.ts");
  // "set", by no note: the creator's choice in record #1
  assert.deepEqual(mainCurrencyOf(g.state), { currency: "USD", how: "set", note: null });
  // a note keeps it unless it carries its own; one that does changes it
  await g.assumption(g.admin, { text: "Ben arrives Friday" });
  assert.equal(g.state.mainCurrency, "USD");
  await g.assumption(g.admin, { text: "Totals in pesos from now on", main_currency: "ARS" });
  assert.equal(g.state.mainCurrency, "ARS");
  assert.equal(mainCurrencyOf(g.state)?.how, "set");
  assert.equal((mainCurrencyOf(g.state) as { note: { seq: number } | null }).note?.seq, g.state.head.seq);
  assert.deepEqual(await foldAll(g.events), g.state);

  // without it: no key in the body, none in the state, and the event hashes as it always did
  const plain = await makeGroup();
  const { sig: _sig, ...u } = plain.events[0]!;
  assert.ok(!("main_currency" in u.body));
  assert.ok(!("mainCurrency" in plain.state));
  const unsignedWith = { ...u, body: { ...u.body, main_currency: "EUR" } } as UnsignedEvent;
  // what the passkey signs: without the field, not a byte of it (the same bytes an older build signed); with it, signed
  assert.ok(!canonical(plain.events[0]!).includes("main_currency"));
  assert.ok(canonical(unsignedWith).includes('"main_currency":"EUR"'));
  assert.notEqual(await webauthnChallenge(unsignedWith), await webauthnChallenge(u as UnsignedEvent));
  const withField = await signWebAuthn(unsignedWith, plain.admin.passkey, plain.origin, plain.rpId);
  assert.equal((await applyEvent(null, withField)).mainCurrency, "EUR");
  assert.equal(await eventHash(plain.events[0]!), plain.state.head.hash);

  // refused: not a currency code
  for (const bad of ["usd", "US", "USDX", 840]) {
    const ev = await signWebAuthn({ ...u, body: { ...u.body, main_currency: bad } } as never, plain.admin.passkey, plain.origin, plain.rpId);
    await rejects(applyEvent(null, ev), "bad_shape", /main_currency/);
  }
});

// ---------------------------------------------------------------- purity

test("applyEvent never mutates its input state, and the state does not alias the event", async () => {
  const { g, ana, ben } = await trio();
  // every append in trio() and below runs on a deep-frozen state (guardPurity); exercise each type once more
  await g.expense(ana, dinner());
  await g.payment(ben, payBack());
  await g.cash(ana, atm());
  await g.expense(ana, dinner({ replaces: 6, fx: [{ to: "EUR", rate: "0.0004", source: "cash", lots: [{ seq: 8, amt: 1 }] }] }));
  await g.voidEntry(ana, 7);
  await g.assumption(ana, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  const seed = await g.delegate(ben);
  await g.revoke(ben, await pubOf(seed));
  await g.invite("Cy2");
  await g.removeMember("m3");
  // mutating an applied event afterwards does not reach the state
  const e = await signEventWithSeed(g.next("m1", "expense", dinner({ owed: [{ m: "m1", amt: 1_500_000 }, { m: "m2", amt: 1_500_000 }] })), ana.seed);
  const s = await applyEvent(deepFreeze(g.state), e);
  (e.body as ExpenseBody).desc = "changed";
  (e.body as ExpenseBody).owed[0]!.amt = 1;
  assert.equal((s.entries.at(-1)!.body as ExpenseBody).desc, "Dinner at La Cabrera");
  assert.equal((s.entries.at(-1)!.body as ExpenseBody).owed[0]!.amt, 1_500_000);
  // a frozen event is fine too
  const f = deepFreeze(await signEventWithSeed(g.next("m1", "expense", dinner({ owed: [{ m: "m1", amt: 1_500_000 }, { m: "m2", amt: 1_500_000 }] })), ana.seed));
  await g.append(f);
});

// ---------------------------------------------------------------- review fixes

/** The same P-256 key as `pk`, its SPKI re-encoded hybrid (0x06/0x07) or compressed (0x02/0x03), under a new cred. */
function reencoded(pk: TestPasskey, form: "hybrid" | "compressed"): TestPasskey {
  const spki = unb64(pk.spki);
  const odd = spki[90]! & 1;
  let out: Uint8Array;
  if (form === "hybrid") {
    out = spki.slice();
    out[26] = 0x06 | odd;
  } else {
    const prefix = [0x30, 0x39, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x22, 0x00];
    out = Uint8Array.of(...prefix, 0x02 | odd, ...spki.subarray(27, 59));
  }
  return { cred: b64(crypto.getRandomValues(new Uint8Array(16))), spki: b64(out), privateKey: pk.privateKey };
}

test("passkey spki: only the 91-byte uncompressed P-256 form, in genesis and join (one key, one pkh)", async () => {
  const pk = await makePasskey();
  for (const form of ["hybrid", "compressed"] as const) {
    const other = reencoded(pk, form);
    await rejects(applyEvent(null, await signWebAuthn(genesisOf(other), other, ORIGIN, "localhost")), "bad_shape", /uncompressed P-256/);
  }
  await rejects(applyEvent(null, await signWebAuthn(genesisOf(pk, {}, { passkey: { cred: pk.cred, spki: b64(unb64(pk.spki).subarray(0, 90)) } }), pk, ORIGIN, "localhost")), "bad_shape");
  // Ben's own key re-encoded under a new credential id would have had a new pkh and slipped past "this passkey
  // already belongs to a member" (signed by Ben's real private key, so everything else checks out)
  const { g, ben } = await trio();
  const { member, inviteSeed } = await g.invite("Eli");
  for (const form of ["hybrid", "compressed"] as const) {
    const sneaky = reencoded(ben.passkey, form);
    assert.notEqual(await pkhOf(sneaky.spki), await pkhOf(ben.passkey.spki));
    const body = { member, passkey: { cred: sneaky.cred, spki: sneaky.spki }, invite_sig: b64(await ed25519Sign(inviteSeed, joinMessage(g.group, member, await pkhOf(sneaky.spki)))) };
    await rejects(applyEvent(g.state, await g.signPasskey(g.next(member, "join", body), sneaky)), "bad_shape", /uncompressed P-256/);
  }
});

test("size and length: canonical event at most 16384 characters; seq at most 50000", async () => {
  const { g, ana } = await trio();
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `${i} `.padEnd(199, "x") + "y", amt: 30_000, for: ["m1"] }));
  const big = (n: number) => dinner({ items: items(n), owed: [{ m: "m1", amt: 30_000 * n }], total: 30_000 * n, paid: [{ m: "m1", amt: 30_000 * n }] });
  await rejects(trySeed(g, g.next("m1", "expense", big(100)), ana.seed), "bad_shape", /too large/); // ~23,700 characters
  const ok = await signEventWithSeed(g.next("m1", "expense", big(60)), ana.seed);
  assert.ok(canonical(ok).length > 14_000 && canonical(ok).length <= 16_384);
  await g.append(ok);
  // the group is full at seq 50000 (shown on a state whose head claims it)
  const at = (seq: number): State => ({ ...g.state, head: { ...g.state.head, seq } });
  const u = (seq: number) => ({ ...g.next("m1", "assumption", { text: "x" }), seq });
  assert.equal((await applyEvent(at(49_999), await signEventWithSeed(u(50_000), ana.seed))).head.seq, 50_000);
  await rejects(applyEvent(at(50_000), await signEventWithSeed(u(50_001), ana.seed)), "bad_seq", /full/);
});

test("webauthn in the fold: a high-S signature is refused, its low-S twin accepted", async () => {
  const { g, ana } = await trio();
  const u = g.next("m1", "expense", dinner());
  const ch = await webauthnChallenge(u);
  const high = await assertWebAuthn(ch, ana.passkey, ORIGIN, "localhost", { highS: true });
  await rejects(applyEvent(g.state, { ...u, sig: high } as SignedEvent), "bad_sig");
  await g.append(await signWebAuthn(u, ana.passkey, ORIGIN, "localhost"));
});

test("free text in events: names, session labels, reasons, notes refuse invisible and bidi characters", async () => {
  const { g, ana, ben } = await trio();
  const exp = (over: Partial<ExpenseBody>) => trySeed(g, g.next("m1", "expense", dinner(over)), ana.seed);
  await rejects(exp({ desc: "Dinner\u202e" }), "bad_shape", /desc/);
  await rejects(exp({ note: "\u200bsecret" }), "bad_shape", /note/);
  await rejects(exp({ desc: "Dinner " }), "bad_shape", /space/);
  await rejects(trySeed(g, g.next("m1", "void", { seq: 1, reason: "wrong\u2066" }), ana.seed), "bad_shape", /reason/);
  const grant = { key: await pubOf(randomSeed()), label: "Claude\u200d", expires: new Date(Date.now() + DAY_MS).toISOString() };
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m2", "delegate", grant), ben.passkey)), "bad_shape", /label/);
  const pk = await makePasskey();
  await rejects(applyEvent(null, await signWebAuthn(genesisOf(pk, {}, { name: "Pata\u00adgonia" }), pk, ORIGIN, "localhost")), "bad_shape", /name/);
  await rejects(applyEvent(null, await signWebAuthn(genesisOf(pk, {}, { admin_name: "Ana\ufeff" }), pk, ORIGIN, "localhost")), "bad_shape", /admin_name/);
  // ordinary non-ASCII text is fine
  await g.expense(ana, dinner({ desc: "Cena en Ñandú, 東京 style 😀", note: "propina incluida" }));
});

test("cash: a correction keeps the replaced lot's currency", async () => {
  const { g, ana } = await trio();
  await g.cash(ana, atm()); // 6, ARS
  await rejects(trySeed(g, g.next("m1", "cash", atm({ currency: "USD", amount: 50_000, replaces: 6 })), ana.seed), "bad_target", /currency/);
  await g.cash(ana, atm({ cost: 41_000, replaces: 6 }));
  assert.equal(g.state.cash[0]!.voided?.replaced_by, 7);
});

// ---------------------------------------------------------------- confirm, membership, fingerprints, open log

test("confirm: passkey only, empty body; confirmed_seq moves to the event before it", async () => {
  const { g, ana, ben, cy } = await trio(); // 1 genesis, 2-3 Ben, 4-5 Cy
  assert.deepEqual(g.state.members.map((m) => m.confirmed_seq), [1, 3, 5]); // genesis and join count for themselves
  await g.expense(ana, dinner()); // 6, by Ana's session
  await g.payment(ben, payBack()); // 7
  const c = await g.confirm(ben); // 8
  assert.equal(c.seq, 8);
  assert.equal(g.state.members[1]!.confirmed_seq, 7);
  assert.equal(g.state.members[0]!.confirmed_seq, 1); // others unchanged
  await g.confirm(ben); // 9: again, later
  assert.equal(g.state.members[1]!.confirmed_seq, 8);
  // a session (connector link) cannot confirm; nor can someone else's passkey; the body must be {}
  await rejects(trySeed(g, g.next("m2", "confirm", {}), ben.seed), "not_authorised", /passkey/);
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m2", "confirm", {}), ana.passkey)), "not_authorised", /passkey/);
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m2", "confirm", { upTo: 7 } as never), ben.passkey)), "bad_shape");
  // void and replaces never target a confirm event
  await rejects(trySeed(g, g.next("m1", "void", { seq: 8, reason: "no" }), ana.seed), "bad_target");
  await rejects(trySeed(g, g.next("m1", "expense", dinner({ replaces: 8 })), ana.seed), "bad_target");
  await rejects(trySeed(g, g.next("m1", "payment", payBack({ replaces: 9 })), ana.seed), "bad_target");
  // a removed member cannot confirm; an invited member who has not joined cannot either
  await g.removeMember("m3");
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m3", "confirm", {}), cy.passkey)), "not_authorised", /removed/);
  const { member } = await g.invite("Eli");
  await rejects(applyEvent(g.state, await g.signPasskey(g.next(member, "confirm", {}), await makePasskey())), "not_authorised", /not joined/);
  assert.equal(g.state.members[3]!.confirmed_seq, null);
  assert.deepEqual(await foldAll(g.events), g.state);
});

test("membership is passkey-only: invite and remove_member signed by a session key are refused", async () => {
  const { g, ana } = await trio();
  await rejects(trySeed(g, g.next("m1", "invite", { member: "m4", name: "Eli", invite_key: await pubOf(randomSeed()) }), ana.seed), "not_authorised", /passkey/);
  await rejects(trySeed(g, g.next("m1", "remove_member", { member: "m3" }), ana.seed), "not_authorised", /passkey/);
  // revoke stays open to sessions
  const s = await g.delegate(ana);
  await g.revoke(ana, await pubOf(s));
  // the admin's passkey can
  await g.invite("Eli");
  await g.removeMember("m4");
});

test("re-issued invite: lost join link -> new key; the old link fails, the new one joins; id and entries stay", async () => {
  const { g, ana, ben } = await trio();
  const { member, inviteSeed: lost } = await g.invite("Eli"); // m4, seq 6
  await g.expense(ana, dinner({ owed: [{ m: "m1", amt: 1_500_000 }, { m: "m4", amt: 1_500_000 }] })); // 7: names Eli before she joins
  const before = await groupFingerprint(g.state);
  // only the admin, only for a member who has not joined and is not removed, only with the same name
  const reissue = async (body: Record<string, unknown>, by: MemberCtx = ana) =>
    applyEvent(g.state, await g.signPasskey(g.next(by.id, "invite", { member, name: "Eli", invite_key: await pubOf(randomSeed()), ...body } as never), by.passkey));
  await rejects(reissue({}, ben), "not_authorised", /admin/);
  await rejects(reissue({ name: "Eli B" }), "bad_shape", /keep the name/);
  await rejects(reissue({ member: "m2", name: "Ben" }), "duplicate", /already joined/);
  await rejects(reissue({ invite_key: g.state.invites.at(-1)!.invite_key }), "duplicate");
  const fresh = await g.reinvite(member); // 8
  assert.equal(g.state.members.length, 4);
  assert.deepEqual(g.state.invites.filter((i) => i.member === member).map((i) => i.used_seq), [8, null]);
  assert.deepEqual(await groupFingerprint(g.state), before); // no key yet: the fingerprint stays
  // the lost link no longer works; the new one does
  await rejects(g.join(member, lost), "bad_sig", /invite_sig/);
  const eli = await g.join(member, fresh);
  assert.equal(eli.id, "m4");
  assert.equal(g.state.members[3]!.joined_seq, 9);
  assert.deepEqual((g.state.entries[0]!.body as ExpenseBody).owed, [{ m: "m1", amt: 1_500_000 }, { m: "m4", amt: 1_500_000 }]);
  assert.notDeepEqual(await groupFingerprint(g.state), before);
  // a removed member's invite cannot be re-issued
  const { member: eve } = await g.invite("Eve");
  await g.removeMember(eve);
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m1", "invite", { member: eve, name: "Eve", invite_key: await pubOf(randomSeed()) }), ana.passkey)), "bad_target", /removed/);
  assert.deepEqual(await foldAll(g.events), g.state);
});

test("groupFingerprint, ledgerFingerprint, membershipLog", async () => {
  const g = await makeGroup();
  const fp = async () => (await groupFingerprint(g.state)).fingerprint;
  const f1 = await fp();
  assert.match(f1, /^G·[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  // the exact recipe
  const rows = g.state.members.map((m) => [m.id, m.pkh ?? "", m.removed_seq !== null ? 1 : 0]);
  const hash = b64(await sha256(utf8(canonical([g.group, rows]))));
  const plain = hash.replace(/[-_]/g, "").toUpperCase(); // letters and digits only: the code never holds a stray dash
  assert.deepEqual(await groupFingerprint(g.state), { hash, fingerprint: `G·${plain.slice(0, 4)}-${plain.slice(4, 8)}` });
  assert.equal(ledgerFingerprint(7, "ab-_cdEF_gh-ij"), "#7 · ABCD-EFGH");
  // changes on invite, join and removal only
  const seen = new Set([f1]);
  const changes = async (yes: boolean, what: string) => {
    const f = await fp();
    assert.equal(!seen.has(f), yes, what);
    seen.add(f);
  };
  const { member, inviteSeed } = await g.invite("Ben"); // 2
  await changes(true, "invite");
  const ben = await g.join(member, inviteSeed); // 3
  await changes(true, "join");
  await g.expense(g.admin, dinner({ owed: [{ m: "m1", amt: 1_500_000 }, { m: "m2", amt: 1_500_000 }] })); // 4
  await g.delegate(ben); // 5
  await g.confirm(ben); // 6
  await g.assumption(g.admin, { text: "Ben and Ana settle as one", together: [["m1", "m2"]] }); // 7
  await changes(false, "entries, sessions, confirms, assumptions");
  await g.invite("Cy"); // 8
  await changes(true, "invite 2");
  await g.reinvite("m3"); // 9
  await changes(false, "re-issued invite");
  await g.removeMember("m2"); // 10
  await changes(true, "removal");
  // the same state folded again gives the same fingerprint
  assert.equal((await groupFingerprint(await foldAll(g.events))).fingerprint, await fp());

  assert.deepEqual(membershipLog(g.state), [
    { seq: 1, what: "created", member: "m1", name: "Ana" },
    { seq: 2, what: "invited", member: "m2", name: "Ben" },
    { seq: 3, what: "joined", member: "m2", name: "Ben" },
    { seq: 8, what: "invited", member: "m3", name: "Cy" },
    { seq: 10, what: "removed", member: "m2", name: "Ben" },
  ]);

  assert.equal(ledgerFingerprint(12, "abcdEFGH_-xyz"), "#12 · ABCD-EFGH");
  const headPlain = g.state.head.hash.replace(/[-_]/g, "").toUpperCase();
  assert.equal(ledgerFingerprint(g.state.head.seq, g.state.head.hash), `#10 · ${headPlain.slice(0, 4)}-${headPlain.slice(4, 8)}`);
});

test("foldLog: an open log with junk, replays, stale and competing events folds to the clean chain", async () => {
  const { g, ana } = await trio(); // 1..5
  const alt = await signEventWithSeed(g.next("m1", "assumption", { text: "a competing seq 6" }), ana.seed); // valid on state@5
  const forged = await signEventWithSeed(g.next("m1", "assumption", { text: "forged" }), randomSeed()); // nobody's key, seq 6
  await g.expense(ana, dinner()); // 6
  const stale = await signEventWithSeed({ ...g.next("m1", "assumption", { text: "stale" }), prev: await eventHash(g.events[4]!) }, ana.seed);
  await g.payment(ana, payBack({ from: "m1", to: "m2" })); // 7
  const other = await makeGroup();
  const e = g.events;
  const candidates: unknown[] = [
    null, 42, "junk", {}, [], { ...e[1]!, sig: undefined },
    e[0], e[0], other.events[0], // genesis, replayed genesis, another group's genesis
    e[1], e[2], e[1], // replayed invite
    e[3], e[4],
    forged, // invalid competitor for seq 6
    e[5], // the real seq 6
    alt, // valid on state@5, but seq 6 is taken: first valid wins
    stale, // seq 7 with an old prev
    e[6],
    e[2], other.events[0], // replays at the end
  ];
  const { state, accepted, skipped } = await foldLog(candidates);
  assert.deepEqual(state, g.state);
  assert.deepEqual(state, await foldAll(e));
  assert.deepEqual(accepted, JSON.parse(JSON.stringify(e)));
  assert.deepEqual(skipped.map((s) => s.index), [0, 1, 2, 3, 4, 5, 7, 8, 11, 14, 16, 17, 19, 20]);
  assert.deepEqual(
    skipped.filter((s) => s.index >= 7).map((s) => s.code),
    ["bad_seq", "bad_seq", "bad_seq", "not_authorised", "bad_seq", "bad_prev", "bad_seq", "bad_seq"],
  );
  // deterministic
  assert.deepEqual(await foldLog(candidates), { state, accepted, skipped });
  // the first valid one wins: the competitor first, then the real seq 6 is the one skipped
  const swapped = await foldLog([e[0], e[1], e[2], e[3], e[4], alt, e[5], e[6]]);
  assert.equal(swapped.state!.head.seq, 6);
  assert.equal(swapped.state!.assumptions[0]!.text, "a competing seq 6");
  assert.deepEqual(swapped.skipped.map((s) => s.index), [6, 7]);
  // no genesis at all: no state
  assert.deepEqual(await foldLog([e[1], e[2], null]), { state: null, accepted: [], skipped: [{ index: 0, code: "bad_seq" }, { index: 1, code: "bad_seq" }, { index: 2, code: "bad_shape" }] });
});

test("archive: a note archives the group and another reopens it; the first new money reopens it by itself; older hashes never move", async () => {
  const { g, ana, ben } = await trio();
  await g.expense(ana, dinner());
  // never archived: the key is absent (older logs fold to the same state)
  assert.ok(!("archived" in g.state));

  // the field is part of what is signed; a note without it hashes as before
  const u = g.next("m2", "assumption", { text: "Archived: the trip is over", archive: "on" });
  const withField = await signEventWithSeed(u, ben.seed);
  const without = await signEventWithSeed({ ...u, body: { text: "Archived: the trip is over" } } as UnsignedEvent, ben.seed);
  assert.ok(canonical(withField).includes('"archive":"on"'));
  assert.notEqual(await eventHash(withField), await eventHash(without));
  const plain = await applyEvent(g.state, without);
  assert.ok(!("archived" in plain) && !("archive" in plain.assumptions.at(-1)!));

  // any member may archive, by passkey or by their assistant's key; balances never move
  const bal = (await import("../src/core/ledger.ts")).balances(g.state);
  await g.append(withField);
  assert.deepEqual(g.state.archived, { seq: withField.seq, actor: "m2", ts: withField.ts });
  assert.equal(g.state.assumptions.at(-1)!.archive, "on");
  assert.deepEqual((await import("../src/core/ledger.ts")).balances(g.state), bal);

  // archived twice: refused; a plain note, a join or an invite leave it archived
  await rejects(trySeed(g, g.next("m1", "assumption", { text: "Archived", archive: "on" }), ana.seed), "duplicate", /archived already/);
  await g.assumption(ana, { text: "Photos are in the shared album" });
  assert.ok(g.state.archived);

  // reopened by a note: the key goes away again
  await g.assumption(ana, { text: "Reopened", archive: "off" });
  assert.ok(!("archived" in g.state));
  await rejects(trySeed(g, g.next("m1", "assumption", { text: "Reopened", archive: "off" }), ana.seed), "bad_target", /not archived/);

  // archived again, then an expense, a payment, cash or a void each reopen it by itself
  const reopeners: Array<() => Promise<unknown>> = [
    () => g.expense(ben, dinner({ desc: "Late taxi" } as Partial<ExpenseBody>)),
    () => g.payment(ben, payBack()),
    () => g.cash(ana, atm()),
    () => g.voidEntry(ana, g.state.entries.filter((e) => !e.voided).at(-1)!.seq, "logged twice"),
  ];
  for (const add of reopeners) {
    await g.assumption(ana, { text: "Archived: all settled", archive: "on" });
    assert.ok(g.state.archived);
    await add();
    assert.ok(!("archived" in g.state), "the first new money reopens it");
  }
  assert.deepEqual(await foldAll(g.events), g.state);

  // refused: anything but "on" or "off"
  for (const bad of ["yes", "ON", 1, "", ["on"]]) {
    await rejects(trySeed(g, g.next("m2", "assumption", { text: "x", archive: bad } as never), ben.seed), "bad_shape", /archive/);
  }
});

test("archive: a tab is closed, never archived", async () => {
  const g = await makeGroup({ tab: "Dana" });
  await rejects(trySeed(g, g.next("m1", "assumption", { text: "Archived", archive: "on" }), g.admin.seed!), "bad_target", /tab is closed/);
});

// ---------------------------------------------------------------- ways to pay (pay_to) and how a payment was made (via)

const IBAN_DE = "DE89370400440532013000";
const ADDR_BASE = `0x4b1e${"0".repeat(32)}a07d`;
const TX_BASE = `0x${"ab".repeat(32)}`;
const IBAN_GB = "GB82WEST12345698765432";

test("pay_to: passkey only, the actor's own list only; it replaces the whole list; [] clears; changed after the first", async () => {
  const { g, ana, ben, cy } = await trio();
  await g.expense(ana, dinner());
  const before = JSON.stringify(g.state);
  // never set: not even the key (older logs fold to exactly the state they always did)
  assert.ok(g.state.members.every((m) => !("pay_to" in m)));

  const first = [
    { kind: "revolut" as const, handle: "ana" },
    { kind: "iban" as const, iban: IBAN_DE, name: "Ana Example" },
  ];
  // a connector link (session key) can never sign it: it can be shared, and a swapped address takes the money
  await rejects(trySeed(g, g.next("m1", "pay_to", { ways: first }), ana.seed), "not_authorised", /passkey/);
  // nor can someone else's passkey; and there is no field to set someone else's list
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m1", "pay_to", { ways: first }), ben.passkey)), "not_authorised");
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m2", "pay_to", { ways: first, member: "m1" } as never), ben.passkey)), "bad_shape", /unknown key "member"/);
  // a bad way is refused whole, in plain words
  await rejects(
    applyEvent(g.state, await g.signPasskey(g.next("m1", "pay_to", { ways: [{ kind: "iban", iban: "DE89370400440532013001", name: "Ana Example" }] }), ana.passkey)),
    "bad_shape",
    /iban: the check digits don't match/,
  );
  // clearing a list never set: nothing to clear
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m1", "pay_to", { ways: [] }), ana.passkey)), "duplicate", /nothing to clear/);

  const e1 = await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: first }), ana.passkey));
  assert.deepEqual(g.state.members[0]!.pay_to, { ways: first, seq: e1.seq, ts: e1.ts });
  assert.ok(!("changed" in g.state.members[0]!.pay_to!), "a first list is not a change");
  assert.ok(!("pay_to" in g.state.members[1]!) && !("pay_to" in g.state.members[2]!), "only the actor's own list");
  // balances, entries and everything else never move
  const strip = (s: State) => JSON.stringify({ ...s, head: null, members: s.members.map(({ pay_to: _p, ...m }) => m) });
  assert.equal(strip(g.state), strip(JSON.parse(before) as State));

  // the same list again: refused
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m1", "pay_to", { ways: first.map((w) => ({ ...w })) }), ana.passkey)), "duplicate", /already/);

  // a new list replaces the whole list and says it changed
  const second = [{ kind: "revolut" as const, handle: "ana.new" }, { kind: "crypto" as const, network: "base", token: "USDC", address: ADDR_BASE }];
  const e2 = await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: second }), ana.passkey));
  assert.deepEqual(g.state.members[0]!.pay_to, { ways: second, seq: e2.seq, ts: e2.ts, changed: true });

  // cleared, then set again: still a change (clearing first cannot hide a swap)
  await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: [] }), ana.passkey));
  assert.deepEqual(g.state.members[0]!.pay_to!.ways, []);
  assert.equal(g.state.members[0]!.pay_to!.changed, true);
  await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: first }), ana.passkey));
  assert.equal(g.state.members[0]!.pay_to!.changed, true);

  // Ben sets his own; Cy is removed, then cannot
  await g.append(await g.signPasskey(g.next("m2", "pay_to", { ways: [{ kind: "revolut", handle: "ben" }] }), ben.passkey));
  assert.deepEqual(g.state.members[1]!.pay_to!.ways, [{ kind: "revolut", handle: "ben" }]);
  await g.removeMember("m3");
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m3", "pay_to", { ways: first }), cy.passkey)), "not_authorised", /removed/);

  // void and replaces never target a pay_to
  await rejects(trySeed(g, g.next("m1", "void", { seq: e1.seq, reason: "no" }), ana.seed), "bad_target");
  assert.deepEqual(await foldAll(g.events), g.state);
  assert.deepEqual(await foldAll(JSON.parse(JSON.stringify(g.events))), g.state);
});

test("pay_to in a tab: either person sets their own list", async () => {
  const g = await makeGroup({ tab: "Dana" });
  const dana = await g.join("m2", g.tabInvite!);
  await g.append(await g.signPasskey(g.next("m2", "pay_to", { ways: [{ kind: "crypto", network: "base", token: "USDC", address: ADDR_BASE }] }), dana.passkey));
  assert.equal(g.state.members[1]!.pay_to!.ways.length, 1);
  await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: [{ kind: "revolut", handle: "ana" }] }), g.admin.passkey));
  assert.equal(g.state.members[0]!.pay_to!.ways[0]!.kind, "revolut");
});

test("payment via: kept as signed; it must be one of the payee's ways at that payment; without it a payment hashes as before", async () => {
  const { g, ana, ben } = await trio();
  await g.expense(ana, dinner());
  const base = { kind: "crypto" as const, network: "base", token: "USDC", to: ADDR_BASE, tx: TX_BASE };
  const u = g.next("m2", "payment", payBack({ via: base }));
  const withVia = await signEventWithSeed(u, ben.seed);
  const without = await signEventWithSeed({ ...u, body: payBack() } as UnsignedEvent, ben.seed);
  assert.notEqual(await eventHash(withVia), await eventHash(without));
  const plain = await applyEvent(g.state, without);
  assert.ok(!("via" in plain.entries.at(-1)!.body));

  // Ana lists no ways: a via can't say the money went to one of them
  await rejects(applyEvent(g.state, withVia), "bad_target", /^Ana lists no ways to be paid/);

  const list1 = await g.append(
    await g.signPasskey(g.next("m1", "pay_to", { ways: [{ kind: "iban", iban: IBAN_DE, name: "Ana Example" }, { kind: "crypto", network: "base", token: "USDC", address: ADDR_BASE }] }), ana.passkey),
  );
  // not on her list: another IBAN, a Revolut tag, the same address on another network
  for (const via of [{ kind: "iban", to: IBAN_GB }, { kind: "revolut", to: "ana" }, { ...base, network: "ethereum" }]) {
    await rejects(trySeed(g, g.next("m2", "payment", payBack({ via } as never)), ben.seed), "bad_target", new RegExp(`^Ana doesn't list that way to be paid \\(Ana's list was last set at #${list1.seq}\\): open Pay again$`));
  }
  // on her list: kept as signed (an EVM address in any letter case is the same address)
  const paid = await g.payment(ben, payBack({ via: { ...base, to: ADDR_BASE.toUpperCase().replace("0X", "0x") } }));
  assert.deepEqual((g.state.entries.at(-1)!.body as PaymentBody).via, { ...base, to: ADDR_BASE.toUpperCase().replace("0X", "0x") });
  const p = await g.payment(ben, payBack({ amount: 2_000, via: base }));
  assert.equal(g.state.entries.at(-1)!.kind, "payment");

  // Ana drops the address: new payments to it are refused, by connector or passkey alike
  const list2 = await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: [{ kind: "iban", iban: IBAN_DE, name: "Ana Example" }] }), ana.passkey));
  await rejects(trySeed(g, g.next("m2", "payment", payBack({ via: base })), ben.seed), "bad_target", new RegExp(`list was last set at #${list2.seq}`));
  await rejects(applyEvent(g.state, await g.signPasskey(g.next("m2", "payment", payBack({ via: base })), ben.passkey)), "bad_target", /open Pay again/);
  // a correction may keep exactly the via it replaces (the amount was wrong, not the way)
  const fixed = await g.payment(ben, payBack({ amount: 2_500, via: base, replaces: p.seq }));
  assert.deepEqual((g.state.entries.at(-1)!.body as PaymentBody).via, base);
  // but not change it to a way no longer listed (another tx is another via), nor move it to another payee
  await rejects(trySeed(g, g.next("m2", "payment", payBack({ amount: 2_500, via: { ...base, tx: `0x${"cd".repeat(32)}` }, replaces: fixed.seq })), ben.seed), "bad_target", /doesn't list that way/);
  await rejects(trySeed(g, g.next("m2", "payment", payBack({ to: "m3", amount: 2_500, via: base, replaces: fixed.seq })), ben.seed), "bad_target", /^Cy lists no ways/);
  // a correction to a way still listed, or to none, is fine
  await g.payment(ben, payBack({ amount: 2_500, via: { kind: "iban", to: IBAN_DE }, replaces: fixed.seq }));
  assert.deepEqual((g.state.entries.at(-1)!.body as PaymentBody).via, { kind: "iban", to: IBAN_DE });
  await g.payment(ben, payBack({ replaces: paid.seq }));
  assert.ok(!("via" in g.state.entries.at(-1)!.body));

  // refused before the list is looked at: a bad address, an unknown pair, a tx on a revolut way, the wrong tx format
  for (const via of [
    { kind: "crypto", network: "base", token: "USDC", to: "0x123" },
    { kind: "crypto", network: "base", token: "ETH", to: ADDR_BASE },
    { kind: "revolut", to: "ana", tx: TX_BASE },
    { kind: "crypto", network: "base", token: "USDC", to: ADDR_BASE, tx: "abc" },
  ]) {
    await rejects(trySeed(g, g.next("m2", "payment", payBack({ via } as never)), ben.seed), "bad_shape", /via/);
  }
  assert.deepEqual(await foldAll(g.events), g.state);
});
