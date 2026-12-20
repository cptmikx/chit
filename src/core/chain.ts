// The fold. applyEvent checks one signed event against the state so far and returns the next state; foldAll folds a
// whole chain. Rules: docs/DESIGN.md "Fold rules". Pure: the input state is never mutated (new objects, structural
// sharing). The event is first copied through JSON, so everything checked, hashed and stored is one plain copy that
// the caller cannot change afterwards. Runs unchanged in Node 24 and browsers: no node: imports, no Buffer.
import type {
  Assumption,
  B64,
  CashLot,
  Entry,
  Invite,
  Member,
  MemberId,
  OpenRequest,
  PasskeyRef,
  PaymentBody,
  Session,
  SessionGrant,
  SignedEvent,
  State,
  UnsignedEvent,
  Voided,
} from "./types.ts";
import { ChainError } from "./errors.ts";
import { b64, canonical, eventHash, nameKey, sha256, signingBytes, textProblem, unb64, utf8, webauthnChallenge } from "./codec.ts";
import { ed25519Verify, isP256Spki, joinMessage, pkhOf, verifyWebAuthn } from "./crypto.ts";
import { exponentOf, MAX_EVENTS, validateCash, validateExpense, validatePayment } from "./money.ts";
import { checkWays, viaIsWay } from "./payto.ts";

type Code =
  | "bad_shape"
  | "bad_seq"
  | "bad_prev"
  | "bad_time"
  | "bad_sig"
  | "not_authorised"
  | "unknown_member"
  | "bad_money"
  | "bad_target"
  | "duplicate";

function fail(code: Code, message: string): never {
  throw new ChainError(code, message);
}

const TYPES = ["genesis", "invite", "join", "delegate", "revoke", "remove_member", "expense", "payment", "void", "assumption", "cash", "confirm", "box", "unbox", "close", "pay_to"];
const EVENT_KEYS = ["v", "group", "seq", "prev", "ts", "actor", "type", "body", "sig"];
/** Signed by the person's passkey, never by a session key: who is in the group and with which key, which session
 * keys and device boxes exist, confirmations, and where a member takes money (`pay_to`). So whoever holds the store
 * (or a connector link, which can be shared) cannot change membership, add a key that receives the group's read keys,
 * or swap the address someone is paid at. */
const PASSKEY_ONLY = new Set(["genesis", "join", "delegate", "invite", "remove_member", "confirm", "box", "close", "pay_to"]);
/** Live device boxes one member may have at a time (bounds the size of a key rotation). */
const MAX_LIVE_BOXES = 16;
const MEMBER_RE = /^m[1-9][0-9]*$/;
/** Same rule as the server's group ids. */
const GROUP_RE = /^[A-Za-z0-9_-]{16,32}$/;
/** Exactly `new Date().toISOString()` form (4-digit year). */
const ISO_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const B64_RE = /^[A-Za-z0-9_-]*$/;
const MAX_GRANT_MS = 400 * 86_400_000;
const MAX_DEPTH = 16;
/** Longest event accepted: canonical(signed event).length, in UTF-16 code units. */
const MAX_EVENT_CHARS = 16_384;
/** People a genesis may invite itself (`invites`); more are invited later, one `invite` each. */
export const MAX_GENESIS_INVITES = 50;

// ---------------------------------------------------------------------------------------------------- shape helpers

function q(v: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(v) ?? String(v);
  } catch {
    s = String(v);
  }
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** An object with exactly the required keys and maybe some optional ones; nothing else. */
function fields(v: unknown, required: readonly string[], optional: readonly string[], what: string): Record<string, unknown> {
  if (!isRecord(v)) fail("bad_shape", `${what} must be an object`);
  for (const k of Object.keys(v)) {
    if (!required.includes(k) && !optional.includes(k)) fail("bad_shape", `${what}: unknown key ${q(k)}`);
  }
  for (const k of required) if (!Object.hasOwn(v, k)) fail("bad_shape", `${what}: missing ${k}`);
  return v;
}

function str(v: unknown, min: number, max: number, what: string): string {
  if (typeof v !== "string") fail("bad_shape", `${what} must be a string`);
  if (v.length < min || v.length > max) fail("bad_shape", `${what} must be ${min}..${max} characters`);
  return v;
}

/** Free text: min..max characters, none of the characters codec.BAD_TEXT_RE refuses, no leading/trailing space. */
function freeText(v: unknown, min: number, max: number, what: string): string {
  const s = str(v, min, max, what);
  const problem = textProblem(s);
  if (problem) fail("bad_shape", `${what} ${problem}`);
  return s;
}

/** A person's or the group's name: free text of 1..80 characters, not shaped like a member id ("m2", "M2"). */
function name(v: unknown, what: string): string {
  const s = freeText(v, 1, 80, what);
  if (MEMBER_RE.test(nameKey(s))) fail("bad_shape", `${what} must not look like a member id`);
  return s;
}

function memberId(v: unknown, what: string): MemberId {
  if (typeof v !== "string" || !MEMBER_RE.test(v)) fail("bad_shape", `${what} must be a member id like "m2", got ${q(v)}`);
  return v;
}

/** A group's main currency (on a note or the genesis): the same rule as every entry's currency (money.exponentOf). */
function mainCurrencyCode(v: unknown): void {
  try {
    exponentOf(v as string);
  } catch {
    fail("bad_shape", `main_currency must be a 3-letter upper-case code like "USD", got ${q(v)}`);
  }
}

function seqNo(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) fail("bad_shape", `${what} must be a positive whole number`);
  return v;
}

/** Canonical base64url (no padding, re-encodes to the same string) of `len` bytes, or of min..max bytes. */
function bytes(v: unknown, what: string, min: number, max: number = min): Uint8Array {
  if (typeof v !== "string" || !B64_RE.test(v)) fail("bad_shape", `${what} must be base64url`);
  if (v.length > Math.ceil((max * 4) / 3)) fail("bad_shape", `${what} is too long`);
  let out: Uint8Array;
  try {
    out = unb64(v);
  } catch {
    fail("bad_shape", `${what} is not valid base64url`);
  }
  if (!(out instanceof Uint8Array)) fail("bad_shape", `${what} is not valid base64url`);
  if (b64(out) !== v) fail("bad_shape", `${what} is not canonical base64url`);
  if (out.length < min || out.length > max) {
    fail("bad_shape", min === max ? `${what} must be ${min} bytes` : `${what} must be ${min}..${max} bytes`);
  }
  return out;
}

function isoTime(v: unknown, what: string): string {
  if (typeof v !== "string") fail("bad_shape", `${what} must be a string`);
  if (!ISO_RE.test(v)) fail("bad_time", `${what} must look like 2026-12-09T18:30:00.000Z, got ${q(v)}`);
  const t = Date.parse(v);
  if (!Number.isFinite(t) || new Date(t).toISOString() !== v) fail("bad_time", `${what} is not a real instant: ${q(v)}`);
  return v;
}

