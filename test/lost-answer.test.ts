// When the server's answer never comes, or comes late: an entry signed on the page is looked for in the record before
// anything more is signed (web/groupdata.ts send, landed), a join or a new group sent from a page that was closed is
// still known here (web/store.ts, web/mytabs.ts).
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { SignedEvent, State } from "../src/core/types.ts";
import { applyEvent } from "../src/core/chain.ts";
import { makeGroup, type GroupBuilder } from "./helpers.ts";

const kept = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() {
      return kept.size;
    },
    key: (i: number) => [...kept.keys()][i] ?? null,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, String(v)),
    removeItem: (k: string) => void kept.delete(k),
  },
});

const { ApiError, StaleError, postEvent } = await import("../web/api.ts");
const { GroupData, asksFor, entryWords, twinOf } = await import("../web/groupdata.ts");
const { dropIfGone } = await import("../web/mytabs.ts");
const { forgetMe, listAll, loadGroup, saveGroup, settleJoin } = await import("../web/store.ts");

/** The server's record, and what happens to the next POST: "lost" = saved, no answer ("cut": and no network after it);
 * "never" = it didn't arrive; "twice" = the browser sent it twice by itself, and this answers the second one. */
let record: SignedEvent[] = [];
let next: "" | "lost" | "cut" | "never" | "twice" | "502" | "login page" | "refused" = "";
let online = true;
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
(globalThis as any).fetch = async (url: unknown, init?: RequestInit) => {
  if (!online) throw new TypeError("offline");
  if (init?.method !== "POST") {
    const after = Number(/after=(\d+)/.exec(String(url))?.[1] ?? 0);
    return json({ events: record.slice(after), head: null, more: false });
  }
  const how = next;
  next = "";
  if (how === "never") throw new TypeError("no network");
  if (how === "refused") return json({ error: "no" }, 400);
  // a sign-in page of the network it went through: 200, and it never reached the server
  if (how === "login page") return new Response("<html>Sign in</html>", { status: 200 });
  const { event } = JSON.parse(String(init.body)) as { event: SignedEvent };
  if (event.seq !== record.length + 1) return json({ error: "stale" }, 409);
  record.push(event);
  if (how === "twice") return json({ error: "stale" }, 409);
  if (how === "cut") online = false;
  if (how === "lost" || how === "cut") throw new TypeError("connection lost");
  return how === "502" ? new Response("bad gateway", { status: 502 }) : json({ head: { seq: record.length, hash: "x" } });
};

const taxi = (desc = "Taxi", total = 1200) => ({ type: "expense" as const, body: { desc, date: "2026-12-19", currency: "EUR", total, paid: [{ m: "m1", amt: total }], owed: [{ m: "m1", amt: total }] } });

let g: GroupBuilder;
async function open() {
  const data = new GroupData(g.group, g.viewKey);
  await data.loadAll();
  return data;
}
/** Sign `what` on top of what `data` shows, and send it. */
async function add(data: InstanceType<typeof GroupData>, what = taxi()) {
  const st = data.state!;
  const u = { v: 1, group: g.group, seq: st.head.seq + 1, prev: st.head.hash, ts: g.tick(), actor: "m1", ...what } as any;
  const e = await g.signPasskey(u, g.admin.passkey);
  const after = await applyEvent(st, e);
  return { e, sent: data.send(e, st, after, () => postEvent(g.group, g.viewKey, e)) };
}
const inRecord = () => record.filter((e) => e.type === "expense").map((e) => (e.body as { desc: string }).desc);

beforeEach(async () => {
  kept.clear();
  next = "";
  online = true;
  g = await makeGroup();
  record = g.events.slice();
});

test("a lost second page does not count the same opening again on retry", async (t) => {
  const data = new GroupData(g.group, g.viewKey);
  data.opening = true;
  const opens: Array<string | null> = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    opens.push(new Headers(init.headers).get("x-chit-open"));
    if (opens.length === 1 || opens.length === 3) throw new TypeError("offline");
    return json({ events: record, head: null, more: opens.length === 2 });
  });
  await assert.rejects(data.loadAll(), ApiError); // offline before the first page
  await assert.rejects(data.loadAll(), ApiError); // offline after the first page
  await data.loadAll();
  assert.deepEqual(opens, ["new", "new", null, null]);
});

