// Tabs on the server: TAB_WRITES and MEMBER_TABS, a tab people start with their own passkey (eligibility by folding
// the source record, caps in SQLite), the separate consent that lets their Claude link log there too, closing, and the
// assistant's side (a write on a link in several ledgers always names one). A real server on a random port with a temp
// DB, software passkeys, the SDK's MCP client. Fixture people: Ana, Ben, Cy, Dana.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { foldAll } from "../src/core/chain.ts";
import { b64, sha256, utf8, webauthnChallenge } from "../src/core/codec.ts";
import { ed25519PublicKey, ed25519Sign, joinMessage, linkReuseMessage, lowS, pkhOf, proofChallenge } from "../src/core/crypto.ts";
import type { B64, SignedEvent, SigWebAuthn, UnsignedEvent } from "../src/core/types.ts";
import { startServer, type Running, type StartOptions } from "../src/server/main.ts";
import { instructionsFor } from "../src/server/mcp.ts";
import { HaveTabError, Store } from "../src/server/store.ts";
import { ChainError } from "../src/core/errors.ts";

const ORIGIN = "http://localhost:5173";
const RP_ID = "localhost";
const CREATE_KEY = "test-create-key-0123456789abcdef0123456789";
const DAY = 86_400_000;

const scratch = mkdtempSync(join(tmpdir(), "chit-tabs-test-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
let dbCount = 0;
const dbPath = () => join(scratch, `db-${++dbCount}.sqlite`);

// ---------------------------------------------------------------- fixtures (as in server.test.ts)

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function der(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v: Uint8Array = b.slice(i);
    if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v);
    return concat(new Uint8Array([0x02, v.length]), v);
  };
  const r = int(raw.slice(0, 32));
  const s = int(raw.slice(32));
  return concat(new Uint8Array([0x30, r.length + s.length]), r, s);
}

class SoftPasskey {
  cred: B64;
  spki: B64;
  private readonly key: CryptoKey;
  private constructor(cred: B64, spki: B64, key: CryptoKey) {
    this.cred = cred;
    this.spki = spki;
    this.key = key;
  }
  static async create(): Promise<SoftPasskey> {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    return new SoftPasskey(b64(crypto.getRandomValues(new Uint8Array(16))), b64(spki), pair.privateKey);
  }
  get ref() {
    return { cred: this.cred, spki: this.spki };
  }
  async sign(e: UnsignedEvent): Promise<SignedEvent> {
    return { ...e, sig: await this.answer(await webauthnChallenge(e)) } as SignedEvent;
  }
  /** A bare assertion over a server's challenge ("this device is mine"). */
  async answer(challenge: string): Promise<SigWebAuthn> {
    const clientData = utf8(JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN, crossOrigin: false }));
    const authData = concat(await sha256(utf8(RP_ID)), new Uint8Array([0x05, 0, 0, 0, 1]));
    const signed = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key, concat(authData, await sha256(clientData))));
    return { alg: "webauthn", cred: this.cred, auth_data: b64(authData), client_data: b64(clientData), sig: b64(lowS(der(signed))) };
  }
}

const newSeed = () => crypto.getRandomValues(new Uint8Array(32));
const pub = async (seed: Uint8Array) => b64(await ed25519PublicKey(seed));

interface Env {
  running: Running;
  url: string;
  clock: { t: number };
  logs: Array<Record<string, unknown>>;
  db: string;
}

type BootOptions = Partial<Pick<StartOptions, "dbPath" | "tabWrites" | "memberTabs" | "tabCaps" | "groupsPerHour" | "tickSync">> & { t?: number };

/** Every older switch on (as server.test.ts boots); the tab switches as given, off by default. */
async function boot(options: BootOptions = {}): Promise<Env> {
  const clock = { t: options.t ?? Date.parse("2026-12-16T12:00:00.000Z") };
  const logs: Array<Record<string, unknown>> = [];
  const db = options.dbPath ?? dbPath();
  const running = await startServer({
    port: 0,
    host: "127.0.0.1",
    dbPath: db,
    publicOrigin: ORIGIN,
    saidByWrites: true,
    linkReuse: true,
    mainCurrencyWrites: true,
    ...(options.tabWrites ? { tabWrites: true } : {}),
    ...(options.memberTabs ? { memberTabs: true } : {}),
    ...(options.tickSync ? { tickSync: true } : {}),
    ...(options.tabCaps ? { tabCaps: options.tabCaps } : {}),
    ...(options.groupsPerHour ? { groupsPerHour: options.groupsPerHour } : {}),
    createKey: CREATE_KEY,
    webRoot: join(scratch, "no-web"),
    now: () => clock.t,
    log: (line) => logs.push(line),
  });
  return { running, url: running.url, clock, logs, db };
}

