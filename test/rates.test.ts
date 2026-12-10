// Market rates for views: the parser, the 6-hour cache, and the /api/rates route. No network: fetch is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server/main.ts";
import { marketRates, parseRates, RATES_URL } from "../src/server/rates.ts";

function table(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const rates: Record<string, number> = { USD: 1, EUR: 0.92, ARS: 1624.4, CLP: 1027.8, CZK: 22.4 };
  for (let i = 0; i < 20; i++) rates[`X${String.fromCharCode(65 + i)}Z`] = 2 + i;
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
