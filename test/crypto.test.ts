import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { b64, sha256, signingBytes, unb64, utf8, webauthnChallenge } from "../src/core/codec.ts";
import {
  derToRaw,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  isP256Spki,
  joinMessage,
  lowS,
  pkhOf,
  signEventWithSeed,
  verifyWebAuthn,
} from "../src/core/crypto.ts";
import { ChainError } from "../src/core/errors.ts";
import type { SigEd25519, SigWebAuthn, UnsignedEvent } from "../src/core/types.ts";
import { assertWebAuthn, highS, makePasskey, randomSeed, rawToDer, signWebAuthn } from "./helpers.ts";

const fromHex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, "hex"));
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

// ---------------------------------------------------------------- ed25519

// RFC 8032 section 7.1, TEST 1 and TEST 2.
const RFC = [
  {
    seed: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    pub: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    msg: "",
    sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  },
  {
    seed: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
    pub: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    msg: "72",
    sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  },
];

test("ed25519: RFC 8032 test vectors (public key, signature, verify)", async () => {
  for (const v of RFC) {
    assert.equal(hex(await ed25519PublicKey(fromHex(v.seed))), v.pub);
    assert.equal(hex(await ed25519Sign(fromHex(v.seed), fromHex(v.msg))), v.sig);
    assert.equal(await ed25519Verify(fromHex(v.pub), fromHex(v.sig), fromHex(v.msg)), true);
  }
});

test("ed25519: tampering with message, signature or key fails", async () => {
  const v = RFC[0]!;
  const pub = fromHex(v.pub);
  const sig = fromHex(v.sig);
  assert.equal(await ed25519Verify(pub, sig, Uint8Array.of(0)), false);
  for (const i of [0, 31, 32, 63]) {
    const s = sig.slice();
    s[i]! ^= 1;
    assert.equal(await ed25519Verify(pub, s, new Uint8Array(0)), false, `sig byte ${i}`);
  }
  const p = pub.slice();
  p[0]! ^= 1;
  assert.equal(await ed25519Verify(p, sig, new Uint8Array(0)), false);
  const other = await ed25519PublicKey(randomSeed());
  assert.equal(await ed25519Verify(other, sig, new Uint8Array(0)), false);
});

test("ed25519: wrong lengths and non-bytes give false, never throw", async () => {
  const v = RFC[0]!;
  const pub = fromHex(v.pub);
  const sig = fromHex(v.sig);
  const msg = new Uint8Array(0);
  assert.equal(await ed25519Verify(pub.subarray(0, 31), sig, msg), false);
  assert.equal(await ed25519Verify(pub, sig.subarray(0, 63), msg), false);
  assert.equal(await ed25519Verify(pub, Uint8Array.of(...sig, 0), msg), false);
  assert.equal(await ed25519Verify("x" as unknown as Uint8Array, sig, msg), false);
  assert.equal(await ed25519Verify(pub, sig, null as unknown as Uint8Array), false);
});

test("ed25519: malleated S (S + L) is rejected", async () => {
  const v = RFC[0]!;
  const sig = fromHex(v.sig);
  const L = (1n << 252n) + 27742317777372353535851937790883648493n;
  let S = 0n;
  for (let i = 63; i >= 32; i--) S = (S << 8n) | BigInt(sig[i]!);
  let S2 = S + L;
  assert.ok(S2 < 1n << 256n);
  const m = sig.slice();
  for (let i = 32; i < 64; i++) {
    m[i] = Number(S2 & 0xffn);
    S2 >>= 8n;
  }
  assert.equal(await ed25519Verify(fromHex(v.pub), m, new Uint8Array(0)), false);
});

test("ed25519: small-order and non-canonical public keys are rejected", async () => {
  const identity = new Uint8Array(32);
  identity[0] = 1;
  // With A = identity, R = identity and S = 0, cofactorless verification accepts ANY message.
  const forged = new Uint8Array(64);
  forged.set(identity, 0);
  assert.equal(await ed25519Verify(identity, forged, utf8("anything")), false);
  const smallOrder = [
    "0100000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000080",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
    // non-canonical encodings (y >= p)
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  ];
  for (const k of smallOrder) {
    const f = new Uint8Array(64);
    f.set(fromHex(k), 0);
    assert.equal(await ed25519Verify(fromHex(k), f, new Uint8Array(0)), false, k);
  }
});

