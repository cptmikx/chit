// Usage counts (STATS_KEY, src/server/usage.ts): page opens one integer per UTC day and kind, the rest worked out from
// what the server stores anyway, read with a key that opens nothing else. A real server on a random port with a temp
// DB, software passkeys. Fixture people only: Ana, Ben, Cy, Dana.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { SignedEvent } from "../src/core/types.ts";
import { startServer, type Running } from "../src/server/main.ts";
import { LANDING_PER_MINUTE, STATS_DAYS, statsSettings } from "../src/server/usage.ts";
import { parseRoute } from "../web/links.ts";
import { makeGroup, makePasskey, type GroupBuilder, type TestPasskey } from "./helpers.ts";

const ORIGIN = "http://localhost:5173";
const CREATE_KEY = "test-create-key-0123456789abcdef0123456789";
const STATS_KEY = "test-stats-key-0123456789abcdef0123456789ab";
const WEB = fileURLToPath(new URL("../web/", import.meta.url));

const scratch = mkdtempSync(join(tmpdir(), "chit-usage-test-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
let dbCount = 0;
const dbPath = () => join(scratch, `db-${++dbCount}.sqlite`);

interface Env {
  running: Running;
  url: string;
  clock: { t: number };
  logs: Array<Record<string, unknown>>;
  db: string;
}

async function boot(o: { stats?: boolean; showcase?: string[]; landing?: string; at?: string; db?: string } = {}): Promise<Env> {
  const clock = { t: Date.parse(o.at ?? "2026-12-20T12:00:00.000Z") };
  const logs: Array<Record<string, unknown>> = [];
  const db = o.db ?? dbPath();
  const running = await startServer({
    port: 0,
    host: "127.0.0.1",
    dbPath: db,
    publicOrigin: ORIGIN,
    createKey: CREATE_KEY,
    webRoot: WEB,
    now: () => clock.t,
    log: (line) => logs.push(line),
    tabWrites: true,
    memberTabs: true,
    memberGroups: true,
    ...(o.stats === false ? {} : { statsKey: STATS_KEY }),
    ...(o.showcase ? { statsShowcase: o.showcase } : {}),
    ...(o.landing ? { statsLanding: o.landing } : {}),
  });
  return { running, url: running.url, clock, logs, db };
}

async function api(env: Env, path: string, init: { method?: string; headers?: Record<string, string>; json?: unknown } = {}) {
  const res = await fetch(`${env.url}${path}`, {
    method: init.method ?? "GET",
    headers: { ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
    ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body, text, headers: res.headers };
}

/** A record made on the server: its genesis sent with `headers` (none: a person's own start). */
async function started(env: Env, headers: Record<string, string>, o: { name?: string; tab?: string; passkey?: TestPasskey } = {}): Promise<GroupBuilder> {
  const g = await makeGroup({ start: new Date(env.clock.t).toISOString(), ...(o.name ? { name: o.name } : {}), ...(o.tab ? { tab: o.tab } : {}), ...(o.passkey ? { passkey: o.passkey } : {}) });
  const res = await api(env, "/api/groups", { method: "POST", headers, json: { event: g.events[0], view_key: g.viewKey } });
  assert.equal(res.status, 201, res.text);
  return g;
}

/** Passkey-signed events of a builder, sent as the dashboard sends them. */
async function post(env: Env, g: GroupBuilder, events: SignedEvent[]): Promise<void> {
  for (const event of events) {
    const res = await api(env, `/api/g/${g.group}/events`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { event } });
    assert.equal(res.status, 200, res.text);
  }
}

/** A group's page opening, as web/groupdata.ts asks for the record the first time. */
const open = (env: Env, g: GroupBuilder, how?: string, viewKey = g.viewKey) =>
  api(env, `/api/g/${g.group}/events?after=0`, { headers: { "x-view-key": viewKey, ...(how ? { "x-chit-open": how } : {}) } });

const stats = (env: Env, key: string | null = STATS_KEY) => api(env, "/api/stats", { headers: key === null ? {} : { "x-stats-key": key } });
const dayIn = (body: any, day: string) => (body.days as Array<Record<string, number | string>>).find((d) => d.day === day)!;

test("STATS_KEY unset: /api/stats and /stats are 404 like any unknown path, nothing is counted, no table is made", async (t) => {
  const env = await boot({ stats: false });
  let closed = false;
  t.after(() => (closed ? undefined : env.running.close()));
  const g = await started(env, { "x-create-key": CREATE_KEY });
  assert.equal((await open(env, g, "new")).status, 200);
  const unknown = await api(env, "/api/nothing-here");
  for (const key of [STATS_KEY, null, "anything"]) {
    const r = await stats(env, key);
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, unknown.body);
  }
  assert.equal((await api(env, "/stats")).status, 404);
  assert.equal(env.running.usage, undefined);
  await env.running.close();
  closed = true;
  const db = new DatabaseSync(env.db);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'stat_days'").get(), undefined);
});

test("the stats key: a wrong or missing one gets the create-code routes' answer, and it opens nothing else", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const refused = await api(env, "/api/create-codes", { headers: { "x-create-key": "wrong" } });
  assert.equal(refused.status, 401);
  for (const key of [null, "", "wrong", CREATE_KEY, `${STATS_KEY}x`, STATS_KEY.slice(0, -1)]) {
    const r = await stats(env, key);
    assert.equal(r.status, 401, `key ${key}`);
    assert.deepEqual(r.body, refused.body);
  }
  const ok = await stats(env);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal((await api(env, "/api/stats", { method: "POST", headers: { "x-stats-key": STATS_KEY } })).status, 405);
  // it can't create anything, nor list the create codes
  assert.equal((await api(env, "/api/create-codes", { headers: { "x-create-key": STATS_KEY } })).status, 401);
  const g = await makeGroup({ start: new Date(env.clock.t).toISOString() });
  assert.equal((await api(env, "/api/groups", { method: "POST", headers: { "x-create-key": STATS_KEY }, json: { event: g.events[0], view_key: g.viewKey } })).status, 401);

  // the page: the app's shell, kept by nothing (and the service worker never serves /stats)
  const page = await api(env, "/stats");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.text, /<meta name="referrer" content="no-referrer">/);
  const sw = readFileSync(join(WEB, "sw.js"), "utf8");
  const PAGE = new RegExp(/const PAGE = \/(.+)\/;/.exec(sw)![1]!);
  assert.equal(PAGE.test("/stats"), false);
  assert.equal(PAGE.test("/g/abcdefghijklmnop"), true);
  assert.deepEqual(parseRoute("/stats", `#${STATS_KEY}`), { kind: "stats", key: STATS_KEY });
});

