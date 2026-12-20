// The person's tabs on each of their devices, the browser's side (web/mytabs.ts), with a made-up localStorage and
// server: what comes over, for whom, and what never leaves the list. Fixture people: Ana, Ben, Cy, Dana.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { makeGroup } from "./helpers.ts";

const kept = new Map<string, string>();
const storage = {
  get length() {
    return kept.size;
  },
  key: (i: number) => [...kept.keys()][i] ?? null,
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, String(v)),
  removeItem: (k: string) => void kept.delete(k),
};
// as the store walks it: Object.keys(localStorage)
(globalThis as any).localStorage = new Proxy(storage, {
  ownKeys: () => [...kept.keys()],
  getOwnPropertyDescriptor: (_t, k) => (kept.has(String(k)) ? { value: kept.get(String(k)), enumerable: true, configurable: true } : undefined),
});

const { canFindTabs, dropIfGone, findMyTabs, keepTabs, syncMyTabs } = await import("../web/mytabs.ts");
const { GroupData } = await import("../web/groupdata.ts");
const { forgetMe, listAll, loadGroup, saveGroup } = await import("../web/store.ts");

/** Ana's and Ben's passkeys, by credential id. */
const ANA = "AAAA";
const BEN = "BBBB";
const TRIP = "tripGroupId00000000000";
const tab = (group: string, w: string, o: Record<string, unknown> = {}) => ({ group, view_key: `view-${group}`, member: "m1", name: `Ana and ${w}`, with: w, closed: false, ...o });
const DANA = tab("danaTabId0000000000000", "Dana");

// a browser whose passkey always says yes (the server is made up, so nothing checks the signature)
const bytes = (a: number[]) => new Uint8Array(a).buffer;
(globalThis as any).window = { isSecureContext: true, PublicKeyCredential: function () {}, AuthenticatorAttestationResponse: class { getPublicKey() {} } };
(globalThis as any).location = { hostname: "localhost", origin: "http://localhost" };
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    credentials: {
      get: async (o: any) => ({ rawId: o.publicKey.allowCredentials[0].id, response: { authenticatorData: bytes([1]), clientDataJSON: bytes([1]), signature: bytes([0x30, 6, 2, 1, 1, 2, 1, 1]) } }),
    },
  },
});

let answer: () => Promise<Response> | Response;
let asked = 0;
/** answers by the end of the address, before `answer` */
let routes: Record<string, () => Promise<Response> | Response> = {};
(globalThis as any).fetch = async (url: unknown) => {
  asked++;
  const r = Object.keys(routes).find((k) => String(url).includes(k));
  return r ? routes[r]!() : answer();
};
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const list = (tabs: unknown[], member = "m1") => new Response(JSON.stringify({ member, tabs }), { status: 200, headers: { "content-type": "application/json" } });

beforeEach(() => {
  kept.clear();
  asked = 0;
  routes = {};
  saveGroup(TRIP, { view_key: "v", name: "Trip", me: { member: "m1", cred: ANA }, tick_link: { token: "t1", member: "m1", cred: ANA } });
});

test("a device proved for ticks gets the person's tabs too, with no new check; again: nothing new", async () => {
  answer = () => list([DANA, tab("cyTabId000000000000000", "Cy", { closed: true })]);
  assert.equal(await syncMyTabs(), true);
  const s = loadGroup(DANA.group)!;
  assert.deepEqual([s.view_key, s.me, s.tab, s.synced], [DANA.view_key, { member: "m1", cred: ANA }, { with: "Dana" }, true]);
  assert.equal(loadGroup("cyTabId000000000000000")!.tab!.closed, true);
  assert.equal(await syncMyTabs(), false);
  assert.equal(canFindTabs(), false);
});

test("unlinked while the list is on its way: nothing is kept for the next person; unlinking takes the tabs that came over, not one opened here", async () => {
  let send!: (r: Response) => void;
  answer = () => new Promise((r) => (send = r));
  const going = syncMyTabs();
  await new Promise((r) => setTimeout(r, 0));
  forgetMe(TRIP);
  send(list([DANA]));
  assert.equal(await going, false);
  assert.equal(loadGroup(DANA.group), null);
  assert.equal(keepTabs(ANA, [DANA]), 0, "nobody here is Ana any more");

  saveGroup(TRIP, { view_key: "v", me: { member: "m1", cred: ANA }, tick_link: { token: "t1", member: "m1", cred: ANA } });
  saveGroup("cyTabId000000000000000", { view_key: "w", me: { member: "m2", cred: ANA }, tab: { with: "Cy" } });
  answer = () => list([DANA]);
  await syncMyTabs();
  assert.ok(loadGroup(DANA.group));
  forgetMe(TRIP);
  assert.equal(loadGroup(DANA.group), null);
  assert.ok(loadGroup("cyTabId000000000000000"));
});

