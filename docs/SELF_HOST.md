# Run your own Chit

Written so an AI assistant with a terminal (Claude Code or similar) can follow it for its person. A human can follow
it too. Chit is one small Node process and its SQLite files. Nothing else.

**Ask the person first** before anything that costs money or creates an account. Hosting is the only cost: about
2 USD a month on Fly.io for a machine that sleeps when idle, plus about 0.15 USD a month for a 1 GB volume.

## What you need

- This repo, Node 24.2+, and an HTTPS address the group's phones can reach (passkeys need HTTPS; `http://localhost`
  works for trying it out on one computer).
- A disk that keeps its files: the SQLite database (`DB_PATH`) must never be lost ("Keeping the record safe" below).

## Settings

| name | what |
|---|---|
| `PUBLIC_ORIGIN` | the address people open, e.g. `https://your-app-name.fly.dev`. No path, no trailing slash. **Never change it after the first group exists**: passkeys and every group's first record are tied to it. Default: `http://localhost:<PORT>`. |
| `CREATE_KEY` | a secret of 32+ characters (`openssl rand -hex 32`). Whoever has it can create groups on this server. Generate it, store it in the person's password manager or keychain, and pass it over stdin, never as a command argument, never into a log. Unset: neither the key nor a create code makes a group. Members can still start groups with `MEMBER_GROUPS` and tabs with `MEMBER_TABS` (both on in the examples): switch those off too to stop every new group and tab. |
| `DB_PATH` | the SQLite file. Default `./data/chit.sqlite`. It holds every group's read key: the server makes its folder owner-only (0700) when it isn't there yet, and keeps its files 0600 (a folder that is there already, such as a mounted volume, keeps its mode). Where the disk can't change modes, it says so in its log and goes on. |
| `PORT`, `HOST` | default `8080` and `127.0.0.1` (this machine only); in a container, `HOST=0.0.0.0` (the image sets it). |

Eleven feature switches, off unless set to `on` (`1`, `true` and `yes` work too). **On a new server, turn them all on** except
`CHAIN_LOOKUP`, which is your call: `.env.example` and `fly.example.toml` already do. They are off when left out so that a
server with people on it can take a new version first and switch a feature on once every phone has the new app. They are
plain settings, not secrets (`[env]` in `fly.toml`, or `.env`).

**Switching one off is always safe; going back to an older Chit may not be.** Off, nothing already recorded changes and
every page still shows it. Some fixes on the dashboard wait for the switch, though: the page's fix keeps how a payment
was paid (`PAY_TO_WRITES`) and who said an entry your own link signed for them (`SAID_BY_WRITES`), and the server refuses
those while the switch is off. Turn it on again for that fix, or correct the entry through the assistant (it leaves out
how it was paid, and says so). But once a group has an entry that uses `SAID_BY_WRITES`, `TAB_WRITES`, `MAIN_CURRENCY_WRITES`,
`ARCHIVE_WRITES`, `PAY_TO_WRITES` or `REQUEST_WRITES`, a Chit from before that feature can't read the group any more. The same goes for a group started with `MEMBER_GROUPS`
whose first entry invited people.

