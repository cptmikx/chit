// Live smoke test of a deployed Chit server: creates one THROWAWAY group with a software passkey, reads it back,
// verifies the chain, and makes one MCP call through the connector route. The group stays forever (append-only):
// it is named "Smoke test <time>" and holds one made-up member, "Ana".
//
//   printf %s "$CREATE_KEY" | node scripts/smoke-live.ts https://your-host
//
// The create key is read from stdin only and never printed.
import { makeGroup } from "../test/helpers.ts";
import { foldAll, groupFingerprint, ledgerFingerprint } from "../src/core/chain.ts";
import { b64 } from "../src/core/codec.ts";
import type { SignedEvent } from "../src/core/types.ts";
import { fetchError, groupOrigin } from "./origin.ts";

async function stdin(): Promise<string> {
  let s = "";
  for await (const c of process.stdin) s += c;
  return s.trim();
}

function step(ok: boolean, what: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) process.exitCode = 1;
}

let origin = "";
try {
  origin = groupOrigin(process.argv[2] ?? "");
} catch (err) {
  console.error(`${(err as Error).message}\nusage: printf %s "$CREATE_KEY" | node scripts/smoke-live.ts https://host`);
  process.exit(2);
}
const createKey = await stdin();
if (createKey.length < 32) {
  console.error("no create key on stdin");
  process.exit(2);
}

/** The requests carry the create key or a connector link: never follow a redirect with them. */
async function send(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(origin + path, { ...init, redirect: "error" });
  } catch (err) {
    console.error(`could not reach ${origin}: ${fetchError(err)}`);
    process.exit(1);
  }
}

const g = await makeGroup({ origin, name: `Smoke test ${new Date().toISOString().slice(0, 16)}`, adminName: "Ana" });

const wrong = await send("/api/groups", {
  method: "POST",
  headers: { "content-type": "application/json", "x-create-key": "x".repeat(40) },
  body: JSON.stringify({ event: g.events[0], view_key: g.viewKey }),
});
step(wrong.status === 401, `a wrong create key is refused (${wrong.status})`);

const made = await send("/api/groups", {
  method: "POST",
  headers: { "content-type": "application/json", "x-create-key": createKey },
  body: JSON.stringify({ event: g.events[0], view_key: g.viewKey }),
});
step(made.ok, `group created with the real create key (${made.status})`);

const noKey = await send(`/api/g/${g.group}/events?after=0`);
step(noKey.status === 401 || noKey.status === 403 || noKey.status === 404, `reading without the view key is refused (${noKey.status})`);

const read = await send(`/api/g/${g.group}/events?after=0`, { headers: { "x-view-key": g.viewKey } });
const page = (await read.json()) as { events: SignedEvent[]; more?: boolean };
const state = read.ok ? await foldAll(page.events) : null;
step(!!state && state.head.seq === page.events.length, `the stored record folds and verifies here (${page.events?.length ?? 0} event(s))`);

const seed = b64(g.admin.seed);
const rpc = (id: number, method: string, params: unknown) =>
  send(`/mcp/${seed}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
const init = await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
step(init.ok, `the connector link answers (${init.status})`);
const call = await rpc(2, "tools/call", { name: "chit_group", arguments: {} });
const text = await call.text();
const expectCode = state ? ledgerFingerprint(state.head.seq, state.head.hash) : "?";
const expectGroup = state ? (await groupFingerprint(state)).fingerprint : "?";
step(call.ok && text.includes(expectCode.replace(/^#\d+ · /, "")), `chit_group answers with the record check code computed here (${expectCode})`);
step(text.includes(expectGroup), `and the group check code computed here (${expectGroup})`);

const anon = await send("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
step(anon.status === 401, `the connector without a link is refused (${anon.status})`);
console.log(process.exitCode ? "SMOKE FAILED" : "SMOKE OK");
