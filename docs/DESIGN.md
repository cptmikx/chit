# Chit design

The dense reference: every rule, field and route. For the guided tour, read [HOW_IT_WORKS.md](HOW_IT_WORKS.md) first.

A shared expense ledger. Each person's assistant talks to it through their own connector link. Every change is a
signed event in an append-only hash chain; balances are computed from the events. Types: `src/core/types.ts` (the
contract).

```
phone: Claude ──connector link (holds the session seed)──▶ server ──▶ SQLite: events (append-only, hash-chained)
phone: browser dashboard ──passkey (Face ID) signs: group, join, delegation──▶ server
dashboard ◀── all events ── re-verifies every signature and the chain in the browser, computes balances itself
```

## Principles, most important first

1. **Records can never be lost.** Append-only events: an event row is never updated or deleted (the only UPDATE in the
   code marks a create code as used, in `create_codes`); and every browser that opens the dashboard keeps its own copy
   of the full chain (and can download it).
2. **No balance changes without an appended record.** Balances are never stored: they are computed from the events,
   on the server and again in each browser.
3. **Everyone can update everything.** Any member may fix or void any entry, through their Claude. A change is a new
   signed event on top; the old one stays visible.
4. **A normal conversation behaves normally.** The assistant writes what the person asked for, one entry per thing
   said. It never reorganises, merges, re-splits, voids, replaces, imports or restates assumptions on its own
   initiative: only on an explicit request. A clear, simple ask saves in one call (`confirmed: true`); a preview
   comes first only when the assistant had to guess who owes what, when a guard says it needs a look, and always for
   `chit_import` and `chit_amend`.
5. **One shared default dashboard.** Custom charts and views are something a person asks their own Claude to build
   from the data (`chit_history`); the shared dashboard stays the common picture.

## Trust model (say it plainly)

- **Identity = a passkey** made on the dashboard (WebAuthn, P-256). `pkh = b64url(sha256(SPKI DER))`. A group is a
  list of members with pkhs; the admin (m1) invites people.
- **Delegation:** the passkey signs a grant for an ed25519 **session key** (label, expiry). The session key's 32-byte
  **seed is the connector credential**: it sits in the person's connector URL (`/mcp/<seed>`) or Bearer header.
- **The server stores no signing key.** On each MCP write it derives the key from the seed in the request, builds the
  event (seq, prev, ts), signs, appends, and drops the seed (best effort: strings linger in memory until collected).
  The database holds public keys only.
- **Append-only hash chain:** `prev` = hash of the previous event, from the first event on. Nothing is edited or
  deleted. A fix is a new event (`void`, or an expense/payment with `replaces`).
- Passkey-only (WebAuthn) events (`PASSKEY_ONLY` in `src/core/chain.ts`): `genesis`, `join`, `delegate`, `invite`,
  `remove_member`, `confirm`, `box`. A passkey may also sign any other type, and passkey-signed events are the only
  kind the web route accepts. Session-signed (ed25519): every other type (`expense`, `payment`, `void`, `assumption`,
  `cash`, `revoke`, `unbox`), through MCP only.

### What this proves, and to whom

**History cannot be changed behind anyone's back.** Whoever remembers one head hash can detect any later edit,
removal or reordering of what came before it. Three independent rememberers:

- each phone: the dashboard keeps the last head and a full copy of the record, and re-verifies the chain and every
  signature itself;
- each assistant: every tool result ends with the **record check code** (`ledgerFingerprint` in code) (`#47 · K7Q2-M9XA` = entry number + start
  of the head hash). The assistant compares it with what it saw earlier in the chat and says so if it no longer
  matches. Two people with the same check code have the identical history;
- anyone with the repo: `node scripts/verify.ts` checks a downloaded record (or the live group) with code that did
  not come from the server; `chit_record` hands an assistant the raw signed events to do the same.

**A stolen database or backup cannot forge anything.** No seed, no invite seed and no passkey is in it.

**What it does not prove.** Stated plainly, because the difference matters:

- *New entries by a malicious operator.* The connector link is a signing key and it passes through the server.
  Whoever runs the server (or code running on it) could keep a seed and append new, validly signed entries as that
  member until the link expires or is revoked. The chain stays consistent; the only tell is an entry the member did
  not make. An assistant company that holds the link has the same power.
- *The checker the server hands out.* `app.js` comes from the server, so a malicious server could show a false
  "verified". The repo's verifier and the assistant's check-code comparison do not depend on it.