test("only a successful first GET of events counts an open", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const g = await started(env, { "x-create-key": CREATE_KEY });
  const path = `/api/g/${g.group}/events`;
  const headers = { "x-view-key": g.viewKey, "x-chit-open": "new" };
  assert.equal((await api(env, path + "?after=-1", { headers })).status, 400);
  assert.equal((await api(env, path + "?after=1", { headers })).status, 200);
  assert.equal((await api(env, path + "?after=0", { headers, method: "HEAD" })).status, 200);
  t.mock.method(env.running.store, "pageAfter", () => { throw new Error("read failed"); }, { times: 1 });
  assert.equal((await open(env, g, "new")).status, 500);
  assert.equal((await stats(env)).body.days.at(-1).opens, 0);
  assert.equal((await open(env, g, "new")).status, 200);
  assert.equal((await stats(env)).body.days.at(-1).opens, 1);
});

test("the record counts last five minutes while opens stay live", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const scan = t.mock.method(env.running.store, "usageByDay");
  assert.equal((await stats(env)).body.totals.groups, 0);
  const g = await started(env, { "x-create-key": CREATE_KEY });
  await open(env, g, "new");
  env.clock.t += 5 * 60_000 - 1;
  const cached = (await stats(env)).body;
  assert.equal(scan.mock.callCount(), 1);
  assert.equal(cached.totals.groups, 0);
  assert.equal(cached.days.at(-1).by_key, 0);
  assert.equal(cached.days.at(-1).opens, 1);
  env.clock.t++;
  const fresh = (await stats(env)).body;
  assert.equal(scan.mock.callCount(), 2);
  assert.equal(fresh.totals.groups, 1);
  assert.equal(fresh.days.at(-1).by_key, 1);
  assert.equal(fresh.days.at(-1).opens, 1);
});