test("a proof the server no longer takes: Find my tabs is offered again, the ticks' own link is left alone, and it isn't asked with it again", async () => {
  answer = () => new Response("{}", { status: 401 });
  assert.equal(canFindTabs(), false);
  assert.equal(await syncMyTabs(), true, "home is drawn again");
  assert.equal(canFindTabs(), true);
  assert.equal(loadGroup(TRIP)!.tick_link!.token, "t1");
  asked = 0;
  await syncMyTabs();
  assert.equal(asked, 0);

  // the proof made for tabs is refused as well: neither is ever taken up again (no back and forth between the two)
  saveGroup(TRIP, { view_key: "v", tabs_link: { token: "t2", member: "m1", cred: ANA } });
  assert.equal(canFindTabs(), false);
  await syncMyTabs();
  assert.equal(asked, 1);
  await syncMyTabs();
  await syncMyTabs();
  assert.equal(asked, 1);
  assert.equal(canFindTabs(), true);
});

test("Find my tabs: one check, and they come; unlinked before the list arrives, though the same passkey is known in another record: none do", async () => {
  saveGroup(TRIP, { view_key: "v", tick_link: undefined });
  saveGroup("flatGroupId00000000000", { view_key: "f", name: "Flat", me: { member: "m2", cred: ANA } });
  const first = listAll().find((g) => g.store.me)!.group;
  const proof = { "/ticks/challenge": () => json({ challenge: "AAAA" }), "/ticks/link": () => json({ token: "t9", member: loadGroup(first)!.me!.member, ticks: null, rev: 0 }, 201) };
  routes = { ...proof, "/my-tabs": () => (forgetMe(first), list([DANA], first === TRIP ? "m1" : "m2")) };
  assert.equal(await findMyTabs(() => {}), 0);
  assert.equal(loadGroup(DANA.group), null);

  const me = first === TRIP ? "m1" : "m2";
  saveGroup(first, { view_key: "v", me: { member: me, cred: ANA } });
  routes["/my-tabs"] = () => list([DANA], me);
  assert.equal(await findMyTabs(() => {}), 1);
  assert.equal(canFindTabs(), false);
});