/** Walks the copied event: plain objects, arrays, strings, safe integers. No null anywhere, nothing deeper than 16. */
function plainJson(v: unknown, path: string, depth: number): void {
  if (depth > MAX_DEPTH) fail("bad_shape", "event is nested too deeply");
  if (v === null) fail("bad_shape", `${path} is null (null is not allowed in events)`);
  switch (typeof v) {
    case "string":
      return;
    case "number":
      if (!Number.isSafeInteger(v)) fail("bad_shape", `${path} must be a whole number (safe integer)`);
      return;
    case "object":
      if (Array.isArray(v)) {
        v.forEach((x, i) => plainJson(x, `${path}[${i}]`, depth + 1));
        return;
      }
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) plainJson(x, `${path}.${k}`, depth + 1);
      return;
    default:
      fail("bad_shape", `${path} must be a string, number, list or object, not ${typeof v}`);
  }
}

/** One JSON copy of the input; later reads cannot be changed by the caller, getters or proxies. */
function copyEvent(input: unknown): Record<string, unknown> {
  let json: string | undefined;
  try {
    // functions and symbols would silently vanish from the copy: refuse them instead
    json = JSON.stringify(input, (_k, v: unknown) => {
      if (typeof v === "function" || typeof v === "symbol") throw new TypeError("not JSON");
      return v;
    });
  } catch {
    fail("bad_shape", "event is not JSON");
  }
  if (json === undefined) fail("bad_shape", "event is not JSON");
  const e: unknown = JSON.parse(json);
  plainJson(e, "event", 0);
  if (!isRecord(e)) fail("bad_shape", "event must be an object");
  return e;
}

function passkeyRef(v: unknown, what: string): PasskeyRef {
  const o = fields(v, ["cred", "spki"], [], what);
  bytes(o.cred, `${what}.cred`, 1, 1023);
  // one encoding per key, so pkh (and the "passkey already belongs to a member" check) cannot be dodged by
  // re-encoding the same key compressed or hybrid
  if (!isP256Spki(bytes(o.spki, `${what}.spki`, 1, 512))) {
    fail("bad_shape", `${what}.spki must be an uncompressed P-256 SubjectPublicKeyInfo (91 bytes)`);
  }
  return o as unknown as PasskeyRef;
}

/** A session grant: key 32 bytes; label 1..80; expires after ts and at most 400 days after it. */
function grant(v: unknown, ts: string, what: string): SessionGrant {
  const o = fields(v, ["key", "label", "expires"], [], what);
  bytes(o.key, `${what}.key`, 32);
  freeText(o.label, 1, 80, `${what}.label`);
  const expires = isoTime(o.expires, `${what}.expires`);
  if (!(expires > ts)) fail("bad_time", `${what}.expires must be after the event time`);
  if (Date.parse(expires) - Date.parse(ts) > MAX_GRANT_MS) fail("bad_time", `${what}.expires is more than 400 days ahead`);
  return o as unknown as SessionGrant;
}

/** origin: "https://host[:port]" or "http://localhost[:port]", exactly as browsers serialise it (no path, no slash). */
function checkOrigin(origin: unknown, rpId: unknown): void {
  const o = str(origin, 1, 200, "origin");
  let url: URL;
  try {
    url = new URL(o);
  } catch {
    fail("bad_shape", `origin is not a URL: ${q(o)}`);
  }
  const okScheme = url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost");
  if (!okScheme) fail("bad_shape", "origin must be https (or http://localhost)");
  if (url.origin !== o) fail("bad_shape", `origin must be a bare origin like "https://chit.example" (no path), got ${q(o)}`);
  if (str(rpId, 1, 200, "rp_id") !== url.hostname) fail("bad_shape", `rp_id must be the origin's hostname "${url.hostname}"`);
}

