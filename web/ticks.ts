// Ticking off History: a private reading mark, like ticking the lines of a paper bill. It lives on this phone only
// (localStorage, TICK_KEY + group), costs nothing (no passkey, no network), is never written to the group and never
// changes a balance. Everything here is pure (no DOM, no storage): the dashboard keeps the state, draws it, saves it.
//
// History is sorted by each row's own date, not by when it was logged, so "ticked up to here" can't be one number: a
// backdated entry logged today sits among old rows. The state is a high-water seq plus a few exceptions:
//
//   ticked(seq) = seq <= upTo ? !holes.has(seq) : extra.has(seq)
//
// and `head`, the record this state was last brought up to date with (reconcile): rows logged after it are news. A row
// the person signed with their own passkey counts as ticked (what their assistant logged does not: assistants mishear).
// Ticked is for good: only the person's own Undo un-ticks a row. One that someone voids later stays ticked (it says
// itself that it was voided); a correction is a new row, so it is news by itself.

import { MAX_EXCEPTIONS, asc, compact, ticker, withTicks, type Ticks } from "../src/core/ticks.ts";

export { MAX_EXCEPTIONS, compact, spans, ticker, withTicks, type Ticks } from "../src/core/ticks.ts";

/** localStorage key prefix, per group */
export const TICK_KEY = "chit:tick:";
/** and what the ticks were last agreed as with the server (TICK_SYNC) */
export const TICK_SYNC_KEY = "chit:tick-sync:";
/** and each Undo the server hasn't counted yet, under a key of its own (+ group + ":" + its id; web/store.ts) */
export const TICK_UNDO_KEY = "chit:tick-undo:";

/** A History row (an expense, payment, cash source or note) as the tick logic sees it. */
export interface TickRow {
  seq: number;
  /** who logged it (member id) */
  actor: string;
  /** signed with that member's passkey (on the page), not through a connector link */
  passkey: boolean;
}

const isSeq = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** The stored text back into a state; null when missing or unreadable (the caller starts afresh). */
export function parseTicks(raw: string | null | undefined): Ticks | null {
  if (typeof raw !== "string") return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.v !== 1 || !isSeq(o.upTo) || !isSeq(o.head) || o.upTo > o.head) return null;
  const list = (x: unknown): number[] | null =>
    Array.isArray(x) && x.length <= MAX_EXCEPTIONS && x.every((n) => isSeq(n) && n > 0) ? asc(x as number[]) : null;
  const holes = list(o.holes);
  const extra = list(o.extra);
  if (!holes || !extra) return null;
  const upTo = o.upTo;
  const head = o.head;
  return { upTo, head, holes: holes.filter((s) => s <= upTo), extra: extra.filter((s) => s > upTo && s <= head) };
}

export function ticksText(t: Ticks): string {
  return JSON.stringify({ v: 1, upTo: t.upTo, holes: t.holes, extra: t.extra, head: t.head });
}

/**
 * A phone with no tick state yet (first run, or the build before ticking): start from what it already knew. The larger
 * of the old "new since you last looked" mark (chit:seen) and the member's own passkey confirmation (confirmed_seq)
 * counts as ticked; a phone with neither starts with everything up to now ticked, so nobody is greeted by a wall of
 * un-ticked rows. `head` stays at that start, so reconcile then treats what came after it as news.
 */
/**
 * Whether the person has ticked in this group (by hand on this device, or on another of theirs and the ticks came down):
 * only then are seen rows grey, and only then is there the Ticks switch. Ticking in one group says nothing about
 * another: a group opened for the first time stays in full colour. A group saved before this was noted per group
 * (no `ticked_by`, `ticks_of` or `ticks_guess`) can't tell a guessed start from ticks made by hand, so it counts as not
 * ticked in: full colour, no switch, until the person ticks something in it. Grey nobody chose is the worse mistake.
 */
