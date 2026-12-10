// Create codes: the owner (who holds CREATE_KEY) mints a one-time code; a friend starts one group with it, without the
// key. Also the page shell's link-preview tags. A real server on a random port with a temp DB. People: Ana, Dana.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { b64, sha256, utf8 } from "../src/core/codec.ts";
import { ed25519PublicKey } from "../src/core/crypto.ts";
import type { SignedEvent } from "../src/core/types.ts";
import { startServer, type Running } from "../src/server/main.ts";
import { makePasskey, randomId, randomSeed, signWebAuthn } from "./helpers.ts";

const ORIGIN = "http://localhost:5173";
const RP_ID = "localhost";
const CREATE_KEY = "test-create-key-0123456789abcdef0123456789";
const DAY = 86_400_000;

const scratch = mkdtempSync(join(tmpdir(), "chit-codes-test-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
let dbCount = 0;
const dbPath = () => join(scratch, `db-${++dbCount}.sqlite`);

interface Env {
  running: Running;
  url: string;
  clock: { t: number };
  logs: Array<Record<string, unknown>>;
}

async function boot(o: { createKey?: string; groupsPerHour?: number; db?: string; webRoot?: string; mainCurrencyWrites?: boolean } = {}): Promise<Env> {
  const clock = { t: Date.now() };
  const logs: Array<Record<string, unknown>> = [];
  const running = await startServer({
    port: 0,
    host: "127.0.0.1",
    dbPath: o.db ?? dbPath(),
    publicOrigin: ORIGIN,
    createKey: o.createKey ?? CREATE_KEY,
    ...(o.groupsPerHour ? { groupsPerHour: o.groupsPerHour } : {}),
    ...(o.mainCurrencyWrites !== undefined ? { mainCurrencyWrites: o.mainCurrencyWrites } : {}),
    webRoot: o.webRoot ?? join(scratch, "no-web"),
    now: () => clock.t,
    log: (line) => logs.push(line),
  });
  return { running, url: running.url, clock, logs };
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
  return { status: res.status, body, text };
}

/** A fresh genesis for "Dana's flat" (Dana is m1 of her own group), signed by a software passkey. */
async function genesis(env: Env, o: { sessionKey?: string; id?: string; at?: number; mainCurrency?: string } = {}): Promise<{ event: SignedEvent; viewKey: string; id: string }> {
  const passkey = await makePasskey();
  const id = o.id ?? randomId();
  const viewKey = b64(crypto.getRandomValues(new Uint8Array(24)));
  const at = o.at ?? env.clock.t;
  const event = await signWebAuthn(
    {
      v: 1,
      group: id,
      seq: 1,
      prev: "",
      ts: new Date(at).toISOString(),
      actor: "m1",
      type: "genesis",
      body: {
        name: "Dana's flat",
        origin: ORIGIN,
        rp_id: RP_ID,
        admin_name: "Dana",
        passkey: { cred: passkey.cred, spki: passkey.spki },
        view_hash: b64(await sha256(utf8(viewKey))),
        session: { key: o.sessionKey ?? b64(await ed25519PublicKey(randomSeed())), label: "Claude connector", expires: new Date(at + 30 * DAY).toISOString() },
        ...(o.mainCurrency !== undefined ? { main_currency: o.mainCurrency } : {}),
      },
    },
    passkey,
    ORIGIN,
    RP_ID,
  );
  return { event, viewKey, id };
}

const mint = (env: Env, json?: unknown, key = CREATE_KEY) => api(env, "/api/create-codes", { method: "POST", headers: key ? { "x-create-key": key } : {}, ...(json !== undefined ? { json } : {}) });
const create = (env: Env, headers: Record<string, string>, g: { event: SignedEvent; viewKey: string }) =>
  api(env, "/api/groups", { method: "POST", headers, json: { event: g.event, view_key: g.viewKey } });

test("create codes: only the key mints; a code starts one group; used, wrong or malformed codes get the wrong key's answer", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());

  // minting needs the create key
  assert.equal((await mint(env, { label: "for Dana" }, "")).status, 401);
  assert.equal((await mint(env, { label: "for Dana" }, "wrong")).status, 401);
  assert.equal((await api(env, "/api/create-codes")).status, 401);
  assert.equal((await api(env, "/api/create-codes", { headers: { "x-create-key": "wrong" } })).status, 401);
  assert.equal((await api(env, "/api/create-codes", { method: "PUT", headers: { "x-create-key": CREATE_KEY } })).status, 405);
  assert.equal((await mint(env, { label: 7 })).status, 400);
  assert.equal((await mint(env, { label: "x".repeat(81) })).status, 400);
  assert.equal((await mint(env, { label: "for‮Dana" })).status, 400);

  const minted = await mint(env, { label: "  for Dana  " });
  assert.equal(minted.status, 201, minted.text);
  const code: string = minted.body.code;
  assert.match(code, /^[A-Za-z0-9_-]{32}$/, "192 random bits, base64url");
  assert.equal(minted.body.link, `${ORIGIN}/new#code=${code}`);
  assert.equal(minted.body.label, "for Dana");
  // no body at all is fine too (no label)
  const bare = await api(env, "/api/create-codes", { method: "POST", headers: { "x-create-key": CREATE_KEY } });
  assert.equal(bare.status, 201, bare.text);
  assert.equal(bare.body.label, null);
  assert.notEqual(bare.body.code, code);

  // the wrong key's answer, exactly, for a wrong code, a malformed one, and (later) a used one
  const g = await genesis(env);
  const wrongKey = await create(env, { "x-create-key": "wrong" }, g);
  assert.equal(wrongKey.status, 401);
  for (const bad of [b64(crypto.getRandomValues(new Uint8Array(24))), "x", "", "a".repeat(129), `${code}.`]) {
    const r = await create(env, { "x-create-code": bad }, g);
    assert.equal(r.status, wrongKey.status, bad);
    assert.deepEqual(r.body, wrongKey.body, bad);
  }

  // the code starts one group
  const ok = await create(env, { "x-create-code": code }, g);
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.group, g.id);
  const events = await api(env, `/api/g/${g.id}/events?after=0`, { headers: { "x-view-key": g.viewKey } });
  assert.equal(events.status, 200);
  assert.equal(events.body.events[0].body.admin_name, "Dana");

  // ... and only one
  const again = await create(env, { "x-create-code": code }, await genesis(env));
  assert.equal(again.status, wrongKey.status);
  assert.deepEqual(again.body, wrongKey.body);

  // the owner's list: label and times, never a code or its hash
  const list = await api(env, "/api/create-codes", { headers: { "x-create-key": CREATE_KEY } });
  assert.equal(list.status, 200);
  assert.equal(list.body.codes.length, 2);
  const [first, second] = list.body.codes;
  assert.deepEqual(Object.keys(first).sort(), ["created", "group", "label", "used"]);
  assert.equal(first.label, "for Dana");
  assert.equal(first.group, g.id);
  assert.ok(typeof first.used === "string" && !Number.isNaN(Date.parse(first.used)));
  assert.equal(second.used, null);
  assert.equal(second.group, null);
  const hash = b64(await sha256(utf8(code)));
  for (const secret of [code, bare.body.code, hash]) {
    assert.ok(!list.text.includes(secret), "the list never shows a code or its hash");
    assert.ok(!JSON.stringify(env.logs).includes(secret), "the logs never hold a code or its hash");
  }
  assert.ok(env.logs.some((l) => l.route === "api.create-codes.post" && l.status === 201));

  // the key path is unchanged: the key alone, the key beside a code (the key decides), no header at all
  assert.equal((await create(env, { "x-create-key": CREATE_KEY }, await genesis(env))).status, 201);
  assert.equal((await create(env, { "x-create-key": "wrong", "x-create-code": bare.body.code }, await genesis(env))).status, 401);
  assert.equal((await create(env, {}, await genesis(env))).status, 401);
  // that wrong key beside the code did not use the code up
  assert.equal((await create(env, { "x-create-code": bare.body.code }, await genesis(env))).status, 201);
});