/** Every shape rule of a body, per type, before any state is looked at. Money bodies go through money.ts. */
function checkBody(type: string, body: unknown, ts: string): void {
  switch (type) {
    case "genesis": {
      const o = fields(body, ["name", "origin", "rp_id", "admin_name", "passkey", "view_hash"], ["session", "main_currency", "tab", "invites"], "genesis");
      name(o.name, "name");
      name(o.admin_name, "admin_name");
      checkOrigin(o.origin, o.rp_id);
      passkeyRef(o.passkey, "passkey");
      bytes(o.view_hash, "view_hash", 32);
      if (o.session !== undefined) grant(o.session, ts, "session");
      if (o.main_currency !== undefined) mainCurrencyCode(o.main_currency);
      if (o.tab !== undefined) {
        // a tab: the other person, invited by the genesis itself
        const t = fields(o.tab, ["name", "invite_key"], ["from"], "tab");
        name(t.name, "tab.name");
        bytes(t.invite_key, "tab.invite_key", 32);
        if (t.from !== undefined) {
          // a fresh start: the closed tab it continues, and that tab's head at the close
          const f = fields(t.from, ["group", "head"], [], "tab.from");
          if (typeof f.group !== "string" || !GROUP_RE.test(f.group)) fail("bad_shape", "tab.from.group must be a group id");
          bytes(f.head, "tab.from.head", 32);
        }
        if (nameKey(t.name as string) === nameKey(o.admin_name as string)) fail("duplicate", "tab.name must not be the creator's own name");
      }
      if (o.invites !== undefined) {
        // an ordinary group that invites people from its first entry: each as an `invite` would (the creator is the
        // admin, and their passkey signs this very event)
        if (o.tab !== undefined) fail("bad_shape", "a tab invites only its other person (tab): leave invites out");
        const list = o.invites;
        if (!Array.isArray(list) || list.length < 1 || list.length > MAX_GENESIS_INVITES) {
          fail("bad_shape", `invites must be a list of 1..${MAX_GENESIS_INVITES} people`);
        }
        const names = new Set([nameKey(o.admin_name as string)]);
        const keys = new Set<string>();
        const pkhs = new Set<string>();
        list.forEach((x: unknown, i: number) => {
          const v = fields(x, ["name", "invite_key"], ["pkh"], `invites[${i}]`);
          name(v.name, `invites[${i}].name`);
          bytes(v.invite_key, `invites[${i}].invite_key`, 32);
          if (v.pkh !== undefined) {
            bytes(v.pkh, `invites[${i}].pkh`, 32);
            if (pkhs.has(v.pkh as string)) fail("duplicate", `invites[${i}]: this passkey is invited twice`);
            pkhs.add(v.pkh as string);
          }
          const key = nameKey(v.name as string);
          if (names.has(key)) fail("duplicate", `invites[${i}]: there is already someone called ${q(v.name)}`);
          names.add(key);
          if (keys.has(v.invite_key as string)) fail("duplicate", `invites[${i}]: this invite key is used twice`);
          keys.add(v.invite_key as string);
        });
      }
      return;
    }
    case "invite": {
      const o = fields(body, ["member", "name", "invite_key"], [], "invite");
      memberId(o.member, "member");
      name(o.name, "name");
      bytes(o.invite_key, "invite_key", 32);
      return;
    }
    case "join": {
      // invite_sig: the join link's proof; left out only by the passkey a genesis invite names (checked in the fold)
      const o = fields(body, ["member", "passkey"], ["invite_sig", "session"], "join");
      memberId(o.member, "member");
      passkeyRef(o.passkey, "passkey");
      if (o.invite_sig !== undefined) bytes(o.invite_sig, "invite_sig", 64);
      if (o.session !== undefined) grant(o.session, ts, "session");
      return;
    }
    case "delegate":
      grant(body, ts, "delegate");
      return;
    case "revoke": {
      const o = fields(body, ["key"], [], "revoke");
      bytes(o.key, "key", 32);
      return;
    }
    case "remove_member": {
      const o = fields(body, ["member"], [], "remove_member");
      memberId(o.member, "member");
      return;
    }
    case "void": {
      const o = fields(body, ["seq", "reason"], [], "void");
      seqNo(o.seq, "seq");
      freeText(o.reason, 1, 300, "reason");
      return;
    }
    case "assumption": {
      const o = fields(body, ["text"], ["together", "said_by", "main_currency", "archive", "request"], "assumption");
      freeText(o.text, 1, 1000, "text"); // the group's general signed note, not only about money
      if (o.together !== undefined) {
        if (!Array.isArray(o.together)) fail("bad_shape", "together must be a list of parties");
        o.together.forEach((p, i) => {
          if (!Array.isArray(p)) fail("bad_shape", `together[${i}] must be a list of members`);
          p.forEach((m, j) => memberId(m, `together[${i}][${j}]`));
        });
      }
      if (o.said_by !== undefined) memberId(o.said_by, "said_by");
      if (o.main_currency !== undefined) mainCurrencyCode(o.main_currency);
      if (o.archive !== undefined && o.archive !== "on" && o.archive !== "off") fail("bad_shape", `archive must be "on" or "off", got ${q(o.archive)}`);
      if (o.request !== undefined) {
        const r = fields(o.request, ["from"], ["cancel"], "request");
        memberId(r.from, "request.from");
        if (r.cancel !== undefined && r.cancel !== "yes") fail("bad_shape", `request.cancel must be "yes", got ${q(r.cancel)}`);
        // a request is a note of its own: nothing it says may hide a change of parties, currency or archive
        if (o.together !== undefined || o.main_currency !== undefined || o.archive !== undefined) {
          fail("bad_shape", "a payment request is a note of its own: no together, main_currency or archive with it");
        }
      }
      return;
    }
    case "expense":
      money(() => validateExpense(body as never));
      return;
    case "payment":
      money(() => validatePayment(body as never));
      return;
    case "cash":
      money(() => validateCash(body as never));
      return;
    case "confirm":
      fields(body, [], [], "confirm"); // empty: the signature commits to `prev`, i.e. everything before
      return;
    case "close":
      fields(body, [], [], "close"); // empty: the signature commits to `prev`, the whole tab as it stands
      return;
    case "box": {
      const o = fields(body, ["key", "label"], [], "box");
      bytes(o.key, "key", 32);
      freeText(o.label, 1, 80, "label");
      return;
    }
    case "unbox": {
      const o = fields(body, ["key"], [], "unbox");
      bytes(o.key, "key", 32);
      return;
    }
    case "pay_to": {
      // no member field: a pay_to is only ever the actor's own list
      const o = fields(body, ["ways"], [], "pay_to");
      checkWays(o.ways);
      return;
    }
    default:
      fail("bad_shape", `unknown event type ${q(type)}`);
  }
}

