// Bytes: canonical JSON, UTF-8, base64url, SHA-256, and the bytes an event is signed and hashed over.
// Runs unchanged in Node 24 and browsers: globalThis.crypto.subtle and TextEncoder only.

import type { B64, SignedEvent, UnsignedEvent } from "./types.ts";
import { ChainError } from "./errors.ts";

/** Deeper than any event can be; stops stack overflows on hostile input with a ChainError instead of a RangeError. */
const MAX_DEPTH = 64;

function bad(message: string): never {
  throw new ChainError("bad_shape", message);
}

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit, no whitespace, JSON.stringify string escaping, safe
 * integers only (no -0), undefined object properties dropped, null / undefined anywhere else rejected, arrays in
 * order. Only plain objects, arrays, strings, safe integers and booleans are accepted.
 */
export function canonical(value: unknown): string {
  return enc(value, 0, []);
}

function enc(v: unknown, depth: number, stack: object[]): string {
  switch (typeof v) {
    case "string":
      return JSON.stringify(v);
    case "number":
      if (!Number.isSafeInteger(v) || Object.is(v, -0)) bad(`canonical: number ${String(v)} is not a safe integer`);
      return String(v);
    case "boolean":
      return v ? "true" : "false";
    case "object":
      break;
    default:
      bad(`canonical: ${typeof v} is not allowed`);
  }
  if (v === null) bad("canonical: null is not allowed");
  if (depth >= MAX_DEPTH) bad("canonical: nested too deep");
  if (stack.includes(v)) bad("canonical: cycle");
  stack.push(v);
  let out: string;
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (let i = 0; i < v.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(v, i)) bad("canonical: sparse array");
      const x: unknown = v[i];
      if (x === undefined) bad("canonical: undefined in array");
      parts.push(enc(x, depth + 1, stack));
    }
    out = "[" + parts.join(",") + "]";
  } else {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) bad("canonical: only plain objects are allowed");
    const rec = v as Record<string, unknown>;
    const keys = Object.keys(rec).sort(cmpUtf16);
    const parts: string[] = [];
    for (const k of keys) {
      const x = rec[k];
      if (x === undefined) continue;
      parts.push(JSON.stringify(k) + ":" + enc(x, depth + 1, stack));
    }
    out = "{" + parts.join(",") + "}";
  }
  stack.pop();
  return out;
}

/** Plain code-unit comparison (what `<` does on strings), never locale-aware. */
function cmpUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const ENCODER = new TextEncoder();

/** A lone (unpaired) UTF-16 surrogate: TextEncoder would silently turn it into U+FFFD. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** UTF-8 bytes of a well-formed string. Throws bad_shape on a lone surrogate, so the encoding is one-to-one
 * (canonical() output never has one: JSON.stringify escapes them). */
export function utf8(s: string): Uint8Array<ArrayBuffer> {
  if (typeof s !== "string") bad("utf8: not a string");
  if (LONE_SURROGATE.test(s)) bad("utf8: lone surrogate");
  return ENCODER.encode(s);
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DECODE: Int16Array = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) t[ALPHABET.charCodeAt(i)] = i;
  return t;
})();

/** base64url, no padding. */
export function b64(bytes: Uint8Array): B64 {
  if (!(bytes instanceof Uint8Array)) bad("base64url: expected bytes");
  let out = "";
  const n = bytes.length;
  let i = 0;
  for (; i + 3 <= n; i += 3) {
    const x = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += ALPHABET[(x >> 18) & 63]! + ALPHABET[(x >> 12) & 63]! + ALPHABET[(x >> 6) & 63]! + ALPHABET[x & 63]!;
  }
  const rest = n - i;
  if (rest === 1) {
    const x = bytes[i]! << 16;
    out += ALPHABET[(x >> 18) & 63]! + ALPHABET[(x >> 12) & 63]!;
  } else if (rest === 2) {
    const x = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += ALPHABET[(x >> 18) & 63]! + ALPHABET[(x >> 12) & 63]! + ALPHABET[(x >> 6) & 63]!;
  }
  return out;
}