test("the answer is lost, the entry was saved: the record is asked, and it counts as saved", async () => {
  for (const how of ["lost", "502"] as const) {
    const data = await open();
    next = how;
    const { e, sent } = await add(data, taxi(how));
    assert.equal(await sent, null, how);
    assert.equal(data.hashes.length, record.length);
    assert.deepEqual([data.events.length, data.state!.head.seq], [e.seq, e.seq]);
    assert.deepEqual(data.unsure, []);
    assert.equal(data.landed(), null, "said once, as saved");
  }
  assert.deepEqual(inRecord(), ["lost", "502"]);
});

test("the answer is lost and the record can't be looked at: the next look finds it, whatever the form asks by then", async () => {
  const data = await open();
  next = "cut";
  const { e, sent } = await add(data);
  await assert.rejects(sent, /may be saved or not.*never added twice/);
  assert.equal(data.unsure.length, 1);
  await data.pull();
  assert.ok(data.pullError);
  online = true;
  const u = data.unsure[0]!;
  assert.equal(asksFor(u, () => taxi()), true, "the same form, tapped again");
  assert.equal(asksFor(u, () => ({ type: "expense", body: { ...taxi().body, fx: [{ to: "USD", rate: "1.1", source: "x" }] } })), true, "a day's rate found meanwhile");
  assert.equal(asksFor(u, () => taxi("Taxi", 1300)), false);
  assert.equal(asksFor(u, () => taxi("Dinner")), false);
  assert.equal(asksFor(u, () => { throw new Error("The balances just changed."); }), false);
  await data.pull();
  assert.equal(data.landed()?.hash, u.hash);
  assert.equal(entryWords(e), "Taxi, 12.00 EUR");
  assert.equal(data.landed(), null, "said once");
  assert.deepEqual(inRecord(), ["Taxi"]);
});

test("an entry that never arrived is signed again on the same spot: only one of the two can ever get in", async () => {
  const data = await open();
  next = "never";
  const first = await add(data);
  await assert.rejects(first.sent, (err) => err instanceof ApiError && err.status === 0);
  await data.pull();
  assert.equal(data.landed(), null);
  assert.equal(data.unsure.length, 1, "it may still be on its way");
  const second = await add(data);
  assert.equal(second.e.seq, first.e.seq);
  await second.sent;
  // the first arrives now: turned away for good, and forgotten here
  assert.equal((await fetch("x", { method: "POST", body: JSON.stringify({ event: first.e }) })).status, 409);
  assert.equal(data.landed(), null);
  assert.deepEqual(data.unsure, []);
  assert.deepEqual(inRecord(), ["Taxi"]);
});

test("the first try arrives after all while the second is signed: the second is turned away, the first is found", async () => {
  const data = await open();
  next = "never";
  const first = await add(data);
  await assert.rejects(first.sent);
  const st = data.state!;
  record.push(first.e);
  const e = await g.signPasskey({ v: 1, group: g.group, seq: st.head.seq + 1, prev: st.head.hash, ts: g.tick(), actor: "m1", ...taxi() } as any, g.admin.passkey);
  await assert.rejects(data.send(e, st, await applyEvent(st, e), () => postEvent(g.group, g.viewKey, e)), (err) => err instanceof StaleError);
  assert.equal(data.landed()?.event.ts, first.e.ts);
  assert.deepEqual(inRecord(), ["Taxi"]);
});

test("refused out loud, or turned away because it is in there already", async () => {
  const data = await open();
  next = "refused";
  await assert.rejects((await add(data)).sent, /refused/);
  assert.deepEqual(data.unsure, [], "a plain no: nothing to look for");
  // its own second copy's "stale" is not somebody else's entry
  const st: State = data.state!;
  next = "twice";
  const { e, sent } = await add(data);
  assert.equal(await sent, null);
  assert.equal(data.state!.head.seq, st.head.seq + 1);
  data.adoptOwn(e, data.state!);
  assert.equal(data.events.length, record.length, "never shown twice either");
});