export function tickedInGroup(g: { ticked_by?: string; ticks_guess?: boolean; ticks_of?: string } | null | undefined): boolean {
  if (!g) return false;
  if (g.ticked_by !== undefined) return true;
  return g.ticks_of !== undefined && !g.ticks_guess;
}

export function startTicks(o: { seen: number | null; sealed: number | null; head: number }): Ticks {
  const known = [o.seen, o.sealed].filter((n): n is number => isSeq(n));
  const base = known.length ? Math.min(Math.max(...known), o.head) : o.head;
  return { upTo: base, holes: [], extra: [], head: base };
}

/**
 * Undo one tap: un-tick exactly the rows that tap ticked (`seqs`), on the state as it is NOW. Whatever happened since
 * stays: ticks another tab of this browser made, rows that came in and were brought up to date (reconcile). Never
 * put back an old snapshot: it would erase those.
 */
export function undoTicks(now: Ticks, seqs: Iterable<number>): Ticks {
  return withTicks(now, [], seqs);
}

/**
 * Another tab of this browser wrote its ticks (`theirs`) while this page holds `ours`. Theirs win for every row up to
 * the record they knew; a page that saw more of the record (`ours.head` higher) keeps its own say on the rows after
 * that, so a tab behind never wipes what this one ticked. `rowSeqs`: the rows this page knows.
 */
export function adoptTicks(theirs: Ticks, ours: Ticks, rowSeqs: Iterable<number>): Ticks {
  if (theirs.head >= ours.head) return theirs;
  const mine = ticker(ours);
  const later = [...rowSeqs].filter((s) => s > theirs.head && s <= ours.head);
  const t = withTicks({ ...theirs, head: ours.head }, later.filter(mine), later.filter((s) => !mine(s)));
  return compact(t, rowSeqs);
}

/**
 * Bring the state up to the record at `head`: a row signed with `me`'s own passkey since the last time is ticked.
 * Nothing is ever un-ticked here, whatever happened to a row since. A page behind the state (another tab saw more):
 * left as it is. Returns `t` itself when nothing changed.
 */
export function reconcile(t: Ticks, rows: TickRow[], me: string | null, head: number): Ticks {
  if (head <= t.head) return t;
  const on = rows.filter((r) => r.seq > t.head && r.seq <= head && me !== null && r.actor === me && r.passkey).map((r) => r.seq);
  return compact(withTicks({ ...t, head }, on), rows.map((r) => r.seq));
}

/** Everything ticked, up to the record at `head`. */
export function tickAll(t: Ticks, head: number): Ticks {
  const h = Math.max(head, t.head);
  const upTo = Math.max(t.upTo, head);
  return { upTo, head: h, holes: t.holes.filter((s) => s > head && s <= upTo), extra: t.extra.filter((s) => s > upTo) };
}

/**
 * Where "You've seen up to here" goes, over History's units in display order (a unit: one row, or a folded run of
 * imported rows): before unit `at`, chosen so the fewest rows sit on the wrong side of it. A ticked row above the line
 * (one the person signed themselves) costs 1, an un-ticked row below it 2: a single own row among new ones does not
 * split them. Ties keep the line higher. No line is drawn at 0 or at the end. `above` / `below`: un-ticked rows above
 * the line and further down.
 */
export function seenLine(units: Array<{ ticked: number; unticked: number }>): { at: number; above: number; below: number } {
  const total = units.reduce((s, u) => s + u.unticked, 0);
  let at = 0;
  let bestCost = 2 * total;
  let tAbove = 0;
  let uAbove = 0;
  let best = { tAbove: 0, uAbove: 0 };
  for (let p = 1; p <= units.length; p++) {
    tAbove += units[p - 1]!.ticked;
    uAbove += units[p - 1]!.unticked;
    const cost = tAbove + 2 * (total - uAbove);
    if (cost < bestCost) {
      bestCost = cost;
      at = p;
      best = { tAbove, uAbove };
    }
  }
  return { at, above: best.uAbove, below: total - best.uAbove };
}

