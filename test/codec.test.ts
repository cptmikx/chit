import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { b64, BAD_TEXT_RE, canonical, eventHash, nameKey, sha256, signingBytes, textProblem, unb64, utf8, webauthnChallenge } from "../src/core/codec.ts";
import { ChainError } from "../src/core/errors.ts";
import type { SignedEvent, UnsignedEvent } from "../src/core/types.ts";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const isBadShape = (e: unknown): boolean => e instanceof ChainError && e.code === "bad_shape";

// ---------------------------------------------------------------- canonical

test("canonical: sorted keys, no whitespace, arrays in order", () => {
  assert.equal(canonical({ b: 1, a: [3, 1, 2], c: { z: true, y: false } }), '{"a":[3,1,2],"b":1,"c":{"y":false,"z":true}}');
  assert.equal(canonical([]), "[]");
  assert.equal(canonical({}), "{}");
  assert.equal(canonical("x"), '"x"');
  assert.equal(canonical(0), "0");
  assert.equal(canonical(-42), "-42");
  assert.equal(canonical(Number.MAX_SAFE_INTEGER), "9007199254740991");
  assert.equal(canonical(Number.MIN_SAFE_INTEGER), "-9007199254740991");
});

test("canonical: deterministic whatever the insertion order", () => {
  const a = { v: 1, group: "g", seq: 2, body: { paid: [{ m: "m1", amt: 5 }], desc: "x" } };
  const b = { body: { desc: "x", paid: [{ amt: 5, m: "m1" }] }, seq: 2, group: "g", v: 1 };
  assert.equal(canonical(a), canonical(b));
});

test("canonical: keys sort by UTF-16 code unit, not code point or locale", () => {
  // U+FF61 (one unit 0xFF61) vs U+1F600 (units 0xD83D 0xDE00): code unit order puts the emoji first.
  const s = canonical({ "｡": 1, "\u{1F600}": 2, B: 3, a: 4, "": 5, é: 6 });
  assert.equal(s, '{"":5,"B":3,"a":4,"é":6,"\u{1F600}":2,"｡":1}');
});

test("canonical: string escaping is exactly JSON.stringify", () => {
  const strs = ['q"b\\s', "\n\t\r\b\f", "\u0000\u001f\u007f", "  ", "\ud800 lone", "\udfff", "é漢\u{1F600}", "</script>"];
  for (const x of strs) {
    assert.equal(canonical(x), JSON.stringify(x));
    assert.equal(canonical({ [x]: x }), `{${JSON.stringify(x)}:${JSON.stringify(x)}}`);
  }
  assert.equal(canonical("\ud800"), '"\\ud800"');
});

test("canonical: undefined object properties are dropped", () => {
  assert.equal(canonical({ a: 1, b: undefined, c: { d: undefined } }), '{"a":1,"c":{}}');
});

test("canonical: rejections throw ChainError bad_shape", () => {
  const cyc: Record<string, unknown> = {};
  cyc.self = cyc;
  let deep: unknown = 1;
  for (let i = 0; i < 1000; i++) deep = [deep];
  const bads: unknown[] = [
    null,
    { a: null },
    [1, null],
    undefined,
    [undefined],
    [1, , 3], // sparse
    1.5,
    -0,
    { a: -0 },
    NaN,
    Infinity,
    -Infinity,
    2 ** 53,
    -(2 ** 53),
    1e300,
    10n,
    () => 1,
    Symbol("s"),
    new Date(0),
    new Uint8Array(2),
    new Map(),
    new (class X {})(),
    cyc,
    deep,
  ];
  for (const v of bads) assert.throws(() => canonical(v), isBadShape, `should reject ${String(typeof v)}`);
});

test("canonical: shared (non-cyclic) references are fine", () => {
  const x = { k: 1 };
  assert.equal(canonical({ a: x, b: [x, x] }), '{"a":{"k":1},"b":[{"k":1},{"k":1}]}');
});

test("canonical: null-prototype objects are plain objects", () => {
  const o = Object.create(null) as Record<string, unknown>;
  o.b = 2;
  o.a = 1;
  assert.equal(canonical(o), '{"a":1,"b":2}');
});

// ---------------------------------------------------------------- utf8, sha256