| name | what it turns on |
|---|---|
| `SAID_BY_WRITES` | for two people who share one assistant account: the assistant can say who is typing (`said_by`), and the page shows "added by Ben for Cy". |
| `LINK_REUSE` | "Use my existing link here too": a person pastes the connector link their assistant already has, and it works in this group too. Turned off, links already in several groups keep working there and no pasted link is added to another group (a tab may still take its own person's link, with `TAB_WRITES`, and so may a group the person starts or joins through Claude, with `MEMBER_GROUPS`). |
| `TAB_WRITES` | tabs: a record for just two people, with no group ("With a friend"); closing one for good. Turned off, tabs already started still open, read and take entries; no new one starts and none can be closed. |
| `MEMBER_TABS` | with `TAB_WRITES`: anyone who is in a group on this server may start a tab with that group's passkey, without the create key. With `TICK_SYNC` on too, a person's tabs follow them to another device: once that device knows them in one group (they joined there, or tapped "This is me"), "Find my tabs" on the start page brings the tabs over (with the passkey those tabs were started with), and once that device has linked itself with that passkey (a passkey check that asks for it, such as one on a group's page) they come by themselves. It needs `TAB_WRITES` too. At most 3 in any 24 hours and 30 in all per passkey, 50 in any 24 hours on the server; a tab also counts as one of the 20 new groups an hour the server takes. Turned on, the server adds three tables at boot (`member_pkhs`, `tab_starts`, `tab_successors`); an older version ignores them. |
| `MEMBER_GROUPS` | anyone who is in a group on this server may start another group with that group's passkey, without the create key; one Face ID makes it, invites the people they name and brings in the Claude link that asked (`chit_start_group`, or `/new#name=<group name>` opened by hand, which may name nobody yet and brings in the person's longest-running Claude link this phone knows). With it, a person who already uses Chit can also paste a friend's join link to Claude to join (`chit_join`): the whole link, its view key and invite seed, then goes through Claude and this server for that join (the server checks it and hands it back; it stores and logs none of it). At most 3 in any 24 hours and 20 in all per passkey, 30 in any 24 hours on the server; each also counts as one of the 20 new groups an hour the server takes. Needs no other switch. With `TICK_SYNC` on too, the starter may add someone they already share a group with by their passkey, with no link (a choice per person on the page): it waits on their start page (and comes as a notification), only their own passkey's signature joins them, and the group's view key reaches them only with that join. Turned on, the server adds four tables at boot (`member_pkhs`, `group_starts`, `group_invites`, `invite_declines`); an older version ignores them. Turned off, groups started this way still open, read and take entries; no new one starts, and a first entry that invites people is refused however it comes. With this switch or `TICK_SYNC` off, someone added by their passkey who hasn't joined yet sees nothing on their start page (`/my-invites` answers 404): they join once both are on again, or with a join link the admin makes for them ("New join link" under Members). |
| `MAIN_CURRENCY_WRITES` | choosing the group's main currency (what totals are shown in): an optional "Main currency" when a group is created (filled in from what the person chose last on that device), Choose / Change on the Group tab, and `chit_note main_currency` for the assistant. Turned off, a main currency a note already chose is still followed; no new choice can be written. |
| `ARCHIVE_WRITES` | archiving a group that is over: the page suggests it once everyone is square, Archive / Reopen on the Group tab, `chit_note archive` for the assistant; home lists archived groups under "Archived". The next expense, payment, cash or void reopens a group by itself. Turned off, a group archived already still shows as archived; nothing new can be archived or reopened by a note. |
| `PAY_TO_WRITES` | ways to pay: each person lists how they take money (Revolut, IBAN, USDC address) on the Group tab, with their own passkey only; Settle up gets Pay (copy the details, then Mark paid, which records how it was paid); the assistant reads everyone's ways and records `via` on a payment. No money moves through Chit; looking a payment up on chain is `CHAIN_LOOKUP`, a switch of its own. Turned off, lists and payments already recorded still show; nothing new can be set. |
| `REQUEST_WRITES` | payment requests: "Ask to pay" on Settle up and `chit_request_payment` for the assistant. The person asked gets a phone notification (if they turned them on and still owe something), and their assistant says it the next time it looks at the group or the balances (`chit_group`, `chit_balances`), both with the asker's ways to be paid; the request stands for what Settle up shows, never a fixed amount, and a new payment from them to the asker answers it, whatever its amount. Turned off, requests made already still show; no new one can be made or withdrawn. |
| `TICK_SYNC` | a member's History ticks on each of their devices: an entry, invite or join the person signs on a device with their passkey links it, for all their groups and tabs (not a list saved from the start page's "Ways to pay me", nor a join link made again right after starting a group; else one passkey check: "Same on all my devices" or "This is me" on History), and the server keeps the member's ticks in its own file beside the record (`chit-ticks.sqlite` for `chit.sqlite`). No other member can see them; they are never part of the record. They are stored readable, so whoever runs the server could. Turned off, each browser keeps its own ticks, as before; it can be turned off and on again at any time. |
| `CHAIN_LOOKUP` | payments found on chain: a payment recorded as made in USDC is looked up on a public node of its network (Ethereum, Base, Solana), and the payment's card, the assistant and a phone notification to the payee say what was found (pending, seen, final), with the explorer link. **What leaves the server**: the payee's address, the transaction hash if one was given and which blocks to look at, to that public node; the amount is compared here. No names, nothing about the group. A payment not in USD is compared at its day's market rate, so it needs `MARKET_RATES`. Nothing found is signed or becomes part of any record. At most 60 lookups an hour per group and 12 a minute per network, to stay under the public nodes' limits (a node may still slow it down). The server adds one table at boot (`onchain_checks`); an older version ignores it. `CHAIN_RPC_ETHEREUM`, `CHAIN_RPC_BASE` and `CHAIN_RPC_SOLANA` name another node (your own, or a paid one) to ask instead. Turned off, the server makes no such call at all and shows nothing found. |