async function api(env: Env, path: string, init: RequestInit & { json?: unknown } = {}) {
  const { json, ...rest } = init;
  const res = await fetch(`${env.url}${path}`, {
    ...rest,
    ...(json !== undefined ? { body: JSON.stringify(json), headers: { "content-type": "application/json", ...(rest.headers as Record<string, string>) } } : {}),
  });
  const text = await res.text();
  let body: any = undefined;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

/** A ledger as the tests hold it: its id, view key and the people's passkeys and link seeds. */
interface Ledger {
  id: string;
  viewKey: string;
  /** passkey per member id */
  keys: Record<string, SoftPasskey>;
  /** connector link seed per member id (when they have one) */
  seeds: Record<string, Uint8Array>;
  /** a tab's invite seed for m2 */
  invite?: Uint8Array;
  count: number;
}

async function genesisEvent(
  env: Env,
  o: { name: string; admin?: string; passkey?: SoftPasskey; seed?: Uint8Array | null; tab?: string; from?: { group: string; head: string }; extra?: Record<string, unknown> },
): Promise<{ ledger: Ledger; event: SignedEvent }> {
  const passkey = o.passkey ?? (await SoftPasskey.create());
  const seed = o.seed === null ? undefined : (o.seed ?? newSeed());
  const id = b64(crypto.getRandomValues(new Uint8Array(16)));
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const invite = o.tab !== undefined ? newSeed() : undefined;
  const event = await passkey.sign({
    v: 1,
    group: id,
    seq: 1,
    prev: "",
    ts: new Date(env.clock.t).toISOString(),
    actor: "m1",
    type: "genesis",
    body: {
      name: o.name,
      origin: ORIGIN,
      rp_id: RP_ID,
      admin_name: o.admin ?? "Ana",
      passkey: passkey.ref,
      view_hash: b64(await sha256(utf8(viewKey))),
      ...(seed ? { session: { key: await pub(seed), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() } } : {}),
      ...(invite ? { tab: { name: o.tab, invite_key: await pub(invite), ...(o.from ? { from: o.from } : {}) } } : {}),
      ...(o.extra ?? {}),
    },
  } as UnsignedEvent);
  return { ledger: { id, viewKey, keys: { m1: passkey }, seeds: seed ? { m1: seed } : {}, ...(invite ? { invite } : {}), count: o.tab !== undefined ? 2 : 1 }, event };
}

/** An ordinary group, made with the create key. */
async function group(env: Env, name: string, admin = "Ana", passkey?: SoftPasskey): Promise<Ledger> {
  const { ledger, event } = await genesisEvent(env, { name, admin, ...(passkey ? { passkey } : {}) });
  const res = await api(env, "/api/groups", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: { event, view_key: ledger.viewKey } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return ledger;
}

/** A tab, started by a person with their own passkey (MEMBER_TABS): no key, no code. */
async function startTab(
  env: Env,
  passkey: SoftPasskey,
  other: string,
  me = "Ana",
  headers: Record<string, string> = {},
  o: { claude?: { seed: Uint8Array; expiresInMs?: number }; once?: boolean } = {},
) {
  const session = o.claude ? { key: await pub(o.claude.seed), label: "Claude connector", expires: new Date(env.clock.t + (o.claude.expiresInMs ?? 20 * DAY)).toISOString() } : undefined;
  const { ledger, event } = await genesisEvent(env, { name: `${me} and ${other}`, admin: me, passkey, seed: null, tab: other, ...(session ? { extra: { session } } : {}) });
  const res = await api(env, "/api/groups", { method: "POST", headers, json: { event, view_key: ledger.viewKey, ...(o.once ? { once: true } : {}) } });
  return { res, ledger, event };
}

async function head(env: Env, l: Ledger): Promise<{ seq: number; hash: string }> {
  const res = await api(env, `/api/g/${l.id}/events?after=0`, { headers: { "x-view-key": l.viewKey } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { seq: res.body.head.seq, hash: res.body.head.hash };
}

async function events(env: Env, l: Ledger): Promise<SignedEvent[]> {
  const res = await api(env, `/api/g/${l.id}/events?after=0`, { headers: { "x-view-key": l.viewKey } });
  assert.equal(res.status, 200);
  return res.body.events;
}

async function next(env: Env, l: Ledger, actor: string, rest: Pick<UnsignedEvent, "type" | "body">): Promise<UnsignedEvent> {
  const h = await head(env, l);
  return { v: 1, group: l.id, seq: h.seq + 1, prev: h.hash, ts: new Date(env.clock.t).toISOString(), actor, ...rest } as UnsignedEvent;
}

async function post(env: Env, l: Ledger, event: SignedEvent, extra: Record<string, unknown> = {}) {
  return api(env, `/api/g/${l.id}/events`, { method: "POST", headers: { "x-view-key": l.viewKey }, json: { event, ...extra } });
}

/** Signs `rest` as `actor` with their passkey and posts it. */
async function act(env: Env, l: Ledger, actor: string, rest: Pick<UnsignedEvent, "type" | "body">) {
  return post(env, l, await l.keys[actor]!.sign(await next(env, l, actor, rest)));
}

/** A person joins with an invite seed; `passkey` (default new) and a new link of their own unless `seed: null`. */
async function joinTab(env: Env, l: Ledger, member: string, inviteSeed: Uint8Array, o: { passkey?: SoftPasskey; seed?: Uint8Array | null } = {}) {
  const passkey = o.passkey ?? (await SoftPasskey.create());
  const seed = o.seed === null ? undefined : (o.seed ?? newSeed());
  const pkh = await pkhOf(passkey.spki);
  const event = await passkey.sign(
    await next(env, l, member, {
      type: "join",
      body: {
        member,
        passkey: passkey.ref,
        invite_sig: b64(await ed25519Sign(inviteSeed, joinMessage(l.id, member, pkh))),
        ...(seed ? { session: { key: await pub(seed), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() } } : {}),
      },
    }),
  );
  const res = await post(env, l, event);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  l.keys[member] = passkey;
  if (seed) l.seeds[member] = seed;
  return { passkey, seed };
}

/** The admin invites a person by passkey; they join. */
async function invite(env: Env, l: Ledger, name: string, o: { passkey?: SoftPasskey; seed?: Uint8Array | null } = {}) {
  const member = `m${++l.count}`;
  const inviteSeed = newSeed();
  const res = await act(env, l, "m1", { type: "invite", body: { member, name, invite_key: await pub(inviteSeed) } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await joinTab(env, l, member, inviteSeed, o);
  return member;
}

/** "Let Claude log here too": a delegate in the tab carrying the key the person already uses, by their passkey alone. */
async function cover(env: Env, tab: Ledger, actor: string, seed: Uint8Array, expiresInMs = 20 * DAY) {
  return act(env, tab, actor, { type: "delegate", body: { key: await pub(seed), label: "Claude connector", expires: new Date(env.clock.t + expiresInMs).toISOString() } });
}

const lunch = (paid: string, a: number, b: number) => ({
  desc: "Lunch",
  date: "2026-12-16",
  currency: "EUR",
  total: a + b,
  paid: [{ m: paid, amt: a + b }],
  owed: [
    { m: "m1", amt: a },
    { m: "m2", amt: b },
  ],
});

interface Result {
  text: string;
  data: any;
  isError: boolean;
}

async function connect(env: Env, seed: Uint8Array): Promise<Client> {
  const client = new Client({ name: "tabs-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${env.url}/mcp/${b64(seed)}`)));
  return client;
}

async function raw(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text?: string }>; structuredContent?: unknown; isError?: boolean };
  return { text: res.content.map((c) => c.text ?? "").join("\n"), data: res.structuredContent, isError: res.isError === true };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const res = await raw(client, name, args);
  assert.equal(res.isError, false, `${name} failed: ${res.text}`);
  return res;
}

const tables = (path: string) => {
  const db = new DatabaseSync(path);
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => (r as { name: string }).name);
  } finally {
    db.close();
  }
};

/** Ana in a group (Ben too), with the tab switches on: the usual start. */
async function anaInAGroup(env: Env) {
  const ana = await SoftPasskey.create();
  const trip = await group(env, "Patagonia", "Ana", ana);
  await invite(env, trip, "Ben");
  return { ana, trip };
}

// ---------------------------------------------------------------- the switches

test("both switches off: a tab genesis is refused for writing (key or code: nothing made, the code stays unused), and nothing else changes", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const cfg = await api(env, "/api/config");
  assert.equal("tabs" in cfg.body, false, "the config answers as before");
  assert.equal("member_tabs" in cfg.body, false);
  assert.deepEqual(tables(env.db), ["create_codes", "events", "groups", "session_groups", "sessions"], "no new table without MEMBER_TABS");

  const { ledger, event } = await genesisEvent(env, { name: "Ana and Dana", seed: null, tab: "Dana" });
  const byKey = await api(env, "/api/groups", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: { event, view_key: ledger.viewKey } });
  assert.equal(byKey.status, 400);
  assert.match(byKey.body.error, /tabs are not switched on/);
  const code = await api(env, "/api/create-codes", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: {} });
  assert.equal(code.status, 201, JSON.stringify(code.body));
  const byCode = await api(env, "/api/groups", { method: "POST", headers: { "x-create-code": code.body.code }, json: { event, view_key: ledger.viewKey } });
  assert.equal(byCode.status, 400);
  const plain = await genesisEvent(env, { name: "Flat" });
  const used = await api(env, "/api/groups", { method: "POST", headers: { "x-create-code": code.body.code }, json: { event: plain.event, view_key: plain.ledger.viewKey } });
  assert.equal(used.status, 201, "the code was not used up by the refused tab");
  // without a key or code: as before (no MEMBER_TABS), unauthorised
  const none = await api(env, "/api/groups", { method: "POST", json: { event, view_key: ledger.viewKey } });
  assert.equal(none.status, 401);
  assert.equal((await api(env, `/api/g/${ledger.id}/events?after=0`, { headers: { "x-view-key": ledger.viewKey } })).status, 401, "nothing was made");
});

test("MEMBER_TABS without TAB_WRITES does nothing: a tab with no key is refused as before", async (t) => {
  const env = await boot({ memberTabs: true });
  t.after(() => env.running.close());
  const { ana } = await anaInAGroup(env);
  const { res } = await startTab(env, ana, "Dana");
  assert.equal(res.status, 401);
  assert.equal("tabs" in (await api(env, "/api/config")).body, false);
});

test("rollback floor: a tab stored with the switches on reads, joins and takes entries with both off; close and new tabs are refused", async (t) => {
  const path = dbPath();
  let env = await boot({ dbPath: path, tabWrites: true, memberTabs: true });
  const { ana } = await anaInAGroup(env);
  const { res, ledger: tab } = await startTab(env, ana, "Dana");
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(tables(path), ["create_codes", "events", "groups", "member_pkhs", "session_groups", "sessions", "tab_starts", "tab_successors"]);
  const cfg = await api(env, "/api/config");
  assert.equal(cfg.body.tabs, true);
  assert.equal(cfg.body.member_tabs, true);
  await env.running.close();

  env = await boot({ dbPath: path, t: Date.parse("2026-12-16T13:00:00.000Z") });
  t.after(() => env.running.close());
  const before = await events(env, tab);
  assert.equal((await foldAll(before)).tab, true, "the tab reads");
  await joinTab(env, tab, "m2", tab.invite!);
  assert.equal((await act(env, tab, "m2", { type: "expense", body: lunch("m2", 600, 600) })).status, 200, "an entry in a tab stored before");
  const close = await act(env, tab, "m1", { type: "close", body: {} });
  assert.equal(close.status, 400);
  assert.match(close.body.error, /closing a tab is not switched on/);
  const again = await startTab(env, ana, "Cy", "Ana", { "x-create-key": CREATE_KEY });
  assert.equal(again.res.status, 400);
  const st = await foldAll(await events(env, tab));
  assert.equal(st.closed, undefined);
  assert.equal(st.members[1]!.joined_seq, 2);
});

// ---------------------------------------------------------------- who may start one

test("eligibility, by folding the source record: joined in a group yes; unknown, removed, invited-only, tab-only no", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);

  // joined: yes, with no key or code; the tab is two people, Dana invited at #1
  const ok = await startTab(env, ana, "Dana");
  assert.equal(ok.res.status, 201, JSON.stringify(ok.res.body));
  const st = await foldAll(await events(env, ok.ledger));
  assert.equal(st.tab, true);
  assert.deepEqual(
    st.members.map((m) => [m.name, m.joined_seq]),
    [
      ["Ana", 1],
      ["Dana", null],
    ],
  );

  // a passkey nobody here knows
  const stranger = await startTab(env, await SoftPasskey.create(), "Dana", "Cy");
  assert.equal(stranger.res.status, 403);
  assert.equal(stranger.res.body.code, "not_eligible");
  assert.match(stranger.res.body.error, /Only someone who is in a group on this server can start a tab/);

  // removed from the only group: no (the index still names the group; the fold says no)
  const benKey = await SoftPasskey.create();
  const flat = await group(env, "Flat", "Cy");
  const ben = await invite(env, flat, "Ben", { passkey: benKey });
  assert.equal((await act(env, flat, "m1", { type: "remove_member", body: { member: ben } })).status, 200);
  assert.equal((await startTab(env, benKey, "Dana", "Ben")).res.status, 403);

  // tab-only: Dana joins Ana's tab, then tries to start one of her own
  const dana = await joinTab(env, ok.ledger, "m2", ok.ledger.invite!);
  const danaTab = await startTab(env, dana.passkey, "Cy", "Dana");
  assert.equal(danaTab.res.status, 403, "a person only in tabs can't start tabs");

  // an ordinary group still needs the key or a code
  const plain = await genesisEvent(env, { name: "Club", passkey: ana });
  assert.equal((await api(env, "/api/groups", { method: "POST", json: { event: plain.event, view_key: plain.ledger.viewKey } })).status, 401);

  // with the key, anyone may start a tab (as any group): the caps are for tabs people start themselves
  const keyed = await startTab(env, await SoftPasskey.create(), "Dana", "Cy", { "x-create-key": CREATE_KEY });
  assert.equal(keyed.res.status, 201);
  void trip;
});