test("ed25519: a signature whose R is the identity (small order) is rejected, though it verifies cofactorless", async () => {
  // With the secret scalar a known, R = identity and S = k*a mod L satisfy [S]B = R + [k]A exactly.
  const L = (1n << 252n) + 27742317777372353535851937790883648493n;
  const le = (b: Uint8Array): bigint => b.reduceRight((x, v) => (x << 8n) | BigInt(v), 0n);
  const toLe = (x: bigint): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => Number((x >> BigInt(8 * i)) & 0xffn));
  const seed = randomSeed();
  const h = new Uint8Array(await crypto.subtle.digest("SHA-512", Uint8Array.from(seed)));
  const s = h.slice(0, 32);
  s[0]! &= 248;
  s[31]! &= 127;
  s[31]! |= 64;
  const a = le(s);
  const A = await ed25519PublicKey(seed);
  const msg = utf8("pay Mallory 1,000,000.00 ARS");
  const R = new Uint8Array(32);
  R[0] = 1; // the identity point (y = 1)
  const k = le(new Uint8Array(await crypto.subtle.digest("SHA-512", Uint8Array.of(...R, ...A, ...msg)))) % L;
  const forged = Uint8Array.of(...R, ...toLe((k * a) % L));
  // WebCrypto alone accepts it (cofactorless check): this is why the R check exists
  const key = await crypto.subtle.importKey("raw", A, { name: "Ed25519" }, false, ["verify"]);
  assert.equal(await crypto.subtle.verify({ name: "Ed25519" }, key, forged, msg), true);
  assert.equal(await ed25519Verify(A, forged, msg), false);
  // other small-order R values are refused before any curve math
  for (const r of ["0000000000000000000000000000000000000000000000000000000000000000", "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"]) {
    assert.equal(await ed25519Verify(A, Uint8Array.of(...fromHex(r), ...forged.subarray(32)), msg), false, r);
  }
  // an honest signature from the same key still verifies
  assert.equal(await ed25519Verify(A, await ed25519Sign(seed, msg), msg), true);
});

test("ed25519: random sign/verify round trips", async () => {
  for (let i = 0; i < 20; i++) {
    const seed = randomSeed();
    const msg = crypto.getRandomValues(new Uint8Array(i * 7));
    const pub = await ed25519PublicKey(seed);
    const sig = await ed25519Sign(seed, msg);
    assert.equal(pub.length, 32);
    assert.equal(sig.length, 64);
    assert.equal(await ed25519Verify(pub, sig, msg), true);
  }
});

test("ed25519: seeds must be 32 bytes", async () => {
  const isBadShape = (e: unknown): boolean => e instanceof ChainError && e.code === "bad_shape";
  await assert.rejects(ed25519PublicKey(new Uint8Array(31)), isBadShape);
  await assert.rejects(ed25519Sign(new Uint8Array(33), new Uint8Array(0)), isBadShape);
  await assert.rejects(ed25519PublicKey("seed" as unknown as Uint8Array), isBadShape);
});

const ev: UnsignedEvent = {
  v: 1,
  group: "g1",
  seq: 3,
  prev: "prevhash",
  ts: "2026-12-09T18:30:00.000Z",
  actor: "m2",
  type: "payment",
  body: { from: "m2", to: "m1", currency: "ARS", amount: 150000, date: "2026-12-09" },
};

test("signEventWithSeed: signs signingBytes with the seed's key; tampering breaks it", async () => {
  const seed = randomSeed();
  const signed = await signEventWithSeed(ev, seed);
  const sig = signed.sig as SigEd25519;
  assert.equal(sig.alg, "ed25519");
  assert.equal(sig.key, b64(await ed25519PublicKey(seed)));
  assert.equal(unb64(sig.sig).length, 64);
  assert.equal(await ed25519Verify(unb64(sig.key), unb64(sig.sig), signingBytes(signed)), true);
  assert.equal(await ed25519Verify(unb64(sig.key), unb64(sig.sig), signingBytes(ev)), true);
  assert.ok(!("sig" in ev), "input not mutated");
  const tampered = { ...signed, body: { ...ev.body, amount: 150001 } } as typeof signed;
  assert.equal(await ed25519Verify(unb64(sig.key), unb64(sig.sig), signingBytes(tampered)), false);
  const moved = { ...signed, seq: 4 };
  assert.equal(await ed25519Verify(unb64(sig.key), unb64(sig.sig), signingBytes(moved)), false);
});

