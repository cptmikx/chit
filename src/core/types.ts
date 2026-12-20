// The contract. Every module (core, server, web) codes against these types. Types only: no runtime code here.
// Rules for all source: Node 24 runs .ts directly (type stripping), so erasable syntax only (no enums, no
// parameter properties, no namespaces), `import type` for types, relative imports end in `.ts`.
// src/core/* must run unchanged in Node 24 AND in a browser: only globalThis.crypto.subtle, TextEncoder, BigInt.
// No node: imports, no Buffer, in src/core.

/** base64url, no padding. */
export type B64 = string;
/** Member id inside one group: "m1" (the admin, from genesis), "m2", ... assigned in order by invite events. */
export type MemberId = string;
/** ISO 4217 code, upper case ("ARS", "USD"). */
export type Currency = string;
/** Integer amount in the currency's minor units (cents; CLP has none). Always a safe integer. Never a float. */
export type Minor = number;
/** A decimal number as a string, e.g. "0.000689" or "1450". Digits with an optional single "." ; no sign, no exponent. */
export type DecimalString = string;
/** UTC instant, exactly `new Date().toISOString()` form: 2026-12-09T18:30:00.000Z */
export type IsoTime = string;
/** Calendar day YYYY-MM-DD (the day on the receipt, in the place it was paid). */
export type Day = string;

// ---------------------------------------------------------------- signatures

/** Signed by a delegated session key (the key inside a person's connector link). */
export interface SigEd25519 {
  alg: "ed25519";
  /** raw 32-byte public key */
  key: B64;
  /** raw 64-byte signature over signingBytes(event) */
  sig: B64;
}

/** Signed by the person's passkey (WebAuthn assertion, ES256 / P-256). challenge = b64url(sha256(signingBytes(event))). */
export interface SigWebAuthn {
  alg: "webauthn";
  /** credential id */
  cred: B64;
  /** authenticatorData bytes */
  auth_data: B64;
  /** clientDataJSON bytes */
  client_data: B64;
  /** signature as the authenticator returned it (ASN.1 DER) */
  sig: B64;
}

export type Sig = SigEd25519 | SigWebAuthn;

// ---------------------------------------------------------------- event bodies

export interface PasskeyRef {
  /** credential id */
  cred: B64;
  /** public key, SubjectPublicKeyInfo DER (what AuthenticatorAttestationResponse.getPublicKey() returns). P-256 only. */
  spki: B64;
}

/** A session key the passkey delegates to: it may sign entries for this member until `expires`, unless revoked. */
export interface SessionGrant {
  key: B64;
  /** e.g. "Claude connector" */
  label: string;
  expires: IsoTime;
}

export interface GenesisBody {
  /** group name */
  name: string;
  /** e.g. "https://chit.example". Every WebAuthn signature in this chain must come from this origin. */
  origin: string;
  /** WebAuthn RP ID: the origin's hostname */
  rp_id: string;
  admin_name: string;
  passkey: PasskeyRef;
  /** b64url(sha256(utf8(view key))): the read key of the dashboard */
  view_hash: B64;
  session?: SessionGrant;
  /** the group's main currency from the start, the creator's choice (a later note may change it); left out: none
   * chosen, and the event hashes exactly as before */
  main_currency?: Currency;
  /** present only on a tab: a ledger of exactly two people (TAB_WRITES). The genesis invites the other person at once
   * (m2, at seq 1). Left out: an ordinary group, and the event hashes exactly as before. */
  tab?: TabGenesis;
  /** an ordinary group that invites people from its first entry (MEMBER_GROUPS): m2, m3, ... in this order, each
   * invited at seq 1, none joined yet. 1..MAX_GENESIS_INVITES; never with `tab`. Left out: the event hashes exactly as
   * before. */
  invites?: GenesisInvite[];
}

/** A person the genesis invites, as an `invite` event would (the admin's passkey signs it, in the genesis). */
export interface GenesisInvite {
  /** their name (the same rule as any member's name; not the creator's, not another's here) */
  name: string;
  /** ed25519 public key of their one-time invite key (its seed travels in their join link) */
  invite_key: B64;
  /** someone the creator already shares a group with (MEMBER_GROUPS): the pkh of the passkey they use there. That
   * passkey may join with its own signature alone, no join link; anyone else still needs the link's invite signature */
  pkh?: B64;
}

/** The other person of a tab, invited by the genesis itself. */
export interface TabGenesis {
  /** their name (the same rule as any member's name; not the creator's) */
  name: string;
  /** ed25519 public key of their one-time invite key (its seed travels in the join link) */
  invite_key: B64;
  /** a fresh start of a closed tab, signed by the starter: that tab's id and its head hash at the close. The server
   * lets one tab only ever start from it, and only by one of its two people (by passkey). */
  from?: TabFrom;
}

