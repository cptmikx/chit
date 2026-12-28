// The web app's DOM-free helpers (web/links.ts): routes from the URL, the links it builds, short display formats.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { SignedEvent } from "../src/core/types.ts";
import {
  addDays,
  bareAmount,
  cleanInput,
  connectorUrl,
  dashboardUrl,
  fileSlug,
  fmtBytes,
  fmtDay,
  joinUrl,
  justNow,
  laterIso,
  nextParties,
  parseRoute,
  plural,
  prettyMinus,
  short,
} from "../web/links.ts";

const G = "AbCdEfGhIjKlMnOpQrStUv"; // 22 chars, a valid group id
const VK = "vk_ViewKey-123";
const SEED = "q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA";

test("parseRoute: home, new, notfound", () => {
  assert.deepEqual(parseRoute("/", ""), { kind: "home" });
  assert.deepEqual(parseRoute("/index.html", ""), { kind: "home" });
  assert.deepEqual(parseRoute("/new", "#s3cret"), { kind: "new", createKey: "s3cret" });
  assert.deepEqual(parseRoute("/new/", ""), { kind: "new", createKey: "" });
  assert.deepEqual(parseRoute("/nope", "#x"), { kind: "notfound" });
});

test("typed text: the hidden characters of an ordinary emoji go, and the record takes what is left", async () => {
  const { textProblem } = await import("../src/core/codec.ts");
  const hearts = [["Ski \u{1f3d4}\ufe0f", "Ski \u{1f3d4}"], ["\u2764\ufe0f Ana", "\u2764 Ana"], ["Fam \u{1f469}\u200d\u{1f467} trip ", "Fam \u{1f469}\u{1f467} trip"], ["\u{1f3f4}\u{e0067}\u{e007f} pub", "\u{1f3f4} pub"], ["Taxi \ufe0f", "Taxi"]];
  for (const [typed, kept] of hearts) {
    assert.ok(textProblem(typed!), "the record itself still refuses it");
    assert.equal(cleanInput(typed!), kept);
    assert.equal(textProblem(cleanInput(typed!, true)), null);
  }
  // characters that can make one name look like another, or turn text round, are still refused out loud
  for (const s of ["Be\u200bn", "\u202eneB", "B\u00aden", "Ben\u2060"]) assert.ok(textProblem(cleanInput(s)), s);
});

test("a clock set back: what was looked at then is not 'just now' for hours", () => {
  const at = Date.parse("2026-12-19T12:00:00Z");
  assert.equal(justNow(at, 5000, at + 4999), true);
  assert.equal(justNow(at, 5000, at + 5000), false);
  assert.equal(justNow(at, 5000, at - 3_600_000), false);
  assert.equal(justNow(0, 5000), false);
});

test("the service worker opens every page of the app offline, and nothing else", async () => {
  const src = await readFile(new URL("../web/sw.js", import.meta.url), "utf8");
  const page = new RegExp(/^const PAGE = \/(.+)\/;$/m.exec(src)![1]!);
  for (const p of ["/", "/new", "/tab", `/g/${G}`, `/join/${G}`]) assert.ok(page.test(p), p);
  for (const p of ["/api/config", "/tabs", "/mcp", "/app.js", `/api/g/${G}/events`]) assert.ok(!page.test(p), p);
});

test("parseRoute: dashboard", () => {
  assert.deepEqual(parseRoute(`/g/${G}`, `#${VK}`), { kind: "group", group: G, viewKey: VK });
  assert.deepEqual(parseRoute(`/g/${G}/`, ""), { kind: "group", group: G, viewKey: "" });
  assert.equal(parseRoute("/g/short", `#${VK}`).kind, "broken");
  assert.equal(parseRoute("/g/has.dot.in.it.and.long.enough", `#${VK}`).kind, "broken");
});

test("parseRoute: join", () => {
  assert.deepEqual(parseRoute(`/join/${G}`, `#${VK}.m2.${SEED}`), { kind: "join", group: G, viewKey: VK, member: "m2", inviteSeed: SEED });
  assert.equal(parseRoute(`/join/${G}`, `#${VK}.m2`).kind, "broken");
  assert.equal(parseRoute(`/join/${G}`, `#${VK}.x2.${SEED}`).kind, "broken");
  assert.equal(parseRoute(`/join/${G}`, `#${VK}.m0.${SEED}`).kind, "broken");
  assert.equal(parseRoute(`/join/${G}`, `#.m2.${SEED}`).kind, "broken");
  assert.equal(parseRoute(`/join/${G}`, `#${VK}.m2.bad+seed`).kind, "broken");
  assert.equal(parseRoute(`/join/${G}`, "").kind, "broken");
});

test("links round-trip through parseRoute", () => {
  const origin = "https://chit.example";
  const d = new URL(dashboardUrl(origin, G, VK));
  assert.deepEqual(parseRoute(d.pathname, d.hash), { kind: "group", group: G, viewKey: VK });
  const j = new URL(joinUrl(origin, G, VK, "m12", SEED));
  assert.deepEqual(parseRoute(j.pathname, j.hash), { kind: "join", group: G, viewKey: VK, member: "m12", inviteSeed: SEED });
  assert.equal(connectorUrl(origin, SEED), `${origin}/mcp/${SEED}`);
});