test("pkhOf and joinMessage", async () => {
  const pk = await makePasskey();
  assert.equal(await pkhOf(pk.spki), b64(await sha256(unb64(pk.spki))));
  await assert.rejects(pkhOf("not base64!"));
  assert.equal(new TextDecoder().decode(joinMessage("g1", "m2", "PKH")), "chit-join:g1:m2:PKH");
});

// ---------------------------------------------------------------- WebAuthn

const ORIGIN = "https://chit.example";
const RP = "chit.example";

async function setup(): Promise<{ pk: Awaited<ReturnType<typeof makePasskey>>; ch: string; good: SigWebAuthn }> {
  const pk = await makePasskey();
  const ch = await webauthnChallenge(ev);
  const good = await assertWebAuthn(ch, pk, ORIGIN, RP);
  return { pk, ch, good };
}

function withClientData(sig: SigWebAuthn, edit: (c: Record<string, unknown>) => void): SigWebAuthn {
  const c = JSON.parse(new TextDecoder().decode(unb64(sig.client_data))) as Record<string, unknown>;
  edit(c);
  return { ...sig, client_data: b64(utf8(JSON.stringify(c))) };
}

test("webauthn: a good assertion verifies", async () => {
  const { pk, ch, good } = await setup();
  assert.equal(await verifyWebAuthn(good, pk.spki, ch, ORIGIN, RP), true);
  // signWebAuthn builds the same shape for an event
  const signed = await signWebAuthn(ev, pk, ORIGIN, RP);
  assert.equal(await verifyWebAuthn(signed.sig as SigWebAuthn, pk.spki, ch, ORIGIN, RP), true);
  const cd = JSON.parse(new TextDecoder().decode(unb64((signed.sig as SigWebAuthn).client_data)));
  assert.deepEqual(cd, { type: "webauthn.get", challenge: ch, origin: ORIGIN, crossOrigin: false });
  const ad = unb64((signed.sig as SigWebAuthn).auth_data);
  assert.equal(ad.length, 37);
  assert.equal(ad[32], 0x05);
});

test("webauthn: verifies across many signatures (DER with and without padded integers)", async () => {
  const { pk, ch } = await setup();
  for (let i = 0; i < 40; i++) {
    const s = await assertWebAuthn(ch, pk, ORIGIN, RP, { counter: i });
    assert.equal(await verifyWebAuthn(s, pk.spki, ch, ORIGIN, RP), true);
  }
});

test("webauthn: wrong challenge, origin, rpId fail", async () => {
  const { pk, ch, good } = await setup();
  const other = await webauthnChallenge({ ...ev, seq: 4 });
  assert.equal(await verifyWebAuthn(good, pk.spki, other, ORIGIN, RP), false);
  assert.equal(await verifyWebAuthn(good, pk.spki, ch, "https://evil.example", RP), false);
  assert.equal(await verifyWebAuthn(good, pk.spki, ch, ORIGIN + "/", RP), false);
  assert.equal(await verifyWebAuthn(good, pk.spki, ch, ORIGIN, "evil.example"), false);
  // an assertion made for another RP ID or origin, checked against ours
  const otherRp = await assertWebAuthn(ch, pk, ORIGIN, "evil.example");
  assert.equal(await verifyWebAuthn(otherRp, pk.spki, ch, ORIGIN, RP), false);
  const otherOrigin = await assertWebAuthn(ch, pk, "https://evil.example", RP);
  assert.equal(await verifyWebAuthn(otherOrigin, pk.spki, ch, ORIGIN, RP), false);
  // client data edited after signing (challenge swapped) breaks the signature
  const swapped = withClientData(good, (c) => (c.challenge = other));
  assert.equal(await verifyWebAuthn(swapped, pk.spki, other, ORIGIN, RP), false);
});

