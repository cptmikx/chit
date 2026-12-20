// Groups people start themselves (MEMBER_GROUPS): no key, no code, the passkey must be in a group here (found by
// folding); caps per person and on the server, in SQLite; one genesis that invites everyone named and brings the
// connector link that asked (by the same passkey); chit_start_group, its link, and logging with people not joined yet.
// A real server on a random port with a temp DB, software passkeys, the SDK's MCP client. Fixture people: Ana, Ben, Cy,
// Dana, Eli.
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
import { ed25519PublicKey, ed25519Sign, joinMessage, lowS, pkhOf, proofChallenge } from "../src/core/crypto.ts";
import { balances } from "../src/core/ledger.ts";
import type { B64, SignedEvent, SigWebAuthn, UnsignedEvent } from "../src/core/types.ts";
import { startServer, type Running, type StartOptions } from "../src/server/main.ts";
import { instructionsFor } from "../src/server/mcp.ts";
import { START_GROUP_MAX, startGroupUrl } from "../src/server/start-group.ts";
import { parseRoute } from "../web/links.ts";

const ORIGIN = "http://localhost:5173";
const RP_ID = "localhost";
const CREATE_KEY = "test-create-key-0123456789abcdef0123456789";
const DAY = 86_400_000;
const FOUR = ["Ben", "Cy", "Dana", "Eli"];

const scratch = mkdtempSync(join(tmpdir(), "chit-groups-test-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
let dbCount = 0;
const dbPath = () => join(scratch, `db-${++dbCount}.sqlite`);

// ---------------------------------------------------------------- fixtures (as in tabs-server.test.ts)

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
  /** A WebAuthn answer to a server's challenge (a device proof). */
  async answer(challenge: B64): Promise<SigWebAuthn> {
    const clientData = utf8(JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN, crossOrigin: false }));
    const authData = concat(await sha256(utf8(RP_ID)), new Uint8Array([0x05, 0, 0, 0, 1]));
    const signed = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key, concat(authData, await sha256(clientData))));
    return { alg: "webauthn", cred: this.cred, auth_data: b64(authData), client_data: b64(clientData), sig: b64(lowS(der(signed))) };
  }
  async sign(e: UnsignedEvent): Promise<SignedEvent> {
    const clientData = utf8(JSON.stringify({ type: "webauthn.get", challenge: await webauthnChallenge(e), origin: ORIGIN, crossOrigin: false }));
    const authData = concat(await sha256(utf8(RP_ID)), new Uint8Array([0x05, 0, 0, 0, 1]));
    const signed = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key, concat(authData, await sha256(clientData))));
    const sig: SigWebAuthn = { alg: "webauthn", cred: this.cred, auth_data: b64(authData), client_data: b64(clientData), sig: b64(lowS(der(signed))) };
    return { ...e, sig } as SignedEvent;
  }
}

const newSeed = () => crypto.getRandomValues(new Uint8Array(32));
const pub = async (seed: Uint8Array) => b64(await ed25519PublicKey(seed));

interface Env {
  running: Running;
  url: string;
  clock: { t: number };
  db: string;
}

type BootOptions = Partial<Pick<StartOptions, "dbPath" | "tabWrites" | "memberTabs" | "memberGroups" | "groupCaps" | "tabCaps" | "groupsPerHour" | "tickSync">> & { t?: number };

/** Every older switch on (as tabs-server.test.ts boots); MEMBER_GROUPS as given, off by default. */
async function boot(options: BootOptions = {}): Promise<Env> {
  const clock = { t: options.t ?? Date.parse("2026-12-20T12:00:00.000Z") };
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
    ...(options.memberGroups ? { memberGroups: true } : {}),
    ...(options.groupCaps ? { groupCaps: options.groupCaps } : {}),
    ...(options.tabCaps ? { tabCaps: options.tabCaps } : {}),
    ...(options.groupsPerHour ? { groupsPerHour: options.groupsPerHour } : {}),
    ...(options.tickSync ? { tickSync: true } : {}),
    createKey: CREATE_KEY,
    webRoot: join(scratch, "no-web"),
    now: () => clock.t,
    log: () => undefined,
  });
  return { running, url: running.url, clock, db };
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

interface Ledger {
  id: string;
  viewKey: string;
  keys: Record<string, SoftPasskey>;
  seeds: Record<string, Uint8Array>;
  /** the invite seed per member id, for people the genesis invited */
  invites: Record<string, Uint8Array>;
  count: number;
}

/** A genesis by `passkey`: a connector link of its own (`seed`), or the session `session` given, or none (null);
 * `invites`: the people it invites itself. */
async function genesisEvent(
  env: Env,
  o: { name: string; admin?: string; passkey?: SoftPasskey; seed?: Uint8Array | null; session?: { key: string; label: string; expires: string }; invites?: string[]; pkhs?: Array<string | undefined>; extra?: Record<string, unknown> },
): Promise<{ ledger: Ledger; event: SignedEvent }> {
  const passkey = o.passkey ?? (await SoftPasskey.create());
  const seed = o.seed === null || o.session ? undefined : (o.seed ?? newSeed());
  const id = b64(crypto.getRandomValues(new Uint8Array(16)));
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const seeds = (o.invites ?? []).map(() => newSeed());
  const session = o.session ?? (seed ? { key: await pub(seed), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() } : undefined);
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
      ...(session ? { session } : {}),
      ...(o.invites ? { invites: await Promise.all(o.invites.map(async (name, i) => ({ name, invite_key: await pub(seeds[i]!), ...(o.pkhs?.[i] ? { pkh: o.pkhs[i] } : {}) }))) } : {}),
      ...(o.extra ?? {}),
    },
  } as UnsignedEvent);
  const invites = Object.fromEntries(seeds.map((s, i) => [`m${i + 2}`, s]));
  return { ledger: { id, viewKey, keys: { m1: passkey }, seeds: seed ? { m1: seed } : {}, invites, count: 1 + seeds.length }, event };
}