- *A leaked connector link* (the admin's too) can write entries, payments, voids, notes and cash sources as that
  member, and revoke or unbox what that member may, until it expires or is revoked. It cannot invite, remove, add a
  link or confirm: those are passkey-only.
- *Invites* are made only on the dashboard, signed by the admin's passkey; the invite seed is generated on the phone.
  `chit_invite` writes nothing and says how to invite there.
- *A removed member who kept the dashboard link* can still read: the view key does not change on the server (no
  read-key rotation yet). Their connector links stop at once.
- *Showing two people two different histories* works only until they compare check codes.

If you do not want to trust whoever runs the server: run your own ([SELF_HOST.md](SELF_HOST.md)). That is the answer, and it
is why the code is open.

## Bytes

- `canonical(value)`: JSON with object keys sorted by UTF-16 code unit order, no whitespace, `JSON.stringify` string
  escaping, numbers must be safe integers (throw otherwise), `undefined` properties dropped, no `null` inside events
  (throw), arrays in order. Returns a string; bytes = UTF-8.
- `signingBytes(event)` = utf8(canonical(event without `sig`)).
- `eventHash(signed)` = b64url(sha256(utf8(canonical(signed event, `sig` included)))).
- ed25519: signature over `signingBytes`. WebAuthn: `challenge` = b64url(sha256(signingBytes)).
- WebAuthn verification (server and browser, same code): parse `client_data` as JSON: `type === "webauthn.get"`,
  `challenge` equals the expected challenge, `origin === state.origin` (genesis: `body.origin`). `auth_data`: at least
  37 bytes, first 32 = sha256(utf8(rp_id)), flags byte has UP (0x01). Signature: DER -> raw r||s (each left-padded /
  trimmed to 32 bytes), ECDSA P-256 SHA-256 over `auth_data || sha256(client_data)`, public key = the member's SPKI.
  `sig.cred` must equal the member's `passkey.cred`.

## Fold rules (`applyEvent`)

Common: `v === 1`; no unknown keys anywhere in the event (strict shapes); `group` matches; `seq = head.seq + 1`;
`prev = head.hash`; `ts` is a valid IsoTime and `>= head.ts`; actor exists, has joined, is not removed (except
genesis/join, see below); signature valid and authorised:

- ed25519: `sig.key` is a session of `actor`, `revoked_seq === null`, `event.ts < expires`. Not allowed for
  genesis/join/delegate/invite/remove_member/confirm/box (**who is in the group, and with which key, changes only by
  passkey**: no connector link, and so no server, can do it).
- webauthn: verified against `actor`'s passkey.

Per type:

| type | who | rules | effect |
|---|---|---|---|
| genesis | m1 | seq 1, prev "", actor "m1"; name/admin_name 1..80 chars; origin is an https URL (or http://localhost[:port]) with no path, rp_id = its hostname; webauthn sig by `body.passkey`; optional session (expires > ts, at most 400 days ahead); optional `main_currency` (the creator's choice: the same rule as on a note) | state created; member m1 admin, joined; `state.mainCurrency` = `main_currency` when present |
| invite | admin, passkey | `member` = "m"+(members.length+1); name 1..80, not equal (ASCII case-insensitive) to a non-removed member's name; invite_key 32 bytes, unused. **Re-issue:** `member` may instead be an existing member who has not joined and is not removed, with the same name: their old invite is used up and the new key replaces it (same id, their entries stay) | member added (no passkey yet) + invite |
| join | the invited member | actor = body.member; an unused invite for that member; member not removed; `invite_sig` valid; webauthn sig by `body.passkey`; passkey cred and pkh not used by another member; optional session | member gets passkey/pkh, joined_seq; invite used |
| delegate | self | webauthn only; key 32 bytes, never seen before in this group; label 1..80; expires > ts, at most 400 days ahead | session added |
| revoke | session owner or admin | key is a non-revoked session | session revoked |
| remove_member | admin, passkey | member exists, not removed, not m1 | member removed; their sessions revoked; their unused invites used up; their device boxes dropped |
| expense | any member | `validateExpense`; every member in paid/owed/items exists and is not removed (invited-not-joined is fine; with `replaces`, a removed member the replaced entry already names is fine too); `replaces`: a live (not voided) expense | entry added; replaced entry voided (`replaced_by`) |
| payment | any member | `validatePayment`; from/to exist (removed is allowed: a payment settles a debt, it adds no spending); `replaces`: a live payment | same |
| void | any member | seq is a live entry; reason 1..300 chars | entry voided |
| assumption | any member | text 1..1000 chars; `together` (optional): each party has 2+ different members that exist and are not removed, a member in at most one party; `[]` is allowed (clears); `main_currency` (optional): a currency code, the same rule as an entry's currency (3 upper-case letters) | pushed to `state.assumptions`; if `together` is present, `state.together` = it; if `main_currency` is present, `state.mainCurrency` = it |
| cash | any member | `validateCash`: currency != cost_currency, amount > 0, cost > 0, source 1..120, date a real day; `member` exists, not removed; `replaces`: a live cash event in the same `currency` | pushed to `state.cash`; replaced lot voided |
| confirm | self, passkey | body `{}` | that member's `confirmed_seq` = seq - 1: "my passkey has seen and agrees with everything up to here". Genesis and join set it to their own seq |
| box | self, passkey | key 32 bytes (a device's X25519 public key, reserved for a store that keeps records encrypted; the server does not use it), never used as a box key in this group; label 1..80; at most 16 live boxes per member | box added to the member |
| unbox | box owner or admin (passkey or session) | key is a box that is not dropped yet | box dropped (`removed_seq`) |

**`said_by` (optional, on expense, payment, cash and assumption):** who said it, when the actor's connector link sits in
an assistant account two people share. A label only: it changes no share, no balance and no rule. It must be a member
other than the actor, joined or invited and not removed; on a correction (`replaces`), a removed member the replaced
entry already names as `said_by` is fine. Left out, the body and its hash are exactly as before, so every older record
folds to the same state and the same check codes.

**`main_currency` (optional, on assumption and on genesis):** the group's main currency from this event on: the currency totals are
shown in (the dashboard's header and "Show in", `chit_balances` with no currency asked for). A decision someone in the
group makes, in the open, not a guess. Any member may set or change it; the newest note that carries one wins, and a
note without it keeps it (notes cannot be voided, so a later note is how it changes). It changes no share and no
balance, only the currency they are shown in. `state.mainCurrency` is absent until a note sets one, so every older
record folds to the same state and the same check codes. On the genesis it is the creator's choice, so a group is
born in its creator's currency (the create page fills it in from what the person last chose on that device); a later
note changes it as ever. While none is set, `mainCurrencyOf` (below) falls back.

`void` may also target a live `cash` event. `replaces` never crosses kinds (expense->expense, payment->payment,
cash->cash). `fx[].lots` on an expense/payment: every `seq` is a `cash` event (voided or not) whose `currency` equals
the entry's currency; `amt` > 0; no seq twice; `lots` on at most one fx item per entry; the lots of one entry sum to
at most its amount; a lot may be overdrawn (flexible on purpose).
`fx[].charged`: integer > 0.

`remove_member` also drops the removed member from `state.together` (a party left with one member disappears).

**Limits (so nothing can overflow or flood):** an event is at most 16384 canonical characters; at most 100 items,
8 fx items, 16 lots, 50 paid and 50 owed rows; at most 50000 events per group; every amount at most 1e11 minor
units. 50000 x 1e11 < 2^53, so no sum in any view can leave the exact-integer range.

**Text is engine-independent:** names, labels and every free-text field reject control, format, bidi and invisible
characters by one fixed regex, and leading/trailing spaces. Name comparison lowercases A-Z only. No rule depends on
the JavaScript engine's Unicode tables, so the server and every browser decide identically.

**Keys:** a passkey `spki` is exactly the 91-byte uncompressed P-256 form. WebAuthn signatures must be low-S (the
browser normalises before posting), so one signature has one encoding and one event hash.

### Fingerprints

- **Record check code** (`ledgerFingerprint`) `#47 · K7Q2-M9XA` = head seq + first 8 letters and digits of the head hash (`-` and `_` skipped), upper-cased. Same check code =
  identical history. `ledgerFingerprint(seq, hash)`.
- **Group check code** (`groupFingerprint`) `G·A1B2-C3D4` = sha256 over the group id and, per member in id order, `[id, pkh, removed]`.
  `groupFingerprint(state)`. It changes exactly when someone is invited, joins (gets a key) or is removed, and
  never otherwise. Assistants remember it and warn at once when it changes, with `membershipLog(state)` saying what
  happened. Since those three events are passkey-only, nothing that holds only connector links can move it.
- **Confirmed vs via link:** an entry with `seq <= confirmed_seq` of the member who logged it is "confirmed by
  passkey"; above that it is "via link" (signed by the delegated session key only). One tap on the dashboard
  ("Confirm everything so far") seals it. A forged entry by whoever holds a link can never become confirmed.

### Any append-only store (`foldLog`)

The record does not need a trusted server, only somewhere persistent that keeps order. `foldLog(candidates)` walks
an ordered log that anyone may have written to, applies what verifies and skips the rest, deterministically. So the
same signed events fold to the same state from SQLite, from a file, or from any other open, append-only log.

Errors: throw `ChainError` (`code` + message). Codes: `bad_shape`, `bad_seq`, `bad_prev`, `bad_time`, `bad_sig`,
`not_authorised`, `unknown_member`, `bad_money`, `bad_target`, `duplicate`.

## Money (`src/core/money.ts`)

- All amounts are integers in minor units. `exponentOf(currency)`: 0 for
  `BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF`, 3 for `BHD IQD JOD KWD LYD OMR TND`, else 2.
  Currency codes: `/^[A-Z]{3}$/`.
- `parseAmount("140000" | "12.5" | "12.50", cur)`: decimal string -> Minor; more decimals than the exponent is an
  error (never round input); also accepts a JS number only if it is a safe integer or has at most `exponent`
  decimals when printed with `toFixed`. Reject negatives, NaN, > 1e13 minor.
- `apportion(total >= 0, weights[] (each >= 0, sum > 0))`: largest-remainder split, exact in BigInt.
  `base_i = floor(total*w_i/W)`; the `total - sum(base)` leftover units go one each to the largest
  `(total*w_i) mod W`, ties to the lower index. Sum of the result = total.
- `computeShares(items, total)`: (1) each item `amt` (> 0) is apportioned equally over `for` in listed order;
  (2) `sub[m]` = sum of m's item parts, members ordered by first appearance; `S = sum(items.amt)`;
  (3) `extra = total - S` (tip, tax, service; negative = discount). `extraShare = apportion(|extra|, sub)` with the
  sign of extra; (4) `owed[m] = sub[m] + extraShare[m]`; drop zero rows; any negative row -> error. Sum = total.
- `validateExpense(body)` / `validatePayment(body)`: shapes and money rules only (no member lookup): desc 1..200,
  date `YYYY-MM-DD` real day, total > 0, paid/owed amounts > 0 integers, each sums to total, no member twice,
  items (if present) non-empty with `owed` deep-equal to `computeShares(items, total)`; fx: `to` valid and != currency,
  at most one per `to`, rate a DecimalString > 0 with at most 12 significant digits... (at most 18 chars), source 1..120;
  payment: from != to, amount > 0. Throw `ChainError("bad_money" | "bad_shape")`.
- `validateCash(body)`: shapes and money rules of a cash event.
- `rateFrom(cost, costCurrency, amount, currency)`: DecimalString of cost/amount in major units, rounded half-even to
  12 significant digits, no trailing zeros, never "0" (throw if it would be).
- Converting an entry with an `Fx`: if `fx.charged` is present, the converted total is exactly `charged`
  (expense: `T' = charged`; payment: `a' = charged`); else `convertMinor` with `fx.rate`. Export
  `entryNetFx(e: Entry, fx: {rate: DecimalString; charged?: Minor}, to: Currency): Net`; `convertedView` uses it.
- `convertMinor(amount, from, to, rate)`: `amount * rate * 10^(exp_to - exp_from)`, exact in BigInt, round half to even.
- Net of one entry: expense `net[m] = paid[m] - owed[m]`; payment `net[from] += amount`, `net[to] -= amount`.
- Converting one entry into currency X at rate r (keeps the sum at exactly 0): expense: `T' = convertMinor(total)`,
  `paid' = apportion(T', paid amounts)`, `owed' = apportion(T', owed amounts)`, net' = paid' - owed'. Payment:
  `a' = convertMinor(amount)`.

## Ledger views (`src/core/ledger.ts`)

- `balances(state)`: `Record<Currency, Net>` over live entries. Every Net sums to 0; zero rows dropped; empty
  currencies dropped.
- `convertedView(state, to, extra?: Record<Currency, {rate, source}>)`: per live entry: already in `to` -> add; has an
  `fx` with `to` -> convert at that recorded rate; else `extra[currency]` if given (a rate the caller supplies for
  this view only, never stored) -> convert; else it goes to `unconverted` and `missing`.
- `simplify(net)`: fewest-transfers greedy: repeatedly match the largest debtor with the largest creditor
  (ties: lower member number first, "m2" before "m10"), transfer `min`, until all zero. Throws if net does not sum to 0.
- `mergeNet(net, together)`: parties as one line. For each party, sum its members' nets under the key
  `ids.join("+")` (ids in the party's listed order, e.g. "m2+m3"); other members unchanged; zero rows dropped.
  `simplify` accepts such keys (tie-break by the number of the key's first member). This is how "Ben and Cy taken
  together" works: entries stay per person (an item `for: [m2, m3]` is split equally as a placeholder), and views
  merge the party, so the split inside a party never matters.
- `cashLots(state)`: `CashLotView[]` for live lots, seq order: `used` = sum of `fx[].lots[].amt` pointing at the lot
  over live entries; `remaining = amount - used` (may be negative).
- `mainCurrencyOf(state)`: the currency totals are shown in, and why. The one server and dashboard both call, so they
  cannot drift. (1) `state.mainCurrency`, set by a note or the genesis (`how: "set"`, with that note, or `note: null`
  for the creator's choice in the genesis); else (2) when the live
  imported entries are all in one currency, that one (`how: "imported"`: an old app's export converted into one
  currency was the group's choice there); else (3) the currency most live entries are in, a tie going to the one whose
  newest entry is newest (`how: "most"`); `undefined` with nothing logged.
- `formatMinor(amount, currency)`: "140,000.00 ARS"-style plain string (sign, thousands commas, exponent decimals).

## Views in one currency (`src/core/convert.ts`)

The same functions on the server (`chit_balances`, `chit_history` with `in_currency`; `src/server/convert.ts`
re-exports them) and on the dashboard ("Show in", the header's number), so the two can never show different totals.

Each entry goes into `to` by the first of these that applies (`entryIn`, and `viewIn` for the whole group): the
entry's own rate wins, a market rate only fills in where the entry carries none.

1. already in `to`; else a rate recorded on the entry straight into `to` (its `charged`, else its rate);
2. a rate the person gave for this view (`chit_balances` `rates`), for the entry's currency;
3. ONE hop: a rate recorded on the entry into another currency, then that currency's view rate (given or market): an
   ARS entry with its own ARS→EUR rate, then EUR→CZK; listed under `chained`;
4. today's market rate for the entry's currency, straight into `to`.

Anything that would pass `MAX_MINOR` at a step skips that step. View rates are `{rate, source, market?: true}`; the
flag marks the ones `marketRates` filled in, so step 2 never takes a market rate.

- `viewIn(state, to, rates)`: the ledger's `convertedView` with only the given rates (steps 1-2), then steps 3-4 for
  each entry it left unconverted; market rates straight from a currency join `used`.
- `marketRates(state, to, table, given?)`: today's market rates into `to`, view only, marked `market: true`, for every
  currency a live entry is in or records a rate into (so the hop can use them), except `to` and any currency `given`
  already covers. A table value counts only if it is a finite number above zero (the value for `to`, for the
  currency, and their quotient); a rate that would not write as a plain decimal is dropped.
- `nothingConverts(state, cv)`: the default view and not one entry is in `to` or converts into it: show each currency
  as paid instead of an empty total.
- `allConverted(cv)`: every entry made it in (`missing` is empty). Only then does a view say it is everything in one
  currency ("That is everything, in one currency", the header's "Everything in …"). An entry left out whose currency
  nets to zero leaves no `unconverted` balance, but it is in `missing` and still listed.
- `notConverted(state, cv)`: the entries left out, by currency, each with `even` (nets to zero: no balance left behind).
- `entryIn`, `shareIn`, `viewRatesLine`: one entry in `to`, a share of it, the "View rates" line.

The dashboard keeps the last `/api/rates` table in `localStorage` (`chit:market-rates`, `web/store.ts` `keptMarket`)
for the first paint and offline, never one more than 3 days past its own day, and replaces it (and draws the money
again) the moment `/api/rates` answers. Every total that used a market rate names the table's day.

## Core API (exact exports)

```ts
// src/core/codec.ts
export function canonical(value: unknown): string
export function utf8(s: string): Uint8Array
export function b64(bytes: Uint8Array): B64            // base64url, no padding
export function unb64(s: B64): Uint8Array               // throws on bad input
export async function sha256(bytes: Uint8Array): Promise<Uint8Array>
export function signingBytes(e: UnsignedEvent | SignedEvent): Uint8Array
export async function eventHash(e: SignedEvent): Promise<B64>
export async function webauthnChallenge(e: UnsignedEvent): Promise<B64>

// src/core/crypto.ts
export async function ed25519PublicKey(seed: Uint8Array): Promise<Uint8Array>   // 32-byte seed -> 32-byte public key
export async function ed25519Sign(seed: Uint8Array, msg: Uint8Array): Promise<Uint8Array>
export async function ed25519Verify(pub: Uint8Array, sig: Uint8Array, msg: Uint8Array): Promise<boolean>
export async function signEventWithSeed(e: UnsignedEvent, seed: Uint8Array): Promise<SignedEvent>
export async function pkhOf(spki: B64): Promise<B64>
export function joinMessage(group: string, member: MemberId, pkh: B64): Uint8Array
export async function verifyWebAuthn(sig: SigWebAuthn, spki: B64, challenge: B64, origin: string, rpId: string): Promise<boolean>

// src/core/errors.ts
export class ChainError extends Error { code: string; constructor(code: string, message: string) }

// src/core/chain.ts
export async function applyEvent(state: State | null, e: SignedEvent): Promise<State>   // pure: never mutates `state`
export async function foldAll(events: SignedEvent[]): Promise<State>                      // throws on the first bad event
export function findMember(state: State, idOrName: string): Member                        // id, or exact name (trim, case-insensitive); throws unknown_member if none or ambiguous
export function activeSession(state: State, key: B64, at: IsoTime): Session | null

// src/core/money.ts
export function exponentOf(c: Currency): number
export function parseAmount(v: string | number, c: Currency): Minor
export function formatMinor(a: Minor, c: Currency): string
export function apportion(total: Minor, weights: number[]): Minor[]
export function computeShares(items: Item[], total: Minor): Share[]
export function validateExpense(b: ExpenseBody): void
export function validatePayment(b: PaymentBody): void
export function convertMinor(a: Minor, from: Currency, to: Currency, rate: DecimalString): Minor
export function entryNet(e: Entry): Net
export function entryNetIn(e: Entry, to: Currency, rate: DecimalString): Net

// src/core/ledger.ts
export function balances(state: State): Record<Currency, Net>
export function convertedView(state: State, to: Currency, extra?: Record<Currency, { rate: DecimalString; source: string }>): ConvertedView
export function simplify(net: Net): Transfer[]
export function mergeNet(net: Net, together: MemberId[][]): Net
export function mainCurrencyOf(state: State): MainCurrency | undefined
// MainCurrency = { currency, how: "set", note: Assumption | null } | { currency, how: "imported" } | { currency, how: "most" }
export function cashLots(state: State): CashLotView[]
// money.ts also: validateCash(b: CashBody): void · rateFrom(cost, costCurrency, amount, currency): DecimalString
//                entryNetFx(e: Entry, fx: {rate: DecimalString; charged?: Minor}, to: Currency): Net
```

ed25519 in core uses WebCrypto (`Ed25519`): import the seed as PKCS8 (prefix `302e020100300506032b657004220420` +
seed), export JWK to get the public key `x`.

## Server (`src/server/*`, Node 24, `node:sqlite`, `node:http`, MCP SDK streamable HTTP, stateless)

Env: `PORT` (8080), `HOST`, `DB_PATH` (`./data/chit.sqlite`), `PUBLIC_ORIGIN` (e.g. `https://<app>.fly.dev`),
`CREATE_KEY` (needed to create a group; at least 32 characters), `MARKET_RATES` (`off`: the server fetches no market
rates). Never log a path, a header, a key or a body. Bodies capped at 64 KB on the REST routes and 512 KB on `/mcp`
(a 500-entry `chit_import` passes 64 KB); a body must arrive within 60 s.

**Rollout switches** (all off unless set to `on`, `1`, `true` or `yes`, so each feature can be turned on one at a time
and off again without touching a record):

- `SAID_BY_WRITES`: the MCP write tools take `said_by`, the instructions carry the shared-account bullet, and
  `chit_group` says when a link is shared. Off: no tool has `said_by` in its schema (a call that sends it anyway is
  read without it), and none of that text is there. The fold, the dashboard and every read always understand an entry
  that has `said_by`, either way.
- `LINK_REUSE`: a `delegate` may add a link that already works in another group (with its reuse proof, below), and
  `POST /api/link-info` answers. Off: a key another group holds is refused exactly as before (`duplicate`), any
  `link_proof` is ignored, `/api/link-info` is a 404, and the dashboard shows no "Use my existing link here too" card.
- `MAIN_CURRENCY_WRITES`: a note may carry `main_currency`: `chit_note` takes it, the instructions carry the
  main-currency bullet, `chit_group`'s "not set" line ends "say which currency you want to make it a choice", a
  one-currency `chit_import` preview says it may be the group's choice, and the dashboard's Group tab has Choose /
  Change. Off: `POST /api/g/:g/events` refuses an event whose body has `main_currency` (400 "main_currency is not
  switched on on this server", so an older server never meets one it cannot read), `chit_note` has no such field (one
  sent anyway is not taken), and none of that text or button is there. The fold, `mainCurrencyOf`, `chit_group`,
  `chit_balances` and the dashboard always read and follow a main currency a note already set, either way.
  The genesis too: with it on, the create page offers "Main currency" and the genesis may carry it; off, the page
  hides the field and `POST /api/groups` refuses a genesis that carries it (400 "main_currency is not switched on on
  this server: create the group without it"; nothing is made, a create code stays unused).

Reading a link that is already in several groups (granted while `LINK_REUSE` was on) is always on: turning the switch
off stops new reuse, not the groups a link is already in. `GET /api/config` tells the dashboard
`{said_by, link_reuse, main_currency}`.

Tables: `groups(id PRIMARY KEY, view_key, created_at)`, `events(group_id, seq, hash, json, PRIMARY KEY(group_id, seq))`,
`sessions(key PRIMARY KEY, group_id)` (the first group a session key came in; kept and still written, so an older
server can open the same file), `session_groups(key, group_id, PRIMARY KEY(key, group_id))` (every
group a key is granted in; created by `CREATE TABLE IF NOT EXISTS` and filled from the events at every boot, so an old
database migrates in place and no stored row changes).
Folded `State` cached in memory per group; an append = `applyEvent(cached, event)` then INSERT, inside one per-group
async mutex. On boot, fold lazily on first use.

**One connector link in several groups** (`LINK_REUSE`). A session key may be granted in more than one group, one
`delegate` per group, each signed there by the person's own passkey. A key another group already holds is refused
(`duplicate`) unless the `delegate` comes with `link_proof` = the link's own ed25519 signature over
`utf8(canonical(["chit-link-reuse/v2", key, group, actor, ts]))`: exactly this delegate's group id, its actor (the member
whose passkey signs it) and its `ts` (which the server already holds to 10 minutes of now). So a proof is good for one
delegate only and never stored: it cannot be replayed into another group, by another member or later. Then:

- the key must still work (not revoked, not expired, member not removed) in another group at the event's time
  (`not_authorised` otherwise: "That connector link no longer works in any group (revoked or expired). Make a new
  one.");
- the delegate's `expires` may not be later than the latest expiry it has in those groups (`bad_time`: "The link works
  until 2027-01-02 in your other groups; here it can run until then at most.");
- a bad proof, or the earlier one-per-link format, is `not_authorised` ("The proof that this link is yours does not
  check out. Paste your connector link again, or make a new one.").

Only someone who has the seed can make the proof. The dashboard has the person paste their connector link (it lives
in their assistant), asks `POST /api/link-info` (the seed as `Authorization: Bearer`, like an assistant; answers
`{expires, label}` from the groups where it works, 401 if none) so the delegate can copy its name and stay within its
expiry, signs the proof right before the passkey signs the delegate, and wipes the seed. Nothing of the pasted link is
stored. Each group keeps its own grant: revoked or expired in one group, the link stops there only.

HTTP:

| route | auth | does |
|---|---|---|
| `GET /health` | none | `{ok:true}` |
| `GET /api/rates` | none | today's market rates (USD-based), for views only; 404 when the server has none (`MARKET_RATES=off`, or the fetch failed and there is no earlier table) |
| `POST /api/groups` | header `x-create-key`, or `x-create-code` (an unused create code, used up by this) | body `{event: genesis, view_key}`; checks `origin === PUBLIC_ORIGIN`, sha256(view_key) = `view_hash`, ts within 10 min of now, group id unused (`/^[A-Za-z0-9_-]{16,32}$/`) -> `{group, head}`; at most 20 new groups an hour on the server; with `MAIN_CURRENCY_WRITES` off, a genesis carrying `main_currency` is refused (400, nothing made) |
| `POST /api/create-codes` | header `x-create-key` | body `{label?}` (label at most 80 chars) -> `{code, link, label, created}`: a single-use code (24 random bytes) and its link `PUBLIC_ORIGIN/new#code=<code>`; the code is shown only here and stored only as a hash |
| `GET /api/create-codes` | header `x-create-key` | `{codes: [{label, created, used, group}]}` (never a code) |
| `GET /api/g/:g/events?after=N` | header `x-view-key` | `{events: SignedEvent[], head, more}`: at most 500 events after seq N; while `more` is true, ask again with `after` = the last event's seq |
| `POST /api/g/:g/events` | header `x-view-key` | body `{event, link_proof?}` (a fully signed event from the dashboard; ts within 10 min of now; `link_proof`, 86 b64url characters, only with a `delegate` that adds the person's link from another group, and only read with `LINK_REUSE` on). Appends, or 409 `{error:"stale", head}` when seq/prev are behind; 400 `{error, code}` on a ChainError; 429 past 60 accepted writes an hour per group and actor |
| `GET /api/config` | none | `{said_by, link_reuse, main_currency}`: the three rollout switches |
| `POST /api/link-info` | `Authorization: Bearer <seed>` | only with `LINK_REUSE`: `{expires, label}` of a link that works in at least one group (the latest expiry), else 401 |
| `POST/GET/DELETE /mcp/:seed` and `/mcp` + `Authorization: Bearer <seed>` | the seed | the MCP endpoint for that session's member |
| `GET /`, `/new`, `/g/:g`, `/join/:g` | none | `web/index.html` (the app reads keys from the URL fragment, which never reaches the server) |
| `GET /app.js`, `/app.css`, `/sw.js` | none | `web/dist/app.js`, `web/app.css`, `web/sw.js` (the service worker: caches the page shell, never `/api` or `/mcp`) |
| `GET /icon.svg`, `/apple-touch-icon.png`, `/icon-512.png`, `/manifest.webmanifest` | none | the icons and the web manifest, cached for a day; `/favicon.ico` redirects (302) to `/icon.svg` |

Seed auth: seed = 32 bytes b64url; derive the public key; look up `session_groups`; the link works in every group where
`activeSession(state, key, now)` is non-null and the member is not removed. None: 401 (or 409 `broken` when its only
group's record does not verify). A group whose record does not verify is named to the assistant as not usable, never
read or written, but only when the link was active there at that group's last event that still verifies; a group the
link had been revoked or expired in before the record broke stays invisible to it (and does not make a one-group link
a multi-group one). Write caps (120 writes, 3 imports, 5 amends an hour) count per group and session key, so a link
busy in one group can still write in another.

Links the server hands out: dashboard `PUBLIC_ORIGIN/g/<group>#<view_key>`; join
`PUBLIC_ORIGIN/join/<group>#<view_key>.<member>.<invite seed b64>`; connector `PUBLIC_ORIGIN/mcp/<seed>` (built in the
browser, the server never returns a seed).

### MCP tools (all scoped to the caller's group and member)

**A link in several groups:** every tool takes an optional `group` (a group's name in any letter case, or its id).
`chit_group` with no `group` lists the link's groups (who the person is there, members, default currency, last
activity) and the default, then the default in full. The default is the group with this link's newest entry (none
yet: the group it was first added to, never one it has not written to while it has written somewhere). A write with
no `group` goes to the default, but a `confirmed: true` always comes back as a preview ("Not saved: needs a look (group
assumed: Ski week)"); its `confirm_token` is bound to that group. The instructions say to pass `group` on every write
and to ask once per chat when it is not clear which group is meant. Every result names the group (`Group: Ski week`,
`group_id`, `group_name`). A `group` the link is not in is refused with the same text whether that group exists or not.
A link in one group behaves exactly as before (no `Group:` line, no assumed-group preview).

**A shared assistant account** (`SAID_BY_WRITES`): the write tools (`chit_add_expense`, `chit_record_payment`,
`chit_cash`, `chit_note`, `chit_import` entries, `chit_amend` changes) take `said_by` (a member's name in any letter
case, or "me" = the link's owner, which stores no label). "me" and "I" everywhere in that call then mean that person.
An unknown name is an error that names the members. A correction that leaves `said_by` out keeps the replaced entry's
label when the same link wrote it; if that call also says "me" or "I" anywhere (paid_by, from, to, who, a split, an
item, the parties) and the two people do not settle as one, who is typing is not guessed: a `confirmed: true` comes
back as a preview with "#12 was said by Cy; say who is typing: said_by "Cy" or said_by "me" for the link's owner".
People who settle as one are one line in the balances either way, so they are never asked. The assistant is told to
work out who is typing from the chat itself and not to ask (it often knows from context, so the rule is not strict);
when unsure and it changes no balance, it leaves said_by out. `chit_group` says, when this
link wrote entries for more than one person in the last 60 days: "This link is shared: entries were said by Ben and Cy
before. Tell who is typing from the chat and pass said_by when it is not the link's owner; don't ask unless it changes
who owes what between people who do not settle as one." The dashboard shows "Added by Ben, said
by Cy" on the opened entry, and always "added by Ben for Cy" on the row (whoever paid), so an entry never looks as if
Cy had entered it. The dashboard's own add form never sets it.

Amounts are decimal strings in major units ("140000", "12.50"). People are member ids or names (any letter case). Every write
takes `confirmed: boolean`: with `false` (default) nothing is written and the tool returns a **preview** (the exact
shares it would record) with a `confirm_token`. A clear, simple ask is one call with `confirmed: true`. When Claude had
to guess who owes what, it shows the preview, gets the person's yes, then calls again with `confirmed: true` and the
token; `chit_import` and `chit_amend` always need the token (without it the preview comes back). A `confirmed: true`
without a token whose entry needs a look (a share rounded to zero, cash that is not the payer's or is overdrawn, a
removed member, something that could not be read, the default currency taken while the group uses several, a relative
day counted in UTC, a correction whose total or rate changes without being asked, `chit_void` "last" on an entry over
a day old, on a correction, or past an entry already voided) writes nothing and returns the preview, first line "Not
saved: needs a look (...)".
Tool results: a short text block plus `structuredContent`. Errors are errors (`isError: true`, plain message); a
double send is not an error: it answers `status: "already_saved"` with the entry's #.

| tool | input | result |
|---|---|---|
| `chit_group` | – | group name, me, members (id, name, joined?), assumptions (text, who, when) and the parties in force, currencies in use, the main currency ("Main currency: CLP (set by Ana, 10 Dec, note #12)", "Main currency: USD (chosen by Ana when the group was created)", or "Main currency: not set (totals use USD, the currency your imported history is in)" / "(totals use ARS, the currency most entries are in)"; `main_currency` in the data), head seq, dashboard link |
| `chit_add_expense` | `desc, date?, tz?, currency?` (default: the newest live expense logged here, not imported), `total?, paid_by` (a person, or `[{who, amount}]`; default: me), one of `split_equally: [who]` · `split_by_weight: [{who, weight}]` (any positive numbers, e.g. 2:1; the server apportions `total` and stores plain `owed`) · `items: [{label, amount, for: [who]}]` (+ optional `tip`; `total` = items + tip if not given; if both given they must agree) · `owed: [{who, amount}]`; `fx?: [{to, rate, source, as_of?}]`, `note?`, `replaces?` (send only what changes: the rest is kept from the replaced entry, its total too; a rate from cash or a charge only while the same people paid the same amounts), `allow_duplicate?`, `confirmed?` | preview or the recorded entry (seq, shares per person, formatted) |
| `chit_record_payment` | `from?` (default me), `to`, `currency?`, `amount`, `date?`, `fx?`, `note?`, `replaces?`, `confirmed?` | same |
| `chit_void` | `seq` (or "last": the caller's newest live entry; sent again within 10 minutes it answers "Already voided #N"), `reason?`, `confirmed?` | the voided entry, one line |
| `chit_balances` | `in_currency?` (default: the group's main currency, `mainCurrencyOf`), `each_currency?`, `rates?: [{from, rate, source}]` (view-only), `simplify?` (default true), `together?: [[who]]` (default: the group's parties in force; `[]` = strictly per person) | ONE currency by default: with several currencies in the balances, or one that is not the main currency (a note chose another, or a settled imported history is in another), everything in the main currency (each entry's own rate first, today's market rate only where an entry has none, a view); nothing converts into it at all: each currency as paid. `each_currency: true`: per currency: net per person + suggested transfers; with `in_currency`: the converted view (`viewIn` in `src/core/convert.ts`, in the order under "Views in one currency": the entry's own rate, a rate the person gave, one recorded hop then a view rate, a market rate last) + what could not be converted and why; "That is everything" only when every entry converted (`allConverted`) |
| `chit_history` | `limit?` (20, at most 200), `before_seq?`, `include_voided?` (true), `kind?` (any letter case), `place?` (part of the name or town), `from_date?`, `to_date?` (an entry matches when the days it covers overlap the range), `in_currency?`, `rates?: [{from, rate, source}]` (view-only, only with `in_currency`) | entries newest first with actor, time, shares, rate, void info; cash sources and notes too; with `in_currency`, each entry also in that currency (its recorded rate, or the view rates; one chained hop through a recorded rate, `src/core/convert.ts`) |
| `chit_cash` | `who?` (default me), `currency, amount, cost_currency, cost, source, date?, note?, replaces?, confirmed?` | records a cash source ("withdrew 1M ARS, Revolut says 400 EUR with the fee"); no effect on balances; result shows the effective rate. Listing: `chit_group` shows every live lot with what is left |
| `chit_import` | `source` (e.g. "Splitwise, as of 2026-12-09"), `entries: [...]` (up to 500; each is the input of `chit_add_expense` or `chit_record_payment` plus `kind: "expense" | "payment"`), `confirmed?` | brings an old group over. Preview: count, totals per currency, the balances it would produce (so the person can compare with the old app); with every entry in one currency and no main currency chosen yet (and `MAIN_CURRENCY_WRITES` on), one line: "All of this is in USD. To keep totals in USD from now on, the person can say so (chit_note main_currency)." (nothing is set by itself). Confirmed (with the preview's `confirm_token`, required): validates ALL, then writes all in one transaction (each its own signed event with `imported: source`), or nothing. Entries that match a live entry (same who, what, day, amounts; a leftover cent may sit elsewhere) are named in the preview and written only with `skip_existing: true` (they are left out) or `allow_duplicate: true` (written again); more than half matching is refused (sent twice). Not counted against the hourly write cap; the duplicate guard is off inside one import |
| `chit_note` | `text, together?: [[who]], main_currency?` (only with `MAIN_CURRENCY_WRITES`), `allow_duplicate?, confirmed?` | records a signed note in plain words (it need not be about money); `together` sets who counts as one party in balances (`[]` clears); `main_currency` sets the group's main currency from now on ("From now on totals show in CLP, the group's main currency (was USD)."), only when the person says so |
| `chit_amend` | `corrections: [{type: "expense"|"payment", replaces, ...}], confirmed?` | several corrections in one preview and one yes ("add Dana to all the stays except the first night"); each writes a new entry that replaces the old one, which stays on record |
| `chit_invite` | `name` | writes nothing: inviting needs the admin's passkey, so it answers with the dashboard link and the two taps to do there |
| `chit_record` | `after_seq?, limit?` (<= 200) | the raw signed events as stored, plus `more` and `head`, for an assistant that verifies the chain itself (`scripts/verify.ts`) |

Every result carries `head: {seq, hash, fingerprint}` and `group: {fingerprint}` and ends with the line
`Record #47 · K7Q2-M9XA · Group G·A1B2-C3D4`.

Rates are shown the way round that reads as a number (`rateText` in `src/core/show.ts`: "1 EUR = 2,500 ARS", never "0.0004"); the stored direction is unchanged. A write is one call for a clear ask; after a preview (when Claude guessed, and always for import and amend) the assistant shows it and ends with "OK?", then confirms with the preview's `confirm_token`.

`date` defaults to today in `tz` (or UTC) and reads relative days in that zone ("yesterday", "Friday", "včera",
"ayer"; with no zone known, counted in UTC and shown first). Duplicate guard: an expense or payment that is the same as
a live entry by the same actor from the last 10 minutes (same description, day, currency, total, payers, people and
shares, a leftover cent aside, the same kinds of rate; note, time and the rate itself aside) is not written again
unless `allow_duplicate` (the answer says "Already saved as #N"); the same for a cash source (same person, amounts,
currencies, day and source) and a note (the group's newest, same author and text). The MCP
`instructions` string tells Claude: read the receipt yourself; itemise with `items` and put tip/tax in `total`;
preview only when guessing; pass `fx` only when the person asked for a rate and you looked it up (say the source);
never invent a rate.

**Rates, loosely** (`fx` on `chit_add_expense` / `chit_record_payment`): each `fx` item is `{to, source,
as_of?}` plus ONE of: `rate` (looked up) · `charged` (the amount in `to` the bank actually took for this entry; the
server derives the rate with `rateFrom` and stores both) · `cash_from: "auto" | seq | [{seq, amount}]` (paid in cash
from recorded cash sources: the server takes the payer's lots in that currency, oldest first for "auto", up to what
each has left; sets `to` = the lots' cost currency, `charged` = the sum of each lot's `cost * used / amount` (rounded
half-even), `rate` = `rateFrom`, `lots`, and a `source` like "cash: ATM #14 + WU #19"; if the lots do not cover the
total, the uncovered part is priced at the last lot's rate and the result says so; lots in different cost currencies
-> an error asking which). The preview always shows the rate, where it came from, and what is left in each lot.
Recommended order when the person does not say (state it in the preview, never apply silently): the bank's charge
if they have it; else the payer's cash sources if they paid cash; else a looked-up rate for that day with its source;
else no rate (the entry simply stays in its own currency). Any currency is legal for any entry. The server never
invents a rate.

**Starting from an old group** (seamless start): two legal ways, both marked `imported`. (1) *Totals so far*: one
entry per debt, "Ben owes Ana 230 EUR" = an expense `desc: "Opening balance"`, total 230, paid by Ana, owed by Ben.
(2) *Full history*: the person's Claude reads the old app (an export file, pasted text, or by walking the site with
the browser extension) and sends everything through `chit_import`. The preview's balances must match the old app's
before the person says yes.

**Be flexible:** no format is forced. Loose input is fine ("the rest is Ben and Cy together" ->
an item for both; "split 2:1"; one total with an equal split). When a party is in force, results show the party as one
line ("Ben + Cy owe Ana ...") and say so. When Claude logs at less detail than the receipt has, it writes the
assumption it used into `note`. Group-wide assumptions go through `chit_note` so they are stated on record.

## Web (`web/*`: `index.html`, `app.css`, `app.ts` bundled by esbuild, imports `src/core`)

Phone-first, one page app, no framework. Views by path:

- `/new#<create key>`: name the group and yourself (and, with `MAIN_CURRENCY_WRITES` on, an optional "Main currency",
  3 letters, "The currency you want totals in. You can change it later.": filled in from `chit:my-main-currency`, the
  main currency this person last chose on this device on the create page or a Group tab; empty the first time, never
  guessed from the locale; no account on the server) -> passkey create (Face ID) -> sign genesis (Face ID, with
  `main_currency` in it: no extra prompt) with a first session grant -> show **the connector link** (copy button,
  shown once) and the dashboard link.
- `/g/<group>#<view key>`: fetch all events, `foldAll` in the browser (verifies every signature and the chain), show
  a verified badge (events count, head hash short), a "Cash sources" list when there are any (who, amount, cost, effective rate, source, how much is left), an "Assumptions" strip right under the title (each assumption's
  text, by whom, when; the parties in force), balances per currency (parties merged by default with a "per person"
  switch), a "show in <currency>" switch (recorded
  rates; unconverted listed; it starts in the group's main currency, `mainCurrencyOf`, the same as `chit_balances`,
  and the person's own tap on a chip wins for that page), simplified transfers, history (voided struck through, who
  logged it), members (joined / invited), a "Main currency" row on the Group tab (the code, who chose it and when with
  the note's number, or "Not chosen yet. Totals use ARS for now: the currency most entries are in."; signed in and
  with `MAIN_CURRENCY_WRITES` on: Choose / Change opens chips of the currencies in use and a 3-letter field, and "Save
  with my passkey" signs the note "Main currency: CLP" with `main_currency`), and for the signed-in passkey holder: "New connector link" (delegate, one Face ID), revoke a
  link (when this phone knows the link is in other groups too: "This stops the link in this group only. It also works
  in: Ski week (open each to stop it there)"; with `LINK_REUSE` on and nothing known: "If you added this link to
  other groups, stop it there too."), "Use my existing link here too" (with `LINK_REUSE` on, when this browser knows
  another of the person's groups: "It will add entries here as Ana"; the person pastes their connector link into a
  masked field, the browser makes the reuse proof for this one delegate, one Face ID signs it, the seed is wiped; the
  card never offers a link itself), and for the admin "Invite" (passkey-signed invite -> join link to copy). The
  browser keeps `chit:links` = public key, group, its name, member, label, expiry: nothing secret, for the revoke
  question (a `proof` an earlier build stored there is stripped on load).
- `/join/<group>#<view key>.<member>.<invite seed>`: "Join as <name>" -> passkey create -> sign join (with a session
  grant) -> connector link + steps to add it in claude.ai -> dashboard.

The browser stores (localStorage, per group): the view key, my member id and credential id, the last seen head
`{seq, hash}`. Never the session seed after showing it. Fork check: if the fetched chain's event at the stored seq has
a different hash, show a red "history was rewritten" banner.
