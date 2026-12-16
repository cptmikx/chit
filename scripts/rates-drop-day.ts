// Drops one day's kept market-rate table from a Chit database, so the server fetches that day again (a table that
// turned out wrong). Records are never touched: only the `rate_days` row of that day.
//
//   node scripts/rates-drop-day.ts ./data/chit.sqlite 2026-12-08
//
// Then restart the server: it also keeps the days it fetched in memory. Entries that already recorded an automatic
// rate from that day keep it (a record is never changed); a person can replace one with chit_amend.
import { existsSync } from "node:fs";
import { isDay } from "../src/server/rates.ts";
import { Store } from "../src/server/store.ts";

const USAGE = "usage: node scripts/rates-drop-day.ts <database file> <YYYY-MM-DD>";

function fail(text: string, code = 2): never {
  process.stderr.write(`${text}\n`);
  process.exit(code);
}

const [db, day, ...rest] = process.argv.slice(2);
if (!db || !day || rest.length) fail(USAGE);
if (!isDay(day)) fail(`not a calendar day: ${day}\n${USAGE}`);
if (!existsSync(db)) fail(`no database at ${db}`);

const store = Store.open(db);
try {
  const n = store.dropRateDay(day);
  process.stdout.write(n ? `dropped the market table of ${day}; restart the server to fetch it again\n` : `no market table kept for ${day}\n`);
} finally {
  store.close();
}