test("small formats", () => {
  assert.equal(short("abcdefghijkl"), "abcdefgh");
  assert.equal(short("abc"), "abc");
  assert.equal(plural(1, "entry", "entries"), "1 entry");
  assert.equal(plural(3, "entry", "entries"), "3 entries");
  assert.equal(bareAmount("140,000.00 ARS"), "140,000.00");
  assert.equal(bareAmount("1,200 CLP"), "1,200");
  assert.equal(bareAmount("12.50"), "12.50");
  assert.equal(prettyMinus("-5.00"), "−5.00");
  assert.equal(fmtBytes(820), "820 B");
  assert.equal(fmtBytes(24_400), "24 KB");
  assert.equal(fmtBytes(1_250_000), "1.3 MB");
  assert.equal(fileSlug("Patagonia trip, Dec!"), "patagonia-trip-dec");
  assert.equal(fileSlug("Čilé 2026"), "cile-2026");
  assert.equal(fileSlug("!!!"), "group");
});

test("nextParties: the together of a new assumption from the form", () => {
  const order = ["m1", "m2", "m3", "m4", "m5"];
  // nothing ticked: parties unchanged (no `together` in the event)
  assert.equal(nextParties([["m2", "m3"]], [], false, order), undefined);
  // one ticked: not a party
  assert.throws(() => nextParties([], ["m2"], false, order), /two or more/);
  // ticked in any order are written in group order; other parties stay
  assert.deepEqual(nextParties([["m4", "m5"]], ["m3", "m2"], false, order), [["m4", "m5"], ["m2", "m3"]]);
  // a party sharing a member with the new one is replaced
  assert.deepEqual(nextParties([["m2", "m3"], ["m4", "m5"]], ["m3", "m4"], false, order), [["m3", "m4"]]);
  // clear: [] ; clear plus ticks: only the new party
  assert.deepEqual(nextParties([["m2", "m3"]], [], true, order), []);
  assert.deepEqual(nextParties([["m2", "m3"]], ["m4", "m5"], true, order), [["m4", "m5"]]);
});

test("days and times", () => {
  assert.equal(fmtDay("2026-12-09", 2026), "9 Dec");
  assert.equal(fmtDay("2025-01-31", 2026), "31 Jan 2025");
  assert.equal(fmtDay("not a day", 2026), "not a day");
  assert.equal(laterIso("2026-12-09T10:00:00.000Z", "2026-12-09T09:59:59.999Z"), "2026-12-09T10:00:00.000Z");
  assert.equal(laterIso("2026-12-09T10:00:00.000Z", "2026-12-09T10:00:00.001Z"), "2026-12-09T10:00:00.001Z");
  assert.equal(addDays("2026-12-09T18:30:00.000Z", 90), "2027-03-09T18:30:00.000Z");
});

test("this phone's copy vs the server's chain", async () => {
  const { divergence } = await import("../web/groupdata.ts");
  const ev = (seq: number, note = "") => ({ v: 1, seq, prev: `p${seq}`, note }) as unknown as SignedEvent;
  const local = [ev(1), ev(2), ev(3)];
  assert.equal(divergence([ev(1), ev(2), ev(3)], local), null, "same chain");
  assert.equal(divergence([ev(1), ev(2), ev(3), ev(4)], local), null, "server is ahead");
  assert.deepEqual(divergence([ev(1), ev(2)], local), { at: 2, shorter: true }, "server has fewer");
  assert.deepEqual(divergence([], local), { at: 0, shorter: true }, "server lost the group");
  assert.deepEqual(divergence([ev(1), ev(2, "edited"), ev(3)], local), { at: 1, shorter: false }, "server rewrote #2");
});

// ---------------------------------------------------------------- review fixes (said_by and one link in several groups)