test("webauthn: wrong type and crossOrigin true fail", async () => {
  const { pk, ch } = await setup();
  const create = await assertWebAuthn(ch, pk, ORIGIN, RP, { type: "webauthn.create" });
  assert.equal(await verifyWebAuthn(create, pk.spki, ch, ORIGIN, RP), false);
  const cross = await assertWebAuthn(ch, pk, ORIGIN, RP, { crossOrigin: true });
  assert.equal(await verifyWebAuthn(cross, pk.spki, ch, ORIGIN, RP), false);
});

test("webauthn: UP flag clear fails; UP alone passes", async () => {
  const { pk, ch } = await setup();
  const noUp = await assertWebAuthn(ch, pk, ORIGIN, RP, { flags: 0x04 });
  assert.equal(await verifyWebAuthn(noUp, pk.spki, ch, ORIGIN, RP), false);
  const upOnly = await assertWebAuthn(ch, pk, ORIGIN, RP, { flags: 0x01 });
  assert.equal(await verifyWebAuthn(upOnly, pk.spki, ch, ORIGIN, RP), true);
});

test("webauthn: tampered or short authenticator data fails", async () => {
  const { pk, ch, good } = await setup();
  for (const i of [0, 31, 32, 33, 36]) {
    const ad = unb64(good.auth_data);
    ad[i]! ^= 0x01;
    if (i === 32) ad[i] = 0x05 | 0x40; // keep UP set, change another flag
    assert.equal(await verifyWebAuthn({ ...good, auth_data: b64(ad) }, pk.spki, ch, ORIGIN, RP), false, `byte ${i}`);
  }
  const longer = Uint8Array.of(...unb64(good.auth_data), 0);
  assert.equal(await verifyWebAuthn({ ...good, auth_data: b64(longer) }, pk.spki, ch, ORIGIN, RP), false);
  const short = unb64(good.auth_data).subarray(0, 36);
  assert.equal(await verifyWebAuthn({ ...good, auth_data: b64(short) }, pk.spki, ch, ORIGIN, RP), false);
});

test("webauthn: a signature from another key fails", async () => {
  const { pk, ch } = await setup();
  const mallory = await makePasskey();
  const bySomeoneElse = await assertWebAuthn(ch, mallory, ORIGIN, RP);
  assert.equal(await verifyWebAuthn(bySomeoneElse, pk.spki, ch, ORIGIN, RP), false);
  assert.equal(await verifyWebAuthn(bySomeoneElse, mallory.spki, ch, ORIGIN, RP), true);
});

test("webauthn: garbage DER, trailing bytes and non-minimal encodings fail", async () => {
  const { pk, ch, good } = await setup();
  const der = unb64(good.sig);
  const raw = derToRaw(der)!;
  assert.ok(raw);
  const r = raw.subarray(0, 32);
  const s = raw.subarray(32);
  const intOf = (x: Uint8Array, pad = 0): number[] => {
    let i = 0;
    while (i < x.length - 1 && x[i] === 0) i++;
    const body = Array.from(x.subarray(i));
    if (body[0]! & 0x80) body.unshift(0);
    for (let k = 0; k < pad; k++) body.unshift(0);
    return [0x02, body.length, ...body];
  };
  const seq = (content: number[]): Uint8Array => Uint8Array.of(0x30, content.length, ...content);
  // the same (r, s) under strict DER encodings verifies; anything else does not
  assert.equal(hex(seq([...intOf(r), ...intOf(s)])), hex(der));
  const variants: Record<string, Uint8Array> = {
    garbage: crypto.getRandomValues(new Uint8Array(70)),
    empty: new Uint8Array(0),
    raw64: raw,
    trailingZero: Uint8Array.of(...der, 0x00),
    trailingJunk: Uint8Array.of(...der, 0x30, 0x00),
    longFormLength: Uint8Array.of(0x30, 0x81, der.length - 2, ...der.subarray(2)),
    paddedR: seq([...intOf(r, 1), ...intOf(s)]),
    paddedS: seq([...intOf(r), ...intOf(s, 1)]),
    swapped: seq([...intOf(s), ...intOf(r)]),
    setTag: Uint8Array.of(0x31, ...der.subarray(1)),
    truncated: der.subarray(0, der.length - 1),
    lengthTooBig: Uint8Array.of(0x30, der[1]! + 1, ...der.subarray(2)),
  };
  for (const [name, bytes] of Object.entries(variants)) {
    assert.equal(await verifyWebAuthn({ ...good, sig: b64(bytes) }, pk.spki, ch, ORIGIN, RP), false, name);
  }
});