test("page opens land on their UTC day; the showcase is counted on its own line; other reads count nothing", async (t) => {
  const env = await boot({ at: "2026-12-20T23:58:00.000Z" });
  const shown = await started(env, { "x-create-key": CREATE_KEY }, { name: "Sample trip" });
  const other = await started(env, { "x-create-key": CREATE_KEY }, { name: "Patagonia" });
  await env.running.close();
  // the showcase is set at the start, as STATS_SHOWCASE is
  const again = await boot({ at: "2026-12-20T23:59:00.000Z", db: env.db, showcase: [shown.group] });
  let closed = false;
  t.after(() => (closed ? undefined : again.running.close()));
  assert.equal((await open(again, shown, "new")).status, 200);
  assert.equal((await open(again, shown, "seen")).status, 200);
  assert.equal((await open(again, other, "new")).status, 200);
  // a pull, the start page's look, a header that says something else, a wrong view key: nothing
  assert.equal((await open(again, other)).status, 200);
  assert.equal((await api(again, `/api/g/${other.group}/events?after=1`, { headers: { "x-view-key": other.viewKey } })).status, 200);
  assert.equal((await open(again, other, "yes")).status, 200);
  assert.equal((await open(again, shown, "new", "wrong-view-key-0123456789")).status, 401);
  again.clock.t = Date.parse("2026-12-21T00:00:30.000Z");
  assert.equal((await open(again, other, "seen")).status, 200);

  const r = await stats(again);
  assert.equal(r.status, 200);
  assert.equal(r.body.days.length, STATS_DAYS);
  assert.equal(r.body.days[0].day, "2026-11-22");
  assert.equal(r.body.days.at(-1).day, "2026-12-21");
  assert.equal(r.body.showcase, 1);
  assert.deepEqual(
    [dayIn(r.body, "2026-12-20").opens, dayIn(r.body, "2026-12-20").showcase_opens, dayIn(r.body, "2026-12-20").showcase_new],
    [3, 2, 1],
  );
  assert.deepEqual([dayIn(r.body, "2026-12-21").opens, dayIn(r.body, "2026-12-21").showcase_opens, dayIn(r.body, "2026-12-21").showcase_new], [1, 0, 0]);
  for (const d of r.body.days.slice(0, -2)) assert.equal(d.opens + d.showcase_opens + d.showcase_new, 0, d.day);

  // written once, and only day, kind and a number: the same answer after the write, and after a restart
  await again.running.close();
  closed = true;
  const reopened = await boot({ at: new Date(again.clock.t).toISOString(), db: again.db, showcase: [shown.group] });
  t.after(() => reopened.running.close());
  assert.deepEqual((await stats(reopened)).body, r.body);
  const file = new DatabaseSync(again.db);
  t.after(() => file.close());
  assert.deepEqual(file.prepare("SELECT name FROM pragma_table_info('stat_days') ORDER BY cid").all().map((c: any) => c.name), ["day", "kind", "n"]);
  assert.deepEqual(
    file.prepare("SELECT day, kind, n FROM stat_days ORDER BY day, kind").all().map((x: any) => `${x.day} ${x.kind} ${x.n}`),
    ["2026-12-20 opens 3", "2026-12-20 showcase_new 1", "2026-12-20 showcase_opens 2", "2026-12-21 opens 1"],
  );
});

