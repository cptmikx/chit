// Independent check of a Chit ledger: the hash chain from the first event, and every signature.
// It trusts nothing the server says: it only needs the events themselves and this repo's code.
//
//   node scripts/verify.ts record.json                      a record downloaded from the dashboard, or chit_record output
//   node scripts/verify.ts https://host/g/<group>           the live group; reads the view key from stdin
//   node scripts/verify.ts <file-or-url> --expect "#47 · K7Q2-M9XA"    also check a fingerprint you noted earlier
//
// Exit 0: every event verifies. Exit 1: it names the first event that does not, or says why the record is not whole.
//
// What it proves: these events were signed by these keys, and nothing between the first and the last was changed,
// removed or reordered. What it can't see alone: events after the last one here (an older or cut-off record verifies
// too). For that, compare the fingerprint with another phone's, or pass one you noted with --expect.
import { readFileSync } from "node:fs";
import { applyEvent, ledgerFingerprint } from "../src/core/chain.ts";
import type { SignedEvent, State } from "../src/core/types.ts";

const fingerprint = ledgerFingerprint;

/** The events, and the last one the source says there is (when it says). */
interface Source {
  events: SignedEvent[];
  head?: { seq: number; hash: string };
}

function headOf(v: unknown): Source["head"] {
  const h = v as { seq?: unknown; hash?: unknown } | null | undefined;
  return h && typeof h.seq === "number" && typeof h.hash === "string" ? { seq: h.seq, hash: h.hash } : undefined;
}

function eventsFrom(parsed: unknown): Source {
  if (Array.isArray(parsed)) return { events: parsed as SignedEvent[] };
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { events?: unknown }).events)) {
    const p = parsed as { events: SignedEvent[]; more?: unknown; head?: unknown; record_head?: unknown };
    if (p.more === true) {
      throw new Error("NOT THE WHOLE RECORD: this is one page of it (more: true). Get the other pages (chit_record with after_seq), or download the record on the dashboard.");
    }
    const head = headOf(p.head) ?? headOf(p.record_head);
    return { events: p.events, ...(head ? { head } : {}) };
  }
  throw new Error("expected a JSON array of events, or an object with an `events` array");
}

async function readStdin(): Promise<string> {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s.trim();
}

async function fetchAll(url: string): Promise<Source> {
  const u = new URL(url);
  const m = /^\/g\/([A-Za-z0-9_-]+)\/?$/.exec(u.pathname);
  if (!m) throw new Error("the URL must look like https://host/g/<group>");
  const viewKey = u.hash.length > 1 ? u.hash.slice(1).split(".")[0] : await readStdin();
  if (!viewKey) throw new Error("no view key: pipe it on stdin (it is the part after # in the dashboard link)");
  const out: SignedEvent[] = [];
  for (;;) {
    const r = await fetch(`${u.origin}/api/g/${m[1]}/events?after=${out.length}`, { headers: { "x-view-key": viewKey }, redirect: "error" });
    if (!r.ok) throw new Error(`the server answered ${r.status}`);
    const page = (await r.json()) as { events: SignedEvent[]; more?: boolean; head?: unknown };
    out.push(...page.events);
    if (page.more && page.events.length > 0) continue;
    const head = headOf(page.head);
    return { events: out, ...(head ? { head } : {}) };
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const expectAt = args.indexOf("--expect");
  const expect = expectAt >= 0 ? args[expectAt + 1] : undefined;
  const src = args.find((a, i) => !a.startsWith("--") && (expectAt < 0 || i !== expectAt + 1));
  if (!src || (expectAt >= 0 && !expect)) {
    console.error("usage: node scripts/verify.ts <record.json | https://host/g/<group>> [--expect \"#47 · K7Q2-M9XA\"]");
    return 2;
  }
  const { events, head } = /^https?:\/\//.test(src) ? await fetchAll(src) : eventsFrom(JSON.parse(readFileSync(src, "utf8")));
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
  if (head && (head.seq !== s.head.seq || head.hash !== s.head.hash)) {
    console.error(`NOT THE WHOLE RECORD: it says its last event is #${head.seq}, the events here end at #${s.head.seq}${head.seq === s.head.seq ? " with another hash" : ""}`);
    return 1;
  }
  console.log(`OK  ${events.length} events · chain and every signature verify`);
  console.log(`group "${s.name}" · origin ${s.origin} · ${s.members.length} members · ${s.entries.length} entries`);
  console.log(`fingerprint ${fingerprint(s.head.seq, s.head.hash)}`);
  if (!expect) {
    console.log("newer events would not show here: compare this fingerprint with another phone's, or pass one you noted with --expect");
    return 0;
  }
  const m = /^#(\d+)/.exec(expect.trim());
  const got = m ? prints.get(Number(m[1])) : undefined;
  const norm = (x: string) => x.replace(/\s+/g, " ").trim().toUpperCase();
  if (!got || norm(got) !== norm(expect)) {
    console.error(`MISMATCH: you noted ${expect}, this record has ${got ?? "no such entry number"}`);
    console.error("the history you saw earlier is not the history in this record");
    return 1;
  }
  console.log(`matches the fingerprint you noted: ${expect}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(String((err as Error).message ?? err));
    process.exit(1);
  },
);
