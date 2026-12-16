/**
 * Web Push with node:crypto only, no dependency:
 *
 * - RFC 8291 message encryption (the "aes128gcm" content coding of RFC 8188, one record): an ephemeral P-256 key per
 *   message, ECDH with the browser's key (p256dh), HKDF-SHA-256 with its 16-byte auth secret, AES-128-GCM.
 * - RFC 8292 VAPID: an ES256 JWT {aud: the push service's origin, exp, sub: our public https origin} and the
 *   "vapid t=<jwt>, k=<public key>" Authorization header. Apple's push service also wants sub to be a URL or
 *   mailto, exp at most a day ahead, and the same JWT reused for at least an hour (developer.apple.com, "Sending web
 *   push notifications in web apps and browsers").
 *
 * Keys are base64url without padding: the private key is the 32-byte P-256 scalar (VAPID_PRIVATE_KEY), the public
 * key the 65-byte uncompressed point the browser gets as applicationServerKey.
 */
import { ECDH, createCipheriv, createDecipheriv, createECDH, createPrivateKey, hkdfSync, sign, type KeyObject } from "node:crypto";

const B64URL = /^[A-Za-z0-9_-]*$/;
const te = new TextEncoder();

export function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/** Strict base64url (no padding, no other characters); throws on anything else. */
export function unb64u(text: string): Uint8Array {
  if (typeof text !== "string" || !B64URL.test(text) || text.length % 4 === 1) throw new Error("not base64url");
  return new Uint8Array(Buffer.from(text, "base64url"));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", ikm, salt, info, length));
}

/** A big-endian scalar left-padded to 32 bytes (node may hand back fewer when it starts with zero bytes). */
function pad32(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 32) return bytes;
  if (bytes.length > 32) throw new Error("not a P-256 private key");
  const out = new Uint8Array(32);
  out.set(bytes, 32 - bytes.length);
  return out;
}

/** True for a 65-byte uncompressed P-256 point that lies on the curve. */
export function isP256Point(bytes: Uint8Array): boolean {
  if (bytes.length !== 65 || bytes[0] !== 0x04) return false;
  try {
    ECDH.convertKey(Buffer.from(bytes), "prime256v1", undefined, undefined, "uncompressed");
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- RFC 8291 encryption

const KEY_INFO = te.encode("WebPush: info\0");
const CEK_INFO = te.encode("Content-Encoding: aes128gcm\0");
const NONCE_INFO = te.encode("Content-Encoding: nonce\0");
/** The record size we write: the RFC's example uses 4096; one record carries the whole (small) message. */
export const RECORD_SIZE = 4096;
/** What push services take in one message, header included (Apple, FCM, Mozilla: 4 KB). */
export const MAX_BODY = 4096;

export interface EncryptOptions {
  /** tests only: the application server's ephemeral key pair (RFC 8291 Appendix A); default: a fresh one */
  asPrivate?: Uint8Array;
  /** tests only: the 16-byte salt; default: random */
  salt?: Uint8Array;
  recordSize?: number;
}

/**
 * The request body for one push message: header (salt, record size, our ephemeral public key) then one encrypted
 * record (the plaintext, the 0x02 last-record delimiter, the 16-byte tag). `uaPublic` is the subscription's p256dh
 * (65 bytes), `authSecret` its auth (16 bytes).
 */
export function encryptPush(plaintext: Uint8Array, uaPublic: Uint8Array, authSecret: Uint8Array, opts: EncryptOptions = {}): Uint8Array<ArrayBuffer> {
  if (!isP256Point(uaPublic)) throw new Error("the subscription's p256dh is not a P-256 public key");
  if (authSecret.length !== 16) throw new Error("the subscription's auth secret must be 16 bytes");
  const rs = opts.recordSize ?? RECORD_SIZE;
  if (plaintext.length + 1 + 16 > rs || 86 + plaintext.length + 1 + 16 > MAX_BODY) throw new Error(`the message does not fit in one push message (${MAX_BODY} bytes)`);
  const ecdh = createECDH("prime256v1");
  if (opts.asPrivate) ecdh.setPrivateKey(Buffer.from(opts.asPrivate));
  else ecdh.generateKeys();
  const asPublic = new Uint8Array(ecdh.getPublicKey());
  const secret = new Uint8Array(ecdh.computeSecret(Buffer.from(uaPublic)));
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));
  if (salt.length !== 16) throw new Error("salt must be 16 bytes");
  const ikm = hkdf(secret, authSecret, concat(KEY_INFO, uaPublic, asPublic), 32);
  const cek = hkdf(ikm, salt, CEK_INFO, 16);
  const nonce = hkdf(ikm, salt, NONCE_INFO, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const record = concat(plaintext, Uint8Array.of(0x02));
  const sealed = concat(new Uint8Array(cipher.update(record)), new Uint8Array(cipher.final()), new Uint8Array(cipher.getAuthTag()));
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, sealed);
}

