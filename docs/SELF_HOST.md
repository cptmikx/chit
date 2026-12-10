# Run your own Chit

Written so an AI assistant with a terminal (Claude Code or similar) can follow it for its person. A human can follow
it too. Chit is one small Node 24 process with one SQLite file. Nothing else.

**Ask the person first** before anything that costs money or creates an account. Hosting is the only cost: about
2 USD a month on Fly.io for a machine that sleeps when idle, plus about 0.15 USD a month for a 1 GB volume.

## What you need

- This repo, Node 24+, and an HTTPS address the group's phones can reach (passkeys need HTTPS; `http://localhost`
  works for trying it out on one computer).
- A place for one file that must never be lost: the SQLite database (`DB_PATH`).

## Settings

| name | what |
|---|---|
| `PUBLIC_ORIGIN` | the address people open, e.g. `https://your-app-name.fly.dev`. No path, no trailing slash. **Never change it after the first group exists**: passkeys and every group's first record are tied to it. Default: `http://localhost:<PORT>`. |
| `CREATE_KEY` | a secret of 32+ characters (`openssl rand -hex 32`). Whoever has it can create groups on this server. Generate it, store it in the person's password manager or keychain, and pass it over stdin, never as a command argument, never into a log. Unset: nobody can create a group. |
| `DB_PATH` | the SQLite file. Default `./data/chit.sqlite`. |
| `PORT`, `HOST` | default `8080` and `127.0.0.1`; in a container, `HOST=0.0.0.0`. |
| `MARKET_RATES` | `off`: the server never fetches the public rate table the dashboard uses for view-only totals. |

Three optional switches, all off unless set to `on`. They are plain settings, not secrets (`[env]` in `fly.toml`), and
can be turned off again at any time: nothing already recorded changes, and every page still shows what was written
while they were on.

| name | what it turns on |
|---|---|
| `SAID_BY_WRITES` | for two people who share one assistant account: the assistant can say who is typing (`said_by`), and the page shows "added by Ben for Cy". |
| `LINK_REUSE` | "Use my existing link here too": a person pastes the connector link their assistant already has, and it works in this group too. Turned off, links already in several groups keep working there; no new ones are added. |
| `MAIN_CURRENCY_WRITES` | choosing the group's main currency (what totals are shown in): an optional "Main currency" when a group is created (filled in from what the person chose last on that device), Choose / Change on the Group tab, and `chit_note main_currency` for the assistant. Turned off, a main currency a note already chose is still followed; no new choice can be written. |

`https://<your host>/api/config` shows which are on.

## Fly.io (the tested path)

1. `fly auth whoami` (the person signs up and adds a card themselves if needed).
2. Copy the example config: `cp fly.example.toml fly.toml` (git ignores `fly.toml`).
3. Pick a name: `fly apps create <name>`. Put it in `fly.toml` as `app`, and set `PUBLIC_ORIGIN` there to
   `https://<name>.fly.dev`. Pick a region near the group and set `primary_region`.
4. `fly volumes create chit_data -r <region> -s 1 -a <name> --yes` (same region as `primary_region`).
5. Set the secret over stdin: `printf 'CREATE_KEY=%s\n' "$KEY" | fly secrets import -a <name> --stage`, where `$KEY`
   comes from a generator, not from typing it into the shell history.
6. `fly deploy -a <name> --ha=false --yes`. One machine only: the database is a single file on one volume.
   Keep `auto_stop_machines = "stop"` (not `"suspend"`).
7. Check: `curl https://<name>.fly.dev/health` answers `{"ok":true}`.
8. Give the person their create link: `https://<name>.fly.dev/new#<CREATE_KEY>`. They open it on their phone.
   From there the walk-through in the README applies.

Later deploys: `sh scripts/deploy-checked.sh <name>` runs the type check, the unit tests and the browser test on a
clean export of the committed code, deploys only if all pass, and checks `/health` afterwards.

## Anywhere else

`npm ci && npm run build:web`, then run `node src/server/main.ts` with `HOST=0.0.0.0 PORT=8080 DB_PATH=/data/chit.sqlite`
and the settings above, behind any HTTPS proxy. The `Dockerfile` does exactly this and runs the server as an
unprivileged user; mount a volume at `/data` and set `DB_PATH=/data/chit.sqlite`.

## Friends who want their own group

Whoever holds `CREATE_KEY` can mint single-use create codes, so a friend can start one group without ever seeing the
key:

```sh
printf %s "$CREATE_KEY" | node scripts/create-code.ts https://<your host> --label "for Dana"
printf %s "$CREATE_KEY" | node scripts/create-code.ts https://<your host> --list
```

## Keeping the record safe

- Back up the SQLite file (Fly snapshots the volume daily and keeps 5 days). The tables only ever grow.
- Every phone that opens the dashboard also keeps a full copy and can download it.
- Never run two machines against the same database.

## Checks

- `npm test`: unit and server tests, no network.
- `npm run e2e`: a real headless Chrome with a virtual passkey against a local server (needs Google Chrome; set
  `CHROME=/path/to/chrome` if it is not in the macOS default place).
- `printf %s "$CREATE_KEY" | node scripts/smoke-live.ts https://<your host>`: a smoke test of a deployed server. It
  creates one throwaway group named "Smoke test <time>" that stays (nothing is ever deleted).
- `node scripts/verify.ts <record.json | https://<your host>/g/<group>>`: checks a group's whole record with this
  repo's code, trusting nothing the server says.