/** The closed tab a fresh one continues. */
export interface TabFrom {
  group: string;
  head: B64;
}

export interface InviteBody {
  /** the new member's id: must be "m" + (members.length + 1) */
  member: MemberId;
  name: string;
  /** ed25519 public key of the one-time invite key (its seed travels in the join link) */
  invite_key: B64;
}

export interface JoinBody {
  member: MemberId;
  passkey: PasskeyRef;
  /** ed25519 signature by the invite key over utf8(`chit-join:${group}:${member}:${pkh}`), pkh = pkhOf(passkey.spki);
   * left out only by the passkey a genesis invite names (GenesisInvite.pkh, MEMBER_GROUPS) */
  invite_sig?: B64;
  session?: SessionGrant;
}

export type DelegateBody = SessionGrant;

export interface RevokeBody {
  /** the session key to revoke */
  key: B64;
}

export interface RemoveMemberBody {
  member: MemberId;
}

/** A device's X25519 public key, reserved for a store that keeps records encrypted. Nothing uses it today: read keys do
 * not rotate. Kept so that a record that holds one still folds. Passkey-only, so the record cannot swap it. */
export interface BoxBody {
  /** raw 32-byte X25519 public key */
  key: B64;
  /** e.g. "Ana's phone" */
  label: string;
}

/** Drops a device box (lost phone). By the box's owner or the admin. */
export interface UnboxBody {
  key: B64;
}

export interface Share {
  m: MemberId;
  amt: Minor;
}

export interface Item {
  label: string;
  amt: Minor;
  /** who shares this item, equally. Non-empty, no repeats. */
  for: MemberId[];
}

/** A conversion rate somebody looked up. The server stores it and never makes one up. */
export interface Fx {
  to: Currency;
  /** units of `to` for ONE unit of the entry's currency (major units). 1 ARS = 0.000689 USD -> "0.000689" */
  rate: DecimalString;
  /** where it came from: "Google Finance", "blue dollar, cambio on Florida st", "agreed in the group" */
  source: string;
  as_of?: Day;
  /** the exact amount in `to` for the WHOLE entry, when known (what the bank charged; or the cost share of the
   * cash used). When present, conversion uses it as the converted total instead of total * rate, and `rate` is the
   * derived charged/total (12 significant digits) for display. */
  charged?: Minor;
  /** the cash this entry was paid from: seqs of `cash` events in the entry's currency, with how much of each
   * (in the entry's currency). Bookkeeping only: lets views show how much of each cash source is left. */
  lots?: Array<{ seq: number; amt: Minor }>;
}

/** Somebody got cash (or any money) in one currency at a known cost in another: an ATM withdrawal with its fee, a
 * Western Union pickup, an exchange office. No effect on balances. Cash expenses paid from it later carry its
 * effective rate, so fees are shared in proportion to use. Loose on purpose: `source` is free text. */
export interface CashBody {
  member: MemberId;
  /** what they got, e.g. 1,000,000.00 ARS */
  currency: Currency;
  amount: Minor;
  /** what it cost in all, fees included, e.g. 400.00 EUR. cost_currency != currency */
  cost_currency: Currency;
  cost: Minor;
  /** "ATM Banco Nacion, Revolut, fee included", "Western Union pickup" */
  source: string;
  date: Day;
  note?: string;
  /** seq of a live cash event this one replaces */
  replaces?: number;
  /** see ExpenseBody.said_by */
  said_by?: MemberId;
}

export interface ExpenseBody {
  desc: string;
  date: Day;
  /** IANA zone of the place, optional */
  tz?: string;
  /** local time of day it happened, "HH:MM" (00:00..23:59), when known (a receipt, "just now") */
  time?: string;
  /** for something that spans days (a stay, a car rental, a pass): the last day it covers, >= date. A hotel from
   * the 5th, checking out on the 8th, has date 5th and end_date 7th (its last night). */
  end_date?: Day;
  /** what kind of thing it is, lower case, free: "food", "stay", "flight", "transport", "groceries", ... 1..60 */
  kind?: string;
  /** where: the place's name as the receipt prints it, and/or the town. Free text, 1..120 */
  place?: string;
  currency: Currency;
  /** what was paid in all, tip and tax included. > 0 */
  total: Minor;
  /** who paid. amounts > 0, sum = total, no member twice */
  paid: Share[];
  /** optional itemisation. When present, `owed` MUST equal computeShares(items, total). */
  items?: Item[];
  /** who owes what. amounts > 0, sum = total, no member twice */
  owed: Share[];
  /** at most one per `to`; `to` differs from `currency` */
  fx?: Fx[];
  note?: string;
  /** seq of a live expense this one replaces (an amendment). The old one is then voided by this event. */
  replaces?: number;
  /** set when this entry was brought over from somewhere else: where from, e.g. "Splitwise, as of 2026-12-09".
   * Also used for an opening balance ("totals so far"). 1..120 chars. */
  imported?: string;
  /** who was speaking, when it was not the one who signed: two people share one assistant account and so one
   * connector link. A member of the group, never the actor (then it is left out). A label only: the actor still
   * signs, and balances never look at it. */
  said_by?: MemberId;
}

