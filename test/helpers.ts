// Test helpers. This first block (passkeys, WebAuthn assertions, ids, times) is self-contained; group builders
// for chain tests are added below it.

import type { B64, SignedEvent, SigWebAuthn, UnsignedEvent } from "../src/core/types.ts";
import { b64, sha256, utf8, webauthnChallenge } from "../src/core/codec.ts";
import { derToRaw, lowS } from "../src/core/crypto.ts";

// ---------------------------------------------------------------- passkeys and WebAuthn

export interface TestPasskey {
  /** credential id */
  cred: B64;
  /** SubjectPublicKeyInfo DER of the P-256 public key */
  spki: B64;
  privateKey: CryptoKey;
}

/** A fresh P-256 passkey, as a platform authenticator would make one. */
export async function makePasskey(): Promise<TestPasskey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  return { cred: b64(crypto.getRandomValues(new Uint8Array(16))), spki: b64(spki), privateKey: pair.privateKey };
}

/** WebCrypto's raw ECDSA signature (r||s, 32 bytes each) as the ASN.1 DER an authenticator returns. */
export function rawToDer(raw: Uint8Array): Uint8Array {
  if (raw.length !== 64) throw new Error("rawToDer: expected 64 bytes");
  const int = (x: Uint8Array): number[] => {
    let i = 0;
    while (i < x.length - 1 && x[i] === 0) i++;
    const body = Array.from(x.subarray(i));
    if (body[0]! & 0x80) body.unshift(0);
    return [0x02, body.length, ...body];
  };
  const r = int(raw.subarray(0, 32));
  const s = int(raw.subarray(32));
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s]);
}

export interface AssertOptions {
  /** authenticator flags byte; default 0x05 (UP | UV) */
  flags?: number;
  /** signature counter; default 1 */
  counter?: number;
  /** clientDataJSON type; default "webauthn.get" */
  type?: string;
  /** clientDataJSON crossOrigin; default false */
  crossOrigin?: boolean;
  /** return the signature with s > n/2 (what lowS() undoes); default false: low S, as Chit accepts it */
  highS?: boolean;
}

const N_P256 = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** The high-S twin of a DER signature: (r, n - s) if s <= n/2, else unchanged. Equally valid ECDSA, refused by Chit. */
export function highS(der: Uint8Array): Uint8Array {
  const raw = derToRaw(lowS(der))!;
  let s = 0n;
  for (const b of raw.subarray(32)) s = (s << 8n) | BigInt(b);
  s = N_P256 - s;
  const out = raw.slice();
  for (let i = 63; i >= 32; i--, s >>= 8n) out[i] = Number(s & 0xffn);
  return rawToDer(out);
}

/** A WebAuthn assertion over `challenge` (b64url), shaped like navigator.credentials.get() returns it. */
export async function assertWebAuthn(
  challenge: B64,
  passkey: TestPasskey,
  origin: string,
  rpId: string,
  opts: AssertOptions = {},
): Promise<SigWebAuthn> {
  const counter = opts.counter ?? 1;
  const authData = new Uint8Array(37);
  authData.set(await sha256(utf8(rpId)), 0);
  authData[32] = opts.flags ?? 0x05;
  new DataView(authData.buffer).setUint32(33, counter);
  const clientData = utf8(
    JSON.stringify({ type: opts.type ?? "webauthn.get", challenge, origin, crossOrigin: opts.crossOrigin ?? false }),
  );
  const signed = new Uint8Array(37 + 32);
  signed.set(authData, 0);
  signed.set(await sha256(clientData), 37);
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, passkey.privateKey, signed),
  );
  const der = rawToDer(raw);
  return {
    alg: "webauthn",
    cred: passkey.cred,
    auth_data: b64(authData),
    client_data: b64(clientData),
    // what web/passkey.ts does with the authenticator's signature; opts.highS keeps it as it came (half are high)
    sig: b64(opts.highS ? highS(der) : lowS(der)),
  };
}

/** Sign an event with a passkey: challenge = webauthnChallenge(unsigned). */
export async function signWebAuthn(
  unsigned: UnsignedEvent,
  passkey: TestPasskey,
  origin: string,
  rpId: string,
): Promise<SignedEvent> {
  const sig = await assertWebAuthn(await webauthnChallenge(unsigned), passkey, origin, rpId);
  return { ...unsigned, sig } as SignedEvent;
}

