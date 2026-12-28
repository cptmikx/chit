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

1. **Nothing in the record is rewritten.** Append-only events: an event row is never updated or deleted (in the record's
   database the only UPDATEs mark a create code as used, in `create_codes`, and add to a day's usage count, in
   `stat_days`); and every browser that opens the dashboard keeps its own copy of the full chain where the browser
   allows it (and can download it). That copy is best effort: keep a backup of the server's database too.
2. **No balance changes without an appended record.** Balances are never stored: they are computed from the events,
   on the server and again in each browser. (A total shown in one currency also uses market rate tables for entries
   with no rate of their own; those tables are not part of the record.)
3. **Everyone can update everything.** Any member may fix or void any entry, through their Claude or on the page (Fix
   and Delete on an opened History card). A change is a new signed event on top; the old one stays visible.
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
- **The server stores no member's signing key.** On each MCP write it derives the key from the seed in the request, builds the
  event (seq, prev, ts), signs, appends, and drops the seed (best effort: strings linger in memory until collected).
  Of the members' keys the database holds the public ones only. It does hold each group's view key, which opens the
  group for reading.
- **Append-only hash chain:** `prev` = hash of the previous event, from the first event on. Nothing is edited or
  deleted. A fix is a new event (`void`, or an expense/payment with `replaces`).
- Passkey-only (WebAuthn) events (`PASSKEY_ONLY` in `src/core/chain.ts`): `genesis`, `join`, `delegate`, `invite`,
  `remove_member`, `confirm`, `box`, `close`, `pay_to` (where a member is paid: a connector link can be shared, and a
  swapped address takes the money). A passkey may also sign any other type, and passkey-signed events are the only
  kind the web route accepts. Session-signed (ed25519): every other type (`expense`, `payment`, `void`, `assumption`,
  `cash`, `revoke`, `unbox`), through MCP only. The rules allow a session `revoke` and `unbox`; no tool of this server
  offers them.

### What this proves, and to whom

**History cannot be changed behind anyone's back.** Whoever remembers one head hash can detect any later edit,
removal or reordering of what came before it. Only someone who remembered one can, though: a phone that never kept a
copy or a head has nothing to compare with. Three independent rememberers:

- each phone: the dashboard keeps the last head and, where the browser allows it, a full copy of the record
  (`web/localcopy.ts`, best effort), and re-verifies the chain and every signature itself (with code the server
  sent: "What it does not prove", below);
- each assistant: every tool result ends with the **record check code** (`ledgerFingerprint` in code) (`#47 · K7Q2-M9XA` = entry number + start
  of the head hash). The assistant compares it with what it saw earlier in the chat and says so if it no longer
  matches. Two people with the same check code almost surely have the same history: it is 8 characters of the hash, a
  quick check by eye, not the full hash;
- anyone with the repo: `node scripts/verify.ts` checks a downloaded record (or the live group) with code that did
  not come from the server; `chit_record` hands an assistant the raw signed events to do the same.

**A stolen database or backup cannot forge anything.** No seed, no invite seed and no passkey is in it. Whoever has it can
read every group: the view keys and the entries are in it.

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
- *Invites* are made only in the browser (the dashboard, or the page that starts a group), signed by the admin's
  passkey; the invite seed is generated on the phone. `chit_invite` writes nothing and says how to invite there.
- *A join link pasted to Claude to join* (`chit_join`, with `MEMBER_GROUPS`): the whole link, view key and invite
  seed, goes through Claude and the server for that join. The server checks it and hands it back, and stores and logs
  none of it; a malicious operator could keep the seed and join first. Opening the link yourself keeps the seed off
  the server.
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
  genesis/join/delegate/invite/remove_member/confirm/box/close/pay_to (**who is in the group, and with which key, changes only by
  passkey**: no connector link, and so no server, can do it).
- webauthn: verified against `actor`'s passkey.

Per type:

| type | who | rules | effect |
|---|---|---|---|
| genesis | m1 | seq 1, prev "", actor "m1"; name/admin_name 1..80 chars; origin is an https URL (or http://localhost[:port]) with no path, rp_id = its hostname; webauthn sig by `body.passkey`; optional session (expires > ts, at most 400 days ahead); optional `main_currency` (the creator's choice: the same rule as on a note) | state created; member m1 admin, joined; `state.mainCurrency` = `main_currency` when present |
| invite | admin, passkey | `member` = "m"+(members.length+1); name 1..80, not equal (ASCII case-insensitive) to a non-removed member's name; invite_key 32 bytes, unused. **Re-issue:** `member` may instead be an existing member who has not joined and is not removed, with the same name: their old invite is used up and the new key replaces it (same id, their entries stay) | member added (no passkey yet) + invite |
| join | the invited member | actor = body.member; an unused invite for that member; member not removed; `invite_sig` valid (left out only by the passkey a genesis invite names in `pkh`; such an invite takes that passkey only); webauthn sig by `body.passkey`; passkey cred and pkh not used by another member; optional session | member gets passkey/pkh, joined_seq; invite used |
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
| pay_to | self, passkey | `ways`: 0..6 ways, each strict (see "Ways to pay"), no two the same; not the list the member has now (`duplicate`; also clearing a list never set) | the actor's own `pay_to` = `{ways, seq, ts}`, with `changed: true` when it replaces a list they had set |

**`said_by` (optional, on expense, payment, cash and assumption):** who said it, when the actor's connector link sits in
an assistant account two people share. A label only: it changes no share, no balance and no rule. It must be a member
other than the actor, joined or invited and not removed; on a correction (`replaces`), a removed member the replaced
entry already names as `said_by` is fine. Left out, the body and its hash are exactly as before, so every older record
folds to the same state and the same check codes.

**`main_currency` (optional, on assumption and on genesis):** the group's main currency from this event on: the currency totals are
shown in (the dashboard's header and "Show in", `chit_balances` with no currency asked for). A decision someone in the
group makes, in the open, not a guess. Any member may set or change it; the newest note that carries one wins, and a
note without it keeps it (notes cannot be voided, so a later note is how it changes). It changes no share and no
balance, only the currency they are shown in. `state.mainCurrency` is absent until a note or the genesis sets one, so every older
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

- **Record check code** (`ledgerFingerprint`) `#47 · K7Q2-M9XA` = head seq + first 8 letters and digits of the head hash (`-` and `_` skipped), upper-cased. A short form: a
  different code means a different history; the same code is a quick check, not proof (for that, compare the full head
  hash, e.g. of a downloaded record; `scripts/verify.ts --expect` compares only the code). `ledgerFingerprint(seq, hash)`.
- **Group check code** (`groupFingerprint`) `G·A1B2-C3D4` = sha256 over the group id and, per member in id order, `[id, pkh, removed]`.
  `groupFingerprint(state)`. It changes exactly when someone is invited, joins (gets a key) or is removed, and
  never otherwise. Assistants remember it and warn at once when it changes, with `membershipLog(state)` saying what
  happened. Since those three events are passkey-only, nothing that holds only connector links can move it.
- **Sealed vs logged by assistant** (the record keeps the `confirm` event and `confirmed_seq`): an entry with
  `seq <= confirmed_seq` of the member who logged it, or signed by that member's passkey itself, is sealed by them;
  above that it was "logged by assistant" (signed by the delegated session key only). An opened card says which in its
  technical line ("sealed by Ana" / "logged by assistant", the title says what it means). Sealing is an optional extra,
  folded away under Group > My links ("Seal with your passkey"): one passkey signature writes the same `confirm` event.
  Whoever holds only a link cannot seal. A seal covers everything logged as that member before it, a forged entry they
  didn't notice included, so the person looks through History first. Nothing asks anyone to seal: reading History is the
  person's own business (ticking off, below).
- **Ticking off History (the dashboard only, nothing in the record):** each person ticks off, on their own phone,
  what they have seen. A History row not ticked off yet has a quiet ring on its kind tile's corner (the tile is the
  button, never the card's own tap); a tap ticks that row and every row under it down to "You've seen up to here" (below
  that line, a backdated row for one, it ticks that row and the unticked rows right under it, up to the next ticked one), a
  pencil line drawn by hand, the one rule in the list (days are plain labels), in a gap of its own between two rows; when
  rows come in or the line moves, the row being read stays put on screen. "Tick off all N" sits on History's
  title line; on a phone that has never ticked, one quiet line under it says "Tap a circle: seen from here down. Only
  you see it." (it stays for the visit it was shown in, so the list doesn't move, and is gone for good from the next
  visit after the first tick, `chit:ticked-once`). No row is drawn grey in a group until the
  person has ticked in that group, here or on another device of theirs whose ticks came down (`tickedInGroup`): whoever
  never ticks keeps a normal History, and a group opened for the first time stays in full colour. Such a row someone else added says the
  person's part, "your share 4,500.00" (never "you owe": one row is not a balance). Each tick shows "Ticked off 5 ·
  Undo" for a few seconds; Undo un-ticks exactly the rows that tap ticked, on the state as it is then, so a tick made
  in another tab of the same browser since, or rows that came in since, stay as they are. Nothing is signed, no balance
  changes, and nothing goes to the server unless `TICK_SYNC` is on (below). Ticked rows carry no mark of their own: they recede (no paper fill, a flat kind tile, softer ink at
  4.5:1 or more; screen readers hear "ticked off") and still open. History goes by
  each entry's own date, so the state (`web/ticks.ts`, `localStorage` `chit:tick:<group>`) is a high-water seq, the
  rows under it not ticked, the rows over it ticked, and the record head it was brought up to: a backdated entry shows
  not ticked where its date puts it (the title line says how many sit further down, with a jump). **Ticked is for
  good:** only the person's own Undo un-ticks a row. One that someone voids later stays ticked, struck through; a correction is a new row, so it is news by
  itself. Rows the person signed with their passkey on the page count as ticked at once. A phone with
  no tick state starts from the old "new since you last looked" mark or the member's `confirmed_seq`, whichever is
  later; with neither, from everything up to now. Visitors without a passkey tick too. With storage refused or full,
  the ticks hold for the visit.