/** An ordinary group, made with the create key. */
async function group(env: Env, name: string, admin = "Ana", passkey?: SoftPasskey): Promise<Ledger> {
  const { ledger, event } = await genesisEvent(env, { name, admin, ...(passkey ? { passkey } : {}) });
  const res = await api(env, "/api/groups", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: { event, view_key: ledger.viewKey } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return ledger;
}

/** A group started by a person with their own passkey (MEMBER_GROUPS): no key, no code; `claude`: the session it
 * brings (the link the person already uses), as the page puts it in. */
async function startGroup(
  env: Env,
  passkey: SoftPasskey,
  name: string,
  people: string[] = FOUR,
  o: { me?: string; claude?: { seed: Uint8Array; expiresInMs?: number }; headers?: Record<string, string>; pkhs?: Array<string | undefined> } = {},
) {
  const session = o.claude ? { key: await pub(o.claude.seed), label: "Claude connector", expires: new Date(env.clock.t + (o.claude.expiresInMs ?? 20 * DAY)).toISOString() } : undefined;
  const { ledger, event } = await genesisEvent(env, { name, admin: o.me ?? "Ana", passkey, seed: null, ...(session ? { session } : {}), ...(people.length ? { invites: people } : {}), ...(o.pkhs ? { pkhs: o.pkhs } : {}) });
  const res = await api(env, "/api/groups", { method: "POST", headers: o.headers ?? {}, json: { event, view_key: ledger.viewKey } });
  return { res, ledger, event };
}

async function events(env: Env, l: Ledger): Promise<SignedEvent[]> {
  const res = await api(env, `/api/g/${l.id}/events?after=0`, { headers: { "x-view-key": l.viewKey } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.events;
}

const exists = async (env: Env, l: Ledger) => (await api(env, `/api/g/${l.id}/events?after=0`, { headers: { "x-view-key": l.viewKey } })).status === 200;

async function next(env: Env, l: Ledger, actor: string, rest: Pick<UnsignedEvent, "type" | "body">): Promise<UnsignedEvent> {
  const res = await api(env, `/api/g/${l.id}/events?after=0`, { headers: { "x-view-key": l.viewKey } });
  const h = res.body.head;
  return { v: 1, group: l.id, seq: h.seq + 1, prev: h.hash, ts: new Date(env.clock.t).toISOString(), actor, ...rest } as UnsignedEvent;
}

async function act(env: Env, l: Ledger, actor: string, rest: Pick<UnsignedEvent, "type" | "body">) {
  const event = await l.keys[actor]!.sign(await next(env, l, actor, rest));
  return api(env, `/api/g/${l.id}/events`, { method: "POST", headers: { "x-view-key": l.viewKey }, json: { event } });
}

/** A person joins with their invite seed, a new passkey (or `passkey`) and a link of their own. */
async function joinAs(env: Env, l: Ledger, member: string, inviteSeed: Uint8Array, passkey?: SoftPasskey) {
  const pk = passkey ?? (await SoftPasskey.create());
  const seed = newSeed();
  const event = await pk.sign(
    await next(env, l, member, {
      type: "join",
      body: {
        member,
        passkey: pk.ref,
        invite_sig: b64(await ed25519Sign(inviteSeed, joinMessage(l.id, member, await pkhOf(pk.spki)))),
        session: { key: await pub(seed), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() },
      },
    }),
  );
  const res = await api(env, `/api/g/${l.id}/events`, { method: "POST", headers: { "x-view-key": l.viewKey }, json: { event } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  l.keys[member] = pk;
  l.seeds[member] = seed;
  return { passkey: pk, seed };
}

/** The admin invites a person by passkey (an `invite` event); they join. */
async function invite(env: Env, l: Ledger, name: string, passkey?: SoftPasskey) {
  const member = `m${++l.count}`;
  const seed = newSeed();
  const res = await act(env, l, "m1", { type: "invite", body: { member, name, invite_key: await pub(seed) } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await joinAs(env, l, member, seed, passkey);
  return member;
}

interface Result {
  text: string;
  data: any;
  isError: boolean;
}

async function connect(env: Env, seed: Uint8Array): Promise<Client> {
  const client = new Client({ name: "groups-test", version: "1.0.0" });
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

/** Ana in "Patagonia" with Ben, made with the create key: the usual start. */
async function anaInAGroup(env: Env) {
  const ana = await SoftPasskey.create();
  const trip = await group(env, "Patagonia", "Ana", ana);
  await invite(env, trip, "Ben");
  return { ana, trip };
}

// ---------------------------------------------------------------- the switch

test("off by default: no key and no code is refused as ever, a genesis that invites is refused even with the key (the code stays unused), no table, no tool", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const cfg = await api(env, "/api/config");
  assert.equal("member_groups" in cfg.body, false, "the config answers as before");
  assert.deepEqual(tables(env.db), ["create_codes", "events", "groups", "session_groups", "sessions"], "no new table");
  const { ana, trip } = await anaInAGroup(env);

  const none = await startGroup(env, ana, "Rio Carnival");
  assert.equal(none.res.status, 401);
  assert.equal(await exists(env, none.ledger), false, "nothing was made");
  const plain = await startGroup(env, ana, "Rio Carnival", []);
  assert.equal(plain.res.status, 401, "a plain group with no key: unauthorised, as before");

  const byKey = await startGroup(env, ana, "Rio Carnival", FOUR, { headers: { "x-create-key": CREATE_KEY } });
  assert.equal(byKey.res.status, 400);
  assert.match(byKey.res.body.error, /inviting people in the first entry is not switched on/);
  const code = await api(env, "/api/create-codes", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: {} });
  const byCode = await startGroup(env, ana, "Rio Carnival", FOUR, { headers: { "x-create-code": code.body.code } });
  assert.equal(byCode.res.status, 400);
  const used = await startGroup(env, ana, "Rio Carnival", [], { headers: { "x-create-code": code.body.code } });
  assert.equal(used.res.status, 201, "the code was not used up by the refused one");

  const client = await connect(env, trip.seeds.m1!);
  t.after(() => client.close());
  assert.equal((await client.listTools()).tools.some((x) => x.name === "chit_start_group"), false, "no tool");
  assert.doesNotMatch(client.getInstructions() ?? "", /chit_start_group/);
  assert.doesNotMatch((await call(client, "chit_invite", { name: "Cy" })).text, /chit_start_group/);
});

test("MEMBER_TABS alone changes nothing for groups: an ordinary genesis with no key is refused as before", async (t) => {
  const env = await boot({ tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana } = await anaInAGroup(env);
  assert.equal((await startGroup(env, ana, "Rio Carnival", [])).res.status, 401);
  assert.equal((await startGroup(env, ana, "Rio Carnival")).res.status, 400, "and no genesis that invites");
});

test("on: Ana starts Rio Carnival with her passkey, no key: one genesis makes her admin, invites Ben, Cy, Dana and Eli, and brings her Claude link in", async (t) => {
  const env = await boot({ memberGroups: true });
  t.after(() => env.running.close());
  const cfg = await api(env, "/api/config");
  assert.equal(cfg.body.member_groups, true);
  assert.equal("tabs" in cfg.body, false, "nothing about tabs");
  assert.deepEqual(tables(env.db), ["create_codes", "events", "group_invites", "group_starts", "groups", "invite_declines", "member_pkhs", "session_groups", "sessions"]);
  const { ana, trip } = await anaInAGroup(env);

  const { res, ledger } = await startGroup(env, ana, "Rio Carnival", FOUR, { claude: { seed: trip.seeds.m1! } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const all = await events(env, ledger);
  assert.equal(all.length, 1, "one entry: one passkey signature");
  const st = await foldAll(all);
  assert.equal(st.name, "Rio Carnival");
  assert.deepEqual(
    st.members.map((m) => [m.id, m.name, m.admin, m.joined_seq]),
    [
      ["m1", "Ana", true, 1],
      ["m2", "Ben", false, null],
      ["m3", "Cy", false, null],
      ["m4", "Dana", false, null],
      ["m5", "Eli", false, null],
    ],
  );
  assert.equal(st.sessions[0]!.key, await pub(trip.seeds.m1!), "her existing link, not a new one");

  // that same link: both groups at once, nothing to reconnect; the flights logged with people not joined yet
  const client = await connect(env, trip.seeds.m1!);
  t.after(() => client.close());
  const g = await call(client, "chit_group");
  assert.match(g.text, /Rio Carnival/);
  const flights = await call(client, "chit_add_expense", {
    group: "Rio Carnival",
    desc: "Plane tickets",
    total: "2400",
    currency: "USD",
    paid_by: "me",
    split_equally: ["me", "Ben", "Cy", "Dana"],
    kind: "flight",
    confirmed: true,
  });
  assert.equal(flights.data.status, "recorded", flights.text);
  const after = await foldAll(await events(env, ledger));
  assert.deepEqual(balances(after), { USD: { m1: 180_000, m2: -60_000, m3: -60_000, m4: -60_000 } }, "Eli is not in it");
  // and Ben joins later with his own link from the page, the entry waiting for him
  await joinAs(env, ledger, "m2", ledger.invites.m2!);
  const joined = await foldAll(await events(env, ledger));
  assert.equal(joined.members[1]!.joined_seq, 3);
  // a write with no group on a link in two groups still comes back as a preview first (nothing new)
  const assumed = await raw(client, "chit_add_expense", { desc: "Taxi", total: "40", currency: "USD", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
  assert.notEqual(assumed.data?.status, "recorded", "no default write slips into the other group");
});

test("a group started with no invites, and one with a single person: both fine; the passkey's name is its admin's", async (t) => {
  const env = await boot({ memberGroups: true });
  t.after(() => env.running.close());
  const { ana } = await anaInAGroup(env);
  const alone = await startGroup(env, ana, "Flat", []);
  assert.equal(alone.res.status, 201, JSON.stringify(alone.res.body));
  const one = await startGroup(env, ana, "Ski week", ["Cy"]);
  assert.equal(one.res.status, 201, JSON.stringify(one.res.body));
  assert.deepEqual((await foldAll(await events(env, one.ledger))).members.map((m) => m.name), ["Ana", "Cy"]);
});

// ---------------------------------------------------------------- who may start one

test("eligibility, by folding: joined in a group yes; a stranger, a removed member, someone only invited, and someone only in a tab no; nothing is made", async (t) => {
  const env = await boot({ memberGroups: true, tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  assert.equal((await startGroup(env, ana, "Rio Carnival")).res.status, 201);

  const stranger = await startGroup(env, await SoftPasskey.create(), "Rio Carnival", ["Ben"], { me: "Cy" });
  assert.equal(stranger.res.status, 403);
  assert.equal(stranger.res.body.code, "not_eligible");
  assert.match(stranger.res.body.error, /Only someone who is in a group on this server can start a group this way/);
  assert.equal(await exists(env, stranger.ledger), false);

  // Ben is removed from his only group: the index still names it, the fold says no
  const benKey = trip.keys.m2!;
  assert.equal((await act(env, trip, "m1", { type: "remove_member", body: { member: "m2" } })).status, 200);
  assert.equal((await startGroup(env, benKey, "Ben's trip", ["Cy"], { me: "Ben" })).res.status, 403);

  // Dana only in a tab Ana started: a tab never makes anyone eligible
  const danaKey = await SoftPasskey.create();
  const tabSeed = newSeed();
  const { ledger: tab, event: tabGenesis } = await (async () => {
    const passkey = ana;
    const id = b64(crypto.getRandomValues(new Uint8Array(16)));
    const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
    const event = await passkey.sign({
      v: 1,
      group: id,
      seq: 1,
      prev: "",
      ts: new Date(env.clock.t).toISOString(),
      actor: "m1",
      type: "genesis",
      body: { name: "Ana and Dana", origin: ORIGIN, rp_id: RP_ID, admin_name: "Ana", passkey: passkey.ref, view_hash: b64(await sha256(utf8(viewKey))), tab: { name: "Dana", invite_key: await pub(tabSeed) } },
    } as UnsignedEvent);
    return { ledger: { id, viewKey, keys: { m1: passkey }, seeds: {}, invites: {}, count: 2 } as Ledger, event };
  })();
  assert.equal((await api(env, "/api/groups", { method: "POST", json: { event: tabGenesis, view_key: tab.viewKey } })).status, 201);
  await joinAs(env, tab, "m2", tabSeed, danaKey);
  assert.equal((await startGroup(env, danaKey, "Dana's", ["Cy"], { me: "Dana" })).res.status, 403);

  // the key route is as ever (and takes a genesis that invites, with the switch on)
  assert.equal((await startGroup(env, await SoftPasskey.create(), "Keyed", FOUR, { me: "Ana", headers: { "x-create-key": CREATE_KEY } })).res.status, 201);
});

test("caps: 3 a day per person, 20 ever, 30 a day on the server; a rolling 24 h window; tabs counted apart; each one of the hour's new groups; kept across a restart", async (t) => {
  const path = dbPath();
  let env = await boot({ dbPath: path, memberGroups: true, tabWrites: true, memberTabs: true, groupCaps: { perPerson: 2, total: 3, server: 4, windowMs: DAY } });
  const { ana } = await anaInAGroup(env);
  assert.equal((await startGroup(env, ana, "One", ["Ben"])).res.status, 201);
  assert.equal((await startGroup(env, ana, "Two", ["Ben"])).res.status, 201);
  const third = await startGroup(env, ana, "Three", ["Ben"]);
  assert.equal(third.res.status, 429);
  assert.equal(third.res.body.code, "rate_limited");
  assert.equal(third.res.body.error, "You started 2 groups in the last 24 hours. Try again tomorrow.");
  assert.equal(await exists(env, third.ledger), false);
  // a tab is counted apart (its own caps)
  const tabSeed = newSeed();
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const tabEvent = await ana.sign({
    v: 1,
    group: b64(crypto.getRandomValues(new Uint8Array(16))),
    seq: 1,
    prev: "",
    ts: new Date(env.clock.t).toISOString(),
    actor: "m1",
    type: "genesis",
    body: { name: "Ana and Dana", origin: ORIGIN, rp_id: RP_ID, admin_name: "Ana", passkey: ana.ref, view_hash: b64(await sha256(utf8(viewKey))), tab: { name: "Dana", invite_key: await pub(tabSeed) } },
  } as UnsignedEvent);
  assert.equal((await api(env, "/api/groups", { method: "POST", json: { event: tabEvent, view_key: viewKey } })).status, 201);
  // exactly 24 h later the first ones fall out of the window: one more
  env.clock.t += DAY;
  assert.equal((await startGroup(env, ana, "Three", ["Ben"])).res.status, 201);
  await env.running.close();

  // after a restart the counts are where they were: 3 ever is all she gets
  env = await boot({ dbPath: path, memberGroups: true, groupCaps: { perPerson: 2, total: 3, server: 4, windowMs: DAY }, t: env.clock.t + 2 * DAY });
  const ever = await startGroup(env, ana, "Four", ["Ben"]);
  assert.equal(ever.res.status, 429);
  assert.equal(ever.res.body.error, "You have started 3 groups on this server, the most one person can.");
  // the server's own cap: Cy (in a group) starts until the server has had 4 within the day
  const cyKey = await SoftPasskey.create();
  await group(env, "Flat", "Cy", cyKey);
  const caps = { perPerson: 9, total: 9, server: 2, windowMs: DAY };
  await env.running.close();
  env = await boot({ dbPath: path, memberGroups: true, groupCaps: caps, t: env.clock.t });
  const last = env;
  t.after(() => last.running.close());
  assert.equal((await startGroup(env, cyKey, "A", ["Ben"], { me: "Cy" })).res.status, 201);
  assert.equal((await startGroup(env, cyKey, "B", ["Ben"], { me: "Cy" })).res.status, 201);
  const full = await startGroup(env, cyKey, "C", ["Ben"], { me: "Cy" });
  assert.equal(full.res.status, 429);
  assert.equal(full.res.body.error, "Too many groups were started on this server in the last 24 hours. Try again later.");
});

test("the hour's limit on new groups counts groups people start themselves too", async (t) => {
  const env = await boot({ memberGroups: true, groupsPerHour: 3 });
  t.after(() => env.running.close());
  const { ana } = await anaInAGroup(env); // the first of the hour
  assert.equal((await startGroup(env, ana, "One", ["Ben"])).res.status, 201);
  assert.equal((await startGroup(env, ana, "Two", ["Cy"])).res.status, 201);
  const over = await startGroup(env, ana, "Three", ["Dana"]);
  assert.equal(over.res.status, 429);
  assert.match(over.res.body.error, /too many groups were created in the last hour/);
});

// ---------------------------------------------------------------- the Claude link it brings in

test("link coverage: only the passkey that granted the link brings it in, while it works, and no longer than there; nothing else changes for keyed groups", async (t) => {
  const env = await boot({ memberGroups: true });
  t.after(() => env.running.close());
  const { ana, trip } = await anaInAGroup(env);
  const bens = trip.seeds.m2!;

  // Ben's link (another passkey granted it): refused, nothing made
  const other = await startGroup(env, ana, "Rio Carnival", FOUR, { claude: { seed: bens } });
  assert.equal(other.res.status, 400);
  assert.equal(other.res.body.code, "not_authorised");
  assert.equal(await exists(env, other.ledger), false);
  // a later end than it has where it lives: refused
  const longer = await startGroup(env, ana, "Rio Carnival", FOUR, { claude: { seed: trip.seeds.m1!, expiresInMs: 60 * DAY } });
  assert.equal(longer.res.status, 400);
  assert.equal(longer.res.body.code, "bad_time");
  // revoked where it lives: refused
  const seed2 = newSeed();
  assert.equal((await act(env, trip, "m1", { type: "delegate", body: { key: await pub(seed2), label: "Claude 2", expires: new Date(env.clock.t + 20 * DAY).toISOString() } })).status, 200);
  assert.equal((await act(env, trip, "m1", { type: "revoke", body: { key: await pub(seed2) } })).status, 200);
  assert.equal((await startGroup(env, ana, "Rio Carnival", FOUR, { claude: { seed: seed2 } })).res.status, 400);
  // with the create key the old rule holds: a key from another group needs its own proof
  const keyed = await startGroup(env, ana, "Keyed", FOUR, { claude: { seed: trip.seeds.m1! }, headers: { "x-create-key": CREATE_KEY } });
  assert.equal(keyed.res.status, 400);
  assert.equal(keyed.res.body.code, "duplicate");
  // and a delegate into an ordinary group by passkey alone is refused as ever
  const fresh = await startGroup(env, ana, "Rio Carnival", FOUR);
  assert.equal(fresh.res.status, 201);
  fresh.ledger.keys.m1 = ana;
  const delegate = await act(env, fresh.ledger, "m1", { type: "delegate", body: { key: await pub(trip.seeds.m1!), label: "Claude connector", expires: new Date(env.clock.t + 20 * DAY).toISOString() } });
  assert.equal(delegate.status, 400);
  assert.equal(delegate.body.code, "duplicate");
  // the same genesis sent again (its answer lost): "duplicate", and the page finds it there
  const again = await api(env, "/api/groups", { method: "POST", json: { event: fresh.event, view_key: fresh.ledger.viewKey } });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "duplicate");
});

// ---------------------------------------------------------------- chit_start_group

test("chit_start_group: only with the switch; a link for this person, naming the people and the link that asked; plain refusals", async (t) => {
  const env = await boot({ memberGroups: true });
  t.after(() => env.running.close());
  const { trip } = await anaInAGroup(env);
  const client = await connect(env, trip.seeds.m1!);
  t.after(() => client.close());
  const tool = (await client.listTools()).tools.find((x) => x.name === "chit_start_group");
  assert.ok(tool, "offered");
  assert.equal(tool.annotations?.readOnlyHint, true, "writes nothing");
  assert.match(client.getInstructions() ?? "", /New group Rio Carnival with Ben, Cy, Dana and Eli\. One Face ID: <link>\. Say done and I'll log the flights\./);
  assert.match(client.getInstructions() ?? "", /Never start a group on your own/);

  const res = await call(client, "chit_start_group", { name: "Rio Carnival", with: FOUR });
  const key = await pub(trip.seeds.m1!);
  const url = `${ORIGIN}/new#name=Rio%20Carnival&with=Ben&with=Cy&with=Dana&with=Eli&link=${key}`;
  assert.equal(res.data.status, "link");
  assert.equal(res.data.url, url);
  assert.equal(startGroupUrl(ORIGIN, "Rio Carnival", FOUR, key), url);
  assert.deepEqual(res.data.with, FOUR);
  assert.equal(
    res.text,
    `New group Rio Carnival with Ben, Cy, Dana and Eli. Nothing is made until the person opens this link. One Face ID: ${url}\n` +
      'Ask them to open it and say done; then log with group "Rio Carnival" (nothing to reconnect). Once it is made, Ben, Cy, Dana and Eli are invited, not joined yet: entries can name them before they join. If "Rio Carnival" is not found then, call chit_group: they may have renamed it on the page, or left Claude out.',
  );
  assert.equal(JSON.stringify(res).includes(b64(trip.seeds.m1!)), false, "never the link's secret");
  // the page reads back exactly what the tool put in
  const r = parseRoute("/new", new URL(url).hash);
  assert.deepEqual(r, { kind: "startGroup", name: "Rio Carnival", with: FOUR, link: key });
  // names with spaces, accents and signs come through whole
  const odd = await call(client, "chit_start_group", { name: "Ski & Spa #2", with: ["Dana Ló", "Eli=E"] });
  assert.deepEqual(parseRoute("/new", new URL(odd.data.url).hash), { kind: "startGroup", name: "Ski & Spa #2", with: ["Dana Ló", "Eli=E"], link: key });

  const no = async (args: Record<string, unknown>, re: RegExp) => {
    const x = await raw(client, "chit_start_group", args);
    assert.equal(x.isError, true, JSON.stringify(args));
    assert.match(x.text, re);
  };
  await no({ name: "", with: FOUR }, /say what the group is called/);
  await no({ name: "Rio Carnival", with: [] }, /say who is in it/);
  await no({ name: "Rio Carnival", with: ["  "] }, /say who is in it/);
  await no({ name: "Rio Carnival", with: Array.from({ length: START_GROUP_MAX + 1 }, (_, i) => `Guest ${i}`) }, /at most 20 people at once/);
  await no({ name: "Rio Carnival", with: ["Ben", "ben"] }, /ben is named twice/);
  await no({ name: "Rio Carnival", with: ["me", "Ben"] }, /leave the person out of with/);
  await no({ name: "Rio Carnival", with: ["Ana", "Ben"] }, /"Ana" is the person's own name/);
  await no({ name: "Rio Carnival", with: ["m3"] }, /member number/);
  await no({ name: "m2", with: ["Ben"] }, /can't look like a member number/);
  // a group of this link with that name: never guessed to be the one meant, never a second one group can't tell apart
  const same = await raw(client, "chit_start_group", { name: "patagonia", with: ["Cy"] });
  assert.equal(same.isError, true);
  assert.match(same.text, /^Not started: this link is in a group called Patagonia already, and group "patagonia" would name that\. Ask the person once/);

  // chit_invite keeps the passkey truth and points to the new tool; a name it doesn't know says to finish the page
  const inv = await call(client, "chit_invite", { name: "Cy" });
  assert.match(inv.text, /Inviting needs your passkey/);
  assert.match(inv.text, /To start a new group with people, use chit_start_group/);
  const early = await raw(client, "chit_add_expense", { group: "Rio Carnival", desc: "Plane tickets", total: "2400", paid_by: "me", split_equally: ["me", "Ben"], confirmed: true });
  assert.equal(early.isError, true);
  assert.match(early.text, /it is here once they finish on that page: ask them to say done first/);
});

test("instructions: the start-group bullet only with the switch; without it the text is exactly as before", () => {
  const plain = instructionsFor({ saidBy: true, multi: false, mainCurrency: true, autoRate: true });
  assert.equal(instructionsFor({ saidBy: true, multi: false, mainCurrency: true, autoRate: true, startGroup: false }), plain);
  assert.doesNotMatch(plain, /chit_start_group/);
  const on = instructionsFor({ saidBy: true, multi: false, mainCurrency: true, autoRate: true, startGroup: true });
  assert.match(on, /only when the person asks/);
  assert.match(on, /ask once, offering the likeliest names as choices/);
  assert.match(on, /log what they asked with group set to the new name/);
  assert.match(on, /One connector link can be in several of the person's groups/, "the several-groups bullet comes with it");
  // with tabs about, the strict wording, and both start bullets
  const both = instructionsFor({ saidBy: false, multi: true, tabs: true, startTab: true, startGroup: true });
  assert.match(both, /chit_start_tab/);
  assert.match(both, /chit_start_group/);
});

test("a link only in tabs is told plainly it can't start a group", async (t) => {
  const env = await boot({ memberGroups: true, tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const ana = await SoftPasskey.create();
  const seed = newSeed();
  const tabSeed = newSeed();
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const event = await ana.sign({
    v: 1,
    group: b64(crypto.getRandomValues(new Uint8Array(16))),
    seq: 1,
    prev: "",
    ts: new Date(env.clock.t).toISOString(),
    actor: "m1",
    type: "genesis",
    body: {
      name: "Ana and Dana",
      origin: ORIGIN,
      rp_id: RP_ID,
      admin_name: "Ana",
      passkey: ana.ref,
      view_hash: b64(await sha256(utf8(viewKey))),
      session: { key: await pub(seed), label: "Claude connector", expires: new Date(env.clock.t + 20 * DAY).toISOString() },
      tab: { name: "Dana", invite_key: await pub(tabSeed) },
    },
  } as UnsignedEvent);
  assert.equal((await api(env, "/api/groups", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: { event, view_key: viewKey } })).status, 201);
  const client = await connect(env, seed);
  t.after(() => client.close());
  const no = await raw(client, "chit_start_group", { name: "Rio Carnival", with: ["Ben"] });
  assert.equal(no.isError, true);
  assert.match(no.text, /only be started this way by someone who is in a group here/);
});

// ---------------------------------------------------------------- join through Claude (chit_join, MEMBER_GROUPS)

/** A join by `passkey` (one the person already uses) carrying `session`, as the page sends it; the answer, unchecked. */
async function joinWith(env: Env, l: Ledger, member: string, inviteSeed: Uint8Array, passkey: SoftPasskey, session: { key: string; label: string; expires: string }) {
  const event = await passkey.sign(
    await next(env, l, member, {
      type: "join",
      body: { member, passkey: passkey.ref, invite_sig: b64(await ed25519Sign(inviteSeed, joinMessage(l.id, member, await pkhOf(passkey.spki)))), session },
    }),
  );
  return api(env, `/api/g/${l.id}/events`, { method: "POST", headers: { "x-view-key": l.viewKey }, json: { event } });
}

/** Cy already uses Chit: her own group "Ski" (her passkey, her Claude link). Ana's "Rio Carnival" invites her. */
async function cyAndRio(env: Env) {
  const cy = await SoftPasskey.create();
  const ski = await group(env, "Ski", "Cy", cy);
  const rio = await group(env, "Rio Carnival", "Ana");
  const seed = newSeed();
  const member = `m${++rio.count}`;
  assert.equal((await act(env, rio, "m1", { type: "invite", body: { member, name: "Cy", invite_key: await pub(seed) } })).status, 200);
  const link = { key: await pub(ski.seeds.m1!), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() };
  return { cy, ski, rio, seed, member, link };
}

test("join through Claude: one passkey signature joins with the passkey and brings the Claude link the person already uses", async (t) => {
  const env = await boot({ memberGroups: true });
  t.after(() => env.running.close());
  const { cy, ski, rio, seed, member, link } = await cyAndRio(env);
  const res = await joinWith(env, rio, member, seed, cy, link);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // the same link, nothing reconnected: Rio Carnival is one of its groups at the next call
  const client = await connect(env, ski.seeds.m1!);
  t.after(() => client.close());
  const g = await call(client, "chit_group", { group: "Rio Carnival" });
  assert.match(g.text, /Rio Carnival · you are Cy/);
  // the same URL again: the invite is used
  const again = await joinWith(env, rio, member, seed, cy, link);
  assert.equal(again.body.code, "duplicate", JSON.stringify(again.body));
});

test("join through Claude: only the person's own live link, never longer; off by default as before", async (t) => {
  // off: a key another record holds is refused in a join, exactly as before
  const off = await boot();
  t.after(() => off.running.close());
  {
    const { cy, rio, seed, member, link } = await cyAndRio(off);
    const res = await joinWith(off, rio, member, seed, cy, link);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "duplicate");
  }
  const env = await boot({ memberGroups: true });
  t.after(() => env.running.close());
  // a stolen join link with someone else's Claude link: refused (the link isn't this passkey's)
  {
    const { trip } = await anaInAGroup(env);
    const { cy, rio, seed, member } = await cyAndRio(env);
    const bens = { key: await pub(trip.seeds.m2!), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() };
    const res = await joinWith(env, rio, member, seed, cy, bens);
    assert.equal(res.body.code, "not_authorised", JSON.stringify(res.body));
    // and the thief's own passkey with Ben's link: the same
    const thief = await SoftPasskey.create();
    assert.equal((await joinWith(env, rio, member, seed, thief, bens)).body.code, "not_authorised");
  }
  // longer than it runs in Ski: refused
  {
    const { cy, rio, seed, member, link } = await cyAndRio(env);
    const res = await joinWith(env, rio, member, seed, cy, { ...link, expires: new Date(env.clock.t + 60 * DAY).toISOString() });
    assert.equal(res.body.code, "bad_time", JSON.stringify(res.body));
  }
  // revoked in Ski: refused
  {
    const { cy, ski, rio, seed, member, link } = await cyAndRio(env);
    assert.equal((await act(env, ski, "m1", { type: "revoke", body: { key: link.key } })).status, 200);
    assert.equal((await joinWith(env, rio, member, seed, cy, link)).body.code, "not_authorised");
  }
  // removed from the group the link is in: refused
  {
    const { trip } = await anaInAGroup(env);
    const dana = await SoftPasskey.create();
    const m = await invite(env, trip, "Dana", dana);
    const danas = { key: await pub(trip.seeds[m]!), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() };
    assert.equal((await act(env, trip, "m1", { type: "remove_member", body: { member: m } })).status, 200);
    const rio = await group(env, "Rio Carnival", "Ana");
    const seed = newSeed();
    assert.equal((await act(env, rio, "m1", { type: "invite", body: { member: "m2", name: "Dana", invite_key: await pub(seed) } })).status, 200);
    assert.equal((await joinWith(env, rio, "m2", seed, dana, danas)).body.code, "not_authorised");
  }
  // expired: refused (the fold takes no grant that ended before the join; with a later end, it isn't live in Ski)
  {
    const { cy, rio, seed, member, link } = await cyAndRio(env);
    env.clock.t += 31 * DAY;
    assert.equal((await joinWith(env, rio, member, seed, cy, link)).body.code, "bad_time");
    const later = await joinWith(env, rio, member, seed, cy, { ...link, expires: new Date(env.clock.t + DAY).toISOString() });
    assert.equal(later.body.code, "not_authorised", JSON.stringify(later.body));
    const after = await events(env, rio);
    assert.equal(after.some((e) => e.type === "join"), false, "nothing was written");
  }
});

test("chit_join: the friend's join link with this link named in it; used, replaced, foreign or already-in links said plainly", async (t) => {
  const env = await boot({ memberGroups: true });
  t.after(() => env.running.close());
  const { ski, rio, seed, member } = await cyAndRio(env);
  const client = await connect(env, ski.seeds.m1!);
  t.after(() => client.close());
  assert.ok((await client.listTools()).tools.some((x) => x.name === "chit_join"));
  assert.match(client.getInstructions() ?? "", /call chit_join with it/);
  const joinLink = `${ORIGIN}/join/${rio.id}#${rio.viewKey}.${member}.${b64(seed)}`;
  const key = await pub(ski.seeds.m1!);
  const res = await call(client, "chit_join", { link: joinLink });
  assert.equal(res.data.status, "link");
  assert.equal(res.data.url, `${joinLink}&link=${key}`);
  assert.match(res.text, /^Join Rio Carnival as Cy\. Nothing happens until the person opens this link\. One Face ID: /);
  // the page reads back the invite and which link asked
  assert.deepEqual(parseRoute(`/join/${rio.id}`, new URL(res.data.url).hash), { kind: "join", group: rio.id, viewKey: rio.viewKey, member, inviteSeed: b64(seed), link: key });
  const no = async (link: string, re: RegExp) => {
    const x = await raw(client, "chit_join", { link });
    assert.equal(x.isError, true, link);
    assert.match(x.text, re);
  };
  await no("not a link", /not a whole join link of this Chit/);
  await no(joinLink.replace(ORIGIN, "https://other.example"), /not a whole join link/);
  await no(joinLink.replace(rio.viewKey, "x".repeat(32)), /doesn't open a group here/);
  await no(`${ORIGIN}/join/${rio.id}#${rio.viewKey}.${member}.${b64(newSeed())}`, /doesn't match the current invite for Cy/);
  await no(`${ORIGIN}/join/${rio.id}#${rio.viewKey}.m9.${b64(seed)}`, /cancelled/);
  // Ana's own link is in Rio Carnival already
  const ana = await connect(env, rio.seeds.m1!);
  t.after(() => ana.close());
  const mine = await call(ana, "chit_join", { link: joinLink });
  assert.equal(mine.data.status, "already");
  // off: no such tool
  const offEnv = await boot();
  t.after(() => offEnv.running.close());
  const g = await group(offEnv, "Flat", "Ana");
  const offClient = await connect(offEnv, g.seeds.m1!);
  t.after(() => offClient.close());
  assert.equal((await offClient.listTools()).tools.some((x) => x.name === "chit_join"), false);
});

// ---------------------------------------------------------------- added by passkey (MEMBER_GROUPS with TICK_SYNC)

/** This device proved `passkey`'s in `l` (TICK_SYNC): its token. */
async function deviceToken(env: Env, l: Ledger, passkey: SoftPasskey): Promise<string> {
  const vk = { "x-view-key": l.viewKey };
  const ch = await api(env, `/api/g/${l.id}/ticks/challenge`, { method: "POST", headers: vk });
  assert.equal(ch.status, 200, JSON.stringify(ch.body));
  const sig = await passkey.answer(await proofChallenge("device", l.id, ch.body.challenge));
  const got = await api(env, `/api/g/${l.id}/ticks/link`, { method: "POST", headers: vk, json: { challenge: ch.body.challenge, sig } });
  assert.equal(got.status, 201, JSON.stringify(got.body));
  return got.body.token;
}

const myInvites = (env: Env, l: Ledger, token: string) => api(env, `/api/g/${l.id}/my-invites`, { headers: { "x-view-key": l.viewKey, "x-tick-token": token } });

/** A join with no link proof: only the passkey the genesis named may; `session`: the link it brings. */
async function joinNamed(env: Env, l: Ledger, member: string, passkey: SoftPasskey, session?: { key: string; label: string; expires: string }) {
  const event = await passkey.sign(await next(env, l, member, { type: "join", body: { member, passkey: passkey.ref, ...(session ? { session } : {}) } }));
  return api(env, `/api/g/${l.id}/events`, { method: "POST", headers: { "x-view-key": l.viewKey }, json: { event } });
}

/** Ana and Ben in Patagonia (made with the key; both joined, each with their own Claude link). */
async function anaAndBen(env: Env) {
  const { ana, trip } = await anaInAGroup(env);
  const ben = trip.keys.m2!;
  return { ana, ben, trip, benPkh: await pkhOf(ben.spki) };
}

test("added by passkey: Ana names Ben, whom she shares Patagonia with: no link; his start page lists it; his one signature joins and brings his Claude link", async (t) => {
  const env = await boot({ memberGroups: true, tickSync: true });
  t.after(() => env.running.close());
  const { ana, ben, trip, benPkh } = await anaAndBen(env);
  const { res, ledger: rio } = await startGroup(env, ana, "Rio Carnival", ["Ben", "Cy"], { pkhs: [benPkh, undefined] });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  // Ben is invited, not in: the record says so, and nobody signed for him
  const st = await foldAll(await events(env, rio));
  assert.equal(st.members.find((m) => m.id === "m2")!.joined_seq, null);
  // his phone, proved his in Patagonia, sees it there; Ana's phone doesn't see Ben's invite
  const benToken = await deviceToken(env, trip, ben);
  const listed = await myInvites(env, trip, benToken);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  // never the view key before his join is in; the starter as Ben knows her, from the group they share
  const head = (await foldAll(await events(env, rio))).head;
  assert.deepEqual(listed.body.invites, [{ group: rio.id, name: "Rio Carnival", by: "Ana", by_group: "Patagonia", member: "m2", as: "Ben", head: { seq: head.seq, hash: head.hash, ts: head.ts } }]);
  assert.equal(JSON.stringify(listed.body).includes(rio.viewKey), false);
  assert.deepEqual((await myInvites(env, trip, await deviceToken(env, trip, ana))).body.invites, []);
  // without the token, or with another record's view key: nothing
  assert.equal((await api(env, `/api/g/${trip.id}/my-invites`, { headers: { "x-view-key": trip.viewKey } })).status, 401);
  assert.equal((await api(env, `/api/g/${trip.id}/my-invites`, { headers: { "x-view-key": rio.viewKey, "x-tick-token": benToken } })).status, 401);
  // another passkey with no link proof: refused; Cy (no passkey named) with no proof: refused
  assert.equal((await joinNamed(env, rio, "m2", await SoftPasskey.create())).body.code, "not_authorised");
  assert.equal((await joinNamed(env, rio, "m3", await SoftPasskey.create())).body.code, "not_authorised");
  // Ben's own passkey, his own Claude link from Patagonia (no longer than there), sent the way his phone sends it:
  // through Patagonia with his device's proof. One signature, he is in, and only now the view key
  const link = { key: await pub(trip.seeds.m2!), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() };
  const signedJoin = async (pk: SoftPasskey, member = "m2") => pk.sign(await next(env, rio, member, { type: "join", body: { member, passkey: pk.ref, session: link } }));
  const via = (token: string, event: SignedEvent, group = rio.id) => api(env, `/api/g/${trip.id}/my-invites/join`, { method: "POST", headers: { "x-view-key": trip.viewKey, "x-tick-token": token }, json: { group, event } });
  // Ana's device (not invited), Ben's device with someone else's passkey, a join for another seat: refused, nothing in
  assert.equal((await via(await deviceToken(env, trip, ana), await signedJoin(ben))).status, 404);
  const thief = await SoftPasskey.create();
  assert.equal((await via(benToken, await signedJoin(thief))).body.code, "not_authorised");
  assert.equal((await via(benToken, await signedJoin(ben, "m3"))).status, 400);
  assert.equal((await foldAll(await events(env, rio))).members.find((m) => m.id === "m2")!.joined_seq, null);
  const joined = await via(benToken, await signedJoin(ben));
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.equal(joined.body.view_key, rio.viewKey);
  assert.deepEqual((await myInvites(env, trip, benToken)).body.invites, []);
  const client = await connect(env, trip.seeds.m2!);
  t.after(() => client.close());
  assert.match((await call(client, "chit_group", { group: "Rio Carnival" })).text, /Rio Carnival · you are Ben/);
  // the same join again: used (and no longer offered)
  assert.equal((await joinNamed(env, rio, "m2", ben, link)).body.code, "duplicate");
  // an answer lost on the way: the same join sent again, or only asked for, gives Ben the key again; Ana's device not
  const again = await via(benToken, await signedJoin(ben));
  assert.deepEqual([again.status, again.body.view_key, again.body.already], [200, rio.viewKey, true]);
  const asked = await api(env, `/api/g/${trip.id}/my-invites/join`, { method: "POST", headers: { "x-view-key": trip.viewKey, "x-tick-token": benToken }, json: { group: rio.id } });
  assert.equal(asked.body.view_key, rio.viewKey);
  const notHers = await api(env, `/api/g/${trip.id}/my-invites/join`, { method: "POST", headers: { "x-view-key": trip.viewKey, "x-tick-token": await deviceToken(env, trip, ana) }, json: { group: rio.id } });
  assert.equal(notHers.status, 404);
  assert.equal(JSON.stringify(notHers.body).includes(rio.viewKey), false);
  // Cy joins with her link, as ever
  await joinAs(env, rio, "m3", rio.invites.m3!);
});

test("added by passkey: the starter is named as the invitee knows them; with no live group shared any more, the invite leaves the start page", async (t) => {
  const env = await boot({ memberGroups: true, tickSync: true });
  t.after(() => env.running.close());
  const { ana, ben, trip, benPkh } = await anaAndBen(env);
  // Ben's own group, without Ana: where his phone asks from
  const ski = await group(env, "Ski", "Ben", ben);
  const token = await deviceToken(env, ski, ben);
  // the starter calls herself something else in the new group: Ben is told who it is as he knows her
  const { ledger: rio, event } = await genesisEvent(env, { name: "Rio Carnival", admin: "Ana Banana", passkey: ana, seed: null, invites: ["Ben"], pkhs: [benPkh] });
  assert.equal((await api(env, "/api/groups", { method: "POST", json: { event, view_key: rio.viewKey } })).status, 201);
  const [inv] = (await myInvites(env, ski, token)).body.invites;
  assert.deepEqual([inv.by, inv.by_group, inv.name], ["Ana", "Patagonia", "Rio Carnival"]);
  // Ben leaves Patagonia (removed): they share no live group, so nothing waits on his start page any more
  assert.equal((await act(env, trip, "m1", { type: "remove_member", body: { member: "m2" } })).status, 200);
  assert.deepEqual((await myInvites(env, ski, token)).body.invites, []);
});

test("added by passkey: an invite the person can't use any more (in the group already as someone else) leaves their start page", async (t) => {
  const env = await boot({ memberGroups: true, tickSync: true });
  t.after(() => env.running.close());
  const { ana, ben, trip, benPkh } = await anaAndBen(env);
  const { res, ledger: rio } = await startGroup(env, ana, "Rio Carnival", ["Ben", "Benny"], { pkhs: [benPkh, undefined] });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const token = await deviceToken(env, trip, ben);
  assert.equal((await myInvites(env, trip, token)).body.invites.length, 1);
  // Ben opens Benny's link with his own passkey: in, as Benny
  await joinAs(env, rio, "m3", rio.invites.m3!, ben);
  assert.deepEqual((await myInvites(env, trip, token)).body.invites, []);
});

test("added by passkey, refused: someone the creator shares no group with, a member who left, someone only invited, a tab, a stale passkey; nothing is made", async (t) => {
  const env = await boot({ memberGroups: true, tickSync: true, tabWrites: true, memberTabs: true });
  t.after(() => env.running.close());
  const { ana, ben, trip, benPkh } = await anaAndBen(env);
  const shareNone = /share no group with them/;
  const refused = async (pkhs: Array<string | undefined>, people = ["Ben"]) => {
    const { res, ledger } = await startGroup(env, ana, "Rio Carnival", people, { pkhs });
    assert.equal(await exists(env, ledger), false);
    return res;
  };
  // Dana is in "Ski" with Cy; Ana isn't in it: her passkey can't be named, though the server knows it
  const dana = await SoftPasskey.create();
  const ski = await group(env, "Ski", "Cy");
  await invite(env, ski, "Dana", dana);
  let res = await refused([await pkhOf(dana.spki)], ["Dana"]);
  assert.equal(res.body.code, "not_authorised");
  assert.match(res.body.error, shareNone);
  // a passkey nobody uses here
  assert.equal((await refused([await pkhOf((await SoftPasskey.create()).spki)])).body.code, "not_authorised");
  // Eli is only invited in Patagonia, not joined
  const eliSeed = newSeed();
  assert.equal((await act(env, trip, "m1", { type: "invite", body: { member: "m3", name: "Eli", invite_key: await pub(eliSeed) } })).status, 200);
  const eli = await SoftPasskey.create();
  assert.equal((await refused([await pkhOf(eli.spki)], ["Eli"])).body.code, "not_authorised");
  // Ana's own passkey
  assert.notEqual((await refused([await pkhOf(ana.spki)])).status, 201);
  // a tab with Cy is no group: Cy can't be added from it
  const cy = await SoftPasskey.create();
  const tab = await genesisEvent(env, { name: "Ana & Cy", admin: "Ana", passkey: ana, seed: null, extra: { tab: { with: "Cy" } } });
  void tab; // (the tab itself needs Cy's join; a joined tab is tested in eligibility above: a tab never counts)
  void cy;
  // Ben, still in Patagonia: fine; once removed from it, not any more
  assert.equal((await act(env, trip, "m1", { type: "remove_member", body: { member: "m2" } })).status, 200);
  res = await refused([benPkh]);
  assert.equal(res.body.code, "not_authorised");
  assert.match(res.body.error, shareNone);
  // a removed member's invite is gone from their start page too (they can't see Patagonia's invites any more)
  void ben;
});

test("added by passkey: a stale passkey, a decline, the switches: TICK_SYNC needed; an invite reaches only that passkey", async (t) => {
  const env = await boot({ memberGroups: true, tickSync: true });
  t.after(() => env.running.close());
  const { ana, ben, trip, benPkh } = await anaAndBen(env);
  const { res, ledger: rio } = await startGroup(env, ana, "Rio Carnival", ["Ben"], { pkhs: [benPkh] });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  // Ben later uses a new passkey (a new phone), joined in another group of Ana's: the invite named the old one, so the
  // new one isn't offered it and can't join without the link; the old one still can
  const lima = await group(env, "Lima", "Ana", ana);
  const benNew = await SoftPasskey.create();
  await invite(env, lima, "Ben", benNew);
  assert.deepEqual((await myInvites(env, lima, await deviceToken(env, lima, benNew))).body.invites, []);
  assert.equal((await joinNamed(env, rio, "m2", benNew)).body.code, "not_authorised");
  // with the join link (Ana can still send it from the page) any passkey of his joins, as ever
  // "Not now": off his start page on every device; the record is untouched, and a decline of another's invite is no-op
  const benToken = await deviceToken(env, trip, ben);
  const other = await api(env, `/api/g/${trip.id}/my-invites/decline`, { method: "POST", headers: { "x-view-key": trip.viewKey, "x-tick-token": await deviceToken(env, trip, ana) }, json: { group: rio.id } });
  assert.deepEqual(other.body, { declined: false });
  assert.equal((await myInvites(env, trip, benToken)).body.invites.length, 1);
  const declined = await api(env, `/api/g/${trip.id}/my-invites/decline`, { method: "POST", headers: { "x-view-key": trip.viewKey, "x-tick-token": benToken }, json: { group: rio.id } });
  assert.deepEqual(declined.body, { declined: true });
  assert.deepEqual((await myInvites(env, trip, benToken)).body.invites, []);
  assert.equal((await foldAll(await events(env, rio))).members.find((m) => m.id === "m2")!.joined_seq, null);
  assert.equal((await api(env, `/api/g/${trip.id}/my-invites/decline`, { method: "POST", headers: { "x-view-key": trip.viewKey, "x-tick-token": benToken }, json: { group: "x" } })).status, 400);

  // without TICK_SYNC: no route, and a genesis that names a passkey is refused (a person could never see it)
  const off = await boot({ memberGroups: true });
  t.after(() => off.running.close());
  const two = await anaAndBen(off);
  assert.equal((await api(off, `/api/g/${two.trip.id}/my-invites`, { headers: { "x-view-key": two.trip.viewKey, "x-tick-token": "x" } })).status, 404);
  const r = await startGroup(off, two.ana, "Rio Carnival", ["Ben"], { pkhs: [two.benPkh] });
  assert.equal(r.res.status, 400);
  assert.match(r.res.body.error, /send them a join link/);
});

test("chit_start_group: says who could be added without a link (the page asks, person by person); everyone else a link", async (t) => {
  const env = await boot({ memberGroups: true, tickSync: true });
  t.after(() => env.running.close());
  const { trip } = await anaAndBen(env);
  // a second Cy in Patagonia would make "Cy" ambiguous; here there is one Ben and no Cy
  const client = await connect(env, trip.seeds.m1!);
  t.after(() => client.close());
  const r = await call(client, "chit_start_group", { name: "Rio Carnival", with: ["Ben", "Cy"] });
  assert.deepEqual(r.data.shared, ["Ben"]);
  assert.match(r.text, /Ben shares a group with the person already: the page asks, for each, whether to add them without a link \(they would join from their Chit start page\); left as it is, everyone gets a join link\./);
  // two people called Ben with different passkeys (another Ben in another group of Ana's): a link, never a guess
  const lima = await group(env, "Lima", "Ana", trip.keys.m1!);
  await invite(env, lima, "Ben");
  lima.seeds.m1 = trip.seeds.m1!;
  const twice = await call(client, "chit_start_group", { name: "Rio Carnival", with: ["Ben"] });
  assert.deepEqual(twice.data.shared, []);
  // without TICK_SYNC: everyone gets a link, and the text is as before
  const off = await boot({ memberGroups: true });
  t.after(() => off.running.close());
  const two = await anaAndBen(off);
  const c2 = await connect(off, two.trip.seeds.m1!);
  t.after(() => c2.close());
  const r2 = await call(c2, "chit_start_group", { name: "Rio Carnival", with: ["Ben", "Cy"] });
  assert.deepEqual(r2.data.shared, []);
  assert.doesNotMatch(r2.text, /without a link/);
});