test("derToRaw: strict DER parser", () => {
  const n = fromHex("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
  const one = Uint8Array.of(0x02, 0x01, 0x01);
  const seq = (...parts: Uint8Array[]): Uint8Array => {
    const c = parts.flatMap((p) => Array.from(p));
    return Uint8Array.of(0x30, c.length, ...c);
  };
  const int = (...b: number[]): Uint8Array => Uint8Array.of(0x02, b.length, ...b);
  // minimal small values are fine and left-padded to 32 bytes
  const ok = derToRaw(seq(one, int(0x7f)))!;
  assert.equal(hex(ok), "00".repeat(31) + "01" + "00".repeat(31) + "7f");
  assert.ok(derToRaw(seq(one, int(0x00, 0x80))));
  // n - 1 is the largest r; floor(n / 2) the largest s (low S)
  const nm1 = n.slice();
  nm1[31]! -= 1;
  assert.ok(derToRaw(seq(int(0x00, ...nm1), one)));
  const half = fromHex("7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8");
  const halfPlus1 = fromHex("7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a9");
  assert.ok(derToRaw(seq(one, int(...half))));
  assert.equal(derToRaw(seq(one, int(...halfPlus1))), null);
  assert.equal(derToRaw(seq(one, int(0x00, ...nm1))), null);
  const bad: Record<string, Uint8Array> = {
    zero: seq(one, int(0x00)),
    zeroLength: seq(one, Uint8Array.of(0x02, 0x00)),
    negative: seq(one, int(0x80)),
    nonMinimalZero: seq(one, int(0x00, 0x01)),
    doubleZero: seq(one, int(0x00, 0x00, 0x80)),
    rIsN: seq(int(0x00, ...n), one),
    sIsN: seq(one, int(0x00, ...n)),
    tooLong: seq(one, int(0x01, ...new Uint8Array(32))),
    wrongIntTag: seq(one, Uint8Array.of(0x03, 0x01, 0x01)),
    oneInt: seq(one),
    threeInts: seq(one, one, one),
    longFormInt: seq(one, Uint8Array.of(0x02, 0x81, 0x01, 0x01)),
  };
  for (const [name, bytes] of Object.entries(bad)) assert.equal(derToRaw(bytes), null, name);
  // rawToDer from the helpers and derToRaw agree on random values
  for (let i = 0; i < 200; i++) {
    const raw = crypto.getRandomValues(new Uint8Array(64));
    raw[0]! &= 0x7f; // keep r < n
    raw[32]! &= 0x3f; // keep s <= n/2
    if (i % 4 === 0) raw.fill(0, 0, 3);
    if (i % 5 === 0) raw.fill(0, 32, 34);
    assert.equal(hex(derToRaw(rawToDer(raw))!), hex(raw));
  }
});

test("webauthn: low S only; lowS() turns the high-S twin into the accepted form", async () => {
  const { pk, ch } = await setup();
  let sawHigh = 0;
  for (let i = 0; i < 24; i++) {
    const low = await assertWebAuthn(ch, pk, ORIGIN, RP, { counter: i });
    const high = { ...low, sig: b64(highS(unb64(low.sig))) };
    assert.notEqual(high.sig, low.sig);
    // both are valid ECDSA (WebCrypto accepts the high one), Chit accepts only the low one
    const raw = derToRaw(unb64(low.sig))!;
    const key = await crypto.subtle.importKey("spki", unb64(pk.spki), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const signed = Uint8Array.of(...unb64(low.auth_data), ...(await sha256(unb64(low.client_data))));
    assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, signed), true);
    assert.equal(await verifyWebAuthn(low, pk.spki, ch, ORIGIN, RP), true);
    assert.equal(await verifyWebAuthn(high, pk.spki, ch, ORIGIN, RP), false);
    assert.equal(derToRaw(unb64(high.sig)), null);
    // lowS: high -> the low encoding, byte for byte; low -> unchanged
    assert.equal(b64(lowS(unb64(high.sig))), low.sig);
    assert.equal(b64(lowS(unb64(low.sig))), low.sig);
    // the helpers' highS option gives a high-S assertion (what an authenticator returns about half the time)
    const raw2 = await assertWebAuthn(ch, pk, ORIGIN, RP, { counter: i, highS: true });
    if (derToRaw(unb64(raw2.sig)) === null) sawHigh++;
  }
  assert.equal(sawHigh, 24);
  for (const junk of [new Uint8Array(0), Uint8Array.of(0x30, 0x00), crypto.getRandomValues(new Uint8Array(70))]) {
    assert.throws(() => lowS(junk), (e: unknown) => e instanceof ChainError && e.code === "bad_shape");
  }
});

