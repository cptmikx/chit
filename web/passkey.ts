// Passkeys (WebAuthn, P-256) and fresh ed25519 keys, in the browser.
import type { B64, MemberId, PasskeyRef, SignedEvent, SigWebAuthn, State, UnsignedEvent } from "../src/core/types.ts";
import { saveLink } from "./store.ts";
import { b64, unb64, webauthnChallenge } from "../src/core/codec.ts";
import { ed25519PublicKey, ed25519Sign, isP256Spki, linkReuseMessage, lowS, proofChallenge, type ProofFor } from "../src/core/crypto.ts";

/** A copy whose buffer is a plain ArrayBuffer (what the DOM BufferSource types want). */
function bs(u: Uint8Array): Uint8Array<ArrayBuffer> {
  const c = new Uint8Array(u.length);
  c.set(u);
  return c;
}

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function randomB64(n: number): B64 {
  return b64(randomBytes(n));
}

/** null when passkeys can work here, else what to do. */
export function passkeyProblem(): string | null {
  if (!window.isSecureContext) return "Passkeys need a secure (https) page. Open the link exactly as you were sent it.";
  if (typeof window.PublicKeyCredential !== "function" || !navigator.credentials) {
    return "This browser can't make a passkey. Open the link in Safari or Chrome.";
  }
  const proto = (window as unknown as { AuthenticatorAttestationResponse?: { prototype: object } }).AuthenticatorAttestationResponse?.prototype;
  if (!proto || typeof (proto as { getPublicKey?: unknown }).getPublicKey !== "function") {
    return "This browser is too old for these passkeys. Update it, or open the link in Safari or Chrome.";
  }
  return null;
}

let ed25519Ok: Promise<boolean> | null = null;
/** Whether WebCrypto has Ed25519 (needed to check signatures and to make connector links). */
export function ed25519Supported(): Promise<boolean> {
  ed25519Ok ??= (async () => {
    try {
      const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
      return !!kp.publicKey;
    } catch {
      return false;
    }
  })();
  return ed25519Ok;
}

export const ED25519_MISSING =
  "This browser can't check Ed25519 signatures. Update it (Safari 17+, Chrome 137+, Firefox 129+), or open the link in Safari or Chrome, not inside another app.";

/** A readable message for a WebAuthn failure. */
export function passkeyErrorMessage(err: unknown, doing: string): string {
  const name = err instanceof DOMException ? err.name : err instanceof Error ? err.name : "";
  switch (name) {
    case "NotAllowedError":
      return `The passkey check was cancelled or timed out while ${doing}. Tap the button to try again.`;
    case "InvalidStateError":
      return "This phone already has a passkey for this. Try again, or use another device.";
    case "SecurityError":
      return "The browser blocked the passkey for this address. Open the link exactly as you were sent it.";
    case "NotSupportedError":
      return "This phone's passkeys don't support the key type Chit needs (P-256). Try Safari or Chrome on an up-to-date phone.";
    case "AbortError":
      return `The passkey request was interrupted while ${doing}. Tap to try again.`;
    default:
      return err instanceof Error && err.message ? `Passkey problem while ${doing}: ${err.message}` : `Passkey problem while ${doing}.`;
  }
}

/** Make a new passkey on this phone. Its user name is "<person> · <group>" so the phone's list stays readable. */
export async function createPasskey(person: string, groupName: string): Promise<PasskeyRef> {
  const label = `${person} · ${groupName}`;
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { id: location.hostname, name: "Chit" },
      user: { id: randomBytes(16), name: label, displayName: label },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      attestation: "none",
      challenge: randomBytes(32),
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No passkey was made.");
  const resp = cred.response as AuthenticatorAttestationResponse;
  if (resp.getPublicKeyAlgorithm() !== -7) {
    throw new Error("This passkey uses a key type Chit can't check (it needs P-256). Try Safari or Chrome.");
  }
  const spki = resp.getPublicKey();
  if (!spki) throw new Error("The browser did not hand over the passkey's public key. Try Safari or Chrome.");
  if (!isP256Spki(new Uint8Array(spki))) {
    throw new Error("The browser handed over the passkey's key in a form Chit can't use. Try Safari or Chrome.");
  }
  return { cred: b64(new Uint8Array(cred.rawId)), spki: b64(new Uint8Array(spki)) };
}

