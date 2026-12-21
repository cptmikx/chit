// Makes a SAMPLE group on a Chit server, filled with the worked examples from the pitch page (Ana, Ben, Cy, Dana:
// made-up people, software passkeys), and prints its dashboard link. The group stays forever (append-only).
//
//   printf %s "$CREATE_KEY" | node scripts/sample-group.ts https://your-host
//
// The create key is read from stdin only and never printed. The printed link holds the sample group's view key.
import { makeGroup } from "../test/helpers.ts";
import { b64 } from "../src/core/codec.ts";
import type { SignedEvent } from "../src/core/types.ts";
import { fetchError, groupOrigin } from "./origin.ts";

async function stdin(): Promise<string> {
  let s = "";
  for await (const c of process.stdin) s += c;
  return s.trim();
}

function fail(text: string, code = 1): never {
  console.error(text);
  process.exit(code);
}

const USAGE = 'usage: printf %s "$CREATE_KEY" | node scripts/sample-group.ts https://host';
let origin = "";
try {
  origin = groupOrigin(process.argv[2] ?? "");
} catch (err) {
  fail(`${(err as Error).message}\n${USAGE}`, 2);
}
const createKey = await stdin();
if (createKey.length < 32) fail(`no create key on stdin (it is at least 32 characters)\n${USAGE}`, 2);

/** The server's own sentence when it sent one. */
function reason(raw: string): string {
  try {
    const e = (JSON.parse(raw) as { error?: unknown }).error;
    if (typeof e === "string") return e;
  } catch {
    // not JSON
  }
  return raw.slice(0, 300);
}

// is a Chit server there at all? Said at once, before anything is sent
const up = await fetch(`${origin}/health`, { redirect: "error" }).catch((err: unknown) => fail(`no server answers at ${origin}: ${fetchError(err)}`));
if (!up.ok) fail(`${origin}/health answered ${up.status}: is that a Chit server?`);

/** fetch that waits and tries again when the network drops before the request leaves (flaky links). The requests carry
 * the create key or a connector link: never a redirect with them. */
