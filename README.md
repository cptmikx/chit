<p align="center">
  <img src="brand/icon.svg" width="72" alt="Chit logo: a paper slip on cobalt">
</p>

<h1 align="center">Chit</h1>

<p align="center">
  <b>Split shared expenses by talking to your AI assistant.</b><br>
  Every entry is signed, nothing is ever deleted, and every phone checks the math itself.
</p>

<p align="center">
  <img src="docs/screens/dashboard-light.png" width="240" alt="The group dashboard: who owes whom, verified on this phone">
  &nbsp;
  <img src="docs/screens/add-open.png" width="240" alt="Adding an expense on the dashboard, split three ways">
  &nbsp;
  <img src="docs/screens/history-open.png" width="240" alt="History: a corrected taxi, a voided payment, a signed note">
</p>

```
you:     [receipt photo] "I paid 140k with tip. I had half the lamb and the empanadas. Rest is Ben and Cy."
Claude:  shows the split  ->  you: "yes"  ->  saved as #12, signed
anyone:  "who owes what?"  ·  "simplify debts"  ·  "I paid Ben 50 USD"
```

## What it is

Chit is a shared expense ledger for a group of friends. Instead of filling in forms, each person connects their own
assistant to the group and says what happened, the way they would tell a friend. The assistant writes the entry
through an [MCP](https://modelcontextprotocol.io) connector, and everyone sees the same balances on a phone
dashboard (which also has a plain add form, for anyone without an assistant).

Four rules shape everything:

1. **Records are never lost.** Entries are only appended. Every phone that opens the dashboard keeps a full copy.
2. **No balance without a record.** Balances are computed from the entries, on the server and again on each phone.
   To change who owes what, you append an entry. There is no other door.
3. **Everyone can fix everything, in the open.** Any member can correct or void any entry. The fix is a new signed
   entry; the old one stays visible, struck through.
4. **The server is a dumb shelf.** It keeps entries in order and holds no key that can sign. It could be swapped for
   another store.

Messy trips are the point: cash from an ATM priced at what it really cost (fees included), a card charge taken at
the bank's own rate, two people who share their money counted as one, someone who joined late added to the right
nights. Amounts are exact to the cent, in every currency. An exchange rate is what the bank charged, what the cash cost,
or that day's public market rate, marked automatic. **It is never made up.**

Also in the box:

- **With one friend, no group.** A private tab for two: who paid, split evenly or one owes it all.
- **Notifications, if you want them.** One short message when someone else adds or changes something, straight from your
  server to your phone. Off until you tap "Notify me".
- **Tick off what you've seen.** A private mark in History, the same on each of your devices; nobody else sees it.
- **Ways to pay, and asking for it.** List your Revolut tag, IBAN or USDC address, signed by your passkey. "Ask to pay"
  tells the person who owes you, with your details ready to copy. Chit never moves money itself.
- **Where you stand, across everything.** The start page adds up all your groups and tabs, worked out on your phone.
- **Archive a trip that is over.** It moves out of the way; the next expense brings it back.

## How it works, in 60 seconds

```
 assistant ──connector link (holds a signing key)──▶ server ──▶ SQLite: events, append-only, hash-chained
 phone     ──passkey (Face ID / fingerprint) signs membership──▶ server
 phone     ◀── all events ── re-checks every signature and the chain, computes balances itself
```

- **Your identity is a passkey** on your phone. Who is in the group changes only by passkey, so nobody holding a
  connector link (not even the server) can add or swap a member.
- **Your assistant gets a connector link** that your passkey grants (90 days, revocable). Each write is an event
  signed with that link's key and chained to the one before by its hash.
- **Balances are a pure function of the events**, in whole minor units per currency. No balance is ever stored.
- **Two check codes** end every answer (`#47 · K7Q2-M9XA` for the record, `G·A1B2-C3D4` for the membership). Same
  code on two phones means the same history. The assistant is told to warn you if a code it saw earlier changes.
- **Verify without trusting the server:** `node scripts/verify.ts record.json` rebuilds the chain with this repo's
  code from a record downloaded on the dashboard.

The full tour, with a worked event, byte for byte: [docs/HOW_IT_WORKS.md](docs/HOW_IT_WORKS.md).

## Run it locally

Needs Node 24 or newer (it runs the TypeScript directly) and Chrome or Safari for the passkey.

```sh
git clone https://github.com/cptmikx/chit.git && cd chit
npm ci
npm run build:web

cp .env.example .env                                      # the features, switched on
echo "CREATE_KEY=$(openssl rand -hex 32)" >> .env         # whoever has this key can create groups
echo "create link: http://localhost:8080/new#$(sed -n 's/^CREATE_KEY=//p' .env)"
npm start                                                 # http://localhost:8080, data in ./data/chit.sqlite
```

`curl http://localhost:8080/health` answers `{"ok":true}`.

**Create your first group:** open the create link in Chrome or Safari on the same computer (use `localhost`, not
`127.0.0.1`: passkeys are tied to the address). Name the group and yourself; your computer asks twice for Touch ID,
Windows Hello or your phone: once to make the passkey, once to sign. Then invite people from the dashboard.

**Or look at a filled sample group first** (made-up people, software passkeys). In a second terminal:

```sh
sed -n 's/^CREATE_KEY=//p' .env | node scripts/sample-group.ts http://localhost:8080
```

It prints a dashboard link. Settings (`PORT`, `DB_PATH`, `PUBLIC_ORIGIN`, ...) are listed in
[docs/SELF_HOST.md](docs/SELF_HOST.md).

## Connect your assistant

Joining or creating a group ends on a page with **your connector link** (`https://<server>/mcp/<secret>`). It is
your key: anyone with it can add entries as you. Lost or leaked? Revoke it on the dashboard under Group › My links
and make a new one.

With Claude as the worked example: **Settings** (in some apps **Customize**) › **Connectors** › **Add custom
connector**, paste the link, name it `Chit`, sign-in none. Then, in a new chat: *"show the chit group"*.

**Used day to day with Claude.** Chit speaks MCP over Streamable HTTP, so other assistants that can add a remote MCP server by
URL should work with the same link, but they are untested. An assistant that runs in the cloud needs your server on a
public HTTPS address, not `localhost`.

Things to say:

| you say | what happens |
|---|---|
| a receipt photo + "I had half the lamb, the rest is Ben and Cy, 140k with tip" | split by item, tip spread over the shares |
| "taxi 12,000 ARS, split between all of us, Ben paid" | equal split |
| "I got 850k ARS from the ATM, it cost 500 EUR" | a cash source: later cash payments carry its real rate, fees included |
| "the bank charged 97.20 EUR for that" | the bank's charge becomes the rate |
| "Ben and Cy share their money, treat them as one" | a signed note; balances show "Ben + Cy" as one line |
| "add Dana to all the stays except the first night" | one preview of every corrected entry, one yes |
| "that dinner was 150k, not 140k" | a new entry replaces the old one; nothing is deleted |
| "ask Cy to pay me back" | a request on Cy's phone and to Cy's assistant, with your ways to be paid; withdraw it any time |
| "who owes what?" · "simplify debts" | balances in the group's main currency (each currency on request) and the fewest payments that settle everyone |
| "show everything in EUR" | a converted view: each entry at its own rate, the market rate of its own day where it has none |

## Self-host

Don't want your expenses on someone else's server? Run your own: one small Node process and one SQLite file, about
2 USD a month on Fly.io (December 2026 prices). [docs/SELF_HOST.md](docs/SELF_HOST.md) is written so an assistant with a terminal can follow
it for you; `fly.example.toml` and the `Dockerfile` are ready to use.

## Tests

```sh
npm run typecheck   # tsc, no emit
npm test            # unit and server tests (Node's test runner, no network)
npm run e2e         # the real server + headless Chrome with a virtual passkey per person, and the MCP client
```

The browser test needs Google Chrome (`CHROME=/path/to/chrome` if it is not in the macOS default place) and
refreshes the screenshots in `docs/screens/`.

## Status

Young: started in December 2026 and used daily by a small group of friends. **Not audited.** Known limits, also
spelled out in [docs/DESIGN.md](docs/DESIGN.md):

- Whoever runs the server sees connector links as they pass, so it could add entries as a member until that link
  expires or is revoked. Only a passkey can seal the record, so such entries never show as sealed by you.
- The dashboard's code (`app.js`) comes from the server. To check without trusting it, use `scripts/verify.ts`.
- A removed member who kept the dashboard link can still read the group: read keys do not rotate yet.
- One server process and one SQLite file per deployment; no clustering.
- The automated tests use software passkeys and Chrome's virtual authenticator, and call the tools directly. Real
  phone passkey providers and a real assistant following the instructions are not covered by them.

## Contributing

Issues and pull requests are welcome. Setup, tests and the few rules (changes to money, signing or the fold need
tests and a second review): [CONTRIBUTING.md](CONTRIBUTING.md). Found a security problem? Please report it
privately: [SECURITY.md](SECURITY.md).

Docs: [docs/README.md](docs/README.md).

## Support the project

Chit is free and stays free: no plans, no premium, no ads. A star, a bug report or a fix helps most.

<!-- Donation addresses: coming. Placeholder only: add real addresses made for this project, never invented ones. -->

## License

[MIT](LICENSE)
