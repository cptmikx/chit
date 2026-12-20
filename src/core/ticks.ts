// The state behind History's ticks (web/ticks.ts, where what it means is told): shared by the page and the server, which
// keeps it for a person's devices (src/server/ticks.ts). Pure.

/** More exceptions than this (a record of 10,000 rows, every other one ticked) and the oldest un-ticked rows count as
 * seen: what is ticked is never given up. */
export const MAX_EXCEPTIONS = 5_000;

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

export const asc = (s: Iterable<number>): number[] => [...new Set(s)].sort((a, b) => a - b);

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
 * The same ticks, stored small: the high-water mark that leaves the fewest exceptions (rows <= t.head, all known to
 * the caller). Too many exceptions all the same: the newest un-ticked rows stay news, the oldest ones count as seen.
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
  return { upTo: t.head, head: t.head, holes: rows.filter((_, i) => !ticked[i]).slice(-MAX_EXCEPTIONS), extra: [] };
}

/** Rows for the server, small: each alone, or [from, to] for a stretch with no gap. */
export function spans(seqs: Iterable<number>): Array<number | [number, number]> {
  const out: Array<number | [number, number]> = [];
  let from = 0;
  let to = 0;
  const close = () => {
    if (from) out.push(from === to ? from : [from, to]);
  };
  for (const s of asc(seqs)) {
    if (from && s === to + 1) {
      to = s;
      continue;
    }
    close();
    from = to = s;
  }
  close();
  return out;
}