test("create codes: a failed creation does not use the code up", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const code: string = (await mint(env, { label: "for Dana" })).body.code;
  const headers = { "x-create-code": code };

  // checks before the store: a view key that does not match, a stale clock, a bad shape
  const g = await genesis(env);
  assert.equal((await create(env, headers, { event: g.event, viewKey: "another-view-key-123" })).status, 400);
  assert.equal((await create(env, headers, await genesis(env, { at: env.clock.t - 11 * 60_000 }))).body.code, "bad_time");
  assert.equal((await api(env, "/api/groups", { method: "POST", headers, json: { event: "nope" } })).status, 400);
  // an id that is taken (409), and a genesis the store refuses (its session key is another group's)
  const taken = await genesis(env);
  assert.equal((await create(env, { "x-create-key": CREATE_KEY }, taken)).status, 201);
  assert.equal((await create(env, headers, await genesis(env, { id: taken.id }))).status, 409);
  const used = taken.event.body as { session: { key: string } };
  const clash = await create(env, headers, await genesis(env, { sessionKey: used.session.key }));
  assert.equal(clash.status, 400, clash.text);
  assert.equal(clash.body.code, "duplicate");
  // a forged signature (the event changed after signing)
  const forged = await genesis(env);
  const bent = { ...forged, event: { ...forged.event, body: { ...forged.event.body, name: "Dana's other flat" } } as SignedEvent };
  assert.equal((await create(env, headers, bent)).status, 400);

  const list = await api(env, "/api/create-codes", { headers: { "x-create-key": CREATE_KEY } });
  assert.equal(list.body.codes[0].used, null, "still unused after six failed tries");
  assert.equal((await create(env, headers, g)).status, 201);
  assert.equal((await create(env, headers, await genesis(env))).status, 401);
});