test("caps: 3 a day per person, 30 ever, 50 a day on the server; a rolling 24 h window to the millisecond; checked in the creation's own transaction", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana } = await anaInAGroup(env);
  const t0 = env.clock.t;
  for (const who of ["Ben", "Cy", "Dana"]) assert.equal((await startTab(env, ana, who)).res.status, 201);
  const fourth = await startTab(env, ana, "Dana");
  assert.equal(fourth.res.status, 429);
  assert.equal(fourth.res.body.code, "rate_limited");
  assert.match(fourth.res.body.error, /You started 3 tabs in the last 24 hours/);
  assert.equal((await api(env, `/api/g/${fourth.ledger.id}/events?after=0`, { headers: { "x-view-key": fourth.ledger.viewKey } })).status, 401, "nothing made");
  // 1 ms before 24 h after the first: still counted; at 24 h: that one no longer counts
  env.clock.t = t0 + DAY - 1;
  assert.equal((await startTab(env, ana, "Dana")).res.status, 429);
  env.clock.t = t0 + DAY;
  assert.equal((await startTab(env, ana, "Dana")).res.status, 201);
});

test("caps hold under concurrent requests and across a restart; total and server-wide caps", async (t) => {
  const path = dbPath();
  const caps = { perPerson: 3, total: 5, server: 6, windowMs: DAY };
  let env = await boot({ dbPath: path, tabWrites: true, memberTabs: true, tabCaps: caps, groupsPerHour: 100 });
  const { ana } = await anaInAGroup(env);
  // ten at once: exactly three get through
  const tries = await Promise.all(["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8", "B9", "C1"].map((n) => startTab(env, ana, n)));
  assert.deepEqual(
    tries.map((x) => x.res.status).sort(),
    [201, 201, 201, 429, 429, 429, 429, 429, 429, 429],
  );
  await env.running.close();

  // a restart forgets nothing (the starts are rows in SQLite)
  env = await boot({ dbPath: path, tabWrites: true, memberTabs: true, tabCaps: caps, groupsPerHour: 100, t: env.clock.t + 60_000 });
  t.after(() => env.running.close());
  assert.equal((await startTab(env, ana, "D1")).res.status, 429, "still 3 in the last 24 hours after a restart");
  env.clock.t += DAY;
  assert.equal((await startTab(env, ana, "D1")).res.status, 201);
  assert.equal((await startTab(env, ana, "D2")).res.status, 201);
  const total = await startTab(env, ana, "D3");
  assert.equal(total.res.status, 429);
  assert.match(total.res.body.error, /You have started 5 tabs on this server/);

  // server-wide: Cy (in a group) may start one, the server's sixth today; the next person gets the server's answer
  const cyKey = await SoftPasskey.create();
  await group(env, "Flat", "Cy", cyKey);
  assert.equal((await startTab(env, cyKey, "Dana", "Cy")).res.status, 201);
  const benKey = await SoftPasskey.create();
  await group(env, "Club", "Ben", benKey);
  // the window holds D1, D2 (Ana) and Cy's: 3 of 6; fill it up to 6 with Ben's three
  for (const n of ["E1", "E2", "E3"]) assert.equal((await startTab(env, benKey, n, "Ben")).res.status, 201);
  const full = await startTab(env, cyKey, "Dana", "Cy");
  assert.equal(full.res.status, 429);
  assert.match(full.res.body.error, /Too many tabs were started on this server/);
});

// ---------------------------------------------------------------- "Let Claude log here too": a separate consent