- **The same ticks on each device (`TICK_SYNC`; added Dec 2026; `src/server/ticks.ts`):** without it, ticks live in
  one browser, so a laptop opened after weeks on a phone shows nothing seen. With it, a device is linked by the
  person's passkey, in one of two ways. **By what they sign there anyway:** an entry signed on the page (an expense, an
  invite, a seal, joining) is posted with `link: true` (not a list saved from the start page's "Ways to pay me", nor a
  join link made again on the panel right after starting a group), and once the record took it as new the answer brings the
  device's token (`grant`): that signature is over this very place in the record, so one read from the record and sent
  again is refused (409) and gives nothing. **Or by one passkey check** ("Same on all my devices" on top of History,
  "This is me"): the server makes a one-time nonce (its time, 8 random bytes and an HMAC under a key made at boot;
  good for 5 minutes, answered once), the passkey signs the challenge the page makes from it ("Passkey proofs" below;
  a WebAuthn assertion, checked against that member's passkey in the record, for this site), and the device gets a token
  of its own (stored hashed; at most 12 per member, the least used goes; 60 an hour per member, and only a good answer
  counts or uses the nonce up, so nobody with the group's link can keep another from linking). A token
  stands for the person, not for one group: the server takes it in every record where that same passkey is a joined
  member, by the key itself (`pkh`), never by its credential id (a record's own people write that id, so anyone could
  name someone else's). So the page uses a proof it has from another record, or from "Find my tabs", here too
  (`borrowLink`): one Face ID links a device for all the groups and tabs of that passkey. The page
  keeps the token with the member and passkey it was made for: anyone else signed in on that browser never uses it,
  and a fetch that answers for another member ends the link. The server then keeps one copy of the member's ticks (`{v, upTo, holes, extra, head}`, shape
  checked, head no later than the record) with a revision. A device saves on top of the revision it last saw (`PUT`,
  0.3 s after a tap). **The server un-ticks a row only when a save names it in `off`**, and the page puts a row there
  only for the person's own Undo: a device that lost a tick, or an older page that still un-ticked by itself, can't
  take it from the others (what it left out is kept, and the answer brings it back, one revision short of the stored one, so an older
  page fetches it at its next look). An Undo waits on the device, under its own id and in a `localStorage` entry of its own (`chit:tick-undo:<group>:<id>`, so
  two open tabs never write over each other's), until the server has counted it; the server
  counts each once and names the ones it has with every answer, so one sent again (its answer was lost) never takes back
  a tick made since. When the page is closed or hidden, what the server lacks goes out at once (`keepalive`), whatever other
  request is out, with `on`, the rows ticked since `rev`: that is added to whatever is stored by then, never a 409.
  Another device saved first: 409 with what it saved, which the device takes, makes its
  own changes since they last agreed again on top (`tickDelta`, `mergeSynced`) and saves that. Before any merge, all
  three copies (the server's, this device's, the last agreed) are brought up to the record shown (`reconcile`), so only
  what the person did here counts as this device's change; nothing is compacted past the rows the page knows. One request at a time: a save never crosses a fetch, and a
  revision older than the one saved since is ignored. It takes the others'
  ticks on load, on coming back to the page, when the connection is back, and every 15 s while the page is open (until
  10 minutes after the person last touched it: the server sleeps when nobody asks); a save that failed goes up with the
  next of these. The first link merges: a device the person ticked on by hand keeps
  what either ticked (`unionTicks`); a device that only ever showed the start it guessed takes the server's copy and
  sends nothing of its own until the person ticks there (so a laptop linked first never overrides the phone that
  holds the real ticks). Such a start is marked (`ticks_guess`); ticks from before that mark count as the person's own
  when this browser has ticked by hand. "Ticked here by hand" is kept per member (`ticked_by`): ticks another member made on this
  browser are dropped when someone else is known here (never shown to or sent for them); ticks made before anyone said
  who they are (a visitor's) become theirs at "This is me"; the Group tab's "Keep my ticks on all my devices" keeps this
  device's ticks as the person's own unless another member made them. A page whose record is behind the server's ticks
  fetches the record before it merges. The token ends when the member leaves or their passkey in the record changes (401:
  the device keeps its own copy, as before). "Not you? Unlink this phone" forgets the token and this device's ticks,
  in every open tab of the browser: the next person starts clean. "This is me" still works when the server can't link right now: the passkey just used
  shows who it is, the device knows them, and the ticks link another time. Ticks stay private: nobody else in the
  group reads them, they are never part of the record and never change a balance. The server stores them readable
  (`tick_state`, in its own file), so whoever runs it could; with the switch off the
  page is as before. Every call needs the view key too. Where: a device that knows the person and isn't linked says so
  on top of History, "Your ticks are only on this device." with "Same on all my devices" (one Face ID); the Group tab
  has the same under the person's links, "Your ticks", or, once linked, that they are the same everywhere. The note
  after a tick says "Only on this device so far" on a device not linked, else "Only you see your ticks".
- **"This is me" on History:** a device that doesn't know the person (a laptop, a second browser) used to hide the
  add form with no word why; "This is me" sat on the Group tab only. History now shows "Add expenses here too" with
  "This is me: use my passkey" where the form goes. With `TICK_SYNC` that same passkey check links the device, so the
  add form and the person's ticks arrive together.
- **The Ticks switch (this device, `chit:history-view`):** once the person has ticked in the group, a small "Ticks"
  switch, on, sits on History's title line beside "Tick off all" (on that line, so the list never moves when it
  appears). Off: every row in full colour, no rings, no seen line, no "Tick off all", a recap of the trip. It changes
  only the look; the ticks stay as they were.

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
  decimals when printed with `toFixed`. Reject negatives, NaN, > 1e11 minor (`MAX_MINOR`).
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
- `simplify(net)`: greedy, few transfers but not always the fewest possible: repeatedly match the largest debtor with the largest creditor
  (ties: lower member number first, "m2" before "m10"), transfer `min`, until all zero. Throws if net does not sum to 0.
- `mergeNet(net, together)`: parties as one line. For each party, sum its members' nets under the key
  `ids.join("+")` (ids in the party's listed order, e.g. "m2+m3"); other members unchanged; zero rows dropped.
  `simplify` accepts such keys (tie-break by the number of the key's first member). This is how "Ben and Cy taken
  together" works: entries stay per person (an item `for: [m2, m3]` is split equally as a placeholder), and views
  merge the party, so the split inside a party never matters.
- `cashLots(state)`: `CashLotView[]` for live lots, seq order: `used` = sum of `fx[].lots[].amt` pointing at the lot
  over live entries, a draw on an earlier lot that this one corrected included (`liveLotSeq` follows `replaced_by`); `remaining = amount - used` (may be negative).
- `mainCurrencyOf(state)`: the currency totals are shown in, and why. The one server and dashboard both call, so they
  cannot drift. (1) `state.mainCurrency`, set by a note or the genesis (`how: "set"`, with that note, or `note: null`
  for the creator's choice in the genesis); else (2) when the live
  imported entries are all in one currency, that one (`how: "imported"`: an old app's export converted into one
  currency was the group's choice there); else (3) the currency most live entries are in, a tie going to the one whose
  newest entry is newest (`how: "most"`); `undefined` with nothing logged.
- `formatMinor(amount, currency)`: "140,000.00 ARS"-style plain string (sign, thousands commas, exponent decimals).

## Views in one currency (`src/core/convert.ts`)

The same functions on the server (`chit_balances`, `chit_history` with `in_currency`; `src/server/convert.ts`
re-exports them) and on the dashboard ("Show in", the header's number), so with the same rate tables the two show the
same totals. (A day's table may reach one of them first: until then that entry is listed as not converted there.)

Each entry goes into `to` by the first of these that applies (`entryIn`, and `viewIn` for the whole group): the
entry's own rate wins, a market rate only fills in where the entry carries none.

1. already in `to`; else a rate recorded on the entry straight into `to` (its `charged`, else its rate; an automatic
   rate too, see below);
2. a rate the person gave for this view (`chit_balances` `rates`), for the entry's currency;
3. ONE hop: a rate recorded on the entry into another currency, then that currency's view rate (given, else the market
   rate of the ENTRY'S OWN DAY): an ARS entry with its own ARS→EUR rate, then EUR→CZK; listed under `chained` (given)
   or `daily` (market);
4. the market rate of the ENTRY'S OWN DAY for the entry's currency, straight into `to`; listed under `daily`.

An entry from 7 Dec goes in at 7 Dec's table, never at today's. Steps 3-4 take a lookup `DayTables` (`day -> table`):
the server's `Market` (src/server/rates.ts), the page's copies of `GET /api/rates?day=`. A day whose table is not
known (none yet, a 404, the source down, the page offline with that day not kept) leaves the entry out of the total,
in `missing`, with the reason "no market rate known for <day> yet" and the day in `unknownDays`; it is never taken at
another day's rate. Anything that would pass `MAX_MINOR` at a step skips that step. View rates are `{rate, source,
market?: true}`; the flag marks the ones `marketRates` filled in, so step 2 never takes a market rate.

- `viewIn(state, to, rates, market?)`: the ledger's `convertedView` with only the given rates (steps 1-2), then steps
  3-4 for each entry it left unconverted. `daily`: one row per route (`from`, `through?`) with the number of entries,
  the first and last day and the tables' sources ("CLP→USD at each entry's own day's market rate (4 entries, 7–10
  Dec), view only"); `unknownDays`: the days missing a table, newest first.
- `marketDays(entries, to, rates?)`: the days a view into `to` may need a table for (live entries not in `to`, with no
  rate into it and no given rate), newest first. The server fetches at most 20 missing days per call
  (`DAYS_PER_CALL`); the rest are "not known yet" and the next call picks them up. The page asks 20 at a time too.
- `marketRate(table, from, to)`: one rate from one table: `to` per `from` as a plain decimal with up to 12 significant
  digits (the fx format's limit), no exponent. The quotient is exact: both table values are read as the decimals they
  print as and divided in BigInt (`rateOfRatio` in money.ts, the same rounding as `rateFrom`: half to even, at most 16
  decimals), so no float noise reaches a record. A table value counts only if it is a finite number above zero; a rate
  that would need more than 16 decimals is dropped.
- `marketRates(state, to, table, given?)`: one table's rates into `to`, view only, marked `market: true` (for a caller
  that holds a single table; the views use `DayTables`).
- `nothingConverts(state, cv)`: the default view and not one entry is in `to` or converts into it: show each currency
  as paid instead of an empty total.
- `allConverted(cv)`: every entry made it in (`missing` is empty). Only then does a view say it is everything in one
  currency ("That is everything, in one currency", the header's "Everything in …"). An entry left out whose currency
  nets to zero leaves no `unconverted` balance, but it is in `missing` and still listed.
- `notConverted(state, cv)`: the entries left out, by currency, each with `even` (nets to zero: no balance left behind).
- `entryIn`, `shareIn`, `viewRatesLine`: one entry in `to`, a share of it, the "View rates" line.

The dashboard keeps past days' tables in `localStorage` (`chit:rates:<day>`, `web/store.ts` `keptDay`/`keepDay`, at
most 60 days; only a day the server kept for good, `checked` in its answer: a past day's kept table never changes)
and today's, or a day not corroborated yet, only in memory for the visit. A day it has not got is
asked from `GET /api/rates?day=`; until it answers, that day's entries are listed as not converted.

**The automatic rate** (`autoTarget`, `autoFx`, `autoSource`, `isAutoRate` in the same file; `AUTO_RATE`, default on).
The server never invents a rate; with nothing better, it records the public market rate of the entry's day, labelled
automatic, replaceable by a real one. A NEW expense or payment in another currency than the group's main currency
(`mainCurrencyOf`, set or fallen back to), with no `fx` at all after the other ways (what the bank charged, cash, a
rate the person gave), and not imported history, gets one fx item `{to: <main>, rate, source: "market rate
(<provider>), <its day>, automatic"}`: the table of the entry's own `date`, any date, backdated or not. The existing fx
shape, so an older server build reads it. No main currency yet, no table for that day (none known yet, the source
down: the result says so) or a currency missing from the table: nothing is added, as before. Only when the entry has
no fx at all: an entry with a real rate into another currency (a bank charge in EUR) keeps it alone, since a direct
rate into the main currency would win over it in the view (step 1 before step 3).

- Precedence: what the bank charged > cash > a rate the person gave > automatic. A fix that sends `fx` (a real rate,
  or `[]` for none) replaces the automatic one; a fix that says nothing about rates keeps it EXACTLY (never re-priced
  at a newer rate) while the date and the currency stay the same; a fix that changes either and sends no `fx` drops it
  and gets the rate of the new day or currency afresh.
- The result says it: `Rate: 1 USD = 1,027.75 CLP (market rate (fawazahmed0 currency-api), 2026-12-10, automatic);
  33,000 CLP = 32.11 USD at today's market rate (automatic; say what the bank charged to replace it)` ("at the market
  rate of 5 Dec" for an earlier day). The dashboard's entry card shows "market rate, 10 Dec, automatic".
- What is "automatic" for the confirm token and the double-send guard comes from the build itself, never from a
  source text (a caller could write any): `Built.auto` is the fx item THIS build computed from a table, `Built.autoTo`
  the currency it tried. The token hashes `Built.auto` (by identity) as `{to, automatic: true}`, so a table refreshed
  between the preview and the yes refuses nothing; every other fx item, whatever its source says, is hashed with all
  its values. The guard drops plain `rate` kinds into `autoTo` on both sides only when this build tried the automatic
  rate (the same call sent again after a refresh, or with no table, is the same entry); a stored item's text counts
  for nothing there. The label is written only by the code that makes the automatic rate (the server, and the page for
  its own passkey-signed entries, with the same `autoFx`). Over MCP a caller-sent `fx` source that reads like it
  (`reservedSource`: "market rate … automatic", any case or spacing) is refused, "that source text is reserved for the
  server's automatic rate", on every write tool, amend and import included. Display (cards, rates list, keeping one on a fix) may read the
  text: those only show or carry what is on record.
- A write never waits on the rate source: the server gives the lookup 2.5 s in all (`WRITE_BUDGET_MS`, both hosts and
  the latest table); past it the entry is saved with no rate ("No automatic rate: the market rate source did not answer
  in time; saved without a rate.") and the fetch goes on in the background for the views. The page does the same
  (`getRatesWithin`, `RATE_BUDGET_MS`): no answer in time, the passkey signs the entry with no fx and the status line
  says "No market rate right now: saved without a rate; it shows at that day's rate."
- Imported history is never pinned: `pin_rate` on an imported entry is refused, and a correction of one never gets an
  automatic rate. (A correction does not carry `imported` over to the new entry; that was so before the automatic
  rate and is unchanged.)
- The dashboard's add form and Mark paid apply the same rule with that day's table from `GET /api/rates?day=` (asked
  fresh, never a kept copy of today) and show a quiet line before signing: "≈ 32.11 USD at today's market rate". The
  server adds nothing to a passkey-signed event. A fix on the page follows the server's correction rules
  (`web/fix.ts` `ratesAfter`): what the bank charged, cash and a rate a person gave are kept; an automatic rate is kept
  while the day stays, looked up afresh for a new day, and dropped with the old currency.
- `chit_import` never adds one (imported history keeps its record as it came; views take it at its day's rate).
  `chit_cash` is unchanged. Entries saved before (no rate) are not changed; `chit_amend` with `pin_rate: true` per
  change pins one, only on the person's explicit word (refused where it has a rate, is imported, is in the main
  currency, or its day has no table).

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

## Server (`src/server/*`, Node 24.2+, `node:sqlite`, `node:http`, MCP SDK streamable HTTP, stateless)

Env: `PORT` (8080), `HOST`, `DB_PATH` (`./data/chit.sqlite`), `PUBLIC_ORIGIN` (e.g. `https://<app>.fly.dev`),
`CREATE_KEY` (the key, and the create codes it mints, create groups; at least 32 characters; unset, neither works, while
a member may still start a group with `MEMBER_GROUPS` or a tab with `MEMBER_TABS`), `MARKET_RATES` (`off`: the server fetches and serves no market
rates at all: no automatic rate, and no view at a market rate beyond days a phone kept from before), `AUTO_RATE` (`off`: a new entry in another currency is
saved with no rate, as before; default on; a preference, not a rollout gate: an automatic rate is an ordinary fx item),
`VAPID_PRIVATE_KEY` (phone notifications, see "Notifications" below: the base64url P-256 private key from
`scripts/vapid-keys.ts`; unset: notifications are off everywhere and the page shows nothing about them), `STATS_KEY`,
`STATS_SHOWCASE` (usage counts, "Usage counts" below: with the key set, the server counts page opens per day, no IP, no
device, no group except the showcase ones; unset, nothing is counted) and `STATS_LANDING` (with it, the landing page's
visits too, one number a day).

**Market rates** (`src/server/rates.ts`): one USD-based table per calendar day from the dated public source
(`cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@<day>/v1/currencies/usd.min.json`, its mirror
`<day>.currency-api.pages.dev` when the first does not answer); each request carries only a day. A past day's table
is kept for good in SQLite once corroborated (`rate_days(day PRIMARY KEY, source, json, fetched_at, checked)`, made on first use, ignored by an
older server); today's is kept 6 hours in memory, and while the dated source has no file for today the latest table
(`open.er-api.com`, 6-hour cache) stands for it. Never a request for a day after today (UTC) or before 2024-03-01; a
day that has begun only east of UTC (up to UTC+14: an entry dated today in Auckland) gets today's table. A 404 is "no
market rate for that day" (asked again after an hour); a source that is down is not asked again for 10 minutes.
A table is believed only within bounds: USD exactly 1, at least 100 currencies (both sources carry 150+), each value
finite and within [1e-9, 1e9] units per USD (a value outside is left out, the rest of the table stays). Honest
sources still differ wildly on a few currencies (redenominated, or with several official rates: SYP, ZWL, ZWG, 100x and
more apart): up to 5 fiat currencies (ISO 4217; crypto is not judged) more than 3x off the reference are left out of
the day's table (one log line; an entry in such a currency gets no market rate for that day) and the rest stands. The
reference is the independent latest table, asked for every fetched day, so a currency a kept day lacks is checked
again each time; only when it cannot be fetched, the kept days around it. A day is kept for good only once
corroborated; two tables disagree as a whole when more than 5 fiat currencies differ by more than 3x:

- Kept days at most 7 days around it all agree: kept (`checked`: "kept day <D>").
- Nothing kept near it: the independent latest table (`open.er-api.com`, the one that stands in for today) decides,
  with a bound that grows with the gap (3x up to 30 days apart, 10x beyond): within it, kept ("latest table of <D>");
  outside it, not used. The latest table cannot be fetched: the day's table is used for the hour, never kept, and
  served as `max-age=3600`, so a later fetch gets another chance.
- It disagrees with exactly one kept day: the latest table decides which of the two is wrong. A wrong kept day is
  dropped from `rate_days` (one log line) and the new one kept; a wrong new one is not used. Undecided (no latest
  table, or both or neither within its bound): neither is used for an hour.
- It disagrees with two or more kept days (which agree among themselves): not used.

Each refusal or drop logs one line (`route: "rates"`, the days and the currency, nothing else); a refused day is "no
market rate" for an hour. `rate_days` has a `checked` column (what corroborated the row; the table has not shipped
before this, so it was changed in place). An entry already pinned from a table later found wrong is never rewritten:
records do not change; SELF_HOST.md says how to find and correct one. A wrong day kept anyway is dropped by the
operator with `node scripts/rates-drop-day.ts <db> <day>` (then a restart; `Store.dropRateDay`, the only DELETE in the
record's database, on `rate_days` alone). The page asks for `/api/rates` with `credentials: "omit"` and `referrerPolicy: "no-referrer"`:
only the day travels.
Concurrent asks for one day share one fetch. Never log a path, a header, a key or a body. Bodies capped at 64 KB on the REST routes and 512 KB on `/mcp`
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
  Links added already keep working where they are, and with `TAB_WRITES` a tab may still take its own person's link
  ("Tabs" below); with `MEMBER_GROUPS` so may a group the person starts, or joins through Claude, by their passkey alone
  ("Groups people start" below).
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
off stops new reuse, not the groups a link is already in (nor a person's own link coming into a tab, or into a group
they start or join through Claude, by passkey alone). `GET /api/config` tells the dashboard which switches are on
(its full answer is in the HTTP table below).

Tables: `groups(id PRIMARY KEY, view_key, created_at)`, `events(group_id, seq, hash, json, PRIMARY KEY(group_id, seq))`,
`sessions(key PRIMARY KEY, group_id)` (the first group a session key came in; kept and still written, so an older
server can open the same file), `session_groups(key, group_id, PRIMARY KEY(key, group_id))` (every
group a key is granted in; created by `CREATE TABLE IF NOT EXISTS` and filled from the events at every boot, so an old
database migrates in place and no stored row changes).
Folded `State` cached in memory per group; an append = `applyEvent(cached, event)` then INSERT, inside one per-group
async mutex. On boot, fold lazily on first use.

**What one person can use up.** A record is kept for good and folded in memory, so its size is a limit of the server
(`src/server/limits.ts`), not of the fold: a phone accepts any record the fold accepts.

- *Room.* A group takes entries up to 49,900 events and 32 MB stored, one member at most half of either, and at most 10
  working connector links per member (`Store.checkRoom`, 400 `full`). The last 100 places up
  to the fold's own 50,000 are kept for `revoke`, `remove_member` and `close`. A record past a limit stays readable.
- *Memory.* Folded states are kept up to 48 MB of stored JSON (a state takes about 1.3 times its JSON), the least
  recently used go first, larger records are folded one at a time, and room is made before a fold. What decides rights
  (members, links, closed) is kept for every group folded so far (`Store.rights`), so a check inside a transaction never
  meets a dropped group. A record over 64 MB is not folded: `GET /events` still serves it.
- *Answers.* Pages go by bytes as well as by count, `GET /events` is written out event by event as fast as the client
  reads, and a client that takes nothing for a minute is cut off; when more than 24 MB wait for slow readers, those
  waiting longest are. An MCP request holds at most 10 messages, run one after another until about 1 MB is answered; a
  person has 4 requests at work at once.
- *Slots.* The hourly limits count per group and member, not per link. A dashboard write takes its slot in the transaction
  that writes, after every check; an assistant's write takes it just before the append and gives it back when nothing
  was written. Either way a refused request never holds one.

**Passkey proofs** (`src/server/proof.ts`). Outside the record a passkey proves two things: that a device is the
person's (ticks, their tabs) and that a phone may get their notifications. The server sends a nonce; the page signs
`sha256(canonical(["chit-proof/v1", "device" | "notify", group, nonce]))`, which it works out itself, and the server
compares with the same. So the server never chooses the bytes a passkey signs: an entry's challenge is the hash of a JSON
object, this one of a JSON array. A page from before this signed the nonce as it came: it is told to reload (400
`reload`).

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

A tab, and with `MEMBER_GROUPS` a group a person starts or joins through Claude, take the person's own link by their
passkey alone, with no proof ("Tabs", "Groups people start" below). Only someone who has the seed can make the proof.
The dashboard has the person paste their connector link (it lives in their assistant), asks `POST /api/link-info` (the seed as `Authorization: Bearer`, like an assistant; answers
`{expires, label}` from the groups where it works, 401 if none) so the delegate can copy its name and stay within its
expiry, signs the proof right before the passkey signs the delegate, and wipes the seed. Nothing of the pasted link is
stored. Each group keeps its own grant: revoked or expired in one group, the link stops there only.

HTTP:

| route | auth | does |
|---|---|---|
| `GET /health` | none | `{ok:true}` |
| `GET /api/rates` | none | the latest market rates (USD-based); 404 when the server has none (`MARKET_RATES=off`, or the fetch failed and there is no earlier table) |
| `GET /api/rates?day=YYYY-MM-DD` | none | that day's market rates (USD-based): views at each entry's own day, the page's automatic rate; a past day kept for good (corroborated: the body's `checked` says by what) `cache-control: public, max-age=31536000, immutable`, today's or one not corroborated yet one hour; 404 for a future day, one with no table, or `MARKET_RATES=off`; 400 for a bad day |
| `POST /api/groups` | header `x-create-key`, or `x-create-code` (an unused create code, used up by this); with `MEMBER_TABS`, a tab's genesis needs neither ("Tabs" below), nor, with `MEMBER_GROUPS`, a group started by someone in a group here | body `{event: genesis, view_key, once?, link?}` (`once`: a member tab only when there is none with that friend, else 409 `have_tab`; `link: true` with `TICK_SYNC`: the answer also brings `device`); checks `origin === PUBLIC_ORIGIN`, sha256(view_key) = `view_hash`, ts within 10 min of now, group id unused (`/^[A-Za-z0-9_-]{16,32}$/`; for a tab started without a key, said only after the passkey may start one) -> `{group, head}`; at most 20 new groups an hour on the server; with `MAIN_CURRENCY_WRITES` off, a genesis carrying `main_currency` is refused (400, nothing made); with `MEMBER_GROUPS` off, so is one carrying `invites` |
| `POST /api/create-codes` | header `x-create-key` | body `{label?}` (label at most 80 chars) -> `{code, link, label, created}`: a single-use code (24 random bytes) and its link `PUBLIC_ORIGIN/new#code=<code>`; the code is shown only here and stored only as a hash |
| `GET /api/create-codes` | header `x-create-key` | `{codes: [{label, created, used, group}]}` (never a code) |
| `GET /api/g/:g/events?after=N` | header `x-view-key` | `{events: SignedEvent[], head, more}`: at most 500 events after seq N, and about 1 MB (always at least one); while `more` is true, ask again with `after` = the last event's seq. `x-chit-open: new` or `seen`: the page that sends it is opening ("Usage counts" below) |
| `GET /api/stats` | header `x-stats-key` | only with `STATS_KEY` (else 404, as any unknown path; a wrong or missing key: 401 `unauthorized`, as the create-code routes) -> `{days: [{day, opens, showcase_opens, showcase_new, landing, by_key, by_code, by_member, tabs, joins, entries}] (the last 30 UTC days, oldest first), totals: {groups, tabs, members, entries}, showcase, landing}` ("Usage counts" below) |
| `POST /api/landing` | none; the `Origin` must be `STATS_LANDING` (else 403) | only with `STATS_KEY` and `STATS_LANDING` (else 404): 204, one more landing page visit today; the body is never read ("Usage counts" below) |
| `POST /api/g/:g/events` | header `x-view-key` | body `{event, link_proof?, link?}` (`link: true`, only read with `TICK_SYNC`: the answer also brings `device: {member, token, ticks, rev}`, the signer's device token, above; a fully signed event from the dashboard; ts within 10 min of now; `link_proof`, 86 b64url characters, only with a `delegate` that adds the person's link from another group, and only read with `LINK_REUSE` on). Appends, or 409 `{error:"stale", head}` when its seq is already taken (a wrong `prev` is 400 `bad_prev`); 400 `{error, code}` on a ChainError, or `full` when the group has no room for it; 429 past 60 accepted writes an hour per group and actor |
| `GET /api/config` | none | `{said_by, link_reuse, main_currency, archive?, request?, pay_to?, chain_lookup?, tick_sync?, tabs?, member_tabs?, member_groups?, auto_rate, market, push_key?}`: the rollout switches (those with `?` only while on; `member_tabs`, true or false, comes with `tabs`), whether new entries get the automatic rate (`AUTO_RATE` on and market rates on), whether the server has market rates at all (`MARKET_RATES`; the page asks for no day's table when it has none), and `push_key`, the VAPID public key, only when notifications are on |
| `POST /api/g/:g/push` | header `x-view-key` | only with `VAPID_PRIVATE_KEY` (else 404): body `{member, endpoint, keys: {p256dh, auth}, mode: "all" \| "balance"}` -> 201 `{on, mode, member}`; a new device (or another member on it) needs that member's own proof: `x-tick-token` of a device linked for them, or `challenge` and `sig` in the body (a passkey proof, from `POST /api/g/:g/push/challenge`), else 401 `prove`; the member must have joined and not be removed; the endpoint must pass the push-host allowlist; one row per group and device: an existing row changes (member, mode) only with that subscription's own `p256dh` and `auth`, else 409; never removes or takes over another device: past 10 devices per member or 60 per group a new one is refused (409, a sentence for the card); 30 calls an hour per member and group (429); push storage busy: 503 |
| `DELETE /api/g/:g/push` | header `x-view-key` | body `{endpoint}` -> `{on: false}`: this device, this group |
| `POST /api/g/:g/push/check` | header `x-view-key` | body `{endpoint}` -> `{on, mode?, member?}`: what this device gets here |
| `GET /api/g/:g/onchain` | header `x-view-key` | only with `CHAIN_LOOKUP` (else 404) -> `{checks: [{seq, state, network, token, tx?, url?, expected?, amount?, from?, at?, confirmations?, match?, note?, checked_at?, paid_at, done, proven}]}` (`proven`: the transfer is the payer's, "Whose it is" below): what the server found on chain for the group's crypto payments; the lookups that are due run first, waiting at most ~3 s ("Payments found on chain" below) |
| `POST /api/link-info` | `Authorization: Bearer <seed>` | only with `LINK_REUSE`: `{expires, label}` of a link that works in at least one group (the latest expiry), else 401 |
| `POST /api/g/:g/push/challenge` | header `x-view-key` | only with `VAPID_PRIVATE_KEY`: `{challenge}`, a nonce for the passkey proof above ("Passkey proofs") |
| `POST /api/g/:g/ticks/challenge` | header `x-view-key` | only with `TICK_SYNC` (else 404, as all four ticks routes): `{challenge}`, a nonce for "Same on all my devices" |
| `POST /api/g/:g/ticks/link` | header `x-view-key` | body `{challenge, sig}` (the member's passkey signed it) -> 201 `{member, token, ticks, rev}`: this device's token |
| `GET /api/g/:g/ticks` | headers `x-view-key`, `x-tick-token` | `{member, ticks, rev}` |
| `PUT /api/g/:g/ticks` | headers `x-view-key`, `x-tick-token` | body `{ticks, rev}` -> `{rev}`, or 409 `{error, ticks, rev}` when another device saved first |
| `GET /api/g/:g/my-tabs`, `GET /api/g/:g/continued` | header `x-view-key` (my-tabs also `x-tick-token`) | see "Tabs" below |
| `POST /mcp/:seed` and `/mcp` + `Authorization: Bearer <seed>` | the seed | the MCP endpoint for that session's member (stateless: GET and DELETE answer 405) |
| `GET /`, `/new`, `/tab`, `/g/:g`, `/join/:g` | none | `web/index.html` (the app reads keys from the URL fragment, which never reaches the server) |
| `GET /stats` | none (the stats key is in the fragment) | only with `STATS_KEY` (else 404): `web/index.html`, the usage counts' page |
| `GET /app.js`, `/app.css`, `/notify.css`, `/sw.js` | none | `web/dist/app.js`, `web/app.css`, `web/notify.css` (the Notify me card), `web/sw.js` (the service worker: caches the page shell, never `/api` or `/mcp`; shows phone notifications) |
| `GET /icon.svg`, `/apple-touch-icon.png`, `/icon-512.png`, `/manifest.webmanifest` | none | the icons and the web manifest, cached for a day; `/favicon.ico` redirects (302) to `/icon.svg` |

Seed auth: seed = 32 bytes b64url; derive the public key; look up `session_groups`; the link works in every group where
`activeSession(state, key, now)` is non-null and the member is not removed. None: 401 (or 409 `broken` when its only
group's record does not verify). A group whose record does not verify is named to the assistant as not usable, never
read or written, but only when the link was active there at that group's last event that still verifies; a group the
link had been revoked or expired in before the record broke stays invisible to it (and does not make a one-group link
a multi-group one). Write caps (120 writes, 3 imports, 5 amends an hour) count per group and member, all their links
together, so someone busy in one group can still write in another.

Links the server hands out: dashboard `PUBLIC_ORIGIN/g/<group>#<view_key>`; join
`PUBLIC_ORIGIN/join/<group>#<view_key>.<member>.<invite seed b64>`; connector `PUBLIC_ORIGIN/mcp/<seed>` (built in the
browser; the server never makes a seed, and returns one only in `chit_join`'s answer: the invite seed it was just sent,
in the same link).

### MCP tools (all scoped to the caller's group and member)

**A link in several groups:** every tool but `chit_start_tab`, `chit_start_group` and `chit_join` (which only give a
link to open) takes an optional `group` (a group's name in any letter case, or its id).
`chit_group` with no `group` lists the link's groups (who the person is there, members, default currency, last
activity) and the default, then the default in full. The default is the group with this link's newest entry (none
yet: the group it was first added to, never one it has not written to while it has written somewhere), skipping
archived groups while any is open. With `TAB_WRITES` on, or a tab among the link's ledgers, a write with no `group` is
refused and saves nothing ("Tabs" below). Otherwise a write with
no `group` goes to the default, but a `confirmed: true` always comes back as a preview ("Not saved: needs a look (group
assumed: Ski week)"); its `confirm_token` is bound to that group. The instructions say to pass `group` on every write
and to ask once per chat when it is not clear which group is meant. Every result of those names the group
(`Group: Ski week`, `group_id`, `group_name`). A `group` the link is not in is refused with the same text whether that group exists or not.
A link in one group behaves exactly as before (no `Group:` line, no assumed-group preview).

**A shared assistant account** (`SAID_BY_WRITES`): the write tools (`chit_add_expense`, `chit_record_payment`,
`chit_cash`, `chit_note`, `chit_import` entries, `chit_amend` changes) take `said_by` (a member's name in any letter
case, or "me" = the link's owner, which stores no label). "me" and "I" everywhere in that call then mean that person.
An unknown name is an error that names the members. A correction that leaves `said_by` out keeps the replaced entry's
label when the same member wrote it (through any of their links); if that call also says "me" or "I" anywhere (paid_by, from, to, who, a split, an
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
Tool results: a short text block plus `structuredContent` (`chit_record`: its JSON as text, no structured copy). Errors are errors (`isError: true`, plain message); a
double send is not an error: it answers `status: "already_saved"` with the entry's #.

| tool | input | result |
|---|---|---|
| `chit_group` | – | group name, me, members (id, name, joined?), assumptions (text, who, when) and the parties in force, currencies in use, the main currency ("Main currency: CLP (set by Ana, 10 Dec, note #12)", "Main currency: USD (chosen by Ana when the group was created)", or "Main currency: not set (totals use USD, the currency your imported history is in)" / "(totals use ARS, the currency most entries are in)"; `main_currency` in the data), head seq, dashboard link |
| `chit_add_expense` | `desc, date?, time?, end_date?, tz?, place?, kind?, currency?` (default: the replaced entry's on a correction, else the newest live expense logged here that is not imported, else the main currency chosen for the group; none of these: an error asking for it), `total?, paid_by` (a person, or `[{who, amount}]`; default: me), one of `split_equally: [who]` · `split_by_weight: [{who, weight}]` (any positive numbers, e.g. 2:1; the server apportions `total` and stores plain `owed`) · `items: [{label, amount, for: [who]}]` (+ optional `tip`; `total` = items + tip if not given; if both given they must agree) · `owed: [{who, amount}]`; `fx?: [{to, rate, source, as_of?}]`, `note?`, `replaces?` (send only what changes: the rest is kept from the replaced entry, its total and `imported` too; a rate from cash or a charge only while the same people paid the same amounts), `imported?` (only for history from another app: where it came from), `allow_duplicate?`, `confirmed?` | preview or the recorded entry (seq, shares per person, formatted) |
| `chit_record_payment` | `from?` (default me), `to`, `currency?`, `amount`, `date?`, `fx?`, `note?`, `replaces?`, `confirmed?` | same |
| `chit_void` | `seq` (or "last": the caller's newest live entry; sent again within 10 minutes it answers "Already voided #N"), `reason?`, `confirmed?` | the voided entry, one line |
| `chit_balances` | `in_currency?` (default: the group's main currency, `mainCurrencyOf`), `each_currency?`, `rates?: [{from, rate, source}]` (view-only), `simplify?` (default true), `together?: [[who]]` (default: the group's parties in force; `[]` = strictly per person) | ONE currency by default: with several currencies in the balances, or one that is not the main currency (a note chose another, or a settled imported history is in another), everything in the main currency (each entry's own rate first, the market rate of its own day only where an entry has none, a view); nothing converts into it at all: each currency as paid. `each_currency: true`: per currency: net per person + suggested transfers; with `in_currency`: the converted view (`viewIn` in `src/core/convert.ts`, in the order under "Views in one currency": the entry's own rate, a rate the person gave, one recorded hop then a view rate, a market rate last) + what could not be converted and why; "That is everything" only when every entry converted (`allConverted`) |
| `chit_history` | `limit?` (20, at most 200), `before_seq?`, `include_voided?` (true), `kind?` (any letter case), `place?` (part of the name or town), `from_date?`, `to_date?` (an entry matches when the days it covers overlap the range), `logged_since?` (when it was written down: "24h", "2d" or a time), `in_currency?`, `rates?: [{from, rate, source}]` (view-only, only with `in_currency`) | entries newest first with actor, time, shares, rate, void info; cash sources and notes too; with `in_currency`, each entry also in that currency (its recorded rate, or the view rates; one chained hop through a recorded rate, `src/core/convert.ts`) |
| `chit_cash` | `who?` (default me), `currency, amount, cost_currency, cost, source, date?, tz?, note?, replaces?, confirmed?` | records a cash source ("withdrew 1M ARS, Revolut says 400 EUR with the fee"); no effect on balances; result shows the effective rate. Listing: `chit_group` shows every live lot with what is left |
| `chit_import` | `source` (e.g. "Splitwise, as of 2026-12-09"), `entries: [...]` (up to 500; each is the input of `chit_add_expense` or `chit_record_payment` plus `type: "expense" | "payment"`, an older `kind` with those values read the same; `date` and `currency` required on each, and `paid_by` on an expense), `confirmed?` | brings an old group over. Preview: count, totals per currency, the balances it would produce (so the person can compare with the old app); with every entry in one currency and no main currency chosen yet (and `MAIN_CURRENCY_WRITES` on), one line: "All of this is in USD. To keep totals in USD from now on, the person can say so (chit_note main_currency)." (nothing is set by itself). Confirmed (with the preview's `confirm_token`, required): validates ALL, then writes all in one transaction (each its own signed event with `imported: source`), or nothing. Entries that match a live entry (same who, what, day, amounts; a leftover cent may sit elsewhere) are named in the preview and written only with `skip_existing: true` (they are left out) or `allow_duplicate: true` (written again); more than half matching is refused (sent twice). Not counted against the hourly write cap; the duplicate guard is off inside one import |
| `chit_note` | `text, together?: [[who]], main_currency?` (only with `MAIN_CURRENCY_WRITES`), `allow_duplicate?, confirmed?` | records a signed note in plain words (it need not be about money); `together` sets who counts as one party in balances (`[]` clears); `main_currency` sets the group's main currency from now on ("From now on totals show in CLP, the group's main currency (was USD)."), only when the person says so |
| `chit_amend` | `changes: [{type: "expense"|"payment", replaces, pin_rate?, ...}]` (up to 100), `reason?, confirmed?` | several corrections in one preview and one yes ("add Dana to all the stays except the first night"); each writes a new entry that replaces the old one, which stays on record |
| `chit_invite` | `name?` | writes nothing: inviting needs the admin's passkey, so it answers with the dashboard link and the two taps to do there |
| `chit_check_payment` | `entry` | only with `CHAIN_LOOKUP`: looks a crypto payment up on chain now (waits at most ~20 s) and answers with the state, amount, from, when, the full explorer link and "Found by the server on a public node, not part of the signed record." |
| `chit_request_payment` | `from, cancel?, said_by?, confirmed?` | only with `REQUEST_WRITES`: asks `from`'s side to settle up with the speaker (no amount: what Settle up shows), or withdraws it; says the figure now and that they are told by phone and by their assistant ("Payment requests" below) |
| `chit_record` | `after_seq?, limit?` (default and at most 200) | the raw signed events as stored, plus `more`, `next_after_seq` and `record_head`, as JSON text only (every client shows text; no structured copy), about 256 KB a page, for an assistant that verifies the chain itself (`scripts/verify.ts`) |

Every result about a group carries `head: {seq, hash, fingerprint}` and `group: {fingerprint}` and ends with the line
`Record #47 · K7Q2-M9XA · Group G·A1B2-C3D4` (`chit_record`: the line only; `chit_start_tab`, `chit_start_group` and
`chit_join`, which only give a link to open, and a write refused before any group is picked carry neither).

Rates are shown the way round that reads as a number (`rateText` in `src/core/show.ts`: "1 EUR = 2,500 ARS", never "0.0004"); the stored direction is unchanged. A write is one call for a clear ask; after a preview (when Claude guessed, and always for import and amend) the assistant shows it and ends with "OK?", then confirms with the preview's `confirm_token`.

`date` defaults to today in `tz` (or UTC) and reads relative days in that zone ("yesterday", "Friday", "včera",
"ayer"; with no zone known, counted in UTC and shown first). Duplicate guard: an expense or payment that is the same as
a live entry by the same actor from the last 10 minutes (same description, day, currency, total, payers, people and
shares, a leftover cent aside, the same kinds of rate; note, time and the rate itself aside) is not written again
unless `allow_duplicate` (the answer says "Already saved as #N"); the same for a cash source (same person, amounts,
currencies, day and source) and a note (the group's newest, same author, text, parties and main currency). The MCP
`instructions` string tells Claude: read the receipt yourself; itemise with `items` and put tip/tax in `total`;
preview only when guessing; pass `fx` only when the person asked for a rate and you looked it up (say the source);
never invent a rate. With `AUTO_RATE` on, step (4) reads "nothing: leave fx out; the server pins that day's market
rate into the group's main currency by itself and says so", and old entries are pinned (`chit_amend` `pin_rate`) only
on the person's word.

**Rates, loosely** (`fx` on `chit_add_expense` / `chit_record_payment`): each `fx` item is `{to, source,
as_of?}` plus ONE of: `rate` (looked up) · `charged` (the amount in `to` the bank actually took for this entry; the
server derives the rate with `rateFrom` and stores both) · `cash_from: "auto" | seq | [{seq, amount}]` (paid in cash
from recorded cash sources: the server takes the payer's lots in that currency, oldest first for "auto", up to what
each has left; sets `to` = the lots' cost currency, `charged` = what each draw adds to its lot's running cost (the lot's cost up to everything drawn after it, minus up
to everything drawn before, each rounded half-even, so the draws on one lot add up to its cost exactly; `drawCost`), `rate` = `rateFrom`, `lots`, and a `source` like "cash: ATM #14 + WU #19"; if the lots do not cover the
total, the uncovered part is priced at the last lot's rate and the result says so; lots in different cost currencies
-> an error asking which). The preview always shows the rate, where it came from, and what is left in each lot.
Recommended order when the person does not say (state it in the preview, never apply silently): the bank's charge
if they have it; else the payer's cash sources if they paid cash; else a looked-up rate for that day with its source;
else no rate: with `AUTO_RATE` on the server then records the public market rate of the entry's day into the main
currency, labelled automatic (see "The automatic rate"); off, the entry stays in its own currency. Any currency is
legal for any entry. The server never invents a rate.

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
  (phones: tabs History, Balances, Group; a plain open lands on History, the list of what was spent, with the header's
  who-owes-whom number above it; adding lives on History: the "Add an expense" card above the list, and a round + once it
  is scrolled away; Balances has neither. The form splits evenly between the people picked, or (More options, "Split")
  by shares (− 2 +, with what they come to under each name) or by exact amounts, which must add up to the total before
  a passkey is asked for (`web/split.ts`); the record holds what each person owes either way, never the mode;
  the History tab counts rows someone else added only while the person is on another tab; wide screens: History beside
  the money under one tab, "Balances & History" (picked, `aria-selected`, whenever either is open, also after a
  resize across the line), the "Add an expense" card at the head of the History column)
  a verified badge (events count, head hash short), a "Cash left" list when there are any (how much is left, whose it is, its rate, what it cost), a quiet line under the title ("2 notes ·
  Ben + Cy counted as one") that opens the "Notes" list on History (each note's text, by whom, when), balances per currency (parties merged by default with a "per person"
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
- `/join/<group>#<view key>.<member>.<invite seed>`: "You join as <name>.", "Join" -> passkey create -> sign join (with a session
  grant) -> connector link + steps to add it in claude.ai -> dashboard.
- The welcome on top of the dashboard after create or join (`web/welcome.ts`): the Claude link with one Copy button,
  where to paste it, what to say first; "No assistant? Add an expense by hand" opens the add form; the admin gets
  "Invite someone" first; no round + over it. With `LINK_REUSE` on and this phone knowing another group the person is in
  (`knownElsewhere`: a link it made or added there, or a group, not a tab, their passkey is signed in to; the same test
  as the Group tab's "Use my existing link here too"), it leads with "Already use Chit in Claude?" (that card's paste
  form, open) and folds the new link under "Or make a new link for another assistant". Whether the server takes reuse
  is waited for 1.5 seconds at most; no answer by then, the new link leads as usual.

**Fix and Delete on the page** (`web/entry-edit.ts`, `web/fix.ts`; added Dec 2026). An opened History card of a live
expense or payment ends with **Fix** and **Delete** for someone who can sign on this phone, while the record checks out
and the tab isn't closed (an archived group: as any write, the new entry reopens it). Any member, any entry, as the fold
allows; on someone else's: "Ben added this. Everyone sees that you changed it." (a tab: "Dana added this, and sees that
you changed it.").

- Delete: a panel in the card, "Delete “Dinner”, 45.00 EUR?", an optional reason (`void.reason`, "no reason given" when
  empty, as the reason is required), one passkey signature. The row stays, struck through.
- Fix: the add form, titled "Fix #12", with the entry's values (what, amount, currency, day, last day, who paid, the
  split as it was: evenly when it was within a cent, else exact amounts; category, place, note). One correction with
  `replaces`; what the form doesn't show is kept byte for byte (time, tz, imported, via, items, lots, charged, several
  payers) and named: "Kept as it is: the time, 20:30 · imported from Splitwise". An unchanged split keeps the old
  shares exactly. Until the person touches the amount, currency, who paid or the split, the money is signed as it was,
  byte for byte, whatever the form draws anew meanwhile (someone left and the four choices came: an entry that was all
  the payer's own then shows as exact amounts, never as half each). The line under the split is what will be signed,
  odd cent and all: "5.00 EUR each, split evenly between 2 (Ben 5.01 EUR)" (`owedAfter`). Money the form can't hold stays as text with one line why and "tell your assistant": a receipt's
  items, more than one payer, cash lots, what the bank charged (the name, day, kind, place and note still change). A
  rate someone gave keeps the currency. Rates follow the server's correction rules (Views in one currency); `said_by`
  is kept only on a fix by the entry's own signer, else one line says it goes (as `voiceOf`). A payment: amount, day,
  note; who paid whom and `via` stay.
- Nothing changed: "Nothing changed yet, so there is nothing to sign." The page asks the server for what is new before
  the passkey, and signs on the latest record; when that ask fails, nothing is signed and no passkey is asked. An entry
  fixed or deleted meanwhile is said ("Ben deleted #12 meanwhile. Nothing was signed.") and nothing is signed; so is a
  tab closed meanwhile ("Ana closed this tab, so nothing more can be added. Nothing was signed."), and a record replaced
  by the group's rebuilt one: the form is bound to the entry's hash, not just its number ("#12 is another entry now: the
  record was replaced. Nothing was signed.").

**Mark paid** (Settle up, any view; for a member signed in on this phone, on every row, one between two other people
too: any member may log a payment, as any entry, and it is signed as theirs; Pay is only on a row they or their party
pay): the confirm has the amount (the row's whole, prefilled) and the day (today; another
day may be picked, a day to come is pointed out: "That day hasn't come yet."), and says what that leaves ("20.00 EUR left
after this.", or "That's 5.00 EUR more than owed: Ana then owes you 5.00 EUR."; with more people, when Settle up then
pairs anew, no pair is named, only where the payer then stands: "You then owe 9.00 EUR in all; Settle up works out anew
who pays whom."). In the view in one currency it signs a payment in that currency (with the rates of any new entry: none in
the main currency, else that day's market rate into it), so that view moves by exactly what was paid, and says "It's
saved as a payment of 40.00 EUR, beside what is open in ARS and USD under Each currency." A row that view shows apart
(no rate for its day) is not settled there by a payment that converts at its own day's rate, and the confirm says so:
"This row has no rate for its day, so in USD it stays open as it is. The payment counts there at today's rate, as 10.53
USD: Ben is then owed 10.53 USD in all there. Under Each currency it settles this row." A closed tab offers no Mark
paid, Pay or Ask to pay: nothing more can be added there. An open request between the
two sides: "This closes your request of 19 Dec, whatever the amount." (`web/pay-part.ts`). Pay's sheet leads to the
same confirm.

The browser stores (localStorage, per group): the view key, my member id and credential id, the last seen head
`{seq, hash}`, the highest record it showed in History (`chit:seen:<group>`, for the History tab's count) and the
person's ticks (`chit:tick:<group>`: `{v, upTo, holes, extra, head}`, kept in that browser, and with `TICK_SYNC` also on the server; `chit:ticked-once`:
this browser has ticked once, the first-use line under History's title is gone). While an answer is out: `joining`
(the member and credential id of a join sent from here) and `starting` (when a new group or tab was sent). Never the
session seed after showing it. Fork check: with a local copy, a server chain that is shorter or differs from it keeps the copy on screen with "The
server's history differs from this phone's copy…"; otherwise, against the head stored when the server was asked, a
different hash at that seq says "History was rewritten…" and fewer entries "History was cut…" (red, in both cases).

## Notifications (`src/server/push.ts`, `push-text.ts`, `webpush.ts`; `web/notify.ts`, `notify-logic.ts`, `sw.js`)

Easy to turn on, and nothing is sent when nothing happened. Web Push, on only with `VAPID_PRIVATE_KEY`.

**Not part of the record: its own file.** `pushDbPath(DB_PATH)` (`chit.sqlite` -> `chit-push.sqlite`), made only when
the key is set, never read by the fold: `push_subs(group_id, member, endpoint, p256dh, auth, mode, created_at,
UNIQUE(group_id, endpoint))`, `push_cursor(group_id PK, seq)` (the last seq handed to push), `push_outbox(sub_id,
group_id, from_seq, to_seq, created_at, attempts, next_at)` (messages to send). No event, hash or fingerprint changes;
subscribing never appends. No message text is stored: it is built at send time from the stored events. A separate file
so a push write never takes the record's write lock; its own connection waits at most 50 ms for a lock (`BUSY_MS`, not
the record's 5 s), and work that finds it busy is tried again later (500 ms, doubling to a minute). Losing the file
only means phones turn notifications on again.

**A write never waits on push.** `Store` tells `onAppend` listeners after every stored append (one event, `appendMany`
for imports and amends, the genesis), still inside the group's lock. Push's listener only notes the group in memory and
sets a timer: no SQLite, no await, and only for a group with a device (a set kept in memory) and a notable event. All
push SQLite runs later, from timers, after the lock is released and the response is on its way. Tested with the push
file locked by another connection and with its outbox table dropped: writes return at once, the event loop never
stalls past a few busy waits, and the message goes out once the file is usable again.

**A cursor, so a crash loses nothing and nothing old is announced.** When a window closes, everything after the
group's cursor up to the head becomes one outbox row per device, and the cursor moves to the head, in one transaction
(the devices of members no longer in go in it too). A crash between a commit and that hand-over leaves the cursor
behind the head: the next start hands every subscribed group over from its cursor, so the message goes out once. A
group's first device sets its cursor to the head, and a group with devices but no cursor (the first start of this
version, a lost row) starts at its head: no history is ever announced. A range older than a day is moved past
without a message.

**One message per burst.** An append opens or extends the group's window, in memory. It closes 20 s after its last
entry (an assistant logging five receipts one call at a time) or 2 min after its first, whichever is first; then each
device of the group gets one outbox row for the whole range. On the phone the tag `chit-<group>` replaces a message
still on screen; the service worker adds "+ N earlier updates" to the new one.

**What it says, from the reader's side** (`push-text.ts`). The one who did it (`said_by` when the entry has it, else
the event's actor) is never told. One happening: title "Ben added Dinner", body "45.00 USD · Your share: 15.00 USD"
("You paid …" first when the reader paid; "Not split with you"); a correction "Ana changed Hotel" / "was 140.00, now
150.00 USD · Your share: 75.00 USD (was 70.00 USD)"; a deletion "Ana deleted Hotel" / "150.00 USD · Your share was
75.00 USD"; payments "Ana paid you 50.00 USD" or "Cy recorded: Ana paid Ben 50.00 USD"; "Dana joined Patagonia" / "4
people in the group now"; "Ana removed Cy"; a note, cash. Several: "Ana added 5 entries" / "Bread, Wine and 3 more ·
Your share: 39.00 USD in all", "Ana imported 70 entries", "Ana changed 20 entries" / "… · You owe 210.00 USD more",
mixed: "Ana made 2 changes", several people: "Ana and Ben: 7 updates". Shares are the fold's `owed` rows; balance
changes are paid minus owed (the same as `balances`). A receipt (an expense with items, new or corrected) also says
what the reader's share is for: "Your share: 30.80 USD for Steak 22.00 + ½ Wine 6.00 + tip/tax 2.80". Each item the
reader is in, largest first, with their exact portion of it (the item split as `computeShares` splits it; "½", "⅓",
"¼", "1/5": how many share it), then their part of the tip or tax ("− discount" when less was paid): together exactly
the share. When that does not fit the 200 characters left before the day and the group's name, the names without
amounts ("for Olive oil + ½ Parmesan + …"), then the biggest names and "+ 13 more"; nothing when not even one name and
that count fit (a name alone would read as the whole share). Not when the only item is named like the entry, nor in a
message about several entries. The day and the group's name always stay whole: a long body is cut before them. Joined with "+", as labels and amounts
(CLP, ARS) hold commas. Invites, links, confirmations and boxes say nothing. The group's
name is added when that phone follows several groups. Tapping opens `/g/<group>?entry=<seq>`. One message of another
kind: someone added to a new group by their passkey gets "Ana (Patagonia) added you to Rio Carnival" on each device
their passkey proved theirs, on either choice below, and it opens the start page ("Groups people start" below).

**Two choices, off is off.** "Only what changes my balance" (the default) or "Everything new". On without a tap only where
this phone already allows Chit's notifications, its passkey says who reads, and nothing was chosen for this group
(`autoOn`); elsewhere one offer over History on a phone, until "Not now". (Balance: a happening whose paid-minus-owed for
the reader is not zero, a payment request to them or its withdrawal, and a tab closed.) A reader with nothing left gets no message at all.

**Sending.** RFC 8291 aes128gcm (one record, header 86 bytes, body at most 4096) and RFC 8292 VAPID ES256 with
`node:crypto` only (tested against RFC 8291 Appendix A). JWT: `aud` = the push service's origin, `sub` =
`PUBLIC_ORIGIN` (never an email), `exp` 12 h ahead, one per origin reused for 6 h (Apple: not more often than hourly).
Headers `TTL: 43200`, `Urgency: normal`, no `Topic`. `redirect: "manual"`, 10 s timeout, up to 8 at a time. 2xx: done;
404/410: the subscription is deleted; 429, 5xx or no answer: tried again after 30 s, 2 min, 10 min, 30 min, then
hourly, while the message is less than 24 h old (counted from its first entry); other 4xx: dropped. Logs: `{route:
"push", service, status, ms}`, never an endpoint, key or text.

**A push file that can't be opened** (damaged, read-only, held by another process) turns notifications off until a restart
and logs one line; the server starts and serves the record as ever.

**The machine stops when idle** (`min_machines_running = 0`, kept; no outside scheduler). On SIGTERM, after up to 2 s for chain
lookups (`CHAIN_LOOKUP`), within 3 s (Fly's default kill timeout is 5 s): every open window is handed over, then every outbox row is tried once, also those waiting
for a later try. At the deadline what is still out is cut off, and answers that came back are noted first (a 2xx is
deleted, so it is not sent again). The next start hands every group over from its cursor and tries every waiting row
once, whatever its next try said; rows older than 24 h are dropped. A message sent 3 h or more after it was logged ends
"· logged 16 Dec" (the day in the entry's own `tz` when it has one, else UTC), so it isn't taken for something new.
Duplicates: none after a restart, except when a push service took a message and the process died before noting its
answer (a hard kill in that moment); the phone then shows it twice, replaced in place by the tag.

The honest limit: retries run only while the machine is awake. If a push service is down exactly when the machine
goes to sleep, the message waits for the next visit (any request wakes the machine, which sends it at start), for up
to 24 h; after that it is dropped.

**The endpoint is a URL a client hands us, so: an allowlist.** https only, port 443 only (written without one), no
user info, no fragment, exactly as the URL parser writes it back (no upper case, no trailing dot, no percent tricks),
hostnames only (no IP), at most 1024 characters, and the host is `fcm.googleapis.com`, `android.googleapis.com`, or
under `.push.apple.com`, `.push.services.mozilla.com` or `.notify.windows.com` (on a dot boundary). Checked when
subscribing and again before each send. A test adds its own origin through `StartOptions.push.testOrigins`; there is
no environment variable for it.

**Subscriptions.** Behind the view key, as reads are. Tied to a joined member, one row per group and device, 10 devices
per member, 60 per group, 30 subscribe calls an hour per member. Removing a member drops their rows at the next
hand-over and at send time; a device turns itself off (`DELETE` with its exact endpoint), and a phone that was reset
drops out at its next message (410).

- *Whose phone it is.* Everyone in the group has the view key, so a new device also needs the member's own proof;
  otherwise anyone there could fill up another's 10 devices. A device linked for their ticks or tabs has a token that
  says so: turning on there stays one tap, and "on from the start" (`autoOn`) and a changed push address stay silent. A
  device with none asks for the passkey once, in that tap, and says so under the button. With `TICK_SYNC` off there are
  no tokens, so it is the passkey each time a device is turned on. A device that is on changes its choice with no proof
  (its own push keys are enough), and subscriptions from before this go on as they were.
- *What the view key cannot do.* Nothing here removes or takes over another device. A new device past a cap is refused
  with a sentence for the card ("Ben already gets notifications on 10 devices in this group. Turn them off on one you
  no longer use; …"), never someone else's pushed out. An existing row (same group and endpoint) changes its member or
  choice only when the request carries that subscription's own `p256dh` and `auth`: those exist only in the browser
  holding the subscription (and on this server), so only that device's own card can move it; a request naming a known
  endpoint with other keys gets 409. Turning off needs the exact endpoint, a long unguessable URL the server never
  shows or logs.
- *Two members on one phone.* One browser has one push subscription, so a phone has one row per group. It gets the
  notifications of whoever turned them on last on it (the card's own keys, and that person's proof); the card then
  says whose they are ("This phone gets everything new in Patagonia, for Ben.") when that is not who the phone reads
  for.

**The card** (`web/notify.ts`). The welcome's last card after create or join, a section of the Group tab (before
"Your passkey"), and on a phone one offer over History until "Not now" (above); nowhere else. States: hidden (no key on the server), on ("This phone gets everything new in
Patagonia", the two choices, Turn off), off (what will come, the two choices, "Notify me"), blocked ("Notifications for
Chit are blocked on this phone" and how to allow them on this kind of phone, Check again), not supported, iPhone not on
the Home Screen (three drawn steps), iOS too old, and "who are you" (one passkey check) when the phone does not know
the member. The phone's prompt appears only in response to the tap: `pushManager.subscribe` is the first thing the
tap does. The browser's subscription is shared by every group on the device: Turn off unsubscribes it only when no
other group uses it. On load, a subscription the server lost (410 cleanup) or a new address is sent again quietly.
Under the card, "Prefer Claude to tell you?": a prompt to copy for a daily scheduled task on a paid Claude plan
(Haiku, `chit_history` with `logged_since: "24h"`, two lines, nothing when nothing is new), with the honest note that
each run opens its own chat and may notify even when empty.

**iPhone.** Web Push works only in a Home Screen web app (iOS 16.4+; WebKit blog, "Web Push for Web Apps on iOS and
iPadOS"; Chit itself needs iOS 17+ for Ed25519), which has its own storage (WebKit blog 10218), so the view key in
Safari's localStorage is not there. The
manifest names no `start_url` on purpose: WebKit's `ApplicationManifestParser::parseStartURL` then takes the document
URL unchanged, fragment included, and `ApplicationManifestLoader` reads it from the document loader when the manifest
is loaded on demand, after `replaceState` has updated it. So the card, in Safari, sets the address to
`/g/<group>?notify=1&as=<member>#<view key>`: the Home Screen app opens this group with its key (the fragment never
reaches the server), at the card (`notify=1`, once per phone), knowing who it reads for (`as`, taken only in an
installed app with nobody known yet; "Not Ben?" undoes it), so the card greets the right person; turning on there
asks for the passkey once (the app has no device token yet). If it opens empty: the paste-link page, and the card offers "Copy the group link" first.
Whether Safari's Add to Home Screen really keeps the current address with its fragment is closed source: it has to
be checked on a real iPhone.

**Assistant.** With notifications on, one instruction line ("only if the person asks … point them to the Notify me
card … Never bring it up unasked") and `notify_link` in `chit_group`. `chit_history` takes `logged_since` ("24h", "2d",
"90m" or an ISO time): rows logged, voided or replaced since then, whatever day they cover.

## Tabs: two people, no group (`TAB_WRITES`, `MEMBER_TABS`; added Dec 2026)

A tab is a record for exactly two people: what each paid and who owes whom, with no group around it. It is an
ordinary record (the same events, fold, fingerprints and checks) whose genesis says so.

**Fold rules** (`src/core/chain.ts`, additive: every earlier log folds to the same state and fingerprints, and a
`State` without a tab has no `tab` or `closed` key):

- `genesis.tab = {name, invite_key}` (strict shape; `name` 1..80, not the creator's own name; `invite_key` 32 bytes,
  not the session key). The fold makes `m1` (the starter) and `m2` = `name`, invited at #1 with `invite_key`, and
  sets `State.tab = true`. The genesis carries `session` when the starter left "Claude can log here too" ticked: the
  link they already use elsewhere, never a new one (below).
- `genesis.tab.from = {group, head}` (optional, strict; a group id and a 32-byte hash, never the tab's own id): a
  fresh start of a closed tab, signed by the starter: that tab's id and its head hash at the close. The fold keeps it
  as `State.tab_from`; a genesis without it folds exactly as before.
- In a tab: no third member (an `invite` for anyone but `m2` fails "a tab is for two people"; re-issuing `m2`'s invite
  works as in a group); `remove_member` only before `m2` joined (the starter's "cancel"); `revoke` and `unbox` only by
  the owner (no admin power over the other person).
- `close {}`: passkey only (`PASSKEY_ONLY`), only in a tab (`bad_target` elsewhere), by either joined member, or by
  `m1` before `m2` joined. Sets `State.closed = {seq, actor, ts}`. After it every event fails ("this tab was closed at
  #N: nothing more can be added") and `activeSession` is null, so every link stops there. The record stays readable
  and downloadable. An assistant can never close (a session key cannot sign `close`).

**Rollout and the rollback floor.** Both switches are off in code and off unless set to `on`.

- `TAB_WRITES`: a tab genesis (`POST /api/groups`), a `close` (`POST /api/g/:g/events`), the MCP's tab wording and
  the strict "name the ledger" rule, the dashboard's four choices for two people, the start page `/tab` and Settings'
  close card. Off: a tab genesis gets 400 "tabs are not switched on on this server" and a close 400 "closing a tab is
  not switched on on this server" (nothing made, a create code stays unused); `/api/config` has the same shape as
  before.
- `MEMBER_TABS` (needs `TAB_WRITES`): a person who is a joined member of a group here may start a tab with that
  group's passkey and no create key (`POST /api/groups` with no `x-create-key` or `x-create-code`), and
  `chit_start_tab` exists. Off: no new tables are made and that request is a 401 as before.
- With both off, this build still reads everything: a stored tab and a stored close fold, show and take entries (so
  on a server that ran an older version, the first deploy is this build with both off: the floor a rollback lands on). Turning either off again never changes a record.

**Who may start one** (`MEMBER_TABS`): the genesis passkey's pkh (sha256 of its SPKI, b64url) must be the passkey of
a joined, not removed member of some non-tab record on this server, found by folding that record (`member_pkhs` only
suggests candidates). Checked again inside the creation transaction. A tab, open or closed, never makes anyone
eligible for an ordinary start.

**Starting fresh** (needs `MEMBER_TABS`, however the tab is created, key and code included): a genesis with
`tab.from` is accepted only when the server, folding the named record now, finds a tab, closed, whose head is
`from.head`, and the starter's pkh is one of its two joined, not removed people. That closed tab is then the source,
whatever else makes the starter eligible. One fresh tab per closed one: the use is a row in `tab_successors
(source_group PRIMARY KEY, group_id, pkh)`, written in the creation's own transaction after the same checks run again
there, so of two starts at once exactly one gets through; the table is also rebuilt from the genesis events at every
boot, so it survives restarts and cannot drift from the record. Refusals: 403 `not_eligible` ("Only one of the two
people in that tab, with the passkey they used in it, can start it fresh." / "That tab isn't closed…" / "That closed
tab doesn't match what this page signed…"), and 409 `already_continued` once it was started fresh ("Ana already
started a fresh one from this tab. Ask Ana for the link.", or "You already started…" to the same person); nothing is
made. The membership check comes first, so a stranger learns nothing.

A fresh tab can't be closed or cancelled on its page until everything still missing is brought over: its closed tab
can be continued only once, so closing it half-way would leave the rest behind (readable in the closed tab, as ever).

**Where a closed tab says it was continued.** `GET /api/g/:g/continued` (the closed tab's view key) answers
`{by: "m1" | "m2" | null}`: whether it was started fresh, and by which of its two people. Never the fresh tab's id or
link: whoever holds only the old view link learns no more than "Ana started a fresh one". The fresh tab's own link
reaches a phone only as before (the starter's phone keeps it; the other person gets a join link). The closed tab's
page puts a plain line in place of "Start fresh with the balance": "Ana already started a fresh one. Ask Ana for the
link.", or, when this phone holds the fresh one (`GroupStore.tab.from`), "The fresh one is on this phone." with
"Open the fresh one". Without `MEMBER_TABS` the route answers `null`.

**Caps** (`TAB_CAPS` in `src/server/limits.ts`), in SQLite (`tab_starts(pkh, group_id, created_at, source_group,
source_seq)`), checked in the creation transaction over a rolling 24 h window, so they survive restarts: 3 per person
per 24 h, 30 per person in all, 50 per server per 24 h. 429 `rate_limited` with the reason in plain words; a member
start that is not eligible is 403 `not_eligible`. Starts with a create key or code are not capped here.

**Claude in a tab: said before the tap, one signature.** (Until Dec 19 2026 it was a second step, shown only in the
browser that had made the link, and nothing anywhere else: a tab started from the assistant's own link never reached
the assistant.) The start page has a ticked box, "Claude can log here too. Your Claude link reads and logs in this tab.
Anyone who uses that Claude account sees it too."; the genesis then carries that link as `session`. Started by hand it
is the person's longest-running live link; from `chit_start_tab` it is exactly the one that asked, named in the page
link by its public key (`&link=`), and if no record on this device holds it the page says Claude won't see the tab yet,
never putting another link in quietly. Which links a person has is read from the records the device holds, not from
what that browser made. After joining, and on a tab no link of theirs is in: "Let Claude log here too" (skippable, "Not
now" equal, also in Settings, and one quiet line under the title until it is in or they said no) signs one `delegate`
with the same key. With `TAB_WRITES` on, the server accepts such a genesis or delegate into a tab without a reuse proof
when: the signer's passkey pkh is the link owner's passkey pkh in a record where the key is live (joined, not removed,
not revoked, not expired), and `expires` is no later than there. The connector looks its ledgers up on every call, so a
tab is there at the next one, with nothing to reconnect. Wording of the later step: "The same Claude link can then read and log in this tab.
Anyone who uses that Claude account sees it too." Tabs only; groups keep `LINK_REUSE` and its proof.

**A link in more than one ledger.** When `TAB_WRITES` is on or the link reaches a tab, every write tool must pass
`group`; without it nothing is saved and the answer lists the ledgers ("Not saved: this link is in 2 ledgers, so a
write must say which. Pass group, one of: Flat, Dana (just you and Dana). Nothing was written."). A tab is named by the
other person ("Dana"). Every saved write names its ledger ("Ledger: just you and Dana"). A link in one ledger reads
and writes exactly as before. `chit_start_tab {with}` (both switches) returns a page link the person opens, or a
plain reason; it never lists or hints at other people's tabs, nor at a tab of the person's own that this link isn't in
(whoever shares the Claude account would learn of it): the answer is the same either way, and the page sorts it out.

**One person's tabs on every device.** The home list is per browser, so a tab started in one browser was missing in the
others. `GET /api/g/:g/my-tabs` (`TICK_SYNC` and `MEMBER_TABS`; `x-view-key` and `x-tick-token`, the device token of
`src/server/ticks.ts`, so the person's passkey used on that device) answers with every tab that passkey is a joined person of, open
or closed, found by folding, with its view key: links that are the person's already. Home asks on load and on coming
back to the page (`web/mytabs.ts`); a device with no token shows "Find my tabs" (one Face ID). A tab that came this way
goes again with "Not you? Unlink this phone". A tab the server no longer has leaves a browser's list only while nothing
was ever added to it. **One per friend by accident, more on purpose:** the start page marks its request `once`; if that
passkey has an open tab with a friend of that name, nothing is made and the 409 `have_tab` hands back that tab's link (to
that person alone: the refused genesis carries their fresh signature). The page then says "You already have one with
Dana" with "Let Claude log here", "Open you and Dana", and "A different Dana? Start a new one".

**Privacy.** Starting a tab with a group's passkey, or bringing a Claude link in, puts the same public key in two
records: anyone who can read both (the server, or a person in both) can tell it is the same person.

**Web.** Home lists People (tabs, with where you stand per currency) above Groups, with "+ With a friend" and a
quiet fold "Closed and hidden" (closed tabs and ones hidden by hand in Settings). `/tab#with=Dana` starts one (one
passkey signature, no new passkey, Claude's link in it unless unticked); then one step: "Send Dana the link" (Share, or
an equal Later; the tab works before Dana joins). The add form for two people has four choices: I paid / split
evenly, I paid / Dana owes all, Dana paid / split evenly, Dana paid / I owe all. "Split by shares or amounts" under
them opens Paid by and a row per person; Evenly goes back. Closing is confirmed in plain words;
"Start fresh with the balance" opens `/tab#with=Dana&from=<closed tab>`. Only the passkey this phone holds as that
closed tab's own member can start it, and the starter's name and the balance's direction come from that member (on
a shared phone nobody else can be picked); with no such passkey the page says "Not with this phone: Only Ana or Dana
can start it fresh, each with the passkey they used in it…". It asks the server first and shows the continued line
instead of the button when someone already did. The genesis carries `tab.from`; then each currency's balance comes
over as one expense ("Balance from before", `imported: "the closed tab, record #N · <check code>"`, a note with the
closed tab's id, seq and head hash), one passkey signature per currency. Who is who comes from the passkey (the fresh
tab's `m1` is the closed tab's member with the same pkh), and what to bring is worked out from the record before
each signature: every currency not yet brought over (a carried entry counts even if voided), never one twice. A
start cut short (the genesis stored, then a cancelled Face ID, a lost connection or a closed page) is finished on the
fresh tab itself: a banner "The balance from before isn't all here yet. Still to bring over: You owe Dana 5.00 USD."
with "Bring it over with my passkey", on any phone of either person that holds the closed tab. The loser of a race
gets the 409 before anything else is signed, so their browser writes no balance entry. On home a closed tab says only
"Closed on 16 Dec" (its balance lives on in the fresh one).

Not in this build: a "same Dana" hint across records, and automatic quieting. Passkey coverage reaches an ordinary
group only in its genesis or a join, with `MEMBER_GROUPS` (below); a `delegate` into a group still needs `LINK_REUSE`
and its proof.

## Groups people start (`MEMBER_GROUPS`; added Dec 2026)

The story: "Make a group for Rio Carnival with the guys. I bought plane tickets for all but Eli, he flies from
somewhere else." The assistant calls `chit_start_group {name: "Rio Carnival", with: ["Ben", "Cy", "Dana", "Eli"]}`,
which writes nothing and gives a link, and says one line: "New group Rio Carnival with Ben, Cy, Dana and Eli. One
Face ID: <link>. Say done and I'll log the flights." The person opens it; one Face ID makes the group with them as its
admin, invites the four and brings in the Claude link that asked. The page shows each person's join link. On "done",
the assistant logs the flights with `group: "Rio Carnival"`, split between the person, Ben, Cy and Dana. Nobody has
joined yet, and that is fine: an entry may name invited members (the fold has always allowed it), and they see it
when they join.

**Fold rule** (`src/core/chain.ts`; additive: every earlier log folds to the same state and fingerprints).
`genesis.invites = [{name, invite_key, pkh?}]` (`pkh`: "Added by passkey" below), optional, strict shape: 1..50 people
(`MAX_GENESIS_INVITES`), each name 1..80 and checked as any member's name, no two the same (ASCII letter case ignored,
the admin's own name included; the page also makes runs of spaces one and trims the ends before it compares), each
`invite_key` 32 bytes, none twice, none the genesis `session` key, never with `tab` (a tab invites
only its other person). The fold makes `m2`, `m3`, … in that order, invited at #1 with their keys, exactly the members
and invites that a genesis followed by one `invite` each would make, but under the one passkey signature of the
genesis. A genesis is passkey-only, so only the admin's passkey can sign it; a session key never can.

Why in the genesis: one WebAuthn assertion signs exactly one event (its challenge is the event's hash), so a genesis
followed by four `invite` events would be five Face IDs. A tab does it in one already (`tab.invite_key`); this is the
same idea for any number of people.

**Rollout and the rollback floor.** Off in code and off unless set to `on`. Off, `POST /api/groups` refuses any genesis
that carries `invites`, whoever sends it (400 "inviting people in the first entry is not switched on on this server",
nothing made, a create code stays unused), `chit_start_group` is not offered and `/api/config` has the same shape as
before. Deploy A of this build reads such a genesis with the switch off (the floor a rollback lands on); a Chit from
before this build can't read a group whose genesis invited people.

**Who may start one**: the same rule as `MEMBER_TABS`. With no `x-create-key` or `x-create-code`, the genesis passkey's
pkh must be the passkey of a joined, not removed member of some non-tab record on this server, found by folding that
record (`member_pkhs` only suggests candidates), checked again inside the creation transaction. A tab never makes
anyone eligible. Refused: 403 `not_eligible` "Only someone who is in a group on this server can start a group this
way." The key and code routes work as before and may carry `invites` too while the switch is on. The passkey is
checked by the fold before anything else is looked at, so a request with someone else's public key learns nothing.
A group started this way makes its members eligible too (Ben, once he has joined Rio Carnival, can start his own). So one
person could invite made-up names, join them with new passkeys and start more from those: the per-passkey caps don't
bound that, the server's 30 a day and 20 an hour do. An admin of a group made with the key could do the same already.

**Caps** (`GROUP_CAPS` in `src/server/limits.ts`), in SQLite (`group_starts(pkh, group_id, created_at, source_group,
source_seq)`), checked in the creation transaction over a rolling 24 h window, so they survive restarts: 3 per person
per 24 h, 20 per person in all, 30 per server per 24 h. 429 `rate_limited` with the reason in plain words ("You started
3 groups in the last 24 hours. Try again tomorrow."). Each start also counts as one of the server's 20 new groups an
hour (`GROUPS_PER_HOUR`). Tabs have their own caps; neither counts against the other. `MEMBER_GROUPS` needs no other
switch: it makes `member_pkhs` and `group_starts` itself.

**The Claude link, by passkey.** The genesis may carry the link that asked as `session`, with no reuse proof, under
the rule tabs use: the signer's passkey pkh is the link owner's passkey pkh in a record where the key is live (joined,
not removed, not revoked, not expired), and `expires` is no later than there. Anything else is refused (another
person's link: `not_authorised`; a longer expiry: `bad_time`). Only for a genesis started this way: a `delegate` into
a group still needs `LINK_REUSE` and its proof, and a keyed genesis keeps its "this link is in another group" rule.
The connector reads its groups on every call, so the new group is there at the next one, with nothing to reconnect.

**The tool.** `chit_start_group {name, with}` (1..20 people; the page takes up to 50) writes nothing and returns
`PUBLIC_ORIGIN/new#name=…&with=…&with=…&link=<the asking link's public key>`, or "Not started: …" (no people, more than
20, a name twice, "me" or the person's own name, a member id). A name that `group` would already take for one of this
link's ledgers (a group's name, or a tab's other person) is refused as `exists`: the assistant asks the person once
whether they mean that one or a new group with another name, and is never told to log there. A link that is only in
tabs is refused as `not_eligible`: only someone in a group here can start one this way, so it says to ask someone in a
group to start it. After "done", a name not found sends the assistant to `chit_group` (the
person may have renamed it on the page, or left Claude out). The
instructions get one bullet, only with the switch on: only when the person asks; only the people they name or the chat
makes plain; if unsure who is in, ask once with the likeliest names as choices; never on your own; then log what they
asked with `group` set to the new name. `chit_invite` says that a new group with people comes from
`chit_start_group`; inviting into an existing group still needs the admin's passkey on the dashboard.

**The page** (`/new#name=…&with=…&link=…`, `web/group-start.ts`; pure parts in `web/group-start-view.ts`). It can
also be opened by hand, `/new#name=Trip` with no `link=`: the same form, which may name nobody yet (people are invited
later under Members), with the person's longest-running live Claude link this phone knows ticked; bare `/new` stays the
create page for a key or a code. The name
and the people filled in, each a row that can be fixed, taken out or added ("Add someone"); "You are Ana, its admin."
(a select when this phone has passkeys of more than one person); "Claude can log here too", ticked, with the same
words as for a tab, when the asking link is one of this person's (else one line that Claude won't see it yet, and
nothing is put in quietly). One button, "Create with my passkey", and "One Face ID, with the passkey you already
have." The invite seeds are made on the phone and kept only in memory; the genesis is signed once and checked by the
fold before it is sent. A lost answer is safe: the retry sends the same signed genesis, and a 409 `duplicate` whose
stored first entry is this one counts as made. The phone notes which group it is making from which start link before
the request goes, so the same link opened again after a closed page asks the server whether that group was made
(made: "You started … already"; not: the form, with nothing left over). A sure refusal (not eligible, a cap) gives
the form back. A Claude link revoked or expired since the page read it: nothing is made, and the next tap goes without
it (a wrong phone clock is said as such, not taken for the link). Then the group's page opens, with a panel on top: "Rio Carnival is ready",
"Claude can log here now. Go back to it and say “done”.", "Send all" (one message, a line per person with their own
link; "Copy all" when the phone has no share sheet), a hint to send it only to a chat with just these people, and a
row per person with Share and Copy; a row says "Shared" or "Link copied" only once that happened (a closed share sheet
marks nothing). The seeds are never stored, so the panel is shown once; a lost link is a new one
under Members (one Face ID). The same start link opened again on that phone says "You started Rio Carnival already"
with "Open Rio Carnival" and "Start another one", never a second group by accident.

**Privacy.** As with tabs: the person's passkey public key and their Claude link's key are in both records, so anyone
who can read both can tell it is the same person. Everyone invited sees the group's name and the other names once they
open their link, as with any invite.

**Join through Claude** (same switch). Someone who already uses Chit gets a join link from a friend and pastes it into
Claude: "join me to this". `chit_join {link}` (at most 400 characters) writes nothing; it checks the link against the
record (this server, the view key compared as digests, the invite still open and this seed's; a tab's link is told to be opened as it is) and
answers with the same link plus `&link=<this connector link's public key>`, and "Join Rio Carnival as Cy. One Face ID:
<link>." It logs only whether it went, never the link. That is the price of joining this way: the whole link, view key and
invite seed, goes through Claude (it stays in that chat) and this server for that join. Opened directly, the seed stays
in the fragment and never reaches the server. The join page then joins with the passkey the person already
uses in Chit, and the join's `session` is that Claude link (its expiry as it is), one passkey signature, only when this
phone holds that link as the person's own (the records on this device say which passkey made it). The server takes
such a join (no link proof) by the rule above: the joining passkey's pkh is the link owner's pkh in a record where the
key is live, and the expiry is no later; else `not_authorised` or `bad_time`, nothing written. A stolen join link with
someone else's `link=`: the page finds no such link of theirs, and the server would refuse it. The same URL again: the
invite is used. A revoked or expired link, or its owner removed there: refused. "You're in Rio Carnival. Claude can
log here now.", then, as on the welcome, what to tell it first and "No assistant? Add an expense by hand". No passkey of theirs on the phone, or a link this phone can't confirm as theirs: the usual join (a new
passkey, a new Claude link to paste), with one plain line saying why. With the switch off the page reads `link=` as a
plain invite and the server refuses a join that carries a key held elsewhere, as before.

**Added by passkey** (same switch, with `TICK_SYNC`). When the person names someone they already share a group with on
this server, they may add that person without a join link, person by person, by choice. Fold rule (additive): a
`genesis.invites[i]` may carry `pkh` (32 bytes, not the admin's own, none twice) next to its `invite_key`. An invite
that names a passkey takes that passkey only: a `join` for that member must be signed by it (any other passkey is
`not_authorised`, with the link's proof or without), and only that passkey may leave out `invite_sig`. A link for
anyone else is a new `invite` for the seat (a re-issue names no passkey). So nobody is ever in a group without their
own passkey's signature: until they sign, they are invited, not in.

Who may be added so: a joined, not removed member of a non-tab group here in which the creator is a joined, not removed
member too; one passkey under that name across those groups (two people of one name: a link, never a guess). The page
decides from the records on the phone (`sharedOnPhone`, for the passkey that signs) and offers, under the people, one
choice per such person, off until tapped: "Ben (Patagonia): add without a link?", "Only if this is that Ben: they join
from their Chit start page. Left off, you send Ben a link like everyone else." The group they share is said, so a new
friend who shares an old one's name is not added by mistake. The tool decides the same from the server's records
(`sharedPeople`) and only says the page asks (`shared` in its data). The server checks every named pkh again before the
commit and inside the transaction (`sharedNow`): someone the creator shares no group with, someone only invited or
removed there, a tab: `not_authorised` "… can't be added without a link: you share no group with them here", nothing
made (the page says so, never as a dead Claude link, and the next tap gives everyone a link). Without `TICK_SYNC` the
server refuses a genesis that names a passkey (the person could never see it) and the tool offers nothing.

The invited person sees it without a link: `group_invites(pkh, group_id, member)` (an index rebuilt from the events at
boot; the record decides) behind `GET /api/g/:g/my-invites` (view key and a device token from `TICK_SYNC`; the token
says which passkey this device proved, as for `/my-tabs`). It lists each open invite that names that very passkey, not
one they joined as someone else, and only while the two still share a live group: the group's name, the starter as
the invited person knows them (`by`: the starter's name in a group they share, `by_group`: that group's name, never the
name the starter gave themselves in the new group), the member, and the head to sign on top of. Never the view key. Their
start page shows "Ana (Patagonia) added you to Rio Carnival", "As Ben. Until you join, you're invited, not in.", Join and
Decline. Join opens `/join/<g>#<member>&added` (no view key, no seed; the `&added` mark keeps a join link cut short a
broken link): the page takes the invite again through a record this phone proved the person's, signs the join with that
passkey (one Face ID; their longest-running Claude link in by the rule above, ticked and said first) and sends it to
`POST …/my-invites/join {group, event}` with the same proof. The server takes it only for an open invite naming that
pkh, a join for that very member whose passkey is that pkh (the fold checks again), and only then answers with the
group's view key. Asked again once that join is in (a lost answer, a reloaded page), with or without the event, it
answers the view key and head again with `already: true`, while that passkey is still the member who joined there. The
phone asks through each record it holds a proof in, one after another until one answers, and keeps the cards it had when none does. Decline: `POST …/my-invites/decline {group}` takes it off their start page on
every device (`invite_declines`); the record is untouched and the creator is not told (they see "invited" until they
cancel it). With notifications on, each of the person's devices gets one message ("Ana (Patagonia) added you to Rio
Carnival"), only a device the person's own passkey proved theirs (`push_subs.proved`; rows from before the proof rule
are null and get none), built at send time only while the invite still waits for that same passkey, wasn't declined
and the two still share a live group; it opens the start page, never the group's address. The panel after creating
lists the added people with "Added: joins from their Chit start page" and "Send a link instead": one Face ID re-issues
their invite (it then names no passkey), and their row gets Share and Copy like anyone's.

Rollback floor: a Chit from before this build can't read a group whose first entry named a passkey (it refuses it at
#1, loudly; a test folds such a record with the core of 862d5e7); with the switch off, a stored one still reads and
takes entries on this build, and no new one is made. With `MEMBER_GROUPS` or `TICK_SYNC` off, `/my-invites` and its two
POSTs answer 404, so someone added by passkey who hasn't joined yet sees no card: they join once both are on again, or
with a join link the admin makes ("New join link" under Members).

What this protects: a creator can name only passkeys of people they are in a group with (the server checks, by
folding), and only by an explicit choice per person; a stale or replaced passkey (a new phone) is never offered the
invite and can't take the seat, with or without a link; a member who left the shared group can't be named any more,
and an invite made before stops showing (start page, message) once the two share no live group; another phone sees the
invite only if it proved that very passkey. What it reveals before the join: to the invited person, the new group's
name, the starter as they know them, the name they were invited under, and the head (how many entries, and the last
one's hash); the group's view key (its entries, for good: view keys never change) only once their own signed join is
in the record. That the creator knows the person's passkey from a shared group was already visible to them. Decline is
a server-side mark, not an entry: the creator isn't told, a known limitation. Any member who may start groups can send
"X added you to …" to the people they share a group with, bounded by the start caps.

### Later: groups on different Chit servers (not built)

A passkey belongs to its website (WebAuthn binds it to the origin), so a person in groups on two Chit servers has a
passkey on each, and a connector link on each: nothing here can tell them it is the same person, and "added by
passkey" and "join through Claude" only work within one server. Ideas, none built: name the connector after its server
("Chit (chit.example)") so two can sit side by side in Claude; a combined view on the phone over the records of both
(each still checked on its own); an invite that says which server it is on, plainly, before the person taps.

## The start page's numbers (`web/stats.ts`, `web/home-stats.ts`; added Dec 2026)

Where a person stands across all their groups and tabs, at a glance. Two blocks around People and Groups, only where this device knows its person in some record:

- **On the band: where you stand across all of it.** One number in one currency, and under it what is owed to you and
  what you owe, apart. It is the sum of the open balances the rows under it show (a group's as its page opens: its main
  currency, people who settle together as one; a tab's per currency), each taken at the latest market rate the device has (offline, the one it kept). Not entry by
  entry at the rates of their days: a debt paid back would then leave a few dollars that nobody owes. Closed tabs have
  none. Money with no rate into the currency is named, never added; a record that could not be loaded is named too.
- **Under the lists: what you spent.** The person's own shares (never the group's totals), over time, by kind and by
  record, for 30 days, 12 months or all (a range is offered only when it says something else). "30 days" and "12
  months" end tomorrow when something is dated tomorrow (a friend in a later time zone, while it is still today here),
  else today; they stay 30 days and 12 months long, so the start moves a day later too. Anything dated further ahead
  is only in "All". Not spending: payments,
  entries that only moved money (a settlement or an opening balance brought in as an expense), and the balance a fresh
  tab took over from the closed one. Tap a kind or a place to see its part of each column; a column under the finger (or
  the arrow keys) is read out on top. "As a table" has the same numbers.

**Currency:** the main currency of the records with the most entries (the one shown last stays until another has more
than twice as many); the pick at the top right is remembered on the device. What
was spent goes in at an entry's own rate, else the market rate of its own day, then marked "≈" (`core/convert.ts`).

**Privacy:** worked out on the device from records it loaded and checked. The server is asked for days' market rates,
as on a group's page, and for the person's records, as when they open them.

**Drawn once.** The last numbers are kept on the device (`chit:home-stats`: per record its head hash and the day / kind
sums) and drawn with the page. Each visit checks every record of the person's again; a record with the same head and
final rates is not worked out again, and the page is redrawn only when a number changed. What was kept is drawn only for
the same passkey and member, and goes with "Not you? Unlink this phone". Rates that cannot be reached never replace a
complete number with a poorer one, nor an older record a newer one. A phone two people share shows one of them (the one
with more in their records) and names the other, and their money is not added up, as far as the page can tell them
apart. That is a guess: each group makes its own passkey, so two passkeys of one name (any letter case) count as one
person, unless some record has both as different members. Two different people of the same name who share a phone but
no record are added up as one, and nothing on the page splits them. Two names of one person are joined by a tap ("Both
are me").

## Archiving (`ARCHIVE_WRITES`; added Dec 2026)

A group that is over (the trip ended, everyone paid back) can be archived: it moves under **Archived** on everyone's
home page and out of the way of the assistant's default. Nothing is removed or locked, and it is never final: anyone
reopens it, and the first new money reopens it by itself. (A tab is closed instead, which is final.)

**Fold rules** (`src/core/chain.ts`, additive: every earlier log folds to the same state and fingerprints, and a
`State` that was never archived has no `archived` key):

- An `assumption` (a signed note) may carry `archive: "on"` (archive) or `"off"` (reopen); strict, anything else is
  `bad_shape` (a string: the record's encoding has no true/false). Any member, by passkey or by their assistant's key.
  The note's `text` says it in words ("Archived: all settled.").
- `"on"` sets `State.archived = {seq, actor, ts}`; on an archived group it fails `duplicate`. `"off"` removes it; on
  an open group it fails `bad_target`. In a tab it fails `bad_target` ("a tab is closed, not archived").
- Any `expense`, `payment`, `cash` or `void` after it removes `State.archived`: a late taxi reopens the trip by
  itself. Notes, invites, joins and seals leave it archived. Balances never move.

**Server:** `ARCHIVE_WRITES` gates writing `archive` on every route (an older server could not read such a note, so
don't roll back past this version once one exists); reading and showing it is always on. `/api/config` says
`archive: true` only while on.

**Assistant (MCP):** `chit_note` takes `archive` (true / false) only while on, and the instructions say: only when the
person asks to archive or reopen; never on its own, never suggested. `chit_group` says "Archived: 20 Dec by Ben
(note #45): the group is over. Reading and writing still work; the next expense, payment, cash or void reopens it." A write
into an archived group says in its preview "Saving this reopens Patagonia", and once saved "This reopens Patagonia"
(once, in the answer that did it). On a link in several groups, the default skips archived groups while any other is
open, and the list marks them "(archived 2026-12-20)".

**Page:**

- The suggestion, on History and Balances (not Group): when something was spent, somebody paid somebody back, and now
  nobody owes anybody (in each currency as paid, or in the main currency with every entry in it; parties as one),
  "All settled up · Is Patagonia over? Archive it: it moves under Archived on everyone's home page. Nothing is
  deleted." with **Archive** (one passkey tap) and **Not yet**. A group whose expenses merely cancel out, or one
  person's own costs, never asks: nothing needed settling. Not yet is kept on this phone at that head: it comes back
  only after something new is logged and all is square again. Reopen counts as Not yet.
- Archived: one calm line in the same place, "Archived · 20 Dec, by Ben. Everything stays readable, and a new entry
  or fix reopens it." with Reopen.
- The Group tab's Archive card: "Archive this group" any time, with a confirm that says what happens (and "Not
  everyone is square yet." when that is so); archived, since when and **Reopen with my passkey**.
- Home: each phone keeps whether a group was archived when it last drew its page (`GroupStore.archived`), and lists
  those under a quiet "Archived (n)" fold, in both home layouts.

## Ways to pay (`PAY_TO_WRITES`; added Dec 2026)

Each person may list how they take money back (a Revolut tag, an IBAN, a crypto address), so whoever owes them copies
it into their own bank or wallet app and marks the payment here. Chit moves no money, and this part reads no chain (a
lookup is `CHAIN_LOOKUP`, below): it shows what the person signed, and records how a payment went. Others' lists are read-only and show only where money is paid.

**Fold rules** (`src/core/payto.ts` holds every rule and the list of crypto pairs, in one place; `src/core/chain.ts`
and `src/core/money.ts` call it; additive: every earlier log folds to the same state and fingerprints, and a member
who never set a list has no `pay_to` key, a payment without `via` has no `via` key):

- `pay_to {ways}` replaces the actor's whole list; `[]` clears it. **Passkey-only**, and only ever the actor's own
  (there is no member field): the one thing nobody can set for someone else. Allowed in tabs.
- A way, strings only, strict keys:
  - `{kind: "revolut", handle}`: the tag without "@" or a revolut.me/ prefix, `[A-Za-z0-9._-]{3,32}`.
  - `{kind: "iban", iban, name, bic?}`: the IBAN compact and upper case, ISO 13616 (2 letters, 2 check digits, 11..30
    letters and digits) with the ISO 7064 mod-97 check (and never 00, 01 or 99 as check digits); the holder's name
    1..70 characters of clean text; a BIC of 8 or 11 `[A-Z0-9]`. No per-country length table on purpose: a fold rule
    is run by every phone, and a country the registry adds later would split older phones.
  - `{kind: "crypto", network, token, address}` for a pair in `PAY_PAIRS`: USDC on `ethereum` and `base`
    (`0x` + 40 hex, any letter case, the same address in any case; no EIP-55 check: there is no keccak in the core),
    USDC on `solana` (32..44 base58 that decode to exactly 32 bytes). A Solana address of the wrong length: "that
    address has a typo" (base58 has no checksum). Base58 is decoded by hand in `payto.ts` (no dependency;
    browser-safe). Another pair is a fold change, behind a switch like this one.
- The member gets `pay_to: {ways, seq, ts}`; `changed: true` when the member had set a list before (clearing one and
  setting another counts too, so a swap can't hide behind an empty list). The same list again: `duplicate`. Nothing
  else moves: no balance, no entry.
- A `payment` may carry `via`, how it was paid, copied from the payee's way at the moment of paying, so a later change
  of the list never rewrites what was paid where: `{kind: "revolut", to: <tag>}`, `{kind: "iban", to: <IBAN>}`,
  `{kind: "crypto", network, token, to: <address>, tx?}` (`tx`: a transaction hash, 32 bytes of hex, or a Solana
  signature, base58 of 64 bytes). Past the shape, the pair and the formats, the `via` must be **one of the payee's ways
  in force at that payment** (same kind; same network and token; the same tag, IBAN or address as the ways compare
  them: a Revolut tag and an EVM address in any letter case), else `bad_target` ("Ana doesn't list that way to be paid
  (Ana's list was last set at #12): open Pay again"): otherwise anyone could write "Ben paid Ana" to an address Ana
  never listed, and History, or a chain lookup, would take a transfer there as Ben paying Ana. A correction to the same
  payee may keep exactly the `via` of the payment it replaces, so a payment stays correctable after the list changed;
  any other `via` on a correction is checked like a new one, and it may drop the `via`. Older logs carry no `via`:
  nothing changes for them.

**Server:** `PAY_TO_WRITES` gates writing a `pay_to` and a payment's `via` on every route (an older server could not
read them: don't roll back past this version once one exists); reading and showing them is always on. `/api/config`
says `pay_to: true` only while on. No push is sent for a `pay_to`. `src/server/payto.ts` `cryptoPayments(group,
state)` lists the live payments with a crypto `via` (group, seq, from, to, amount, currency, ts, via): what the chain
lookup (`CHAIN_LOOKUP`, next section) looks for; it shows its finding through `OnChain` (`chit_history`'s line) and the
payment card's `chain` hook.

**Assistant (MCP):** no tool sets anyone's ways (and `sign` refuses a `pay_to`; the fold would too). `chit_group` has a
"Ways to pay" block, one line per member with a list, every value in full ("Ana (set 14 Dec, signed by Ana's passkey):
Revolut @ana · IBAN DE89 3704 0044 0532 0130 00 (Ana Example) · USDC on Base 0x…"), "changed 22 Dec … check with Ana
before sending" for 14 days after a change, and `ways_to_pay` in its data. `chit_balances` adds "Ana takes: Revolut,
IBAN, USDC on Base (chit_group has the details)" for each payee. Only while on: `chit_record_payment` takes `via`
(`revolut`, `iban`, `usdc-ethereum`, `usdc-base`, `usdc-solana`), `via_to` and `tx`; the server copies `to`
from the payee's list as it is now (refused in plain words when they don't take that way), never picks between two ways
of one kind ("Ana lists two IBANs: …3000 (Ana Example), …5432 (Ana E.). Which one? Pass via_to."; `via_to` is the
value or its last 4+ characters), keeps a correction's `via` exactly as signed (a new `tx` on a way no longer listed is
refused), keeps the hash out of an explorer link, and the instructions get a bullet: give the ways exactly as listed, never shortened, say they are signed by the
person's passkey, never invent one, record the payment with a neutral note ("Paid by Revolut"). `chit_history` shows
"via IBAN to DE89 …" on payment lines.

**Page:**

- The Group tab's "Ways to pay me", for the person signed in on this phone (switch on, record checked): their list,
  Remove, Add a way (Revolut, IBAN, USDC on Ethereum, USDC on Base, USDC on Solana), each checked by
  the fold's own rules before any passkey prompt, and one **Save with my passkey** for the whole list. "Everyone in the
  group sees these. Only your passkey can change them." When this device knows the person in more than one place, one
  quiet line links to the start page: "Set them for all your groups and tabs at once".
- The start page's **Ways to pay me** (a fold, `#ways`; when the server takes pay_to and this device knows the person
  somewhere; `web/ways-all.ts`, `web/pay-all.ts`): the same list, fields and checks, saved to every group and tab
  ticked there. Each is its own record, so each gets its own `pay_to`, one passkey check per place, one after the
  other; the form says so before the tap ("Saves to 2 groups and 2 tabs: your phone asks for your passkey up to 4
  times, once for each."; "up to": a place found to have the list already, or moved on, isn't asked). It starts from
  the list set most recently, an emptied one too. A place never set, or holding one of the person's own lists (that
  one, or one saved from the form since), is ticked; one with other ways is not, and says what Replace overwrites
  ("Lake weekend has others now: Revolut @ana."); one emptied on purpose stays so unless ticked by hand, also once a
  way is added (an empty list never counts as one of the person's own); one that has the list already has nothing to
  sign. A box unticked by hand stays unticked through saves and looks; one ticked by hand (or
  by Replace) holds only while the place has the ways it had then. Two of the same name show who else is in them, or
  when their last entry was ("with Ben, Cy", "last entry 6 Dec"). Left out, with why: a
  closed tab, a record that doesn't check out, one this device can't sign in (not known there, another passkey,
  removed), and one that can't be looked at now; a record this device has no one in isn't fetched. Archived groups
  take it and stay archived (a pay_to isn't money). With a way half typed there is no Save ("Add this way or cancel
  it, then save."): an emptied list is never signed by a slip. Right before each prompt: a fresh look (no prompt when
  it fails), the list there unchanged since it was drawn (else "Changed on another device meanwhile", the record's
  own line beside it), the server's head still the checked one and no other window having seen more, and this device
  still the same person there (read again, else nothing is signed; read once more right before sending, else nothing
  is sent; signing in or out elsewhere, even mid-save, starts the form again from the records, nothing typed or
  ticked kept).
  Progress stands beside each, and a screen reader hears each step. One that fails doesn't stop the others, except a
  passkey check cancelled or timed out: the ones after it aren't asked. The outcome counts each kind apart: saved,
  had them already, not confirmed (the answer lost and the record not reachable to ask), not saved, not asked. A second
  look settles a lost answer: saved only when its own entry is in the record; the same ways without it say "Has them
  now (maybe from another device)". A second tap does nothing until the records were looked at again afterwards.
- Settle up: on a row I pay (or my party does), to someone with ways, **Pay** beside Mark paid (in every view, as
  Mark paid). It opens a sheet inside the row: the payee's ways as chips; the picked one in full with Copy (IBAN: Copy
  IBAN, Copy name; Revolut: Copy and Open Revolut; crypto: the full address, "send on Base only", and the amount: USDC
  at today's market rate into USD, or "no rate here right now" with the amount owed);
  "Signed by Ana's passkey · set 14 Dec", and for 14 days after a change "Changed on 22 Dec: if you didn't expect it,
  check with Ana before sending." Its Mark paid opens the usual confirm with the note filled in ("Paid by bank
  transfer", "Paid in USDC on Base"), a Transaction link field for crypto (the hash goes into `via.tx`, and into the
  note as "· tx <hash>"), and `via`; one passkey signature. The `via` is made from the payee's list in the record being
  signed on, not the one the sheet was drawn from: if the way is gone (a newer record came in), nothing is signed and the
  sheet comes back with the list as it is now and "Ana just changed their ways to be paid. Look at them again, then
  pay."
- For 7 days after someone changed their list, everyone else sees one line on History and Balances: "Ana changed their
  payment details on 22 Dec, signed by their passkey. Check with Ana before sending money." Got it is kept on this
  phone, per change. No pay_to shows in History; a payment's card says "via USDC on Base · to 0x4b1e…a07d" (and the
  transaction, short). Member Details: "takes Revolut, IBAN · set 14 Dec".

### Later: one passkey check for all of them (not built)

Today every place costs one Face ID, because a passkey signature covers one event: its challenge is
`sha256(signingBytes(event))`. One check could cover N events: the page builds all N (each on its own record's head),
signs the challenge `sha256(canonical(["chit-batch", [h1 … hN]]))` once, where `hi` is event i's signing hash, and each
event carries the same assertion plus the list of hashes (or a Merkle path to the root). A checker then accepts event
i when its own hash is in the list and the assertion over the list's hash checks against the member's passkey.

- Fold and `scripts/verify.ts`: `checkSig` learns this second shape for passkey events (pay_to first, perhaps only),
  with the same canonical bytes in both, and test vectors shared by the two.
- Compatibility: an older page or verifier would call such an event badly signed, so the whole record would stop
  checking out there. A server switch (`BATCH_SIGS`, off by default) refuses them until every checker in use knows the
  shape; pages make them only when `/api/config` says so. Records without one fold exactly as before.
- Risks: one Face ID now writes into several records, and the passkey prompt shows none of it, so the list before the
  tap must be all there is to see. A bad page of ours (an injected script, a bad deploy) could add a place, or another
  kind of event, to the batch unseen: the fold takes the batch shape for pay_to only, which bounds that to where the
  person is paid. Each record's members see the other events' hashes (not their content, but how many places the
  person is in; a Merkle path shows less), and the same assertion in two records shows they were signed together.
  Each event stays bound to its record's head by `seq` and `prev`, so a batch can't be replayed later, and a place
  that moved on meanwhile fails alone (a new check for it).

## Payment requests (`REQUEST_WRITES`; added Dec 2026)

"I want Dana to pay": a person asks someone who owes them to settle up. The asked side hears it on their phone and from
their assistant, with the asker's ways to be paid laid out. Nothing moves by itself: the asked side still pays and
marks it, as ever.

**Fold rules** (`src/core/chain.ts`; reads in `src/core/requests.ts`; additive: every earlier log folds to the same
state and fingerprints, and `State.requests` is absent until the first request):

- A request is a **note** (`assumption`) with `request: {from, cancel?}`, like `archive` and `main_currency`: no new
  event type, so the codec and the chain are untouched. The asker is `said_by ?? actor`; `from` names one
  member of the side asked (a party in force is asked as one). Session keys may write it (it is a note). It is a note
  of its own: `request` with `together`, `main_currency` or `archive` is `bad_shape`, so no change of parties, currency
  or archive hides behind a request that only the asked side is told of.
- **No amount.** A request stands for what Settle up shows from the asked side to the asking side when it is read
  (`owedNow`: in the main currency by the views' own conversion, then any currency with no rate into it, as paid, never
  hidden; when nothing converts, each currency as paid). A fixed figure would go stale with the next expense; this one
  can't disagree with Settle up.
- One open request per pair of sides: asking again replaces it (a reminder, with the new time). `cancel: "yes"`
  withdraws it (`bad_target` when none is open). Nobody asks themselves or their own party (`bad_target`). When the
  parties change, the open ones are tidied under the new ones: the newest per pair of sides stays, and one between two
  people who now settle as one goes.
- A **new payment** (not a correction, not imported) from the asked side to the asking side answers it, whatever the
  amount: the request leaves `State.requests`. Removing either person drops it. The note stays in the log as written.

**Server:** `REQUEST_WRITES` gates writing a note with `request` on every route (an older server could not read one:
don't roll back past this version once one exists); reading and showing them is always on. `/api/config` says
`request: true` only while on. **Push:** the note goes only to the side asked, whatever they chose ("Only what changes
my balance" too): "Ana asks you to pay 30.00 EUR" / "IBAN or USDC on Base · tap for the details" (or "Ana has listed no
ways to be paid yet"); the figure is worked out at send time (`Pusher.owedOn`: `owedNow` at the market's day tables,
wired in `main.ts`; after waiting on it the record is read again), and the tap opens the page at that note. It is told
as things stand when it goes out: an ask
answered, withdrawn or replaced by then is not told, nor one when Settle up shows nothing owed by then. A withdrawal is
told too, so nobody pays what is no longer asked (not when they were asked again since), to the side it was withdrawn
from then (`sideAt`), not to someone whose party it became since. Nobody else hears of either.

**Assistant (MCP):** `chit_request_payment {from, cancel?, said_by?}` (only while on; like other writes, a clear ask saves in one call with
`confirmed: true`):
"me" is the speaker (`said_by`), as on every write; the figure is worked out on the state the write goes on (the rate
tables fetched first); the preview's token covers which request is open between which sides, so a confirm after it was
answered, withdrawn or asked again gets a new preview; it says the figure owed now, that they are told by phone and by their assistant, a hint when the asker lists no ways,
and that it replaces an earlier request; a reminder within 10 minutes of the last is refused as a double send.
`chit_group` and `chit_balances` open, for the side asked, with "ASKED TO PAY: Ana asked you to pay them back on 19 Dec
(#14). It is 30.00 EUR now (Settle up). Tell the person this first." and Ana's ways in full; for the asker, "Asked: …
30.00 EUR now. A payment from them answers it."; `requests` in their data. The instructions get two bullets: "I want
Dana to pay" means `chit_request_payment` (no amount); when the answer shows ASKED TO PAY, say it first, with the ways
one per line exactly as listed, and offer to record the payment once made. A request is not among the notes.

**Page:** Settle up, on a row someone owes me, in any view (Per person too: one button per pair of sides, naming the
whole side; never within my own party; never on a closed tab; a new ask only when that side owes mine with parties
counted together): **Ask to pay** (a confirm inside the row, one passkey
signature; "You list no ways to be paid yet" with a way to the Group tab when so); while open, **Asked · 19 Dec**, which
opens Remind (after 10 minutes) and Withdraw. Signing checks again on the latest record: the same side, the same open
request, the same two sides, something still owed; else it says why and signs nothing. The side asked gets a card on History and Balances:
"Ana asks you to pay 30.00 EUR", "What Settle up shows now · asked 19 Dec", "Ana's ways, signed by their passkey: IBAN
or USDC on Base." (the request itself may come from an assistant's session key, so the card claims no signature for
it), and **Pay**. When Settle up (Each currency, parties together) has that very figure as one row, Pay opens that
row's pay sheet (Mark paid when Ana lists no ways); so does a figure in the main currency made of several, when the view
in that currency has it as one row; when there is no such row, the card
opens Ana's ways on itself (chips, the picked one in full with Copy, as the sheet; for crypto the whole figure at
today's rate, or no single amount when a part has no rate here) and says to tell the assistant what was sent or to mark
the rows on Settle up; the panel closes once it no longer applies. The figure is redrawn when market tables arrive. A tapped notification lands
on that card. History words the note "Ana asked you to pay · payment request", with the parties as they were then
(`sideAt`: notes that set parties, less anyone removed since, as the fold has them); the
Notes leave it out.

## Payments found on chain (`CHAIN_LOOKUP`; added Dec 2026)

When a friend pays in crypto, the payee should hear about it, and their assistant should be able to hand over the
transaction link, even before the transfer is final. A payment recorded as made in crypto (a `via` with a network) is looked up on a
public node of that network; what was found shows on the payment, in the assistant's answers, and once on the payee's
phone. **Nothing found is part of any record**: nothing is signed, folded or hashed from it; the page and the assistant
say it was found by the Chit server on a public node, and link the explorer so anyone can check it themselves.

**Switch:** `CHAIN_LOOKUP` (off by default: it makes outbound calls). Off: no lookup, no table, no route
(`/api/g/:g/onchain` is 404), no `chit_check_payment`, no bullet; nothing reaches any node. `/api/config` says
`chain_lookup: true` only while on. `CHAIN_RPC_ETHEREUM`, `CHAIN_RPC_BASE`, `CHAIN_RPC_SOLANA`
name another node per network (`endpointsFromEnv`; read only with the switch on; a value that is not an http(s) URL
stops the server at start). The startup log line says `chain_lookup: on` (and which networks have their own node).
**What leaves the server:** the payee's address, the transaction hash when one was given and which blocks or
transactions to look at, to that network's node; the amount is compared on the server. No names, nothing about the group; none of it is logged.

**Engine:** `src/server/chainscan` (`checkTx`, `findTransfer`; keyless public endpoints, a request cap per search, a
timeout per request). `src/server/onchain.ts` (`ChainLookups`) decides what to look up and when, and keeps the result.

**Table** `onchain_checks` (made at boot with the switch on; an older server ignores it), one row per payment, keyed
(group, seq of the live payment; a correction is a new payment and gets its own row): network, token, to_addr, tx,
state, expected, amount, from_addr, at, confirmations, url, match, note, paid_at, created_at, found_at, checked_at,
next_at, tries, notified. Rewritten at each lookup.

**A lookup:**

- The expected amount is the payment's amount converted at **the payment day's** market rate (the server's rates
  module) into USD for USDC; a payment already in USD is taken as it is. A transfer
  counts only at that amount: `exact`, or `close` (within 3 %, said as "29.40 USDC (≈ 30.00 USDC expected)").
- With `via.tx`: that transaction (`checkTx`): `pending` (not in a block yet), `seen` (in a block, not final), `final`,
  `failed` (reverted), `not_found`, `wrong_transfer` (it moved nothing to `via.to`; its note says what it moved), or
  `wrong_amount` (it moved the token to `via.to`, but not the payment's amount: a 0.01 USDC transaction proves no
  30 USD payment; "That transaction moved 0.01 USDC to Ana's address; the payment is 30.00 USD (≈ 30.00 USDC)"). No
  market table for the payment's day: found, its `match` is `unchecked` ("the amount isn't checked: no market rate
  of …"), no chip and no push until a later lookup can compare it. A row already `final` is not looked up again, so it
  stays `unchecked`.
- Without: a search (`findTransfer`) for a transfer to `via.to` of the expected amount, from the payment's time minus
  72 h to plus 72 h (never past now); no table for that day: the row says so and waits. The payer's own listed address
  of the same pair, if any, ranks a transfer from it first (never required). The best candidate (`match`) whose
  transaction is not reserved (below) is taken. Once found, later lookups check that transaction only; if it
  disappears (a reorg), the search starts again.
- **Whose it is:** a transfer is said to be the payer's ("Ben's payment", "Found on Base") only when the payment names
  that transaction (`via.tx`, as whoever logged the payment gave it: any member may log one), or it came from one of the payer's own listed addresses of that pair (`proven`, worked out at each
  read from the list in force); otherwise it may be someone else's payment of the same amount: "a matching transfer".
- **One transfer pays one payment** (within one group): a transaction a row found (`pending`, `seen`, `final`) stays
  reserved for that row's correction chain (the payments linked by `replaces`), voided and replaced rows included. A correction may find
  its payment's transaction again; any other payment's search skips it, and a payment that names it as its `via.tx`
  gets `taken` ("That transaction is already matched to payment #12"), without asking a node.
- An error the engine raises for the question itself (a malformed hash) makes the row `failed`; a node that is slow,
  limited or down keeps the state, notes why, and is tried again on the schedule. Text a node sends (errors, notes) is
  made one line of printable characters (line breaks become spaces; control, bidi and zero-width characters go), at
  most 160, before it is stored, shown or read by the assistant.
- A payment voided or replaced since: no more lookups (its row stays as it was).

**When:** a crypto payment appended on any route (page, assistant, REST) is looked up at once, then at about +15 s,
+45 s, +2 min, +5 min, +15 min, +45 min after it was recorded, then 1.5 h, 3 h, 6 h … (at most a day apart), until 72 h
after the payment; `not_found` then stays. Found but not final (`pending`, `seen`): every minute for 30 minutes after it
was found, then every 10 minutes, until final (or 72 h). `final`, `wrong_transfer`, `wrong_amount`, `taken`, `failed`:
done. The timers are in-process; Fly stops an idle machine, so the reads look up what is due as well (`GET
/api/g/:g/onchain`, `chit_history`, `chit_group`), waiting at most ~3 s (the rest goes on after the answer), and a start
sets every timer again (a missed one runs once, then the ladder goes on from now: no burst of catch-up lookups). One
lookup at a time per network in a process; a timer and a read asking for the same row share one lookup. A read also
makes the rows of crypto payments of the last 72 h that have none (a server that got the switch later).

**Limits** (counted in the process's memory): at most 60 lookups an hour per group, 12 a minute per network (a search
is up to 30 requests, so on average this stays under the public nodes' 100 requests per 10 s; a burst can still meet
their limit, and the lookup is then tried again on the schedule), and 8 waiting per network. A
scheduled or read's lookup past one is put off until it frees (at least 15 s; the row keeps its state): nothing queues
without bound. A forced lookup (`chit_check_payment`) never asks a node about a row with its final answer (`final`,
`wrong_transfer`, `wrong_amount`, `taken`, `failed`), nor within 30 s of the row's last lookup, and past a limit it
answers from the row with "Looked too often; try again in a few minutes."

**Push:** the first time a payment's lookup finds the transfer at its amount (`pending`, `seen` or `final`, not
`unchecked`), the **payee** is told once (`notified`), on each of their devices, whichever they chose (a payment to them
moves their balance): "Ben's payment is on Base" / "128.82 USDC to your address · not final yet" (or "· final", "· not
in a block yet") when it is the payer's; else "A matching transfer is on Base" / "12.50 USDC to your address from
0x9f3a…1c12 · not final yet · check it's Ben's". It opens that payment. Not again for a correction of a payment whose
chain was told already. An outbox row of kind `chain` (push.ts; the column is added to an older push file), its words
built at send time from the row. Never for `not_found`, `wrong_transfer`, `wrong_amount`, `taken` or `failed`; never with
the switch off.

**Assistant (MCP):** payment lines in `chit_history` and `chit_group`'s last entries end with "on chain: seen on Base,
not final (2 confirmations): 128.82 USDC from 0x9f3a…1c12 · <full link>" (or "final on Base…", "pending on Base: not
in a block yet…", "looking on Base…", "not found on Base yet (looked 2 min ago)", "that transaction moved no USDC to
Ana's address: …", "that transaction moved 0.01 USDC to Ana's address; the payment is 30.00 USD (≈ 30.00 USDC)",
"that transaction is already matched to payment #12"; found only by amount and time: "on chain: a matching transfer
(not proven to be Ben's), seen on Base…"), and `on_chain` in the data (with `proven`), from the stored rows after the
read's refresh. `chit_check_payment {entry}` looks now (~20 s at most, within the limits above) and answers with the
state, amount, from, when, the full link, "It matches by amount and time but came from an address Ben hasn't listed:
… Check with Ben." when not proven, why it answered from the row ("Not looked up again: that answer is final",
"Looked up just now; a payment is looked up at most once every 30 s", "Looked too often; try again in a few minutes"),
and "Found by the server on a public node, not part of the signed record." The instructions get one bullet: "A friend
says they paid in crypto, or the person asks for the transaction: chit_check_payment gives what the server found on
chain and the link; never invent one."

**Page:** with `chain_lookup` in `/api/config`, the dashboard reads `/api/g/:g/onchain` once, then every 15 s while a
crypto payment under 2 hours old has no row or is looking, pending or seen, and only while the page is visible (and
2 s after a crypto payment arrives). A payment's row gets a chip once the transfer is found at its amount: "on Base ·
seen", "on Base ✓" (final), "pending" (none for a wrong amount, a taken transaction or an unchecked amount). Inside the
card, under "via USDC on Base · to …": "Found on Base · 128.82 USDC from 0x9f3a…1c12 · 2 confirmations, not final yet ·
View tx ↗" (the payer's), "A matching transfer on Base · 25.00 USDC from 0x0000…0b0b · …" (found by amount and time),
"Pending on Base: not in a block yet · View tx ↗", "Looking on Base…", "Not found on Base yet (looked 2 min ago)", and
in red "That transaction moved no USDC to Ana's address: <note>", "That transaction moved 0.01 USDC to Ana's address;
the payment is 30.00 USD (≈ 30.00 USDC)", "That transaction is already matched to payment #12" (each with View tx);
then one quiet line: "Found by the Chit server on a public node. View tx to check it yourself." (found by amount and
time: "… by amount and time: it may be someone else's, so check it's Ben's. …"). View tx opens the explorer in a new tab
(an `https:` link only).

**Tests:** `test/onchain.test.ts` (a fake Base node, `test/fake-base.ts`: each state, the amount at the payment day's
rate, a transaction's amount checked (exact, close, wrong, unchecked), "a matching transfer" vs the payer's, a
transaction reserved for its correction chain and the chain told once, `taken`, the limits (final and 30 s answered
from the row, the network's and the group's caps, the queue), node text cleaned, the schedule and its stop at 72 h, the
lazy refresh and its budget, a correction and a void, a start resetting the timers), `test/server.test.ts` (the route
behind the view key, the MCP lines and `chit_check_payment` with its answers from the row, the switch off with a fetch
that throws), `test/push.test.ts` (told once, worded as a match or as the payer's; not for a wrong transfer, a wrong
amount or one not found; nothing with the switch off), and e2e step u (the server against a fake JSON-RPC node over
`node:http`: Ben pays Ana in USDC on Base from the sheet; Ana's card goes "on Base · seen", then "on Base ✓", worded
"A matching transfer" since Ben listed no wallet).

## Usage counts (`STATS_KEY`; added Dec 2026)

The server counts page opens by UTC day and kind. It works out the other counts from what it stores anyway.
Without `STATS_KEY`, both `GET /api/stats` and `/stats` return 404. The page never loads. No table is made and
nothing is counted.

On a small server a day's exact count can point to one group's activity. Anyone with `STATS_KEY` sees that much.
The operator can already read the whole database.

**The key.** `STATS_KEY`, 32+ characters, not the `CREATE_KEY` (the server refuses to start with either wrong). It is
read only by `GET /api/stats` (`x-stats-key`, compared in constant time; wrong or missing: the create-code routes' 401),
so it reads counts and nothing else. The page `/stats#<key>` keeps it in the fragment: it never reaches the server's
logs, a proxy's or a Referer (the page also has `referrer-policy: no-referrer`).

**Page opens** (`src/server/usage.ts`). Kinds: `opens` (a group's or a tab's page opened, all of them together),
`showcase_opens` (the groups `STATS_SHOWCASE` names, together) and `showcase_new` (those, on a device that had no copy
of the group yet: this browser's list of groups had none). Stored in `stat_days(day, kind, n, PRIMARY KEY(day, kind))`
and nothing else: no IP, user agent, group id, member, key or time of day.

A reload counts as another open. A private window may count as “seen” within the same session. On the first visit
without a service worker the browser asks for the group's own path. The worker asks for `/` once it takes over.
The start page also reads each record from the beginning. Neither the HTML request nor a read from 0 alone tells
the server a group was opened.

When `app.ts` mounts the group's page, `GroupData.loadAll` sends `x-chit-open: new | seen` on its first
`GET /api/g/:g/events?after=0`. The server counts it only after `pageAfter` succeeds. A page opened offline tries
again when it can reach the server. Once the first page arrives, a retry after a later failure sends no header.
Later pulls, the start page, create and join pages and a wrong view key count nothing. With the key unset the
server ignores the header.

**Landing page visits** (`STATS_LANDING`, kind `landing`). The public page (`pitch/index.html`) sends one empty
`POST /api/landing` when it opens, without cookies or a referrer, and ignores the answer. It does so only on our own
site (`https://cptmikx.github.io`), so a copy of the page on another site sends nothing. The server adds one to the day's number and keeps nothing else. It counts
only a request whose `Origin` is the one set: a browser says so for any page, which leaves out copies elsewhere. A script
can claim any origin, so the number is a rough one. The route reads no body and touches no disk. It counts at most 120
visits a minute (`LANDING_PER_MINUTE`), all visitors together; past that it still answers 204. A visit writes no log line, so no file says when it came. The copy of the landing
on claude.ai can't reach another server, so it is not counted.

**Writing opens.** `Usage.opened` adds to a count in memory. The report includes waiting opens. The server writes
once a minute and at shutdown in one transaction (`Store.addStatDays`). It logs a failure once (`route: "stats"`,
the error's name only) and retries the write. Counts can then wait longer than a minute. A crash can lose any
opens still waiting.

**Worked out when read.** `Store.usageByDay` scans the whole history, so `Usage` keeps the result in memory for
five minutes or until the UTC day changes. These counts can be up to five minutes old. Opens stay live.

Groups and tabs count on the day of `groups.created_at`. A genesis with `tab` counts as a tab however it started.
For a group, `create_codes.used_group` means a code was used. A `group_starts` row means a member started it
(`MEMBER_GROUPS`). Otherwise it was the create key.

Joins and entries count on the day they were signed (`ts`). Every event counts as an entry, including the genesis.
Totals cover groups, tabs, members and entries. Members include each starter and every join. Someone in three
groups counts three times. Removed members stay counted. The report gives the last 30 days with zeros filled in,
the totals, the number of showcase groups and whether landing page visits are counted. It includes no group id, name, member id, amount or label.

**Page** (`web/usage.ts`): the app's own shell and styles, no outside request, not registered with the service worker
and never kept by it (its `PAGE` does not match `/stats`). Four tiles (groups, tabs, members, entries), then a card a
series for the last 30 days, a column a day (the start page's columns; a finger or the arrow keys read a day out):
landing page visits (with `STATS_LANDING`), the showcase groups opened (with how many were new), pages opened, groups and tabs started (the split by how under it),
joins, entries; then one line on what is counted and what never is. A wrong key shows "This key doesn't
open the counts".

**Tests:** `test/usage.test.ts` (off: 404 like any unknown path, no table; the key: refused like the create-code routes,
opens nothing else; opens on the right UTC day, the showcase line, reads that count nothing, written once, kept across a
restart; the counts worked out from seeded groups of each kind, joins and entries; the answer holds no id, name, person,
amount or label; a failing write logged once and kept; landing page visits: off without the setting, only from its
origin, no body read, the minute's cap, only that day's number changed).