// ---------------------------------------------------------------- ids and times

/** 32 random bytes: an ed25519 session or invite seed. */
export function randomSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** 22 url-safe characters (16 random bytes, base64url). */
export function randomId(): string {
  return b64(crypto.getRandomValues(new Uint8Array(16)));
}

/** new Date().toISOString(), shifted by offsetMs. */
export function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

// ---------------------------------------------------------------- group builders (chain tests) go below

import type {
  AssumptionBody,
  CashBody,
  EventBodyOf,
  ExpenseBody,
  MemberId,
  PaymentBody,
  State,
} from "../src/core/types.ts";
import { applyEvent } from "../src/core/chain.ts";
import { ed25519PublicKey, ed25519Sign, joinMessage, pkhOf, signEventWithSeed } from "../src/core/crypto.ts";

/** Who signs an event in a test: a session seed if given, else the passkey. */
export interface Signer {
  id: MemberId;
  name?: string;
  passkey?: TestPasskey;
  seed?: Uint8Array;
}

/** A joined member in a test group. */
export interface MemberCtx extends Signer {
  name: string;
  passkey: TestPasskey;
  seed: Uint8Array;
}

export interface GroupOptions {
  /** default "http://localhost:5173" */
  origin?: string;
  /** default the origin's hostname */
  rpId?: string;
  /** default a random 22-character id */
  group?: string;
  /** group name, default "Patagonia" */
  name?: string;
  /** default "Ana" */
  adminName?: string;
  /** first event time, default now */
  start?: string;
  /** the genesis's main_currency (the creator's choice); left out by default, as every older genesis */
  mainCurrency?: string;
  /** a tab: the genesis invites this person as m2 (its invite seed: GroupBuilder.tabInvite) */
  tab?: string;
  /** the genesis's connector session (default true) */
  session?: boolean;
  /** the creator's passkey (default a new one) */
  passkey?: TestPasskey;
  /** a tab started fresh from a closed one: the genesis's `tab.from` */
  tabFrom?: { group: string; head: string };
  /** a group that invites these people in its genesis (m2, m3, ...; their seeds: GroupBuilder.genesisInvites) */
  invites?: string[];
  /** with `invites`: the passkey pkh each invite names, if any (someone the creator already shares a group with) */
  invitePkhs?: Array<string | undefined>;
}

type BodyOf<T extends EventBodyOf["type"]> = Extract<EventBodyOf, { type: T }>["body"];