test("the counts read from stored data: groups by how they started, tabs, joins, entries, totals; and never a name or an id", async (t) => {
  const env = await boot({ at: "2026-12-19T10:00:00.000Z" });
  t.after(() => env.running.close());
  const anaKey = await makePasskey();
  // day one: a group with the create key (Ben joins, Ana logs a taxi) and one with a create code
  const byKey = await started(env, { "x-create-key": CREATE_KEY }, { name: "Patagonia", passkey: anaKey });
  const { member, inviteSeed } = await byKey.invite("Ben");
  await byKey.join(member, inviteSeed);
  await post(env, byKey, byKey.events.slice(1));
  const taxi = await byKey.expense(byKey.admin, { desc: "Taxi to the port", date: "2026-12-19", currency: "EUR", total: 9876543, paid: [{ m: "m1", amt: 9876543 }], owed: [{ m: "m1", amt: 4938272 }, { m: "m2", amt: 4938271 }] });
  await env.running.store.append(byKey.group, async () => taxi);
  const code = await api(env, "/api/create-codes", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: { label: "for Dana" } });
  const byCode = await started(env, { "x-create-code": code.body.code }, { name: "Dana's flat" });
  // day two: Ana starts a group and a tab with her own passkey; a tab with the create key
  env.clock.t = Date.parse("2026-12-20T10:00:00.000Z");
  const byMember = await started(env, {}, { name: "Rio Carnival", passkey: anaKey });
  const ownTab = await started(env, {}, { tab: "Cy", passkey: anaKey });
  const keyTab = await started(env, { "x-create-key": CREATE_KEY }, { tab: "Dana" });
  await open(env, byKey, "seen");

  const r = await stats(env);
  assert.equal(r.status, 200, r.text);
  const one = dayIn(r.body, "2026-12-19");
  const two = dayIn(r.body, "2026-12-20");
  assert.deepEqual([one.by_key, one.by_code, one.by_member, one.tabs, one.joins, one.entries], [1, 1, 0, 0, 1, 5]);
  assert.deepEqual([two.by_key, two.by_code, two.by_member, two.tabs, two.joins, two.entries], [0, 0, 1, 2, 0, 3]);
  assert.equal(two.opens, 1);
  assert.deepEqual(r.body.totals, { groups: 3, tabs: 2, members: 6, entries: 8 });
  for (const d of r.body.days) if (d.day < "2026-12-19") assert.equal(d.entries + d.joins + d.by_key + d.tabs, 0, d.day);

  // nothing about any one group: no id, view key, name, person, amount, label or text
  const all = [byKey, byCode, byMember, ownTab, keyTab];
  const words = [
    ...all.flatMap((g) => [g.group, g.viewKey]),
    "Patagonia", "Dana's flat", "Dana", "Rio Carnival", "Cy", "Ana", "Ben", "Taxi", "9876543", "4938272", "EUR", "for Dana", "Claude connector", "m1", "m2",
  ];
  for (const w of words) assert.equal(r.text.includes(w), false, `the answer holds ${w}`);
  assert.deepEqual(Object.keys(r.body).sort(), ["days", "landing", "showcase", "totals"]);
  assert.deepEqual(Object.keys(r.body.days[0]).sort(), ["by_code", "by_key", "by_member", "day", "entries", "joins", "landing", "opens", "showcase_new", "showcase_opens", "tabs"]);
});

test("a counter write that fails never fails a request: logged once, kept, written later, never twice", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const g = await started(env, { "x-create-key": CREATE_KEY });
  const store = env.running.store;
  const usage = env.running.usage!;
  store.addStatDays = () => {
    throw new Error("disk I/O error at a secret place");
  };
  assert.equal((await open(env, g, "new")).status, 200);
  usage.flush();
  assert.equal((await open(env, g, "seen")).status, 200);
  usage.flush();
  const lines = env.logs.filter((l) => l.route === "stats");
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.error, "Error");
  assert.equal(JSON.stringify(lines).includes("secret place"), false);
  // still answered meanwhile, with what waits
  const meanwhile = await stats(env);
  assert.equal(meanwhile.status, 200);
  assert.equal(dayIn(meanwhile.body, "2026-12-20").opens, 2);
  // the disk is back: written once
  delete (store as { addStatDays?: unknown }).addStatDays;
  usage.flush();
  assert.equal(dayIn((await stats(env)).body, "2026-12-20").opens, 2);
  usage.flush();
  assert.equal(dayIn((await stats(env)).body, "2026-12-20").opens, 2);
  assert.equal(env.logs.filter((l) => l.route === "stats").length, 1);
});

const LANDING = "https://ana.example";
/** The landing page opening, as pitch/index.html says it. */
const land = (env: Env, origin: string | null = LANDING, init: { method?: string; json?: unknown } = {}) =>
  api(env, "/api/landing", { method: "POST", ...init, headers: origin === null ? {} : { origin } });

test("landing page visits: 404 like any unknown path without STATS_LANDING, or without STATS_KEY", async (t) => {
  const env = await boot();
  const off = await boot({ stats: false, landing: LANDING });
  t.after(() => Promise.all([env.running.close(), off.running.close()]));
  for (const e of [env, off]) {
    const unknown = await api(e, "/api/nothing-here", { method: "POST" });
    const r = await land(e);
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, unknown.body);
  }
  const r = (await stats(env)).body;
  assert.equal(r.landing, false);
  assert.equal(r.days.at(-1).landing, 0);
});

