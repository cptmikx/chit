# How Chit works

This is the engineer's tour. The [README](../README.md) says how to use Chit; [DESIGN.md](DESIGN.md) is the dense
reference. This page sits in between: what happens to the bytes, why, and how it was built. Where it names a function
or a field, that name is in the code.

Contents:

1. [The idea](#1-the-idea)
2. [The cast](#2-the-cast)
3. [One entry, start to end](#3-one-entry-start-to-end)
4. [Event types](#4-event-types)
5. [The fold: from events to balances](#5-the-fold-from-events-to-balances)
6. [Trust: who can do what](#6-trust-who-can-do-what)
7. [The assistant side](#7-the-assistant-side)
8. [Storage and limits](#8-storage-and-limits)
9. [How it was built](#9-how-it-was-built)
10. [Glossary](#10-glossary)

## 1. The idea

A group of friends shares costs on a trip. Each of them talks to their own AI assistant ("taxi 12k, split three
ways, I paid"), and the assistant writes the expense through a connector link. Every write is a signed event appended
to a hash chain. Nobody stores a balance: balances are computed from the events, on the server and again on every
phone that opens the dashboard. The phone checks every signature itself, so it does not have to believe the server.

Four rules shape everything else:

- **Nothing is deleted.** Events are only appended. The `events` table is never updated or deleted from, and
  every phone that opens the dashboard keeps a full copy of the record (where the browser allows it) and can download it
  as JSON.
- **No balance without an appended record.** A balance is a pure function of the events (`balances(state)` in
  `src/core/ledger.ts`). To change who owes what, you append an event. There is no other door. (A total shown in one
  currency also uses market rates for entries that carry no rate of their own: a view, which can change once a day's
  table comes in, never a record.)
- **Everyone can update everything, in the open.** Any member can void or correct any entry, through their assistant
  or with Fix and Delete on the entry's card. A fix is a new signed event on top; the old one stays visible as
  "voided" or "replaced by #N".
- **The server is a dumb shelf.** It stores events in order and refuses ones that do not apply, using the same
  `applyEvent` the phones run. It stores no member's signing key; a connector link is one, and passes through it on each
  call (section 6). `foldLog` in `src/core/chain.ts` folds the same events from any other ordered log.

```
 assistant ──connector link (holds a signing seed)──▶ server ──▶ SQLite: events, append-only, hash-chained
 phone     ──passkey (Face ID / fingerprint) signs membership──▶ server
 phone     ◀── all events ── re-checks every signature and the chain, computes balances itself
```

## 2. The cast

**Member.** An id (`m1`, `m2`, ... in invitation order) and a name. `m1` made the group, is the admin and cannot be
removed. Names are unique among current members, compared case-insensitively over ASCII (`nameKey`), and a name may
not look like a member id. Free text in an event (names, labels, descriptions, notes, reasons) refuses control,
bidi and invisible characters and leading or trailing spaces (`BAD_TEXT_RE`).

**Passkey.** A WebAuthn credential made on the dashboard: ES256 only (P-256, `alg: -7`), `residentKey: "preferred"`,
`userVerification: "preferred"`, `attestation: "none"`. The record stores it as `{cred, spki}`; the SPKI must be the
91-byte uncompressed P-256 form. A member's identity in the group is `pkh = b64url(sha256(spki))`. The relying party
id is the server's hostname, pinned in the group's first event.

**Connector link.** `https://chit.example/mcp/<seed>`. The seed is 32 random bytes (43 base64url characters), made
by WebCrypto in the browser. It is an Ed25519 private key, and the link is the assistant's credential. Its public
key enters the record as a session grant `{key, label, expires}` inside `genesis` or `join`, or in its own
`delegate` event, always signed by the member's passkey. The dashboard grants 90 days (`SESSION_DAYS`); the fold
allows at most 400. The server keeps the public key (in the event, plus an index from key to groups). It never
stores the seed.

**Group.** 16 random bytes for the id (22 characters), a name, the origin and `rp_id`. All made in the browser and
signed into the genesis event.

**View key.** 24 random bytes in the dashboard link: `https://chit.example/g/<group>#<view key>`. The part after `#`
is not sent with the page request; the page sends it as the `x-view-key` header. The record holds only
`view_hash = b64url(sha256(view key))`; the server keeps the key itself to gate reads.

**Invite link.** `https://chit.example/join/<group>#<view key>.<member>.<invite seed>`. The admin's passkey signs an
`invite` naming the member and an `invite_key` (the public half of a fresh Ed25519 seed). The person who joins makes a
passkey and signs `chit-join:<group>:<member>:<pkh>` with the invite seed. So the admin lets in whoever holds the
invite link, and that person binds their own passkey to it. The seed stays in the link (after `#`), so the server
can't join with a passkey of its own, and it never sees which passkey will come until it does. That holds when the
person opens the link themselves. Pasted to Claude to join (`chit_join`, with `MEMBER_GROUPS`), the whole link, view
key and invite seed, goes through Claude and the server for that join: the server checks it against the record and
hands it back with the connector link named in it, and it stores and logs none of it. A server that wanted to could
keep the seed and join first, as it could keep a connector link.

**Check codes.** Two short strings that people and assistants can compare:

| code | looks like | what it is | changes when |
|---|---|---|---|
| record check code | `#6 · TYV6-NRWC` | entry number + the first 8 letters and digits of the head hash, upper-cased (`-` and `_` skipped) | every new event |
| group check code | `G·K0HI-P2GN` | the same short form of sha256 of `canonical([group, [[id, pkh or "", removed ? 1 : 0], ...]])`, members in number order | someone is invited, joins or is removed |

Two people with the same record check code almost surely have the same history up to that entry. It is a quick
check, not a proof: 8 characters of the hash can be matched on purpose with enough computing. The full head hash
(in `chit_record`, or a downloaded record) settles it. A re-issued invite (same member, same name, new key) leaves the
group check code alone.

## 3. One entry, start to end

Ana, Ben and Cy are in a group called "Patagonia". Ana tells her assistant: *"Taxi to the airport, 12,000 pesos,
split three ways, I paid."*

```
 words ──▶ tool call ──▶ build (names, currency, date, split) ──▶ checks ──▶ sign ──▶ append ──▶ reply
                                                                                         │
                                              phones fetch new events and re-verify ◀────┘
```

**1. Tool call.** The assistant calls `chit_add_expense` with what was said, amounts as decimal strings:

```json
{
  "desc": "Taxi to the airport",
  "currency": "ARS",
  "total": "12000",
  "split_equally": ["me", "Ben", "Cy"],
  "kind": "transport",
  "tz": "America/Argentina/Buenos_Aires",
  "time": "23:14",
  "confirmed": true
}
```

**2. Preview or save.** This is a clear, simple ask, so it is one call with `confirmed: true`. Without `confirmed`,
the server builds the event, runs it through `applyEvent` to be sure it would apply, and returns a preview with a
`confirm_token`: the first 16 characters of `b64url(sha256(canonical(...)))` of what the preview would write (the
body, with a time of "now" and an automatic rate's value left out, plus the group on a link in several and what a
guard looked at). Section 7 has the rules.

**3. Build.** Under the group's lock, from the latest state (`src/server/build.ts`): "me" becomes `m1`, names become
member ids, "12000" ARS becomes 1,200,000 minor units, the date is today in the given time zone, and the equal split
is apportioned (`apportionTurned`, see section 5).

**4. Guards.** The duplicate guard looks for the same expense from the same person in the last 10 minutes. A list
of warnings ("needs a look") can turn a `confirmed: true` back into a preview. Either way, nothing is written.

**5. Sign and append.** The server derives the key from the seed in the request, signs, and appends, all under the
group's lock: `applyEvent` on the cached state first, then the insert in one SQLite transaction. If the event does not
apply, nothing is written. After
the request the seed buffer is wiped (`seed.fill(0)`). The event `ts` is `max(now, head.ts)`, so time never goes
backwards in the chain.

This is the actual event, as the code produced it with Ana, Ben and Cy (keys and ids are random test values):

```json
{
  "v": 1,
  "group": "j1zBSaE6KEVDYXGTtaBkbA",
  "seq": 6,
  "prev": "hGs4pY4sAdfgQufPu5acd_AZ2WfamAKbgDTQzxNRUWk",
  "ts": "2026-12-08T23:10:00.005Z",
  "actor": "m1",
  "type": "expense",
  "body": {
    "desc": "Taxi to the airport",
    "date": "2026-12-08",
    "time": "23:14",
    "tz": "America/Argentina/Buenos_Aires",
    "kind": "transport",
    "currency": "ARS",
    "total": 1200000,
    "paid": [{ "m": "m1", "amt": 1200000 }],
    "owed": [
      { "m": "m1", "amt": 400000 },
      { "m": "m2", "amt": 400000 },
      { "m": "m3", "amt": 400000 }
    ]
  },
  "sig": {
    "alg": "ed25519",
    "key": "YoivKN-uIYJRboc7ZWcd_6SO5kf5qoUXWrK5FrHYPfg",
    "sig": "jIq74XaPVKHVeafFRGpc4i_u0wHuubi3NLg7f1mpqWgxDaQ9lzve9uFipQMI3j5_x0k0jMzD-du3FrIJhgEPCg"
  }
}
```

The envelope has exactly nine keys: `v, group, seq, prev, ts, actor, type, body, sig`. No unknown key, anywhere in
the event, is accepted.

| field | rule |
|---|---|
| `v` | always `1` |
| `group` | `[A-Za-z0-9_-]{16,32}` |
| `seq` | 1 for genesis, then exactly head + 1; at most 50,000 per group |
| `prev` | `""` for genesis, else the hash of the event before |
| `ts` | exactly the `toISOString()` form, not before the head's `ts` |
| `actor` | `m1`, `m2`, ...: a joined member who was not removed (for a `join`: the invited member joining) |
| `type`, `body` | one of 16 types, each with a strict body shape (`src/core/types.ts`) |
| `sig` | `{alg: "ed25519", key, sig}` or `{alg: "webauthn", cred, auth_data, client_data, sig}` |

**Canonical bytes.** `canonical()` in `src/core/codec.ts` is JSON with object keys sorted by UTF-16 code unit, no
whitespace, `JSON.stringify` string escaping, safe integers only (no floats, no `-0`), `undefined` properties
dropped, `null` refused, sparse arrays refused, only plain objects. Strings with lone surrogates are refused when
turned into UTF-8. One value has one encoding. Here is what Ana's link key signed, byte for byte:

```
{"actor":"m1","body":{"currency":"ARS","date":"2026-12-08","desc":"Taxi to the airport","kind":"transport","owed":[{"amt":400000,"m":"m1"},{"amt":400000,"m":"m2"},{"amt":400000,"m":"m3"}],"paid":[{"amt":1200000,"m":"m1"}],"time":"23:14","total":1200000,"tz":"America/Argentina/Buenos_Aires"},"group":"j1zBSaE6KEVDYXGTtaBkbA","prev":"hGs4pY4sAdfgQufPu5acd_AZ2WfamAKbgDTQzxNRUWk","seq":6,"ts":"2026-12-08T23:10:00.005Z","type":"expense","v":1}
```

**Hashes and signatures.**

```
signingBytes(e)      = utf8(canonical(e without sig))
ed25519 sig          = Ed25519(seed, signingBytes)
webauthn challenge   = b64url(sha256(signingBytes))
eventHash(e)         = b64url(sha256(utf8(canonical(e with sig))))
```

The hash covers the signature too, so the next event's `prev` pins this exact signed event. Base64url has no padding,
and decoding refuses non-zero trailing bits, so each byte string has one spelling. The hash of the event above is
`TyV6nrWCagwdgZNClZjFCBOH99iuO87tCjFcnWmxxWU`, which gives the record check code `#6 · TYV6-NRWC`.

```
 #1 genesis          #2 invite           #3 join             ...    #6 expense
 prev ""        ◀──  prev h(#1)     ◀──  prev h(#2)     ◀──  ...    prev h(#5)
 Ana's passkey       Ana's passkey       Ben's passkey              Ana's connector link
```

Change one byte in #2 and `h(#2)` changes, so #3's `prev` no longer matches, and so on up to the head. Anyone who
remembers one head hash can tell; a check code is its short form, a quick check.

**Ed25519 details.** Verification runs on WebCrypto, and the code adds the checks that make every verifier agree:
the public key must be canonical and not of small order, `R` must not be of small order, and `S` must be below the
group order `L`. Without these, a browser and Node could disagree on an edge-case signature, and the phone would
reject what the server accepted.

**WebAuthn details.** For a passkey-signed event (genesis, join, the dashboard's writes), the fold checks:

- `client_data` parses to `type: "webauthn.get"`, the expected challenge, the group's `origin`, and `crossOrigin`
  absent or false;
- `auth_data` is at least 37 bytes, starts with `sha256(rp_id)`, and has the user-present flag set;
- the ECDSA signature is over `auth_data || sha256(client_data)`, strict DER, and low-S only (the browser normalises
  with `lowS()` before sending);
- `sig.cred` equals the member's `passkey.cred`.

The genesis passkey signature, decoded, carries
`{"type":"webauthn.get","challenge":"KysM...","origin":"https://chit.example","crossOrigin":false}`.
The genesis origin must be `https://` (or `http://localhost`), with no path, and `rp_id` is its hostname.

**6. Reply.** The assistant gets a short text and the data. The text ends with the check codes:

```
Saved #6: Taxi to the airport · transport · 12,000.00 ARS · paid by Ana · Ana, Ben, Cy 4,000.00 each · your share 4,000.00
Record #6 · TYV6-NRWC · Group G·K0HI-P2GN
```

**7. Dashboards re-verify.** Ben's phone fetches the events (`GET /api/g/<group>/events?after=N` with `x-view-key`,
500 a page), folds them with the same `applyEvent`, and compares the server's record with its stored copy. It shows
the entry as "logged by assistant" (in its opened card) unless Ana seals it with her passkey (section 6). On Ben's
phone the new row is not ticked off yet: History shows a quiet ring on its tile, and "your share" on it, until Ben
ticks it off, privately.

## 4. Event types

"Passkey" means only a WebAuthn signature is accepted (`PASSKEY_ONLY` in `src/core/chain.ts`). "Any key" means the
member's passkey or one of their live connector links.

| type | signed by | body | what the fold does |
|---|---|---|---|
| `genesis` | passkey | `name, origin, rp_id, admin_name, passkey, view_hash, session?, main_currency?, tab?, invites?` | creates the group and `m1`, the admin; `main_currency`: the creator's choice of currency for totals; `tab: {name, invite_key, from?}` makes a tab: `m2` invited at #1, and nobody else ever; `from: {group, head}` names the closed tab it starts fresh from (the server allows one per closed tab, by one of its two people); `invites: [{name, invite_key, pkh?}]` (1..50, never with `tab`) invites `m2`, `m3`, … at #1 in that order, exactly as an `invite` each would, under the admin's one signature; `pkh` names the passkey that alone may take that seat |
| `invite` | passkey, admin only | `member, name, invite_key` | adds a not-yet-joined member; `member` must be the next id. Re-issue: same id and name, new key, the old invite is used up |
| `join` | passkey (the new one) | `member, passkey, invite_sig?, session?` | checks the invite signature; only the passkey a genesis invite names (`pkh`) may leave it out, and such an invite takes no other passkey, signature or not; the passkey must not belong to another member |
| `delegate` | passkey | `key, label, expires` | a new connector link; the key must be new to this group; label 1..80 characters; expiry after `ts`, at most 400 days ahead |
| `revoke` | any key | `key` | ends a link; by its owner or the admin (in a tab: by its owner only) |
| `remove_member` | passkey, admin only | `member` | not `m1`; revokes their links, uses up their invites, drops their device boxes, takes them out of parties |
| `expense` | any key | `desc, date, currency, total, paid, owed`, optional `items, fx, note, kind, place, time, tz, end_date, replaces, imported, said_by` | adds an entry; with `replaces`, the old one becomes "replaced by" this |
| `payment` | any key | `from, to, currency, amount, date`, optional `time, fx, note, replaces, imported, said_by, via` | adds a payment; `from` and `to` may be removed members (settling up stays possible); `via`: how it was paid (the payee's way, copied when paying; it must be on the payee's list at that payment, or be the replaced payment's own) |
| `void` | any key | `seq, reason` | marks a live entry or cash source as voided; reason 1..300 characters |
| `assumption` | any key | `text`, optional `together, said_by, main_currency, archive, request` | a signed note (1..1000 characters); `together` sets the parties, `[]` clears them; `main_currency` sets the group's main currency; `archive` archives or reopens the group; `request` asks someone to pay, or withdraws that |
| `cash` | any key | `member, currency, amount, cost_currency, cost, source, date`, optional `note, replaces, said_by` | a cash source (an ATM withdrawal with its fee); no effect on balances; a correction keeps its currency |
| `confirm` | passkey | `{}` | "my passkey agrees with everything up to here": sets the member's `confirmed_seq` to `seq - 1` |
| `box` | passkey | `key, label` | a device's X25519 key, reserved for a store that keeps records encrypted (the server does not use it); at most 16 live per member |
| `unbox` | any key | `key` | drops a device box; by its owner or the admin (in a tab: by its owner only) |
| `close` | passkey | `{}` | only in a tab, by either person (or by `m1` before `m2` joined): nothing is accepted after it, every link stops there, the record stays readable |
| `pay_to` | passkey | `ways` (0..6: Revolut tag, IBAN with holder, or a crypto address) | replaces the actor's own ways to be paid; nobody sets anyone else's (docs/DESIGN.md "Ways to pay") |

Common rules for every event after genesis: the actor exists, was not removed and has joined (a `join`'s actor is the
invited member it brings in); `seq`, `prev` and `ts`
fit the head; the event is at most 16,384 canonical characters and nested at most 16 deep.

A new expense may name only current members. A correction may keep naming a member removed since, if the entry it
replaces already named them, so an old dinner can still be fixed.

Two smaller event shapes, for reference:

```json
{ "type": "payment", "actor": "m2",
  "body": { "from": "m2", "to": "m1", "currency": "ARS", "amount": 400000, "date": "2026-12-09" } }

{ "type": "void", "actor": "m3",
  "body": { "seq": 6, "reason": "logged twice" } }
```

## 5. The fold: from events to balances

`applyEvent(state, event)` is the whole ledger. It checks one event against the state and returns the next state. The
server, every phone and `scripts/verify.ts` all run it. The state holds `members`, `sessions`,
`invites`, `entries` (expenses and payments, each with a `voided` field), `cash`, `assumptions`, `together`,
`mainCurrency` (only once a note or the genesis set one), `head` (`seq`, `hash`, `ts`), and only where they apply
`tab`, `closed`, `archived` and `requests`. There is no balance in it.

**Money is integers.** Every amount is in minor units of its currency: 2 decimals by default, 0 for currencies like
JPY, KRW, CLP and VND, 3 for BHD, IQD, JOD, KWD, LYD, OMR and TND (the lists are in `src/core/money.ts`). One amount
is at most `MAX_MINOR = 1e11`. With at most 50,000 events, any sum stays below 2^53, so JavaScript numbers are exact.
Rounding that matters is done in `BigInt`.

**Balances.** Per currency, over live entries (not voided, not replaced):

```
expense:  net[payer]  += paid amount       net[person] -= owed amount
payment:  net[from]   += amount            net[to]     -= amount
```

Every currency's net sums to zero. For the taxi: `{"ARS": {"m1": 800000, "m2": -400000, "m3": -400000}}`.
`simplify(net)` then suggests transfers, greedily: the largest debtor pays the largest creditor, ties go to the lower
member number, at most n - 1 transfers. Here: Ben pays Ana 4,000.00 and Cy pays Ana 4,000.00.

**Splits.** `apportion(total, weights)` is the largest-remainder method in `BigInt`; ties go to the lower index. 100.00
three ways is `[3334, 3333, 3333]`. When the assistant splits equally, `apportionTurned` rotates the list by the
head's `seq` first, so the extra cent lands on a different person from one entry to the next. The dashboard's own
"add" form uses plain `apportion`. Receipts use `computeShares`: each item is split equally over its `for`, then the
difference between the total and the items (tip, tax, or a discount) is spread in proportion to each person's
subtotal. A dinner with a 60.00 steak for Ana, a 30.00 pasta for Ben and a 10.00 tip comes out as Ana 66.67, Ben 33.33.

**Voids and corrections.** `void` marks an entry. An expense, payment or cash source with `replaces: N` marks entry N
as `{replaced_by: <new seq>}` and adds itself. The old entry stays in the record and in the history view. A target
must be live: you cannot void a voided entry, or replace a replaced one.

**Parties.** A note with `together: [["m2", "m3"]]` says Ben and Cy settle as one. Balances can then merge them
(`mergeNet`) under the key `"m2+m3"`. A member is in at most one party, each party has two or more current members,
and `remove_member` takes the removed person out (a party left with one member disappears).

**Main currency.** A note with `main_currency: "CLP"` says the group wants its totals in CLP from now on. It is a
choice someone in the group makes, in the open, not a guess: any member may set it, the newest note that carries one
wins, and a note without it keeps it. It moves no money; it is only the currency totals are shown in. A note without
the field hashes exactly as before, and `state.mainCurrency` stays absent until a note (or the genesis) sets one, so older records fold
to the same state and the same check codes.

The genesis can carry it too: a group is then born in its creator's currency ("Main currency: USD (chosen by Ana
when the group was created)"), signed in the same passkey prompt as the genesis itself. The create page fills the
field in from the main currency this person last chose on this device (kept in the browser, `chit:my-main-currency`;
no account on the server), and leaves it empty the first time: it never guesses from the language or region.

`mainCurrencyOf(state)` in `src/core/ledger.ts` says which currency totals use, and why. The server and the dashboard
both call it, so they cannot disagree:

```
1. a note (or the genesis) chose one                  -> that one            ("set")
2. else: the live imported entries are all in one     -> that one            ("imported")
   (an old app's export converted into one currency was the group's choice there)
3. else: the currency most live entries are in        -> that one            ("most")
   (a tie goes to the currency whose newest entry is newest)
```

Five entries imported in USD and seven logged here in ARS give USD. Imports in USD and EUR plus more ARS give ARS.

**Rates.** An entry may carry `fx`: a list of conversions it brings with it. There are three kinds. The server stores
what it is given and never makes a rate up:

| kind | how it is written | example `fx` |
|---|---|---|
| looked up | a rate and where it came from | `{"to": "USD", "rate": "0.00069", "source": "bank website", "as_of": "2026-12-08"}` |
| charged | what the card was charged; the rate is derived (20,000.00 ARS charged as 21.00 EUR) | `{"to": "EUR", "rate": "0.00105", "source": "what the bank charged", "charged": 2100}` |
| cash | priced from the payer's cash sources | `{"to": "EUR", "rate": "0.0004", "source": "cash: ATM #4", "charged": 1200, "lots": [{"seq": 4, "amt": 3000000}]}` |

`rate` is a decimal string: units of `to` for one unit of the entry's currency, at most 12 significant digits. When
`charged` is present, it is the converted total exactly, and `rate` must equal `rateFrom(charged, ...)` (12
significant digits, half to even). Otherwise `convertMinor` gives `amount × rate × 10^(exp_to − exp_from)`, rounded
half to even: 12,000.00 ARS at `"0.00069"` is 8.28 USD.

**Cash.** Ana writes a cash source: she withdrew 1,000,000.00 ARS and the bank took 400.00 EUR, fees included. Later
she pays a 30,000.00 ARS lunch "from cash". The assistant sends `fx: [{"cash_from": "auto"}]`, and the server takes
her ARS lots oldest first and prices the draw cumulatively (`drawCost`): the cost of everything drawn so far,
including this one, minus the cost of what was drawn before it. That makes a lot's draws add up exactly to its cost,
and shares the fee in proportion to use. Here the lunch costs 12.00 EUR, shown to people as "1 EUR = 2,500 ARS"
(`rateText` turns a rate below 1 around). Because pricing is cumulative, two draws of 20,000.00 ARS on a 100,000.00
ARS lot that cost 97.03 EUR come out at 19.41 and 19.40 EUR. A lot can be overdrawn: what is left goes negative, and
the server says so in its answer.

**The converted view.** `convertedView(state, "EUR")` puts every live entry in one currency, in this order:

1. already in EUR: as is;
2. the entry's own `fx` into EUR: its `charged`, else its rate;
3. a rate the caller supplies for this view only, if the result stays within `MAX_MINOR`;
4. otherwise the entry stays in its own currency under `unconverted`, and its seq goes into `missing`.

When an entry is converted, `entryNetFx` apportions the converted total over the paid side and over the owed side, each
in proportion to the original amounts, so the converted net still sums to zero. The server's tools add two more steps
(`viewIn` in `src/core/convert.ts`, which the dashboard runs too) for an entry still left out: first one hop, the
entry's recorded rate into another currency and then a view rate from there; only then the market rate of the entry's
own day straight from the entry's currency. The answer says which rates it used.

**The market-rate view: each entry at its own day's rate.** The server fetches public rate tables, one per calendar
day (the dated `fawazahmed0 currency-api` files on jsdelivr, a mirror behind it, and `open.er-api.com`'s latest
table for today until the day's file is out; each request carries only a day; `MARKET_RATES=off` turns all of it off)
and serves them at `/api/rates?day=YYYY-MM-DD`. A past day's table never changes, so once it is corroborated (below)
the server keeps it for good in its database (`rate_days`) and the phone keeps it too. An entry with no
rate of its own is shown at the table of ITS day: a dinner on 7 Dec at 7 Dec's CLP rate, a taxi today at today's,
never all at today's. Two stand-ins, both served under the day asked for: until today's file is out, the latest table
(yesterday's at the oldest) stands for today; and a day that has already begun east of UTC gets today's (UTC) table.
In `chit_balances` such entries are one line: "CLP→USD at each entry's own day's market rate
(4 entries, 7–10 Dec), view only". A day whose table is not known yet (no file, the source down, more than 20 new
days in one call, the phone offline) leaves its entries out of the total, listed with "no market rate known for <day>
yet", never at another day's rate; the next call fills in more. **A market rate never beats the entry's own rate**: an
ARS entry with its own ARS→EUR rate goes to CZK through EUR (its rate, then EUR→CZK), not at the market's ARS→CZK while that route is there; only when there is no EUR→CZK does it fall back to ARS→CZK.
The full order: a rate the entry records straight into the view currency; a rate the person gives for that answer; the
entry's own rate into another currency, then that currency's rate (given, else the market's of the entry's day); the
market rate of the entry's day. A view writes nothing. A table value that is zero, negative or not a finite
number gives no rate.

**The automatic rate** (`AUTO_RATE`, on unless set to `off`). The server never invents a rate; with nothing better, it
records the public market rate of the entry's day, labelled automatic, replaceable by a real one. A new expense or
payment in another currency than the group's main currency, sent with no rate at all, gets one ordinary `fx` item into
the main currency: `{to: "USD", rate: "0.000972999270251", source: "market rate (fawazahmed0 currency-api), 2026-12-10,
automatic"}`, from the table of the entry's own date (backdated entries too; today, or a day already begun east of
UTC, may get a stand-in, above). The source names the table's provider and the entry's day, not the day the table was
made. The answer says so: "33,000 CLP =
32.11 USD at today's market rate (automatic; say what the bank charged to replace it)", and the dashboard's card shows
"market rate, 10 Dec, automatic". What the bank charged, cash or a rate the person gives always win; a later fix with
one of those replaces it, a fix that says nothing about rates keeps it exactly (never re-priced) while the date and
currency stay, and a fix that moves the entry to another day or currency gets that day's rate afresh. No main currency yet, no table for that day (said), a currency
the table lacks, imported history (`chit_import`, and corrections of it): nothing is added. A write never waits on
the rate source: with no answer within 2.5 s the entry is saved with no rate, and the answer says so. The rate is
exact to 12 significant digits (both table values divided as decimals, no float noise). Only Chit itself writes the
"…, automatic" label (the server, or the dashboard's own form before the passkey signs): a rate an assistant sends
with a source that reads like it is refused ("that source text is reserved for the server's automatic rate"). A day's table is believed only within bounds (USD = 1, 100+ currencies, values
within [1e-9, 1e9]), and kept for good only once corroborated: no fiat currency more than 3x off a kept day a week
around it, else off the independent latest table; with neither to ask, it is used for an hour only. Up to 5 currencies
far off are left out of that day; more make the table disagree as a whole ([SELF_HOST.md](SELF_HOST.md) has the
details). A phone keeps at most 60 corroborated past days (the oldest fetched go first). The dashboard's add form, "Mark paid" and a fix on the page do the
same before the passkey signs, showing "≈ 32.11 USD at today's market rate" first. Entries saved earlier with no rate
are not changed; a person who wants them pinned says so, and `chit_amend` with `pin_rate: true` per entry records each
one's own day's rate as a normal correction (the preview lists each rate and day; one yes; imported history is
refused).

## 6. Trust: who can do what

| who | can | cannot |
|---|---|---|
| **whoever runs the server** | read every group (it holds the view keys); see connector seeds as they pass, so it could sign new entries as that link until it expires or is revoked; refuse service; hand out a dishonest `app.js` | change or drop a past event without a phone that kept its copy or the head it saw noticing (phones keep them where the browser allows it, and only an honest `app.js` checks); sign a passkey event (membership, links, confirmations); forge anything from a stolen database, which holds no seed and no passkey |
| **a leaked connector link** | write as that member: expenses, payments, voids, notes, cash, revoke | invite, remove, add a link or confirm (all passkey-only); outlive its expiry; survive a revoke from the dashboard |
| **a leaked dashboard link** | read the group | write anything: dashboard writes need a passkey |
| **a removed member** | read, if they kept the dashboard link (the view key does not rotate on the server yet) | write: their links are revoked by the removal itself |
| **a co-member** | void or correct any entry, as themselves, in the open | sign as someone else; rewrite history; invite (admin only) |

**Sealed vs logged by assistant.** The server could misuse a connector link, so the dashboard separates the two
kinds of signature. An entry is "sealed by Ana" when Ana's passkey signed it or has confirmed up to it since
(`seq <= confirmed_seq` of the member who logged it: the record's `confirm` event). Otherwise its opened card says
"logged by assistant". "Seal with your passkey", an optional extra folded away under Group › My links, signs a
`confirm` event with the passkey (and ticks History off on that phone). A forged entry made with a link
stays unsealed until its supposed author seals the record, and that covers everything logged as them before it: look
through History first. Nothing asks anyone to seal or confirm: what a person has read is
theirs. Ticks in History (`web/ticks.ts`) are never part of the record. They live on the phone and, with `TICK_SYNC`,
on the server for that person's own devices only (stored readable, so whoever runs the server could read them). Ticked is for good: a row someone voids later stays ticked, struck
through; a correction is a new row, not ticked yet. Undo takes back only its own tap,
so a tick made in another tab of the same browser in between stays.

**What the phone checks.** The dashboard (`web/groupdata.ts`) folds every event in the browser with `applyEvent`,
checks the view key against `view_hash`, and compares the new record with what it kept last time. Against its full
copy: "The server's history differs from this phone's copy", and the page shows the phone's copy. Against only the
head it saw: "History was rewritten" (a different event where the phone saw one) or "History was cut" (fewer
entries). The copy lives in IndexedDB (database `chit`, store `chains`), where the browser allows it, and downloads
as `chit-<name>-<day>.json`. On a phone's first visit there is nothing to compare against, and the check code comes from
the same server: compare the record check code with a friend's phone, or run `scripts/verify.ts --expect` with a code
from someone else (without one, a valid but shortened history passes).

**Found on chain** (`CHAIN_LOOKUP`, off unless set to `on`). When a payment says it was made in USDC, the
server looks for the transfer on a public node of that network (`src/server/onchain.ts`): by the transaction hash if
one was given, else a transfer to the payee's address of the payment's amount (at that day's market rate) within 72
hours of it. A transfer counts only at the payment's amount (within 3 %), and it is called the payer's only when the
payment names that transaction or the transfer came from an address the payer listed; otherwise it is "a matching
transfer", which may be someone else's. (Any member may log the payment, so a named transaction is that member's
word.) The payment's card then says "on Base · seen" or "on Base ✓", the assistant's history line carries the
explorer link, and the payee's phone is told once. This is the server's word, not the record's: nothing found is
signed or folded, and the card says "Found by the Chit server on a public node. View tx to check it yourself." What
leaves the server is the payee's address, the hash and which blocks to look at (the amount is compared on the server);
no names, nothing about the group (docs/DESIGN.md "Payments found on chain").

**Offline.** The service worker (`web/sw.js`) caches the page shell, never `/api` or `/mcp`. It tries the network
first and falls back to the cached shell after 2.5 seconds, and the dashboard then reads the stored copy.

**A lost answer.** When the connection drops after an entry was sent, nobody knows whether it was saved. The page keeps
that entry's hash, gets the record again before it signs anything more, and looks for it there (`web/groupdata.ts`
`send`, `landed`): found, it says "It was saved"; not found, signing again is safe, since both sit on the same place in
the chain and only one can get in. A new group's view key, and the passkey a person joins with, are noted on the phone
before they are sent, so a page closed too early loses neither.

**The checker you don't have to trust.** `app.js` comes from the server, so a dishonest server could ship a page
that lies. Two checks do not depend on it:

- `node scripts/verify.ts record.json` (or the live group, reading the view key from stdin) rebuilds the chain with
  this repo's code; `--expect "#47 · K7Q2-M9XA"` also checks a code you noted earlier;
- the assistant sees the check codes on almost every result (not on `chit_start_tab`, nor on a call refused before it
  reaches a group). The tool instructions tell it to say so if a code it saw
  earlier no longer matches, and to say so first if the group check code changed.

**Showing two people two histories** (a fork) works only until they compare record check codes.

## 7. The assistant side

The connector is an MCP server (`src/server/mcp.ts`, Streamable HTTP, stateless: a fresh server object per
request). It finds every group where the seed's public key is a live session (`activeSession`) and acts for that
member, "me".

| tool | does |
|---|---|
| `chit_group` | members, me, notes, parties, kinds in use, cash sources, default currency, main currency, last 5 entries, membership log, dashboard link |
| `chit_add_expense` | an expense: equal, weighted (`"2:1"`), by receipt items, or exact amounts; optional rate, date, place, kind |
| `chit_record_payment` | a payment between two people |
| `chit_cash` | a cash source (amount, what it cost, source) |
| `chit_void` | voids an entry by number, or `"last"` |
| `chit_balances` | one currency by default (the main currency), each currency on request; parties; suggested transfers |
| `chit_history` | entries, with filters (kind, place, dates) and paging |
| `chit_record` | the raw signed events, up to 200 a page, for checking with code |
| `chit_note` | a signed note, the parties (`together`), the main currency (`main_currency`), and archiving or reopening the group (`archive`, only with `ARCHIVE_WRITES`) |
| `chit_invite` | writes nothing: membership needs the admin's passkey, so it says how to invite on the dashboard |
| `chit_start_group` | writes nothing: a link for the person to start a new group with the people they name, one Face ID (only with `MEMBER_GROUPS`) |
| `chit_join` | writes nothing: the friend's join link the person pasted (at most 400 characters), made to bring this connector link in with the join, one Face ID with their own passkey (only with `MEMBER_GROUPS`); the link, invite seed included, passes through Claude and the server |
| `chit_import` | up to 500 entries from another app, all or nothing; best from its export file (Splitwise: the group's settings › Export as spreadsheet) |
| `chit_amend` | up to 100 corrections in one preview, written together |
| `chit_start_tab` | a link to start a tab with one friend (only with `TAB_WRITES` and `MEMBER_TABS`) |
| `chit_request_payment` | asks someone to pay you back, or withdraws that (only with `REQUEST_WRITES`) |
| `chit_check_payment` | looks a USDC payment up on its network now (only with `CHAIN_LOOKUP`) |

**One call, or a preview.** The server sends the assistant instructions with the tools. The core of them: write only
what the person asked, one entry per thing they said, and never reorganise, merge, void or re-split on your own. A
clear, simple ask is a single call with `confirmed: true`. When the assistant had to guess something that changes who
owes what, it calls without `confirmed`, shows the preview, and on a "yes" repeats the call with `confirmed: true` and
the preview's `confirm_token`. A "now" time is left out of the token, so a minute passing does not invalidate it.

On a confirmed call, the server rebuilds the entry under the group lock from the latest state. If a token was sent and
the rebuilt preview hashes differently, the answer is "something changed since the preview", with the new preview.
`chit_import` and `chit_amend` always need the token.

**Double sends.** Assistants retry. Within 10 minutes, the same expense or payment from the same person answers
"Already saved as #N" with status `already_saved`. That is a success, not an error, and nothing is written. For an
expense the match (`matchKey` in `build.ts`) is: description (case-folded), date, currency, total, who paid how
much, who owes (ids only), the kinds of rate (not their values) and what it corrects. Then `sameShares`: each
person's share may differ by at most one minor unit, but the amounts as a whole must be the same. A payment matches on
from, to, currency, amount, date, rate kinds and what it corrects. Note, time, category and place are ignored. Notes and cash sources have their own
guards. `allow_duplicate: true` writes a real second one.

**"Needs a look".** Some guesses are too important to write silently. Then even a `confirmed: true` without a token
comes back as "Not saved: needs a look (...)" plus the preview. Examples from the code:

- the currency was taken from the group default while the group uses several;
- a relative day ("yesterday") was counted in UTC because no time zone was known;
- a correction changes the total, but no total was given;
- a cash draw goes past what the lots have left, or takes someone else's cash;
- `chit_void "last"` on an entry over a day old, on a correction, or when the newest entry is already voided;
- the group was assumed (a link in several groups, no group named, no tabs about; see "One link in several groups").

**Defaults.** Currency: the one of the newest live expense in the group, not counting imports, else the group's chosen
main currency. With neither, the call is refused and asks for one. Dates: today, yesterday, the day before yesterday, tomorrow and weekday names, in
English, Slovak and Spanish ("ayer", "včera"), counted in the given time zone, else the group's last one, else UTC. A
date with no year takes this year, or last year if it would land more than 60 days ahead. Text the server cannot read
as a date goes into the note rather than being lost.

**Corrections send only what changes.** `replaces: 6` with just a new date keeps everything else, also where imported
history came from (`imported`), as a fix on the dashboard does. The total is kept
too, also under new items or a new split. A split that Chit's equal split wrote is split equally again for a new
total; any other split needs to be said. A looked-up rate is kept while the currency stays the same (an automatic one
also while the date does). A charged or cash rate is kept only while the
same people paid the same amounts, since otherwise it would be someone else's bank rate.

**Categories.** The tool instructions tell the assistant to always set `kind`, from a fixed list: food, groceries,
stay, transport, flight, activities, sport, health, shopping, fees, other (`src/core/kinds.ts`), and never to ask the
person. The list is a shared vocabulary, not a rule of the ledger: `kind` is optional, and the record takes any text
of 1..60 characters. The dashboard maps
the kind to an icon (`KIND_ICON` in `web/render.ts`). For an entry with no standard kind, it looks for words in the
kind and the description instead.

**Two people, one assistant account.** Ben and Cy share one assistant subscription, so they share Ben's connector
link. Entries can carry `said_by: "m3"`: signed with Ben's link, said by Cy. The fold allows it only if `said_by` is a
current member who is not the actor. `said_by: "me"` means the link's owner and stores no label. The dashboard shows
"added by Ben for Cy". A correction that leaves `said_by` out keeps the old label when the same member corrects it
(through any of their links); from another member's link it carries none. If that correction also says "me"
somewhere and Ben and Cy do not settle as one party, the server does not guess who is typing: the call comes back as
a preview.

**One link in several groups.** Ana may be in "Patagonia" and "Ski week" and want one connector link for both. On the
dashboard of "Ski week" she pastes the link. The page asks the server what the link is (`POST /api/link-info`, the
seed as a Bearer token; it answers only `label` and `expires`), then makes a proof with the seed:

```
link_proof = Ed25519(seed, utf8(canonical(["chit-link-reuse/v2", key, group, actor, ts])))
```

That proof goes with a passkey-signed `delegate` event for the same key. The server accepts it only if the proof
fits exactly this group, member and moment, the event time is within the 10-minute clock window, the link still works
in a group where it already lives, and its new expiry is no later than its latest expiry there. The proof is made for
one delegate and never stored, so it cannot be replayed into another group, by another member or later. The phone
wipes the seed afterwards.

With the link in several groups, each tool takes a `group` argument and each result names the group (not
`chit_start_tab`, `chit_start_group` and `chit_join`, which only give a link to open). Where tabs are
about (`TAB_WRITES` on, or a tab among the link's ledgers), a write that names no group is refused and nothing is
written. Otherwise it goes to the default (the group with this link's newest entry, else the one it was first added
to), and comes back as a preview ("group assumed").

**The main currency, as the assistant sees it.** `chit_group` has one line for it: "Main currency: CLP (set by Ana,
10 Dec, note #12)", "Main currency: USD (chosen by Ana when the group was created)", or, while nobody chose one, "Main currency: not set (totals use USD, the currency your imported
history is in; say which currency you want to make it a choice)" (or "the currency most entries are in").
`chit_balances` with no currency asked for answers in it: everything converted at each entry's own rate, the market
rate of the entry's own day only where an entry has none, as a view. It also converts when only one currency is still open but the
main currency is another (the group chose another, or the imported history is in another and settled). If nothing at all converts into the main currency, it lists each currency as paid instead of an empty
total. It says "That is everything, in one currency" only when every entry converted; any entry left out is listed by
number, also one whose currency nets to zero (it moves no balance, but it is not in the total), and each currency as
paid follows. The instructions say: the main currency is the group's choice; save it with `chit_note main_currency` when the
person says which currency they want totals in from now on; never set or change it on your own. A `chit_import`
preview with every entry in one currency, while none is chosen, adds one line: "All of this is in USD. To keep totals
in USD from now on, the person can say so (chit_note main_currency)." Nothing is set by itself. On the dashboard, the
Group tab shows the same row with Choose / Change; saving signs the note "Main currency: CLP" with the passkey, and
"Show in" and the header's big number follow it (a person's own tap on a "Show in" chip still wins on their page).

**Rollout switches.** Eleven settings, all off unless set to `on`; [SELF_HOST.md](SELF_HOST.md) lists them. Three as examples. With `SAID_BY_WRITES` off, the tools do not mention `said_by`, and the passkey route refuses
an entry that carries it, so an older server version, which could not read such an entry, never meets one after a
rollback. With `LINK_REUSE` off, no link is added to a second group; links already in several keep working there,
and a tab may still take its own person's link (with `TAB_WRITES`), as may a group the person starts or joins through
Claude (with `MEMBER_GROUPS`).
With `MAIN_CURRENCY_WRITES` off, `chit_note` has no `main_currency`, the passkey route refuses a note that carries it,
`POST /api/groups` refuses a genesis that carries it, and the dashboard and the create page hide their fields; a main currency a note already set is still read and followed everywhere.
`GET /api/config` tells the dashboard which are on.

**Tabs** (`TAB_WRITES`, `MEMBER_TABS`, both off unless set to `on`): a record for exactly two people, closed for good
with a passkey-only `close`. With both off a stored tab still reads and takes entries; only starting one and closing
one are refused. Details, caps and the link rules: `docs/DESIGN.md`, "Tabs".

**Groups people start** (`MEMBER_GROUPS`, off unless set to `on`): "Make a group for Rio Carnival with Ben, Cy, Dana
and Eli" gives a link (`chit_start_group`); one Face ID, with the passkey the person already uses in a group here, makes
the group, invites the four and brings in the Claude link that asked, so the assistant can log in it at once, before
anyone joins. Someone the person already shares a group with (and `TICK_SYNC` on) can be added with no link, if the
person ticks that for them: the first entry names their passkey, the invite waits on their start page, only that
passkey's own signature joins them, and the group's view key reaches them only with that join. With it
off, a stored one still reads and takes entries; only starting one is refused. Details: `docs/DESIGN.md`, "Groups
people start".

## 8. Storage and limits

One Node process (24.2+), one SQLite file for the records (`node:sqlite`, WAL, `synchronous=FULL`, foreign keys on).

```sql
groups         (id PRIMARY KEY, view_key, created_at)
events         (group_id REFERENCES groups, seq, hash, json, PRIMARY KEY (group_id, seq))
sessions       (key PRIMARY KEY, group_id)          -- the group a key was first added to
session_groups (key, group_id, PRIMARY KEY (key, group_id))
create_codes   (code_hash PRIMARY KEY, label, created_at, used_at, used_group)
```

Switches add their own tables (`MEMBER_TABS`, `MEMBER_GROUPS`, `CHAIN_LOOKUP`, and `STATS_KEY`'s `stat_days`), market
rates are kept in `rate_days`, and ticks and notifications each have their own file beside this one. Events are inserted
and never touched again: the only `UPDATE`s in this file mark a create code as used and add to a day's usage count, the
only `DELETE` drops a day's rates that turned out wrong (and `onchain_checks` keeps only the newest finding per
payment). An append runs
under a per-group lock: `applyEvent` on the cached state first, then the insert in one SQLite transaction. Imports and amends
write all their events or none. At boot the session index is rebuilt from the events. If a stored event no longer
verifies (someone edited the database), the group is marked broken: reads are still served so the phones can show
what happened, and every write is refused (`409 broken`).

HTTP routes:

| route | auth | does |
|---|---|---|
| `GET /health` | none | `{ok: true}` |
| `POST /api/groups` | `x-create-key` or `x-create-code`; neither for a tab with `MEMBER_TABS`, nor for an ordinary group with `MEMBER_GROUPS` (its passkey must be in a group here) | `{event: genesis, view_key}`, optional `once` (a tab: refused if this person has an open tab with a friend of that name) and `link` (TICK_SYNC: this device's token comes back as `device`); checks origin, `view_hash`, a fresh `ts`, the id format |
| `POST/GET /api/create-codes` | `x-create-key` | make or list single-use codes for friends to start a group |
| `GET /api/g/<group>/events?after=N` | `x-view-key` | `{events, head, more}`, 500 or about 1 MB a page |
| `POST /api/g/<group>/events` | `x-view-key` | one passkey-signed event (`link_proof` for link reuse); connector-signed events must go through the connector |
| `GET /api/rates`, `GET /api/rates?day=YYYY-MM-DD`, `GET /api/config` | none | the latest market table, or that day's (or 404); the feature switches, `auto_rate` and `market` |
| `POST /api/link-info` | Bearer seed | `{label, expires}` of a link, only with `LINK_REUSE` |
| `/api/g/<group>/push`, `/ticks`, `/my-tabs`, `/my-invites`, `/onchain`, `/continued` | `x-view-key` (ticks, my-tabs and my-invites: a device token too; a new device for notifications: the person's own proof) | notifications, synced ticks, a person's tabs, the groups that added a person by their passkey (`MEMBER_GROUPS` with `TICK_SYNC`), payments found on chain, a closed tab started fresh ([DESIGN.md](DESIGN.md)) |
| `/mcp/<seed>` or `/mcp` + Bearer | the seed | the connector |
| `GET /api/stats`, the page `/stats#<key>` | `x-stats-key` | only with `STATS_KEY` (else 404): live opens for the last 30 days. Other counts and totals can be up to five minutes old. |
| `POST /api/landing` | none (the landing page's `Origin`) | only with `STATS_KEY` and `STATS_LANDING` (else 404): one more landing page visit today |

Secrets are compared as `sha256` digests with `timingSafeEqual`. Logs carry a route name, status and timing, never a
path, key or body. With `STATS_KEY` set, the server also counts page opens per day: no IP, no device, no group except
the showcase ones (`src/server/usage.ts`); with `STATS_LANDING`, landing page visits too, one number a day. On a small server a day's exact count can show anyone with `STATS_KEY`
that one group was active. The operator can already read the whole database. Every response of the app carries a Content-Security-Policy header (the few
refusals the listener sends before the app, such as 405, 400 or 413, carry only the basic headers).

Limits (`src/server/limits.ts`, `src/core/chain.ts`, `src/core/money.ts`):

| what | limit |
|---|---|
| one event | 16,384 canonical characters, nested 16 deep |
| one group | 50,000 events in the fold; this server stops at 49,900 or 32 MB, one member at half of either |
| connector links | 10 working ones per member and group |
| one amount | 1e11 minor units |
| one expense | 100 items, 50 payers or sharers, 8 rates, 16 cash lots per rate; through the connector 60 items, 30 sharers, 20 payers |
| text | description 1..200, note up to 1000, kind 1..60, place 1..120, rate source 1..120 |
| request body | 64 KB REST, 512 KB MCP, 60 s to arrive |
| connector writes | 120 per hour, per group and member |
| imports | 500 entries each, 3 per hour, per group and member |
| amends | 100 changes each, 5 per hour, per group and member |
| import and amend calls | 40 per hour, per group and member, previews included |
| one MCP request | 10 messages, about 1 MB of answers; 4 at once per person |
| passkey writes | 60 per hour, per group and member |
| new groups | 20 per hour, server-wide |
| groups a person starts (`MEMBER_GROUPS`) | 3 in any 24 hours and 20 in all per passkey, 30 in any 24 hours on the server |
| clock skew | 10 minutes for a passkey event or a genesis |

**Who can start a group.** The server owner holds `CREATE_KEY` (32+ characters). They can make create codes: 24
random bytes, handed out as a link `https://chit.example/new#code=...`, stored only as a hash, good for one group.
With `MEMBER_GROUPS` on, anyone who is in a group on the server can also start one with that group's passkey, within
the caps above.

## 9. How it was built

Chit was built in a few days with AI coding agents, with a person setting the rules in section 1 and making the
calls. One habit ran through it: changes touching money, signing or the fold were reviewed by a second model, usually
from a different model family, and the larger ones before they went live. The test files still carry the reviews'
marks: "review fixes", "review 1" to "review 9", "re-check 1", "review A" to "review H". Four of the stories behind
them:

**Membership became passkey-only.** Early on, an assistant could create an invite. The server then generated the
invite seed, which means the server could have joined first. Now `invite` and `remove_member` are passkey-only in
the fold, `chit_invite` writes nothing and points to the dashboard, and invite seeds are only made on the phone. Test:
"membership is passkey-only: invite and remove_member signed by a session key are refused".

**The link-reuse proof became bound and disposable.** The first version of "use my existing link here too" signed
`chit-link-reuse:<key>`, which is bound to nothing, and a phone kept it. Anyone who got hold of it could put the link
into another group. The proof now signs `["chit-link-reuse/v2", key, group, actor, ts]`, is made for one delegate,
and is never stored. Phones strip a proof an earlier build had saved. The test tries the old proof, one for another
group, member and moment, one replayed 20 minutes later, and one that would stretch the link's lifetime. All are
refused.

**The double-send key stopped depending on state.** The review found two things that change between a send and its
retry: the extra cent of an equal split turns with the head, and a cash draw is priced by what was drawn before it.
So the same lunch, sent twice, could differ by a cent and slip past the guard. The key now compares the kinds of rate
rather than their values, sorted (the order rates are listed in means nothing), and `sameShares` allows each share
to move by one minor unit while the amounts as a whole stay the same. Tests: "review 2: a double send is caught when
the leftover cent turned or the cash was priced again", "re-check 2: the double-send guard does not depend on the
order of the rates".

**A switch became a real write gate.** `said_by` came in behind `SAID_BY_WRITES`. A server rolled back to an older
version cannot read an entry that carries `said_by`, so hiding the field from the tools is not enough: with the
switch off, no route may write one. The passkey route now refuses such entries too ("review C"), which keeps a
rollback safe.

Smaller ones from the reviews: only the uncompressed P-256 SPKI is accepted, because a re-encoded key would get
a new `pkh` and dodge "this passkey already belongs to a member"; high-S ECDSA signatures are refused, so one
signature has one form; invisible and bidi characters are refused in names and notes; a cash correction must keep
its currency; a fix that re-sends receipt items without a total keeps the old total (and its tip), and asks first
if the new items add up to something else.

**Tests.** The files under `test/` run with `npm test` (Node's built-in runner; nothing leaves the computer: they
start servers on localhost, and calls to anyone else are faked). `test/helpers.ts` builds groups with software passkeys that produce real WebAuthn signatures.
`scripts/e2e.ts` (`npm run e2e`) drives the real server and headless Chrome over the DevTools protocol, with a
virtual authenticator per person (`WebAuthn.addVirtualAuthenticator`) and the MCP SDK client on the connector links
the pages hand out. It walks through creating a group, inviting, joining, writing through the connector,
ticking History off (private, not in the record), sealing, making and revoking a link, going offline, adding and marking paid by hand, a create code, a second group
with link reuse, `said_by`, choosing the main currency on the Group tab, archiving, ways to pay, a payment found on
chain (a fake node), asking to pay, removing a member, and a tamper: it changes one amount in the stored JSON,
restarts, and checks that phones show a red banner and the server refuses writes. Then a second server with market
rates from a faked source, and a third with tabs (`scripts/e2e-tabs.ts`). `npm run e2e` then runs
`scripts/e2e-push.ts`: phone notifications through a fake push service on localhost.

**Still untested:**

- real phone passkey providers: tests use software keys and Chrome's virtual authenticator;
- a real assistant following the instructions: tests call the tools directly with the MCP SDK client;
- real push services, public chain nodes and rate sources: tests use fakes in their place.

## 10. Glossary

| word | meaning |
|---|---|
| actor | the member an event is from (`m1`, `m2`, ...) |
| canonical | the one JSON encoding of a value that gets signed and hashed |
| check code | short form of a hash for people: record (`#6 · TYV6-NRWC`) or group (`G·K0HI-P2GN`) |
| confirm | a passkey event that marks everything before it as stood behind by that member; the dashboard calls it sealing |
| connector link | `/mcp/<seed>`: the assistant's signing credential for one member |
| delegate | the passkey event that adds a connector link |
| entry | an expense or a payment |
| fold | applying events one by one to get the state (`applyEvent`) |
| fx | conversions an entry carries: looked up, charged, or cash |
| head | the newest event: its `seq`, `hash`, `ts` |
| lot | a cash source (`cash` event) that later expenses draw on |
| main currency | the currency the group's totals are shown in: a note's or the creator's choice, else `mainCurrencyOf`'s fallback |
| minor units | integer amounts: cents, or whole yen |
| needs a look | a confirmed call sent back as a preview because the server guessed something that matters |
| party | members who settle as one (`together`) |
| passkey | the WebAuthn key on a member's phone; their identity in the group |
| pkh | `b64url(sha256(spki))` of a passkey |
| said_by | who said an entry, when two people share one assistant account |
| session | a connector link's public key, label and expiry, as the record knows it |
| ticked off | a History row the person marked as seen on their own phone; private, not in the record |
| view key | the secret after `#` in the dashboard link; read access |
| void | an event that cancels an entry or cash source, with a reason |
