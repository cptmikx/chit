// Phone notifications end to end on a real server (src/server/push.ts): subscriptions behind the view key, the push
// host allowlist, one message per burst (any route), what it says from the reader's side, the two choices, writes
// that never wait on push, the cursor across a crash, the durable outbox across a stop, 404/410 cleanup, retries for
// a day, caps that refuse instead of pushing anyone out, a removed member, and the feature off without a key. Push services are faked (StartOptions.push.fetch); every message is decrypted the way the phone would.
// Fixture people: Ana (m1, admin), Ben (m2), Cy (m3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { b64, sha256, utf8, webauthnChallenge } from "../src/core/codec.ts";
import { ed25519PublicKey, ed25519Sign, joinMessage, lowS, pkhOf, proofChallenge } from "../src/core/crypto.ts";
import { balances } from "../src/core/ledger.ts";
import { computeShares, formatMinor } from "../src/core/money.ts";
import type { B64, ExpenseBody, Item, MemberId, SignedEvent, SigWebAuthn, State, UnsignedEvent } from "../src/core/types.ts";
import { startServer, type Running, type StartOptions } from "../src/server/main.ts";
import { DEVICES_PER_GROUP, DEVICES_PER_MEMBER, SUBSCRIBES_PER_HOUR, pushDbPath, pushService } from "../src/server/push.ts";
import { happenings, messageFor, partOf, partText } from "../src/server/push-text.ts";
import { b64u, decryptPush, newVapidPair } from "../src/server/webpush.ts";
import { makeGroup } from "./helpers.ts";
import { FakeBase, h as txHash } from "./fake-base.ts";
import { DEFAULT_MODE, MODE_TEXT, autoOn, cardState, claudePrompt, homeScreenPath, isIOS, readStart, type Env as CardEnv } from "../web/notify-logic.ts";

const ORIGIN = "https://chit.example";
const RP_ID = "chit.example";
const CREATE_KEY = "test-create-key-0123456789abcdef0123456789";
const DAY = 86_400_000;
const VAPID = newVapidPair();

const scratch = mkdtempSync(join(tmpdir(), "chit-push-test-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
let dbCount = 0;
const dbPath = () => join(scratch, `db-${++dbCount}.sqlite`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- passkeys and groups (as in server.test.ts)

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
  async answer(challenge: B64): Promise<SigWebAuthn> {
    const clientData = utf8(JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN, crossOrigin: false }));
    const authData = concat(await sha256(utf8(RP_ID)), new Uint8Array([0x05, 0, 0, 0, 1]));
    const signed = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key, concat(authData, await sha256(clientData))));
    return { alg: "webauthn", cred: this.cred, auth_data: b64(authData), client_data: b64(clientData), sig: b64(lowS(der(signed))) };
  }
}

const newSeed = () => crypto.getRandomValues(new Uint8Array(32));
const pub = async (seed: Uint8Array) => b64(await ed25519PublicKey(seed));

// ---------------------------------------------------------------- a fake push service