async function net(url: string, init: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      return await fetch(url, { ...init, redirect: "error" });
    } catch (err) {
      if (i >= 6) fail(`could not reach ${origin}: ${fetchError(err)}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

const g = await makeGroup({ origin, name: "Patagonia (sample)", adminName: "Ana" });
const post = async (path: string, body: unknown, headers: Record<string, string>) => {
  const r = await net(origin + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (r.ok) return;
  const why = reason(await r.text());
  if (path === "/api/groups" && r.status === 401) fail("the server refused the create key (wrong key?)");
  fail(`the server refused (${r.status}): ${why}${/origin/.test(why) ? "\nUse exactly the address the server was started with (PUBLIC_ORIGIN, or http://localhost:<port>)." : ""}`);
};
let sent = 0;
/** Push every event the local builder has made since the last call (passkey-signed ones only reach the web route). */
async function flush(): Promise<void> {
  for (; sent < g.events.length; sent++) {
    const e = g.events[sent] as SignedEvent;
    if (sent === 0) await post("/api/groups", { event: e, view_key: g.viewKey }, { "x-create-key": createKey });
    else await post(`/api/g/${g.group}/events`, { event: e }, { "x-view-key": g.viewKey });
  }
}

// Members: all by passkey. Dana is invited and has not joined yet.
const inv = (name: string) => g.invite(name);
const benInv = await inv("Ben");
const ben = await g.join(benInv.member, benInv.inviteSeed, { session: false });
const cyInv = await inv("Cy");
await g.join(cyInv.member, cyInv.inviteSeed, { session: false });
await inv("Dana");
const benSeed = await g.delegate(ben, { label: "Claude connector" });
await flush();

let id = 0;
async function tool(seed: Uint8Array, name: string, args: Record<string, unknown>): Promise<{ text: string; data: Record<string, unknown> }> {
  const r = await net(`${origin}/mcp/${b64(seed)}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await r.text();
  const json = raw.trimStart().startsWith("{") ? raw : (raw.split("\n").find((l) => l.startsWith("data:")) ?? "data:{}").slice(5);
  const res = (JSON.parse(json) as { result?: { content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown>; isError?: boolean } }).result;
  const text = res?.content?.map((c) => c.text ?? "").join("\n") ?? raw;
  if (!r.ok || !res || res.isError) fail(`${name}: ${text.slice(0, 400)}`);
  return { text, data: res.structuredContent ?? {} };
}
/** Preview, then the confirmed call with the preview's token. */
async function write(seed: Uint8Array, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const p = await tool(seed, name, args);
  const done = await tool(seed, name, { ...args, confirmed: true, confirm_token: p.data.confirm_token });
  console.log(`  ${name}: ${done.text.split("\n")[0]}`);
  return done.data;
}

const ana = g.admin.seed;
const BA = "America/Argentina/Buenos_Aires";
await write(ana, "chit_cash", { currency: "ARS", amount: "850000", cost_currency: "EUR", cost: "500", source: "ATM, bank app says 500 EUR with the fee", date: "2026-12-04" });
await write(benSeed, "chit_cash", { currency: "ARS", amount: "450000", cost_currency: "EUR", cost: "250", source: "Western Union, fee included", date: "2026-12-04" });
await write(ana, "chit_note", { text: "Ben and Cy share their money. Treat them as one.", together: [["Ben", "Cy"]] });
await write(ana, "chit_add_expense", {
  desc: "Hotel", kind: "stay", place: "El Chaltén", date: "2026-12-04", end_date: "2026-12-06", tz: BA,
  currency: "EUR", total: "212.40", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"],
});
await write(ana, "chit_add_expense", {
  desc: "City tax at the hotel", kind: "stay", place: "El Chaltén", date: "2026-12-04", tz: BA,
  currency: "ARS", total: "9000", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"], fx: [{ cash_from: "auto" }],
});
await write(ana, "chit_add_expense", {
  desc: "Dinner", kind: "food", place: "Parrilla La Esquina", date: "2026-12-05", time: "21:40", tz: BA, currency: "ARS", paid_by: "Ana",
  items: [
    { label: "Cordero patagónico (lamb)", amount: "52000", for: ["Ana", "Ben"] },
    { label: "Empanadas guanaco x3", amount: "12000", for: ["Ana"] },
    { label: "Bife de chorizo (steak)", amount: "32000", for: ["Ben"] },
    { label: "Papas fritas (fries)", amount: "10000", for: ["Ben"] },
    { label: "Malbec, a glass", amount: "10000", for: ["Ben"] },
    { label: "Agua s/gas (water), one", amount: "2500", for: ["Ana"] },
    { label: "Agua s/gas (water), one", amount: "2500", for: ["Ben"] },
    { label: "Cubierto (cover charge) x3", amount: "6000", for: ["Ana", "Ben", "Cy"] },
  ],
  tip: "13000", fx: [{ cash_from: "auto" }],
  note: "Ana doesn't drink: one water hers, the wine theirs. Fries weren't hers.",
});
const taxi = await write(benSeed, "chit_add_expense", {
  desc: "Taxi to the trailhead", kind: "transport", date: "2026-12-06", time: "07:15", tz: BA,
  currency: "ARS", total: "12000", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"], fx: [{ cash_from: "auto" }],
});
const dup = await write(benSeed, "chit_add_expense", {
  desc: "Taxi to the trailhead", kind: "transport", date: "2026-12-06", tz: BA,
  currency: "ARS", total: "12000", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"], allow_duplicate: true,
});
await write(ana, "chit_void", { seq: dup.seq, reason: "logged twice" });
await write(ana, "chit_add_expense", {
  desc: "Groceries", kind: "groceries", place: "Supermarket", date: "2026-12-06", time: "18:30", tz: BA,
  currency: "ARS", total: "38400", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"], fx: [{ cash_from: "auto" }],
});
await write(benSeed, "chit_add_expense", {
  desc: "Flight south", kind: "flight", date: "2026-12-07", tz: BA,
  currency: "USD", total: "360", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"], fx: [{ to: "EUR", charged: "334.80" }],
});
await write(ana, "chit_add_expense", {
  desc: "Park tickets", kind: "tickets", place: "Torres del Paine", date: "2026-12-08", time: "08:05", tz: "America/Santiago",
  currency: "CLP", total: "135000", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"],
  fx: [{ to: "EUR", rate: "0.001", source: "Google Finance", as_of: "2026-12-08" }],
  note: "Google's rate for the day. Say if the bank's charge should be used instead.",
});
await write(benSeed, "chit_add_expense", {
  desc: "Cabin", kind: "stay", place: "Torres del Paine", date: "2026-12-08", end_date: "2026-12-10", tz: "America/Santiago",
  currency: "EUR", total: "180", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"],
});
await write(benSeed, "chit_record_payment", {
  from: "Ben", to: "Ana", currency: "USD", amount: "60", date: "2026-12-07", note: "cash, at the airport",
  fx: [{ to: "EUR", rate: "0.93", source: "Google Finance", as_of: "2026-12-07" }],
});
// what the group had in Splitwise before the trip, brought over from its CSV: History folds these into one line
await write(ana, "chit_import", {
  source: "Splitwise, as of 2026-12-03",
  entries: [
    { type: "expense", desc: "Apartment deposit, Buenos Aires", kind: "stay", date: "2026-11-20", currency: "EUR", total: "240", paid_by: "Ben", split_equally: ["Ana", "Ben", "Cy"] },
    { type: "expense", desc: "Travel insurance", kind: "fees", date: "2026-11-22", currency: "EUR", total: "96", paid_by: "Cy", split_equally: ["Ana", "Ben", "Cy"] },
    { type: "expense", desc: "Bus to El Calafate", kind: "transport", date: "2026-11-25", currency: "EUR", total: "132", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"] },
    { type: "expense", desc: "Hiking maps and stove gas", kind: "shopping", date: "2026-11-27", currency: "EUR", total: "41.40", paid_by: "Ben", split_equally: ["Ana", "Ben"] },
    { type: "payment", from: "Cy", to: "Ana", date: "2026-11-29", currency: "EUR", amount: "44" },
    { type: "expense", desc: "Farewell dinner", kind: "food", date: "2026-12-01", currency: "EUR", total: "87.60", paid_by: "Ana", split_equally: ["Ana", "Ben", "Cy"] },
  ],
});
void taxi;

console.log("");
console.log(`dashboard: ${origin}/g/${g.group}#${g.viewKey}`);
