# Security

Chit holds people's shared money records, signed with their passkeys and connector links. Reports are very welcome.

## Reporting a vulnerability

Please report it privately through GitHub: on [github.com/cptmikx/chit](https://github.com/cptmikx/chit), open the
**Security** tab and choose **Report a vulnerability**
([direct link](https://github.com/cptmikx/chit/security/advisories/new)). Do not open a public issue, pull request
or discussion for it.

Helpful to include: what an attacker needs (a connector link, a dashboard link, the database, control of the
server, nothing), what they can do with it, and steps or a test that shows it.

You will get an answer in the advisory. The aim is to fix first and publish the advisory after, with credit if you
want it.

## Scope

In scope: anything that lets someone change, hide or forge a group's record, sign as another member, read a group
without its dashboard link, get a seed or a key out of the server, or make the server and a phone disagree about
what is valid. With `STATS_KEY` set, the server counts page opens per day: no IP, no device, no group except the
showcase ones. With `STATS_LANDING` it also counts landing page visits, one number a day. Exposing identifiers or letting the key do anything but read counts is in scope too.

On a small server a day's exact count can point to one group's activity. Anyone with `STATS_KEY` sees that much.
The operator can already read the whole database.

Anyone can send a landing page visit (`POST /api/landing`), so that number is a rough one. Making it change anything
else is in scope.

Known limits, documented and not vulnerabilities by themselves (see [docs/DESIGN.md](docs/DESIGN.md), "What it does
not prove"): whoever runs a server sees connector links as they pass and so could add entries as that member until
the link expires or is revoked; a join link pasted to the assistant to join (`chit_join`) passes through the server
too, invite seed included, so they could join with it first; the dashboard's code comes from the server; a removed
member who kept the dashboard link can still read.

## Supported versions

Only the latest commit on the default branch.
