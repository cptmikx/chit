// Ticking off History: a private reading mark, like ticking the lines of a paper bill. It lives on this phone only
// (localStorage, TICK_KEY + group), costs nothing (no passkey, no network), is never written to the group and never
// changes a balance. Everything here is pure (no DOM, no storage): the dashboard keeps the state, draws it, saves it.
//
// History is sorted by each row's own date, not by when it was logged, so "ticked up to here" can't be one number: a
// backdated entry logged today sits among old rows. The state is a high-water seq plus a few exceptions:
//
//   ticked(seq) = seq <= upTo ? !holes.has(seq) : extra.has(seq)
//
// and `head`, the record this state was last brought up to date with (reconcile): what happened after it is news. A
// ticked row that someone else then voids or replaces comes back un-ticked (what changed is what the person needs to
// see); a row the person signed with their own passkey counts as ticked (what their assistant logged does not:
// assistants mishear).

/** localStorage key prefix, per group */
export const TICK_KEY = "chit:tick:";
/** More exceptions than this and the state keeps only its longest ticked stretch (it only ever un-ticks). */
export const MAX_EXCEPTIONS = 400;

export interface Ticks {
  /** every History row with seq <= upTo is ticked, except `holes` */
  upTo: number;
  /** rows at or below upTo that are not ticked (ascending) */
  holes: number[];
  /** rows above upTo that are ticked (ascending) */
  extra: number[];
  /** the record (head seq) this state was last brought up to date with */
  head: number;
}

/** A History row (an expense, payment, cash source or note) as the tick logic sees it. */
export interface TickRow {
  seq: number;
  /** who logged it (member id) */
  actor: string;
  /** signed with that member's passkey (on the page), not through a connector link */
  passkey: boolean;
  /** what voided or replaced it, if anything: that event's seq, who, and whether their passkey signed it */
  change?: { seq: number; actor: string; passkey: boolean } | null;
}

const isSeq = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const asc = (s: Iterable<number>): number[] => [...new Set(s)].sort((a, b) => a - b);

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
export function startTicks(o: { seen: number | null; sealed: number | null; head: number }): Ticks {
  const known = [o.seen, o.sealed].filter((n): n is number => isSeq(n));
  const base = known.length ? Math.min(Math.max(...known), o.head) : o.head;
  return { upTo: base, holes: [], extra: [], head: base };
}

/** A fast "is this row ticked?" for one state. */
export function ticker(t: Ticks): (seq: number) => boolean {
  const holes = new Set(t.holes);
  const extra = new Set(t.extra);
  return (seq) => (seq <= t.upTo ? !holes.has(seq) : extra.has(seq));
}

/** Tick `on` and un-tick `off` (rows by seq), nothing else. */
export function withTicks(t: Ticks, on: Iterable<number>, off: Iterable<number> = []): Ticks {
  const holes = new Set(t.holes);
  const extra = new Set(t.extra);
  for (const s of on) {
    if (s <= t.upTo) holes.delete(s);
    else extra.add(s);
  }
  for (const s of off) {
    if (s <= t.upTo) holes.add(s);
    else extra.delete(s);
  }
  return { upTo: t.upTo, head: t.head, holes: asc(holes), extra: asc(extra) };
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
 * The same ticks, stored small: the high-water mark that leaves the fewest exceptions (rows <= t.head, all known to
 * the caller). Too many exceptions all the same: the longest ticked stretch from the first row, and nothing else,
 * which can only un-tick (never mark something as seen that was not).
 */
export function compact(t: Ticks, rowSeqs: Iterable<number>): Ticks {
  const rows = asc(rowSeqs).filter((s) => s > 0 && s <= t.head);
  const is = ticker(t);
  const ticked = rows.map(is);
  const tickedTotal = ticked.filter(Boolean).length;
  // cost(u) = un-ticked rows <= u (holes) + ticked rows > u (extra); u = 0 first, then each row, then the head
  let best = 0;
  let bestCost = tickedTotal;
  let holes = 0;
  let below = 0;
  for (let i = 0; i < rows.length; i++) {
    if (ticked[i]) below++;
    else holes++;
    const cost = holes + (tickedTotal - below);
    if (cost <= bestCost) {
      bestCost = cost;
      best = rows[i]!;
    }
  }
  // past the last row the cost stays the same: the head itself (rows logged later are above it, so un-ticked)
  if (holes <= bestCost) best = t.head;
  const out: Ticks = {
    upTo: best,
    head: t.head,
    holes: rows.filter((s, i) => s <= best && !ticked[i]),
    extra: rows.filter((s, i) => s > best && ticked[i]),
  };
  if (out.holes.length + out.extra.length <= MAX_EXCEPTIONS) return out;
  let upTo = 0;
  for (let i = 0; i < rows.length && ticked[i]; i++) upTo = rows[i]!;
  if (rows.length && ticked.every(Boolean)) upTo = t.head;
  return { upTo, head: t.head, holes: [], extra: [] };
}

/**
 * Bring the state up to the record at `head`: a row signed with `me`'s own passkey since the last time is ticked; a
 * ticked row voided or replaced since then by anything but `me`'s own passkey (someone else, or `me`'s assistant)
 * comes back un-ticked. A page behind the state (another tab saw more): left as it is. Returns `t` itself when nothing
 * changed.
 */
export function reconcile(t: Ticks, rows: TickRow[], me: string | null, head: number): Ticks {
  if (head <= t.head) return t;
  const mine = (x: { actor: string; passkey: boolean }) => me !== null && x.actor === me && x.passkey;
  const is = ticker(t);
  const on = rows.filter((r) => r.seq > t.head && r.seq <= head && mine(r)).map((r) => r.seq);
  const onSet = new Set(on);
  const off = rows
    .filter((r) => r.change && r.change.seq > t.head && r.change.seq <= head && !mine(r.change) && (is(r.seq) || onSet.has(r.seq)))
    .map((r) => r.seq);
  const next = withTicks(withTicks({ ...t, head }, on), [], off);
  return compact(next, rows.map((r) => r.seq));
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
