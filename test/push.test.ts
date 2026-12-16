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
import { ed25519PublicKey, ed25519Sign, joinMessage, lowS, pkhOf } from "../src/core/crypto.ts";
import { balances } from "../src/core/ledger.ts";
import { formatMinor } from "../src/core/money.ts";
import type { B64, SignedEvent, SigWebAuthn, State, UnsignedEvent } from "../src/core/types.ts";
import { startServer, type Running, type StartOptions } from "../src/server/main.ts";
import { DEVICES_PER_GROUP, DEVICES_PER_MEMBER, SUBSCRIBES_PER_HOUR, pushDbPath, pushService } from "../src/server/push.ts";
import { happenings, messageFor } from "../src/server/push-text.ts";
import { b64u, decryptPush, newVapidPair } from "../src/server/webpush.ts";
import { makeGroup } from "./helpers.ts";
import { MODE_TEXT, cardState, claudePrompt, homeScreenPath, isIOS, readStart, type Env as CardEnv } from "../web/notify-logic.ts";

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
    const clientData = utf8(JSON.stringify({ type: "webauthn.get", challenge: await webauthnChallenge(e), origin: ORIGIN, crossOrigin: false }));
    const authData = concat(await sha256(utf8(RP_ID)), new Uint8Array([0x05, 0, 0, 0, 1]));
    const signed = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key, concat(authData, await sha256(clientData))));
    const sig: SigWebAuthn = { alg: "webauthn", cred: this.cred, auth_data: b64(authData), client_data: b64(clientData), sig: b64(lowS(der(signed))) };
    return { ...e, sig } as SignedEvent;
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

async function boot(o: { vapid?: boolean; db?: string; quietMs?: number; maxWaitMs?: number; retryMs?: number[]; sendTimeoutMs?: number; t?: number; push?: FakePush; testOrigins?: string[] } = {}): Promise<Env> {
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
  return { id, viewKey, ana, anaSeed, count: 1, name };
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

async function subscribe(env: Env, g: Group, member: string, p: Phone, mode: "all" | "balance" = "all") {
  return api(env, `/api/g/${g.id}/push`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { member, endpoint: p.endpoint, keys: p.keys, mode } });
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
  const ok = await post(good);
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
  assert.deepEqual(Object.keys(MODE_TEXT), ["all", "balance"]);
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

  // enough members to pass the group's cap; the hourly limit counts every subscribe call
  const members = Math.ceil(DEVICES_PER_GROUP / DEVICES_PER_MEMBER) + 1;
  for (let i = 2; i <= members; i++) await inviteAndJoin(env, g, `Friend ${i}`);
  let made = env.running.pusher!.count(g.id);
  let calls = DEVICES_PER_MEMBER + 1;
  let refused: { status: number; body: any } | null = null;
  outer: for (let m = 2; m <= members; m++) {
    for (let i = 0; i < DEVICES_PER_MEMBER; i++) {
      if (calls === SUBSCRIBES_PER_HOUR) {
        const limited = await subscribe(env, g, `m${m}`, phone());
        assert.equal(limited.status, 429);
        assert.match(limited.body.error, /Too many changes to notifications/);
        env.clock.t += 3_600_000;
        calls = 0;
      }
      const res = await subscribe(env, g, `m${m}`, phone());
      calls++;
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
  const take = await api(env, `/api/g/${g.id}/push`, { method: "POST", headers: { "x-view-key": g.viewKey }, json: { member: "m3", endpoint: phones.ben.endpoint, keys: hers.keys, mode: "all" } });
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