`https://<your host>/api/config` shows which are on.

On a server that ran an older version, turning tabs on is two deploys: first this version with both tab switches off (it reads tabs and closes, so a later
rollback to it loses nothing), then the switches. Starting a tab with a group's passkey puts the same public key in
two records: whoever can read both can tell it is the same person.

Two settings about exchange rates, both on unless set to `off`:

| name | what |
|---|---|
| `MARKET_RATES` | public market-rate tables, one per day, so an entry with no rate of its own is shown at the rate of the day it happened. The server asks two public sources for them (`cdn.jsdelivr.net` with its mirror `currency-api.pages.dev`, and `open.er-api.com`); each request carries only a date, nothing about any group or person. A past day's table is kept in the database (table `rate_days`), so each day is fetched once (once it is corroborated, below); a view fetches at most 20 new days, the next one the rest. Until today's table is out, the latest one (yesterday's at the oldest) stands in, and a day that has already begun east of UTC gets today's (UTC) table. Either way the table is served under the day asked for, and an automatic rate taken from it names that day and the table's source, not the day the table was made. The tables start in March 2024: an earlier day has no market rate. `off`: the server asks nobody, serves no market rate and records no automatic rate. |
| `AUTO_RATE` | the automatic rate: a new expense or payment in another currency than the group's main currency, sent with no rate, records that day's market rate into the main currency, marked automatic (what the bank charged or a rate the person gives replaces it). `off`: such entries are saved with no rate, as before. Needs `MARKET_RATES`. A preference, not a rollout step: an automatic rate is an ordinary rate, which any server version reads. Never for imported history. A write waits at most 2.5 s for the rate source; past that the entry is saved with no rate and the answer says so. A currency the table doesn't have is saved with no rate too. |

A day's table is believed only within bounds (USD exactly 1, at least 100 currencies, each value within [1e-9, 1e9]),
and is kept for good only once corroborated: by kept days around it, else by the independent latest table
(`open.er-api.com`); with neither, it is used for an hour and fetched again later. Up to 5 currencies far off the latest
table (more than 3x; 10x for a day more than 30 days away from it) are left out of that day (the two sources disagree 100x on SYP, ZWL and ZWG, for one); more than 5
make the table disagree as a whole: then the latest table settles it, and a kept day it proves wrong is dropped by
itself. Each leave-out, refusal or drop is one log line with `"route":"rates"`. If a wrong day was kept anyway, drop it, then restart the
server (it also keeps days in memory); the next view or entry of that day fetches it again:

```
node scripts/rates-drop-day.ts ./data/chit.sqlite 2026-12-08                                        # your DB_PATH
fly ssh console -a <name> -C "node scripts/rates-drop-day.ts /data/chit.sqlite 2026-12-08"          # on Fly
```

Phones keep past days' tables too (up to 60, in the browser's local storage), and dropping a day on the server does not
reach them. A phone that kept the wrong day still shows that day's entries at it, and an entry of that day added or
fixed on its dashboard records its automatic rate from it. Nothing on the page clears one day. On each computer that
opened the group: the browser's developer tools (Application in Chrome, Storage in Safari and Firefox) › Local storage ›
your Chit address, delete the key `chit:rates:2026-12-08`. On a phone only clearing the site's data does it, and that
also forgets the groups the phone knows and its copies of their records (have the dashboard links at hand). Until then,
log or fix entries of that day through the assistant, which uses the server's table, or give the rate by hand. Reload every open dashboard after deleting the key: an open one keeps the day in memory.

Entries that already recorded an automatic rate from a wrong day keep it: nothing rewrites a record. To find them,
look in the dashboard's History for entries of that day whose rate line reads "market rate, 8 Dec, automatic" (in
`chit_history`, the rate's `source` ends in "automatic"). To fix one, a member corrects it with a real rate (the
assistant: `chit_add_expense` or `chit_record_payment` with `replaces` and `fx`), or, once the day is dropped and
fetched again, asks for the market rate again with `chit_amend` and `pin_rate: true` after a correction that removes
the old one (`fx: []`).

