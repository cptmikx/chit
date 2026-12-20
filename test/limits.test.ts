// What one person, or someone with only a group's link, can use up: room in a record, memory, an hour's slots.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64, canonical } from "../src/core/codec.ts";
import type { SignedEvent } from "../src/core/types.ts";
import { cappedText } from "../src/server/capped.ts";
import { checkTx } from "../src/server/chainscan/index.ts";
import { EVENTS_PAGE_BYTES, LIVE_LINKS_PER_MEMBER, Lanes, MCP_ANSWER_BYTES, MCP_BATCH, MCP_WAITING, RECORD_PAGE_BYTES, WriteLimiter } from "../src/server/limits.ts";
import { startServer, type StartOptions } from "../src/server/main.ts";
import { dayUrl, market, marketRates } from "../src/server/rates.ts";
import { FullError, Store, TooLargeError } from "../src/server/store.ts";
import { makeGroup, makePasskey, pubOf, randomSeed, type GroupBuilder, type MemberCtx } from "./helpers.ts";

const scratch = mkdtempSync(join(tmpdir(), "chit-limits-test-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
let files = 0;
const dbFile = () => join(scratch, `t-${++files}.sqlite`);
const KEY = "k".repeat(40);

const lunch = (who: string, note?: string) => ({ desc: "Lunch", date: "2026-12-18", currency: "EUR", total: 1200, paid: [{ m: who, amt: 1200 }], owed: [{ m: who, amt: 1200 }], ...(note ? { note } : {}) });
/** about 36 KB */
const long = (who: string) => ({ ...lunch(who), total: 60, paid: [{ m: who, amt: 60 }], owed: [{ m: who, amt: 60 }], items: Array.from({ length: 60 }, () => ({ label: "語".repeat(190), amt: 1, for: [who] })) });

/** The builder's events, put in a file as a server would have stored them. */
function stored(path: string, ...groups: GroupBuilder[]): void {
  Store.open(path).close();
  const db = new DatabaseSync(path);
  for (const g of groups) {
    db.prepare("INSERT INTO groups (id, view_key, created_at) VALUES (?, ?, ?)").run(g.group, g.viewKey, g.events[0]!.ts);
    db.exec("BEGIN");
    for (const [i, e] of g.events.entries()) {
      const hash = i + 1 < g.events.length ? g.events[i + 1]!.prev! : g.state.head.hash;
      db.prepare("INSERT INTO events (group_id, seq, hash, json) VALUES (?, ?, ?, ?)").run(g.group, e.seq, hash, canonical(e));
    }
    db.exec("COMMIT");
  }
  db.close();
}

async function boot(o: Partial<StartOptions> & { g: GroupBuilder; db?: string }) {
  const { g, db, ...rest } = o;
  const path = db ?? dbFile();
  if (!db) stored(path, g);
  const running = await startServer({ port: 0, host: "127.0.0.1", dbPath: path, publicOrigin: g.origin, createKey: KEY, now: () => Date.parse(g.state.head.ts) + 1000, log: () => {}, ...rest });
  const mcp = async (seed: Uint8Array, body: unknown) => {
    const res = await fetch(`${running.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${b64(seed)}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, size: Buffer.byteLength(text), body: JSON.parse(text) as any };
  };
  const tool = (seed: Uint8Array, name: string, args: Record<string, unknown> = {}, id = 1) => mcp(seed, toolCall(name, args, id));
  return { running, url: running.url, mcp, tool };
}
const toolCall = (name: string, args: Record<string, unknown>, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

// ---------------------------------------------------------------- the hour's slots

test("a refused write gives back its own slot, not another's; a slot taken late is never held by a request that fails", async () => {
  const clock = { t: 0 };
  const limiter = new WriteLimiter(2, () => clock.t);
  const full = () => new Error("full");
  let fail!: () => void;
  const first = limiter.counted("g", full, () => new Promise<void>((_, reject) => (fail = () => reject(new Error("no")))));
  clock.t = 1_800_000;
  await limiter.counted("g", full, async () => {});
  fail();
  await assert.rejects(first, /no/);
  // the failed one was from the start of the hour; the one that stands is half an hour younger
  clock.t = 3_600_001;
  assert.ok(limiter.take("g"));
  assert.equal(limiter.take("g"), null);

  const late = new WriteLimiter(1, () => 0);
  const waiting = Array.from({ length: 50 }, () => late.admitted("all", full, () => new Promise((_, reject) => setTimeout(() => reject(new Error("not allowed")), 5))));
  assert.equal(await late.admitted("all", full, async (admit) => (admit(), "made")), "made");
  for (const w of waiting) await assert.rejects(w, /not allowed/);
  await assert.rejects(late.admitted("all", full, async (admit) => admit()), /full/);
});

test("Lanes: at most n at a time per person, in order; a line that is too long is refused, and others are not held up", async () => {
  const lanes = new Lanes(2, 3);
  let busy = 0;
  let most = 0;
  const order: number[] = [];
  const job = (i: number) => lanes.run("ana", async () => {
    most = Math.max(most, ++busy);
    await new Promise((r) => setTimeout(r, 2));
    busy--;
    order.push(i);
  });
  const all = [0, 1, 2, 3, 4].map(job);
  await assert.rejects(lanes.run("ana", async () => {}, () => new Error("busy")), /busy/);
  assert.equal(await lanes.run("ben", async () => "at once"), "at once");
  assert.equal(order.length, 0);
  await Promise.all(all);
  assert.deepEqual([most, order], [2, [0, 1, 2, 3, 4]]);
});

// ---------------------------------------------------------------- room in a record

test("a record takes entries up to its size and count, one person at most their share; taking rights away always fits", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const size = (e: SignedEvent) => Buffer.byteLength(canonical(e));
  const base = g.events.reduce((n, e) => n + size(e), 0);
  const start = g.events.length;
  const path = dbFile();
  stored(path, g);

  // by size: room for about six long entries, three of them by one person
  const one = size(await g.sign(g.next("m1", "expense", long("m1") as never), g.admin));
  const store = Store.open(path, { limits: { groupBytes: base + 6.5 * one } });
  const put = async (by: MemberCtx, body: unknown) => {
    const e = await g.sign(g.next(by.id, "expense", body as never), by);
    await store.append(g.group, async () => e); // refused: the builder goes on from where the store is
    await g.append(e);
  };
  for (let i = 0; i < 3; i++) await put(g.admin, long("m1"));
  await assert.rejects(put(g.admin, long("m1")), (e: Error) => e instanceof FullError && /^Ana has used the room one person can have .* The others can still add entries\.$/.test(e.message));
  for (let i = 0; i < 2; i++) await put(ben, long("m2"));
  await put(ben, lunch("m2"));
  const revoke = await g.sign(g.next("m1", "revoke", { key: await pubOf(g.admin.seed) } as never), { id: "m1", passkey: g.admin.passkey });
  await store.append(g.group, async () => revoke);
  await g.append(revoke);
  assert.equal((await store.state(g.group)).head.hash, g.state.head.hash);
  store.close();

  // a record that is over a limit already (made before there was one): read as ever, nothing added, and it says why
  const full = Store.open(path, { limits: { groupEvents: start } });
  assert.equal((await full.state(g.group)).entries.length, 6);
  assert.equal(full.eventsAfter(g.group, 0, 500).events.length, g.events.length);
  const more = await g.sign(g.next("m2", "expense", lunch("m2") as never), ben);
  await assert.rejects(full.append(g.group, async () => more), (e: Error) => e instanceof FullError && /^This group is full .* It stays readable; start a new group to go on\.$/.test(e.message));
  await assert.rejects(full.appendMany(g.group, async (_, apply) => void (await apply(more))), FullError);
  const remove = await g.signPasskey(g.next("m1", "remove_member", { member: "m2" } as never), g.admin.passkey);
  await full.append(g.group, async () => remove);
  full.close();
});

test("a person has at most so many working links in a group; revoking one makes room, and the other people's don't count", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const path = dbFile();
  stored(path, g);
  const store = Store.open(path);
  const link = async (by: MemberCtx) => {
    const e = await g.signPasskey(g.next(by.id, "delegate", { key: await pubOf(randomSeed()), label: "Claude connector", expires: new Date(Date.parse(g.state.head.ts) + 86_400_000).toISOString() } as never), by.passkey);
    await store.append(g.group, async () => e);
    await g.append(e);
  };
  for (let i = 1; i < LIVE_LINKS_PER_MEMBER; i++) await link(g.admin); // the first came with the group
  await assert.rejects(link(g.admin), /Ana has 10 connector links here that still work.*Revoke one/);
  await link(ben);
  const revoke = await g.signPasskey(g.next("m1", "revoke", { key: await pubOf(g.admin.seed) } as never), g.admin.passkey);
  await store.append(g.group, async () => revoke);
  await g.append(revoke);
  await link(g.admin);
  store.close();
});

// ---------------------------------------------------------------- memory

test("folded records are dropped by size, the least used first; who may do what is remembered, also inside a write", async () => {
  const shared = randomSeed();
  const groups = await Promise.all([0, 1, 2].map((i) => makeGroup({ name: `Trip ${i}` })));
  for (const g of groups) for (let i = 0; i < 4; i++) await g.expense(g.admin, long("m1") as never);
  const path = dbFile();
  stored(path, ...groups);
  const store = Store.open(path, { limits: { cacheBytes: 350_000 } }); // room for two of the three
  const kept = () => [...(store as unknown as { cache: Map<string, unknown> }).cache.keys()].map((id) => groups.findIndex((g) => g.group === id));
  for (const g of groups) assert.equal((await store.state(g.group)).entries.length, 4);
  assert.deepEqual(kept(), [1, 2]);
  await store.state(groups[1]!.group); // used again: the other one is the next to go
  await store.state(groups[0]!.group);
  assert.deepEqual(kept(), [1, 0]);
  assert.equal((await store.state(groups[2]!.group)).head.hash, groups[2]!.state.head.hash);
  // a link revoked in a group that was dropped since is not taken for a live one, nor a live one for a dead one
  const [a, b] = [groups[0]!, groups[1]!];
  const revoke = await a.signPasskey(a.next("m1", "revoke", { key: await pubOf(a.admin.seed) } as never), a.admin.passkey);
  await store.append(a.group, async () => revoke);
  for (const g of [groups[1]!, groups[2]!]) await store.state(g.group);
  assert.equal(kept().includes(0), false);
  const at = new Date(Date.parse(b.state.head.ts) + 1000).toISOString();
  assert.equal(await store.linkReach(await pubOf(a.admin.seed), at), null);
  assert.notEqual(await store.linkReach(await pubOf(b.admin.seed), at), null);
  assert.equal((await store.rights(a.group)).entries.length, 0);
  assert.equal(await store.linkReach(await pubOf(shared), at), null);
  store.close();
});

test("a record too large for this server's memory is never folded, at start or later; its pages are still read and the other groups work", async (t) => {
  const big = await makeGroup({ name: "Big" });
  for (let i = 0; i < 6; i++) await big.expense(big.admin, long("m1") as never);
  const small = await makeGroup({ name: "Small" });
  const path = dbFile();
  stored(path, big, small);
  const store = Store.open(path, { limits: { foldBytes: 200_000 } });
  await assert.rejects(store.state(big.group), TooLargeError);
  assert.equal(store.eventsAfter(big.group, 0, 500).events.length, 7);
  assert.equal((await store.state(small.group)).name, "Small");
  store.close();

  // twelve thousand ordinary rows are far below it: the group opens, and takes the next one
  const long12 = await makeGroup({ name: "Long" });
  for (let i = 1; i < 12_000; i++) await long12.expense(long12.admin, lunch("m1", "Split equally, tip included") as never);
  const db = dbFile();
  stored(db, long12);
  const env = await boot({ g: long12, db });
  t.after(() => env.running.close());
  const r = await env.tool(long12.admin.seed, "chit_add_expense", { desc: "Taxi", currency: "EUR", total: "9", split_equally: ["Ana"], confirmed: true });
  assert.equal(r.body.result.structuredContent.seq ?? r.body.result.structuredContent.entry?.seq, 12_001, r.body.result.content[0].text);
});

test("a link in two groups, one of them too large to be read: a write that names no group is never saved in the other one unasked", async (t) => {
  const a = await makeGroup({ name: "Flat" });
  const b = await makeGroup({ name: "Old trip" });
  const path = dbFile();
  stored(path, a, b);
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO events (group_id, seq, hash, json) VALUES (?, 2, 'x', printf('%.*c', 68000000, 'x'))").run(b.group);
  db.close();
  // the same link, let into the first group too
  const running = await startServer({ port: 0, host: "127.0.0.1", dbPath: path, publicOrigin: a.origin, createKey: KEY, linkReuse: true, now: () => Date.parse(a.state.head.ts) + 1000, log: () => {} });
  t.after(() => running.close());
  const index = new DatabaseSync(path);
  index.prepare("INSERT OR IGNORE INTO session_groups (key, group_id) VALUES (?, ?)").run(await pubOf(a.admin.seed), b.group);
  index.close();
  const call = async (args: Record<string, unknown>) => {
    const res = await fetch(`${running.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${b64(a.admin.seed)}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(toolCall("chit_add_expense", args)) });
    return ((await res.json()) as any).result;
  };
  const taxi = { desc: "Taxi", currency: "EUR", total: "9", split_equally: ["Ana"], confirmed: true };
  const asked = await call(taxi);
  assert.notEqual(asked.structuredContent.status, "recorded", asked.content[0].text);
  assert.equal((await call({ ...taxi, group: "Flat" })).structuredContent.status, "recorded");
});

// ---------------------------------------------------------------- answers

test("pages go by size as well as by number, whole events only, and say when more follow", async (t) => {
  const g = await makeGroup();
  const n = 40;
  for (let i = 0; i < n; i++) await g.expense(g.admin, long("m1") as never);
  const env = await boot({ g });
  t.after(() => env.running.close());
  const get = async (after: number) => {
    const text = await (await fetch(`${env.url}/api/g/${g.group}/events?after=${after}`, { headers: { "x-view-key": g.viewKey } })).text();
    return { size: Buffer.byteLength(text), ...(JSON.parse(text) as { events: SignedEvent[]; more: boolean; head: { seq: number; hash: string } }) };
  };
  const all: SignedEvent[] = [];
  let pages = 0;
  for (let more = true; more; pages++) {
    const page = await get(all.length);
    assert.ok(page.size < EVENTS_PAGE_BYTES + 1000, String(page.size));
    assert.equal(page.head.hash, g.state.head.hash);
    all.push(...page.events);
    more = page.more;
  }
  assert.ok(pages > 1);
  assert.deepEqual(all, g.events);
  assert.deepEqual((({ events, more }) => ({ events, more }))(await get(n + 1)), { events: [], more: false });

  // chit_record: the same over the connector, the record once, every page of it
  const rec = await env.tool(g.admin.seed, "chit_record");
  assert.ok(rec.size < RECORD_PAGE_BYTES * 1.2, String(rec.size));
  assert.equal(rec.body.result.structuredContent, undefined);
  const first = JSON.parse(rec.body.result.content[0].text);
  assert.deepEqual(first.events, g.events.slice(0, first.events.length));
  assert.deepEqual([first.more, first.next_after_seq, first.record_head.hash], [true, first.events.length, g.state.head.hash]);
  const record: SignedEvent[] = [];
  for (let page: any = first; ; page = JSON.parse((await env.tool(g.admin.seed, "chit_record", { after_seq: page.next_after_seq })).body.result.content[0].text)) {
    record.push(...page.events);
    if (!page.more) break;
  }
  assert.deepEqual(record, g.events);
  // chit_history: newest first, no row twice and none left out
  const seqs: number[] = [];
  let before: number | undefined;
  let turns = 0;
  do {
    const h = (await env.tool(g.admin.seed, "chit_history", { limit: 200, ...(before ? { before_seq: before } : {}) })).body.result.structuredContent;
    assert.equal(h.next_before_seq ?? h.entries.at(-1).seq, h.entries.at(-1).seq);
    seqs.push(...h.entries.map((e: { seq: number }) => e.seq));
    before = h.next_before_seq;
    turns++;
  } while (before);
  assert.ok(turns > 1);
  assert.deepEqual(seqs, Array.from({ length: n }, (_, i) => n + 1 - i));
  // one entry is a page of its own when it is larger than one
  const store = Store.open(":memory:");
  await store.createGroup(g.events[0]!, g.viewKey, g.events[0]!.ts);
  await store.append(g.group, async () => g.events[1]!);
  assert.deepEqual([store.eventsAfter(g.group, 0, 500, 10).events.length, store.eventsAfter(g.group, 1, 500, 10).events[0]!.seq], [1, 2]);
  store.close();
});

test("one request asks for a few things at most: a longer batch is refused whole, and a large answer ends it", async (t) => {
  const g = await makeGroup();
  for (let i = 0; i < 12; i++) await g.expense(g.admin, long("m1") as never);
  const env = await boot({ g });
  t.after(() => env.running.close());
  const calls = (n: number) => Array.from({ length: n }, (_, i) => toolCall("chit_record", {}, i + 1));
  const over = await env.mcp(g.admin.seed, calls(MCP_BATCH + 1));
  assert.deepEqual([over.status, over.body.error.code], [400, -32600]);
  const batch = await env.mcp(g.admin.seed, calls(MCP_BATCH));
  assert.equal(batch.status, 200);
  assert.ok(batch.size < MCP_ANSWER_BYTES + 2 * RECORD_PAGE_BYTES, String(batch.size));
  const refused = (batch.body as any[]).filter((r) => r.result.isError);
  assert.ok(refused.length > 0 && refused.length < MCP_BATCH);
  assert.match(refused[0].result.content[0].text, /asked for too much at once/);

  // a person's line is as long as it is: past it, try again in a moment (and nobody else waits for them)
  const many = await Promise.all(Array.from({ length: 4 + MCP_WAITING + 30 }, () => env.tool(g.admin.seed, "chit_history", { limit: 200 })));
  assert.ok(many.every((r) => r.status === 200 || r.status === 429));
  assert.ok(many.some((r) => r.status === 200));
});

test("readers that never read: the server goes on, and each is sent no more than a piece at a time", async (t) => {
  const g = await makeGroup();
  for (let i = 0; i < 30; i++) await g.expense(g.admin, long("m1") as never);
  const env = await boot({ g });
  t.after(() => env.running.close());
  const stuck = await Promise.all(
    Array.from({ length: 30 }, () => new Promise<ReturnType<typeof request>>((resolve) => {
      const req = request(`${env.url}/api/g/${g.group}/events`, { headers: { "x-view-key": g.viewKey }, agent: false }, (res) => (res.pause(), resolve(req)));
      req.on("error", () => {});
      req.end();
    })),
  );
  t.after(() => stuck.forEach((r) => r.destroy()));
  assert.equal((await fetch(`${env.url}/health`)).status, 200);
  const page = (await (await fetch(`${env.url}/api/g/${g.group}/events`, { headers: { "x-view-key": g.viewKey } })).json()) as { events: unknown[] };
  assert.ok(page.events.length > 10);
});

// ---------------------------------------------------------------- one person, many links

test("the hour's writes, imports and amends are a person's, whichever of their links they come in on; import previews count too", async (t) => {
  const g = await makeGroup();
  const second = await g.delegate(g.admin, { label: "Other phone" });
  const ben = await g.addMember("Ben");
  const env = await boot({ g, writesPerHour: 3 });
  t.after(() => env.running.close());
  const add = (seed: Uint8Array) => env.tool(seed, "chit_add_expense", { desc: `Bus ${Math.random()}`, currency: "EUR", total: "2", split_equally: ["me"], confirmed: true });
  for (const seed of [g.admin.seed, second, g.admin.seed]) assert.notEqual((await add(seed)).body.result.isError, true);
  for (const seed of [g.admin.seed, second]) assert.match((await add(seed)).body.result.content[0].text, /^Write limit reached \(3 writes an hour per person in this group, all their connector links together\)/);
  assert.notEqual((await add(ben.seed)).body.result.isError, true, "Ben's are his own");
  const preview = (seed: Uint8Array) => env.tool(seed, "chit_import", { source: "Old app", entries: [{ type: "expense", desc: "Old", currency: "EUR", total: "2", paid_by: "Ana", split_equally: ["Ana"], date: "2026-11-01" }] });
  let last: any;
  for (let i = 0; i < 41; i++) last = (await preview(i % 2 ? second : g.admin.seed)).body.result;
  assert.match(last.content[0].text, /^Too many chit_import and chit_amend calls in the last hour \(40 per person/);
});

test("three imports an hour are the person's, whichever link: a refused one takes no place, the fourth is not written", async (t) => {
  const g = await makeGroup();
  const second = await g.delegate(g.admin, { label: "Other phone" });
  const env = await boot({ g });
  t.after(() => env.running.close());
  const run = async (seed: Uint8Array, n: number, token?: string) =>
    (await env.tool(seed, "chit_import", { source: "Old app", entries: [{ type: "expense", desc: `Old ${n}`, currency: "EUR", total: `${n}`, paid_by: "Ana", split_equally: ["Ana"], date: "2026-11-01" }], ...(token ? { confirmed: true, confirm_token: token } : {}) })).body.result;
  for (let n = 1; n <= 4; n++) {
    const seed = n % 2 ? g.admin.seed : second;
    const look = await run(seed, n);
    assert.equal((await run(seed, n, "wrong")).structuredContent?.status === "recorded", false, "a wrong yes writes nothing");
    const done = await run(seed, n, look.structuredContent.confirm_token);
    if (n < 4) assert.notEqual(done.isError, true, done.content[0].text);
    else assert.match(done.content[0].text, /^Import limit reached \(3 imports an hour per person in this group\)\. Nothing was written/);
  }
});

// ---------------------------------------------------------------- someone who is in no group here

test("starting a tab: a stranger takes no slot from anyone, and learns nothing about ids or links in use", async (t) => {
  const g = await makeGroup();
  const env = await boot({ g, tabWrites: true, memberTabs: true, groupsPerHour: 1 });
  t.after(() => env.running.close());
  const start = async (o: Parameters<typeof makeGroup>[0], patch?: (g: GroupBuilder) => Promise<SignedEvent>, headers: Record<string, string> = {}) => {
    const tab = await makeGroup({ start: g.state.head.ts, tab: "Dana", ...o });
    const event = patch ? await patch(tab) : tab.events[0]!;
    const res = await fetch(`${env.url}/api/groups`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ event, view_key: tab.viewKey }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const stranger = await makePasskey();
  const unknown = await start({ passkey: stranger });
  assert.deepEqual([unknown.status, unknown.body.code], [403, "not_eligible"]);
  assert.deepEqual(await start({ passkey: stranger, group: g.group }), unknown, "an id in use answers as any other");
  const withLink = await start({ passkey: stranger }, async (tab) => {
    const { sig: _sig, ...e } = tab.events[0]! as any;
    return tab.signPasskey({ ...e, body: { ...e.body, session: { ...e.body.session, key: await pubOf(g.admin.seed) } } }, stranger);
  });
  assert.deepEqual(withLink, unknown, "so does a connector link in use");
  // the hour's one slot is still there for Ana, with many of those on the way
  const flood = Array.from({ length: 12 }, () => start({ passkey: stranger }));
  const mine = await start({ passkey: g.admin.passkey });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  for (const f of await Promise.all(flood)) assert.ok(f.status === 403 || f.status === 429);
  // for someone who may, an id in use is still said so
  const taken = await start({ passkey: g.admin.passkey, group: g.group }, undefined, { "x-create-key": KEY });
  assert.ok(taken.status === 409 || taken.status === 429, String(taken.status));
});

// ---------------------------------------------------------------- what other servers send us

test("an answer from a rate source or a chain node is read up to a size, and a redirect is not followed", async () => {
  const endless = (seen: { n: number }) => new Response(new ReadableStream({ pull: (c) => (seen.n++, c.enqueue(new Uint8Array(64 * 1024))) }));
  const seen = { n: 0 };
  await assert.rejects(cappedText(endless(seen), 1024 * 1024), /larger than/);
  assert.ok(seen.n < 20, String(seen.n));
  await assert.rejects(cappedText(new Response("x".repeat(10), { headers: { "content-length": "10" } }), 5), /larger than/);
  assert.equal(await cappedText(new Response("12 €"), 10), "12 €");

  const asked: Array<{ url: string; redirect: unknown }> = [];
  const read = { n: 0 };
  const fake = (async (url: unknown, init?: RequestInit) => (asked.push({ url: String(url), redirect: init?.redirect }), endless(read))) as typeof fetch;
  assert.equal(await marketRates(fake)(), null);
  const days = await market({ fetchImpl: fake, now: () => Date.parse("2026-12-18T12:00:00Z") }).days(["2026-12-10"], 1);
  assert.equal(days.get("2026-12-10") ?? null, null);
  assert.ok(asked.some((a) => a.url === dayUrl("2026-12-10")));
  const to = `0x${"a".repeat(40)}`;
  await assert.rejects(checkTx({ network: "ethereum", token: "USDC", to, tx: `0x${"1".repeat(64)}` }, { fetch: fake, retryDelayMs: 0 }), /could not be reached/);
  assert.ok(asked.length >= 4 && asked.every((a) => a.redirect === "error"), JSON.stringify(asked));
  assert.ok(read.n < 1_000, String(read.n));
});
