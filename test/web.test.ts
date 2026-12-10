// The web app's DOM-free helpers (web/links.ts): routes from the URL, the links it builds, short display formats.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SignedEvent } from "../src/core/types.ts";
import {
  addDays,
  bareAmount,
  connectorUrl,
  dashboardUrl,
  fileSlug,
  fmtBytes,
  fmtDay,
  joinUrl,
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