## Phone notifications (optional)

| name | what |
|---|---|
| `VAPID_PRIVATE_KEY` | turns on phone notifications (Web Push): a "Notify me" card on the dashboard, and one short message to a phone when someone else does something in its group. Each person chooses per group: what changes their balance (the default; a payment request always counts) or everything new. Changes made close together come as one message. Once a phone allows notifications in one group, its other groups turn on when opened, until switched off there. A secret: the key the server signs every push with. Unset, nothing about notifications is shown or stored. |

Make the key with the script and send it straight into the secret store, so it is never on the screen, in an argument
or in shell history:

```
node scripts/vapid-keys.ts new | fly secrets import -a <name> --stage
```

(With a `.env`: `node scripts/vapid-keys.ts new >> .env`, then restart. `.env` holds secrets: `chmod 600 .env`. `printf %s "$VAPID_PRIVATE_KEY" | node scripts/vapid-keys.ts public` shows the matching public key; the
server publishes it itself at `/api/config` as `push_key`.)

- The contact the pushes carry is `PUBLIC_ORIGIN`, never an email. Apple, Google, Mozilla and Microsoft run the push
  services; no account with any of them is needed.
- The server sends to those services only (`*.push.apple.com`, `fcm.googleapis.com`, `android.googleapis.com`, `*.push.services.mozilla.com`,
  `*.notify.windows.com`), over https. A message holds a title and one line (who did what, the amount, the reader's
  share), encrypted for that one phone. Endpoints, keys and texts are never logged.
- Keep the key: a new one makes every phone turn notifications on again (the old subscriptions stop working).
- Notifications keep a second file beside the database (`chit.sqlite` -> `chit-push.sqlite`): the phones, and what
  is waiting to be sent. It is not part of any record; losing it only means phones turn notifications on again. It is
  on the same volume, so the same snapshots cover it.
- The machine may sleep between messages: a stop tries everything waiting once (within 3 seconds), and the next start
  sends what is left; a message is tried for up to 24 hours, then dropped. If a push service is down just as the
  machine goes to sleep, the message waits for the next visit that wakes it.