test("webauthn: only the 91-byte uncompressed P-256 SPKI; compressed and hybrid forms of the same key fail", async () => {
  const { pk, ch, good } = await setup();
  const spki = unb64(pk.spki);
  assert.equal(spki.length, 91);
  assert.equal(hex(spki.subarray(0, 27)), "3059301306072a8648ce3d020106082a8648ce3d03010703420004");
  assert.equal(isP256Spki(spki), true);
  const y = spki.subarray(59);
  const hybrid = spki.slice();
  hybrid[26] = 0x06 | (y[31]! & 1);
  const compressed = Uint8Array.of(...fromHex("3039301306072a8648ce3d020106082a8648ce3d030107032200"), 0x02 | (y[31]! & 1), ...spki.subarray(27, 59));
  // WebCrypto itself imports both forms (and verified with them before this rule): the rule is Chit's own
  for (const k of [hybrid, compressed]) {
    assert.ok(await crypto.subtle.importKey("spki", k, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]));
    assert.equal(isP256Spki(k), false);
    assert.equal(await verifyWebAuthn(good, b64(k), ch, ORIGIN, RP), false);
  }
  assert.equal(isP256Spki(Uint8Array.of(...spki, 0)), false);
  assert.equal(isP256Spki(spki.subarray(0, 90)), false);
  assert.equal(await verifyWebAuthn(good, pk.spki, ch, ORIGIN, RP), true);
});

test("webauthn: a non-P-256 or malformed SPKI fails", async () => {
  const { ch, good } = await setup();
  const p384 = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]);
  const p384Spki = b64(new Uint8Array(await crypto.subtle.exportKey("spki", p384.publicKey)));
  assert.equal(await verifyWebAuthn(good, p384Spki, ch, ORIGIN, RP), false);
  const ed = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const edSpki = b64(new Uint8Array(await crypto.subtle.exportKey("spki", ed.publicKey)));
  assert.equal(await verifyWebAuthn(good, edSpki, ch, ORIGIN, RP), false);
  assert.equal(await verifyWebAuthn(good, "", ch, ORIGIN, RP), false);
  assert.equal(await verifyWebAuthn(good, "AAAA", ch, ORIGIN, RP), false);
  assert.equal(await verifyWebAuthn(good, "not base64!", ch, ORIGIN, RP), false);
});

test("webauthn: malformed input returns false, never throws", async () => {
  const { pk, ch, good } = await setup();
  const cases: unknown[] = [
    null,
    undefined,
    "sig",
    {},
    { ...good, alg: "ed25519" },
    { ...good, auth_data: undefined },
    { ...good, client_data: 5 },
    { ...good, sig: null },
    { ...good, auth_data: "Zg==" },
    { ...good, client_data: "!!!" },
    { ...good, client_data: b64(utf8("not json")) },
    { ...good, client_data: b64(utf8("[]")) },
    { ...good, client_data: b64(utf8("null")) },
    { ...good, client_data: b64(Uint8Array.of(0x7b, 0xff, 0x7d)) }, // invalid UTF-8
    { ...good, client_data: b64(Uint8Array.of(0xef, 0xbb, 0xbf, ...unb64(good.client_data))) }, // BOM
    { ...good, sig: "" },
  ];
  for (const c of cases) {
    assert.equal(await verifyWebAuthn(c as SigWebAuthn, pk.spki, ch, ORIGIN, RP), false, JSON.stringify(c) ?? "undefined");
  }
  assert.equal(await verifyWebAuthn(good, pk.spki, "", ORIGIN, RP), false);
  assert.equal(await verifyWebAuthn(good, pk.spki, ch, "", RP), false);
  assert.equal(await verifyWebAuthn(good, pk.spki, ch, ORIGIN, ""), false);
  assert.equal(await verifyWebAuthn(good, null as unknown as string, ch, ORIGIN, RP), false);
});