test("link coverage by passkey: the same pkh brings its live link into a tab; another pkh, a removed member, a revoked or expired link, a later expiry and a group are refused", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  const anaSeed = trip.seeds.m1!;
  const { ledger: tab } = await startTab(env, ana, "Dana");
  tab.keys.m1 = ana;
  const dana = await joinTab(env, tab, "m2", tab.invite!, { seed: null });

  // later expiry than in the group (30 days there): refused
  const later = await cover(env, tab, "m1", anaSeed, 31 * DAY);
  assert.equal(later.status, 400);
  assert.equal(later.body.code, "bad_time");
  // Dana's passkey can't bring Ana's link
  const other = await cover(env, tab, "m2", anaSeed);
  assert.equal(other.status, 400);
  assert.equal(other.body.code, "not_authorised");
  // Ana's own: accepted, and her link now reaches both
  assert.equal((await cover(env, tab, "m1", anaSeed)).status, 200);
  const client = await connect(env, anaSeed);
  t.after(() => client.close());
  const list = await call(client, "chit_group");
  assert.match(list.text, /This link is in 2 ledgers/);
  assert.match(list.text, /just you and Dana \(group "Dana"\)/);
  void dana;

  // a group, not a tab: without a link proof, refused as before
  const flat = await group(env, "Flat", "Cy");
  const anaInFlat = await invite(env, flat, "Ana", { passkey: ana, seed: null });
  const plain = await cover(env, flat, anaInFlat, anaSeed);
  assert.equal(plain.status, 400);
  assert.equal(plain.body.code, "duplicate");

  // removed: Ben's link in the trip stops when he is removed; his tab can't take it
  const benKey = trip.keys.m2!;
  const benSeed = trip.seeds.m2!;
  const benTab = await startTab(env, benKey, "Cy", "Ben");
  assert.equal(benTab.res.status, 201);
  benTab.ledger.keys.m1 = benKey;
  assert.equal((await act(env, trip, "m1", { type: "remove_member", body: { member: "m2" } })).status, 200);
  const removed = await cover(env, benTab.ledger, "m1", benSeed);
  assert.equal(removed.status, 400);
  assert.equal(removed.body.code, "not_authorised");

  // revoked and expired links: refused
  const cyKey = await SoftPasskey.create();
  const club = await group(env, "Club", "Cy", cyKey);
  const cyTab = await startTab(env, cyKey, "Dana", "Cy");
  cyTab.ledger.keys.m1 = cyKey;
  assert.equal((await act(env, club, "m1", { type: "revoke", body: { key: await pub(club.seeds.m1!) } })).status, 200);
  assert.equal((await cover(env, cyTab.ledger, "m1", club.seeds.m1!)).body.code, "not_authorised");
  const shortSeed = newSeed();
  assert.equal(
    (await act(env, club, "m1", { type: "delegate", body: { key: await pub(shortSeed), label: "Claude connector", expires: new Date(env.clock.t + 60_000).toISOString() } })).status,
    200,
  );
  env.clock.t += 120_000;
  assert.equal((await cover(env, cyTab.ledger, "m1", shortSeed, DAY)).body.code, "not_authorised");
});

test("a tab started with the Claude link the person already uses: one signature, and that link works in it at once, by name, with no reconnect; another person's, a revoked, an expired or a longer one is refused and nothing is made", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  const anaSeed = trip.seeds.m1!;
  // the assistant is connected before the tab exists: one session throughout
  const client = await connect(env, anaSeed);
  t.after(() => client.close());
  const before = await raw(client, "chit_group", { group: "Dana" });
  assert.equal(before.isError, true);
  assert.match(before.text, /is not one of this link's ledgers.*chit_start_tab/s);

  const groups = () => {
    const db = new DatabaseSync(env.db, { readOnly: true });
    try {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM groups").get() as { n: number }).n);
    } finally {
      db.close();
    }
  };
  const n0 = groups();
  // runs longer than in the group (30 days there)
  const longer = await startTab(env, ana, "Dana", "Ana", {}, { claude: { seed: anaSeed, expiresInMs: 31 * DAY } });
  assert.equal(longer.res.status, 400);
  assert.equal(longer.res.body.code, "bad_time");
  // Ben's link, in a tab Ana starts
  const bens = await startTab(env, ana, "Dana", "Ana", {}, { claude: { seed: trip.seeds.m2! } });
  assert.equal(bens.res.status, 400);
  assert.equal(bens.res.body.code, "not_authorised");
  assert.equal(groups(), n0, "nothing was made");

  const ok = await startTab(env, ana, "Dana", "Ana", {}, { claude: { seed: anaSeed } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.res.body));
  const list = await call(client, "chit_group");
  assert.match(list.text, /This link is in 2 ledgers/);
  const g = await call(client, "chit_group", { group: "Dana" });
  assert.match(g.text, /just you and Dana/);
  const done = await call(client, "chit_add_expense", { group: "Dana", desc: "Lunch", total: "24", currency: "EUR", paid_by: "me", split_equally: ["me", "Dana"], confirmed: true });
  assert.equal(done.data.status, "recorded");
  // the other ledger is untouched, and Ben's link sees no tab
  assert.equal((await head(env, trip)).seq, 3);
  const bc = await connect(env, trip.seeds.m2!);
  t.after(() => bc.close());
  assert.doesNotMatch((await call(bc, "chit_group")).text, /Dana/);

  // revoked in the group: it can't come into a new tab
  const cy = await SoftPasskey.create();
  const club = await group(env, "Club", "Cy", cy);
  const short = newSeed();
  assert.equal((await act(env, club, "m1", { type: "delegate", body: { key: await pub(short), label: "Claude connector", expires: new Date(env.clock.t + 60_000).toISOString() } })).status, 200);
  assert.equal((await act(env, club, "m1", { type: "revoke", body: { key: await pub(club.seeds.m1!) } })).status, 200);
  const revoked = await startTab(env, cy, "Dana", "Cy", {}, { claude: { seed: club.seeds.m1! } });
  assert.equal(revoked.res.body.code, "not_authorised");
  env.clock.t += 120_000;
  const expired = await startTab(env, cy, "Dana", "Cy", {}, { claude: { seed: short } });
  assert.equal(expired.res.body.code, "not_authorised");
  // an ordinary group's genesis gets no such allowance: a key in use elsewhere is refused as before
  const { ledger, event } = await genesisEvent(env, { name: "Flat", passkey: ana, seed: anaSeed });
  const flat = await api(env, "/api/groups", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: { event, view_key: ledger.viewKey } });
  assert.equal(flat.status, 400);
  assert.equal(flat.body.code, "duplicate");
});

