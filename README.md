<p align="center">
  <img src="brand/icon.svg" width="72" alt="Chit logo: a paper slip on cobalt">
</p>

<h1 align="center">Chit</h1>

<p align="center">
  <b>The bill splitter for AI agents. Split with the context yours already has.</b><br>
  Every entry is signed, nothing is ever deleted, and every phone checks the math itself.<br>
  <a href="https://cptmikx.github.io/chit/">See it in a minute →</a>
</p>

<p align="center">
  <img src="docs/screens/chat.png" width="320" alt="Talking to Claude, drawn: a receipt and a voice note, two questions answered with a tap each, then the dinner saved as entry 12 and signed">
</p>

**Say what you paid, by voice or text, or send a photo.** Claude asks only what the receipt can't tell it, you tap an
answer, and the entry is saved and signed. You can add things by hand too, on the group's page. Then ask anything:
*who owes what?* · *simplify debts* · *I paid Ben 50 USD*.

<p align="center">
  <img src="docs/screens/dashboard-light.png" width="240" alt="A group's page: who owes whom, checked on this phone, and the history">
  &nbsp;
  <img src="docs/screens/home.png" width="240" alt="The start page: every group and tab, and where you stand across them">
</p>

> **Early days.** Chit is in early development. It works, and we use it every day, but expect rough edges. Something
> odd, missing or wrong? [Open an issue](https://github.com/cptmikx/chit/issues). Pull requests are very welcome.

## What it is

Chit is a shared expense ledger for a group of friends. Instead of filling in forms, each person connects their own
assistant to the group and says what happened, the way they would tell a friend. The assistant writes the entry
through an [MCP](https://modelcontextprotocol.io) connector, and everyone sees the same balances on a phone
dashboard (which also has a plain add form, for anyone without an assistant).

Four rules shape everything:

1. **Nothing is deleted.** Entries are only appended, and each phone that opens the dashboard keeps a full copy for
   itself (where the browser allows it).
2. **No balance without a record.** Balances are computed from the entries, on the server and again on each phone.
   To change who owes what, you append an entry. There is no other door.
3. **Everyone can fix everything, in the open.** Any member can correct or delete any entry, by telling their
   assistant or with Fix and Delete on the entry's card. The fix is a new signed entry; the old one stays visible,
   struck through.
4. **The server is a dumb shelf.** It keeps entries in order and stores no member's signing key. Your connector link is
   one, and passes through the server each time your assistant uses it (see [Status](#status)).

Messy trips are the point: cash from an ATM priced at what it really cost (fees included), a card charge taken at
the bank's own rate, two people who share their money counted as one, someone who joined late added to the right
nights. Amounts are exact, in whole cents (or the currency's own smallest unit). An exchange rate is what the bank
charged, what the cash cost, or that day's public market rate, marked automatic (until today's table is out, the newest
one stands in). **It is never made up.**

Also in the box:

- **With one friend, no group.** A private tab for two: who paid, split evenly or one owes it all. On a new phone, open
  one of your groups there and tap "This is me" if it asks; then "Find my tabs" on the start page brings them over (or
  they come by themselves once that phone has linked itself with the passkey those tabs were started with). The server
  needs `TAB_WRITES`, `MEMBER_TABS` and `TICK_SYNC` for that.
- **A new group from the chat.** "Make a group for the ski trip with Ben and Cy": your assistant gives you a link, one
  Face ID makes the group and invites them, and it can log there at once, before anyone has joined. Friends you already
  share a group with can skip the link, if you say so for each: it waits on their Chit start page.
- **Notifications, if you want them.** One short message when someone changes your balance or asks you to pay (or for
  everything new, your choice), sent by your server through your phone's push service, encrypted for that phone. Off
  until you tap "Notify me" (a phone the server doesn't know as yours asks for your passkey once); your other groups
  then follow on a phone it knows, and each can be turned off.
- **Tick off what you've seen.** A private mark in History, the same on each of your devices. The others in the
  group never see it. With tick sync on, the server keeps it, outside the record, so whoever runs the server could.
- **Ways to pay, and asking for it.** List your Revolut tag, IBAN or USDC address, signed by your passkey, in one group
  or from the start page in all of them at once (one passkey check for each). "Ask to pay"
  tells the person who owes you, with your details ready to copy. Chit never moves money itself, and "paid" means someone
  said so.
- **Where you stand, across everything.** The start page adds up all your groups and tabs this phone knows, worked out
  on your phone.
- **Archive a trip that is over.** It moves out of the way; the next expense brings it back.

## How it works, in 60 seconds

```
 assistant ──connector link (holds a signing key)──▶ server ──▶ SQLite: events, append-only, hash-chained
 phone     ──passkey (Face ID / fingerprint) signs membership──▶ server
 phone     ◀── all events ── re-checks every signature and the chain, computes balances itself
```

- **Your identity is a passkey** on your phone. Who is in the group changes only by passkey, so a connector link alone
  can't add or swap a member. The one exception: a join link you paste to your assistant to join passes through the
  server, invite seed included, so whoever runs it could join with it first. Open the link yourself to avoid that.
- **Your assistant gets a connector link** that your passkey grants (90 days, revocable). Each write is an event
  signed with that link's key and chained to the one before by its hash.
- **Balances are a pure function of the events**, in whole minor units per currency. The record
  holds no balance.
- **Two check codes** are a short form of it all (`#47 · K7Q2-M9XA` for the record, `G·A1B2-C3D4` for the membership).
  Same code on two phones: a quick sign of the same history (8 characters of the hash; `scripts/verify.ts` checks the
  whole chain). Your assistant gets them with its answers and is told to warn you if one it saw earlier changes.
- **Each phone checks every signature** and warns when a history it has seen before changes. On a first visit it has
  nothing to compare against: compare the record check code with a friend's phone, or run `scripts/verify.ts` with
  `--expect` and a code you got from someone else (a valid but shortened history passes a check without one).
- **Verify without trusting the server:** `node scripts/verify.ts record.json` rebuilds the chain with this repo's
  code from a record downloaded on the dashboard.

The full tour, with a worked event, byte for byte: [docs/HOW_IT_WORKS.md](docs/HOW_IT_WORKS.md).

## Run it locally

Needs Node 24.2 or newer (it runs the TypeScript directly) and a recent browser, which checks every signature and keeps
the passkey: Chrome 137+, Safari 17+ (iOS 17+ on an iPhone) or Firefox 129+, with Touch ID, Windows Hello, a phone or a
password manager to keep the passkey in.

```sh
git clone https://github.com/cptmikx/chit.git && cd chit
npm ci
npm run build:web

install -m 600 .env.example .env                          # the features, switched on; only you can read it
echo "CREATE_KEY=$(openssl rand -hex 32)" >> .env         # whoever has this key can create groups
echo "create link: http://localhost:8080/new#$(sed -n 's/^CREATE_KEY=//p' .env)"
npm start                                                 # http://localhost:8080, data in ./data/chit.sqlite
```

`curl http://localhost:8080/health` answers `{"ok":true}`. Port 8080 taken? Add `PORT=8090` to `.env` and use that number
in the addresses here.

**Create your first group:** open the create link in Chrome or Safari on the same computer (use `localhost`, not
`127.0.0.1`: passkeys are tied to the address). Name the group and yourself; your computer asks twice for Touch ID,
Windows Hello or your phone: once to make the passkey, once to sign.

This is for trying it out: a friend's phone can't open `localhost`, and a group can't move to another address later. For
a real group, put the server on its HTTPS address first ([Self-host](#self-host)), then invite people from the dashboard.

**Or look at a filled sample group first** (made-up people, software passkeys). In a second terminal:

```sh
sed -n 's/^CREATE_KEY=//p' .env | node scripts/sample-group.ts http://localhost:8080
```

It prints a dashboard link. All settings (`PORT`, `DB_PATH`, `PUBLIC_ORIGIN`, ...) are listed in
[docs/SELF_HOST.md](docs/SELF_HOST.md).

## Connect your assistant

Joining or creating a group ends on a page with **your connector link** (`https://<server>/mcp/<secret>`). It is
your key: anyone with it can add entries as you. Lost or leaked? Revoke it on the dashboard under Group › My links
(Settings › My links in a tab), in every group and tab that uses it, and make a new one.

With Claude as the worked example: **claude.ai** › **Customize** › **Connectors** › **Add custom connector**, paste
the link, name it `Chit` (no such button in the Claude app? use claude.ai in a browser, once). Then, in a new chat:
*"show the chit group"*.

**Used day to day with Claude.** Chit speaks MCP over Streamable HTTP, so other assistants that can add a remote MCP
server by URL should work with the same link, but they are untested. One that can send its own header can use
`https://<server>/mcp` with `Authorization: Bearer <secret>`, which keeps the secret out of the address. An assistant
that runs in the cloud needs your server on a public HTTPS address, not `localhost`.

Things to say:

| you say | what happens |
|---|---|
| a receipt photo + "I had half the lamb, the rest is Ben and Cy, 140k with tip" | your assistant reads the photo; Chit splits it by item and spreads the tip over the shares |
| "taxi 12,000 ARS, split between all of us, Ben paid" | equal split |
| "rent 900, two thirds me, one third Ben" | by weight; exact amounts per person work too |
| "dinner 100: I paid 60, Ben paid 40" | several people can pay for one thing |
| "I got 850k ARS from the ATM, it cost 500 EUR" | a cash source: later cash payments carry its real rate, fees included |
| "the bank charged 97.20 EUR for that" | the bank's charge becomes the rate |
| "Ben and Cy share their money, treat them as one" | a signed note; balances show "Ben + Cy" as one line |
| "add Dana to all the stays except the first night" | one preview of every corrected entry, one yes |
| "that dinner was 150k, not 140k" | a new entry replaces the old one; nothing is deleted |
| "ask Cy to pay me back" | a request on Cy's page, with your ways to be paid: a message if Cy has notifications on and still owes you, and Cy's assistant says it the next time it checks the group or the balances. Withdraw it any time |
| "who owes what?" · "simplify debts" | balances in the group's main currency (each currency on request) and suggested payments that settle everyone |
| "what did we spend on food last week?" | history by kind, place and dates; your assistant can chart it |
| "here's our Splitwise CSV, bring it over" | its history, up to 500 entries at once. The file keeps each person's balance, not who paid what, so the entries are rebuilt to give the same balances: several payers on one expense may show as one, a row's rounding can move a cent, and rows that net to zero are left out. Your assistant says that payers are rebuilt, and how many rows it left out. Then a preview with the balances to compare with the file's last row, and one yes. Get the file on splitwise.com: the group › settings › Export as spreadsheet |
| "show everything in EUR" | a converted view: each entry at its own rate, the market rate of its own day where it has none; an entry with neither is listed apart |

## Self-host

Don't want your expenses on someone else's server? Run your own: one small Node process and its SQLite files, about
2 USD a month on Fly.io (December 2026 prices). [docs/SELF_HOST.md](docs/SELF_HOST.md) is written so an assistant with a
terminal can follow it for you; `fly.example.toml` and the `Dockerfile` are ready to use.

## Tests

```sh
npm run typecheck   # tsc, no emit
npm test            # unit and server tests (Node's test runner; nothing leaves your computer)
npm run check:docs  # the docs still name every setting and tool, and their local links, paths and npm scripts exist
npm run e2e         # the real server + headless Chrome with a virtual passkey per person, and the MCP client
```

The browser test needs macOS or Linux, Google Chrome (`CHROME=/path/to/chrome` if it is not in the usual place) and 2 GB
of free disk. `npm run e2e:screens` runs its main part and refreshes the pictures in `docs/screens/`.

## Status

Early development: started in December 2026 and used daily by a small group of friends. **Not audited.** Known limits, also
spelled out in [docs/DESIGN.md](docs/DESIGN.md):

- Whoever runs the server sees connector links as they pass, so it could add entries as a member until that link
  expires or is revoked. Such an entry shows as "logged by assistant". If you seal the record with your passkey, that
  covers everything logged as you before it, so look through History first.
- The dashboard's code (`app.js`) comes from the server. To check without trusting it, use `scripts/verify.ts`.
- A removed member who kept the dashboard link can still read the group: read keys do not rotate yet.
- A lost passkey can't be replaced in a group: the admin removes the person (Group › Members › their
  details) and invites them again as a new member; what they owed stays on the old one. If the
  admin (who started the group) loses theirs, nobody can invite or remove any more. Use a passkey that syncs (iCloud,
  Google, a password manager).
- One server process per deployment; no clustering.
- The automated tests use software passkeys and Chrome's virtual authenticator, and call the tools directly. Real
  phone passkey providers and a real assistant following the instructions are not covered by them.

## Contributing

Chit is early, so every issue and pull request counts: a bug, a confusing word, a missing feature. Setup, tests and the few rules (changes to money, signing or the fold need
tests and a second review): [CONTRIBUTING.md](CONTRIBUTING.md). Found a security problem? Please report it
privately: [SECURITY.md](SECURITY.md).

Docs: [docs/README.md](docs/README.md).

## Support the project

Chit is free, and always will be: no plans, no premium, no ads. We made the bill splitter we couldn't find, and we
love working on it. A star, a bug report or a fix helps a lot. And if Chit made your life a little easier, you can
chip in. Each address takes only the coins and networks named with it:

**BTC** (Bitcoin)
```
bc1qre9l3ee860z39cj2xk6sna92k9zc58xes304ga
```
**ETH, USDC, USDT** on Ethereum, Base, Optimism or Arbitrum
```
0xEf66b8a2B8b3e777232E336789B7773Ba0d5bEb3
```
**SOL, USDC, USDT** on Solana
```
AZPHGvMc7NpMENga1aC9VjbNLQ2ZAHKcEXeRjnvU8ZHw
```
**ADA** (Cardano)
```
addr1qyr57xz7t7n7td8fgxsfuxdvpl9yech0nvnjmvnqz2n2x8jfpdagr08xhhusyxvl8wgmk96yf3maxefaqnj63gflwvcsmr92aw
```
**ZEC** (Zcash)
```
t1LXdJFbdiAr5PUTaynS98kS22fgs4Cn9zd
```
**XMR** (Monero)
```
45WG7jAmbksfLdrAjsADYBdarKFasaciU8RUvrqmcM8TgKbgTVdVN9P6BUsexqbgrCgNQmDrsoyAj7bdvNaoV3rEDS747Vu
```

Only the addresses in this README at github.com/cptmikx/chit are ours. A fork or a message showing others is not.

## License

[AGPL-3.0-or-later](LICENSE). Chit is open source and stays that way: use it, change it, run it for your friends or
for money. Whoever ships or hosts a changed Chit, paid or free, must share their full source with its users under the
same licence.