/** Sign an event with the passkey `cred` (one passkey check). The challenge is sha256(signingBytes(event)). */
export async function signWithPasskey(event: UnsignedEvent, cred: B64): Promise<SignedEvent> {
  const challenge = unb64(await webauthnChallenge(event));
  const a = (await navigator.credentials.get({
    publicKey: {
      challenge: bs(challenge),
      allowCredentials: [{ id: bs(unb64(cred)), type: "public-key" }],
      rpId: location.hostname,
      userVerification: "preferred",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!a) throw new Error("No signature came back from the passkey.");
  const r = a.response as AuthenticatorAssertionResponse;
  return {
    ...event,
    sig: {
      alg: "webauthn",
      cred: b64(new Uint8Array(a.rawId)),
      auth_data: b64(new Uint8Array(r.authenticatorData)),
      client_data: b64(new Uint8Array(r.clientDataJSON)),
      // authenticators return s > n/2 about half the time; Chit accepts only the low-S form of the same signature
      sig: b64(lowS(new Uint8Array(r.signature))),
    },
  } as SignedEvent;
}

/**
 * The person's passkey proves this device is theirs (src/server/proof.ts): it signs a challenge this page works out
 * from what the proof is for, the group and the server's one-time `nonce`, never bytes the server chose. With `cred`,
 * only that passkey is offered; without, the person picks one (a device that doesn't know them yet). One Face ID.
 */
export async function provePasskey(what: ProofFor, group: string, nonce: string, cred?: B64): Promise<SigWebAuthn> {
  const challenge = await proofChallenge(what, group, nonce);
  const a = (await navigator.credentials.get({
    publicKey: {
      challenge: bs(unb64(challenge)),
      ...(cred ? { allowCredentials: [{ id: bs(unb64(cred)), type: "public-key" as const }] } : {}),
      rpId: location.hostname,
      userVerification: "preferred",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!a) throw new Error("No passkey was picked.");
  const r = a.response as AuthenticatorAssertionResponse;
  return {
    alg: "webauthn",
    cred: b64(new Uint8Array(a.rawId)),
    auth_data: b64(new Uint8Array(r.authenticatorData)),
    client_data: b64(new Uint8Array(r.clientDataJSON)),
    sig: b64(lowS(new Uint8Array(r.signature))),
  };
}

/** Ask the phone for any Chit passkey it has for this site; returns its credential id. */
export async function pickPasskey(): Promise<B64> {
  const a = (await navigator.credentials.get({
    publicKey: {
      challenge: randomBytes(32),
      rpId: location.hostname,
      userVerification: "preferred",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!a) throw new Error("No passkey was picked.");
  return b64(new Uint8Array(a.rawId));
}

/**
 * A connector link's reuse proof (v2): its own seed signs that it may be added to `group` by `actor` in the delegate
 * of time `ts`, and nothing else. Made from a link the person pasted, right before the passkey signs that delegate;
 * the caller wipes the seed after. Never stored.
 */
export async function linkReuseProof(seed: Uint8Array, key: B64, group: string, actor: MemberId, ts: string): Promise<B64> {
  return b64(await ed25519Sign(seed, linkReuseMessage(key, group, actor, ts)));
}

/**
 * Remember, without any secret, that this phone made or added a connector link in `group` (`st`: the state that holds
 * it): the revoke question then names its other groups. Never fails the flow it is in.
 */
export function rememberLink(pub: B64, st: State, group: string, member: MemberId): void {
  try {
    const s = st.sessions.find((x) => x.key === pub);
    if (!s) return;
    saveLink({ key: s.key, group, group_name: st.name, member, label: s.label, expires: s.expires, made: new Date().toISOString() });
  } catch {
    // the link works; only the revoke question can't name its other groups
  }
}

/** A fresh ed25519 key made by WebCrypto. The 32-byte seed is the secret (connector link or invite link). */
export async function newEd25519Key(): Promise<{ seed: Uint8Array; pub: B64 }> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const seed = pkcs8.slice(pkcs8.length - 32);
  const pub = b64(raw);
  // The PKCS8 layout is standard, but check: the seed must give back the same public key.
  if (raw.length !== 32 || b64(await ed25519PublicKey(seed)) !== pub) {
    throw new Error("This browser made a key in a form Chit can't use. Try Safari or Chrome.");
  }
  return { seed, pub };
}