function money(check: () => void): void {
  try {
    check();
  } catch (err) {
    if (err instanceof ChainError) throw err;
    fail("bad_shape", `invalid body: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Envelope and body shapes. Returns the event typed; everything below may trust the shapes. */
function checkShape(e: Record<string, unknown>): SignedEvent {
  fields(e, EVENT_KEYS, [], "event");
  if (e.v !== 1) fail("bad_shape", "v must be 1");
  if (typeof e.type !== "string" || !TYPES.includes(e.type)) fail("bad_shape", `unknown event type ${q(e.type)}`);
  str(e.group, 1, 64, "group");
  seqNo(e.seq, "seq");
  if (typeof e.prev !== "string") fail("bad_shape", "prev must be a string");
  const ts = isoTime(e.ts, "ts");
  memberId(e.actor, "actor");
  checkBody(e.type, e.body, ts);
  const sig = e.sig;
  if (!isRecord(sig)) fail("bad_shape", "sig must be an object");
  if (sig.alg === "ed25519") {
    fields(sig, ["alg", "key", "sig"], [], "sig");
    bytes(sig.key, "sig.key", 32);
    bytes(sig.sig, "sig.sig", 64);
  } else if (sig.alg === "webauthn") {
    fields(sig, ["alg", "cred", "auth_data", "client_data", "sig"], [], "sig");
    bytes(sig.cred, "sig.cred", 1, 1023);
    bytes(sig.auth_data, "sig.auth_data", 37, 4096);
    bytes(sig.client_data, "sig.client_data", 1, 4096);
    bytes(sig.sig, "sig.sig", 8, 80);
  } else {
    fail("bad_shape", `sig.alg must be "ed25519" or "webauthn", got ${q(sig.alg)}`);
  }
  return e as unknown as SignedEvent;
}

// ---------------------------------------------------------------------------------------------------- signatures

function unsignedOf(e: SignedEvent): UnsignedEvent {
  const { sig: _sig, ...rest } = e;
  return rest as UnsignedEvent;
}

/** true only if the check returns exactly true; any throw is a failed check. */
async function holds(check: () => Promise<boolean>): Promise<boolean> {
  try {
    return (await check()) === true;
  } catch {
    return false;
  }
}

/**
 * Signature valid and authorised. ed25519: an active session of the actor (not revoked, event.ts < expires), never for
 * genesis/join/delegate. webauthn: the given passkey (the actor's; genesis and join: the one in the body).
 */
async function checkSig(e: SignedEvent, sessions: Session[], passkey: PasskeyRef | null, origin: string, rpId: string): Promise<void> {
  const sig = e.sig;
  const unsigned = unsignedOf(e);
  if (sig.alg === "ed25519") {
    if (PASSKEY_ONLY.has(e.type)) fail("not_authorised", `${e.type} must be signed with the passkey, not a session key`);
    const s = sessions.find((x) => x.key === sig.key);
    if (!s || s.member !== e.actor) fail("not_authorised", `the signing key is not a session of ${e.actor}`);
    if (s.revoked_seq !== null) fail("not_authorised", `the signing session was revoked at #${s.revoked_seq}`);
    if (!(e.ts < s.expires)) fail("not_authorised", `the signing session expired at ${s.expires}`);
    const ok = await holds(() => ed25519Verify(unb64(sig.key), unb64(sig.sig), signingBytes(unsigned)));
    if (!ok) fail("bad_sig", "the session signature does not verify");
    return;
  }
  if (!passkey) fail("not_authorised", `${e.actor} has no passkey yet`);
  if (sig.cred !== passkey.cred) fail("not_authorised", `signed with a credential that is not ${e.actor}'s passkey`);
  const ok = await holds(async () => verifyWebAuthn(sig, passkey.spki, await webauthnChallenge(unsigned), origin, rpId));
  if (!ok) fail("bad_sig", "the passkey signature does not verify (signature, challenge, origin or rp_id)");
}

async function hashOf(e: SignedEvent): Promise<string> {
  try {
    return await eventHash(e);
  } catch (err) {
    if (err instanceof ChainError) throw err;
    fail("bad_shape", "event cannot be hashed");
  }
}

async function pkh(spki: string): Promise<string> {
  try {
    return await pkhOf(spki);
  } catch {
    fail("bad_shape", "passkey.spki is not a key");
  }
}

// ---------------------------------------------------------------------------------------------------- state helpers

function replaceWhere<T>(arr: T[], pick: (x: T) => boolean, change: (x: T) => T): T[] {
  return arr.map((x) => (pick(x) ? change(x) : x));
}

function anyMember(state: State, id: MemberId, what: string): Member {
  const m = state.members.find((x) => x.id === id);
  if (!m) fail("unknown_member", `${what}: no member ${id}`);
  return m;
}

/** The same person, or two people who settle as one (a party in force). */
function sameSide(state: State, a: MemberId, b: MemberId): boolean {
  return a === b || state.together.some((p) => p.includes(a) && p.includes(b));
}

function liveMember(state: State, id: MemberId, what: string): Member {
  const m = anyMember(state, id, what);
  if (m.removed_seq !== null) fail("unknown_member", `${what}: ${id} (${m.name}) was removed`);
  return m;
}

/** Every member an expense names: payers, owers, and everyone in an item's `for`. */
function namedIn(b: { paid: Array<{ m: MemberId }>; owed: Array<{ m: MemberId }>; items?: Array<{ for: MemberId[] }> }): Set<MemberId> {
  const out = new Set<MemberId>();
  for (const s of b.paid) out.add(s.m);
  for (const s of b.owed) out.add(s.m);
  for (const it of b.items ?? []) for (const m of it.for) out.add(m);
  return out;
}

/**
 * A payment's via names one of the payee's own signed ways, as their list stands at this payment: otherwise anyone
 * could write "Ben paid Ana" to an address Ana never listed, and History (and a chain lookup) would take a transfer
 * there as Ben paying Ana. A correction to the same payee may keep exactly the via of the payment it replaces, so a
 * payment stays correctable after the payee changed their list. Older logs carry no via: nothing to check.
 */
function viaListed(state: State, b: PaymentBody): void {
  const via = b.via!;
  if (b.replaces !== undefined) {
    const old = state.entries.find((x) => x.seq === b.replaces);
    if (old?.kind === "payment" && old.body.to === b.to && old.body.via && canonical(old.body.via) === canonical(via)) return;
  }
  const payee = state.members.find((m) => m.id === b.to)!;
  const list = payee.pay_to;
  if (list?.ways.some((w) => viaIsWay(via, w))) return;
  fail(
    "bad_target",
    list?.ways.length
      ? `${payee.name} doesn't list that way to be paid (${payee.name}'s list was last set at #${list.seq}): open Pay again`
      : `${payee.name} lists no ways to be paid: a payment can only say it went to one of them`,
  );
}

/**
 * `said_by` on an entry, cash source or note: who was speaking when two people share one assistant account (and so
 * one connector link). A member of the group (invited is enough; removed only if the replaced entry already said so),
 * and never the actor itself (then it is left out, so one fact has one encoding). A label: the actor still signs.
 */
function checkSaidBy(state: State, e: SignedEvent, saidBy: MemberId | undefined, kept: MemberId | undefined): void {
  if (saidBy === undefined) return;
  if (saidBy === e.actor) fail("bad_shape", "said_by is the actor itself: leave it out");
  if (saidBy === kept) anyMember(state, saidBy, "said_by");
  else liveMember(state, saidBy, "said_by");
}

/** Every key ever granted or used as an invite key in this group. */
function keySeen(state: State, key: string): boolean {
  return state.sessions.some((s) => s.key === key) || state.invites.some((i) => i.invite_key === key);
}

function newSession(state: State, g: SessionGrant, member: MemberId, seq: number): Session {
  if (keySeen(state, g.key)) fail("duplicate", "this session key was already used in this group");
  return { key: g.key, member, label: g.label, expires: g.expires, granted_seq: seq, revoked_seq: null };
}

function voidedBy(e: SignedEvent, extra: { reason?: string; replaced_by?: number }): Voided {
  return { by_seq: e.seq, actor: e.actor, ts: e.ts, ...extra };
}

function checkLots(state: State, fx: Array<{ lots?: Array<{ seq: number }> }> | undefined, currency: string): void {
  for (const f of fx ?? []) {
    for (const l of f.lots ?? []) {
      const lot = state.cash.find((c) => c.seq === l.seq);
      if (!lot) fail("bad_target", `fx lots: #${l.seq} is not a cash event`);
      if (lot.body.currency !== currency) fail("bad_target", `fx lots: cash #${l.seq} is in ${lot.body.currency}, not ${currency}`);
    }
  }
}

function liveEntry(state: State, seq: number, kind: "expense" | "payment", what: string): Entry {
  const x = state.entries.find((en) => en.seq === seq);
  if (!x || x.kind !== kind) fail("bad_target", `${what}: #${seq} is not ${kind === "expense" ? "an expense" : "a payment"}`);
  if (x.voided) fail("bad_target", `${what}: #${seq} is already voided`);
  return x;
}

function liveCash(state: State, seq: number, what: string): CashLot {
  const x = state.cash.find((c) => c.seq === seq);
  if (!x) fail("bad_target", `${what}: #${seq} is not a cash event`);
  if (x.voided) fail("bad_target", `${what}: #${seq} is already voided`);
  return x;
}

// ---------------------------------------------------------------------------------------------------- the fold

async function applyGenesis(e: SignedEvent): Promise<State> {
  if (e.type !== "genesis") fail("bad_seq", "the first event must be genesis");
  if (e.seq !== 1) fail("bad_seq", "genesis must have seq 1");
  if (e.prev !== "") fail("bad_prev", 'genesis must have prev ""');
  if (e.actor !== "m1") fail("not_authorised", 'genesis actor must be "m1"');
  if (!GROUP_RE.test(e.group)) fail("bad_shape", "group id must be 16..32 characters of A-Z a-z 0-9 _ -");
  const b = e.body;
  await checkSig(e, [], b.passkey, b.origin, b.rp_id);
  if (b.tab && b.session && b.session.key === b.tab.invite_key) fail("duplicate", "the invite key is the session key");
  if (b.tab?.from && b.tab.from.group === e.group) fail("bad_target", "a tab cannot start fresh from itself");
  if (b.invites && b.session && b.invites.some((i) => i.invite_key === b.session!.key)) fail("duplicate", "an invite key is the session key");
  if (b.invites?.some((i) => i.pkh !== undefined)) {
    const admin = await pkh(b.passkey.spki);
    if (b.invites.some((i) => i.pkh === admin)) fail("duplicate", "an invite names the admin's own passkey");
  }
  const hash = await hashOf(e);
  // a tab invites the other person at once: m2, invited by the genesis (seq 1), not joined yet; a group that names
  // people in its genesis (`invites`) likewise, m2, m3, ... in order
  const invited: Array<{ name: string; invite_key: B64; pkh?: B64 }> = b.tab ? [{ name: b.tab.name, invite_key: b.tab.invite_key }] : (b.invites ?? []);
  const other: Member[] = invited.map((x, i) => ({
    id: `m${i + 2}`,
    name: x.name,
    admin: false,
    passkey: null,
    pkh: null,
    invited_seq: 1,
    joined_seq: null,
    removed_seq: null,
    confirmed_seq: null,
  }));
  return {
    group: e.group,
    name: b.name,
    origin: b.origin,
    rp_id: b.rp_id,
    view_hash: b.view_hash,
    head: { seq: 1, hash, ts: e.ts },
    members: [
      {
        id: "m1",
        name: b.admin_name,
        admin: true,
        passkey: { cred: b.passkey.cred, spki: b.passkey.spki },
        pkh: await pkh(b.passkey.spki),
        invited_seq: 1,
        joined_seq: 1,
        removed_seq: null,
        confirmed_seq: 1, // the passkey signed the genesis itself
      },
      ...other,
    ],
    sessions: b.session ? [{ ...b.session, member: "m1", granted_seq: 1, revoked_seq: null }] : [],
    invites: invited.map((x, i) => ({ member: `m${i + 2}`, invite_key: x.invite_key, ...(x.pkh !== undefined ? { pkh: x.pkh } : {}), seq: 1, used_seq: null })),
    entries: [],
    cash: [],
    assumptions: [],
    together: [],
    // the creator's choice, when they made one; absent otherwise, so older groups fold to the same state
    ...(b.main_currency !== undefined ? { mainCurrency: b.main_currency } : {}),
    // likewise: only a tab has the key
    ...(b.tab ? { tab: true as const } : {}),
    ...(b.tab?.from ? { tab_from: { group: b.tab.from.group, head: b.tab.from.head } } : {}),
  };
}

export async function applyEvent(state: State | null, input: SignedEvent): Promise<State> {
  const copy = copyEvent(input);
  if (canonical(copy).length > MAX_EVENT_CHARS) fail("bad_shape", `the event is too large (more than ${MAX_EVENT_CHARS} characters)`);
  const e = checkShape(copy);
  if (state === null) return applyGenesis(e);

  if (e.type === "genesis") fail("bad_seq", "genesis can only be the first event");
  if (e.group !== state.group) fail("bad_shape", `event is for group ${q(e.group)}, not this group`);
  // a closed tab takes nothing more, ever: it stays readable as it is
  if (state.closed) fail("not_authorised", `this tab was closed at #${state.closed.seq}: nothing more can be added`);
  // MAX_EVENTS bounds every sum of amounts below 2^53 (see money.ts MAX_MINOR); with the next check, seq <= MAX_EVENTS
  if (state.head.seq >= MAX_EVENTS) fail("bad_seq", `this group is full (${MAX_EVENTS} events): start a new one`);
  if (e.seq !== state.head.seq + 1) fail("bad_seq", `seq must be ${state.head.seq + 1}, got ${e.seq}`);
  if (e.prev !== state.head.hash) fail("bad_prev", "prev is not the hash of the head event");
  if (e.ts < state.head.ts) fail("bad_time", `ts ${e.ts} is before the head's ${state.head.ts}`);

  const actor = state.members.find((m) => m.id === e.actor);
  if (!actor) fail("unknown_member", `actor ${e.actor} is not a member`);
  if (actor.removed_seq !== null) fail("not_authorised", `${e.actor} was removed from the group`);
  if (e.type === "join") {
    if (e.body.member !== e.actor) fail("not_authorised", "a join must be signed by the member who joins");
    if (actor.joined_seq !== null) fail("duplicate", `${e.actor} has already joined`);
  } else if (actor.joined_seq === null) {
    fail("not_authorised", `${e.actor} has not joined yet`);
  }

  // join is signed by the passkey it brings; everything else by the actor's own passkey or session
  const passkey = e.type === "join" ? e.body.passkey : actor.passkey;
  await checkSig(e, state.sessions, passkey, state.origin, state.rp_id);

  const hash = await hashOf(e);
  const next: State = { ...state, head: { seq: e.seq, hash, ts: e.ts } };

  switch (e.type) {
    case "invite": {
      const b = e.body;
      if (!actor.admin) fail("not_authorised", "only the admin can invite");
      const invite: Invite = { member: b.member, invite_key: b.invite_key, seq: e.seq, used_seq: null };
      const existing = state.members.find((m) => m.id === b.member);
      if (existing) {
        // a re-issued invite (the join link was lost): same member, same name, a new key; the old link stops working
        if (existing.removed_seq !== null) fail("bad_target", `${b.member} was removed`);
        if (existing.joined_seq !== null) fail("duplicate", `${b.member} has already joined`);
        if (existing.name !== b.name) fail("bad_shape", `a new invite for ${b.member} must keep the name ${q(existing.name)}`);
        if (keySeen(state, b.invite_key)) fail("duplicate", "this invite key was already used in this group");
        const old = replaceWhere(state.invites, (i) => i.member === b.member && i.used_seq === null, (i) => ({ ...i, used_seq: e.seq }));
        next.invites = [...old, invite];
        break;
      }
      // a tab stays two people: its genesis invited the other one; only that invite can be issued again (above)
      if (state.tab) fail("not_authorised", "a tab is for two people: nobody else can be invited");
      const want = `m${state.members.length + 1}`;
      if (b.member !== want) fail("bad_shape", `the new member's id must be ${want}, got ${b.member}`);
      const key = nameKey(b.name);
      if (state.members.some((m) => m.removed_seq === null && nameKey(m.name) === key)) {
        fail("duplicate", `there is already a member called ${q(b.name)}`);
      }
      if (keySeen(state, b.invite_key)) fail("duplicate", "this invite key was already used in this group");
      next.members = [
        ...state.members,
        {
          id: b.member,
          name: b.name,
          admin: false,
          passkey: null,
          pkh: null,
          invited_seq: e.seq,
          joined_seq: null,
          removed_seq: null,
          confirmed_seq: null,
        },
      ];
      next.invites = [...state.invites, invite];
      break;
    }

    case "join": {
      const b = e.body;
      const invite = state.invites.find((i) => i.member === b.member && i.used_seq === null);
      if (!invite) fail("duplicate", `there is no unused invite for ${b.member}`);
      const p = await pkh(b.passkey.spki);
      // an invite that names a passkey (someone the creator already shares a group with) takes that passkey only,
      // by its own signature alone or with a link alike; a link for anyone else is a new invite (it names nobody)
      if (invite.pkh !== undefined && invite.pkh !== p) fail("not_authorised", "this invite names another passkey: only that one can join with it");
      if (b.invite_sig === undefined) {
        if (invite.pkh === undefined) fail("not_authorised", "a join needs the join link's proof (invite_sig), unless the invite names this passkey");
      } else {
        const ok = await holds(() => ed25519Verify(unb64(invite.invite_key), unb64(b.invite_sig!), joinMessage(e.group, b.member, p)));
        if (!ok) fail("bad_sig", "invite_sig does not verify with the invite key");
      }
      if (state.members.some((m) => m.passkey !== null && (m.passkey.cred === b.passkey.cred || m.pkh === p))) {
        fail("duplicate", "this passkey already belongs to a member");
      }
      next.members = replaceWhere(
        state.members,
        (m) => m.id === b.member,
        // the new passkey signed the join itself
        (m) => ({ ...m, passkey: { cred: b.passkey.cred, spki: b.passkey.spki }, pkh: p, joined_seq: e.seq, confirmed_seq: e.seq }),
      );
      next.invites = replaceWhere(state.invites, (i) => i === invite, (i): Invite => ({ ...i, used_seq: e.seq }));
      if (b.session) next.sessions = [...state.sessions, newSession(state, b.session, b.member, e.seq)];
      break;
    }

    case "delegate":
      next.sessions = [...state.sessions, newSession(state, e.body, e.actor, e.seq)];
      break;

    case "confirm":
      // passkey-only (checkSig); the actor is joined and not removed (above). Attests everything before this event.
      next.members = replaceWhere(state.members, (m) => m.id === e.actor, (m) => ({ ...m, confirmed_seq: e.seq - 1 }));
      break;

    case "revoke": {
      const s = state.sessions.find((x) => x.key === e.body.key);
      if (!s) fail("bad_target", "no session with that key");
      if (s.revoked_seq !== null) fail("bad_target", `that session was already revoked at #${s.revoked_seq}`);
      // in a tab nobody has power over the other person's links: only their owner revokes them
      if (s.member !== e.actor && state.tab) fail("not_authorised", "in a tab, only the link's owner can revoke it");
      if (s.member !== e.actor && !actor.admin) fail("not_authorised", "only the session's owner or the admin can revoke it");
      next.sessions = replaceWhere(state.sessions, (x) => x === s, (x) => ({ ...x, revoked_seq: e.seq }));
      break;
    }

    case "remove_member": {
      const id = e.body.member;
      if (!actor.admin) fail("not_authorised", "only the admin can remove a member");
      const m = state.members.find((x) => x.id === id);
      if (!m) fail("unknown_member", `no member ${id}`);
      if (m.removed_seq !== null) fail("bad_target", `${id} was already removed`);
      if (id === "m1") fail("not_authorised", "the admin (m1) cannot be removed");
      // a tab: the creator may cancel the invite before the other person joins; after that, nobody leaves
      if (state.tab && m.joined_seq !== null) fail("not_authorised", "in a tab, nobody can be removed once they joined");
      next.members = replaceWhere(
        state.members,
        (x) => x.id === id,
        (x) => ({
          ...x,
          removed_seq: e.seq,
          // their device boxes stop receiving read keys (only present if they ever had one)
          ...(x.boxes ? { boxes: x.boxes.map((b) => (b.removed_seq === null ? { ...b, removed_seq: e.seq } : b)) } : {}),
        }),
      );
      next.sessions = replaceWhere(
        state.sessions,
        (s) => s.member === id && s.revoked_seq === null,
        (s) => ({ ...s, revoked_seq: e.seq }),
      );
      next.invites = replaceWhere(state.invites, (i) => i.member === id && i.used_seq === null, (i) => ({ ...i, used_seq: e.seq }));
      next.together = state.together.map((p) => p.filter((x) => x !== id)).filter((p) => p.length >= 2);
      break;
    }

    case "expense": {
      const b = e.body;
      // A new expense names current members only. An amendment may keep naming a member removed since then, as
      // long as the entry it replaces already names them (so an old dinner can still be corrected).
      const old = b.replaces === undefined ? null : liveEntry(state, b.replaces, "expense", "replaces");
      const kept = old && old.kind === "expense" ? namedIn(old.body) : new Set<MemberId>();
      const named = (m: MemberId, what: string): void => {
        if (kept.has(m)) anyMember(state, m, what);
        else liveMember(state, m, what);
      };
      for (const s of b.paid) named(s.m, "paid");
      for (const s of b.owed) named(s.m, "owed");
      for (const it of b.items ?? []) for (const m of it.for) named(m, "items");
      checkLots(state, b.fx, b.currency);
      checkSaidBy(state, e, b.said_by, old?.body.said_by);
      const entry: Entry = { seq: e.seq, hash, ts: e.ts, actor: e.actor, kind: "expense", body: b, voided: null };
      next.entries = [...amend(state, b.replaces, "expense", e), entry];
      break;
    }

    case "payment": {
      const b = e.body;
      // from/to need only exist: settling up with someone who was removed must stay possible
      anyMember(state, b.from, "from");
      anyMember(state, b.to, "to");
      checkLots(state, b.fx, b.currency);
      checkSaidBy(state, e, b.said_by, b.replaces === undefined ? undefined : state.entries.find((x) => x.seq === b.replaces)?.body.said_by);
      const entry: Entry = { seq: e.seq, hash, ts: e.ts, actor: e.actor, kind: "payment", body: b, voided: null };
      next.entries = [...amend(state, b.replaces, "payment", e), entry];
      if (b.via) viaListed(state, b);
      break;
    }

    case "cash": {
      const b = e.body;
      liveMember(state, b.member, "member");
      checkSaidBy(state, e, b.said_by, b.replaces === undefined ? undefined : state.cash.find((x) => x.seq === b.replaces)?.body.said_by);
      let cash = state.cash;
      if (b.replaces !== undefined) {
        const old = liveCash(state, b.replaces, "replaces");
        // entries that drew on the old lot are credited to this one (ledger.liveLotSeq): same currency only
        if (old.body.currency !== b.currency) {
          fail("bad_target", `replaces: cash #${old.seq} is in ${old.body.currency}; a correction must keep that currency`);
        }
        cash = replaceWhere(cash, (c) => c === old, (c) => ({ ...c, voided: voidedBy(e, { replaced_by: e.seq }) }));
      }
      next.cash = [...cash, { seq: e.seq, hash, ts: e.ts, actor: e.actor, body: b, voided: null }];
      break;
    }

    case "void": {
      const { seq, reason } = e.body;
      const entry = state.entries.find((x) => x.seq === seq);
      const lot = state.cash.find((x) => x.seq === seq);
      const target = entry ?? lot;
      if (!target) fail("bad_target", `#${seq} is not an expense, payment or cash event`);
      if (target.voided) fail("bad_target", `#${seq} is already voided`);
      const voided = voidedBy(e, { reason });
      if (entry) next.entries = replaceWhere(state.entries, (x) => x === entry, (x) => ({ ...x, voided }) as Entry);
      else next.cash = replaceWhere(state.cash, (x) => x === lot, (x) => ({ ...x, voided }));
      break;
    }

    case "box": {
      // passkey-only (checkSig); the actor is joined and not removed (above)
      const key = e.body.key;
      if (state.members.some((m) => (m.boxes ?? []).some((b) => b.key === key))) fail("duplicate", "this box key was already used in this group");
      const live = (actor.boxes ?? []).filter((b) => b.removed_seq === null).length;
      if (live >= MAX_LIVE_BOXES) fail("bad_target", `at most ${MAX_LIVE_BOXES} device boxes per member: unbox one first`);
      next.members = replaceWhere(
        state.members,
        (m) => m.id === e.actor,
        (m) => ({ ...m, boxes: [...(m.boxes ?? []), { key, label: e.body.label, seq: e.seq, removed_seq: null }] }),
      );
      break;
    }

    case "unbox": {
      const key = e.body.key;
      const owner = state.members.find((m) => (m.boxes ?? []).some((b) => b.key === key));
      if (!owner) fail("bad_target", "no device box with that key");
      const box = owner.boxes!.find((b) => b.key === key)!;
      if (box.removed_seq !== null) fail("bad_target", `that box was already dropped at #${box.removed_seq}`);
      if (owner.id !== e.actor && state.tab) fail("not_authorised", "in a tab, only the box's owner can drop it");
      if (owner.id !== e.actor && !actor.admin) fail("not_authorised", "only the box's owner or the admin can drop it");
      next.members = replaceWhere(
        state.members,
        (m) => m.id === owner.id,
        (m) => ({ ...m, boxes: m.boxes!.map((b) => (b.key === key ? { ...b, removed_seq: e.seq } : b)) }),
      );
      break;
    }

    case "close":
      // passkey-only (checkSig); the actor is joined and not removed (above): either person of the tab
      if (!state.tab) fail("bad_target", "only a tab can be closed");
      next.closed = { seq: e.seq, actor: e.actor, ts: e.ts };
      break;

    case "pay_to": {
      // passkey-only (checkSig); the actor is joined and not removed (above). It replaces the actor's own whole list:
      // nobody sets anyone else's (the one exception to "anyone can update anything": a wrong address takes money)
      const was = actor.pay_to;
      if (canonical(e.body.ways) === canonical(was?.ways ?? [])) {
        fail("duplicate", was ? `these are already ${actor.name}'s ways to be paid (#${was.seq})` : `${actor.name} has no ways to be paid yet: nothing to clear`);
      }
      const ways = e.body.ways.map((w) => ({ ...w }));
      // a first list is not a change; replacing (or clearing) one the member had set is, so the others are told
      next.members = replaceWhere(state.members, (m) => m.id === e.actor, (m) => ({ ...m, pay_to: { ways, seq: e.seq, ts: e.ts, ...(was ? { changed: true as const } : {}) } }));
      break;
    }

    case "assumption": {
      const b = e.body;
      checkSaidBy(state, e, b.said_by, undefined);
      const rec: Assumption = { seq: e.seq, actor: e.actor, ts: e.ts, text: b.text };
      if (b.said_by !== undefined) rec.said_by = b.said_by;
      if (b.together !== undefined) {
        const seen = new Set<MemberId>();
        b.together.forEach((party, i) => {
          if (party.length < 2) fail("bad_shape", `together[${i}] needs 2 or more members`);
          for (const m of party) {
            liveMember(state, m, `together[${i}]`);
            if (seen.has(m)) fail("duplicate", `${m} is in more than one party (or twice in one)`);
            seen.add(m);
          }
        });
        rec.together = b.together.map((p) => [...p]);
        next.together = b.together.map((p) => [...p]);
      }
      // like together: the newest note that carries one sets it; a note without it leaves it as it is
      if (b.main_currency !== undefined) {
        rec.main_currency = b.main_currency;
        next.mainCurrency = b.main_currency;
      }
      if (b.archive !== undefined) {
        if (state.tab) fail("bad_target", "a tab is closed, not archived");
        if (b.archive === "on" && state.archived) fail("duplicate", `this group is archived already (#${state.archived.seq})`);
        if (b.archive === "off" && !state.archived) fail("bad_target", "this group is not archived");
        rec.archive = b.archive;
        if (b.archive === "on") next.archived = { seq: e.seq, actor: e.actor, ts: e.ts };
        else delete next.archived;
      }
      if (b.request !== undefined) {
        // who asks: the one who said it (a shared account), else the signer; who is asked: a member, with their party
        const by = b.said_by ?? e.actor;
        const from = b.request.from;
        const asked = liveMember(state, from, "request.from");
        if (sameSide(state, by, from)) fail("bad_target", from === by ? "nobody can ask themselves to pay" : `${asked.name} settles as one with you`);
        const open = state.requests ?? [];
        // one open request per pair of sides: asking again is a reminder that takes the old one's place
        const between = (r: OpenRequest) => sameSide(state, r.by, by) && sameSide(state, r.from, from);
        if (b.request.cancel === "yes") {
          if (!open.some(between)) fail("bad_target", `there is no open request to ${asked.name} to withdraw`);
          next.requests = open.filter((r) => !between(r));
        } else {
          next.requests = [...open.filter((r) => !between(r)), { seq: e.seq, by, from, ts: e.ts }];
        }
        rec.request = { ...b.request };
      }
      next.assumptions = [...state.assumptions, rec];
      break;
    }
  }
  // the first new money after an archive reopens the group by itself: archiving never stands in anybody's way
  if (next.archived && (e.type === "expense" || e.type === "payment" || e.type === "cash" || e.type === "void")) delete next.archived;
  if (next.requests?.length) {
    // a new payment from the asked side to the asking side answers a request (any amount: the asker can ask again);
    // a correction or an import of an older payment does not
    if (e.type === "payment" && e.body.replaces === undefined && e.body.imported === undefined) {
      const p = e.body;
      next.requests = next.requests.filter((r) => !(sameSide(next, r.from, p.from) && sameSide(next, r.by, p.to)));
    }
    // a removed person is neither asked nor asking any more
    if (e.type === "remove_member") next.requests = next.requests.filter((r) => r.by !== e.body.member && r.from !== e.body.member);
    // who settles as one changed: still one request per pair of sides (the newest), none within one side
    if (next.together !== state.together) next.requests = tidyRequests(next, next.requests);
  }
  return next;
}

/** The open requests under the parties now in force: the newest per pair of sides, none between two people who now
 * settle as one. Order kept (oldest first). */
function tidyRequests(state: State, list: OpenRequest[]): OpenRequest[] {
  const kept: OpenRequest[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i]!;
    if (sameSide(state, r.by, r.from)) continue;
    if (kept.some((k) => sameSide(state, k.by, r.by) && sameSide(state, k.from, r.from))) continue;
    kept.unshift(r);
  }
  return kept;
}

