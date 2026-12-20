// Signatures: ed25519 session keys and WebAuthn (P-256) passkeys. WebCrypto only, so the same code runs on the
// server (Node 24) and in the dashboard.

import type { B64, MemberId, SigEd25519, SignedEvent, SigWebAuthn, UnsignedEvent } from "./types.ts";
import { ChainError } from "./errors.ts";
import { b64, canonical, own, sha256, signingBytes, unb64, utf8 } from "./codec.ts";

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;

// ---------------------------------------------------------------- ed25519

/** PKCS#8 wrapper for a raw 32-byte Ed25519 seed (RFC 8410). */
const PKCS8_PREFIX = Uint8Array.of(
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
);

function checkSeed(seed: Uint8Array): void {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new ChainError("bad_shape", "ed25519 seed must be 32 bytes");
}

async function importSeed(seed: Uint8Array, extractable: boolean): Promise<CryptoKey> {
  checkSeed(seed);
  const der = new Uint8Array(PKCS8_PREFIX.length + 32);
  der.set(PKCS8_PREFIX, 0);
  der.set(seed, PKCS8_PREFIX.length);
  try {
    return await subtle().importKey("pkcs8", der, { name: "Ed25519" }, extractable, ["sign"]);
  } finally {
    der.fill(0);
  }
}

/** 32-byte seed -> 32-byte public key. */
export async function ed25519PublicKey(seed: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const key = await importSeed(seed, true);
  const jwk = await subtle().exportKey("jwk", key);
  if (typeof jwk.x !== "string") throw new ChainError("bad_shape", "ed25519: no public key in JWK");
  const pub = unb64(jwk.x);
  if (pub.length !== 32) throw new ChainError("bad_shape", "ed25519: public key is not 32 bytes");
  return pub;
}

export async function ed25519Sign(seed: Uint8Array, msg: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const key = await importSeed(seed, false);
  return new Uint8Array(await subtle().sign({ name: "Ed25519" }, key, own(msg)));
}

const P25519 = (1n << 255n) - 19n;
/** Group order L. */
const L25519 = (1n << 252n) + 27742317777372353535851937790883648493n;
/** y coordinates (sign bit cleared) of the points of order 1, 2, 4 and 8: keys that would make forgeries trivial. */
const SMALL_ORDER_Y: readonly bigint[] = [
  0n,
  1n,
  P25519 - 1n,
  leToBig(hex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05")),
  leToBig(hex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a")),
];

function hex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function leToBig(b: Uint8Array): bigint {
  let x = 0n;
  for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i]!);
  return x;
}

function beToBig(b: Uint8Array): bigint {
  let x = 0n;
  for (let i = 0; i < b.length; i++) x = (x << 8n) | BigInt(b[i]!);
  return x;
}

/**
 * Verify an Ed25519 signature. On top of WebCrypto, rejects what implementations disagree on, so the server and
 * every browser give the same answer: a public key with a non-canonical encoding or of small order, a
 * non-canonical or small-order R, and S >= L. Never throws.
 */
export async function ed25519Verify(pub: Uint8Array, sig: Uint8Array, msg: Uint8Array): Promise<boolean> {
  try {
    if (!(pub instanceof Uint8Array) || !(sig instanceof Uint8Array) || !(msg instanceof Uint8Array)) return false;
    if (pub.length !== 32 || sig.length !== 64) return false;
    const a = own(pub);
    const s = own(sig);
    const aY = leToBig(a) & ((1n << 255n) - 1n);
    if (aY >= P25519) return false;
    if (SMALL_ORDER_Y.includes(aY)) return false;
    const rY = leToBig(s.subarray(0, 32)) & ((1n << 255n) - 1n);
    if (rY >= P25519) return false;
    // R of small order: cofactorless and cofactored verifiers disagree on these, so refuse them outright
    if (SMALL_ORDER_Y.includes(rY)) return false;
    if (leToBig(s.subarray(32)) >= L25519) return false;
    const key = await subtle().importKey("raw", a, { name: "Ed25519" }, false, ["verify"]);
    return await subtle().verify({ name: "Ed25519" }, key, s, own(msg));
  } catch {
    return false;
  }
}

/** Sign with a session seed: sig = {alg: "ed25519", key: public key, sig: ed25519(signingBytes(e))}. */
export async function signEventWithSeed(e: UnsignedEvent, seed: Uint8Array): Promise<SignedEvent> {
  const msg = signingBytes(e);
  const [pub, s] = await Promise.all([ed25519PublicKey(seed), ed25519Sign(seed, msg)]);
  const sig: SigEd25519 = { alg: "ed25519", key: b64(pub), sig: b64(s) };
  return { ...e, sig } as SignedEvent;
}

