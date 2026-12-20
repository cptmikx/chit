// scripts/verify.ts, run as a person runs it: it must never say OK to a record it did not see whole, as far as the
// record itself says so (a page of chit_record, a list cut before the head it names).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ledgerFingerprint } from "../src/core/chain.ts";
import { makeGroup, type GroupBuilder } from "./helpers.ts";

const SCRIPT = new URL("../scripts/verify.ts", import.meta.url).pathname;
let dir = "";
let g: GroupBuilder;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "chit-verify-"));
  g = await makeGroup({ name: "Test trip", adminName: "Ana" });
  await g.invite("Ben");
  await g.invite("Cy");
});
after(() => rmSync(dir, { recursive: true, force: true }));

function verify(record: unknown, ...args: string[]): { code: number | null; out: string } {
  const file = join(dir, "record.json");
  writeFileSync(file, JSON.stringify(record));
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, file, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

test("verify: the dashboard's download, a bare list and a whole chit_record answer pass", () => {
  const head = { seq: g.state.head.seq, hash: g.state.head.hash };
  for (const record of [{ group: g.group, events: g.events }, g.events, { events: g.events, more: false, head }]) {
    const r = verify(record);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^OK {2}3 events/);
  }
});

test("verify: one page of a record, or a list that ends before the head it names, is refused", () => {
  const head = { seq: g.state.head.seq, hash: g.state.head.hash };
  const cut = g.events.slice(0, 2);
  for (const record of [{ events: cut, more: true, head }, { events: cut, more: false, head }, { events: cut, record_head: head }]) {
    const r = verify(record);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /NOT THE WHOLE RECORD/);
    assert.doesNotMatch(r.out, /^OK/m);
  }
});

test("verify: a cut record that names no head passes with a warning, and --expect catches it", () => {
  const cut = { events: g.events.slice(0, 2) };
  const r = verify(cut);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /newer events would not show here/);
  const code = ledgerFingerprint(g.state.head.seq, g.state.head.hash);
  assert.equal(verify(cut, "--expect", code).code, 1);
  assert.equal(verify({ events: g.events }, "--expect", code).code, 0);
});

test("verify: a changed event fails at that event", () => {
  const events = structuredClone(g.events) as unknown as Array<{ body: { name: string } }>;
  events[1]!.body.name = "Dana";
  const r = verify({ events });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /FAILED at event #2/);
});