/** state.entries with the replaced entry (if any) voided by e; checks it is a live entry of the same kind. */
function amend(state: State, replaces: number | undefined, kind: "expense" | "payment", e: SignedEvent): Entry[] {
  if (replaces === undefined) return state.entries;
  const old = liveEntry(state, replaces, kind, "replaces");
  return replaceWhere(state.entries, (x) => x === old, (x) => ({ ...x, voided: voidedBy(e, { replaced_by: e.seq }) }) as Entry);
}

export async function foldAll(events: SignedEvent[]): Promise<State> {
  if (!Array.isArray(events) || events.length === 0) fail("bad_seq", "a chain needs at least the genesis event");
  let state: State | null = null;
  for (const e of events) state = await applyEvent(state, e);
  return state as State;
}

/**
 * The fold for a store that cannot refuse writes (an open, append-only log anyone may post to): walk the candidates in order, apply
 * each one that is valid on the state so far, skip the rest. The first valid genesis starts the state; after that,
 * of two events for the same seq the first valid one wins (the other no longer matches seq/prev). Deterministic:
 * the same candidates in the same order always give the same state. foldAll stays strict.
 */
export async function foldLog(
  candidates: unknown[],
): Promise<{ state: State | null; accepted: SignedEvent[]; skipped: Array<{ index: number; code: string }> }> {
  if (!Array.isArray(candidates)) fail("bad_shape", "candidates must be a list");
  let state: State | null = null;
  const accepted: SignedEvent[] = [];
  const skipped: Array<{ index: number; code: string }> = [];
  for (let index = 0; index < candidates.length; index++) {
    try {
      // one plain copy is checked and kept, so the candidate (or a getter on it) cannot differ from what `accepted` holds
      const copy = copyEvent(candidates[index]) as unknown as SignedEvent;
      state = await applyEvent(state, copy);
      accepted.push(copy);
    } catch (err) {
      skipped.push({ index, code: err instanceof ChainError ? err.code : "bad_shape" });
    }
  }
  return { state, accepted, skipped };
}