test("a join whose answer never came: the link opens as joined for that passkey, and for no other", () => {
  const member = (cred: string | null) => ({ id: "m2", passkey: cred ? { cred } : null });
  const sent = () => saveGroup("g", { view_key: "w", joining: { member: "m2", cred: "ben" } });
  sent();
  assert.equal(settleJoin("g", member(null)), false, "not in yet");
  assert.equal(settleJoin("g", member("cy")), false, "somebody else used the link");
  assert.equal(settleJoin("g", { id: "m3", passkey: { cred: "ben" } }), false);
  assert.equal(loadGroup("g")!.me, undefined);
  assert.equal(settleJoin("g", member("ben")), true);
  assert.deepEqual([loadGroup("g")!.me, loadGroup("g")!.joining], [{ member: "m2", cred: "ben" }, undefined]);
  assert.equal(settleJoin("g", member("ben")), false, "once");
  sent();
  forgetMe("g");
  assert.equal(settleJoin("g", member("ben")), false, "“Not you?” ends that too");
});

test("a group sent to the server from a page that was closed: kept here, and let go only once it can't arrive any more", () => {
  const here = () => listAll().find((x) => x.group === "g")!;
  const answer = (refused: boolean) => ({ refused, state: null, copyCount: null }) as any;
  const sent = (minutesAgo: number) => saveGroup("g", { view_key: "w", name: "Ski", me: { member: "m1", cred: "ana" }, starting: Date.now() - minutesAgo * 60_000 });
  sent(1);
  assert.equal(dropIfGone(here(), answer(true)), false, "it may still be on its way");
  sent(20);
  assert.equal(dropIfGone(here(), answer(false)), false, "offline, or it is there");
  assert.equal(dropIfGone(here(), answer(true)), true);
  assert.equal(loadGroup("g"), null);
  // once seen in a record it is a group like any other: never dropped
  sent(20);
  const data = new GroupData("g", "w");
  data.state = { name: "Ski", head: { seq: 1, hash: "h" } } as any;
  data.saveHead();
  assert.equal(dropIfGone(here(), answer(true)), false);
});

test("a 200 that isn't the server's (a network's sign-in page) is no save: nothing is taken in, and the next try saves it once", async () => {
  const data = await open();
  const at = data.hashes.length;
  next = "login page";
  await assert.rejects((await add(data)).sent, /couldn't be read/);
  assert.deepEqual([data.hashes.length, inRecord()], [at, []]);
  assert.equal(data.landed(), null);
  await (await add(data)).sent;
  assert.deepEqual(inRecord(), ["Taxi"]);
});

test("after a reload the same expense typed once more is recognised: same person, same entry, the last ten minutes", async () => {
  const data = await open();
  next = "cut";
  await assert.rejects((await add(data)).sent);
  online = true;
  const again = await open(); // the page was opened anew: it knows of no lost try
  assert.equal(again.unsure.length, 0);
  const st = again.state!;
  const e = st.entries.at(-1)!;
  const at = Date.parse(e.ts);
  const body = taxi("taxi").body as any;
  assert.equal(twinOf(st, "m1", body, at + 60_000)?.seq, e.seq);
  assert.equal(twinOf(st, "m1", body, at + 11 * 60_000), null, "later it is another one");
  assert.equal(twinOf(st, "m2", body, at + 60_000), null, "someone else's is theirs");
  // added at 23:58 as today's, typed again at 00:02 as today's: the same; one dated by the person is its own
  const day = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const late = new Date(2026, 11, 20, 23, 58).getTime();
  const then = { ...st, entries: [{ ...e, ts: new Date(late).toISOString(), body: { ...e.body, date: day(late) } }] } as typeof st;
  assert.equal(twinOf(then, "m1", { ...body, date: day(late + 4 * 60_000) }, late + 4 * 60_000)?.seq, e.seq);
  assert.equal(twinOf(then, "m1", { ...body, date: day(late - 86_400_000) }, late + 4 * 60_000), null);
  assert.equal(twinOf(st, "m1", (taxi("Taxi", 1300).body as any), at + 60_000), null);
});