export interface PaymentBody {
  from: MemberId;
  to: MemberId;
  currency: Currency;
  /** > 0 */
  amount: Minor;
  date: Day;
  time?: string;
  fx?: Fx[];
  note?: string;
  /** seq of a live payment this one replaces */
  replaces?: number;
  /** see ExpenseBody.imported */
  imported?: string;
  /** see ExpenseBody.said_by */
  said_by?: MemberId;
  /** how it was paid, when the payer picked one of the payee's ways to pay (PAY_TO_WRITES): the way's kind and its
   * address as it was at the moment of paying, so a later change of the payee's list never rewrites what was paid
   * where. Left out: the body and its hash are exactly as before. */
  via?: PayVia;
}

/** One way a member takes money (their own `pay_to` list). Strings only: the record's encoding has no true/false.
 * The rules (src/core/payto.ts): a Revolut tag without "@"; an IBAN compact and upper-case with valid check digits,
 * the account holder's name, an optional BIC; a crypto address for one of the pairs in PAY_PAIRS. */
export type PayWay = RevolutWay | IbanWay | CryptoWay;

export interface RevolutWay {
  kind: "revolut";
  /** the Revolut tag, without "@" or a revolut.me/ prefix: [A-Za-z0-9._-]{3,32} */
  handle: string;
}

export interface IbanWay {
  kind: "iban";
  /** compact, upper case: "DE89370400440532013000" */
  iban: string;
  /** the account holder, 1..70 characters */
  name: string;
  /** 8 or 11 of [A-Z0-9] */
  bic?: string;
}

export interface CryptoWay {
  kind: "crypto";
  /** "ethereum", "base", "solana": with `token`, one of PAY_PAIRS */
  network: string;
  /** "USDC" */
  token: string;
  address: string;
}

/** A member's own list of ways to be paid; it replaces their whole list. Passkey-only, and only ever the actor's own:
 * a connector link can be shared, and a swapped address takes the money. `[]` clears it. */
export interface PayToBody {
  /** 0..6 ways, no two the same */
  ways: PayWay[];
}

/** How a payment was made: the payee's way, copied when paying (`to`: the handle, the IBAN or the address). */
export type PayVia =
  | { kind: "revolut"; to: string }
  | { kind: "iban"; to: string }
  | { kind: "crypto"; network: string; token: string; to: string; tx?: string };

/** A stated assumption of the group, in plain words, e.g. "Ben and Cy settle as one; the split between them is
 * not tracked". Optionally says who counts as one party for balances, and which currency the group wants its totals
 * in. Assumptions are never removed; a later one with `together` replaces the current parties (`together: []` clears
 * them), a later one with `main_currency` replaces the main currency. */
export interface AssumptionBody {
  text: string;
  /** parties: each a list of 2+ different members; a member in at most one party */
  together?: MemberId[][];
  /** see ExpenseBody.said_by */
  said_by?: MemberId;
  /** the group's main currency from here on: the one its totals are shown in. A choice somebody made (any member,
   * in the open), never a guess. Left out: the main currency stays as it is. */
  main_currency?: Currency;
  /** "on": the group is archived (over; it moves under "Archived" on everyone's home). "off": reopened. Any member, in
   * the open; nothing is removed or locked, and the next expense, payment, cash or void reopens it by itself. Not in a
   * tab (a tab is closed instead). Left out: as it was. (A string: the record's encoding has no true/false.) */
  archive?: "on" | "off";
  /** a payment request (REQUEST_WRITES): the one who said it asks `from`, and the party `from` is in, to pay them
   * back. Left out: no request. */
  request?: RequestBody;
}

/** "Please pay me back": the speaker (`said_by`, else the actor) asks `from` (and their party) to settle what they owe
 * them. No amount: it is always what Settle up shows between the two of them now. A newer request between the same two
 * sides replaces it (a reminder); `cancel: "yes"` withdraws it; a payment from their side to the speaker's answers it.
 * (A string: the record's encoding has no true/false.) */