export interface GroupBuilder {
  events: SignedEvent[];
  state: State;
  group: string;
  origin: string;
  rpId: string;
  viewKey: string;
  /** Ana, m1: passkey + the session seed granted at genesis */
  admin: MemberCtx;
  /** a tab's invite seed for m2 (made by the genesis), when opts.tab was given */
  tabInvite?: Uint8Array;
  /** the invite seeds of the people the genesis invites (opts.invites), in order: m2, m3, ... */
  genesisInvites?: Uint8Array[];
  /** the next event time (1 ms after the last one) */
  tick(): string;
  /** an unsigned event on top of the current head (ts: the next tick unless given) */
  next<T extends EventBodyOf["type"]>(actor: MemberId, type: T, body: BodyOf<T>, ts?: string): UnsignedEvent;
  /** sign with the signer's seed if it has one, else with its passkey */
  sign(u: UnsignedEvent, by: Signer): Promise<SignedEvent>;
  signPasskey(u: UnsignedEvent, passkey: TestPasskey): Promise<SignedEvent>;
  /** applyEvent + push; returns the event */
  append(e: SignedEvent): Promise<SignedEvent>;
  /** next + sign + append */
  add<T extends EventBodyOf["type"]>(by: Signer, type: T, body: BodyOf<T>): Promise<SignedEvent>;
  /** invite signed by `by`'s passkey (membership is passkey-only) */
  invite(name: string, by?: Signer): Promise<{ member: MemberId; inviteSeed: Uint8Array }>;
  /** re-issue the invite of a member who has not joined (same id and name, a new key); returns the new seed */
  reinvite(member: MemberId, by?: Signer): Promise<Uint8Array>;
  /** a confirm event signed by the member's passkey: "everything up to here is right" */
  confirm(who: { id: MemberId; passkey: TestPasskey }): Promise<SignedEvent>;
  /** join signed by a new passkey (or opts.passkey), with a 30-day session grant unless session: false */
  /** `inviteSeed` null: no invite_sig (only the passkey a genesis invite names may join so) */
  join(member: MemberId, inviteSeed: Uint8Array | null, opts?: { passkey?: TestPasskey; session?: boolean; expiresInMs?: number }): Promise<MemberCtx>;
  /** invite (by the admin) + join */
  addMember(name: string): Promise<MemberCtx>;
  /** a new session for the member, signed by its passkey; returns the seed */
  delegate(who: { id: MemberId; passkey: TestPasskey }, opts?: { expiresInMs?: number; label?: string }): Promise<Uint8Array>;
  expense(by: Signer, body: ExpenseBody): Promise<SignedEvent>;
  payment(by: Signer, body: PaymentBody): Promise<SignedEvent>;
  voidEntry(by: Signer, seq: number, reason?: string): Promise<SignedEvent>;
  assumption(by: Signer, body: AssumptionBody): Promise<SignedEvent>;
  cash(by: Signer, body: CashBody): Promise<SignedEvent>;
  revoke(by: Signer, key: B64): Promise<SignedEvent>;
  /** remove_member signed by `by`'s passkey */
  removeMember(member: MemberId, by?: Signer): Promise<SignedEvent>;
}

function passkeyOf(by: Signer): TestPasskey {
  if (!by.passkey) throw new Error(`${by.id} has no passkey to sign with`);
  return by.passkey;
}

export const DAY_MS = 86_400_000;

/** b64url ed25519 public key of a seed. */
export async function pubOf(seed: Uint8Array): Promise<B64> {
  return b64(await ed25519PublicKey(seed));
}

function plusMs(ts: string, ms: number): string {
  return new Date(Date.parse(ts) + ms).toISOString();
}

/** A group whose genesis makes Ana (m1, admin) with a passkey and a 30-day session. Every helper builds a correctly
 * chained and signed event, applies it with applyEvent (so a bad one throws) and pushes it to `events`. */