/** The receiving side (a browser does this): for tests and the e2e's fake push service. One record. */
export function decryptPush(body: Uint8Array, uaPrivate: Uint8Array, authSecret: Uint8Array): Uint8Array {
  if (body.length < 21) throw new Error("too short");
  const salt = body.subarray(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const sealed = body.subarray(21 + idlen);
  if (sealed.length > rs || sealed.length < 17) throw new Error("one record expected");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(uaPrivate));
  const uaPublic = new Uint8Array(ecdh.getPublicKey());
  const secret = new Uint8Array(ecdh.computeSecret(Buffer.from(asPublic)));
  const ikm = hkdf(secret, authSecret, concat(KEY_INFO, uaPublic, asPublic), 32);
  const cek = hkdf(ikm, salt, CEK_INFO, 16);
  const nonce = hkdf(ikm, salt, NONCE_INFO, 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const record = concat(new Uint8Array(decipher.update(sealed.subarray(0, sealed.length - 16))), new Uint8Array(decipher.final()));
  let end = record.length;
  while (end > 0 && record[end - 1] === 0) end--;
  if (end === 0 || record[end - 1] !== 0x02) throw new Error("not a last record");
  return record.subarray(0, end - 1);
}

// ---------------------------------------------------------------- RFC 8292 VAPID

export interface VapidKeys {
  /** 65-byte uncompressed public key, base64url: the browser's applicationServerKey and the header's k= */
  publicKey: string;
  /** for signing; never logged, never sent */
  key: KeyObject;
}

/** The VAPID key pair from the private scalar (base64url of 32 bytes). Throws a plain Error on a bad key. */
export function vapidKeys(privateB64: string): VapidKeys {
  let d: Uint8Array;
  try {
    d = unb64u(privateB64.trim());
  } catch {
    throw new Error("VAPID_PRIVATE_KEY must be base64url (scripts/vapid-keys.ts makes one)");
  }
  if (d.length !== 32) throw new Error("VAPID_PRIVATE_KEY must be 32 bytes, base64url (scripts/vapid-keys.ts makes one)");
  const ecdh = createECDH("prime256v1");
  try {
    ecdh.setPrivateKey(Buffer.from(d));
  } catch {
    throw new Error("VAPID_PRIVATE_KEY is not a valid P-256 key (scripts/vapid-keys.ts makes one)");
  }
  const pub = new Uint8Array(ecdh.getPublicKey());
  const key = createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: "jwk",
  });
  return { publicKey: b64u(pub), key };
}

/** A fresh VAPID pair: the private scalar and the public key, both base64url. */
export function newVapidPair(): { privateKey: string; publicKey: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { privateKey: b64u(pad32(new Uint8Array(ecdh.getPrivateKey()))), publicKey: b64u(new Uint8Array(ecdh.getPublicKey())) };
}

/** The signed JWT: header {typ: JWT, alg: ES256}, claims {aud, exp (seconds), sub}, raw r||s signature. */
export function vapidJwt(keys: VapidKeys, aud: string, sub: string, exp: number): string {
  const part = (v: unknown) => b64u(te.encode(JSON.stringify(v)));
  const input = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud, exp, sub })}`;
  const sig = new Uint8Array(sign("sha256", te.encode(input), { key: keys.key, dsaEncoding: "ieee-p1363" }));
  return `${input}.${b64u(sig)}`;
}

/** How long one JWT is reused (Apple: not refreshed more than once an hour) and how far ahead it expires (<= 24 h). */
export const JWT_REUSE_MS = 6 * 3_600_000;
export const JWT_LIFE_MS = 12 * 3_600_000;

/** The Authorization header per push service origin, one JWT per origin reused for JWT_REUSE_MS. */
export class Vapid {
  readonly keys: VapidKeys;
  readonly subject: string;
  private readonly cache = new Map<string, { jwt: string; made: number }>();

  constructor(keys: VapidKeys, subject: string) {
    this.keys = keys;
    this.subject = subject;
  }

  authorization(endpoint: URL, nowMs: number): string {
    const aud = endpoint.origin;
    let c = this.cache.get(aud);
    if (!c || nowMs - c.made >= JWT_REUSE_MS || nowMs < c.made) {
      c = { jwt: vapidJwt(this.keys, aud, this.subject, Math.floor((nowMs + JWT_LIFE_MS) / 1000)), made: nowMs };
      this.cache.set(aud, c);
      if (this.cache.size > 50) this.cache.delete(this.cache.keys().next().value!);
    }
    return `vapid t=${c.jwt}, k=${this.keys.publicKey}`;
  }
}