export interface RequestBody {
  from: MemberId;
  cancel?: "yes";
}

/** A request nobody has answered yet (State.requests). */
export interface OpenRequest {
  /** the note that made it */
  seq: number;
  /** who asks: the note's said_by, else its actor */
  by: MemberId;
  /** who is asked (with their party) */
  from: MemberId;
  ts: IsoTime;
}

/** "Everything up to here is right." Passkey-only, empty body: the signature commits to `prev`, i.e. the whole
 * chain before this event. One tap on the dashboard, whenever the person likes (e.g. before settling up). */
export type ConfirmBody = Record<string, never>;

/** Closes a tab for good (a lost passkey: close it and start a fresh one with the balance). Passkey-only, empty body,
 * by either joined person; valid in a tab only. After it the record takes nothing more and every connector link stops
 * there; it stays readable. */
export type CloseBody = Record<string, never>;

export interface VoidBody {
  /** seq of a live expense, payment or cash event */
  seq: number;
  reason: string;
}

// ---------------------------------------------------------------- events

export interface EventBase {
  v: 1;
  group: string;
  /** 1 for genesis, then +1 each */
  seq: number;
  /** eventHash of the previous event; "" for genesis */
  prev: B64;
  ts: IsoTime;
  actor: MemberId;
}

export type EventBodyOf =
  | { type: "genesis"; body: GenesisBody }
  | { type: "invite"; body: InviteBody }
  | { type: "join"; body: JoinBody }
  | { type: "delegate"; body: DelegateBody }
  | { type: "revoke"; body: RevokeBody }
  | { type: "remove_member"; body: RemoveMemberBody }
  | { type: "expense"; body: ExpenseBody }
  | { type: "payment"; body: PaymentBody }
  | { type: "void"; body: VoidBody }
  | { type: "assumption"; body: AssumptionBody }
  | { type: "cash"; body: CashBody }
  | { type: "confirm"; body: ConfirmBody }
  | { type: "box"; body: BoxBody }
  | { type: "unbox"; body: UnboxBody }
  | { type: "close"; body: CloseBody }
  | { type: "pay_to"; body: PayToBody };

export type EventType = EventBodyOf["type"];
/** An event before it is signed. signingBytes() covers exactly this. */
export type UnsignedEvent = EventBase & EventBodyOf;
export type SignedEvent = UnsignedEvent & { sig: Sig };

// ---------------------------------------------------------------- folded state (JSON-serialisable)

export interface Member {
  id: MemberId;
  name: string;
  admin: boolean;
  /** null until the person joined */
  passkey: PasskeyRef | null;
  /** pkhOf(passkey.spki), null until joined */
  pkh: B64 | null;
  invited_seq: number;
  joined_seq: number | null;
  removed_seq: number | null;
  /** the highest seq this member's PASSKEY has attested (a confirm event commits to everything before it; the
   * genesis/join event counts for itself). null until joined. Entries above it were logged through a link only. */
  confirmed_seq: number | null;
  /** device boxes (`box` events), in order; absent until the member's first one */
  boxes?: MemberBox[];
  /** the member's ways to be paid: their newest `pay_to`. Absent (not even the key) until they set one, so an older
   * record folds to exactly the state it always did. */
  pay_to?: PayTo;
}

/** A member's list as their newest `pay_to` left it. */
export interface PayTo {
  ways: PayWay[];
  /** the `pay_to` event that set it, and when */
  seq: number;
  ts: IsoTime;
  /** this event replaced a list the member had already set (a first list is not a change; clearing one is): the
   * page and the assistant say "changed on 22 Dec, check with Ana before sending" for a while */
  changed?: true;
}

export interface MemberBox {
  key: B64;
  label: string;
  seq: number;
  /** the `unbox` or `remove_member` that dropped it */
  removed_seq: number | null;
}

export interface Session {
  key: B64;
  member: MemberId;
  label: string;
  expires: IsoTime;
  granted_seq: number;
  revoked_seq: number | null;
}

export interface Invite {
  member: MemberId;
  invite_key: B64;
  /** from a genesis that named this person's passkey (GenesisInvite.pkh): that passkey joins without the invite key */
  pkh?: B64;
  seq: number;
  used_seq: number | null;
}

export interface Voided {
  /** the void event, or the replacing expense/payment */
  by_seq: number;
  actor: MemberId;
  ts: IsoTime;
  reason?: string;
  /** set when voided by an amendment */
  replaced_by?: number;
}

