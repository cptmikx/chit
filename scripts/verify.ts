// Independent check of a Chit ledger: the hash chain from the first event, and every signature.
// It trusts nothing the server says: it only needs the events themselves and this repo's code.
//
//   node scripts/verify.ts record.json                      a record downloaded from the dashboard, or chit_record output
//   node scripts/verify.ts https://host/g/<group>           the live group; reads the view key from stdin
//   node scripts/verify.ts <file-or-url> --expect "#47 · K7Q2-M9XA"    also check a fingerprint you noted earlier
//
// Exit 0: every event verifies. Exit 1: it names the first event that does not.
import { readFileSync } from "node:fs";
import { applyEvent, ledgerFingerprint } from "../src/core/chain.ts";
import type { SignedEvent, State } from "../src/core/types.ts";

const fingerprint = ledgerFingerprint;

function eventsFrom(parsed: unknown): SignedEvent[] {
  if (Array.isArray(parsed)) return parsed as SignedEvent[];
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { events?: unknown }).events)) {
    return (parsed as { events: SignedEvent[] }).events;
  }
  throw new Error("expected a JSON array of events, or an object with an `events` array");
}

async function readStdin(): Promise<string> {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s.trim();
}

async function fetchAll(url: string): Promise<SignedEvent[]> {
  const u = new URL(url);
  const m = /^\/g\/([A-Za-z0-9_-]+)\/?$/.exec(u.pathname);
  if (!m) throw new Error("the URL must look like https://host/g/<group>");
  const viewKey = u.hash.length > 1 ? u.hash.slice(1).split(".")[0] : await readStdin();
  if (!viewKey) throw new Error("no view key: pipe it on stdin (it is the part after # in the dashboard link)");
  const out: SignedEvent[] = [];
  for (;;) {
    const r = await fetch(`${u.origin}/api/g/${m[1]}/events?after=${out.length}`, { headers: { "x-view-key": viewKey } });
    if (!r.ok) throw new Error(`the server answered ${r.status}`);
    const page = (await r.json()) as { events: SignedEvent[]; more?: boolean };
    out.push(...page.events);
    if (!page.more || page.events.length === 0) return out;
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const expectAt = args.indexOf("--expect");
  const expect = expectAt >= 0 ? args[expectAt + 1] : undefined;
  const src = args.find((a, i) => !a.startsWith("--") && (expectAt < 0 || i !== expectAt + 1));
  if (!src) {
    console.error("usage: node scripts/verify.ts <record.json | https://host/g/<group>> [--expect \"#47 · K7Q2-M9XA\"]");
    return 2;
  }
  const events = /^https?:\/\//.test(src) ? await fetchAll(src) : eventsFrom(JSON.parse(readFileSync(src, "utf8")));
  if (events.length === 0) {
    console.error("no events");
    return 1;
  }
  let state: State | null = null;
  const prints = new Map<number, string>();
  for (const e of events) {
    try {
      state = await applyEvent(state, e);
    } catch (err) {
      console.error(`FAILED at event #${(e as { seq?: number }).seq}: ${(err as Error).message}`);
      console.error(`the ${state ? state.head.seq : 0} events before it verify`);
      return 1;
    }
    prints.set(state.head.seq, fingerprint(state.head.seq, state.head.hash));
  }
  const s = state as State;
  console.log(`OK  ${events.length} events · chain and every signature verify`);
  console.log(`group "${s.name}" · origin ${s.origin} · ${s.members.length} members · ${s.entries.length} entries`);
  console.log(`fingerprint ${fingerprint(s.head.seq, s.head.hash)}`);
  if (expect) {
    const m = /^#(\d+)/.exec(expect.trim());
    const got = m ? prints.get(Number(m[1])) : undefined;
    const norm = (x: string) => x.replace(/\s+/g, " ").trim().toUpperCase();
    if (!got || norm(got) !== norm(expect)) {
      console.error(`MISMATCH: you noted ${expect}, this record has ${got ?? "no such entry number"}`);
      console.error("the history you saw earlier is not the history in this record");
      return 1;
    }
    console.log(`matches the fingerprint you noted: ${expect}`);
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(String((err as Error).message ?? err));
    process.exit(1);
  },
);