test("Find my tabs: a group the person left is tried once, then another of theirs; the list failing is never 'every tab is here'", async () => {
  saveGroup(TRIP, { view_key: "v", tick_link: undefined });
  saveGroup("zzFlatGroupId000000000", { view_key: "f", name: "Flat", me: { member: "m2", cred: ANA } });
  const first = listAll().find((g) => g.store.me)!.group;
  const other = [TRIP, "zzFlatGroupId000000000"].find((g) => g !== first)!;
  const links: string[] = [];
  routes = {
    "/ticks/challenge": () => json({ challenge: "AAAA" }),
    [`${first}/ticks/link`]: () => (links.push(first), json({ error: "that passkey isn't a member here", code: "not_member" }, 403)),
    [`${other}/ticks/link`]: () => (links.push(other), json({ token: "t9", member: loadGroup(other)!.me!.member, ticks: null, rev: 0 }, 201)),
    "/my-tabs": () => new Response("", { status: 500 }),
  };
  await assert.rejects(findMyTabs(() => {}), /doesn't take this passkey any more\. Tap again/);
  assert.equal(canFindTabs(), true);
  // a signature that doesn't check out says nothing about the group: it is tried again
  const good = routes[`${other}/ticks/link`]!;
  routes[`${other}/ticks/link`] = () => json({ error: "the passkey's signature doesn't check out" }, 403);
  await assert.rejects(findMyTabs(() => {}));
  assert.equal(canFindTabs(), true);
  routes[`${other}/ticks/link`] = good;
  await assert.rejects(findMyTabs(() => {}), /Could not look for your tabs/);
  assert.deepEqual(links, [first, other]);
});

test("a tab opened here as a visitor becomes the person's; another person's stays theirs", () => {
  saveGroup(DANA.group, { view_key: DANA.view_key, name: "Ana and Dana", head: { seq: 3, hash: "h" } });
  saveGroup("cyTabId000000000000000", { view_key: "view-cyTabId000000000000000", me: { member: "m2", cred: BEN }, tab: { with: "Ana" } });
  assert.equal(keepTabs(ANA, [DANA, tab("cyTabId000000000000000", "Cy")]), 1);
  const s = loadGroup(DANA.group)!;
  assert.deepEqual([s.me, s.tab, s.synced, s.head!.seq], [{ member: "m1", cred: ANA }, { with: "Dana" }, undefined, 3]);
  assert.deepEqual(loadGroup("cyTabId000000000000000")!.me, { member: "m2", cred: BEN });
  // "Not you?" said in the tab itself: not undone by the next sync, though she is still known elsewhere here
  forgetMe(DANA.group);
  assert.equal(keepTabs(ANA, [DANA]), 0);
  assert.equal(loadGroup(DANA.group)!.me, undefined);
});

test("a record looked at in the background, taken off the list meanwhile, is not written back", () => {
  const load = (known: boolean) => {
    const d = new GroupData(DANA.group, "w");
    d.known = known;
    d.state = { name: "Ana and Dana", head: { seq: 1, hash: "h" } } as any;
    d.saveHead();
    return loadGroup(DANA.group);
  };
  assert.equal(load(true), null);
  assert.ok(load(false), "a link opened by hand is kept, as ever");
  assert.equal(load(true)!.head!.seq, 1);
});

test("a list that can't be had, or isn't all of it, changes nothing here; a tab missing from it stays", async () => {
  saveGroup(DANA.group, { view_key: DANA.view_key, me: { member: "m1", cred: ANA }, tab: { with: "Dana" } });
  for (const a of [() => list([]), () => new Response("", { status: 404 }), () => new Response("", { status: 500 }), () => Promise.reject(new TypeError("offline")), () => list([{ group: "x" }]), () => list([DANA], "m2")]) {
    answer = a;
    assert.equal(await syncMyTabs(), false);
    assert.deepEqual(listAll().map((g) => g.group).sort(), [DANA.group, TRIP].sort());
  }
  assert.equal(canFindTabs(), false, "the proof itself still stands");
});

test("a tab the server no longer opens leaves the list only when nothing here ever saw an entry in it", () => {
  const g = () => listAll().find((x) => x.group === DANA.group)!;
  const data = (refused: boolean, seq: number | null, copyCount: number | null) => ({ refused, state: seq === null ? null : { head: { seq } }, copyCount }) as any;
  const fresh = (o = {}) => saveGroup(DANA.group, { view_key: "w", me: { member: "m1", cred: ANA }, tab: { with: "Dana" }, summary: undefined, ...o });
  fresh();
  assert.equal(dropIfGone(g(), data(false, 1, 1)), false, "the server still has it");
  assert.equal(dropIfGone(g(), data(true, 3, 3)), false, "three entries in the copy here");
  fresh({ summary: { text: "Dana owes you 12.00 EUR", seq: 12 } });
  assert.equal(dropIfGone(g(), data(true, 1, 1)), false, "the copy is short, but this phone noted #12");
  fresh();
  assert.equal(dropIfGone(g(), data(true, 1, 1)), true);
  assert.equal(loadGroup(DANA.group), null);
  assert.equal(dropIfGone({ group: TRIP, viewKey: "v", name: "Trip", store: loadGroup(TRIP)! } as any, data(true, 1, 1)), false, "a group never");
});

test("another tab of this browser sees a newer entry while this one still checks: no alarm, and its mark stays", async () => {
  const g = await makeGroup();
  await g.expense(g.admin, { desc: "Taxi", date: "2026-12-19", currency: "EUR", total: 1200, paid: [{ m: "m1", amt: 1200 }], owed: [{ m: "m1", amt: 1200 }] });
  const ahead = { seq: 3, hash: "h".repeat(43) };
  const open = async () => {
    const d = new GroupData(g.group, g.viewKey);
    await d.loadAll();
    return d;
  };
  answer = () => {
    saveGroup(g.group, { view_key: g.viewKey, head: ahead });
    return json({ events: g.events, head: null, more: false });
  };
  assert.equal((await open()).fork, null);
  assert.deepEqual(loadGroup(g.group)!.head, ahead);
  // known before the server was asked: then entries are missing
  assert.match((await open()).fork ?? "", /History was cut: this phone saw 3 entries, the server now has 2/);
});