export type Entry =
  | { seq: number; hash: B64; ts: IsoTime; actor: MemberId; kind: "expense"; body: ExpenseBody; voided: Voided | null }
  | { seq: number; hash: B64; ts: IsoTime; actor: MemberId; kind: "payment"; body: PaymentBody; voided: Voided | null };

export interface CashLot {
  seq: number;
  hash: B64;
  ts: IsoTime;
  actor: MemberId;
  body: CashBody;
  voided: Voided | null;
}

export interface Assumption {
  seq: number;
  actor: MemberId;
  ts: IsoTime;
  text: string;
  together?: MemberId[][];
  /** the body's said_by, when it has one (absent otherwise, so older notes fold to the same state) */
  said_by?: MemberId;
  /** the body's main_currency, when it has one (absent otherwise) */
  main_currency?: Currency;
  /** the body's archive, when it has one (absent otherwise) */
  archive?: "on" | "off";
  /** the body's request, when it has one (absent otherwise) */
  request?: RequestBody;
}

export interface State {
  group: string;
  name: string;
  origin: string;
  rp_id: string;
  view_hash: B64;
  head: { seq: number; hash: B64; ts: IsoTime };
  members: Member[];
  sessions: Session[];
  invites: Invite[];
  /** expenses and payments in seq order, voided ones included (flagged) */
  entries: Entry[];
  /** every cash event in seq order, voided ones included (flagged) */
  cash: CashLot[];
  /** every assumption event, in order */
  assumptions: Assumption[];
  /** the parties in force: the `together` of the latest assumption that has one; [] if none. remove_member then
   * drops the removed member from it (a party left with one member disappears), so it may be smaller than that
   * assumption's `together`. */
  together: MemberId[][];
  /** the group's main currency: the `main_currency` of the newest assumption that has one, else the genesis's. Absent
   * (not even the key) while neither set one, so an older record folds to exactly the state it always did. Views that
   * need a currency then fall back to ledger.mainCurrencyOf's rule. */
  mainCurrency?: Currency;
  /** a tab: two people only (its genesis had `tab`). Absent (not even the key) for every ordinary group, so an older
   * record folds to exactly the state it always did. */
  tab?: true;
  /** a tab started fresh from a closed one (its genesis `tab.from`). Absent otherwise. */
  tab_from?: TabFrom;
  /** a closed tab: the `close` event. Absent until then. Nothing is accepted after it; no connector link works. */
  closed?: { seq: number; actor: MemberId; ts: IsoTime };
  /** an archived group: the note that archived it. Absent (not even the key) while open, so an older record folds to
   * exactly the state it always did. A note with archive "off", or any expense, payment, cash or void, removes it:
   * everything keeps working while archived, and the first new money reopens the group. */
  archived?: { seq: number; actor: MemberId; ts: IsoTime };
  /** payment requests nobody has answered yet, oldest first. Absent (not even the key) until the first request, so an
   * older record folds to exactly the state it always did. A request leaves it when it is withdrawn, replaced by a
   * newer one between the same two sides, answered by a payment from the asked side to the asking side, or when
   * either person is removed. */
  requests?: OpenRequest[];
}

// ---------------------------------------------------------------- ledger views

/** net[m] > 0: the group owes m. net[m] < 0: m owes the group. Sums to 0. Members with 0 may be omitted.
 * After mergeNet() a key may be a party: member ids joined by "+", e.g. "m2+m3". */
export type Net = Record<MemberId, Minor>;

export interface Transfer {
  /** a member id, or a party key like "m2+m3" when simplify() ran on a mergeNet() result */
  from: MemberId;
  /** a member id, or a party key like "m2+m3" */
  to: MemberId;
  amount: Minor;
}

export interface ConvertedView {
  currency: Currency;
  /** everything that has a recorded (or supplied) rate into `currency`, summed. Sums to 0. */
  net: Net;
  /** entries with no rate into `currency`, left in their own currency */
  unconverted: Record<Currency, Net>;
  /** seqs of the entries in `unconverted` */
  missing: number[];
  /** how each foreign currency was converted: number of entries and the rates used */
  used: Array<{ from: Currency; entries: number; rates: Array<{ rate: DecimalString; source: string; entries: number }> }>;
}

/** One cash source and how much of it the live entries have used. remaining < 0 means more was logged than the lot held. */
export interface CashLotView {
  seq: number;
  member: MemberId;
  currency: Currency;
  amount: Minor;
  cost_currency: Currency;
  cost: Minor;
  /** cost/amount in major units, 12 significant digits */
  rate: DecimalString;
  source: string;
  date: Day;
  used: Minor;
  remaining: Minor;
}