test("a person's tabs on every device: a device proved with their passkey gets all of theirs, open and closed, with their links; nobody else's, and never a group; no token, a wrong one or the switch off: nothing", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true, tickSync: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  const prove = async (l: Ledger, pk: SoftPasskey): Promise<string> => {
    const ch = await api(env, `/api/g/${l.id}/ticks/challenge`, { method: "POST", headers: { "x-view-key": l.viewKey } });
    const link = await api(env, `/api/g/${l.id}/ticks/link`, { method: "POST", headers: { "x-view-key": l.viewKey }, json: { challenge: ch.body.challenge, sig: await pk.answer(await proofChallenge("device", l.id, ch.body.challenge)) } });
    assert.equal(link.status, 201, JSON.stringify(link.body));
    return link.body.token;
  };
  const mine = (l: Ledger, token?: string) => api(env, `/api/g/${l.id}/my-tabs`, { headers: { "x-view-key": l.viewKey, ...(token ? { "x-tick-token": token } : {}) } });

  const phone = await prove(trip, ana);
  assert.deepEqual((await mine(trip, phone)).body, { member: "m1", tabs: [] });
  // started elsewhere afterwards: the same token sees it
  const { ledger: dana } = await startTab(env, ana, "Dana");
  dana.keys.m1 = ana;
  const { ledger: cy } = await startTab(env, ana, "Cy");
  cy.keys.m1 = ana;
  assert.equal((await act(env, cy, "m1", { type: "close", body: {} })).status, 200);
  const got = await mine(trip, phone);
  assert.equal(got.status, 200);
  assert.deepEqual(got.body, {
    member: "m1",
    tabs: [
      { group: dana.id, view_key: dana.viewKey, member: "m1", name: "Ana and Dana", with: "Dana", closed: false },
      { group: cy.id, view_key: cy.viewKey, member: "m1", name: "Ana and Cy", with: "Cy", closed: true },
    ],
  });
  // Ben, in the same group: his own list, with none of Ana's
  const ben = await prove(trip, trip.keys.m2!);
  assert.deepEqual((await mine(trip, ben)).body, { member: "m2", tabs: [] });
  // Dana, once she joined, sees it from her side; only invited: not hers yet
  const dk = (await joinTab(env, dana, "m2", dana.invite!, { seed: null })).passkey;
  const fromDana = await prove(dana, dk);
  assert.deepEqual((await mine(dana, fromDana)).body.tabs.map((x: any) => [x.member, x.with]), [["m2", "Ana"]]);

  assert.equal((await mine(trip)).status, 401, "no token");
  assert.equal((await mine(trip, "x".repeat(43))).status, 401, "a made-up one");
  assert.deepEqual((await mine(dana, phone)).body, got.body, "the same person in another record of theirs: the same list");
  assert.equal((await mine(dana, ben)).status, 401, "Ben isn't in Ana's tab with Dana");
  assert.equal((await api(env, `/api/g/${trip.id}/my-tabs`, { headers: { "x-tick-token": phone } })).status, 401, "no view key");
  // removed from the group: the device's proof there ends
  assert.equal((await act(env, trip, "m1", { type: "remove_member", body: { member: "m2" } })).status, 200);
  assert.equal((await mine(trip, ben)).status, 401);
  // never in the log: a view key or a token
  const logged = JSON.stringify(env.logs);
  for (const secret of [dana.viewKey, cy.viewKey, phone]) assert.equal(logged.includes(secret), false);

  for (const o of [{ tabWrites: true, memberTabs: true }, { tabWrites: true, tickSync: true }]) {
    const off = await boot(o);
    t.after(() => off.running.close());
    const x = await anaInAGroup(off);
    assert.equal((await api(off, `/api/g/${x.trip.id}/my-tabs`, { headers: { "x-view-key": x.trip.viewKey } })).status, 404);
  }
});

test("one tab per friend, unless they say otherwise: a start the page marks `once` is refused with the open one's link, to its own person only; nothing is made and no start is used up", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true, tabCaps: { perPerson: 3, total: 20, server: 60, windowMs: DAY } });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  const { ledger: first } = await startTab(env, ana, "Dana", "Ana", {}, { once: true });
  first.keys.m1 = ana;
  for (let i = 0; i < 4; i++) {
    const again = await startTab(env, ana, "dana", "Ana", {}, { once: true });
    assert.equal(again.res.status, 409);
    assert.equal(again.res.body.code, "have_tab");
    assert.deepEqual(again.res.body.tabs, [{ group: first.id, view_key: first.viewKey, member: "m1", name: "Ana and Dana", with: "Dana", closed: false }]);
  }
  // Ben keeps one with a Dana too: his own, and he hears nothing of Ana's
  assert.equal((await startTab(env, trip.keys.m2!, "Dana", "Ben", {}, { once: true })).res.status, 201);
  // another friend; a second Dana on purpose (no `once`); after a close
  assert.equal((await startTab(env, ana, "Cy", "Ana", {}, { once: true })).res.status, 201);
  const second = await startTab(env, ana, "Dana");
  assert.equal(second.res.status, 201, "the cap of 3 was not touched by the refusals");
  assert.equal((await startTab(env, ana, "Eve", "Ana", {}, { once: true })).res.status, 429);
});

test("at the same moment: a start on another device, or a revoke, that lands between a tab start's checks and its commit counts", async (t) => {
  const clock = { t: Date.parse("2026-12-16T12:00:00.000Z") };
  const store = Store.open(dbPath(), { memberTabs: true });
  t.after(() => store.close());
  const fake = { clock } as unknown as Env;
  const at = new Date(clock.t).toISOString();
  const caps = { perPerson: 50, total: 50, server: 50, windowMs: DAY };
  const ana = await SoftPasskey.create();
  const trip = await genesisEvent(fake, { name: "Trip", passkey: ana });
  const tripState = await store.createGroup(trip.event, trip.ledger.viewKey, at);
  const seed = trip.ledger.seeds.m1!;
  const start = async (other: string, claude = false) => {
    const session = claude ? { session: { key: await pub(seed), label: "Claude connector", expires: new Date(clock.t + DAY).toISOString() } } : {};
    return genesisEvent(fake, { name: `Ana and ${other}`, passkey: ana, seed: null, tab: other, extra: session });
  };
  const create = (g: Awaited<ReturnType<typeof start>>) => store.createGroup(g.event, g.ledger.viewKey, at, undefined, { at: clock.t, caps, once: true });
  /** Runs `meanwhile` once, right after the checks' last look at the records and before the commit. */
  const between = (meanwhile: () => Promise<unknown>) => {
    const real = store.tabsOf.bind(store);
    store.tabsOf = async (pkh) => {
      store.tabsOf = real;
      const seen = await real(pkh);
      await meanwhile();
      return seen;
    };
  };

  // another device starts one with the same friend
  const [first, second] = [await start("Dana"), await start("Dana")];
  between(() => create(second));
  await assert.rejects(create(first), (e: unknown) => e instanceof HaveTabError && e.tabs.length === 1 && e.tabs[0]!.group === second.ledger.id);
  assert.equal(store.groupExists(first.ledger.id), false, "nothing was made");

  // the tab brings a new link; someone else's record takes that very key first
  const fresh = newSeed();
  const eve = await genesisEvent(fake, { name: "Ana and Eve", passkey: ana, seed: null, tab: "Eve", extra: { session: { key: await pub(fresh), label: "Claude connector", expires: new Date(clock.t + DAY).toISOString() } } });
  const bens = await genesisEvent(fake, { name: "Club", admin: "Ben", seed: fresh });
  between(() => store.createGroup(bens.event, bens.ledger.viewKey, at));
  await assert.rejects(create(eve), (e: unknown) => e instanceof ChainError && e.code === "not_authorised");
  assert.equal(store.groupExists(eve.ledger.id), false, "nothing was made");

  // the link is revoked in its only other record
  const withLink = await start("Cy", true);
  const revoke = await ana.sign({ v: 1, group: trip.ledger.id, seq: 2, prev: tripState.head.hash, ts: at, actor: "m1", type: "revoke", body: { key: await pub(seed) } } as UnsignedEvent);
  between(() => store.append(trip.ledger.id, async () => revoke));
  await assert.rejects(create(withLink), (e: unknown) => e instanceof ChainError && e.code === "not_authorised");
  assert.equal(store.groupExists(withLink.ledger.id), false, "nothing was made");
  assert.equal(store.tabStarts(await pkhOf(ana.spki), 0).total, 1, "only the one start counted");
});