test("review A1: this phone keeps no link proof; a proof an earlier build stored is stripped when the list is read", async () => {
  const items = new Map<string, string>();
  const stub = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, String(v)),
    removeItem: (k: string) => void items.delete(k),
    key: (i: number) => [...items.keys()][i] ?? null,
    get length() {
      return items.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: stub, configurable: true });
  try {
    const { loadLinks, saveLink } = await import("../web/store.ts");
    const old = { key: "K".repeat(43), proof: "P".repeat(86), group: G, group_name: "Test trip", member: "m1", label: "Claude connector", expires: "2027-03-01T00:00:00.000Z", made: "2026-12-01T00:00:00.000Z" };
    items.set("chit:links", JSON.stringify([old]));
    const list = loadLinks();
    assert.equal(list.length, 1, "the non-secret part is kept");
    assert.equal("proof" in list[0]!, false);
    assert.doesNotMatch(items.get("chit:links")!, /proof/, "and the stored copy no longer holds it");
    saveLink({ ...list[0]!, group: "OtherGroupOtherGroup12", proof: "x" } as never);
    assert.doesNotMatch(items.get("chit:links")!, /proof/, "a proof is never written");
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("knownElsewhere: the welcome and the Group tab offer the link Claude already has only when this phone knows another group", async () => {
  const items = new Map<string, string>();
  const stub = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, String(v)),
    removeItem: (k: string) => void items.delete(k),
    key: (i: number) => [...items.keys()][i] ?? null,
    get length() {
      return items.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: stub, configurable: true });
  try {
    const { knownElsewhere, saveGroup, saveLink } = await import("../web/store.ts");
    const OTHER = "OtherGroupOtherGroup12";
    assert.equal(knownElsewhere(G), false, "a fresh phone: nothing known");
    saveGroup(G, { view_key: VK, name: "Test trip" });
    saveLink({ key: "K".repeat(43), group: G, group_name: "Test trip", member: "m2", label: "Claude connector", expires: "2027-03-01T00:00:00.000Z", made: "2026-12-01T00:00:00.000Z" });
    assert.equal(knownElsewhere(G), false, "only this very group (just joined, its own first link): nothing elsewhere");
    assert.equal(knownElsewhere(OTHER), true, "from another group, this one counts");
    items.clear();
    saveLink({ key: "K".repeat(43), group: OTHER, group_name: "Ski week", member: "m1", label: "Claude connector", expires: "2027-03-01T00:00:00.000Z", made: "2026-12-01T00:00:00.000Z" });
    assert.equal(knownElsewhere(G), true, "a link this phone made or added in another group is enough");
    items.clear();
    saveGroup(OTHER, { view_key: VK, name: "Ski week" });
    assert.equal(knownElsewhere(G), false, "another group only looked at through its link: no Claude link came with it");
    saveGroup(OTHER, { view_key: VK, name: "Dana", me: { member: "m1", cred: "c1" }, tab: { with: "Dana" } });
    assert.equal(knownElsewhere(G), false, "a tab: no Claude link came with it either");
    saveGroup(OTHER, { view_key: VK, name: "Ski week", me: { member: "m1", cred: "c1" }, tab: undefined });
    assert.equal(knownElsewhere(G), true, "another group the person is in on this phone (their passkey signed in)");
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("review A2: the seed in a pasted connector link", async () => {
  const { seedFromConnectorLink } = await import("../web/links.ts");
  assert.equal(seedFromConnectorLink(`https://chit.example/mcp/${SEED}`), SEED);
  assert.equal(seedFromConnectorLink(`  https://chit.example/mcp/${SEED}/  `), SEED);
  assert.equal(seedFromConnectorLink(SEED), SEED);
  assert.equal(seedFromConnectorLink(`https://chit.example/g/${G}#${VK}`), null, "a dashboard link is not a connector link");
  assert.equal(seedFromConnectorLink(`https://chit.example/mcp/${SEED.slice(1)}`), null);
  assert.equal(seedFromConnectorLink(""), null);
});

test("review D: the revoke question names the other groups this phone knows the link is in", async () => {
  const { revokeQuestion } = await import("../web/links.ts");
  assert.equal(revokeQuestion("Claude connector", [], false), "Revoke “Claude connector”? An assistant using this link can't add entries any more.", "as before when links stay in one group");
  assert.equal(
    revokeQuestion("Claude on my laptop", ["Ski week", "Flat"], true),
    "Revoke “Claude on my laptop”? An assistant using this link can't add entries to this group any more. This stops the link in this group only. It also works in: Ski week, Flat (open each to stop it there).",
  );
  assert.equal(
    revokeQuestion("Claude connector", [], true),
    "Revoke “Claude connector”? An assistant using this link can't add entries to this group any more. If you added this link to other groups, stop it there too.",
  );
});

test("review G: a row with said_by always says who added it for whom, even when that person paid", async () => {
  const { addedBy } = await import("../web/render.ts");
  const state = { members: [{ id: "m1", name: "Ana" }, { id: "m2", name: "Ben" }, { id: "m3", name: "Cy" }] } as never;
  const ctx = { state, meId: "m1", jump: () => {}, open: new Set<number>() };
  assert.equal(addedBy(ctx, "m2", ["m3"], undefined, "m3"), "added by Ben for Cy", "Cy paid, Cy said it: still shown");
  assert.equal(addedBy(ctx, "m2", ["m1"], undefined, "m3"), "added by Ben for Cy");
  assert.equal(addedBy(ctx, "m2", ["m2"], undefined, undefined), null, "no said_by: hidden where the adder paid, as before");
  assert.equal(addedBy(ctx, "m2", ["m1"], undefined, undefined), "added by Ben");
});

test("review 2-4: the market table this phone kept is used for the first paint only up to 3 days after its day", async () => {
  const items = new Map<string, string>();
  const stub = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, String(v)), removeItem: (k: string) => void items.delete(k) };
  Object.defineProperty(globalThis, "localStorage", { value: stub, configurable: true });
  try {
    const { keepMarket, keptMarket, MARKET_MAX_DAYS } = await import("../web/store.ts");
    assert.equal(MARKET_MAX_DAYS, 3);
    const table = { day: "2026-12-07", source: "market rate (test)", rates: { USD: 1, EUR: 0.5 } };
    assert.equal(keptMarket(Date.parse("2026-12-10T12:00:00Z")), null, "nothing kept yet");
    keepMarket(table);
    assert.deepEqual(keptMarket(Date.parse("2026-12-07T00:00:00Z")), table, "the same day");
    assert.deepEqual(keptMarket(Date.parse("2026-12-10T23:59:59Z")), table, "3 days after its day: still used");
    assert.equal(keptMarket(Date.parse("2026-12-11T00:00:00Z")), null, "4 days after: not used at all");
    // unreadable: not used
    for (const bad of ["not json", "null", JSON.stringify({ ...table, day: "Dec 7" }), JSON.stringify({ ...table, rates: [1] }), JSON.stringify({ day: table.day, rates: table.rates })]) {
      items.set("chit:market-rates", bad);
      assert.equal(keptMarket(Date.parse("2026-12-08T00:00:00Z")), null, bad);
    }
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("each day's market table on this phone: only a past day's is kept, at most 60 days, the oldest kept first to go", async () => {
  const items = new Map<string, string>();
  const stub = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, String(v)),
    removeItem: (k: string) => void items.delete(k),
    key: (i: number) => [...items.keys()][i] ?? null,
    get length() {
      return items.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: stub, configurable: true });
  try {
    const { keepDay, keptDay, MARKET_KEPT_DAYS } = await import("../web/store.ts");
    const now = Date.parse("2026-12-10T12:00:00Z");
    const t = (day: string) => ({ day, source: "market rate (test)", rates: { USD: 1, CLP: 1000 } });
    keepDay(t("2026-12-10"), now);
    assert.equal(keptDay("2026-12-10"), null, "today's may still change: not kept");
    keepDay(t("2026-12-08"), now);
    assert.deepEqual(keptDay("2026-12-08"), t("2026-12-08"));
    assert.equal(keptDay("2026-12-07"), null);
    for (let i = 0; i < MARKET_KEPT_DAYS + 5; i++) keepDay(t(new Date(Date.parse("2026-01-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10)), now + i);
    assert.equal([...items.keys()].filter((k) => k.startsWith("chit:rates:")).length, MARKET_KEPT_DAYS);
    assert.equal(keptDay("2026-12-08"), null, "the first kept went first");
    items.set("chit:rates:2026-11-01", JSON.stringify({ ...t("2026-10-31") }));
    assert.equal(keptDay("2026-11-01"), null, "another day's table under that day is not used");
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("the page's rate request: only the day travels (no cookies, no referrer), and a write waits at most its budget", async () => {
  const real = globalThis.fetch;
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response(JSON.stringify({ day: "2026-12-08", source: "market rate (test)", rates: { USD: 1, CLP: 1000 } }), { status: 200 });
    }) as typeof fetch;
    const { getRates, getRatesWithin } = await import("../web/api.ts");
    const t = await getRates("2026-12-08");
    assert.equal(t?.rates.CLP, 1000);
    assert.equal(seen[0]!.url, "/api/rates?day=2026-12-08");
    assert.equal(seen[0]!.init?.credentials, "omit");
    assert.equal(seen[0]!.init?.referrerPolicy, "no-referrer");
    // a stalled source: the write's lookup gives up after its budget (undefined: sign without a rate)
    globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
    const started = Date.now();
    assert.equal(await getRatesWithin("2026-12-10", 120), undefined);
    const took = Date.now() - started;
    assert.ok(took >= 100 && took < 1000, `gave up after ${took} ms`);
    // the server has none for that day: null, at once
    globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    assert.equal(await getRatesWithin("2026-12-10", 120), null);
  } finally {
    globalThis.fetch = real;
  }
});

// ---------------------------------------------------------------- ticking off History (web/ticks.ts): private, on this phone

/** History rows as the dashboard shows them: by each row's own day, newest first; within a day, newest logged first. */
type HRow = { seq: number; day: string; actor?: string; passkey?: boolean };
const shown = (rows: HRow[]) => rows.slice().sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.seq - a.seq));
const asTickRows = (rows: HRow[]) => rows.map((r) => ({ seq: r.seq, actor: r.actor ?? "m2", passkey: r.passkey ?? false }));

/** Tap the tick of the row with `seq`, the way the dashboard does: the line, the targets, then compact. */
async function tapTick(t: import("../web/ticks.ts").Ticks, rows: HRow[], seq: number) {
  const { ticker, seenLine, tickTargets, withTicks, compact } = await import("../web/ticks.ts");
  const order = shown(rows);
  const is = ticker(t);
  const ticked = order.map((r) => is(r.seq));
  const line = seenLine(ticked.map((x) => ({ ticked: x ? 1 : 0, unticked: x ? 0 : 1 })));
  const idx = tickTargets(ticked, line.at, order.findIndex((r) => r.seq === seq));
  const on = idx.map((i) => order[i]!.seq);
  return { next: compact(withTicks(t, on), rows.map((r) => r.seq)), on };
}

test("ticks: tap a middle row; it and the rows below it (older by date, not by seq) tick, the rows above do not", async () => {
  const { startTicks, reconcile, ticker } = await import("../web/ticks.ts");
  // #2..#7 by date: #5 is dated before #4 and #6 after #7 (logged in another order than they happened)
  const rows: HRow[] = [
    { seq: 2, day: "2026-12-01" },
    { seq: 3, day: "2026-12-02" },
    { seq: 4, day: "2026-12-04" },
    { seq: 5, day: "2026-12-03" },
    { seq: 6, day: "2026-12-06" },
    { seq: 7, day: "2026-12-05" },
  ];
  const t0 = reconcile(startTicks({ seen: 1, sealed: null, head: 7 }), asTickRows(rows), "m1", 7);
  assert.ok(rows.every((r) => !ticker(t0)(r.seq)) && t0.head === 7, "upgraded from 'seen up to #1', brought up to #7: all six are news");
  // shown: #6 (6th), #7 (5th), #4 (4th), #5 (3rd), #3, #2; tap #4
  assert.deepEqual(shown(rows).map((r) => r.seq), [6, 7, 4, 5, 3, 2]);
  const { next, on } = await tapTick(t0, rows, 4);
  assert.deepEqual(on.sort(), [2, 3, 4, 5]);
  const is = ticker(next);
  assert.deepEqual(shown(rows).map((r) => is(r.seq)), [false, false, true, true, true, true]);
  // stored small: up to #5, nothing else (#6 and #7 above it are simply not ticked)
  assert.deepEqual(next, { upTo: 5, holes: [], extra: [], head: 7 });
  // the other way round: #7 is shown above #4 but was logged before #6, so ticking #7 leaves #6 as the one hole
  const second = await tapTick(next, rows, 7);
  assert.deepEqual(second.on, [7]);
  assert.deepEqual(second.next, { upTo: 7, holes: [6], extra: [], head: 7 });
});

test("ticks: a backdated entry logged later shows un-ticked where it sits, is counted further down, and a tap at the top leaves it", async () => {
  const { startTicks, reconcile, ticker, seenLine } = await import("../web/ticks.ts");
  const rows: HRow[] = Array.from({ length: 6 }, (_, i) => ({ seq: i + 2, day: `2026-12-0${i + 1}` }));
  let t = startTicks({ seen: null, sealed: null, head: 7 }); // a first visit: everything so far ticked
  assert.equal(ticker(t)(7), true);
  // Ben's assistant logs two new ones (#8 today, #9 today) and a forgotten taxi from 2 Dec (#10)
  rows.push({ seq: 8, day: "2026-12-10" }, { seq: 9, day: "2026-12-10" }, { seq: 10, day: "2026-12-02" });
  t = reconcile(t, asTickRows(rows), "m1", 10);
  const is = ticker(t);
  const order = shown(rows);
  assert.deepEqual(order.map((r) => r.seq), [9, 8, 7, 6, 5, 4, 10, 3, 2]);
  assert.deepEqual(order.map((r) => is(r.seq)), [false, false, true, true, true, true, false, true, true]);
  const line = seenLine(order.map((r) => (is(r.seq) ? { ticked: 1, unticked: 0 } : { ticked: 0, unticked: 1 })));
  assert.deepEqual(line, { at: 2, above: 2, below: 1 }, "the line sits under #8; one more further down");
  // ticking #8 at the top ticks #8 only: the taxi far below waits for its own look
  const top = await tapTick(t, rows, 8);
  assert.deepEqual(top.on, [8]);
  assert.equal(ticker(top.next)(10), false);
  // the jump takes the person to it; its own tap ticks it (and nothing above it)
  const low = await tapTick(top.next, rows, 10);
  assert.deepEqual(low.on, [10]);
  assert.equal(ticker(low.next)(9), false, "#9 at the top is still not ticked");
  assert.deepEqual(low.next, { upTo: 10, holes: [9], extra: [], head: 10 });
});

test("ticks: what I ticked stays ticked, whoever voids or replaces it later; the replacement is a new row, so news", async () => {
  const { reconcile, ticker, tickAll } = await import("../web/ticks.ts");
  const rows: HRow[] = [
    { seq: 2, day: "2026-12-01", actor: "m1" },
    { seq: 3, day: "2026-12-02", actor: "m2" },
    { seq: 4, day: "2026-12-03", actor: "m1" },
    { seq: 5, day: "2026-12-04", actor: "m1" },
  ];
  let t = tickAll({ upTo: 0, holes: [], extra: [], head: 5 }, 5);
  // #6: Ben replaces #3 (an amendment: the new entry #6 voids #3); #7: Ana's passkey voids #2; #8: Ana's assistant voids #4
  rows.push({ seq: 6, day: "2026-12-02", actor: "m2" });
  t = reconcile(t, asTickRows(rows), "m1", 8);
  const is = ticker(t);
  assert.deepEqual([2, 3, 4, 5].map(is), [true, true, true, true], "nothing I ticked comes back");
  assert.equal(is(6), false, "the replacement itself is new");
  // however the record grows, a ticked row never un-ticks
  let grown = t;
  for (let head = 9; head < 40; head++) {
    rows.push({ seq: head, day: "2026-12-01", actor: head % 3 ? "m2" : "m1", passkey: head % 6 === 0 });
    const before = ticker(grown);
    const was = rows.filter((r) => before(r.seq)).map((r) => r.seq);
    grown = reconcile(grown, asTickRows(rows), "m1", head);
    assert.deepEqual(was.filter((s) => !ticker(grown)(s)), [], `at #${head}`);
  }
  // a row not yet ticked stays as it was
  const fresh = reconcile({ upTo: 1, holes: [], extra: [], head: 5 }, asTickRows(rows), "m1", 8);
  assert.equal(ticker(fresh)(3), false);
});

test("ticks: what I sign with my passkey on the page counts as ticked at once; what my assistant logs does not", async () => {
  const { reconcile, ticker } = await import("../web/ticks.ts");
  const rows: HRow[] = [{ seq: 2, day: "2026-12-01" }];
  let t: import("../web/ticks.ts").Ticks = { upTo: 2, holes: [], extra: [], head: 2 };
  rows.push(
    { seq: 3, day: "2026-12-03", actor: "m2" }, // Ben's
    { seq: 4, day: "2026-12-03", actor: "m1", passkey: true }, // mine, added by hand on the page
    { seq: 5, day: "2026-12-03", actor: "m1", passkey: false }, // mine, through my assistant
  );
  t = reconcile(t, asTickRows(rows), "m1", 5);
  const is = ticker(t);
  assert.deepEqual([3, 4, 5].map(is), [false, true, false]);
  // a visitor with no passkey on this phone: nothing is "theirs"
  const visitor = reconcile({ upTo: 2, holes: [], extra: [], head: 2 }, asTickRows(rows), null, 5);
  assert.deepEqual([3, 4, 5].map(ticker(visitor)), [false, false, false]);
  // nothing new: the same object back (nothing to save)
  assert.equal(reconcile(t, asTickRows(rows), "m1", 5), t);
});

test("ticks: undo puts back exactly what was there; tick all ticks everything up to now", async () => {
  const { ticker, tickAll, ticksText, parseTicks } = await import("../web/ticks.ts");
  const rows: HRow[] = Array.from({ length: 8 }, (_, i) => ({ seq: i + 3, day: `2026-12-0${i + 1}` }));
  const before = { upTo: 5, holes: [4], extra: [], head: 10 };
  const { next, on } = await tapTick(before, rows, 8);
  assert.deepEqual(on.sort(), [4, 6, 7, 8], "'Ticked off 4': the rows that were not ticked before");
  // undo: the dashboard keeps the state from before the tap and puts it back
  const undone = parseTicks(ticksText(before))!;
  assert.deepEqual(rows.map((r) => ticker(undone)(r.seq)), rows.map((r) => ticker(before)(r.seq)));
  assert.notDeepEqual(rows.map((r) => ticker(next)(r.seq)), rows.map((r) => ticker(before)(r.seq)));
  const all = tickAll(next, 10);
  assert.deepEqual(all, { upTo: 10, holes: [], extra: [], head: 10 });
  assert.ok(rows.every((r) => ticker(all)(r.seq)));
});

test("ticks: first run and upgrades start from the old 'seen' mark or the passkey confirmation, whichever is later", async () => {
  const { startTicks, reconcile, ticker } = await import("../web/ticks.ts");
  assert.deepEqual(startTicks({ seen: 10, sealed: 12, head: 20 }), { upTo: 12, holes: [], extra: [], head: 12 });
  assert.deepEqual(startTicks({ seen: 15, sealed: 12, head: 20 }), { upTo: 15, holes: [], extra: [], head: 15 });
  assert.deepEqual(startTicks({ seen: null, sealed: 9, head: 20 }), { upTo: 9, holes: [], extra: [], head: 9 });
  assert.deepEqual(startTicks({ seen: null, sealed: null, head: 20 }), { upTo: 20, holes: [], extra: [], head: 20 }, "neither: everything so far ticked");
  assert.deepEqual(startTicks({ seen: 999, sealed: null, head: 20 }).upTo, 20, "a mark beyond the record never ticks rows to come");
  // from the old mark on, it is news; my own passkey rows are ticked
  const rows: HRow[] = [
    { seq: 5, day: "2026-12-01" },
    { seq: 14, day: "2026-12-05", actor: "m1", passkey: true },
    { seq: 16, day: "2026-12-06" },
  ];
  const t = reconcile(startTicks({ seen: 12, sealed: 3, head: 20 }), asTickRows(rows), "m1", 20);
  assert.deepEqual([5, 14, 16].map(ticker(t)), [true, true, false]);
});

test("ticks: storage that is missing, garbled or out of shape reads as nothing (the page starts afresh)", async () => {
  const { parseTicks, ticksText, MAX_EXCEPTIONS } = await import("../web/ticks.ts");
  const good = { upTo: 7, holes: [3], extra: [9], head: 10 };
  assert.deepEqual(parseTicks(ticksText(good)), good);
  for (const bad of [
    null,
    "",
    "not json",
    "null",
    "[]",
    "7",
    JSON.stringify({ upTo: 7, holes: [], extra: [], head: 10 }), // no version
    JSON.stringify({ v: 2, upTo: 7, holes: [], extra: [], head: 10 }),
    JSON.stringify({ v: 1, upTo: -1, holes: [], extra: [], head: 10 }),
    JSON.stringify({ v: 1, upTo: 11, holes: [], extra: [], head: 10 }), // above its own head
    JSON.stringify({ v: 1, upTo: 7, holes: "3", extra: [], head: 10 }),
    JSON.stringify({ v: 1, upTo: 7, holes: [3.5], extra: [], head: 10 }),
    JSON.stringify({ v: 1, upTo: 7, holes: [], extra: [0], head: 10 }),
    JSON.stringify({ v: 1, upTo: "7", holes: [], extra: [], head: 10 }),
    JSON.stringify({ v: 1, upTo: 7, holes: [], extra: Array.from({ length: MAX_EXCEPTIONS + 1 }, (_, i) => i + 8), head: 10 }),
  ]) {
    assert.equal(parseTicks(bad), null, String(bad));
  }
  // stray numbers on the wrong side of upTo are dropped, duplicates merged, order fixed
  assert.deepEqual(parseTicks(JSON.stringify({ v: 1, upTo: 7, holes: [5, 9, 5, 2], extra: [3, 12, 8], head: 10 })), { upTo: 7, holes: [2, 5], extra: [8], head: 10 });
});

test("ticks: compaction never loses a tick, however scattered they are; what it gives up, past any real record, is old news", async () => {
  const { compact, parseTicks, ticker, ticksText, withTicks, MAX_EXCEPTIONS } = await import("../web/ticks.ts");
  // every other row ticked, the first not: nothing to squeeze
  const every2nd = (n: number) => {
    const seqs = Array.from({ length: n }, (_, i) => i + 1);
    const scattered = withTicks({ upTo: 0, holes: [], extra: [], head: n }, seqs.filter((s) => s % 2 === 0));
    const small = compact(scattered, seqs);
    assert.ok(small.holes.length + small.extra.length <= MAX_EXCEPTIONS);
    const back = ticker(parseTicks(ticksText(small))!);
    return { seqs, is: ticker(scattered), back };
  };
  const real = every2nd(5000);
  assert.ok(real.seqs.every((s) => real.back(s) === real.is(s)), "exactly as they were");
  const huge = every2nd(2 * MAX_EXCEPTIONS + 1000);
  assert.ok(huge.seqs.every((s) => !huge.is(s) || huge.back(s)), "every tick is kept");
  assert.ok(huge.seqs.filter((s) => !huge.back(s)).every((s) => s > 1000), "only the oldest un-ticked rows count as seen");
  // seqs that are not History rows (voids, joins, links) never become exceptions
  assert.deepEqual(compact({ upTo: 0, holes: [], extra: [2, 4, 6], head: 7 }, [2, 4, 6]), { upTo: 7, holes: [], extra: [], head: 7 });
});

test("ticks: they belong to the person who made or brought them; the next one signed in on this browser starts clean", async () => {
  const { dropOthersTicks, forgetGroup, loadGroup, saveGroup } = await import("../web/store.ts");
  const { TICK_KEY, TICK_SYNC_KEY, TICK_UNDO_KEY } = await import("../web/ticks.ts");
  const mem = new Map<string, string>();
  const stub = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    key: (i: number) => [...mem.keys()][i] ?? null,
    get length() {
      return mem.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: stub, configurable: true });
  const fill = (g: string, patch: object) => {
    mem.clear();
    saveGroup(g, { view_key: "v", ...patch });
    mem.set(TICK_KEY + g, "ticks");
    mem.set(TICK_SYNC_KEY + g, "agreed");
    mem.set(`${TICK_UNDO_KEY}${g}:undo-one`, "[4]");
  };
  const ticksHere = (g: string) => [TICK_KEY + g, TICK_SYNC_KEY + g, `${TICK_UNDO_KEY}${g}:undo-one`].filter((k) => mem.has(k)).length;
  const link = { token: "t", member: "m1", cred: "ana" };
  try {
    // made by hand; only brought from the server; linked by a build that noted neither down
    for (const anas of [{ ticked_by: "m1" }, { ticks_of: "m1" }, { tick_link: link }]) {
      fill("g", { me: { member: "m1", cred: "ana" }, tick_link: link, ...anas });
      assert.equal(dropOthersTicks("g", "m1"), false, "hers stay hers");
      assert.equal(ticksHere("g"), 3);
      assert.equal(dropOthersTicks("g", "m2"), true, "Ben never sees them");
      assert.equal(ticksHere("g"), 0);
      const left = loadGroup("g")!;
      assert.deepEqual([left.tick_link, left.ticked_by, left.ticks_of], [undefined, undefined, undefined]);
    }
    // a visitor's, before anyone said who they are: their browser, theirs
    fill("g", { ticked_by: "" });
    assert.equal(dropOthersTicks("g", "m2"), false);
    assert.equal(ticksHere("g"), 3);
    // a record taken off this browser takes its ticks along
    forgetGroup("g");
    assert.equal(ticksHere("g"), 0);
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("ticks: an Undo waits under a key of its own, so what another tab stores never takes it along", async () => {
  const { dropTicks, dropUndos, loadUndos, saveUndo } = await import("../web/store.ts");
  const { TICK_SYNC_KEY } = await import("../web/ticks.ts");
  const mem = new Map<string, string>();
  const stub = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    key: (i: number) => [...mem.keys()][i] ?? null,
    get length() {
      return mem.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: stub, configurable: true });
  const byId = (g: string) => Object.fromEntries(loadUndos(g).map((u) => [u.id, u.rows]));
  try {
    // tab 2 has a save out; tab 1 undoes; tab 2 then stores the answer, which counted only its own earlier Undo
    saveUndo("g", { id: "tab-2", rows: [7] });
    saveUndo("g", { id: "tab-1", rows: [4, 5] });
    mem.set(TICK_SYNC_KEY + "g", JSON.stringify({ rev: 2, base: null }));
    dropUndos("g", ["tab-2"]);
    assert.deepEqual(byId("g"), { "tab-1": [4, 5] });
    // a row ticked again leaves its Undo, which keeps its id, even with no row left
    saveUndo("g", { id: "tab-1", rows: [] });
    assert.deepEqual(byId("g"), { "tab-1": [] });
    // another group's stay out of it, and an unreadable one is none
    saveUndo("g2", { id: "other", rows: [1] });
    mem.set("chit:tick-undo:g:odd", "{");
    assert.deepEqual(byId("g"), { "tab-1": [] });
    dropTicks("g");
    assert.deepEqual([...mem.keys()], ["chit:tick-undo:g2:other"]);
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("ticks: the 'seen up to here' line and what one tap ticks", async () => {
  const { seenLine, tickTargets } = await import("../web/ticks.ts");
  const u = (s: string) => [...s].map((c) => (c === "T" ? { ticked: 1, unticked: 0 } : { ticked: 0, unticked: 1 }));
  assert.deepEqual(seenLine(u("UUUTTT")), { at: 3, above: 3, below: 0 });
  assert.deepEqual(seenLine(u("TTTT")), { at: 0, above: 0, below: 0 }, "all ticked: no line");
  assert.deepEqual(seenLine(u("TTUTT")), { at: 0, above: 0, below: 1 }, "nothing new on top: no line, one further down");
  assert.deepEqual(seenLine(u("UTUTTTT")), { at: 3, above: 2, below: 0 }, "my own row among new ones does not split them");
  assert.deepEqual(seenLine(u("UUTTTTUTT")), { at: 2, above: 2, below: 1 });
  assert.deepEqual(seenLine(u("UUU")), { at: 3, above: 3, below: 0 }, "nothing ticked: the line would sit at the end (not drawn)");
  // a folded run of imported rows counts its rows
  assert.deepEqual(seenLine([{ ticked: 0, unticked: 3 }, { ticked: 2, unticked: 1 }, { ticked: 5, unticked: 0 }]), { at: 1, above: 3, below: 1 });
  const t = (s: string) => [...s].map((c) => c === "T");
  assert.deepEqual(tickTargets(t("UUUTTT"), 3, 1), [1, 2], "above the line: down to the line");
  assert.deepEqual(tickTargets(t("UTUTTTT"), 3, 0), [0, 2], "my own row in between stays as it is");
  assert.deepEqual(tickTargets(t("UUTTUUTU"), 2, 4), [4, 5], "further down: it and the ones right under it");
  assert.deepEqual(tickTargets(t("UUTT"), 2, 9), []);
});

test("ticks: Undo reverses only its own tap, on the state as it is now: another tab's newer tick stays", async () => {
  const { reconcile, startTicks, ticker, undoTicks, compact } = await import("../web/ticks.ts");
  const rows: HRow[] = [1, 2, 3, 4, 5, 6].map((seq) => ({ seq, day: `2026-12-0${seq}` }));
  const t0 = reconcile(startTicks({ seen: 0, sealed: null, head: 0 }), asTickRows(rows), "m1", 6);
  // tab A taps row 4 (it and 3, 2, 1 below it, by date); tab B then taps row 6 (it and 5) on A's state
  const a = await tapTick(t0, rows, 4);
  const b = await tapTick(a.next, rows, 6);
  assert.deepEqual(a.on, [4, 3, 2, 1]);
  assert.deepEqual(b.on, [6, 5]);
  // A presses Undo after B's write reached it: only A's rows come back
  const undone = compact(undoTicks(b.next, a.on), rows.map((r) => r.seq));
  const is = ticker(undone);
  assert.deepEqual(rows.map((r) => is(r.seq)), [false, false, false, false, true, true]);
  // the old way (A's snapshot from before its tap) would have erased B's ticks
  assert.equal(ticker(t0)(6), false);
});

test("ticks: Undo after new records came in keeps what reconcile made of them", async () => {
  const { reconcile, startTicks, ticker, undoTicks } = await import("../web/ticks.ts");
  const rows: HRow[] = [1, 2, 3, 4].map((seq) => ({ seq, day: `2026-12-0${seq}` }));
  const t0 = reconcile(startTicks({ seen: 0, sealed: null, head: 0 }), asTickRows(rows), "m1", 4);
  const tap = await tapTick(t0, rows, 4); // all four
  // then: Ben voids row 2 at #5 (it stays ticked), I add row 6 with my passkey (ticked at once), Ben adds row 7 (news)
  rows.push({ seq: 6, day: "2026-12-06", actor: "m1", passkey: true }, { seq: 7, day: "2026-12-07" });
  const now = reconcile(tap.next, asTickRows(rows), "m1", 7);
  const is0 = ticker(now);
  assert.deepEqual([1, 2, 3, 4, 6, 7].map(is0), [true, true, true, true, true, false]);
  // Undo the tap: rows 1..4 un-ticked; my own row 6 stays ticked, Ben's 7 stays as it was
  const is = ticker(undoTicks(now, tap.on));
  assert.deepEqual([1, 2, 3, 4, 6, 7].map(is), [false, false, false, false, true, false]);
});

test("ticks: another tab's state is taken over, but a tab behind the record never wipes this tab's later ticks", async () => {
  const { adoptTicks, ticker, withTicks } = await import("../web/ticks.ts");
  const seqs = [1, 2, 3, 4, 5, 6];
  // this tab knew the record up to #6 and ticked 5 and 6; the other tab knew it up to #4 and ticked 1..4
  const ours = withTicks({ upTo: 0, holes: [], extra: [], head: 6 }, [5, 6]);
  const theirs = withTicks({ upTo: 0, holes: [], extra: [], head: 4 }, [1, 2, 3, 4]);
  const is = ticker(adoptTicks(theirs, ours, seqs));
  assert.deepEqual(seqs.map(is), [true, true, true, true, true, true]);
  // the other tab ahead (or level): its state as it is
  const ahead = withTicks({ upTo: 0, holes: [], extra: [], head: 7 }, [2]);
  assert.equal(adoptTicks(ahead, ours, seqs), ahead);
});