// ---------------------------------------------------------------------------------------------------- fingerprints

function memberNo(id: MemberId): number {
  return Number(id.slice(1));
}

/**
 * Who is in the group, with which key, as one short code people can compare out loud ("G·K3QZ-8F_A"): sha256 of
 * canonical([group id, [[id, pkh or "" before joining, 1 if removed else 0], ... in member order]]). It changes
 * exactly when a member is invited, joins (gets a key) or is removed; a re-issued invite does not change it.
 */
export async function groupFingerprint(state: State): Promise<{ hash: B64; fingerprint: string }> {
  const rows = [...state.members]
    .sort((a, b) => memberNo(a.id) - memberNo(b.id))
    .map((m) => [m.id, m.pkh ?? "", m.removed_seq !== null ? 1 : 0]);
  const hash = b64(await sha256(utf8(canonical([state.group, rows]))));
  return { hash, fingerprint: `G·${short(hash)}` };
}

/** "XXXX-XXXX": the first 8 letters and digits of a hash (its "-" and "_" are skipped, so the code never holds a
 * stray dash), upper-cased (ASCII only), split 4-4. */
function short(hash: B64): string {
  const s = hash.replace(/[-_]/g, "").slice(0, 8).replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32));
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** "#<seq> · XXXX-XXXX": the head of a chain as people compare it (server, web and scripts share this one). */
export function ledgerFingerprint(seq: number, hash: B64): string {
  return `#${seq} · ${short(hash)}`;
}