test("at the same moment, a link brought into a group with its own proof: revoked meanwhile, or taken by another record meanwhile with a proof nobody checked, it is refused", async (t) => {
  const store = Store.open(dbPath(), { memberTabs: true });
  t.after(() => store.close());
  const clock = { t: Date.parse("2026-12-16T12:00:00.000Z") };
  const fake = { clock } as unknown as Env;
  const at = new Date(clock.t).toISOString();
  const ana = await SoftPasskey.create();
  const trip = await genesisEvent(fake, { name: "Trip", passkey: ana });
  const tripState = await store.createGroup(trip.event, trip.ledger.viewKey, at);
  const flat = await genesisEvent(fake, { name: "Flat", passkey: ana, seed: null });
  const flatState = await store.createGroup(flat.event, flat.ledger.viewKey, at);
  const bring = async (seed: Uint8Array) => {
    const key = await pub(seed);
    const event = await ana.sign({ v: 1, group: flat.ledger.id, seq: 2, prev: flatState.head.hash, ts: at, actor: "m1", type: "delegate", body: { key, label: "Claude connector", expires: new Date(clock.t + DAY).toISOString() } } as UnsignedEvent);
    return { event, proof: b64(await ed25519Sign(seed, linkReuseMessage(key, flat.ledger.id, "m1", at))) };
  };
  const after = (meanwhile: () => Promise<unknown>) => {
    const s = store as any;
    const real = s.checkSessionKeys.bind(store);
    s.checkSessionKeys = async (...a: unknown[]) => {
      s.checkSessionKeys = real;
      const r = await real(...a);
      await meanwhile();
      return r;
    };
  };
  const refused = (code: string) => (e: unknown) => e instanceof ChainError && e.code === code;

  // a key in no other record yet, with a proof that is not one: Ben's group takes the key first
  const fresh = newSeed();
  const club = await genesisEvent(fake, { name: "Club", admin: "Ben", seed: fresh });
  const unchecked = await bring(fresh);
  after(() => store.createGroup(club.event, club.ledger.viewKey, at));
  await assert.rejects(store.append(flat.ledger.id, async () => unchecked.event, { linkProof: b64(new Uint8Array(64)) }), refused("duplicate"));

  const mine = await bring(trip.ledger.seeds.m1!);
  const revoke = await ana.sign({ v: 1, group: trip.ledger.id, seq: 2, prev: tripState.head.hash, ts: at, actor: "m1", type: "revoke", body: { key: await pub(trip.ledger.seeds.m1!) } } as UnsignedEvent);
  after(() => store.append(trip.ledger.id, async () => revoke));
  await assert.rejects(store.append(flat.ledger.id, async () => mine.event, { linkProof: mine.proof }), refused("not_authorised"));
  assert.equal((await store.state(flat.ledger.id)).head.seq, 1, "nothing was added");
});

test("link coverage needs TAB_WRITES: with it off the same delegate is refused as any reused key", async (t) => {
  const path = dbPath();
  let env = await boot({ dbPath: path, tabWrites: true, memberTabs: true });
  const { ana, trip } = await anaInAGroup(env);
  const { ledger: tab } = await startTab(env, ana, "Dana");
  tab.keys.m1 = ana;
  await env.running.close();
  env = await boot({ dbPath: path, t: env.clock.t + 1000 });
  t.after(() => env.running.close());
  const res = await cover(env, tab, "m1", trip.seeds.m1!);
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "duplicate");
});

// ---------------------------------------------------------------- closing

test("close: either person; nothing after; the links stop there (and go on elsewhere); the record stays readable", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  const anaSeed = trip.seeds.m1!;
  const { ledger: tab } = await startTab(env, ana, "Dana");
  tab.keys.m1 = ana;
  const dana = await joinTab(env, tab, "m2", tab.invite!);
  assert.equal((await cover(env, tab, "m1", anaSeed)).status, 200);
  assert.equal((await act(env, tab, "m1", { type: "expense", body: lunch("m1", 1200, 1200) })).status, 200);

  // Dana closes it (Ana lost her passkey, say)
  const closed = await act(env, tab, "m2", { type: "close", body: {} });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const after = await act(env, tab, "m1", { type: "expense", body: lunch("m1", 100, 100) });
  assert.equal(after.status, 400);
  assert.match(after.body.error, /closed at #5/);
  // Dana's own link (only in the tab) no longer opens anything; Ana's goes on in the trip, alone
  assert.equal((await api(env, `/mcp/${b64(dana.seed!)}`, { method: "POST", headers: { "content-type": "application/json" }, json: {} })).status, 401);
  const client = await connect(env, anaSeed);
  t.after(() => client.close());
  const g = await call(client, "chit_group");
  assert.equal(g.data.groups, undefined, "one ledger again: no list");
  assert.equal(g.data.group_id, trip.id);
  // readable for good, the balance as it was
  const st = await foldAll(await events(env, tab));
  assert.deepEqual(st.closed, { seq: 5, actor: "m2", ts: st.closed!.ts });
  assert.equal(st.entries.length, 1);
});

// ---------------------------------------------------------------- the assistant

test("assistant: a link in several ledgers names one on every write (error, no preview, nothing saved); tabs listed as 'just you and Dana'; group takes Dana", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  const anaSeed = trip.seeds.m1!;
  const { ledger: tab } = await startTab(env, ana, "Dana");
  tab.keys.m1 = ana;
  assert.equal((await cover(env, tab, "m1", anaSeed)).status, 200);
  const client = await connect(env, anaSeed);
  t.after(() => client.close());
  const before = [await head(env, trip), await head(env, tab)];

  const writes: Array<[string, Record<string, unknown>]> = [
    ["chit_add_expense", { desc: "Lunch", total: "24", currency: "EUR", split_equally: ["me", "Dana"], confirmed: true }],
    ["chit_record_payment", { from: "me", to: "Dana", amount: "12", currency: "EUR", confirmed: true }],
    ["chit_cash", { currency: "ARS", amount: "100000", cost_currency: "EUR", cost: "90", source: "ATM", confirmed: true }],
    ["chit_void", { seq: 1, reason: "test", confirmed: true }],
    ["chit_note", { text: "We split lunches evenly.", confirmed: true }],
    ["chit_import", { source: "old app", entries: [{ type: "expense", desc: "Lunch", total: "24", currency: "EUR", paid_by: "Ana", split_equally: ["Ana", "Dana"], date: "2026-12-01" }] }],
    ["chit_amend", { changes: [{ type: "expense", replaces: 1, desc: "Lunch", total: "24", currency: "EUR", paid_by: "Ana", split_equally: ["Ana"], date: "2026-12-01" }] }],
  ];
  for (const [name, args] of writes) {
    const res = await raw(client, name, args);
    assert.equal(res.isError, true, `${name} without group must fail: ${res.text}`);
    assert.match(res.text, /^Not saved: this link is in 2 ledgers, so a write must say which\. Pass group, one of: Patagonia, Dana \(just you and Dana\)\. Nothing was written\.$/, name);
    assert.doesNotMatch(res.text, /PREVIEW|confirm_token/);
  }
  assert.deepEqual([await head(env, trip), await head(env, tab)], before, "nothing written anywhere");

  // reads without group: the default, as before
  const g = await call(client, "chit_group");
  assert.match(g.text, /^This link is in 2 ledgers\. Pass group to choose/);
  assert.match(g.text, /\n {2}Patagonia · you are Ana · members Ana, Ben/);
  assert.match(g.text, /\n {2}just you and Dana \(group "Dana"\) · default currency none yet/);
  assert.match(g.text, /Every write must pass group: without it nothing is saved\./);
  assert.equal(g.data.groups.find((r: any) => r.id === tab.id).tab.with, "Dana");

  // group "Dana" picks the tab; the reply names the ledger
  const done = await call(client, "chit_add_expense", { group: "dana", desc: "Lunch", total: "24", currency: "EUR", split_equally: ["me", "Dana"], confirmed: true });
  assert.equal(done.data.status, "recorded");
  assert.match(done.text, /\nLedger: just you and Dana\n/);
  assert.equal(done.data.tab_with, "Dana");
  const net = await call(client, "chit_balances", { group: "Dana" });
  assert.match(net.text, /Ledger: just you and Dana/);
  const inTrip = await call(client, "chit_note", { group: "Patagonia", text: "Hostel deposit is shared.", confirmed: true });
  assert.match(inTrip.text, /\nGroup: Patagonia\n/);

  // the tab, read by the assistant: two people, no admin; nobody else can be invited
  const tg = await call(client, "chit_group", { group: "Dana" });
  assert.match(tg.text, /^Just you and Dana \(a tab: two people, no group\) · you are Ana \(m1\)\nMembers: Ana \(m1\) · Dana \(m2, invited, not joined yet\)/);
  const inv = await call(client, "chit_invite", { group: "Dana", name: "Cy" });
  assert.match(inv.text, /nobody else can join\. Dana hasn't joined yet.*For three people, start a group\./);
  // a third person in a tab entry: refused by the fold (not a member)
  const third = await raw(client, "chit_add_expense", { group: "Dana", desc: "Taxi", total: "9", currency: "EUR", split_equally: ["me", "Ben"], confirmed: true });
  assert.equal(third.isError, true);
});