test("utf8 encodes UTF-8", () => {
  assert.equal(hex(utf8("aé漢\u{1F600}")), "61c3a9e6bca2f09f9880");
  assert.equal(utf8("").length, 0);
});

test("utf8 rejects lone surrogates (no silent U+FFFD); canonical output is always encodable", () => {
  for (const s of ["\ud800", "a\udc00", "\udbffA", "x\ud83d"]) assert.throws(() => utf8(s), isBadShape);
  assert.throws(() => utf8(5 as unknown as string), isBadShape);
  assert.equal(hex(utf8(canonical("\ud800"))), hex(new TextEncoder().encode('"\\ud800"')));
});

test("sha256 matches the FIPS 180-2 vectors", async () => {
  assert.equal(hex(await sha256(utf8("abc"))), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(hex(await sha256(new Uint8Array(0))), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("sha256 accepts a subarray view (hashes only the view)", async () => {
  const big = utf8("xxabcxx");
  assert.equal(hex(await sha256(big.subarray(2, 5))), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

// ---------------------------------------------------------------- base64url

test("b64: RFC 4648 vectors, url alphabet, no padding", () => {
  const vec: Array<[string, string]> = [
    ["", ""],
    ["f", "Zg"],
    ["fo", "Zm8"],
    ["foo", "Zm9v"],
    ["foob", "Zm9vYg"],
    ["fooba", "Zm9vYmE"],
    ["foobar", "Zm9vYmFy"],
  ];
  for (const [plain, enc] of vec) {
    assert.equal(b64(utf8(plain)), enc);
    assert.equal(Buffer.from(unb64(enc)).toString("utf8"), plain);
  }
  assert.equal(b64(Uint8Array.of(0xfb, 0xff, 0xbf)), "-_-_");
  assert.equal(b64(Uint8Array.of(0xfb, 0xff)), "-_8");
});

test("b64/unb64: round trips match Node's base64url for every length 0..100", () => {
  for (let n = 0; n <= 100; n++) {
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    const s = b64(bytes);
    assert.equal(s, Buffer.from(bytes).toString("base64url"));
    assert.deepEqual(unb64(s), bytes);
    assert.equal(b64(unb64(s)), s);
  }
});

test("b64: encodes only the view of a subarray", () => {
  const big = Uint8Array.of(1, 2, 3, 4, 5);
  assert.equal(b64(big.subarray(1, 3)), b64(Uint8Array.of(2, 3)));
});

test("unb64: strict, throws bad_shape", () => {
  const bads: unknown[] = [
    "A", // length 1 mod 4
    "AAAAA",
    "Zg==", // padding
    "Zg=",
    "Zm9v\n",
    " Zm9v",
    "Zm 9v",
    "ab+/", // standard alphabet
    "ab.c",
    "Zh", // non-zero trailing bits (Zg is canonical)
    "Zm9", // non-zero trailing bits (Zm8 is canonical)
    "AB",
    "AAB",
    "Zm9vé",
    "Zm9v\u0000",
    "ＡＡ", // fullwidth A
    123,
    null,
    undefined,
  ];
  for (const s of bads) assert.throws(() => unb64(s as string), isBadShape, `should reject ${JSON.stringify(s)}`);
  assert.equal(unb64("").length, 0);
  assert.deepEqual(unb64("AA"), Uint8Array.of(0));
  assert.deepEqual(unb64("AAA"), Uint8Array.of(0, 0));
});

test("unb64: every 2- and 3-char string with non-zero trailing bits is rejected", () => {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (let i = 0; i < 64; i++) {
    const s2 = "A" + A[i];
    if (i & 0x0f) assert.throws(() => unb64(s2), isBadShape);
    else assert.equal(b64(unb64(s2)), s2);
    const s3 = "AA" + A[i];
    if (i & 0x03) assert.throws(() => unb64(s3), isBadShape);
    else assert.equal(b64(unb64(s3)), s3);
  }
});

// ---------------------------------------------------------------- event bytes

const unsigned: UnsignedEvent = {
  v: 1,
  group: "g1",
  seq: 2,
  prev: "abc",
  ts: "2026-12-09T18:30:00.000Z",
  actor: "m1",
  type: "void",
  body: { seq: 1, reason: "typo" },
};

test("signingBytes: canonical event without sig; identical for unsigned and signed", async () => {
  const signed: SignedEvent = { ...unsigned, sig: { alg: "ed25519", key: "k", sig: "s" } };
  const want =
    '{"actor":"m1","body":{"reason":"typo","seq":1},"group":"g1","prev":"abc","seq":2,"ts":"2026-12-09T18:30:00.000Z","type":"void","v":1}';
  assert.equal(new TextDecoder().decode(signingBytes(unsigned)), want);
  assert.deepEqual(signingBytes(signed), signingBytes(unsigned));
  assert.ok("sig" in signed, "signingBytes must not mutate its input");
  assert.equal(await webauthnChallenge(unsigned), b64(await sha256(utf8(want))));
  assert.equal(await webauthnChallenge(signed as unknown as UnsignedEvent), await webauthnChallenge(unsigned));
});

test("signingBytes: rejects null inside an event", () => {
  const e = { ...unsigned, body: { seq: 1, reason: null } } as unknown as UnsignedEvent;
  assert.throws(() => signingBytes(e), isBadShape);
});

test("eventHash: covers the sig, independent of key order", async () => {
  const s1: SignedEvent = { ...unsigned, sig: { alg: "ed25519", key: "k", sig: "s1" } };
  const s2: SignedEvent = { ...unsigned, sig: { alg: "ed25519", key: "k", sig: "s2" } };
  const h1 = await eventHash(s1);
  assert.equal(h1, b64(await sha256(utf8(canonical(s1)))));
  assert.notEqual(h1, await eventHash(s2));
  const reordered = Object.fromEntries(Object.entries(s1).reverse()) as unknown as SignedEvent;
  assert.equal(await eventHash(reordered), h1);
  assert.equal(h1.length, 43);
});

// ---------------------------------------------------------------- text

test("textProblem: the fixed list of refused code units, by code unit, engine-independent", () => {
  const refused: Array<[number, number]> = [
    [0x0000, 0x001f], [0x007f, 0x009f], [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160],
    [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164],
    [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff9, 0xfffb],
  ];
  const isRefused = (c: number): boolean => refused.some(([lo, hi]) => c >= lo && c <= hi) || (c >= 0xd800 && c <= 0xdfff);
  // every BMP code unit, alone inside a word: refused exactly when listed (a lone surrogate is refused too)
  for (let c = 0; c <= 0xffff; c++) {
    const s = `a${String.fromCharCode(c)}b`;
    assert.equal(textProblem(s) !== null, isRefused(c), `U+${c.toString(16)}`);
  }
  // supplementary: tags and variation selectors U+E0000-E0FFF refused; emoji, CJK extension B and the rest fine
  for (const cp of [0xe0000, 0xe0001, 0xe007f, 0xe0100, 0xe01ef, 0xe0fff]) assert.ok(textProblem(`a${String.fromCodePoint(cp)}`), cp.toString(16));
  for (const cp of [0x1f600, 0x20000, 0xdffff, 0xe1000, 0x10ffff]) assert.equal(textProblem(`a${String.fromCodePoint(cp)}`), null, cp.toString(16));
  // leading/trailing ASCII space only; other spaces and inner spaces are fine
  for (const s of [" a", "a ", " ", "  a  "]) assert.match(textProblem(s)!, /space/);
  for (const s of ["a b", "", " a ", "　"]) assert.equal(textProblem(s), null, JSON.stringify(s));
  assert.match(textProblem("x\u202ey")!, /U\+202E/);
  assert.match(textProblem("x\udb40\udc41")!, /U\+E0041/);
  // no flags: nothing that depends on the engine's Unicode tables
  assert.equal(BAD_TEXT_RE.flags, "");
});

test("nameKey: ASCII letters fold, nothing else does", () => {
  assert.equal(nameKey("Ana MARÍA"), "ana marÍa");
  assert.equal(nameKey("ÉMILE"), "Émile");
  assert.notEqual(nameKey("ÉMILE"), nameKey("émile"));
  assert.equal(nameKey("İ"), "İ"); // toLowerCase would turn this into two code units
  assert.equal(nameKey(" Ben "), " ben "); // no trimming
  assert.equal(nameKey("M2"), "m2");
});