test("a landing page visit adds one to that UTC day's number and changes nothing else; only from the page's origin", async (t) => {
  const env = await boot({ landing: LANDING, at: "2026-12-20T23:59:00.000Z" });
  let closed = false;
  t.after(() => (closed ? undefined : env.running.close()));
  const before = (await stats(env)).body;
  assert.equal(before.landing, true);
  const ok = await land(env);
  assert.equal(ok.status, 204);
  assert.equal(ok.text, "");
  assert.equal(ok.headers.get("access-control-allow-origin"), LANDING);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.get("set-cookie"), null);
  assert.equal(env.logs.some((l) => l.route === "api.landing"), false); // no line that says when a visit came
  assert.equal((await land(env, LANDING, { json: { day: "2026-12-01", kind: "opens", n: 1000 } })).status, 204); // what it carries is not read
  // another site, none, a lookalike, another method: nothing
  for (const origin of [null, "null", "https://ben.example", `${LANDING}.evil.example`, "http://ana.example", `${LANDING}/`]) {
    const r = await land(env, origin);
    assert.equal(r.status, 403, String(origin));
    assert.equal(r.headers.get("access-control-allow-origin"), null);
  }
  assert.equal((await api(env, "/api/landing", { headers: { origin: LANDING } })).status, 405);
  assert.equal((await land(env, LANDING, { method: "OPTIONS" })).status, 405);
  env.clock.t = Date.parse("2026-12-21T00:00:10.000Z");
  assert.equal((await land(env)).status, 204);

  const after = (await stats(env)).body;
  assert.equal(dayIn(after, "2026-12-20").landing, 2);
  assert.equal(dayIn(after, "2026-12-21").landing, 1);
  assert.deepEqual(after.totals, before.totals);
  for (const d of after.days) assert.equal(d.opens + d.showcase_opens + d.showcase_new + d.entries + d.joins, 0, d.day);
  await env.running.close();
  closed = true;
  const file = new DatabaseSync(env.db);
  t.after(() => file.close());
  assert.deepEqual(
    file.prepare("SELECT day, kind, n FROM stat_days ORDER BY day, kind").all().map((x: any) => `${x.day} ${x.kind} ${x.n}`),
    ["2026-12-20 landing 2", "2026-12-21 landing 1"],
  );
});

test("landing page visits past the minute's cap are answered and not counted; the next minute counts again", async (t) => {
  const env = await boot({ landing: LANDING });
  t.after(() => env.running.close());
  const usage = env.running.usage!;
  for (let i = 0; i < LANDING_PER_MINUTE - 1; i++) usage.landed();
  for (let i = 0; i < 3; i++) assert.equal((await land(env)).status, 204);
  assert.equal((await stats(env)).body.days.at(-1).landing, LANDING_PER_MINUTE);
  env.clock.t += 60_000;
  assert.equal((await land(env)).status, 204);
  assert.equal((await stats(env)).body.days.at(-1).landing, LANDING_PER_MINUTE + 1);
});

test("statsSettings: a key of 32+ characters that isn't the create key; showcase entries are group ids", () => {
  assert.equal(statsSettings(undefined, "abcdefghijklmnop"), undefined);
  assert.equal(statsSettings("  ", undefined), undefined);
  assert.throws(() => statsSettings("short", undefined), /at least 32/);
  assert.throws(() => statsSettings(CREATE_KEY, undefined, CREATE_KEY), /not be the CREATE_KEY/);
  assert.throws(() => statsSettings(STATS_KEY, "abcdefghijklmnop, not a group!"), /group id/);
  assert.deepEqual(statsSettings(` ${STATS_KEY} `, " abcdefghijklmnop ,, abcdefghijklmnop,ABCDEFGHIJKLMNOP_-", CREATE_KEY), {
    key: STATS_KEY,
    showcase: ["abcdefghijklmnop", "ABCDEFGHIJKLMNOP_-"],
  });
  // the landing page: its origin only, which is what a browser sends
  assert.deepEqual(statsSettings(STATS_KEY, undefined, CREATE_KEY, " https://Ana.example/chit/ "), { key: STATS_KEY, showcase: [], landing: LANDING });
  assert.equal(statsSettings(undefined, undefined, CREATE_KEY, LANDING), undefined);
  for (const bad of ["ana.example", "on", "file:///home", "null"]) assert.throws(() => statsSettings(STATS_KEY, undefined, CREATE_KEY, bad), /STATS_LANDING/);
});