test("assistant: a one-ledger link reads and writes exactly as before, even with the switches on", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { trip } = await anaInAGroup(env);
  const client = await connect(env, trip.seeds.m1!);
  t.after(() => client.close());
  const done = await call(client, "chit_add_expense", { desc: "Bus", total: "10", currency: "EUR", split_equally: ["me", "Ben"], confirmed: true });
  assert.equal(done.data.status, "recorded");
  assert.doesNotMatch(done.text, /\n(Group|Ledger): /);
  const g = await call(client, "chit_group");
  assert.match(g.text, /^Patagonia · you are Ana \(m1, admin\)/);
});

test("chit_start_tab: only with both switches; a link for this person; 'already' only about this link's own tabs; never for a tab-only link", async (t) => {
  const off = await boot({ tabWrites: true });
  t.after(() => off.running.close());
  const o = await anaInAGroup(off);
  const oc = await connect(off, o.trip.seeds.m1!);
  t.after(() => oc.close());
  assert.equal((await oc.listTools()).tools.some((x) => x.name === "chit_start_tab"), false, "no tool without MEMBER_TABS");

  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  const client = await connect(env, trip.seeds.m1!);
  t.after(() => client.close());
  const tools = (await client.listTools()).tools;
  const start = tools.find((x) => x.name === "chit_start_tab")!;
  assert.ok(start, "offered");
  assert.equal("group" in ((start.inputSchema as any).properties ?? {}), false, "not per ledger");
  const res = await call(client, "chit_start_tab", { with: "Dana" });
  // the link names the connector that asked by its public key: the page brings exactly that one in; never its seed
  const key = await pub(trip.seeds.m1!);
  assert.equal(res.data.url, `${ORIGIN}/tab#with=Dana&link=${key}`);
  assert.ok(res.text.startsWith(`This link is in no tab with Dana yet. One Face ID: ${ORIGIN}/tab#with=Dana&link=${key}\n`), res.text);
  assert.equal(JSON.stringify(res).includes(b64(trip.seeds.m1!)), false);
  assert.equal((await call(client, "chit_start_tab", { with: "Dana Cy" })).data.url, `${ORIGIN}/tab#with=Dana%20Cy&link=${key}`);
  // a tab of hers this link isn't in: not told (whoever shares the account would learn of it), only how to let it in
  await startTab(env, ana, "Cy");
  const hidden = await call(client, "chit_start_tab", { with: "Cy" });
  assert.equal(hidden.data.status, "link");
  // (the link's random key taken out first: about one in a hundred has "Cy" in it)
  const words = (text: string) => text.replaceAll(key, "KEY").replaceAll("Cy", "Dana").replace(/\s+/g, " ");
  assert.equal(words(hidden.text), words(res.text), "the same words whether one exists or not");

  // after the tab exists and the link covers it: "already", about this link's own tab only
  const { ledger: tab } = await startTab(env, ana, "Dana");
  tab.keys.m1 = ana;
  assert.equal((await cover(env, tab, "m1", trip.seeds.m1!)).status, 200);
  const again = await call(client, "chit_start_tab", { with: "dana" });
  assert.equal(again.data.status, "exists");
  assert.match(again.text, /log there with group "Dana"/);

  // Dana's link is only in the tab: she can't start one, and is told plainly
  const dana = await joinTab(env, tab, "m2", tab.invite!);
  const dc = await connect(env, dana.seed!);
  t.after(() => dc.close());
  const no = await raw(dc, "chit_start_tab", { with: "Cy" });
  assert.equal(no.isError, true);
  assert.match(no.text, /only be started by someone who is in a group here/);
});

test("instructions: the tab bullets only when tabs are about; without them the text is exactly as before", () => {
  const plain = instructionsFor({ saidBy: true, multi: true, mainCurrency: true, autoRate: true });
  assert.equal(instructionsFor({ saidBy: true, multi: true, mainCurrency: true, autoRate: true, tabs: false }), plain);
  assert.doesNotMatch(plain, /tab/i);
  const tabs = instructionsFor({ saidBy: true, multi: false, mainCurrency: true, autoRate: true, tabs: true });
  assert.match(tabs, /every write must pass group: a write without it is refused and saves nothing/);
  assert.match(tabs, /An entry with anyone besides the two of them is never a tab entry/);
  assert.doesNotMatch(tabs, /chit_start_tab/);
  const start = instructionsFor({ saidBy: true, multi: false, tabs: true, startTab: true });
  assert.match(start, /No tab with Dana yet\. One Face ID: <link>\. Say done and I'll log the lunch\./);
  assert.match(start, /Never start one on your own/);
});

// ---------------------------------------------------------------- starting fresh from a closed tab

/** Ana and Dana's tab with a balance (Dana owes Ana 12.00 EUR), closed by `closer`. Each is in an ordinary group of
 * their own when asked; otherwise the tab is made with the create key (Ana in no group) and Dana is only in it. */
async function closedTab(env: Env, o: { anaGroup?: boolean; danaGroup?: boolean; closer?: string } = {}) {
  const ana = await SoftPasskey.create();
  const danaKey = await SoftPasskey.create();
  if (o.anaGroup) await group(env, "Patagonia", "Ana", ana);
  if (o.danaGroup) await group(env, "Flat", "Dana", danaKey);
  const made = await startTab(env, ana, "Dana", "Ana", o.anaGroup ? {} : { "x-create-key": CREATE_KEY });
  assert.equal(made.res.status, 201, JSON.stringify(made.res.body));
  const tab = made.ledger;
  await joinTab(env, tab, "m2", tab.invite!, { passkey: danaKey, seed: null });
  assert.equal((await act(env, tab, "m1", { type: "expense", body: lunch("m1", 1200, 1200) })).status, 200);
  assert.equal((await act(env, tab, o.closer ?? "m2", { type: "close", body: {} })).status, 200);
  return { tab, ana, dana: danaKey, head: (await head(env, tab)).hash };
}

/** A fresh tab from `closed` (its genesis names it, signed), by `passkey` as `me`. */
async function startFresh(env: Env, passkey: SoftPasskey, closed: Ledger, h: string, me: string, other: string, headers: Record<string, string> = {}) {
  const { ledger, event } = await genesisEvent(env, { name: `${me} and ${other}`, admin: me, passkey, seed: null, tab: other, from: { group: closed.id, head: h } });
  const res = await api(env, "/api/groups", { method: "POST", headers, json: { event, view_key: ledger.viewKey } });
  return { res, ledger };
}

const exists = async (env: Env, l: Ledger) => (await api(env, `/api/g/${l.id}/events?after=0`, { headers: { "x-view-key": l.viewKey } })).status === 200;
const continued = async (env: Env, l: Ledger) => api(env, `/api/g/${l.id}/continued`, { headers: { "x-view-key": l.viewKey } });

test("starting fresh: one fresh tab per closed one, whoever asks first, whatever else makes them eligible; the other gets a 409 and nothing is made", async (t) => {
  for (const groups of [false, true]) {
    for (const first of ["Ana", "Dana"] as const) {
      const env = await boot({ tabWrites: true, memberTabs: true });
      t.after(() => env.running.close());
      const c = await closedTab(env, { anaGroup: true, danaGroup: groups });
      assert.deepEqual((await continued(env, c.tab)).body, { by: null });
      const [a, b] = first === "Ana" ? ([[c.ana, "Ana", "Dana"], [c.dana, "Dana", "Ana"]] as const) : ([[c.dana, "Dana", "Ana"], [c.ana, "Ana", "Dana"]] as const);
      const won = await startFresh(env, a[0], c.tab, c.head, a[1], a[2]);
      assert.equal(won.res.status, 201, JSON.stringify(won.res.body));
      assert.equal((await events(env, won.ledger)).length, 1, "the fresh tab holds its genesis only (the page brings the balance over)");
      const lost = await startFresh(env, b[0], c.tab, c.head, b[1], b[2]);
      assert.equal(lost.res.status, 409, `${first} first, groups ${groups}: ${JSON.stringify(lost.res.body)}`);
      assert.deepEqual(lost.res.body, { error: `${first} already started a fresh one from this tab. Ask ${first} for the link.`, code: "already_continued" });
      assert.equal(await exists(env, lost.ledger), false, "nothing was made for the second");
      // the same person again: said so
      const again = await startFresh(env, a[0], c.tab, c.head, a[1], a[2]);
      assert.equal(again.res.status, 409);
      assert.equal(again.res.body.error, "You already started a fresh one from this tab.");
      // the closed tab's page learns whether, and by whom; never which tab
      const seen = await continued(env, c.tab);
      assert.deepEqual(seen.body, { by: first === "Ana" ? "m1" : "m2" });
      assert.doesNotMatch(JSON.stringify(seen.body), new RegExp(won.ledger.id));
      assert.equal((await api(env, `/api/g/${c.tab.id}/continued`)).status, 401, "only with the closed tab's view key");
      assert.deepEqual((await continued(env, won.ledger)).body, { by: null });
    }
  }
});

test("starting fresh, the answer lost: the very same start sent again is told it's there (duplicate), not that it was started already", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const c = await closedTab(env, { anaGroup: true });
  const { ledger, event } = await genesisEvent(env, { name: "Ana and Dana", admin: "Ana", passkey: c.ana, seed: null, tab: "Dana", from: { group: c.tab.id, head: c.head } });
  const send = (viewKey: string) => api(env, "/api/groups", { method: "POST", json: { event, view_key: viewKey } });
  assert.equal((await send(ledger.viewKey)).status, 201);
  const again = await send(ledger.viewKey);
  assert.deepEqual([again.status, again.body.code], [409, "duplicate"]);
  assert.equal((await events(env, ledger)).length, 1);
});