export async function makeGroup(opts: GroupOptions = {}): Promise<GroupBuilder> {
  const origin = opts.origin ?? "http://localhost:5173";
  const rpId = opts.rpId ?? new URL(origin).hostname;
  const group = opts.group ?? randomId();
  const viewKey = randomId();
  let clock = Date.parse(opts.start ?? nowIso());
  const tick = (): string => new Date(clock++).toISOString();

  const passkey = opts.passkey ?? (await makePasskey());
  const seed = randomSeed();
  const tabInvite = opts.tab !== undefined ? randomSeed() : undefined;
  const genesisInvites = opts.invites?.map(() => randomSeed());
  const ts = tick();
  const genesis: UnsignedEvent = {
    v: 1,
    group,
    seq: 1,
    prev: "",
    ts,
    actor: "m1",
    type: "genesis",
    body: {
      name: opts.name ?? "Patagonia",
      origin,
      rp_id: rpId,
      admin_name: opts.adminName ?? "Ana",
      passkey: { cred: passkey.cred, spki: passkey.spki },
      view_hash: b64(await sha256(utf8(viewKey))),
      ...(opts.session === false ? {} : { session: { key: await pubOf(seed), label: "Claude connector", expires: plusMs(ts, 30 * DAY_MS) } }),
      ...(opts.mainCurrency !== undefined ? { main_currency: opts.mainCurrency } : {}),
      ...(opts.tab !== undefined && tabInvite ? { tab: { name: opts.tab, invite_key: await pubOf(tabInvite), ...(opts.tabFrom ? { from: opts.tabFrom } : {}) } } : {}),
      ...(opts.invites && genesisInvites
        ? { invites: await Promise.all(opts.invites.map(async (name, i) => ({ name, invite_key: await pubOf(genesisInvites[i]!), ...(opts.invitePkhs?.[i] ? { pkh: opts.invitePkhs[i] } : {}) }))) }
        : {}),
    },
  };
  const signedGenesis = await signWebAuthn(genesis, passkey, origin, rpId);
  const admin: MemberCtx = { id: "m1", name: opts.adminName ?? "Ana", passkey, seed };

  const g: GroupBuilder = {
    events: [signedGenesis],
    state: await applyEvent(null, signedGenesis),
    group,
    origin,
    rpId,
    viewKey,
    admin,
    ...(tabInvite ? { tabInvite } : {}),
    ...(genesisInvites ? { genesisInvites } : {}),
    tick,
    next(actor, type, body, at) {
      const seq = g.state.head.seq + 1;
      return { v: 1, group, seq, prev: g.state.head.hash, ts: at ?? tick(), actor, type, body } as UnsignedEvent;
    },
    async signPasskey(u, pk) {
      return signWebAuthn(u, pk, origin, rpId);
    },
    async sign(u, by) {
      if (by.seed) return signEventWithSeed(u, by.seed);
      if (by.passkey) return signWebAuthn(u, by.passkey, origin, rpId);
      throw new Error(`no key to sign for ${by.id}`);
    },
    async append(e) {
      g.state = await applyEvent(g.state, e);
      g.events.push(e);
      return e;
    },
    async add(by, type, body) {
      return g.append(await g.sign(g.next(by.id, type, body), by));
    },
    async invite(name, by = admin) {
      const inviteSeed = randomSeed();
      const member = `m${g.state.members.length + 1}`;
      const u = g.next(by.id, "invite", { member, name, invite_key: await pubOf(inviteSeed) });
      await g.append(await g.signPasskey(u, passkeyOf(by)));
      return { member, inviteSeed };
    },
    async reinvite(member, by = admin) {
      const inviteSeed = randomSeed();
      const name = g.state.members.find((m) => m.id === member)!.name;
      const u = g.next(by.id, "invite", { member, name, invite_key: await pubOf(inviteSeed) });
      await g.append(await g.signPasskey(u, passkeyOf(by)));
      return inviteSeed;
    },
    async confirm(who) {
      return g.append(await g.signPasskey(g.next(who.id, "confirm", {}), who.passkey));
    },
    async join(member, inviteSeed, o = {}) {
      const pk = o.passkey ?? (await makePasskey());
      const s = randomSeed();
      const at = tick();
      const pkh = await pkhOf(pk.spki);
      const body: BodyOf<"join"> = {
        member,
        passkey: { cred: pk.cred, spki: pk.spki },
        ...(inviteSeed ? { invite_sig: b64(await ed25519Sign(inviteSeed, joinMessage(group, member, pkh))) } : {}),
      };
      if (o.session !== false) {
        body.session = { key: await pubOf(s), label: "Claude connector", expires: plusMs(at, o.expiresInMs ?? 30 * DAY_MS) };
      }
      await g.append(await signWebAuthn(g.next(member, "join", body, at), pk, origin, rpId));
      const name = g.state.members.find((m) => m.id === member)!.name;
      return { id: member, name, passkey: pk, seed: s };
    },
    async addMember(name) {
      const { member, inviteSeed } = await g.invite(name);
      return g.join(member, inviteSeed);
    },
    async delegate(who, o = {}) {
      const s = randomSeed();
      const at = tick();
      const body = { key: await pubOf(s), label: o.label ?? "Claude connector", expires: plusMs(at, o.expiresInMs ?? 30 * DAY_MS) };
      await g.append(await signWebAuthn(g.next(who.id, "delegate", body, at), who.passkey, origin, rpId));
      return s;
    },
    expense: (by, body) => g.add(by, "expense", body),
    payment: (by, body) => g.add(by, "payment", body),
    voidEntry: (by, seq, reason = "logged twice") => g.add(by, "void", { seq, reason }),
    assumption: (by, body) => g.add(by, "assumption", body),
    cash: (by, body) => g.add(by, "cash", body),
    revoke: (by, key) => g.add(by, "revoke", { key }),
    removeMember: async (member, by = admin) => g.append(await g.signPasskey(g.next(by.id, "remove_member", { member }), passkeyOf(by))),
  };
  return g;
}
