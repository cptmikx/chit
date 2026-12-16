// Market rates for views: the parser, the 6-hour cache, and the /api/rates route. No network: fetch is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server/main.ts";
import { spawnSync } from "node:child_process";
import { dayMirrorUrl, dayUrl, latestFactor, market, marketRates, oddOnes, parseDayRates, parseRates, RATES_URL, suspectMove } from "../src/server/rates.ts";
import { autoFx, marketRate } from "../src/core/convert.ts";
import { convertMinor } from "../src/core/money.ts";
import { Store } from "../src/server/store.ts";

/** Fiat currencies both fixtures carry at the same values (a table with more than 5 of them far off disagrees as a whole). */
const FIAT_FIX: Record<string, number> = { EUR: 0.92, ARS: 1624.4, CZK: 22.4, GBP: 0.79, JPY: 150, BRL: 5.4, MXN: 18, PEN: 3.7 };

function table(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const rates: Record<string, number> = { USD: 1, ...FIAT_FIX, CLP: 1027.8 };
  // 100 fillers: a table with fewer currencies is not trusted
  for (let i = 0; i < 100; i++) rates[`X${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`] = 2 + i;
  return { result: "success", base_code: "USD", time_last_update_unix: 1796860952, rates, ...extra };
}

test("parseRates: keeps only three-letter codes with positive numbers; refuses anything that is not the table", () => {
  const t = parseRates(table({ rates: { ...(table().rates as object), BAD1: 3, NEG: -1, STR: "1" } }));
  assert.ok(t);
  assert.equal(t.base, "USD");
  assert.equal(t.day, "2026-12-10");
  assert.equal(t.rates.ARS, 1624.4);
  assert.equal(t.rates.NEG, undefined);
  assert.equal(t.rates.STR, undefined);
  assert.equal((t.rates as Record<string, number>).BAD1, undefined);
  assert.match(t.source, /market rate/);
  assert.equal(parseRates(null), null);
  assert.equal(parseRates({ result: "error" }), null);
  assert.equal(parseRates(table({ base_code: "EUR" })), null);
  assert.equal(parseRates({ result: "success", base_code: "USD", rates: { USD: 1, EUR: 0.9 } }), null, "a table with only a few currencies is not trusted");
});

test("marketRates: one fetch per 6 hours; a failure keeps the last table; no table yet = null", async () => {
  let clock = 1_000_000;
  let calls = 0;
  let fail = true;
  const fake = (async (url: unknown) => {
    calls++;
    assert.equal(String(url), RATES_URL, "the request names no group and no person");
    if (fail) throw new Error("offline");
    return new Response(JSON.stringify(table()), { status: 200 });
  }) as typeof fetch;
  const get = marketRates(fake, () => clock);
  assert.equal(await get(), null);
  assert.equal(calls, 1);
  assert.equal(await get(), null, "no retry within 10 minutes");
  assert.equal(calls, 1);
  clock += 11 * 60 * 1000;
  fail = false;
  const first = await get();
  assert.equal(first?.rates.CLP, 1027.8);
  assert.equal(calls, 2);
  clock += 60 * 60 * 1000;
  assert.equal(await get(), first, "served from memory");
  assert.equal(calls, 2);
  clock += 6 * 60 * 60 * 1000;
  fail = true;
  assert.equal(await get(), first, "a failed refresh keeps the last table");
  assert.equal(calls, 3);
  // ...but not for ever: after three days of failed refreshes it is nobody's latest table any more
  clock += 3 * 24 * 60 * 60 * 1000;
  assert.equal(await get(), null, "a table older than three days is not served as the latest");
  fail = false;
  clock += 11 * 60 * 1000;
  assert.equal((await get())?.rates.CLP, 1027.8, "and it comes back with the next good fetch");
});