// ---------------------------------------------------------------- passkeys

/** pkh = b64url(sha256(SPKI DER)). Throws bad_shape on bad base64url. */
export async function pkhOf(spki: B64): Promise<B64> {
  return b64(await sha256(unb64(spki)));
}

/** What an invite key signs to admit a passkey: utf8(`chit-join:${group}:${member}:${pkh}`). */
export function joinMessage(group: string, member: MemberId, pkh: B64): Uint8Array<ArrayBuffer> {
  return utf8(`chit-join:${group}:${member}:${pkh}`);
}

/**
 * What a connector link's own seed signs so its owner can add it to another of their groups (a "link proof", v2):
 * bound to that group, the member who delegates it there, and the delegate's own time, so a proof is good for one
 * delegate only. Made in the browser from a pasted link, the seed held in memory just for this; nothing is stored.
 * canonical(["chit-link-reuse/v2", key, group, actor, ts]): a JSON array, never an event's signing bytes (an object).
 */
export function linkReuseMessage(key: B64, group: string, actor: MemberId, ts: string): Uint8Array<ArrayBuffer> {
  return utf8(canonical(["chit-link-reuse/v2", key, group, actor, ts]));
}

/** What a passkey proves outside the record: this device keeps the person's ticks (and lists their tabs), or gets their
 * notifications. */
export type ProofFor = "device" | "notify";

/**
 * The challenge a passkey signs to prove that, from the server's `nonce`: b64url(sha256(canonical(["chit-proof/v1",
 * what, group, nonce]))). The page works it out itself, so the server never chooses the bytes that get signed: an
 * entry's challenge is the hash of a JSON object (signingBytes), this one of a JSON array.
 */
export async function proofChallenge(what: ProofFor, group: string, nonce: string): Promise<B64> {
  return b64(await sha256(utf8(canonical(["chit-proof/v1", what, group, nonce]))));
}

/** P-256 group order n, and n/2 rounded down: the largest s a (low-S) signature may have. */
const N_P256 = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_N_P256 = N_P256 >> 1n;

/** What every uncompressed P-256 SubjectPublicKeyInfo starts with (27 bytes): SEQUENCE { SEQUENCE { id-ecPublicKey,
 * prime256v1 }, BIT STRING (66 bytes, 0 unused bits) { 0x04 = uncompressed point ... } }. X and Y follow. */
const P256_SPKI_PREFIX = hex("3059301306072a8648ce3d020106082a8648ce3d03010703420004");

/** True only for the 91-byte uncompressed P-256 SPKI (prefix + 32-byte X + 32-byte Y): the one encoding browsers
 * hand out. Compressed (0x02/0x03) and hybrid (0x06/0x07) encodings of the same key are refused, so one key has one
 * pkh. Whether the point is on the curve is left to the key import. */
export function isP256Spki(spki: Uint8Array): boolean {
  if (!(spki instanceof Uint8Array) || spki.length !== 91) return false;
  for (let i = 0; i < P256_SPKI_PREFIX.length; i++) if (spki[i] !== P256_SPKI_PREFIX[i]) return false;
  return true;
}

/** One DER INTEGER at `at`, strictly: short-form length, minimal, positive, 1..32 bytes after one leading zero,
 * 0 < value < n. Returns the value and the offset after it, or null. */
function derInt(d: Uint8Array, at: number, end: number): { x: bigint; next: number } | null {
  if (at + 2 > end || d[at] !== 0x02) return null;
  const len = d[at + 1]!;
  if (len === 0 || len > 33) return null; // also rules out long-form lengths (>= 0x80)
  const start = at + 2;
  const next = start + len;
  if (next > end) return null;
  let body = d.subarray(start, next);
  if (body[0]! & 0x80) return null; // negative
  if (body[0] === 0x00) {
    if (len === 1) return null; // zero
    if (!(body[1]! & 0x80)) return null; // non-minimal leading zero
    body = body.subarray(1);
  }
  if (body.length > 32) return null;
  const x = beToBig(body);
  if (x === 0n || x >= N_P256) return null;
  return { x, next };
}