test("create codes: a genesis with main_currency refused because MAIN_CURRENCY_WRITES is off keeps the code", async (t) => {
  const env = await boot({ mainCurrencyWrites: false });
  t.after(() => env.running.close());
  const code: string = (await mint(env, { label: "for Dana" })).body.code;
  const headers = { "x-create-code": code };
  const tried = await genesis(env, { mainCurrency: "USD" });
  const refused = await create(env, headers, tried);
  assert.equal(refused.status, 400, refused.text);
  assert.equal(refused.body.code, "bad_shape");
  assert.match(refused.body.error, /main_currency is not switched on on this server/);
  assert.equal((await api(env, `/api/g/${tried.id}/events?after=0`, { headers: { "x-view-key": tried.viewKey } })).status, 401, "no group was made");
  const list = await api(env, "/api/create-codes", { headers: { "x-create-key": CREATE_KEY } });
  assert.equal(list.body.codes[0].used, null, "the code is still unused");
  // the same code then starts the group without it, once
  const made = await create(env, headers, await genesis(env));
  assert.equal(made.status, 201, made.text);
  assert.equal((await create(env, headers, await genesis(env))).status, 401, "and now it is used up");
});

test("create codes: the group-creation cap still applies, and a refused creation keeps the code", async (t) => {
  const env = await boot({ groupsPerHour: 1 });
  t.after(() => env.running.close());
  const code: string = (await mint(env)).body.code;
  assert.equal((await create(env, { "x-create-key": CREATE_KEY }, await genesis(env))).status, 201);
  const capped = await create(env, { "x-create-code": code }, await genesis(env));
  assert.equal(capped.status, 429);
  assert.equal(capped.body.code, "rate_limited");
  env.clock.t += 3_600_001;
  assert.equal((await create(env, { "x-create-code": code }, await genesis(env))).status, 201);
});

test("create codes: two creations racing on one code, exactly one wins", async (t) => {
  const env = await boot();
  t.after(() => env.running.close());
  const code: string = (await mint(env)).body.code;
  const [a, b] = await Promise.all([genesis(env), genesis(env)]);
  const results = await Promise.all([create(env, { "x-create-code": code }, a), create(env, { "x-create-code": code }, b)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 401], JSON.stringify(results.map((r) => r.body)));
  const loser = results[0]!.status === 401 ? a : b;
  assert.equal((await api(env, `/api/g/${loser.id}/events?after=0`, { headers: { "x-view-key": loser.viewKey } })).status, 401, "the loser's group was not written");
});

test("create codes: no CREATE_KEY turns codes off too; an existing database gains the table and keeps its groups", async (t) => {
  const db = dbPath();
  const first = await boot({ db });
  const g = await genesis(first);
  assert.equal((await create(first, { "x-create-key": CREATE_KEY }, g)).status, 201);
  const code: string = (await mint(first)).body.code;
  await first.running.close();

  // the database as it was before create codes existed: no create_codes table
  const raw = new DatabaseSync(db);
  raw.exec("DROP TABLE create_codes");
  raw.close();

  const off = await boot({ db, createKey: "" });
  t.after(() => off.running.close());
  assert.equal((await mint(off)).status, 403);
  assert.equal((await api(off, "/api/create-codes", { headers: { "x-create-key": CREATE_KEY } })).status, 403);
  assert.equal((await create(off, { "x-create-code": code }, await genesis(off))).status, 403);
  // the old group reads as before
  const events = await api(off, `/api/g/${g.id}/events?after=0`, { headers: { "x-view-key": g.viewKey } });
  assert.equal(events.status, 200);
  assert.equal(events.body.head.seq, 1);
  const tables = new DatabaseSync(db, { readOnly: true });
  try {
    const cols = (tables.prepare("PRAGMA table_info(create_codes)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.deepEqual(cols, ["code_hash", "label", "created_at", "used_at", "used_group"]);
  } finally {
    tables.close();
  }
});

test("the page shell: link-preview tags with an absolute image; the same bytes on every path, nothing about a group", async (t) => {
  const real = readFileSync(fileURLToPath(new URL("../web/index.html", import.meta.url)), "utf8");
  for (const tag of [
    '<meta property="og:title" content="Chit">',
    '<meta property="og:image" content="/icon-512.png">',
    '<meta name="twitter:card" content="summary">',
    '<meta name="twitter:image" content="/icon-512.png">',
  ]) {
    assert.ok(real.includes(tag), tag);
  }
  assert.match(real, /<meta property="og:description" content="[^"]{20,160}">/);

  const web = mkdtempSync(join(scratch, "web-"));
  writeFileSync(join(web, "index.html"), real);
  const env = await boot({ webRoot: web });
  t.after(() => env.running.close());
  const id = randomId();
  const pages = await Promise.all(["/", "/new", `/g/${id}`, `/join/${id}`].map(async (p) => (await fetch(`${env.url}${p}`)).text()));
  for (const page of pages) assert.equal(page, pages[0]);
  const page = pages[0]!;
  assert.ok(page.includes(`<meta property="og:image" content="${ORIGIN}/icon-512.png">`));
  assert.ok(page.includes(`<meta name="twitter:image" content="${ORIGIN}/icon-512.png">`));
  assert.ok(!page.includes(id));
});