test("GET /api/rates: the table when the server has one, 404 when it has none; never a write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chit-rates-"));
  const parsed = parseRates(table());
  const withRates = await startServer({ port: 0, host: "127.0.0.1", dbPath: join(dir, "a.sqlite"), rates: async () => parsed });
  const without = await startServer({ port: 0, host: "127.0.0.1", dbPath: join(dir, "b.sqlite") });
  try {
    const res = await fetch(`${withRates.url}/api/rates`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /max-age=3600/);
    const body = (await res.json()) as { base: string; rates: Record<string, number> };
    assert.equal(body.base, "USD");
    assert.equal(body.rates.EUR, 0.92);
    assert.equal((await fetch(`${withRates.url}/api/rates`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${without.url}/api/rates`)).status, 404);
  } finally {
    await withRates.close();
    await without.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A dated file as the source serves it: lower-case codes, units per 1 USD. */
function dayFile(day: string, clp: number, change: Record<string, number> = {}): Record<string, unknown> {
  const usd: Record<string, number> = { usd: 1, clp, "1inch": 3.1, btc: 0.00001 };
  for (const [k, v] of Object.entries({ ...FIAT_FIX, ...change })) usd[k.toLowerCase()] = v;
  for (let i = 0; i < 100; i++) usd[`x${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`] = 2 + i;
  return { date: day, usd };
}

/** A fake of both dated hosts: `files` per day (404 when missing), `down` hosts throw. Counts every request. */
function fakeDated(files: Record<string, Record<string, unknown>>, down: { cdn?: boolean; mirror?: boolean; latest?: Record<string, unknown> } = {}) {
  const asked: string[] = [];
  const fetchImpl = (async (url: unknown) => {
    const u = String(url);
    asked.push(u);
    if (u === RATES_URL) {
      if (!down.latest) throw new Error("offline");
      return new Response(JSON.stringify(down.latest), { status: 200 });
    }
    const cdn = /currency-api@(\d{4}-\d{2}-\d{2})\//.exec(u)?.[1];
    const mirror = /^https:\/\/(\d{4}-\d{2}-\d{2})\.currency-api\.pages\.dev\//.exec(u)?.[1];
    if ((cdn && down.cdn) || (mirror && down.mirror)) throw new Error("offline");
    const day = cdn ?? mirror;
    const file = day ? files[day] : undefined;
    return file ? new Response(JSON.stringify(file), { status: 200 }) : new Response("Not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, asked };
}

const NOON_10 = Date.parse("2026-12-10T12:00:00Z");

test("parseDayRates: the dated file for exactly that day, three-letter codes upper-cased, USD 1, enough currencies", () => {
  const t = parseDayRates(dayFile("2026-12-08", 1028.51), "2026-12-08");
  assert.ok(t);
  assert.equal(t.day, "2026-12-08");
  assert.equal(t.rates.CLP, 1028.51);
  assert.equal(t.rates.USD, 1);
  assert.equal((t.rates as Record<string, number>)["1INCH"], undefined);
  assert.equal(t.rates.BTC, 0.00001);
  assert.match(t.source, /^market rate \(fawazahmed0 currency-api\)$/);
  assert.equal(parseDayRates(dayFile("2026-12-07", 1000), "2026-12-08"), null, "another day's file is not that day's");
  assert.equal(parseDayRates({ date: "2026-12-08", usd: { usd: 1, clp: 1000 } }, "2026-12-08"), null, "too few currencies");
  assert.equal(parseDayRates({ date: "2026-12-08", usd: { ...(dayFile("2026-12-08", 1).usd as object), usd: 2 } }, "2026-12-08"), null, "USD must be 1");
  assert.equal(parseDayRates("nope", "2026-12-08"), null);
});

/** The dated URLs asked for (the latest table, asked to corroborate, left out). */
const datedAsked = (asked: string[]) => asked.filter((u) => u !== RATES_URL);

test("market: a past day fetched once and kept in the database for good; the mirror when the first host is down; never a future or too early day", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chit-days-"));
  try {
    const store = Store.open(join(dir, "r.sqlite"));
    const src = fakeDated({ "2026-12-08": dayFile("2026-12-08", 1000), "2026-12-09": dayFile("2026-12-09", 1010) }, { cdn: true, latest: table() });
    const m = market({ fetchImpl: src.fetchImpl, now: () => NOON_10, store });
    const got = await m.days(["2026-12-08", "2026-12-09", "2026-12-12", "2023-01-01", "nonsense"]);
    assert.equal(got.get("2026-12-08")?.rates.CLP, 1000);
    assert.equal(got.get("2026-12-09")?.rates.CLP, 1010);
    assert.equal(got.get("2026-12-12"), null, "a day not yet begun anywhere: none, never asked");
    assert.equal(got.get("2023-01-01"), null, "before the source starts: none, never asked");
    assert.equal(got.get("nonsense"), null);
    assert.deepEqual(datedAsked(src.asked).sort(), [dayUrl("2026-12-08"), dayMirrorUrl("2026-12-08"), dayUrl("2026-12-09"), dayMirrorUrl("2026-12-09")].sort(), "the cdn (down), then the mirror; only a day in each URL");
    assert.equal(src.asked.filter((u) => u === RATES_URL).length, 1, "the latest table, once, to corroborate");
    assert.match(store.getRateDay("2026-12-09")?.checked ?? "", /^(latest table of 2026-12-\d\d|kept day 2026-12-08)$/, "kept with what corroborated it");
    const n = src.asked.length;
    await m.days(["2026-12-08", "2026-12-09"]);
    assert.equal(src.asked.length, n, "kept in memory");
    store.close();
    // a new process on the same database: from rate_days, no fetch at all
    const again = Store.open(join(dir, "r.sqlite"));
    const m2 = market({ fetchImpl: src.fetchImpl, now: () => NOON_10, store: again });
    assert.equal((await m2.days(["2026-12-08"])).get("2026-12-08")?.rates.CLP, 1000);
    assert.equal(src.asked.length, n, "kept for good in the database");
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("market: at most 20 missing days per call (newest first), the rest left for the next; one fetch for concurrent asks; a 404 day asked again only after an hour", async () => {
  let clock = NOON_10;
  const files: Record<string, Record<string, unknown>> = {};
  const days: string[] = [];
  for (let d = 1; d <= 25; d++) {
    const day = `2026-11-${String(d).padStart(2, "0")}`;
    days.push(day);
    files[day] = dayFile(day, 1000 + d);
  }
  const src = fakeDated(files, { latest: table() });
  const m = market({ fetchImpl: src.fetchImpl, now: () => clock });
  const first = await m.days(days);
  assert.equal(first.size, 20);
  assert.equal(first.has("2026-11-25"), true, "newest first");
  assert.equal(first.has("2026-11-05"), false, "not fetched this call: not known yet");
  const second = await m.days(days);
  assert.equal(second.size, 25);
  assert.equal(datedAsked(src.asked).length, 25, "each day asked once");

  // two views asking for the same new day at once: one request
  files["2026-11-30"] = dayFile("2026-11-30", 999);
  const [a, b] = await Promise.all([m.days(["2026-11-30"]), m.days(["2026-11-30"])]);
  assert.equal(a.get("2026-11-30")?.rates.CLP, 999);
  assert.equal(b.get("2026-11-30")?.rates.CLP, 999);
  assert.equal(src.asked.filter((u) => u.includes("2026-11-30")).length, 1);
  assert.equal((await m.days(["2026-11-30"])).get("2026-11-30")?.checked, "kept day 2026-11-25", "corroborated by a kept day near it");

  // a day with no file: none, from both hosts; not asked again within the hour, asked again after
  const gap = await m.days(["2026-11-29"]);
  assert.equal(gap.get("2026-11-29"), null);
  const asked = datedAsked(src.asked).length;
  await m.days(["2026-11-29"]);
  assert.equal(datedAsked(src.asked).length, asked);
  clock += 61 * 60 * 1000;
  files["2026-11-29"] = dayFile("2026-11-29", 998);
  assert.equal((await m.days(["2026-11-29"])).get("2026-11-29")?.rates.CLP, 998);
});

test("market: today with no dated file yet: the latest table stands for it; today's table is not kept for good", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chit-days-"));
  try {
    const store = Store.open(join(dir, "r.sqlite"));
    const latest = table();
    const src = fakeDated({}, { latest });
    const m = market({ fetchImpl: src.fetchImpl, now: () => NOON_10, store });
    const t = (await m.days(["2026-12-10"])).get("2026-12-10");
    assert.equal(t?.day, "2026-12-10");
    assert.equal(t?.rates.CLP, 1027.8);
    assert.match(t?.source ?? "", /exchangerate-api\.com/);
    assert.equal(store.getRateDay("2026-12-10"), undefined, "today's may still change: not kept");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("market: a day that has begun only east of UTC (UTC+14 at most) gets today's table, never a request for that day", async () => {
  // 12:00 UTC on 10 Dec: 11 Dec has begun in Kiritimati (UTC+14) and Auckland (UTC+13); 12 Dec nowhere
  const src = fakeDated({ "2026-12-10": dayFile("2026-12-10", 990) });
  const m = market({ fetchImpl: src.fetchImpl, now: () => NOON_10 });
  const got = await m.days(["2026-12-11", "2026-12-12"]);
  assert.equal(got.get("2026-12-11")?.rates.CLP, 990, "today's table");
  assert.equal(got.get("2026-12-11")?.day, "2026-12-11");
  assert.equal(got.get("2026-12-12"), null);
  assert.deepEqual(datedAsked(src.asked), [dayUrl("2026-12-10")], "only today's file was asked for");
  // 09:00 UTC: 11 Dec has not begun anywhere yet
  const early = market({ fetchImpl: src.fetchImpl, now: () => Date.parse("2026-12-10T09:00:00Z") });
  assert.equal((await early.days(["2026-12-11"])).get("2026-12-11"), null);
});

test("a table's sanity bounds: USD exactly 1, at least 100 currencies, each value within [1e-9, 1e9] (others left out)", () => {
  const ok = dayFile("2026-12-08", 1000);
  const usd = ok.usd as Record<string, number>;
  const t = parseDayRates({ date: "2026-12-08", usd: { ...usd, big: 2e9, tny: 1e-10, inf: Infinity } }, "2026-12-08");
  assert.ok(t);
  assert.equal(t.rates.BIG, undefined, "above 1e9: not believed");
  assert.equal(t.rates.TNY, undefined, "below 1e-9: not believed");
  assert.equal(t.rates.INF, undefined);
  assert.equal(t.rates.CLP, 1000);
  assert.equal(parseDayRates({ date: "2026-12-08", usd: { ...usd, usd: 1.0001 } }, "2026-12-08"), null, "USD must be exactly 1");
  const few = Object.fromEntries(Object.entries(usd).slice(0, 99));
  assert.equal(parseDayRates({ date: "2026-12-08", usd: { ...few, usd: 1 } }, "2026-12-08"), null, "fewer than 100 currencies");
  assert.equal(parseRates({ ...table(), rates: { USD: 1, EUR: 0.9, CLP: 1000 } }), null);
});

/** A kept day's row, as the market keeps one. */
function seed(store: Store, day: string, clp: number, checked = "latest table of 2026-12-01"): void {
  store.keepRateDay(day, "market rate (fawazahmed0 currency-api)", JSON.stringify(parseDayRates(dayFile(day, clp), day)!.rates), 0, checked);
}

/** A market over a fresh database; `latest`: the independent latest table (CLP 1027.8), or none (that host down). */
function corroborating(files: Record<string, Record<string, unknown>>, latest: boolean, prepare?: (s: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), "chit-days-"));
  const path = join(dir, "r.sqlite");
  const store = Store.open(path);
  prepare?.(store);
  const src = fakeDated(files, latest ? { latest: table() } : {});
  const logs: string[] = [];
  let clock = NOON_10;
  const m = market({ fetchImpl: src.fetchImpl, now: () => clock, store, log: (msg) => logs.push(msg) });
  return { m, store, src, logs, dir, path, later: (ms: number) => (clock += ms), done: () => (store.close(), rmSync(dir, { recursive: true, force: true })) };
}

const HOUR = 60 * 60 * 1000;
const BAD = "2026-12-08";
const GOOD = "2026-12-09";

/** Six fiat currencies 5x off: a table that disagrees as a whole (more than ODD_MAX). */
const SIX_OFF = { GBP: 3.95, JPY: 750, BRL: 27, MXN: 90, PEN: 18.5, CZK: 112 };

test("corroboration: one currency far off the latest table is left out and the rest kept; six or more far off: the table is refused; in either order the good table is kept", async () => {
  // the reviewer's case, now: CLP 5x off in an otherwise good table = kept without CLP
  const a = corroborating({ [BAD]: dayFile(BAD, 5000), [GOOD]: dayFile(GOOD, 1000) }, true);
  try {
    const bad = (await a.m.days([BAD])).get(BAD);
    assert.equal(bad?.rates.CLP, undefined, "CLP left out: an entry in CLP gets no market rate for that day");
    assert.equal(bad?.rates.EUR, 0.92, "the rest stands");
    assert.equal(bad?.checked, "latest table of 2026-12-10");
    assert.equal(JSON.parse(a.store.getRateDay(BAD)!.json).CLP, undefined, "kept without CLP");
    assert.deepEqual(a.logs, [`market table of ${BAD} (market rate (fawazahmed0 currency-api)): CLP left out (far off the latest table of 2026-12-10)`]);
    // the next day: the kept day lacks CLP, but CLP is checked against the latest table again (here: fine, so kept)
    const good = (await a.m.days([GOOD])).get(GOOD);
    assert.equal(good?.rates.CLP, 1000);
    assert.equal(good?.checked, "kept day 2026-12-08");
  } finally {
    a.done();
  }
  // a kept day that lacks a currency does not let a wrong value of it back in while the latest table answers
  const b = corroborating({ [BAD]: dayFile(BAD, 1000), [GOOD]: dayFile(GOOD, 5000) }, true, (st) => {
    const rates = parseDayRates(dayFile(BAD, 1000), BAD)!.rates;
    delete rates.CLP;
    st.keepRateDay(BAD, "market rate (fawazahmed0 currency-api)", JSON.stringify(rates), 0, "latest table of 2026-12-10");
  });
  try {
    const good = (await b.m.days([GOOD])).get(GOOD);
    assert.equal(good?.checked, "kept day 2026-12-08");
    assert.equal(good?.rates.CLP, undefined, "CLP 5x off the latest table: left out again, not taken back on the kept day's word");
  } finally {
    b.done();
  }
  // six currencies 5x off: refused as a whole, in both orders; the good table is kept
  for (const order of [[BAD, GOOD], [GOOD, BAD]]) {
    const c = corroborating({ [BAD]: dayFile(BAD, 1000, SIX_OFF), [GOOD]: dayFile(GOOD, 1000) }, true);
    try {
      const got = new Map<string, unknown>();
      for (const d of order) got.set(d, (await c.m.days([d])).get(d));
      assert.equal(got.get(BAD), null, `${order.join(" then ")}: six off: no rate for that day`);
      assert.equal(c.store.getRateDay(BAD), undefined, "never kept");
      assert.ok(c.store.getRateDay(GOOD), "the good one is kept");
      assert.match(c.logs.join("\n"), new RegExp(`^market table of ${BAD} \\(.+\\) not used: [A-Z]{3} (is more than 3x off the latest table of 2026-12-10|moved more than 3x against ${GOOD}, and is more than 3x off the latest table of 2026-12-10)$`, "m"));
    } finally {
      c.done();
    }
  }
  // a wrong day kept already (say, by an older build, six currencies off): the good neighbour is not refused; the
  // wrong one is dropped
  const d = corroborating({ [GOOD]: dayFile(GOOD, 1000) }, true, (st) =>
    st.keepRateDay(BAD, "market rate (fawazahmed0 currency-api)", JSON.stringify(parseDayRates(dayFile(BAD, 1000, SIX_OFF), BAD)!.rates), 0, "older build"),
  );
  try {
    assert.equal((await d.m.days([GOOD])).get(GOOD)?.rates.CLP, 1000, "kept");
    assert.ok(d.store.getRateDay(GOOD));
    assert.equal(d.store.getRateDay(BAD), undefined, "the wrong kept day is dropped from the database");
    assert.match(d.logs.join("\n"), new RegExp(`^market table of ${BAD} \\(.+\\) dropped: [A-Z]{3} is more than 3x off the latest table of 2026-12-10, and the table of ${GOOD} disagrees with it$`, "m"));
  } finally {
    d.done();
  }
});

test("corroboration, the real shape: two honest sources 100x apart on SYP and ZWL: those two are left out, the day is kept, CLP usable", async () => {
  const ref = table();
  (ref.rates as Record<string, number>).SYP = 121.7;
  (ref.rates as Record<string, number>).ZWL = 2;
  const dir = mkdtempSync(join(tmpdir(), "chit-days-"));
  try {
    const store = Store.open(join(dir, "r.sqlite"));
    const src = fakeDated({ [BAD]: dayFile(BAD, 1027.8, { SYP: 13008, ZWL: 66538 }) }, { latest: ref });
    const logs: string[] = [];
    const m = market({ fetchImpl: src.fetchImpl, now: () => NOON_10, store, log: (msg) => logs.push(msg) });
    const t = (await m.days([BAD])).get(BAD);
    assert.equal(t?.checked, "latest table of 2026-12-10", "kept");
    assert.equal(t?.rates.SYP, undefined);
    assert.equal(t?.rates.ZWL, undefined);
    assert.equal(t?.rates.CLP, 1027.8);
    assert.equal(marketRate(t!, "CLP", "USD"), "0.000972951936174", "CLP converts");
    assert.equal(marketRate(t!, "SYP", "USD"), undefined, "an entry in SYP gets no market rate for that day");
    assert.deepEqual(logs, [`market table of ${BAD} (market rate (fawazahmed0 currency-api)): SYP, ZWL left out (far off the latest table of 2026-12-10)`]);
    assert.deepEqual(Object.keys(JSON.parse(store.getRateDay(BAD)!.json)).filter((c) => c === "SYP" || c === "ZWL"), [], "kept without them");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(oddOnes({ SYP: 13008, ZWL: 66538, ZWG: 26, CLP: 1000 }, { SYP: 121.7, ZWL: 2, ZWG: 2600, CLP: 1000 }).sort(), ["SYP", "ZWG", "ZWL"], "ZWG is judged too");
});

test("corroboration: the latest table down: a day with nothing kept near it is used for the hour, never kept; a disagreement nothing can decide uses neither for an hour; agreeing kept days keep it as before", async () => {
  const a = corroborating({ [BAD]: dayFile(BAD, 1000) }, false);
  try {
    const t = (await a.m.days([BAD])).get(BAD);
    assert.equal(t?.rates.CLP, 1000, "used");
    assert.equal(t?.checked, undefined, "not corroborated");
    assert.equal(a.store.getRateDay(BAD), undefined, "not kept for good");
    const n = datedAsked(a.src.asked).length;
    await a.m.days([BAD]);
    assert.equal(datedAsked(a.src.asked).length, n, "this hour: from memory");
    a.later(HOUR + 1);
    await a.m.days([BAD]);
    assert.ok(datedAsked(a.src.asked).length > n, "after the hour: fetched again, another chance to corroborate it");
  } finally {
    a.done();
  }
  const b = corroborating({ [GOOD]: dayFile(GOOD, 1000) }, false, (st) =>
    st.keepRateDay(BAD, "market rate (fawazahmed0 currency-api)", JSON.stringify(parseDayRates(dayFile(BAD, 1000, SIX_OFF), BAD)!.rates), 0, "older build"),
  );
  try {
    assert.equal((await b.m.days([GOOD])).get(GOOD), null, "not used");
    assert.equal((await b.m.days([BAD])).get(BAD), null, "nor the kept one it disagrees with, for now");
    assert.ok(b.store.getRateDay(BAD), "nothing dropped on a guess");
    assert.equal(b.store.getRateDay(GOOD), undefined);
    assert.match(b.logs[0]!, new RegExp(`^market table of ${GOOD} \\(.+\\) and the kept table of ${BAD} disagree \\([A-Z]{3} more than 3x\\) and no latest table to decide: neither used for an hour$`));
    b.later(HOUR + 1);
    assert.equal((await b.m.days([BAD])).get(BAD)?.rates.GBP, 3.95, "after the hour the kept day is used again (until something decides)");
  } finally {
    b.done();
  }
  // no latest table, a kept day near it that agrees: kept as before (one currency off that kept day is left out)
  const c = corroborating({ [GOOD]: dayFile(GOOD, 5000) }, false, (st) => seed(st, BAD, 1000));
  try {
    const t = (await c.m.days([GOOD])).get(GOOD);
    assert.equal(t?.checked, "kept day 2026-12-08");
    assert.equal(t?.rates.CLP, undefined, "CLP 5x off the kept day: left out");
    assert.equal(t?.rates.EUR, 0.92);
  } finally {
    c.done();
  }
});

test("corroboration: kept days near it agree: kept; two kept days against it as a whole: refused; a crypto move is not judged; the bound against the latest table grows with the gap", async () => {
  const files = {
    "2026-12-09": dayFile("2026-12-09", 1900), // 1.9x the kept days: a real move can happen
    "2026-12-08": dayFile("2026-12-08", 1000, SIX_OFF), // six currencies 5x off both kept days
    "2026-12-03": { date: "2026-12-03", usd: { ...(dayFile("2026-12-03", 1000).usd as object), btc: 0.0001 } }, // crypto 10x
  };
  const a = corroborating(files, false, (st) => {
    seed(st, "2026-12-07", 1000);
    seed(st, "2026-12-06", 1000);
    seed(st, "2026-12-02", 1000);
  });
  try {
    const got = await a.m.days(["2026-12-09", "2026-12-08", "2026-12-03"]);
    assert.equal(got.get("2026-12-09")?.checked, "kept day 2026-12-07");
    assert.ok(a.store.getRateDay("2026-12-09"));
    assert.equal(got.get("2026-12-08"), null);
    assert.equal(a.store.getRateDay("2026-12-08"), undefined);
    assert.match(a.logs.join("\n"), /^market table of 2026-12-08 \(.+\) not used: [A-Z]{3} moved more than 3x against 2026-12-07 and 2026-12-06 and 2026-12-02$/m);
    assert.equal(got.get("2026-12-03")?.rates.BTC, 0.0001, "crypto is not judged");
  } finally {
    a.done();
  }
  assert.deepEqual(oddOnes({ CLP: 1000, EUR: 0.95 }, { CLP: 1000, EUR: 0.3 }), ["EUR"]);
  assert.equal(suspectMove({ CLP: 1000, EUR: 0.95 }, { CLP: 1000, EUR: 0.3 }), undefined, "one currency off: left out, not the table");
  assert.equal(suspectMove({ ...SIX_OFF, CLP: 1000 }, { ...FIAT_FIX, CLP: 1000 }), "GBP", "six off: the table disagrees");
  assert.deepEqual(oddOnes({ CLP: 1000 }, { CLP: 334 }), [], "2.99x is not more than 3x");
  assert.equal(latestFactor("2026-11-10", "2026-12-10"), 3, "30 days apart: 3x");
  assert.equal(latestFactor("2026-11-09", "2026-12-10"), 10, "31 days: 10x");
  assert.deepEqual(oddOnes({ ARS: 1500 }, { ARS: 300 }, latestFactor("2025-06-01", "2026-12-10")), [], "5x over 18 months: within 10x");
});

test("rates-drop-day: the operator drops a kept day; other days stay; never a new database", () => {
  const dir = mkdtempSync(join(tmpdir(), "chit-days-"));
  try {
    const path = join(dir, "r.sqlite");
    const store = Store.open(path);
    seed(store, "2026-12-07", 1000);
    seed(store, "2026-12-09", 1900);
    store.close();
    const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/rates-drop-day.ts", ...args], { encoding: "utf8" });
    const dropped = run(path, "2026-12-09");
    assert.equal(dropped.status, 0, dropped.stderr);
    assert.match(dropped.stdout, /^dropped the market table of 2026-12-09; restart the server to fetch it again$/m);
    assert.match(run(path, "2026-12-09").stdout, /^no market table kept for 2026-12-09$/m);
    assert.equal(run(path, "Dec 9").status, 2);
    assert.equal(run(join(dir, "none.sqlite"), "2026-12-09").status, 2, "never makes a new database");
    const again = Store.open(path);
    assert.equal(again.getRateDay("2026-12-09"), undefined);
    assert.ok(again.getRateDay("2026-12-07"), "other days stay");
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("market rates are exact to 12 significant digits: 0-, 2- and 3-decimal currencies, small and large rates, a large amount", () => {
  const t = { day: "2026-12-10", source: "market rate (test)", rates: { USD: 1, CLP: 1027.75, EUR: 0.92221011, KWD: 0.3071, BTC: 2.0777982e-5, VND: 25345.5 } };
  // each checked against an exact decimal division, rounded half to even
  assert.equal(marketRate(t, "CLP", "USD"), "0.000972999270251");
  assert.equal(marketRate(t, "USD", "CLP"), "1027.75");
  assert.equal(marketRate(t, "EUR", "CLP"), "1114.44234763");
  assert.equal(marketRate(t, "CLP", "KWD"), "0.000298808075894");
  assert.equal(marketRate(t, "BTC", "USD"), "48127.8692031");
  assert.equal(marketRate(t, "VND", "USD"), "0.0000394547355546", "16 decimals at most: 12 significant digits fit");
  // every rate is one the money code reads (no exponent, no float noise)
  for (const [a, b] of [["CLP", "USD"], ["EUR", "CLP"], ["CLP", "KWD"], ["VND", "USD"], ["BTC", "USD"]]) convertMinor(100, a!, b!, marketRate(t, a!, b!)!);
  // 0 decimals -> 2: 33,000 CLP = 32.11 USD; 0 -> 3: = 9.861 KWD; a large amount stays exact
  assert.equal(autoFx(t, "CLP", "USD", 33000, "2026-12-10")!.converted, 3211);
  assert.equal(autoFx(t, "CLP", "KWD", 33000, "2026-12-10")!.converted, 9861);
  assert.equal(autoFx(t, "CLP", "USD", 50_000_000_000, "2026-12-10")!.converted, 4_864_996_351);
  // with the old 4-decimal rounding EUR->CLP was 1114.4423: on 1,000,000.00 EUR that is 0.0476... CLP per EUR off
  assert.equal(autoFx(t, "EUR", "CLP", 100_000_000, "2026-12-10")!.converted, 1_114_442_348);
});