/**
 * Strict base64url decode: alphabet A-Z a-z 0-9 - _ only, no padding, no whitespace, and the unused trailing bits
 * must be zero, so every byte string has exactly one accepted encoding (b64(unb64(s)) === s). Throws bad_shape.
 */
export function unb64(s: B64): Uint8Array<ArrayBuffer> {
  if (typeof s !== "string") bad("base64url: not a string");
  const len = s.length;
  const tail = len % 4;
  if (tail === 1) bad("base64url: bad length");
  const out = new Uint8Array(Math.floor(len / 4) * 3 + (tail === 0 ? 0 : tail - 1));
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    const d = c < 128 ? DECODE[c]! : -1;
    if (d < 0) bad("base64url: bad character");
    acc = ((acc << 6) | d) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  // Leftover bits (2 or 4) must be zero: otherwise two strings decode to the same bytes.
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) bad("base64url: non-canonical trailing bits");
  return out;
}

/** A private copy as a plain ArrayBuffer-backed view: what WebCrypto wants, safe from later mutation. */
export function own(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!(bytes instanceof Uint8Array)) bad("expected bytes");
  const c = new Uint8Array(bytes.length);
  c.set(bytes);
  return c;
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", own(bytes)));
}

/** utf8(canonical(event without `sig`)). */
export function signingBytes(e: UnsignedEvent | SignedEvent): Uint8Array<ArrayBuffer> {
  if (typeof e !== "object" || e === null || Array.isArray(e)) bad("event: not an object");
  const rest: Record<string, unknown> = { ...(e as unknown as Record<string, unknown>) };
  delete rest.sig;
  return utf8(canonical(rest));
}

/** b64url(sha256(utf8(canonical(signed event, `sig` included)))). */
export async function eventHash(e: SignedEvent): Promise<B64> {
  return b64(await sha256(utf8(canonical(e))));
}

/** b64url(sha256(signingBytes(e))): the WebAuthn challenge a passkey signs for this event. */
export async function webauthnChallenge(e: UnsignedEvent): Promise<B64> {
  return b64(await sha256(signingBytes(e)));
}

// ---------------------------------------------------------------- text

/**
 * What names, labels and every free-text field in an event may not contain. One fixed list of code units, so every
 * JS engine gives the same answer whatever Unicode version it knows (no \p{..} classes, no `u` flag, no
 * toLowerCase / normalize / trim on non-ASCII): C0 and C1 controls and DEL; soft hyphen; combining grapheme joiner;
 * Arabic letter mark; Hangul fillers (U+115F, U+1160, U+3164, U+FFA0); Khmer inherent vowels; Mongolian variation
 * selectors and vowel separator; zero-width space, joiners, LRM/RLM; line and paragraph separators and the bidi
 * embeddings and overrides (U+2028-202E); word joiner, invisible operators, bidi isolates and the deprecated format
 * characters (U+2060-206F); variation selectors (U+FE00-FE0F); the BOM / zero-width no-break space; interlinear
 * annotation marks (U+FFF9-FFFB); tags and supplementary variation selectors (U+E0000-E0FFF, as surrogate pairs);
 * a lone (unpaired) surrogate; and a leading or trailing ASCII space.
 */
export const BAD_TEXT_RE = new RegExp(
  "[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f" +
    "\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff9-\\ufffb]" +
    "|[\\udb40-\\udb43][\\udc00-\\udfff]" +
    "|[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]" +
    "|^ | $",
);

/** null if `s` is clean text (see BAD_TEXT_RE), else what is wrong with it, for an error message. */
export function textProblem(s: string): string | null {
  const m = BAD_TEXT_RE.exec(s);
  if (!m) return null;
  if (m[0] === " ") return "must not start or end with a space";
  const cu = m[0].charCodeAt(0);
  const code = m[0].length === 2 ? 0x10000 + ((cu - 0xd800) << 10) + (m[0].charCodeAt(1) - 0xdc00) : cu;
  return `must not contain control, invisible or text-direction characters (U+${code.toString(16).toUpperCase().padStart(4, "0")})`;
}

/** The key two names are compared by: ASCII A-Z lowered to a-z, nothing else (engine-independent). */
export function nameKey(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}