/**
 * What a tap on the row at display index `k` ticks (indices, rows flattened in display order; `line`: the row index
 * the seen line sits before). Above the line: that row and every un-ticked row under it down to the line ("I've seen
 * until here"). Further down (a backdated entry, or one someone changed): that row and the un-ticked rows right under
 * it, so another one further down still waits for its own look.
 */
export function tickTargets(ticked: boolean[], line: number, k: number): number[] {
  const out: number[] = [];
  if (k < 0 || k >= ticked.length) return out;
  if (k < line) {
    for (let i = k; i < line && i < ticked.length; i++) if (!ticked[i]) out.push(i);
  } else {
    for (let i = k; i < ticked.length && !ticked[i]; i++) out.push(i);
  }
  return out;
}

// ---------------------------------------------------------------- the same ticks on each of the person's devices
// (TICK_SYNC, src/server/ticks.ts). The server keeps one copy per member with a revision; a device sends its ticks on
// top of the revision it last saw. Another device saved first: its ticks are taken (adoptTicks) and this device's own
// changes since it last agreed with the server are made again on top (applyDelta): the rows ticked here since
// (tickDelta), and the rows the person took back with Undo, which the page notes down as such. A row that is merely
// missing here is never sent, or taken, as un-ticked.

/** The rows whose tick differs between `from` and `to` (among `rowSeqs`): what a device changed since `from`. */
export function tickDelta(from: Ticks, to: Ticks, rowSeqs: Iterable<number>): { on: number[]; off: number[] } {
  const a = ticker(from);
  const b = ticker(to);
  const on: number[] = [];
  const off: number[] = [];
  for (const s of asc(rowSeqs)) {
    if (s <= 0) continue;
    if (b(s) && !a(s)) on.push(s);
    else if (!b(s) && a(s)) off.push(s);
  }
  return { on, off };
}

/** `t` with a device's own changes (tickDelta) made again on top. */
export function applyDelta(t: Ticks, d: { on: number[]; off: number[] }): Ticks {
  return d.on.length || d.off.length ? withTicks(t, d.on, d.off) : t;
}

/** Stored small when this page knows every row up to its head (`known`: the record's head here); else as it is. */
function small(t: Ticks, rows: number[], known: number): Ticks {
  return t.head <= known ? compact(t, rows) : t;
}

/** Two devices' ticks that grew apart (a phone and a laptop linking for the first time): a row is ticked when either
 * ticked it. Seen on one device is seen. The copy that saw more of the record is the base; the other adds its ticks
 * only on the rows it saw. `rowSeqs`: the rows this page knows, up to `known` (its record's head). */
export function unionTicks(a: Ticks, b: Ticks, rowSeqs: Iterable<number>, known: number): Ticks {
  const [hi, lo] = a.head >= b.head ? [a, b] : [b, a];
  const all = asc(rowSeqs);
  const isLo = ticker(lo);
  const seenByLo = all.filter((s) => s > 0 && s <= lo.head);
  return small(withTicks(hi, seenByLo.filter(isLo)), all, known);
}

/** The server's copy and this device's (both brought up to the record shown first, see reconcile): the server's when
 * it saw as much of the record, else the server's with this device's say on the rows only it saw; then `mine`, this
 * device's own changes since they last agreed, made again on top. Never compacted past what this page knows. */
export function mergeSynced(server: Ticks, local: Ticks, mine: { on: number[]; off: number[] }, rowSeqs: Iterable<number>, known: number): Ticks {
  const rows = asc(rowSeqs);
  let t = server;
  if (local.head > server.head) {
    const is = ticker(local);
    const later = rows.filter((s) => s > server.head && s <= local.head);
    t = withTicks({ ...server, head: local.head }, later.filter(is), later.filter((s) => !is(s)));
  }
  return small(applyDelta(t, mine), rows, known);
}