interface Sent {
  endpoint: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** Push services in one: records every POST, answers with what `answer` says (default 201). */
class FakePush {
  sent: Sent[] = [];
  answer: (endpoint: string) => number | "hang" | "throw" = () => 201;
  fetch: typeof fetch = async (input, init) => {
    const endpoint = String(input instanceof URL ? input.href : input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const a = this.answer(endpoint);
    if (a === "hang") {
      // never answers: only the timeout (or the stop) ends it
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    if (a === "throw") throw new Error("connection refused");
    assert.equal(init?.redirect, "manual", "a push never follows a redirect");
    this.sent.push({ endpoint, headers, body: new Uint8Array(init?.body as Uint8Array) });
    return new Response(null, { status: a });
  };
}

/** A phone's push subscription: its own P-256 key and auth secret, an endpoint on a real push service's host. */
function phone(host = "fcm.googleapis.com", path = "/fcm/send/") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const id = b64u(crypto.getRandomValues(new Uint8Array(12)));
  return {
    endpoint: `https://${host}${path}${id}`,
    keys: { p256dh: b64u(new Uint8Array(ecdh.getPublicKey())), auth: b64u(auth) },
    read(s: Sent): any {
      return JSON.parse(new TextDecoder().decode(decryptPush(s.body, new Uint8Array(ecdh.getPrivateKey()), auth)));
    },
  };
}
type Phone = ReturnType<typeof phone>;

// ---------------------------------------------------------------- the server

interface Env {
  running: Running;
  url: string;
  clock: { t: number };
  logs: Array<Record<string, unknown>>;
  db: string;
  push: FakePush;
}

async function boot(
  o: { vapid?: boolean; db?: string; quietMs?: number; maxWaitMs?: number; retryMs?: number[]; sendTimeoutMs?: number; t?: number; push?: FakePush; testOrigins?: string[]; chain?: StartOptions["chain"]; chainLookup?: boolean; requests?: boolean; tickSync?: boolean; memberGroups?: boolean } = {},
): Promise<Env> {
  const clock = { t: o.t ?? Date.UTC(2026, 11, 16, 12) };
  const logs: Array<Record<string, unknown>> = [];
  const db = o.db ?? dbPath();
  const push = o.push ?? new FakePush();
  const options: StartOptions = {
    port: 0,
    host: "127.0.0.1",
    dbPath: db,
    publicOrigin: ORIGIN,
    createKey: CREATE_KEY,
    saidByWrites: true,
    linkReuse: true,
    webRoot: join(scratch, "no-web"),
    now: () => clock.t,
    log: (line) => logs.push(line),
    ...(o.vapid === false ? {} : { vapidPrivateKey: VAPID.privateKey }),
    // CHAIN_LOOKUP (with ways to pay, for a crypto via): on with a fake node unless the test says off
    ...(o.chain ? { payToWrites: true, chain: o.chain, chainLookup: o.chainLookup ?? true } : {}),
    // payment requests, with ways to pay so the message can list them
    ...(o.requests ? { requestWrites: true, payToWrites: true } : {}),
    ...(o.tickSync ? { tickSync: true } : {}),
    ...(o.memberGroups ? { memberGroups: true } : {}),
    push: {
      fetch: push.fetch,
      quietMs: o.quietMs ?? 60,
      maxWaitMs: o.maxWaitMs ?? 3000,
      retryMs: o.retryMs ?? [1, 1, 1],
      sendTimeoutMs: o.sendTimeoutMs ?? 2000,
      ...(o.testOrigins ? { testOrigins: o.testOrigins } : {}),
    },
  };
  const running = await startServer(options);
  return { running, url: running.url, clock, logs, db, push };
}

/** Every open window closed and every send done. */
async function settled(env: Env): Promise<void> {
  const p = env.running.pusher!;
  for (let i = 0; i < 500 && p.pending().windows > 0; i++) await sleep(10);
  await p.idle();
}

async function api(env: Env, path: string, init: RequestInit & { json?: unknown } = {}) {
  const { json, ...rest } = init;
  const res = await fetch(`${env.url}${path}`, {
    ...rest,
    ...(json !== undefined ? { body: JSON.stringify(json), headers: { "content-type": "application/json", ...(rest.headers as Record<string, string>) } } : {}),
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* text */
  }
  return { status: res.status, body };
}

interface Group {
  id: string;
  viewKey: string;
  ana: SoftPasskey;
  anaSeed: Uint8Array;
  count: number;
  name: string;
  /** everyone's passkey, by member id */
  keys: Map<string, SoftPasskey>;
}

async function createGroup(env: Env, name = "Patagonia"): Promise<Group> {
  const ana = await SoftPasskey.create();
  const anaSeed = newSeed();
  const id = b64(crypto.getRandomValues(new Uint8Array(16)));
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const event = await ana.sign({
    v: 1,
    group: id,
    seq: 1,
    prev: "",
    ts: new Date(env.clock.t).toISOString(),
    actor: "m1",
    type: "genesis",
    body: {
      name,
      origin: ORIGIN,
      rp_id: RP_ID,
      admin_name: "Ana",
      passkey: ana.ref,
      view_hash: b64(await sha256(utf8(viewKey))),
      session: { key: await pub(anaSeed), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() },
    },
  } as UnsignedEvent);
  const res = await api(env, "/api/groups", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: { event, view_key: viewKey } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { id, viewKey, ana, anaSeed, count: 1, name, keys: new Map([["m1", ana]]) };
}

async function head(env: Env, g: Group): Promise<{ seq: number; hash: string }> {
  const res = await api(env, `/api/g/${g.id}/events?after=0`, { headers: { "x-view-key": g.viewKey } });
  return { seq: res.body.head.seq, hash: res.body.head.hash };
}

async function next(env: Env, g: Group, actor: string, rest: Pick<UnsignedEvent, "type" | "body">): Promise<UnsignedEvent> {
  const h = await head(env, g);
  return { v: 1, group: g.id, seq: h.seq + 1, prev: h.hash, ts: new Date(env.clock.t).toISOString(), actor, ...rest } as UnsignedEvent;
}

async function postEvent(env: Env, g: Group, event: SignedEvent) {
  return api(env, `/api/g/${g.id}/events`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { event } });
}

async function invite(env: Env, g: Group, name: string): Promise<{ member: string; inviteSeed: Uint8Array }> {
  const member = `m${++g.count}`;
  const inviteSeed = newSeed();
  const ev = await g.ana.sign(await next(env, g, "m1", { type: "invite", body: { member, name, invite_key: await pub(inviteSeed) } }));
  assert.equal((await postEvent(env, g, ev)).status, 200);
  return { member, inviteSeed };
}

async function join2(env: Env, g: Group, member: string, inviteSeed: Uint8Array) {
  const passkey = await SoftPasskey.create();
  const seed = newSeed();
  const event = await passkey.sign(
    await next(env, g, member, {
      type: "join",
      body: {
        member,
        passkey: passkey.ref,
        invite_sig: b64(await ed25519Sign(inviteSeed, joinMessage(g.id, member, await pkhOf(passkey.spki)))),
        session: { key: await pub(seed), label: "Claude connector", expires: new Date(env.clock.t + 30 * DAY).toISOString() },
      },
    }),
  );
  const res = await postEvent(env, g, event);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  g.keys.set(member, passkey);
  return { passkey, seed, member };
}

async function inviteAndJoin(env: Env, g: Group, name: string) {
  const { member, inviteSeed } = await invite(env, g, name);
  return join2(env, g, member, inviteSeed);
}

async function connect(env: Env, seed: Uint8Array): Promise<Client> {
  const client = new Client({ name: "push-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${env.url}/mcp/${b64(seed)}`)));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; data: any }> {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }>; structuredContent?: any; isError?: boolean };
  const text = res.content.map((c) => c.text ?? "").join("\n");
  assert.notEqual(res.isError, true, `${name} failed: ${text}`);
  return { text, data: res.structuredContent };
}

/** chit_add_expense, saved at once (confirmed: true). */
async function add(client: Client, args: Record<string, unknown>) {
  const r = await call(client, "chit_add_expense", { currency: "USD", confirmed: true, ...args });
  assert.equal(r.data.status, "recorded", r.text);
  return r.data.entry.seq as number;
}

/** `by`'s passkey answers the server's nonce, as the page does: the proof that a phone is theirs. */
async function prove(env: Env, g: Group, by: string): Promise<{ challenge?: string; sig?: SigWebAuthn }> {
  const { body } = await api(env, `/api/g/${g.id}/push/challenge`, { method: "POST", headers: { "x-view-key": g.viewKey } });
  if (typeof body.challenge !== "string") return {}; // notifications off on this server
  return { challenge: body.challenge, sig: await g.keys.get(by)!.answer(await proofChallenge("notify", g.id, body.challenge)) };
}

async function subscribe(env: Env, g: Group, member: string, p: Phone, mode: "all" | "balance" = "all") {
  const proof = await prove(env, g, member);
  return api(env, `/api/g/${g.id}/push`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { member, endpoint: p.endpoint, keys: p.keys, mode, ...proof } });
}

/** The three of them, each with a phone subscribed. */
async function trio(env: Env, modes: { ana?: "all" | "balance"; ben?: "all" | "balance"; cy?: "all" | "balance" } = {}) {
  const g = await createGroup(env);
  const ben = await inviteAndJoin(env, g, "Ben");
  const cy = await inviteAndJoin(env, g, "Cy");
  const phones = { ana: phone(), ben: phone("web.push.apple.com", "/QGuQyavXutnMH/"), cy: phone("updates.push.services.mozilla.com", "/wpush/v2/") };
  assert.equal((await subscribe(env, g, "m1", phones.ana, modes.ana)).status, 201);
  assert.equal((await subscribe(env, g, "m2", phones.ben, modes.ben)).status, 201);
  assert.equal((await subscribe(env, g, "m3", phones.cy, modes.cy)).status, 201);
  await settled(env);
  env.push.sent = [];
  return { g, ben, cy, phones };
}

const to = (env: Env, p: Phone) => env.push.sent.filter((s) => s.endpoint === p.endpoint);
/** Rows waiting in a stopped server's outbox (its push file). */
function outboxRows(db: string): number {
  const file = new DatabaseSync(pushDbPath(db), { readOnly: true });
  try {
    return Number((file.prepare("SELECT COUNT(*) AS c FROM push_outbox").get() as { c: number }).c);
  } finally {
    file.close();
  }
}

const only = (env: Env, p: Phone) => {
  const list = to(env, p);
  assert.equal(list.length, 1, `one message to ${p.endpoint.slice(0, 30)}, got ${list.length}`);
  return p.read(list[0]!);
};

// ---------------------------------------------------------------- tests

test("the allowlist: https to the browsers' push services only, written exactly as the URL parser writes it", () => {
  const ok = [
    ["https://web.push.apple.com/QGuQyavXutnMH-1/abc", "apple"],
    ["https://api.push.apple.com/3/device/x", "apple"],
    ["https://fcm.googleapis.com/fcm/send/dXk:APA91b", "fcm"],
    ["https://fcm.googleapis.com/wp/dXk", "fcm"],
    ["https://android.googleapis.com/gcm/send/x", "fcm"],
    ["https://updates.push.services.mozilla.com/wpush/v2/gAAAA", "mozilla"],
    ["https://wns2-par02p.notify.windows.com/w/?token=BQYAAA", "windows"],
  ] as const;
  for (const [url, service] of ok) assert.equal(pushService(url)?.service, service, url);
  const bad: unknown[] = [
    "http://fcm.googleapis.com/fcm/send/x",
    "https://fcm.googleapis.com:8443/fcm/send/x",
    "https://fcm.googleapis.com:443/fcm/send/x",
    "https://fcm.googleapis.com.evil.example/x",
    "https://evilfcm.googleapis.com/x",
    "https://googleapis.com/x",
    "https://push.apple.com/x",
    "https://evilpush.apple.com/x",
    "https://web.push.apple.com.evil.example/x",
    "https://evil.example/#.push.apple.com",
    "https://evil.example/?h=.push.apple.com",
    "https://evil.example\\@fcm.googleapis.com/x",
    "https://user:pw@fcm.googleapis.com/x",
    "https://evil.example@fcm.googleapis.com/x",
    "https://FCM.googleapis.com/x",
    "https://fcm.googleapis.com./x",
    "https://fcm.googleapis.com%2eevil.example/x",
    "https://web.push.apple.com/x#frag",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://169.254.169.254/latest",
    "https://localhost/x",
    " https://fcm.googleapis.com/x",
    "https://fcm.googleapis.com/x y",
    "https://fcm.googleapis.com/x\n",
    "wss://fcm.googleapis.com/x",
    "javascript:alert(1)",
    "data:text/plain,x",
    "fcm.googleapis.com/x",
    `https://fcm.googleapis.com/${"a".repeat(1100)}`,
    "",
    42,
    null,
    { href: "https://fcm.googleapis.com/x" },
  ];
  for (const url of bad) assert.equal(pushService(url), null, String(url).slice(0, 80));
  // a test's own push service: only through StartOptions, exactly that origin
  assert.equal(pushService("http://127.0.0.1:4555/push/1"), null);
  assert.equal(pushService("http://127.0.0.1:4555/push/1", ["http://127.0.0.1:4555"])?.service, "test");
  assert.equal(pushService("http://127.0.0.1:4556/push/1", ["http://127.0.0.1:4555"]), null);
});

test("off without a VAPID key: no route, no push_key, no table, nothing in the assistant's instructions", async (t) => {
  const env = await boot({ vapid: false });
  t.after(() => env.running.close());
  assert.equal(env.running.pusher, undefined);
  const config = await api(env, "/api/config");
  assert.equal(config.status, 200);
  assert.equal("push_key" in config.body, false);
  const g = await createGroup(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  const p = phone();
  assert.equal((await subscribe(env, g, "m1", p)).status, 404);
  assert.equal((await api(env, `/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { endpoint: p.endpoint } })).status, 404);
  assert.doesNotMatch(ana.getInstructions() ?? "", /notif/i);
  const grp = await call(ana, "chit_group");
  assert.equal(grp.data.notify_link, undefined);
  assert.doesNotMatch(grp.text, /notif/i);
  await add(ana, { desc: "Taxi", total: "10", split_equally: ["Ana"] });
  const db = new DatabaseSync(env.db, { readOnly: true });
  t.after(() => db.close());
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  assert.equal(tables.some((n) => n.startsWith("push_")), false, tables.join(","));
  assert.equal(existsSync(pushDbPath(env.db)), false, "no push file");
});

test("on: /api/config gives the public key; the assistant gets one line and a notify link, and nothing more", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  assert.equal((await api(env, "/api/config")).body.push_key, VAPID.publicKey);
  const g = await createGroup(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  const lines = (ana.getInstructions() ?? "").split("\n").filter((l) => /notif/i.test(l));
  assert.deepEqual(lines, [
    "- Phone notifications: only if the person asks to be told about new entries, point them to the Notify me card on the dashboard (notify_link from chit_group); one tap there turns them on for their phone. Never bring it up unasked.",
  ]);
  const grp = await call(ana, "chit_group");
  assert.equal(grp.data.notify_link, `${ORIGIN}/g/${g.id}?notify=1#${g.viewKey}`);
  assert.match(grp.text, /\nPhone notifications \(only if the person asks\): https:\/\/chit\.example\/g\/[^?]+\?notify=1#/);
});

test("subscribing: only with the view key, only a member who is in, only readable keys and a known push service", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const g = await createGroup(env);
  await inviteAndJoin(env, g, "Ben");
  await invite(env, g, "Cy"); // invited, not joined
  const p = phone();
  const post = (body: unknown, viewKey = g.viewKey) => api(env, `/api/g/${g.id}/push`, { method: "POST", headers: { "x-view-key": viewKey }, json: body });
  const good = { member: "m2", endpoint: p.endpoint, keys: p.keys, mode: "all" };
  const h0 = await head(env, g);
  assert.equal((await post(good, "wrong-view-key-wrong-view-key")).status, 401);
  assert.equal((await api(env, `/api/g/${g.id}/push`, { method: "POST", json: good })).status, 401);
  for (const [body, why] of [
    [{ ...good, member: "m3" }, /Only someone who is in the group/],
    [{ ...good, member: "m9" }, /Only someone who is in the group/],
    [{ ...good, member: "Ben" }, /member id/],
    [{ ...good, mode: "some" }, /mode/],
    [{ ...good, endpoint: "https://evil.example/push" }, /isn't a push address/],
    [{ ...good, endpoint: "http://127.0.0.1:9/x" }, /isn't a push address/],
    [{ ...good, keys: { p256dh: p.keys.p256dh.slice(0, -4), auth: p.keys.auth } }, /push keys/],
    [{ ...good, keys: { p256dh: p.keys.p256dh, auth: "AAAA" } }, /push keys/],
    [{ ...good, keys: undefined }, /body must be/],
  ] as const) {
    const res = await post(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.body.error, why);
  }
  const ok = await post({ ...good, ...(await prove(env, g, "m2")) });
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.body, { on: true, mode: "all", member: "m2" });
  const check = (endpoint: string) => api(env, `/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { endpoint } });
  assert.deepEqual((await check(p.endpoint)).body, { on: true, mode: "all", member: "m2" });
  // the same device again: updated in place (one row per group and device)
  assert.equal((await post({ ...good, mode: "balance" })).status, 201);
  assert.equal(env.running.pusher!.count(g.id), 1);
  assert.deepEqual((await check(p.endpoint)).body, { on: true, mode: "balance", member: "m2" });
  // off from the device itself
  assert.deepEqual((await api(env, `/api/g/${g.id}/push`, { method: "DELETE", headers: { "x-view-key": g.viewKey }, json: { endpoint: p.endpoint } })).body, { on: false });
  assert.deepEqual((await check(p.endpoint)).body, { on: false });
  assert.equal(env.running.pusher!.count(g.id), 0);
  // none of this is in the record
  assert.deepEqual(await head(env, g), h0);
});

test("a new device needs its member's own proof: a passkey's answer, or this device's token; one that is on needs none to change its choice", async (t) => {
  const env = await boot({ tickSync: true });
  t.after(() => env.running.close());
  const g = await createGroup(env);
  const ben = await inviteAndJoin(env, g, "Ben");
  const p = phone();
  const headers = { "x-view-key": g.viewKey };
  const post = (json: Record<string, unknown>, token?: string) => api(env, `/api/g/${g.id}/push`, { method: "POST", headers: { ...headers, ...(token ? { "x-tick-token": token } : {}) }, json });
  const mine = { member: "m2", endpoint: p.endpoint, keys: p.keys, mode: "all" };
  // the view key alone, as everyone in the group has it: told what to do, in words an older page shows as they are
  const bare = await post(mine);
  assert.deepEqual([bare.status, bare.body.code], [401, "prove"]);
  assert.match(bare.body.error, /Reload this page/);
  // Ana can't turn them on for Ben, and using up the hour's calls takes nothing from him
  for (let i = 0; i < SUBSCRIBES_PER_HOUR + 1; i++) assert.equal((await post({ ...mine, endpoint: phone().endpoint })).status, 401);
  assert.equal((await post({ ...mine, ...(await prove(env, g, "m1")) })).status, 403);
  // a page that signed the nonce itself is told to reload
  const { body: n } = await api(env, `/api/g/${g.id}/push/challenge`, { method: "POST", headers });
  const raw = await post({ ...mine, challenge: n.challenge, sig: await ben.passkey.answer(n.challenge) });
  assert.deepEqual([raw.status, raw.body.code], [400, "reload"]);
  assert.equal(env.running.pusher!.count(g.id), 0);
  // a proof made for his ticks is none for notifications
  const { body: d } = await api(env, `/api/g/${g.id}/ticks/challenge`, { method: "POST", headers });
  const sig = await ben.passkey.answer(await proofChallenge("device", g.id, d.challenge));
  assert.equal((await post({ ...mine, challenge: d.challenge, sig })).status, 400);
  // his own passkey, once; the same answer again is none
  const proof = await prove(env, g, "m2");
  assert.equal((await post({ ...mine, ...proof })).status, 201);
  assert.equal((await post({ ...mine, endpoint: phone().endpoint, ...proof })).status, 400);
  // that phone, with its own keys: another choice, no proof; for someone else: theirs
  assert.deepEqual((await post({ ...mine, mode: "balance" })).body, { on: true, mode: "balance", member: "m2" });
  assert.equal((await post({ ...mine, member: "m1" })).status, 401);
  // a device linked for his ticks says who it is by itself: nothing is asked
  const { body: link } = await api(env, `/api/g/${g.id}/ticks/link`, { method: "POST", headers, json: { challenge: d.challenge, sig } });
  const second = phone();
  assert.equal((await post({ ...mine, endpoint: second.endpoint, keys: second.keys }, link.token)).status, 201);
  assert.equal((await post({ ...mine, member: "m1", endpoint: phone().endpoint }, link.token)).status, 403);
  assert.equal((await post({ ...mine, endpoint: phone().endpoint }, "not-a-token")).body.code, "prove");
  assert.equal(env.running.pusher!.count(g.id), 2);
});

test("one message per burst, never to the one who did it; said_by names who did it; the text is the reader's", async (t) => {
  const env = await boot({ quietMs: 250 });
  t.after(() => env.running.close());
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());

  // one dinner, Ana logs it: Ben and Cy get one each, Ana nothing
  const dinner = await add(ana, { desc: "Dinner", total: "45", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"] });
  await settled(env);
  assert.equal(to(env, phones.ana).length, 0, "the actor is never notified");
  const ben = only(env, phones.ben);
  assert.deepEqual(ben, {
    v: 1,
    title: "Ana added Dinner",
    body: "45.00 USD · Your share: 15.00 USD",
    tag: `chit-${g.id}`,
    url: `/g/${g.id}?entry=${dinner}`,
    group: g.id,
    gname: "Patagonia",
    n: 1,
  });
  assert.equal(only(env, phones.cy).title, "Ana added Dinner");
  // what went over the wire: aes128gcm, VAPID for that push service's origin, a TTL, no redirect, under 4 KB
  const wire = to(env, phones.ben)[0]!;
  assert.equal(wire.headers["content-encoding"], "aes128gcm");
  assert.match(wire.headers.authorization!, new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${VAPID.publicKey}$`));
  const claims = JSON.parse(Buffer.from(wire.headers.authorization!.split(".")[1]!, "base64url").toString());
  assert.equal(claims.aud, "https://web.push.apple.com");
  assert.equal(claims.sub, ORIGIN);
  assert.ok(Number(wire.headers.ttl) > 0);
  assert.ok(wire.body.length < 4096);

  // five receipts in a row: ONE message each, the shares summed as the fold has them
  env.push.sent = [];
  for (const [desc, total] of [["Bread", "6"], ["Wine", "30"], ["Cheese", "12"], ["Fuel", "60"], ["Ice cream", "9"]] as const) {
    await add(ana, { desc, total, paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"] });
  }
  await settled(env);
  const burst = only(env, phones.ben);
  assert.equal(burst.title, "Ana added 5 entries");
  assert.equal(burst.body, "Bread, Wine and 3 more · Your share: 39.00 USD in all");
  assert.equal(burst.n, 5);
  assert.equal(to(env, phones.ana).length, 0);

  // said_by: Ana's link, but Ben said it. Ana is told; Ben, who did it, is not
  env.push.sent = [];
  await add(ana, { desc: "Taxi", total: "20", paid_by: "Ben", split_equally: ["Ana", "Ben"], said_by: "Ben" });
  await settled(env);
  assert.equal(to(env, phones.ben).length, 0);
  assert.deepEqual([only(env, phones.ana).title, only(env, phones.ana).body], ["Ben added Taxi", "20.00 USD · Your share: 10.00 USD"]);
  assert.equal(only(env, phones.cy).body, "20.00 USD · Not split with you");

  // logs: the service and the status, never an endpoint, a key or a word of the message
  const pushLogs = env.logs.filter((l) => l.route === "push");
  assert.ok(pushLogs.length >= 6);
  for (const l of pushLogs) assert.deepEqual(Object.keys(l).sort(), ["ms", "route", "service", "status"]);
  const all = JSON.stringify(env.logs);
  for (const p of Object.values(phones)) {
    assert.equal(all.includes(p.endpoint), false);
    assert.equal(all.includes(p.keys.auth), false);
  }
  assert.equal(all.includes("Taxi"), false);
});

test("a correction says was/now, a deletion says what it was, a payment and a join say who", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  const hotel = await add(ana, { desc: "Hotel", total: "140", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await settled(env);
  env.push.sent = [];
  const fixed = await add(ana, { replaces: hotel, desc: "Hotel", total: "150", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await settled(env);
  assert.deepEqual(only(env, phones.ben), { ...only(env, phones.ben), title: "Ana changed Hotel", body: "was 140.00, now 150.00 USD · Your share: 75.00 USD (was 70.00 USD)", url: `/g/${g.id}?entry=${fixed}` });

  env.push.sent = [];
  const v = await call(ana, "chit_void", { seq: fixed, confirmed: true });
  assert.equal(v.data.status, "recorded", v.text);
  await settled(env);
  assert.deepEqual([only(env, phones.ben).title, only(env, phones.ben).body], ["Ana deleted Hotel", "150.00 USD · Your share was 75.00 USD"]);
  assert.equal(only(env, phones.cy).body, "150.00 USD · It wasn't split with you");

  env.push.sent = [];
  const pay = await call(ana, "chit_record_payment", { from: "Ana", to: "Ben", amount: "50", currency: "USD", confirmed: true });
  assert.equal(pay.data.status, "recorded", pay.text);
  await settled(env);
  assert.equal(only(env, phones.ben).title, "Ana paid you 50.00 USD");
  assert.equal(only(env, phones.cy).title, "Ana paid Ben 50.00 USD");

  env.push.sent = [];
  await inviteAndJoin(env, g, "Dana");
  await settled(env);
  // the invite says nothing; the join does
  assert.deepEqual([only(env, phones.ben).title, only(env, phones.ben).body], ["Dana joined Patagonia", "4 people in the group now"]);
  assert.equal(to(env, phones.ana).length, 1, "the admin who invited is told Dana joined (Dana did it)");

  // who joins and logs at once: the join is context for the entry, not an entry
  env.push.sent = [];
  const eli = await inviteAndJoin(env, g, "Eli");
  const eliMcp = await connect(env, eli.seed);
  await add(eliMcp, { desc: "Dinner", total: "45", paid_by: "me", split_equally: ["Ben", "me"] });
  await eliMcp.close();
  await settled(env);
  assert.deepEqual([only(env, phones.ben).title, only(env, phones.ben).body], ["Eli added Dinner", "Eli joined · 45.00 USD · Your share: 22.50 USD"]);

  // several joins on their own
  env.push.sent = [];
  await inviteAndJoin(env, g, "Fay");
  await inviteAndJoin(env, g, "Gus");
  await settled(env);
  assert.deepEqual([only(env, phones.cy).title, only(env, phones.cy).body], ["Fay and Gus joined Patagonia", "7 people in the group now"]);
});

test("the two choices: 'Only what changes my balance' skips what doesn't touch them; nothing to say = no message", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const { g, phones } = await trio(env, { ben: "balance" });
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  await add(ana, { desc: "Museum", total: "30", paid_by: "Ana", split_equally: ["Ana", "Cy"] });
  await call(ana, "chit_note", { text: "From now on we split fuel by car", confirmed: true });
  await settled(env);
  assert.equal(to(env, phones.ben).length, 0, "nothing of Ben's balance moved: no message at all");
  const cy = only(env, phones.cy);
  assert.equal(cy.title, "Ana made 2 changes");
  env.push.sent = [];
  await add(ana, { desc: "Lunch", total: "30", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await settled(env);
  assert.equal(only(env, phones.ben).title, "Ana added Lunch");
  assert.deepEqual(Object.keys(MODE_TEXT), ["balance", "all"]);
  assert.equal(MODE_TEXT.all.label, "Everything new");
  assert.equal(MODE_TEXT.balance.label, "Only what changes my balance");
});

test("an import of 70 and an amend of 20: one message each", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  const entries = Array.from({ length: 70 }, (_, i) => ({
    type: "expense",
    desc: `Old ${i + 1}`,
    currency: "USD",
    total: `${i + 1}`,
    paid_by: "Ana",
    split_equally: ["Ana", "Ben"],
    date: "2026-11-01",
  }));
  const preview = await call(ana, "chit_import", { source: "Splitwise, as of 2026-12-01", entries });
  await call(ana, "chit_import", { source: "Splitwise, as of 2026-12-01", entries, confirmed: true, confirm_token: preview.data.confirm_token });
  await settled(env);
  const imp = only(env, phones.ben);
  assert.equal(imp.title, "Ana imported 70 entries");
  // the share in the text equals the fold's: half of 1 + 2 + ... + 70 = 1242.50
  assert.equal(imp.body, "Old 1, Old 2 and 68 more · Your share: 1,242.50 USD in all");
  assert.equal(only(env, phones.cy).body, "Old 1, Old 2 and 68 more · None split with you");

  env.push.sent = [];
  const h = await head(env, g);
  // three times as much, split three ways
  const changes = Array.from({ length: 20 }, (_, i) => ({ ...entries[i]!, total: `${(i + 1) * 3}`, replaces: h.seq - 69 + i, split_equally: ["Ana", "Ben", "Cy"] }));
  const prev = await call(ana, "chit_amend", { changes, reason: "Cy was there too" });
  await call(ana, "chit_amend", { changes, reason: "Cy was there too", confirmed: true, confirm_token: prev.data.confirm_token });
  await settled(env);
  const am = only(env, phones.cy);
  assert.equal(am.title, "Ana changed 20 entries");
  // Cy now owes 1 + ... + 20 = 210; Ben owes that too, where he owed half of it before
  assert.equal(am.body, "Old 1, Old 2 and 18 more · You owe 210.00 USD more");
  assert.equal(only(env, phones.ben).body, "Old 1, Old 2 and 18 more · You owe 105.00 USD more");
});

test("a receipt says what the reader's share is for, sent as the assistant logged it (items and a tip)", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  const items = [
    { label: "Pasta", amount: "16", for: ["Ana"] },
    { label: "Steak", amount: "22", for: ["Ben"] },
    { label: "Wine", amount: "12", for: ["Ben", "Cy"] },
  ];
  await add(ana, { desc: "Dinner", items, tip: "5", paid_by: "Ana" });
  await settled(env);
  // Ben: 22 + 6 = 28 of the 50 in items, so 2.80 of the 5.00 tip; Cy: 6 + 0.60
  assert.equal(only(env, phones.ben).body, "55.00 USD · Your share: 30.80 USD for Steak 22.00 + ½ Wine 6.00 + tip/tax 2.80");
  assert.equal(only(env, phones.cy).body, "55.00 USD · Your share: 6.60 USD for ½ Wine 6.00 + tip/tax 0.60");
  assert.equal(only(env, phones.ben).title, "Ana added Dinner");
});

test("a receipt's part: amounts, then names, then '+ N more', whatever fits; the day and the group's name always stay", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const cy = await g.addMember("Cy");
  const ana = g.admin;
  const receipt = (desc: string, rows: Array<[string, number, MemberId[]]>, total: number, more: Partial<ExpenseBody> = {}) => {
    const items: Item[] = rows.map(([label, amt, f]) => ({ label, amt, for: f }));
    return g.expense(ana, { desc, date: "2026-12-18", currency: "USD", total, paid: [{ m: "m1", amt: total }], items, owed: computeShares(items, total), ...more });
  };
  const say = (reader: MemberId, from: number, opts: { groupName?: boolean; logged?: string } = {}) => messageFor(g.state, g.events.slice(from), reader, "all", opts)!.body;

  // a restaurant: each item with the reader's amount, a shared one with its fraction, the tip in proportion
  let at = g.events.length;
  await receipt("Dinner", [["Pasta", 1600, ["m1"]], ["Steak", 2200, ["m2"]], ["Wine", 1200, ["m2", "m3"]]], 5500);
  assert.equal(say("m2", at), "55.00 USD · Your share: 30.80 USD for Steak 22.00 + ½ Wine 6.00 + tip/tax 2.80");
  assert.equal(say("m2", at, { groupName: true, logged: "17 Dec" }), "55.00 USD · Your share: 30.80 USD for Steak 22.00 + ½ Wine 6.00 + tip/tax 2.80 · logged 17 Dec · Patagonia");

  // three share one: ⅓; five share one: 1/5 (Dana and Eli join first); largest first, ties in the receipt's order
  const dana = await g.addMember("Dana");
  const eli = await g.addMember("Eli");
  at = g.events.length;
  await receipt("Lunch", [["Water", 300, ["m1", "m2", "m3"]], ["Bread", 500, ["m1", "m2", "m3", dana.id, eli.id]], ["Soup", 100, ["m2"]], ["Tea", 100, ["m2"]]], 1000);
  assert.equal(say("m2", at), "10.00 USD · Your share: 4.00 USD for ⅓ Water 1.00 + 1/5 Bread 1.00 + Soup 1.00 + Tea 1.00");

  // a discount: less than the items
  at = g.events.length;
  await receipt("Market", [["Cheese", 1000, ["m2"]], ["Ham", 1000, ["m3"]]], 1800);
  assert.equal(say("m2", at), "18.00 USD · Your share: 9.00 USD for Cheese 10.00 − discount 1.00");

  // groceries too long for amounts: the names alone; longer still: the biggest names and "+ N more"
  const shop: Array<[string, number, MemberId[]]> = ["Olive oil", "Parmesan", "Coffee beans", "Butter", "Eggs", "Milk", "Bread", "Tomatoes", "Apples", "Rice", "Pasta"].map(
    (label, i) => [label, 1000 - i * 50, ["m2"]],
  );
  at = g.events.length;
  await receipt("Groceries", shop, shop.reduce((s, r) => s + r[1], 0));
  assert.equal(say("m2", at, { groupName: true }), "82.50 USD · Your share: 82.50 USD for Olive oil + Parmesan + Coffee beans + Butter + Eggs + Milk + Bread + Tomatoes + Apples + Rice + Pasta · Patagonia");
  at = g.events.length;
  const many = [...shop, ...shop.map(([l, a, f]) => [`${l}, organic`, a, f] as [string, number, MemberId[]])];
  await receipt("Groceries", many, many.reduce((s, r) => s + r[1], 0));
  const long = say("m2", at, { groupName: true });
  assert.equal(long, "165.00 USD · Your share: 165.00 USD for Olive oil + Olive oil, organic + Parmesan + Parmesan, organic + Coffee beans + Coffee beans, organic + Butter + Butter, organic + Eggs + 13 more · Patagonia");
  assert.ok(long.length <= 200, `${long.length}`);
  assert.doesNotMatch(long, /…/, "nothing cut mid-word: the list was fitted");

  // no part: an item named like the entry; the reader in no item; two receipts in one message
  at = g.events.length;
  await receipt("Taxi", [["Taxi", 3000, ["m1", "m2", "m3"]]], 3000);
  assert.equal(say("m2", at), "30.00 USD · Your share: 10.00 USD");
  at = g.events.length;
  await receipt("Gifts", [["Book", 2000, ["m1"]], ["Card", 500, ["m3"]]], 2500);
  assert.equal(say("m2", at), "25.00 USD · Not split with you");
  at = g.events.length;
  await receipt("Bar", [["Beer", 500, ["m2"]]], 500);
  await receipt("Snack", [["Chips", 300, ["m2"]]], 300);
  assert.equal(say("m2", at), "Bar and Snack · Your share: 8.00 USD in all");

  // a correction of a receipt: the share's change, then what it is for now
  at = g.events.length;
  const dinner = g.state.entries.find((e) => e.kind === "expense" && e.body.desc === "Dinner")!;
  await receipt("Dinner", [["Pasta", 1600, ["m1"]], ["Steak", 2200, ["m2", "m3"]], ["Wine", 1200, ["m2", "m3"]]], 5500, { replaces: dinner.seq });
  assert.equal(say("m2", at), "Your share: 18.70 USD (was 30.80 USD) for ½ Steak 11.00 + ½ Wine 6.00 + tip/tax 1.70");
  void ben;
  void cy;
});

test("a receipt's part at the edges: names without amounts keep the fraction; a name alone is never shown; no half emoji", () => {
  const p = { cur: "USD", lines: [{ label: "Steak", amt: 2200, n: 1 }, { label: "House wine", amt: 600, n: 2 }], extra: 0 };
  assert.equal(partText(p, 60), "for Steak 22.00 + ½ House wine 6.00");
  assert.equal(partText(p, "for Steak 22.00 + ½ House wine 6.00".length - 1), "for Steak + ½ House wine");
  assert.equal(partText(p, "for Steak + 1 more".length), "for Steak + 1 more");
  assert.equal(partText(p, "for Steak + 1 more".length - 1), null, "'for Steak' alone would read as the whole share");
  // a label cut at 40 right inside an emoji: the emoji goes whole, never half of it
  const pizza = { cur: "USD", lines: [{ label: `${"a".repeat(38)}🍕 and more`, amt: 100, n: 1 }], extra: 0 };
  const text = partText(pizza, 200)!;
  assert.equal(text, `for ${"a".repeat(38)}… 1.00`);
  assert.doesNotMatch(text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test("a long lead (three people joined with long names) never pushes out the day and the group's name", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const at = g.events.length;
  for (const n of ["Alexandrina", "Bartholomew", "Constantina"]) await g.addMember(`${n} ${"x".repeat(60)}`);
  const items: Item[] = [{ label: "Steak", amt: 2200, for: ["m2"] }, { label: "Pasta", amt: 1600, for: ["m1"] }];
  await g.expense(g.admin, { desc: "Dinner", date: "2026-12-18", currency: "USD", total: 3800, paid: [{ m: "m1", amt: 3800 }], items, owed: computeShares(items, 3800) });
  const body = messageFor(g.state, g.events.slice(at), ben.id, "all", { groupName: true, logged: "17 Dec" })!.body;
  assert.ok(body.length <= 200, `${body.length}`);
  assert.ok(body.endsWith("… · logged 17 Dec · Patagonia"), body);
});

test("a receipt's part adds up to the share, exactly, whatever the items, people, tip or discount", () => {
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const people: MemberId[] = ["m1", "m2", "m3", "m4", "m5"];
  for (let round = 0; round < 500; round++) {
    const items: Item[] = Array.from({ length: 1 + rnd(12) }, (_, i) => {
      const f = people.filter(() => rnd(2) === 0);
      return { label: `Item ${i}`, amt: 1 + rnd(5000), for: f.length ? f : [people[rnd(5)]!] };
    });
    const sum = items.reduce((s, it) => s + it.amt, 0);
    const total = Math.max(1, sum + rnd(sum) - Math.floor(sum / 3));
    let owed: ExpenseBody["owed"];
    try {
      owed = computeShares(items, total);
    } catch {
      continue; // a discount too big for someone's items: not a valid receipt
    }
    const body: ExpenseBody = { desc: "Receipt", date: "2026-12-18", currency: "USD", total, paid: [{ m: "m1", amt: total }], items, owed };
    for (const reader of people) {
      const p = partOf(body, reader);
      const share = owed.find((s) => s.m === reader)?.amt ?? 0;
      if (!share) {
        assert.equal(p, null);
        continue;
      }
      assert.ok(p);
      assert.equal(p.lines.reduce((s, l) => s + l.amt, 0) + p.extra, share);
      assert.equal(p.lines.length, items.filter((it) => it.for.includes(reader)).length);
      for (let i = 1; i < p.lines.length; i++) assert.ok(p.lines[i - 1]!.amt >= p.lines[i]!.amt, "largest first");
    }
  }
});

test("the share and the balance change in a message are the fold's own numbers", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const { g } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  await add(ana, { desc: "Groceries", total: "100", paid_by: "Ben", split_by_weight: [{ who: "Ana", weight: 1 }, { who: "Ben", weight: 2 }, { who: "Cy", weight: 4 }] });
  await add(ana, { desc: "Fuel", total: "33.33", paid_by: "Cy", split_equally: ["Ana", "Ben", "Cy"] });
  const store = env.running.store;
  const st: State = await store.state(g.id);
  const before: State = { ...st, entries: st.entries.filter((e) => e.seq < st.head.seq - 1) };
  const events = store.eventsAfter(g.id, st.head.seq - 2, 10).events;
  for (const reader of ["m2", "m3"]) {
    const hs = happenings(st, events, reader);
    const delta: Record<string, number> = {};
    for (const h of hs) for (const [c, v] of Object.entries(h.delta)) delta[c] = (delta[c] ?? 0) + v;
    const after = balances(st).USD?.[reader] ?? 0;
    const was = balances(before).USD?.[reader] ?? 0;
    assert.equal(delta.USD ?? 0, after - was, `${reader}: the balance change is the fold's`);
    const owed = st.entries.filter((e) => e.seq > st.head.seq - 2 && e.kind === "expense").reduce((n, e) => n + ((e.body as any).owed.find((s: any) => s.m === reader)?.amt ?? 0), 0);
    const msg = messageFor(st, events, reader, "all")!;
    assert.ok(msg.body.endsWith(`Your share: ${formatMinor(owed, "USD")} in all`), msg.body);
  }
});

test("the outbox: a graceful stop hands over and sends; a hard stop leaves it for the next start; kept a day, then dropped", async () => {
  const db = dbPath();
  // a long quiet window: nothing is sent while the server runs
  let env = await boot({ db, quietMs: 60_000, maxWaitMs: 120_000 });
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  await add(ana, { desc: "Dinner", total: "30", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana.close();
  assert.deepEqual(env.running.pusher!.pending(), { windows: 1, outbox: 0 });
  assert.equal(env.push.sent.length, 0);
  await env.running.close(); // graceful: the window is handed over and goes out before the stop
  assert.equal(to(env, phones.ben).length, 1);
  assert.equal(phones.ben.read(to(env, phones.ben)[0]!).title, "Ana added Dinner");

  // a hard stop: the push services don't answer before the machine is gone
  const push = new FakePush();
  push.answer = () => "hang";
  env = await boot({ db, quietMs: 60_000, maxWaitMs: 120_000, push, t: env.clock.t });
  const ana2 = await connect(env, g.anaSeed);
  await add(ana2, { desc: "Taxi", total: "10", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana2.close();
  await env.running.pusher!.close(50); // the stop's deadline passes with the sends still out
  await env.running.close();
  // Ana's own row went at once (nothing for her: she did it); Ben's and Cy's wait on disk
  assert.equal(outboxRows(db), 2);

  // the next start sends them (Ana's own phone gets nothing: the text is built then, from the record)
  const push2 = new FakePush();
  env = await boot({ db, push: push2, t: env.clock.t + 60_000 });
  await env.running.pusher!.flush();
  assert.equal(to(env, phones.ana).length, 0);
  assert.equal(phones.ben.read(to(env, phones.ben)[0]!).title, "Ana added Taxi");
  assert.equal(phones.cy.read(to(env, phones.cy)[0]!).body, "10.00 USD · Not split with you", "Cy chose everything new");
  assert.deepEqual(env.running.pusher!.pending(), { windows: 0, outbox: 0 });

  // stopped with one waiting, started 7 hours later: still sent, and it says the day it was logged
  env.push.answer = () => "hang";
  const ana3 = await connect(env, g.anaSeed);
  await add(ana3, { desc: "Breakfast", total: "8", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana3.close();
  await env.running.pusher!.close(50);
  await env.running.close();
  assert.equal(outboxRows(db), 2);
  const push3 = new FakePush();
  env = await boot({ db, push: push3, t: env.clock.t + 7 * 3_600_000 });
  await env.running.pusher!.flush();
  assert.deepEqual([phones.ben.read(to(env, phones.ben)[0]!).title, phones.ben.read(to(env, phones.ben)[0]!).body], ["Ana added Breakfast", "8.00 USD · Your share: 4.00 USD · logged 16 Dec"]);
  assert.equal(push3.sent.length, 2);

  // and one started 25 hours later: more than a day old, dropped unsent
  env.push.answer = () => "hang";
  const ana4 = await connect(env, g.anaSeed);
  await add(ana4, { desc: "Lunch", total: "8", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana4.close();
  await env.running.pusher!.close(50);
  await env.running.close();
  assert.equal(outboxRows(db), 2);
  const push4 = new FakePush();
  env = await boot({ db, push: push4, t: env.clock.t + 25 * 3_600_000 });
  await env.running.pusher!.flush();
  assert.equal(push4.sent.length, 0);
  assert.deepEqual(env.running.pusher!.pending(), { windows: 0, outbox: 0 });
  await env.running.close();
});

test("a stop tries every waiting message once, also one waiting for a later try; a restart sends nothing twice", async () => {
  const db = dbPath();
  // a busy push service puts Ben's message an hour out
  let env = await boot({ db, retryMs: [3_600_000] });
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  env.push.answer = (endpoint) => (endpoint === phones.ben.endpoint ? 503 : 201);
  await add(ana, { desc: "Dinner", total: "30", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana.close();
  await settled(env);
  assert.equal(to(env, phones.ben).length, 1, "tried once: 503");
  assert.equal(env.running.pusher!.pending().outbox, 1);
  // the service is back; the machine is told to stop before the hour is up: the stop tries it anyway
  env.push.answer = () => 201;
  await env.running.close();
  assert.equal(to(env, phones.ben).length, 2);
  assert.equal(phones.ben.read(to(env, phones.ben)[1]!).title, "Ana added Dinner");
  assert.equal(outboxRows(db), 0);
  // what went out is not sent again
  const push2 = new FakePush();
  env = await boot({ db, push: push2, t: env.clock.t + 1000 });
  await env.running.pusher!.flush();
  assert.equal(push2.sent.length, 0);

  // still down at the stop: it waits, and the next start tries it at once (whatever its next try said)
  push2.answer = (endpoint) => (endpoint === phones.ben.endpoint ? 503 : 201);
  const ana2 = await connect(env, g.anaSeed);
  await add(ana2, { desc: "Taxi", total: "10", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana2.close();
  await settled(env);
  await env.running.close();
  assert.equal(to(env, phones.ben).length, 2, "tried in the window, and once more at the stop");
  assert.equal(outboxRows(db), 1);
  const push3 = new FakePush();
  env = await boot({ db, push: push3, t: env.clock.t + 1000 });
  await env.running.pusher!.flush();
  assert.equal(only(env, phones.ben).title, "Ana added Taxi");
  assert.equal(push3.sent.length, 1);
  await env.running.close();
});

test("a write never waits on push: with the push file locked or failing, writes are prompt; push catches up", async () => {
  const db = dbPath();
  let env = await boot({ db, quietMs: 30 });
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  // another program holds the push file's write lock
  const lock = new DatabaseSync(pushDbPath(db));
  lock.exec("BEGIN IMMEDIATE");
  let worst = 0;
  let last = Date.now();
  const tick = setInterval(() => {
    worst = Math.max(worst, Date.now() - last);
    last = Date.now();
  }, 5);
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    await add(ana, { desc: `Bread ${i + 1}`, total: "3", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
    assert.ok(Date.now() - t0 < 1000, `write ${i} took ${Date.now() - t0} ms`);
  }
  await sleep(700); // windows closed and found the push file locked: each try waits at most BUSY_MS
  clearInterval(tick);
  assert.ok(worst < 400, `the event loop stalled for ${worst} ms`);
  assert.equal(env.push.sent.length, 0);
  lock.exec("ROLLBACK");
  lock.close();
  await settled(env);
  const msg = only(env, phones.ben);
  assert.deepEqual([msg.title, msg.body], ["Ana added 3 entries", "Bread 1, Bread 2 and Bread 3 · Your share: 4.50 USD in all"]);

  // the push file failing outright (its outbox gone): the write is still prompt and still stored
  env.push.sent = [];
  const breaker = new DatabaseSync(pushDbPath(db));
  breaker.exec("DROP TABLE push_outbox");
  breaker.close();
  const t0 = Date.now();
  await add(ana, { desc: "Water", total: "2", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  assert.ok(Date.now() - t0 < 1000, `the write took ${Date.now() - t0} ms`);
  await sleep(200);
  assert.equal(env.push.sent.length, 0);
  await ana.close();
  await env.running.close();
  // the next start makes the file whole again and hands over what is owed, once
  const push2 = new FakePush();
  env = await boot({ db, push: push2, t: env.clock.t });
  await env.running.pusher!.flush();
  assert.equal(only(env, phones.ben).title, "Ana added Water");
  await env.running.close();
});

test("a crash between a write and its hand-over: the next start announces it, once", async () => {
  const db = dbPath();
  let env = await boot({ db, quietMs: 60_000, maxWaitMs: 120_000 });
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  await add(ana, { desc: "Museum", total: "30", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"] });
  await ana.close();
  env.running.pusher!.abandon(); // the process dies: the open window is lost, nothing was handed over
  await env.running.close();
  assert.equal(env.push.sent.length, 0);
  assert.equal(outboxRows(db), 0);
  const push2 = new FakePush();
  env = await boot({ db, push: push2, t: env.clock.t + 5000 });
  await env.running.pusher!.flush();
  assert.deepEqual([only(env, phones.ben).title, only(env, phones.ben).body], ["Ana added Museum", "30.00 USD · Your share: 10.00 USD"]);
  assert.equal(to(env, phones.cy).length, 1);
  assert.equal(to(env, phones.ana).length, 0);
  await env.running.close();
  // and never again
  const push3 = new FakePush();
  env = await boot({ db, push: push3, t: env.clock.t + 5000 });
  await env.running.pusher!.flush();
  assert.equal(push3.sent.length, 0);
  await env.running.close();
});

test("an existing group with 97 events announces nothing: not on its first device, not on a start without a cursor", async () => {
  const db = dbPath();
  // a server without notifications, and a group with history: genesis, Ben invited and joined, 94 entries
  let env = await boot({ db, vapid: false });
  const g = await createGroup(env);
  await inviteAndJoin(env, g, "Ben");
  const ana = await connect(env, g.anaSeed);
  const entries = Array.from({ length: 94 }, (_, i) => ({ type: "expense", desc: `Old ${i + 1}`, currency: "USD", total: "10", paid_by: "Ana", split_equally: ["Ana", "Ben"], date: "2026-11-01" }));
  const preview = await call(ana, "chit_import", { source: "Splitwise, as of 2026-12-01", entries });
  await call(ana, "chit_import", { source: "Splitwise, as of 2026-12-01", entries, confirmed: true, confirm_token: preview.data.confirm_token });
  await ana.close();
  assert.equal((await head(env, g)).seq, 97);
  await env.running.close();

  // notifications on: the first device starts at the head
  env = await boot({ db, t: env.clock.t + 60_000 });
  const phones = { ana: phone(), ben: phone("web.push.apple.com", "/QGuQyavXutnMH/") };
  assert.equal((await subscribe(env, g, "m1", phones.ana)).status, 201);
  assert.equal((await subscribe(env, g, "m2", phones.ben)).status, 201);
  await env.running.pusher!.flush();
  await settled(env);
  assert.equal(env.push.sent.length, 0);
  const ana2 = await connect(env, g.anaSeed);
  await add(ana2, { desc: "New one", total: "6", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana2.close();
  await settled(env);
  assert.deepEqual([only(env, phones.ben).title, only(env, phones.ben).body], ["Ana added New one", "6.00 USD · Your share: 3.00 USD"]);
  await env.running.close();

  // a push file with devices but no cursor (made before cursors, or lost): the start takes the head, says nothing
  const file = new DatabaseSync(pushDbPath(db));
  file.exec("DELETE FROM push_cursor");
  file.close();
  env = await boot({ db, vapid: false, t: env.clock.t + 60_000 });
  const ana3 = await connect(env, g.anaSeed);
  for (const desc of ["Off 1", "Off 2", "Off 3"]) await add(ana3, { desc, total: "4", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana3.close();
  await env.running.close();
  env = await boot({ db, t: env.clock.t + 60_000 });
  await env.running.pusher!.flush();
  await settled(env);
  assert.equal(env.push.sent.length, 0);
  const ana4 = await connect(env, g.anaSeed);
  await add(ana4, { desc: "After", total: "2", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await ana4.close();
  await settled(env);
  assert.equal(only(env, phones.ben).title, "Ana added After");
  await env.running.close();
});

test("410 or 404 removes the device; 429 and 5xx are tried again on a widening schedule for up to a day, then dropped", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const { g, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  env.push.answer = (endpoint) => (endpoint === phones.ben.endpoint ? 410 : endpoint === phones.cy.endpoint ? 404 : 201);
  await add(ana, { desc: "Dinner", total: "30", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"] });
  await settled(env);
  assert.equal(env.running.pusher!.count(g.id), 1, "only Ana's phone is left");
  assert.deepEqual(env.running.pusher!.pending(), { windows: 0, outbox: 0 });

  // Ben back, his push service busy: tried again each time its wait is up, while the message is less than a day old
  assert.equal((await subscribe(env, g, "m2", phones.ben)).status, 201);
  let tries = 0;
  env.push.answer = (endpoint) => (endpoint === phones.ben.endpoint ? (tries++, 503) : 201);
  await add(ana, { desc: "Lunch", total: "30", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
  await settled(env);
  for (let i = 0; i < 3; i++) {
    await env.running.pusher!.flush();
    assert.equal(tries, i + 1, "not before its wait is up");
    env.clock.t += 1000;
    await env.running.pusher!.flush();
  }
  assert.equal(tries, 4);
  assert.equal(env.running.pusher!.pending().outbox, 1, "still waiting");
  env.clock.t += 25 * 3_600_000;
  await env.running.pusher!.flush();
  assert.equal(tries, 4, "more than a day old: dropped, not tried");
  assert.deepEqual(env.running.pusher!.pending(), { windows: 0, outbox: 0 });
  assert.equal(env.running.pusher!.count(g.id), 2, "the device stays");
});

test("a dead push service never slows or fails a write", async (t) => {
  const env = await boot({ quietMs: 1, sendTimeoutMs: 300 });
  t.after(() => env.running.close());
  const { g } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  env.push.answer = () => "hang";
  const started = Date.now();
  for (let i = 0; i < 4; i++) {
    const t0 = Date.now();
    await add(ana, { desc: `Snack ${i}`, total: "3", paid_by: "Ana", split_equally: ["Ana", "Ben"] });
    assert.ok(Date.now() - t0 < 1500, `write ${i} took ${Date.now() - t0} ms`);
    await sleep(20); // let a window close, so sends are out while the next write runs
  }
  assert.ok(Date.now() - started < 4000);
  // a listener that throws doesn't fail a write either
  env.running.store.onAppend(() => {
    throw new Error("boom");
  });
  await add(ana, { desc: "Water", total: "1", paid_by: "Ana", split_equally: ["Ana"] });
  await settled(env);
  assert.ok(env.logs.some((l) => l.route === "push" && l.status === 0), "the hanging sends ended by the timeout");
});

test("a shared phone turned on by the next person counts for them: refused when they have their number of devices already", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const g = await createGroup(env);
  const ben = await inviteAndJoin(env, g, "Ben");
  const shared = phone();
  const whose = async () => (await api(env, `/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { endpoint: shared.endpoint } })).body.member;
  assert.equal((await subscribe(env, g, ben.member, shared)).status, 201);
  for (let i = 1; i < DEVICES_PER_MEMBER; i++) assert.equal((await subscribe(env, g, "m1", phone())).status, 201);
  assert.equal((await subscribe(env, g, "m1", shared)).status, 201);
  assert.equal(await whose(), "m1");
  assert.equal((await subscribe(env, g, ben.member, shared)).status, 201);
  assert.equal((await subscribe(env, g, "m1", phone())).status, 201);
  assert.equal((await subscribe(env, g, "m1", shared)).status, 409);
  assert.equal(await whose(), ben.member);
});

test("caps: a member's eleventh device is refused, nobody's pushed out; a group takes at most its number; subscribing is rate-limited", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const g = await createGroup(env);
  const check = (p: Phone) => api(env, `/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { endpoint: p.endpoint } });
  const devices = Array.from({ length: DEVICES_PER_MEMBER }, () => phone());
  for (const d of devices) assert.equal((await subscribe(env, g, "m1", d)).status, 201);
  const extra = await subscribe(env, g, "m1", phone());
  assert.equal(extra.status, 409);
  assert.equal(
    extra.body.error,
    `Ana already gets notifications on ${DEVICES_PER_MEMBER} devices in this group. Turn them off on one you no longer use; a phone that was reset drops out by itself after the next message.`,
  );
  for (const d of devices) assert.equal((await check(d)).body.on, true, "nothing was pushed out");
  assert.equal(env.running.pusher!.count(g.id), DEVICES_PER_MEMBER);

  // the hourly limit is each member's own, and counts every call proved theirs
  for (let i = DEVICES_PER_MEMBER + 1; i < SUBSCRIBES_PER_HOUR; i++) assert.equal((await subscribe(env, g, "m1", devices[0]!)).status, 201);
  const limited = await subscribe(env, g, "m1", devices[0]!);
  assert.equal(limited.status, 429);
  assert.match(limited.body.error, /Too many changes to notifications/);

  // enough members to pass the group's cap
  const members = Math.ceil(DEVICES_PER_GROUP / DEVICES_PER_MEMBER) + 1;
  for (let i = 2; i <= members; i++) await inviteAndJoin(env, g, `Friend ${i}`);
  let made = env.running.pusher!.count(g.id);
  let refused: { status: number; body: any } | null = null;
  outer: for (let m = 2; m <= members; m++) {
    for (let i = 0; i < DEVICES_PER_MEMBER; i++) {
      const res = await subscribe(env, g, `m${m}`, phone());
      if (res.status !== 201) {
        refused = res;
        break outer;
      }
      made++;
    }
  }
  assert.equal(made, DEVICES_PER_GROUP);
  assert.equal(refused?.status, 409);
  assert.match(refused!.body.error, new RegExp(`already has notifications on ${DEVICES_PER_GROUP} devices`));
});

test("nobody takes over another device: its row changes only with its own keys; a phone two members share", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const { g, ben, phones } = await trio(env);
  const check = (p: { endpoint: string }) => api(env, `/api/g/${g.id}/push/check`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { endpoint: p.endpoint } });
  // Cy names Ben's endpoint (say she saw it) with keys of her own: refused, Ben's device untouched
  const hers = phone();
  const take = await api(env, `/api/g/${g.id}/push`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { member: "m3", endpoint: phones.ben.endpoint, keys: hers.keys, mode: "all", ...(await prove(env, g, "m3")) } });
  assert.equal(take.status, 409);
  assert.equal(take.body.error, "Notifications on this device were turned on with other keys. Turn them off, then on again.");
  assert.deepEqual((await check(phones.ben)).body, { on: true, mode: "all", member: "m2" });
  // the device itself (its own keys) may change its choice, and who it is for: Ben and Cy share that phone
  assert.equal((await subscribe(env, g, "m2", phones.ben, "balance")).status, 201);
  assert.deepEqual((await check(phones.ben)).body, { on: true, mode: "balance", member: "m2" });
  assert.equal((await subscribe(env, g, "m3", phones.ben, "all")).status, 201);
  assert.deepEqual((await check(phones.ben)).body, { on: true, mode: "all", member: "m3" });
  assert.equal(env.running.pusher!.count(g.id), 3, "still one row for that phone");
  // that phone now gets what Cy would be told, Ben's own doings included
  const benMcp = await connect(env, ben.seed);
  t.after(() => benMcp.close());
  await add(benMcp, { desc: "Ferry", total: "12", paid_by: "me", split_equally: ["Ben", "Cy"] });
  await settled(env);
  assert.deepEqual([only(env, phones.ben).title, only(env, phones.ben).body], ["Ben added Ferry", "12.00 USD · Your share: 6.00 USD"]);
  // turning off takes the exact endpoint
  const off = (endpoint: string) => api(env, `/api/g/${g.id}/push`, { method: "DELETE", headers: { "x-view-key": g.viewKey }, json: { endpoint } });
  assert.equal((await off(`${phones.ben.endpoint}x`)).status, 200);
  assert.equal(env.running.pusher!.count(g.id), 3);
  assert.equal((await off(phones.ben.endpoint)).status, 200);
  assert.equal(env.running.pusher!.count(g.id), 2);
});

test("a removed member's devices are dropped, and told nothing more", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const { g, phones } = await trio(env);
  const remove = await g.ana.sign(await next(env, g, "m1", { type: "remove_member", body: { member: "m3" } }));
  assert.equal((await postEvent(env, g, remove)).status, 200);
  await settled(env);
  assert.equal(env.running.pusher!.count(g.id), 2, "Cy's device went with her");
  assert.equal(to(env, phones.cy).length, 0);
  assert.deepEqual([only(env, phones.ben).title, only(env, phones.ben).body], ["Ana removed Cy", "Cy is no longer in Patagonia"]);
  // and can't come back on their own
  const again = await subscribe(env, g, "m3", phones.cy);
  assert.equal(again.status, 400);
});

test("chit_history logged_since: what was written down lately, by log time, deletions included", async (t) => {
  const env = await boot({ vapid: false });
  t.after(() => env.running.close());
  const g = await createGroup(env);
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  const old = await add(ana, { desc: "Old dinner", total: "10", split_equally: ["Ana"], date: "2026-12-01" });
  await add(ana, { desc: "Old taxi", total: "5", split_equally: ["Ana"] });
  env.clock.t += 2 * DAY;
  // logged today for a day long ago: by log time it is new
  const late = await add(ana, { desc: "Hotel last month", total: "80", split_equally: ["Ana"], date: "2026-11-10" });
  const v = await call(ana, "chit_void", { seq: old, confirmed: true });
  assert.equal(v.data.status, "recorded");
  const recent = await call(ana, "chit_history", { logged_since: "24h" });
  assert.deepEqual(recent.data.entries.map((e: any) => e.seq).sort(), [old, late].sort());
  assert.equal(recent.data.filters.logged_since, new Date(env.clock.t - DAY).toISOString());
  assert.equal((await call(ana, "chit_history", { logged_since: "3d" })).data.entries.length, 3);
  assert.equal((await call(ana, "chit_history", { logged_since: new Date(env.clock.t - 60_000).toISOString() })).data.entries.length, 2);
  const res = (await ana.callTool({ name: "chit_history", arguments: { logged_since: "yesterday-ish" } })) as { isError?: boolean; content: Array<{ text?: string }> };
  assert.equal(res.isError, true);
  assert.match(res.content[0]!.text!, /logged_since: "yesterday-ish" is not a time I can read/);
});

test("the Notify me card's states, the address it reads, the Home Screen link, the prompt for Claude", () => {
  const base: CardEnv = { configured: true, serviceWorker: true, pushManager: true, notification: true, ios: false, standalone: false, permission: "default", member: "m2", subscribed: false };
  assert.equal(cardState({ ...base, configured: false }), "hidden");
  assert.equal(cardState(base), "off");
  assert.equal(cardState({ ...base, subscribed: true }), "on");
  assert.equal(cardState({ ...base, permission: "denied" }), "blocked");
  assert.equal(cardState({ ...base, member: null }), "need-me");
  assert.equal(cardState({ ...base, pushManager: false }), "unsupported");
  // iPhone: in Safari, the Home Screen first; installed without Web Push: an old iOS
  assert.equal(cardState({ ...base, ios: true, pushManager: false, notification: false }), "ios-home");
  assert.equal(cardState({ ...base, ios: true, standalone: true, pushManager: false }), "ios-old");
  // a browser that has Web Push gets used, whatever it says it is (a touch-screen Mac reads like an iPad)
  assert.equal(cardState({ ...base, ios: true, standalone: false }), "off");
  assert.equal(cardState({ ...base, ios: true, standalone: true }), "off");
  assert.equal(cardState({ ...base, ios: true, standalone: true, permission: "denied" }), "blocked");

  assert.equal(isIOS("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148 Safari/604.1", "iPhone", 5), true);
  assert.equal(isIOS("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1", "iPhone", 5), true);
  assert.equal(isIOS("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15", "MacIntel", 5), true, "an iPad asks for the desktop site");
  assert.equal(isIOS("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15", "MacIntel", 0), false);
  assert.equal(isIOS("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36", "Linux armv8l", 5), false);

  assert.deepEqual(readStart("?entry=42"), { entry: 42, notify: false, as: null, strip: true });
  assert.deepEqual(readStart("?notify=1&as=m3"), { entry: null, notify: true, as: "m3", strip: true });
  assert.deepEqual(readStart("?entry=0&as=Ben&notify=yes"), { entry: null, notify: false, as: null, strip: true });
  assert.deepEqual(readStart(""), { entry: null, notify: false, as: null, strip: false });

  const path = homeScreenPath("AbCdEfGhIjKlMnOp", "the-view-key", "m2");
  assert.equal(path, "/g/AbCdEfGhIjKlMnOp?notify=1&as=m2#the-view-key");
  assert.equal(path.split("#")[0]!.includes("the-view-key"), false, "the key stays in the fragment, never in what the server sees");
  assert.equal(homeScreenPath("AbCdEfGhIjKlMnOp", "k", null), "/g/AbCdEfGhIjKlMnOp?notify=1#k");

  const prompt = claudePrompt("Patagonia");
  assert.match(prompt, /Once a day/);
  assert.match(prompt, /chit_history with logged_since "24h"/);
  assert.match(prompt, /If nothing was logged, reply with nothing at all\./);
  assert.match(prompt, /at most two lines/);
});

test("a VAPID key that can't be read stops the start", async () => {
  await assert.rejects(() => startServer({ port: 0, host: "127.0.0.1", dbPath: dbPath(), publicOrigin: ORIGIN, vapidPrivateKey: "short" }), /VAPID_PRIVATE_KEY/);
});

test("a push file that can't be used turns notifications off, never the server: damaged, held by someone, a folder", async () => {
  const spoil: Array<[string, (file: string) => () => void]> = [
    ["damaged", (file) => (writeFileSync(file, "this is not a database, ".repeat(400)), () => {})],
    ["a folder", (file) => (mkdirSync(file), () => {})],
    [
      "held",
      (file) => {
        const other = new DatabaseSync(file);
        other.exec("CREATE TABLE x (a); BEGIN EXCLUSIVE");
        return () => other.close();
      },
    ],
  ];
  for (const [what, make] of spoil) {
    const path = dbPath();
    const free = make(pushDbPath(path));
    const lines: string[] = [];
    const t0 = Date.now();
    const running = await startServer({ port: 0, host: "127.0.0.1", dbPath: path, publicOrigin: ORIGIN, vapidPrivateKey: VAPID.privateKey, log: (l) => void lines.push(JSON.stringify(l)) });
    try {
      assert.ok(Date.now() - t0 < 2_000, `${what}: starts promptly`);
      assert.equal((await fetch(`${running.url}/health`)).status, 200, `${what}: serves`);
      const config = (await (await fetch(`${running.url}/api/config`)).json()) as Record<string, unknown>;
      assert.equal("push_key" in config, false, `${what}: the page offers no notifications`);
      assert.ok(lines.some((l) => l.includes("push file")), `${what}: the log says so`);
    } finally {
      await running.close();
      free();
    }
  }
});

test("a tab's notifications name the other person, never a group: joined, an expense, closed", async () => {
  const g = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
  const said = (who: "m1" | "m2", from: number, mode: "all" | "balance" = "all") => messageFor(g.state, g.events.slice(from), who, mode, { groupName: true });
  let at = g.events.length;
  const dana = await g.join("m2", g.tabInvite!);
  assert.deepEqual([said("m1", at)?.title, said("m1", at)?.body], ["Dana joined", "You both see everything here now · you and Dana"]);
  assert.equal(said("m2", at), null, "Dana isn't told she joined");
  at = g.events.length;
  await g.expense(dana, { desc: "Lunch", date: "2026-12-16", currency: "EUR", total: 2400, paid: [{ m: "m2", amt: 2400 }], owed: [{ m: "m1", amt: 1200 }, { m: "m2", amt: 1200 }] });
  assert.equal(said("m1", at)?.title, "Dana added Lunch");
  assert.match(said("m1", at)!.body, /Your share: 12\.00 EUR.* · you and Dana$/);
  at = g.events.length;
  await g.append(await g.signPasskey(g.next("m2", "close", {}), dana.passkey));
  for (const mode of ["all", "balance"] as const) {
    assert.equal(said("m1", at, mode)?.title, "Dana closed the tab with you", mode);
    assert.equal(said("m1", at, mode)?.open, null);
  }
  for (const m of [said("m1", 1), said("m1", at)]) assert.doesNotMatch(`${m?.title} ${m?.body}`, /group|Ana and Dana/i);
});

test("on by itself only where the phone already allows it, the passkey says who reads, and nothing was chosen", () => {
  const yes = { permission: "granted", on: false, sure: true, chose: false };
  assert.equal(DEFAULT_MODE, "balance");
  assert.equal(autoOn(yes), true);
  for (const no of [{ permission: "default" }, { permission: "denied" }, { on: true }, { sure: false }, { chose: true }]) assert.equal(autoOn({ ...yes, ...no }), false, JSON.stringify(no));
});

test("a change of someone's ways to be paid sends nobody anything (the page and the assistant say it where money is paid)", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const e = await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: [{ kind: "revolut", handle: "ana" }] }), g.admin.passkey));
  assert.deepEqual(happenings(g.state, [e], ben.id), []);
});

test("a payment found on chain (CHAIN_LOOKUP): the payee is told once, opening that payment; not for a transfer to someone else or one not found; nothing with the switch off", async (t) => {
  const ANA_ADDR = "0x00000000000000000000000000000000000a11ce";
  const BEN_ADDR = "0x0000000000000000000000000000000000000b0b";
  const OTHER = "0x00000000000000000000000000000000000000c7";
  let env!: Env;
  const node = new FakeBase({
    get t() {
      return env.clock.t;
    },
  });
  env = await boot({ chain: { fetch: node.fetch, pace: false, retryDelayMs: 0, timeoutMs: 1000 } });
  t.after(() => env.running.close());
  const { g, ben, phones } = await trio(env);
  assert.equal((await postEvent(env, g, await g.ana.sign(await next(env, g, "m1", { type: "pay_to", body: { ways: [{ kind: "crypto", network: "base", token: "USDC", address: ANA_ADDR }] } } as any)))).status, 200);
  const link = await connect(env, ben.seed);
  t.after(() => link.close());
  const lookups = async () => {
    await sleep(10);
    await env.running.chain!.idle();
    await settled(env);
  };
  const read = (p: Phone) => to(env, p).map((s) => p.read(s));
  const onChain = (p: Phone) => read(p).filter((m) => / is on Base$/.test(m.title));
  // Ben hasn't listed his wallet: a transfer found by amount and time is only "a matching transfer"
  env.push.sent = [];

  node.mined(txHash(0xa1), node.at(env.clock.t - 60_000), "12.50", ANA_ADDR, BEN_ADDR);
  const seq = (await call(link, "chit_record_payment", { to: "Ana", amount: "12.50", currency: "USD", via: "usdc-base", confirmed: true })).data.seq as number;
  await lookups();
  assert.deepEqual(onChain(phones.ana), [
    { v: 1, title: "A matching transfer is on Base", body: "12.50 USDC to your address from 0x0000…0b0b · not final yet · check it's Ben's", tag: `chit-${g.id}`, url: `/g/${g.id}?entry=${seq}`, group: g.id, gname: "Patagonia", n: 1 },
  ]);
  assert.equal(read(phones.ana).length, 2, "and the payment itself, as always");
  assert.deepEqual([...onChain(phones.ben), ...onChain(phones.cy)], [], "only the payee");

  // final a minute later: not told again
  env.clock.t += 60_000;
  node.head += 30;
  node.finalized = node.head;
  const page = await api(env, `/api/g/${g.id}/onchain`, { headers: { "x-view-key": g.viewKey } });
  assert.equal(page.body.checks[0].state, "final");
  await lookups();
  assert.equal(onChain(phones.ana).length, 1);

  // a transaction that paid someone else, and one not found: nobody is told
  env.push.sent = [];
  node.mined(txHash(0xb2), node.at(env.clock.t - 30_000), "5.00", OTHER, BEN_ADDR);
  await call(link, "chit_record_payment", { to: "Ana", amount: "5", currency: "USD", via: "usdc-base", tx: txHash(0xb2), confirmed: true });
  await call(link, "chit_record_payment", { to: "Ana", amount: "7", currency: "USD", via: "usdc-base", confirmed: true });
  await lookups();
  const states = (await api(env, `/api/g/${g.id}/onchain`, { headers: { "x-view-key": g.viewKey } })).body.checks.map((c: { state: string }) => c.state);
  assert.deepEqual(states.sort(), ["final", "not_found", "wrong_transfer"]);
  assert.deepEqual([...onChain(phones.ana), ...onChain(phones.ben), ...onChain(phones.cy)], []);
  assert.equal(read(phones.ana).length, 1, "the two payments themselves only (one burst)");

  // Ben lists his wallet; a transfer from it is his: "Ben's payment is on Base". One for 0.01 USDC is not the payment.
  assert.equal((await postEvent(env, g, await ben.passkey.sign(await next(env, g, "m2", { type: "pay_to", body: { ways: [{ kind: "crypto", network: "base", token: "USDC", address: BEN_ADDR }] } } as any)))).status, 200);
  await settled(env);
  env.push.sent = [];
  node.mined(txHash(0xc3), node.at(env.clock.t - 20_000), "9.00", ANA_ADDR, BEN_ADDR);
  node.mined(txHash(0xc4), node.at(env.clock.t - 20_000), "0.01", ANA_ADDR, BEN_ADDR);
  const his = (await call(link, "chit_record_payment", { to: "Ana", amount: "9", currency: "USD", via: "usdc-base", confirmed: true })).data.seq as number;
  await lookups();
  // (final at once: the fake node finalized everything above)
  assert.deepEqual(
    onChain(phones.ana).map((m) => [m.title, m.body, m.url]),
    [["Ben's payment is on Base", "9.00 USDC to your address · final", `/g/${g.id}?entry=${his}`]],
  );
  env.push.sent = [];
  await call(link, "chit_record_payment", { to: "Ana", amount: "11", currency: "USD", via: "usdc-base", tx: txHash(0xc4), confirmed: true });
  await lookups();
  const dust = (await api(env, `/api/g/${g.id}/onchain`, { headers: { "x-view-key": g.viewKey } })).body.checks.find((c: { tx?: string }) => c.tx === txHash(0xc4));
  assert.equal(dust.state, "wrong_amount");
  assert.deepEqual(onChain(phones.ana), [], "a wrong amount tells nobody");
});

test("CHAIN_LOOKUP off: a crypto payment sends the usual message only, and nothing reaches a node", async (t) => {
  let calls = 0;
  const throwing = (async () => {
    calls++;
    throw new Error("no network call with CHAIN_LOOKUP off");
  }) as typeof fetch;
  const env = await boot({ chain: { fetch: throwing }, chainLookup: false });
  t.after(() => env.running.close());
  assert.equal(env.running.chain, undefined);
  const { g, ben, phones } = await trio(env);
  assert.equal((await postEvent(env, g, await g.ana.sign(await next(env, g, "m1", { type: "pay_to", body: { ways: [{ kind: "crypto", network: "base", token: "USDC", address: "0x00000000000000000000000000000000000a11ce" }] } } as any)))).status, 200);
  const link = await connect(env, ben.seed);
  t.after(() => link.close());
  env.push.sent = [];
  await call(link, "chit_record_payment", { to: "Ana", amount: "12.50", currency: "USD", via: "usdc-base", confirmed: true });
  await sleep(30);
  await settled(env);
  const msgs = to(env, phones.ana).map((s) => phones.ana.read(s));
  assert.equal(msgs.length, 1);
  assert.doesNotMatch(msgs[0].title, /on Base/);
  assert.equal(calls, 0);
});

// ---------------------------------------------------------------- payment requests

const WAYS = [
  { kind: "revolut", handle: "ana" },
  { kind: "iban", iban: "DE89370400440532013000", name: "Ana Example" },
  { kind: "crypto", network: "base", token: "USDC", address: `0x4b1e${"0".repeat(32)}a07d` },
] as const;

test("a payment request: only the asked side is told, whatever they chose, with the figure and the asker's ways; withdrawn too", async () => {
  const g = await makeGroup();
  await g.addMember("Ben");
  const cy = await g.addMember("Cy");
  const ana = g.admin;
  await g.expense(ana, { desc: "Dinner", date: "2026-12-19", currency: "USD", total: 6000, paid: [{ m: "m1", amt: 6000 }], owed: [{ m: "m1", amt: 2000 }, { m: "m2", amt: 2000 }, { m: "m3", amt: 2000 }] });
  const owed = (seq: number, amt: number) => new Map([[seq, { rows: amt ? [{ amt, cur: "USD" }] : [] }]]);
  const say = (from: number, reader: MemberId, mode: "all" | "balance" = "all", o?: Map<number, { rows: Array<{ amt: number; cur: string }> }>) =>
    messageFor(g.state, g.events.slice(from), reader, mode, o ? { owed: o } : {});

  // no ways listed yet: the message says so
  let at = g.events.length;
  let e = await g.assumption(ana, { text: "Ana asks Ben to settle up", request: { from: "m2" } });
  assert.deepEqual([say(at, "m2", "all", owed(e.seq, 2000))?.title, say(at, "m2", "all", owed(e.seq, 2000))?.body], ["Ana asks you to pay 20.00 USD", "Tap to see Settle up · Ana has listed no ways to be paid yet"]);

  // with ways: they are named; it reaches Ben in "Only what changes my balance" too; Cy and Ana hear nothing
  await g.append(await g.signPasskey(g.next("m1", "pay_to", { ways: WAYS.map((w) => ({ ...w })) as never }), ana.passkey));
  at = g.events.length;
  e = await g.assumption(ana, { text: "Ana asks Ben to settle up", request: { from: "m2" } });
  for (const mode of ["all", "balance"] as const) {
    const m = say(at, "m2", mode, owed(e.seq, 2000))!;
    assert.deepEqual([m.title, m.body, m.open], ["Ana asks you to pay 20.00 USD", "Revolut, IBAN or USDC on Base · tap for the details", e.seq], mode);
  }
  assert.equal(say(at, "m3", "all", owed(e.seq, 2000)), null, "not Cy's business");
  assert.equal(say(at, "m1", "all", owed(e.seq, 2000)), null, "Ana did it");
  // no figure worked out: still told; Settle up shows nothing owed by now: nothing to say
  assert.equal(say(at, "m2")?.title, "Ana asks you to settle up");
  assert.equal(say(at, "m2", "all", owed(e.seq, 0)), null);

  // with something else in the same burst: the request leads, the rest is counted
  at = g.events.length;
  await g.expense(ana, { desc: "Taxi", date: "2026-12-19", currency: "USD", total: 1000, paid: [{ m: "m1", amt: 1000 }], owed: [{ m: "m1", amt: 500 }, { m: "m2", amt: 500 }] });
  e = await g.assumption(ana, { text: "Ana asks Ben to settle up", request: { from: "m2" } });
  const both = say(at, "m2", "all", owed(e.seq, 2500))!;
  assert.deepEqual([both.title, both.body, both.n], ["Ana asks you to pay 25.00 USD", "Revolut, IBAN or USDC on Base · tap for the details · and 1 more update", 2]);

  // withdrawn: told to Ben, so he doesn't pay what is no longer asked
  at = g.events.length;
  await g.assumption(ana, { text: "Ana withdrew the request to Ben", request: { from: "m2", cancel: "yes" } });
  assert.deepEqual([say(at, "m2", "balance")?.title, say(at, "m2")?.body], ["Ana withdrew the payment request", "Ana no longer asks you to pay now. Settle up still shows what is owed."]);
  assert.equal(say(at, "m3"), null);

  // a party: Cy is told with Ben named ("you and Ben")
  await g.assumption(ana, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  at = g.events.length;
  e = await g.assumption(ana, { text: "Ana asks Ben + Cy", request: { from: "m2" } });
  assert.equal(say(at, "m3", "all", owed(e.seq, 4500))?.title, "Ana asks you and Ben to pay 45.00 USD");
  assert.equal(say(at, "m2", "all", owed(e.seq, 4500))?.title, "Ana asks you and Cy to pay 45.00 USD");
  void cy;
});

test("a payment request over the wire: Ana asks Ben through Claude; Ben's phone gets the figure Settle up shows, Cy's nothing", async (t) => {
  const env = await boot({ requests: true });
  t.after(() => env.running.close());
  const { g, phones } = await trio(env, { ben: "balance" });
  const ana = await connect(env, g.anaSeed);
  t.after(() => ana.close());
  const ways = await g.ana.sign(await next(env, g, "m1", { type: "pay_to", body: { ways: WAYS.map((w) => ({ ...w })) } } as never));
  assert.equal((await postEvent(env, g, ways)).status, 200);
  await add(ana, { desc: "Dinner", total: "60", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"] });
  await settled(env);
  env.push.sent = [];
  const r = await call(ana, "chit_request_payment", { from: "Ben", confirmed: true });
  assert.equal(r.data.status, "recorded", r.text);
  await settled(env);
  const ben = only(env, phones.ben);
  assert.deepEqual([ben.title, ben.body, ben.url], ["Ana asks you to pay 20.00 USD", "Revolut, IBAN or USDC on Base · tap for the details", `/g/${g.id}?entry=${r.data.seq}`]);
  assert.equal(to(env, phones.cy).length, 0);
  assert.equal(to(env, phones.ana).length, 0);
});

test("a payment request is told as things stand when it goes out: answered or replaced by then, it is not; a withdrawal asked again is not", async () => {
  const g = await makeGroup();
  const ben = await g.addMember("Ben");
  const ana = g.admin;
  await g.expense(ana, { desc: "Dinner", date: "2026-12-19", currency: "USD", total: 6000, paid: [{ m: "m1", amt: 6000 }], owed: [{ m: "m1", amt: 3000 }, { m: "m2", amt: 3000 }] });
  // asked, then Ben pays 10 within the same burst: the ask is answered, so it is not told (the payment is Ben's own)
  let at = g.events.length;
  const e = await g.assumption(ana, { text: "Ana asks Ben", request: { from: "m2" } });
  await g.payment(ben, { from: "m2", to: "m1", currency: "USD", amount: 1000, date: "2026-12-19" });
  assert.equal(messageFor(g.state, g.events.slice(at), "m2", "all", { owed: new Map([[e.seq, { rows: [{ amt: 2000, cur: "USD" }] }]]) }), null);
  // asked twice in one burst: only the newest is told
  at = g.events.length;
  await g.assumption(ana, { text: "Ana asks Ben", request: { from: "m2" } });
  const second = await g.assumption(ana, { text: "Ana asks Ben again", request: { from: "m2" } });
  const m = messageFor(g.state, g.events.slice(at), "m2", "all")!;
  assert.deepEqual([m.title, m.open, m.n], ["Ana asks you to settle up", second.seq, 1]);
  // withdrawn and asked again in one burst: the ask is told, the withdrawal is not
  at = g.events.length;
  await g.assumption(ana, { text: "Ana withdrew", request: { from: "m2", cancel: "yes" } });
  const third = await g.assumption(ana, { text: "Ana asks Ben", request: { from: "m2" } });
  const m2 = messageFor(g.state, g.events.slice(at), "m2", "all")!;
  assert.deepEqual([m2.title, m2.open, m2.n], ["Ana asks you to settle up", third.seq, 1]);
  // withdrawn, then Ben and Cy settle as one before it goes out: Ben is told, Cy (never asked) is not
  const cy = await g.addMember("Cy");
  at = g.events.length;
  await g.assumption(ana, { text: "Ana withdrew", request: { from: "m2", cancel: "yes" } });
  await g.assumption(ana, { text: "Ben and Cy settle as one", together: [["m2", "m3"]] });
  assert.equal(messageFor(g.state, g.events.slice(at), "m2", "all")?.title, "Ana withdrew the payment request");
  assert.equal(messageFor(g.state, g.events.slice(at), "m3", "balance"), null);
  void cy;
});

test("a payment request paid while its figure is being worked out (slow rates) is not told: the record is read again", async (t) => {
  const env = await boot({ requests: true });
  t.after(() => env.running.close());
  const { g, ben, phones } = await trio(env);
  const ana = await connect(env, g.anaSeed);
  const benLink = await connect(env, ben.seed);
  t.after(() => ana.close());
  t.after(() => benLink.close());
  await add(ana, { desc: "Dinner", total: "60", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"] });
  await settled(env);
  env.push.sent = [];
  // the rate source is slow, and Ben pays meanwhile
  env.running.pusher!.owedOn = async () => {
    await call(benLink, "chit_record_payment", { from: "me", to: "Ana", amount: "20", currency: "USD", confirmed: true });
    return { rows: [{ amt: 2000, cur: "USD" }] };
  };
  const r = await call(ana, "chit_request_payment", { from: "Ben", confirmed: true });
  assert.equal(r.data.status, "recorded", r.text);
  await settled(env);
  await settled(env);
  const told = to(env, phones.ben).map((s) => phones.ben.read(s).title);
  assert.ok(!told.some((x) => /asks you/.test(x)), JSON.stringify(told));
});

test("added by passkey (MEMBER_GROUPS): Ben hears it on the phone he turned notifications on with, once; nobody else; never after he joined", async (t) => {
  const env = await boot({ tickSync: true, memberGroups: true });
  t.after(() => env.running.close());
  const { g, ben, phones } = await trio(env);
  // Ana starts Rio Carnival with her passkey, naming Ben's (they share Patagonia) and inviting Eli by link
  const id = b64(crypto.getRandomValues(new Uint8Array(16)));
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const event = await g.ana.sign({
    v: 1,
    group: id,
    seq: 1,
    prev: "",
    ts: new Date(env.clock.t).toISOString(),
    actor: "m1",
    type: "genesis",
    body: {
      name: "Rio Carnival",
      origin: ORIGIN,
      rp_id: RP_ID,
      admin_name: "Ana",
      passkey: g.ana.ref,
      view_hash: b64(await sha256(utf8(viewKey))),
      invites: [
        { name: "Ben", invite_key: await pub(newSeed()), pkh: await pkhOf(ben.passkey.spki) },
        { name: "Eli", invite_key: await pub(newSeed()) },
      ],
    },
  } as UnsignedEvent);
  const res = await api(env, "/api/groups", { method: "POST", json: { event, view_key: viewKey } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  await settled(env);
  const got = to(env, phones.ben).map((s) => phones.ben.read(s));
  assert.equal(got.length, 1);
  // the starter as Ben knows her, from the group they share
  assert.equal(got[0].title, "Ana (Patagonia) added you to Rio Carnival");
  assert.match(got[0].body, /invited, not in/);
  // the start page, never the new group's address (no view key in a message)
  assert.equal(got[0].url, "/");
  assert.equal(got[0].tag, `chit-${id}`, "a tag the service worker takes");
  assert.equal(JSON.stringify(got[0]).includes(viewKey), false);
  assert.equal(to(env, phones.ana).length + to(env, phones.cy).length, 0);
});

test("added by passkey: no message once the two share no live group (Ben left before it went out)", async (t) => {
  // sending held back (a push service that fails at first), Ben removed meanwhile: the message is built at send time
  const push = new FakePush();
  let fail = true;
  push.answer = () => (fail ? "throw" : 201);
  const env = await boot({ tickSync: true, memberGroups: true, push, retryMs: [200, 200, 200] });
  t.after(() => env.running.close());
  const { g, ben, phones } = await trio(env);
  // Ben's own group "Ski" (his passkey, no Ana), a phone of his subscribed there: it stays when he leaves Patagonia
  const skiId = b64(crypto.getRandomValues(new Uint8Array(16)));
  const skiVk = b64(crypto.getRandomValues(new Uint8Array(24)));
  const skiGenesis = await ben.passkey.sign({
    v: 1,
    group: skiId,
    seq: 1,
    prev: "",
    ts: new Date(env.clock.t).toISOString(),
    actor: "m1",
    type: "genesis",
    body: { name: "Ski", origin: ORIGIN, rp_id: RP_ID, admin_name: "Ben", passkey: ben.passkey.ref, view_hash: b64(await sha256(utf8(skiVk))) },
  } as UnsignedEvent);
  assert.equal((await api(env, "/api/groups", { method: "POST", headers: { "x-create-key": CREATE_KEY }, json: { event: skiGenesis, view_key: skiVk } })).status, 201);
  const ski: Group = { id: skiId, viewKey: skiVk, ana: ben.passkey, anaSeed: newSeed(), count: 1, name: "Ski", keys: new Map([["m1", ben.passkey]]) };
  const benSki = phone();
  assert.equal((await subscribe(env, ski, "m1", benSki)).status, 201);
  await settled(env);
  push.sent = [];
  const id = b64(crypto.getRandomValues(new Uint8Array(16)));
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const event = await g.ana.sign({
    v: 1,
    group: id,
    seq: 1,
    prev: "",
    ts: new Date(env.clock.t).toISOString(),
    actor: "m1",
    type: "genesis",
    body: { name: "Rio Carnival", origin: ORIGIN, rp_id: RP_ID, admin_name: "Ana", passkey: g.ana.ref, view_hash: b64(await sha256(utf8(viewKey))), invites: [{ name: "Ben", invite_key: await pub(newSeed()), pkh: await pkhOf(ben.passkey.spki) }] },
  } as UnsignedEvent);
  assert.equal((await api(env, "/api/groups", { method: "POST", json: { event, view_key: viewKey } })).status, 201);
  void phones;
  // Ana takes Ben out of Patagonia, their only shared group, before the message goes
  const removed = await g.ana.sign(await next(env, g, "m1", { type: "remove_member", body: { member: ben.member } }));
  assert.equal((await postEvent(env, g, removed)).status, 200);
  await settled(env);
  assert.ok(env.running.pusher!.pending().outbox >= 1, "held back, waiting to be sent again");
  fail = false;
  env.clock.t += 1000;
  await env.running.pusher!.flush();
  await settled(env);
  assert.equal(env.running.pusher!.pending().outbox, 0, "the held message was dealt with");
  // his Ski phone was asked for at the start (he was in Patagonia then): built at send time, it says nothing now
  const toBen = env.push.sent.filter((s) => s.endpoint === benSki.endpoint).map((s) => benSki.read(s));
  assert.equal(toBen.some((m) => /added you to Rio Carnival/.test(m.title)), false, JSON.stringify(toBen.map((m) => m.title)));
});

test("added by passkey: a device subscribed before the proof rule (never proved) hears nothing about another group", async (t) => {
  const env = await boot({ tickSync: true, memberGroups: true });
  t.after(() => env.running.close());
  const { g, ben, phones } = await trio(env);
  // as a row from before every new device needed its person's proof
  const file = new DatabaseSync(pushDbPath(env.db));
  file.prepare("UPDATE push_subs SET proved = NULL WHERE member = 'm2'").run();
  file.close();
  const id = b64(crypto.getRandomValues(new Uint8Array(16)));
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const event = await g.ana.sign({
    v: 1,
    group: id,
    seq: 1,
    prev: "",
    ts: new Date(env.clock.t).toISOString(),
    actor: "m1",
    type: "genesis",
    body: { name: "Rio Carnival", origin: ORIGIN, rp_id: RP_ID, admin_name: "Ana", passkey: g.ana.ref, view_hash: b64(await sha256(utf8(viewKey))), invites: [{ name: "Ben", invite_key: await pub(newSeed()), pkh: await pkhOf(ben.passkey.spki) }] },
  } as UnsignedEvent);
  assert.equal((await api(env, "/api/groups", { method: "POST", json: { event, view_key: viewKey } })).status, 201);
  await settled(env);
  assert.equal(to(env, phones.ben).length, 0);
});