test("starting fresh at the same time: exactly one wins; after a restart (even with the marks table emptied) it stays used", async (t) => {
  const path = dbPath();
  let env: Env | null = await boot({ dbPath: path, tabWrites: true, memberTabs: true });
  t.after(() => env?.running.close());
  const c = await closedTab(env, { anaGroup: true, danaGroup: true });
  const both = await Promise.all([startFresh(env, c.ana, c.tab, c.head, "Ana", "Dana"), startFresh(env, c.dana, c.tab, c.head, "Dana", "Ana")]);
  assert.deepEqual(both.map((x) => x.res.status).sort(), [201, 409]);
  const loser = both.find((x) => x.res.status === 409)!;
  assert.equal(await exists(env, loser.ledger), false);
  // a second closed tab, started fresh by nobody yet, for after the restart
  const d = await closedTab(env, { anaGroup: true });
  await env.running.close();
  env = null;
  // the marks are rows in SQLite, and rebuilt from the records themselves at every boot: even emptied, they come back
  const db = new DatabaseSync(path);
  db.exec("DELETE FROM tab_successors");
  db.close();
  env = await boot({ dbPath: path, tabWrites: true, memberTabs: true });
  assert.equal((await startFresh(env, c.ana, c.tab, c.head, "Ana", "Dana")).res.status, 409, "still used after a restart");
  assert.equal((await startFresh(env, c.dana, c.tab, c.head, "Dana", "Ana")).res.status, 409);
  const ok = await startFresh(env, d.dana, d.tab, d.head, "Dana", "Ana");
  assert.equal(ok.res.status, 201, JSON.stringify(ok.res.body));
});

test("starting fresh is refused from a wrong head, an open tab, a group, an unknown record, by a stranger or by the wrong passkey; and only by a member start or the key, both counting", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const c = await closedTab(env, { anaGroup: true });
  const refused = async (r: { res: { status: number; body: any } }, why: RegExp) => {
    assert.equal(r.res.status, 403, JSON.stringify(r.res.body));
    assert.equal(r.res.body.code, "not_eligible");
    assert.match(r.res.body.error, why);
  };
  // the head this page signed is not the closed tab's
  await refused(await startFresh(env, c.ana, c.tab, b64(crypto.getRandomValues(new Uint8Array(32))), "Ana", "Dana"), /doesn't match what this page signed/);
  // an open tab
  const open = await startTab(env, c.ana, "Cy");
  await refused(await startFresh(env, c.ana, open.ledger, (await head(env, open.ledger)).hash, "Ana", "Cy"), /isn't closed/);
  // an ordinary group, and a record that isn't there
  const trip = await group(env, "Ski week", "Ana", c.ana);
  await refused(await startFresh(env, c.ana, trip, (await head(env, trip)).hash, "Ana", "Ben"), /Only one of the two people in that tab/);
  await refused(await startFresh(env, c.ana, { ...trip, id: b64(crypto.getRandomValues(new Uint8Array(16))) }, c.head, "Ana", "Dana"), /Only one of the two people/);
  // a stranger (in a group here) and a passkey that is not one of the two
  const cy = await SoftPasskey.create();
  await group(env, "Club", "Cy", cy);
  await refused(await startFresh(env, cy, c.tab, c.head, "Cy", "Dana"), /Only one of the two people/);
  await refused(await startFresh(env, cy, c.tab, c.head, "Ana", "Dana"), /Only one of the two people/);
  // none of that used it up; the create key goes through the same rule and uses it up too
  assert.deepEqual((await continued(env, c.tab)).body, { by: null });
  await refused(await startFresh(env, cy, c.tab, c.head, "Cy", "Dana", { "x-create-key": CREATE_KEY }), /Only one of the two people/);
  const byKey = await startFresh(env, c.dana, c.tab, c.head, "Dana", "Ana", { "x-create-key": CREATE_KEY });
  assert.equal(byKey.res.status, 201, JSON.stringify(byKey.res.body));
  assert.equal((await startFresh(env, c.ana, c.tab, c.head, "Ana", "Dana")).res.status, 409);
  // a closed tab is no longer a way to start any other tab
  const onlyTab = await closedTab(env);
  assert.equal((await startTab(env, onlyTab.dana, "Ben", "Dana")).res.status, 403, "an ordinary start needs a group");
  // Ana lost her passkey: Dana, only in the tab, starts it fresh
  assert.equal((await startFresh(env, onlyTab.dana, onlyTab.tab, onlyTab.head, "Dana", "Ana")).res.status, 201);
});

test("starting fresh needs MEMBER_TABS: with TAB_WRITES alone a genesis naming a closed tab is refused, even with the key", async (t) => {
  const path = dbPath();
  const first = await boot({ dbPath: path, tabWrites: true, memberTabs: true });
  let c: Awaited<ReturnType<typeof closedTab>>;
  try {
    c = await closedTab(first, { anaGroup: true });
  } finally {
    await first.running.close();
  }
  const env = await boot({ dbPath: path, tabWrites: true });
  t.after(() => env.running.close());
  const r = await startFresh(env, c.ana, c.tab, c.head, "Ana", "Dana", { "x-create-key": CREATE_KEY });
  assert.equal(r.res.status, 403);
  assert.match(r.res.body.error, /isn't switched on/);
  assert.deepEqual((await continued(env, c.tab)).body, { by: null }, "without MEMBER_TABS the server says nothing either way");
});