- Chit itself needs Safari 17+ (iOS 17+ on an iPhone, whatever the browser), Chrome 137+ or Firefox 129+: the page
  checks every signature (Ed25519) in the browser. On top of that, iPhones get notifications only from Chit added to the
  Home Screen; the card shows how. (Apple's own minimum for Web Push, iOS 16.4, is below what Chit needs anyway.)

## Usage counts (optional)

| name | what |
|---|---|
| `STATS_KEY` | A secret of 32+ characters, different from `CREATE_KEY`. It reads only usage counts at `https://<your host>/stats#<STATS_KEY>` and `GET /api/stats` (header `x-stats-key`). Without it nothing is counted. Both paths return 404 before the page loads. |
| `STATS_SHOWCASE` | Comma-separated group ids (the part after `/g/` in a dashboard link) for groups you show in public. Their opens appear together on a separate line. It also shows how many times the browser had no copy of that group yet. A plain setting, not a secret. Only with `STATS_KEY`. |
| `STATS_LANDING` | The web address of your own landing page, such as `https://you.github.io`. Its visits are counted, one number per UTC day. Without it `POST /api/landing` returns 404. A plain setting, not a secret. Only with `STATS_KEY`. |

Make the key and hand it over on stdin, so it is never an argument:

```sh
STATS_KEY=$(openssl rand -hex 32)
[ -n "$STATS_KEY" ] && printf 'STATS_KEY=%s\n' "$STATS_KEY" | fly secrets import -a <name> --stage
```

(With a `.env`: `echo "STATS_KEY=$(openssl rand -hex 32)" >> .env`, then restart.) Save it in the password manager. The
key in `/stats#<STATS_KEY>` stays after the `#`, which the browser never sends: the page sends it only as a header. From
a terminal, with the key on stdin too: `printf 'x-stats-key: %s\n' "$STATS_KEY" | curl -s -H @- https://<your host>/api/stats`.

- Opening a group or tab counts once. A reload counts as another open. Later checks for entries, the start page
  and a wrong link count nothing. A private window may count as “seen” within the same session.
- On the first visit without a service worker, the browser asks the server for the group's own path. Once the
  worker takes over it asks for `/` instead. The first successful read of the record is what counts.
- Opens are live. The server keeps one number per UTC day and kind in `stat_days` in the record's file. It stores
  no IP address, device, group id or time of day there. A crash can lose whatever still waits in memory.
  The server tries to write once a minute. It retries failed writes, so counts can wait longer than a minute.
- Opens count from the day the key was set. The other counts go back to the first group and can be up to five
  minutes old. They cover groups and tabs started, how groups started, joins, entries and totals.
- Landing page visits need `STATS_LANDING` and a page that says when it opens. `pitch/index.html` does, in the short
  script at its end. It names our page and our server, and on any other address it sends nothing. For your own copy,
  put your page's origin and your server's address there. The page looks and works the same when the server is down.
- A visit is one empty request. The server keeps only the day's number: no cookie, no IP address, no device, no
  referrer. A reload counts again. Anyone can send such a request, so read it as a rough number. At most 120 a minute
  count.
- On a small server a day's exact count can point to one group's activity. Anyone with `STATS_KEY` can see that
  much. The operator can already read the whole database.

## Fly.io (the tested path)

1. Install the Fly command line (<https://fly.io/docs/flyctl/install/>), then `fly auth login`. The person signs up and
   adds a card themselves if needed. `fly auth whoami` shows who is signed in.
2. Copy the example config: `cp fly.example.toml fly.toml` (git ignores `fly.toml`).
3. Pick a name: `fly apps create <name>`. Put it in `fly.toml` as `app`, and set `PUBLIC_ORIGIN` there to
   `https://<name>.fly.dev`. Pick a region near the group and set `primary_region`.
4. `fly volumes create chit_data -r <region> -s 1 -a <name> --yes` (same region as `primary_region`).
5. Make the create key and hand it over on stdin, so it is never an argument:

   ```sh
   CREATE_KEY=$(openssl rand -hex 32)
   [ -n "$CREATE_KEY" ] && printf 'CREATE_KEY=%s\n' "$CREATE_KEY" | fly secrets import -a <name> --stage
   ```

   Save it in the person's password manager now (macOS: `printf %s "$CREATE_KEY" | pbcopy`): Fly never shows it again, and
   the commands below read it from `$CREATE_KEY`.
   Optional, phone notifications: `node scripts/vapid-keys.ts new | fly secrets import -a <name> --stage`.
   Optional, usage counts: `STATS_KEY` the same way ("Usage counts" above).
6. `fly deploy -a <name> --ha=false --yes`. One machine only: the database is a single file on one volume.
   Keep `auto_stop_machines = "stop"` (not `"suspend"`).
7. Check: `curl https://<name>.fly.dev/health` answers `{"ok":true}`.
8. Give the person their create link: `https://<name>.fly.dev/new#<CREATE_KEY>`. They open it on their phone.
   From there the walk-through in the README applies.

Later deploys: `sh scripts/deploy-checked.sh <name>` takes a clean copy of the committed code, installs its packages, runs
the type check, the unit tests and the browser test there, deploys only if all pass, and checks the live server after.

## Anywhere else

`npm ci && npm run build:web`, `install -m 600 .env.example .env`, fill in `PUBLIC_ORIGIN`, `DB_PATH` and `CREATE_KEY`, then
`npm start` behind any HTTPS proxy (set `HOST=0.0.0.0` only if the proxy is on another machine).

Or with Docker (the server runs as an unprivileged user), with the same `.env`; leave `PORT` and `HOST` out of it:

```sh
docker build -t chit .
docker run -d --name chit --restart unless-stopped -p 127.0.0.1:8080:8080 \
  --env-file .env -e DB_PATH=/data/chit.sqlite -v chit_data:/data chit
```

**Keep connector links out of the proxy's logs.** The link is the address itself (`/mcp/<secret>`), and Chit never logs
it, but a proxy, load balancer or monitoring tool usually logs every path: turn that off, or cut it, for `/mcp/`.

## Friends who want their own group

Whoever holds `CREATE_KEY` can mint single-use create codes, so a friend can start one group without ever seeing the
key:

```sh
printf %s "$CREATE_KEY" | node scripts/create-code.ts https://<your host> --label "for Dana"
printf %s "$CREATE_KEY" | node scripts/create-code.ts https://<your host> --list
```

(With a `.env`, the key is in the file, not in your shell: `sed -n 's/^CREATE_KEY=//p' .env | node scripts/create-code.ts …`.)

An invite someone lost: the admin opens Group on the dashboard and taps "New join link" at that person's name. The old
link can't join any more, but it still holds the group's view key, so whoever has it can still read the group (there is
no read-key rotation yet). What was logged for them stays.

## Keeping the record safe

- **What to back up:** `chit.sqlite`, plus `chit-ticks.sqlite` (`TICK_SYNC`) and `chit-push.sqlite` (notifications) beside it,
  which only save people from setting those up again. Keep the settings too: `PUBLIC_ORIGIN`, `CREATE_KEY`,
  `VAPID_PRIVATE_KEY`. Fly snapshots the whole volume daily and keeps 5 days.
- **Don't copy the one file while the server runs:** the newest entries may still be in `chit.sqlite-wal`. Take a copy with
  SQLite, or stop the server first:
  `sqlite3 ./data/chit.sqlite "VACUUM INTO './backup-2026-12-20.sqlite'"`
- **To restore:** stop the server, remove `chit.sqlite`, `chit.sqlite-wal` and `chit.sqlite-shm`, put the copy in as
  `chit.sqlite`, start, then compare a group's check code with a phone's (or run `scripts/verify.ts`, below). A phone that
  saw entries newer than the copy warns that the server's history differs from its own (or "History was cut"), and can
  still download its copy.
- A backup holds every group's read key and entries: keep it private. Nobody can sign with it.
- Events are only ever added; a group takes up to 50,000 of them (see Limits). Other tables (rates, ticks, waiting messages) are tidied.
- Phones that open the dashboard also keep a full copy of the record, where the browser allows it, and can download it.
- Never run two machines against the same database.

## Checks

- `npm test`: unit and server tests; nothing leaves your computer.
- `npm run e2e`: a real headless Chrome with a virtual passkey against a local server (needs macOS or Linux,
  2 GB of free disk and Google Chrome; set `CHROME=/path/to/chrome` if it is not in the usual place).
- `printf %s "$CREATE_KEY" | node scripts/smoke-live.ts https://<your host>`: a smoke test of a deployed server. It
  creates one throwaway group named "Smoke test <time>" that stays (nothing is ever deleted).
- `node scripts/verify.ts record.json`: checks a record downloaded on the dashboard with this repo's code: every
  signature, and that nothing in between was changed, removed or reordered. A live group instead (the view key is the
  part after `#` in the dashboard link): `printf %s "$VIEW_KEY" | node scripts/verify.ts https://<your host>/g/<group>`.
  An older or cut-off record checks out too, so add a check code you noted earlier or see on another phone:
  `--expect "#47 · K7Q2-M9XA"`.
- `node scripts/chain-probe.ts base sample`: for `CHAIN_LOOKUP`, whether a public node answers (it really calls it, whatever the switch says).

## Limits

| what | at most |
|---|---|
| a group | 49,900 entries or 32 MB stored (50,000 ordinary entries are about 30 MB), one person at most half of either; then it stays readable and takes no new entries: start a new one and carry the balances over. Revoking a link, removing someone and closing a tab still work |
| connector links | 10 working ones per person in a group: revoke one to make another |
| one expense through the assistant | 30 people, 60 receipt lines, 20 payers |
| writes | 120 an hour per person and group through the assistant, all their links together; 60 an hour by hand per person and group |
| an import | 500 entries, 3 imports an hour per person and group |
| corrections in one go | 100, 5 times an hour per person and group |
| import and correction calls, previews too | 40 an hour per person and group |
| one page of the record | 500 entries or about 1 MB (`/events`), 200 or about 256 KB (`chit_record`); the rest follows on the next page |
| one assistant request | 10 calls, about 1 MB of answers; 4 requests of one person at a time, 20 more wait |
| notifications | 10 phones per person and 60 per group; 30 changes an hour per person and group |
| new groups and tabs | 20 an hour on the whole server |

Limits are in `src/server/limits.ts`. They fit a machine with 256 MB (`--max-old-space-size=160`): the server keeps
about 48 MB of records ready in memory and reads the others again when they are asked for. A record over 64 MB (only one
made before these limits) is still shown and downloaded on the dashboard, but the server doesn't add to it.
