// Web Push crypto (src/server/webpush.ts): RFC 8291 message encryption against the RFC's own example (Appendix A),
// a round trip, and the RFC 8292 VAPID token and header.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, createPublicKey, verify } from "node:crypto";
import { JWT_LIFE_MS, JWT_REUSE_MS, Vapid, b64u, decryptPush, encryptPush, isP256Point, newVapidPair, unb64u, vapidJwt, vapidKeys } from "../src/server/webpush.ts";

const u = (s: string) => unb64u(s.replace(/\s+/g, ""));
const text = (b: Uint8Array) => new TextDecoder().decode(b);

// RFC 8291, Appendix A (whitespace removed as the RFC says)
const A = {
  plaintext: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  header: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ciphertext: "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

test("RFC 8291 Appendix A: the same key, salt and secret give the RFC's message byte for byte", () => {
  const body = encryptPush(u(A.plaintext), u(A.uaPublic), u(A.auth), { asPrivate: u(A.asPrivate), salt: u(A.salt) });
  assert.equal(b64u(body), A.body);
  assert.equal(body.length, 144);
  assert.equal(b64u(body.subarray(0, 86)), A.header);
  assert.equal(b64u(body.subarray(86)), A.ciphertext);
  // and the receiving side reads it back
  assert.equal(text(decryptPush(u(A.body), u(A.uaPrivate), u(A.auth))), "When I grow up, I want to be a watermelon");
});

function device() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { pub: new Uint8Array(ecdh.getPublicKey()), priv: new Uint8Array(ecdh.getPrivateKey()), auth: crypto.getRandomValues(new Uint8Array(16)) };
}

test("encrypt then decrypt: any size that fits one record, a fresh key and salt each time, tampering fails", () => {
  const d = device();
  for (const n of [0, 1, 200, 3993]) {
    const msg = crypto.getRandomValues(new Uint8Array(n));
    const a = encryptPush(msg, d.pub, d.auth);
    const b = encryptPush(msg, d.pub, d.auth);
    assert.notEqual(b64u(a), b64u(b), "each message has its own salt and key");
    assert.deepEqual(decryptPush(a, d.priv, d.auth), msg);
    assert.equal(a.length, 86 + n + 1 + 16);
  }
  const sealed = encryptPush(new TextEncoder().encode("Ben added Dinner"), d.pub, d.auth);
  const bad = sealed.slice();
  bad[100] = bad[100]! ^ 1;
  assert.throws(() => decryptPush(bad, d.priv, d.auth));
  assert.throws(() => decryptPush(sealed, d.priv, crypto.getRandomValues(new Uint8Array(16))), "another auth secret can't read it");
  // more than a push service takes (4096 bytes with the header), a key off the curve, a short auth secret
  assert.throws(() => encryptPush(new Uint8Array(3994), d.pub, d.auth), /4096 bytes/);
  const off = d.pub.slice();
  off[64] = off[64]! ^ 1;
  assert.equal(isP256Point(off), false);
  assert.throws(() => encryptPush(new Uint8Array(1), off, d.auth), /P-256/);
  assert.throws(() => encryptPush(new Uint8Array(1), d.pub, d.auth.subarray(0, 15)), /16 bytes/);
});

test("VAPID (RFC 8292): an ES256 JWT for the push service's origin, our https origin as contact, the vapid header", () => {
  const pair = newVapidPair();
  const keys = vapidKeys(pair.privateKey);
  assert.equal(keys.publicKey, pair.publicKey);
  assert.equal(unb64u(keys.publicKey).length, 65);
  assert.equal(unb64u(keys.publicKey)[0], 4);

  const now = Date.UTC(2026, 11, 16, 12);
  const vapid = new Vapid(keys, "https://chit.example");
  const auth = vapid.authorization(new URL("https://web.push.apple.com/QGuQyavXutnMH-1/abc"), now);
  const m = /^vapid t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/.exec(auth);
  assert.ok(m, auth);
  assert.equal(m[2], keys.publicKey);
  const [h, c, s] = m[1]!.split(".") as [string, string, string];
  assert.deepEqual(JSON.parse(text(unb64u(h))), { typ: "JWT", alg: "ES256" });
  const claims = JSON.parse(text(unb64u(c)));
  assert.deepEqual(Object.keys(claims).sort(), ["aud", "exp", "sub"]);
  assert.equal(claims.aud, "https://web.push.apple.com", "aud: the push service's origin, no path");
  assert.equal(claims.sub, "https://chit.example", "sub: our public origin, never an email");
  assert.ok(claims.exp > now / 1000 && claims.exp <= now / 1000 + 24 * 3600, "exp within a day (Apple and RFC 8292)");
  assert.equal(claims.exp, Math.floor((now + JWT_LIFE_MS) / 1000));
  // the signature: raw r||s (64 bytes) over "header.claims", checks with the public key
  const sig = unb64u(s);
  assert.equal(sig.length, 64);
  const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(unb64u(keys.publicKey).subarray(1, 33)), y: b64u(unb64u(keys.publicKey).subarray(33)) }, format: "jwk" });
  assert.ok(verify("sha256", new TextEncoder().encode(`${h}.${c}`), { key: pub, dsaEncoding: "ieee-p1363" }, sig));

  // one token per origin, kept at least an hour (Apple: not refreshed more often), then a new one
  assert.equal(vapid.authorization(new URL("https://web.push.apple.com/other"), now + 3_600_000), auth);
  assert.notEqual(vapid.authorization(new URL("https://fcm.googleapis.com/fcm/send/x"), now), auth);
  assert.ok(JWT_REUSE_MS >= 3_600_000 && JWT_REUSE_MS < JWT_LIFE_MS);
  assert.notEqual(vapid.authorization(new URL("https://web.push.apple.com/x"), now + JWT_REUSE_MS), auth);
  assert.equal(vapidJwt(keys, "https://a.example", "https://b.example", 1).split(".").length, 3);
});

test("VAPID keys: a bad VAPID_PRIVATE_KEY is refused with a plain sentence", () => {
  assert.throws(() => vapidKeys("not base64!"), /base64url/);
  assert.throws(() => vapidKeys(b64u(new Uint8Array(31).fill(1))), /32 bytes/);
  assert.throws(() => vapidKeys(b64u(new Uint8Array(32))), /not a valid P-256 key/);
  assert.throws(() => unb64u("abc="), /base64url/);
  // a scalar that starts with zero bytes still makes a 32-byte key
  for (let i = 0; i < 20; i++) assert.equal(unb64u(newVapidPair().privateKey).length, 32);
});