/** The membership history in seq order, from each member's invited/joined/removed seqs. m1 is "created" (genesis). */
export function membershipLog(
  state: State,
): Array<{ seq: number; what: "created" | "invited" | "joined" | "removed"; member: MemberId; name: string }> {
  type Row = { seq: number; what: "created" | "invited" | "joined" | "removed"; member: MemberId; name: string };
  const out: Row[] = [];
  for (const m of state.members) {
    if (m.id === "m1") out.push({ seq: m.invited_seq, what: "created", member: m.id, name: m.name });
    else {
      out.push({ seq: m.invited_seq, what: "invited", member: m.id, name: m.name });
      if (m.joined_seq !== null) out.push({ seq: m.joined_seq, what: "joined", member: m.id, name: m.name });
    }
    if (m.removed_seq !== null) out.push({ seq: m.removed_seq, what: "removed", member: m.id, name: m.name });
  }
  return out.sort((a, b) => a.seq - b.seq || memberNo(a.member) - memberNo(b.member));
}

/** A member by id ("m2", "M2"), or by exact name compared by codec.nameKey (ASCII letters case-insensitive, nothing
 * else folded); leading/trailing ASCII spaces of the query are ignored (names never have them). A name shared by a
 * removed and a current member means the current one. Throws unknown_member if none or ambiguous. */
export function findMember(state: State, idOrName: string): Member {
  const query = typeof idOrName === "string" ? idOrName.replace(/^ +| +$/g, "") : "";
  if (query === "") fail("unknown_member", "no member given");
  const key = nameKey(query);
  const byId = state.members.find((m) => m.id === key);
  if (byId) return byId;
  let found = state.members.filter((m) => nameKey(m.name) === key);
  if (found.length > 1) found = found.filter((m) => m.removed_seq === null);
  if (found.length === 1) return found[0]!;
  if (found.length === 0) fail("unknown_member", `no member called ${q(query)}`);
  fail("unknown_member", `more than one member is called ${q(query)}; use the id`);
}

/** The session with this key if it is usable at `at`: not revoked, at < expires, its member not removed, the ledger
 * not a closed tab. */
export function activeSession(state: State, key: string, at: string): Session | null {
  // a closed tab: no connector link works there any more
  if (state.closed) return null;
  const s = state.sessions.find((x) => x.key === key);
  if (!s || s.revoked_seq !== null || !(at < s.expires)) return null;
  const m = state.members.find((x) => x.id === s.member);
  if (!m || m.removed_seq !== null || m.joined_seq === null) return null;
  return s;
}