/** Strict DER ECDSA-Sig-Value (SEQUENCE { r INTEGER, s INTEGER }, nothing after), each 0 < x < n, or null. */
function parseDer(der: Uint8Array): { r: bigint; s: bigint } | null {
  if (!(der instanceof Uint8Array) || der.length < 8 || der[0] !== 0x30) return null;
  const len = der[1]!;
  if (len >= 0x80) return null; // at most 70 content bytes, so a long-form length is never minimal
  if (2 + len !== der.length) return null;
  const r = derInt(der, 2, der.length);
  if (!r) return null;
  const s = derInt(der, r.next, der.length);
  if (!s || s.next !== der.length) return null;
  return { r: r.x, s: s.x };
}

function bigTo32(x: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--, x >>= 8n) out[i] = Number(x & 0xffn);
  return out;
}

/** Minimal DER INTEGER of 0 < x < 2^256: no leading zero bytes, one 0x00 added when the top bit is set. */
function derIntBytes(x: bigint): number[] {
  const b = Array.from(bigTo32(x));
  while (b.length > 1 && b[0] === 0) b.shift();
  if (b[0]! & 0x80) b.unshift(0);
  return [0x02, b.length, ...b];
}

/** Strict DER with a low S (s <= n/2) -> raw r||s, or null. A high-S signature is refused: (r, s) and (r, n - s)
 * both verify, and Chit wants exactly one accepted encoding per signature. */
export function derToRaw(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const p = parseDer(der);
  if (!p || p.s > HALF_N_P256) return null;
  const raw = new Uint8Array(64);
  raw.set(bigTo32(p.r), 0);
  raw.set(bigTo32(p.s), 32);
  return raw;
}

/**
 * An authenticator's DER signature in the form Chit accepts: if s > n/2, s becomes n - s (an equally valid
 * signature of the same message), then re-encoded as strict DER. The browser (web/passkey.ts) and the tests call
 * this before building a SigWebAuthn. Throws bad_shape if `der` is not a strict DER P-256 ECDSA signature.
 */
export function lowS(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const p = parseDer(der);
  if (!p) throw new ChainError("bad_shape", "the passkey's signature is not a DER-encoded P-256 ECDSA signature");
  const s = p.s > HALF_N_P256 ? N_P256 - p.s : p.s;
  const content = [...derIntBytes(p.r), ...derIntBytes(s)];
  return Uint8Array.from([0x30, content.length, ...content]);
}

function eqBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Verify a WebAuthn assertion (docs/DESIGN.md "Bytes"): client data is a webauthn.get for exactly this challenge
 * and origin (and not cross-origin); authenticator data is for this RP ID with user presence; the strict-DER, low-S
 * signature verifies under the SPKI (uncompressed P-256, 91 bytes) over auth_data || sha256(client_data). Never
 * throws: false on anything malformed.
 * The caller checks that sig.cred is the member's credential id.
 */
export async function verifyWebAuthn(
  sig: SigWebAuthn,
  spki: B64,
  challenge: B64,
  origin: string,
  rpId: string,
): Promise<boolean> {
  try {
    if (typeof sig !== "object" || sig === null || sig.alg !== "webauthn") return false;
    if (typeof sig.cred !== "string" || typeof sig.auth_data !== "string") return false;
    if (typeof sig.client_data !== "string" || typeof sig.sig !== "string") return false;
    if (typeof spki !== "string" || typeof challenge !== "string" || challenge === "") return false;
    if (typeof origin !== "string" || origin === "" || typeof rpId !== "string" || rpId === "") return false;

    // client data
    const cdBytes = unb64(sig.client_data);
    const cd: unknown = JSON.parse(DECODER.decode(cdBytes));
    if (typeof cd !== "object" || cd === null || Array.isArray(cd)) return false;
    const c = cd as Record<string, unknown>;
    if (c.type !== "webauthn.get") return false;
    if (c.challenge !== challenge) return false;
    if (c.origin !== origin) return false;
    if (c.crossOrigin !== undefined && c.crossOrigin !== false) return false;

    // authenticator data
    const ad = unb64(sig.auth_data);
    if (ad.length < 37) return false;
    if (!eqBytes(ad.subarray(0, 32), await sha256(utf8(rpId)))) return false;
    if ((ad[32]! & 0x01) === 0) return false;

    // signature
    const raw = derToRaw(unb64(sig.sig));
    if (!raw) return false;
    const spkiBytes = unb64(spki);
    if (!isP256Spki(spkiBytes)) return false;
    const key = await subtle().importKey("spki", own(spkiBytes), { name: "ECDSA", namedCurve: "P-256" }, false, [
      "verify",
    ]);
    const cdHash = await sha256(cdBytes);
    const signed = new Uint8Array(ad.length + 32);
    signed.set(ad, 0);
    signed.set(cdHash, ad.length);
    return await subtle().verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, signed);
  } catch {
    return false;
  }
}
