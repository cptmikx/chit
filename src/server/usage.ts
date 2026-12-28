/**
 * Usage counts (STATS_KEY): how much this server is used, never by whom. GET /api/stats and the page /stats read them.
 *
 * - Page opens are the one thing counted on purpose: one integer per UTC day and kind (`stat_days`, store.ts), nothing
 *   else. No IP, no user agent, no device, no group id, no member, no key, no time of day. Kinds: `opens` (a group's or a
 *   tab's page opened, all of them together), `showcase_opens` (the groups STATS_SHOWCASE names, together) and
 *   `showcase_new` (those, opened on a device that had no copy of the group yet).
 * - A page open is the page's own first read of the record, which says so (`x-chit-open: new` or `seen`,
 *   web/groupdata.ts). The page's later pulls, the start page's look at each group, the create and join pages, and a
 *   wrong view key count nothing.
 * - Landing page visits (STATS_LANDING, kind `landing`): the public page (pitch/index.html) sends one empty
 *   POST /api/landing when it opens, and that day's number goes up by one. Nothing about the visit is read but its
 *   Origin (which site the page is on), and nothing is kept but the number. Anyone can send one, so it is only a rough
 *   number, and at most LANDING_PER_MINUTE a minute count.
 * - Counted in memory and written at most once a minute and at a stop, so a page open never waits on the disk. A write
 *   that fails is logged once and tried again with the next; what waits is in every answer meanwhile.
 * - Everything else is worked out when read, from what the server stores anyway (Store.usageByDay): records started per
 *   day and how, joins and entries per day, and the totals. Kept in memory for five minutes.
 */
import type { LogLine } from "./http.ts";
import type { Store } from "./store.ts";

export type OpenKind = "opens" | "showcase_opens" | "showcase_new" | "landing";
const KINDS = new Set<string>(["opens", "showcase_opens", "showcase_new", "landing"]);

/** Landing page visits counted in one minute, all of them together; more are answered and not counted. */
export const LANDING_PER_MINUTE = 120;

/** Days in the answer, today (UTC) included. */
export const STATS_DAYS = 30;
/** Try to write waiting counts this often. */
const FLUSH_MS = 60_000;
const CACHE_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const GROUP_ID = /^[A-Za-z0-9_-]{16,32}$/;

/** One UTC day. Records started: with the create key (`by_key`), a create code (`by_code`), by a person in a group
 * here with their own passkey (`by_member`, MEMBER_GROUPS), and tabs, however they were started. */
export interface UsageDay {
  day: string;
  opens: number;
  showcase_opens: number;
  showcase_new: number;
  /** the landing page opened (STATS_LANDING) */
  landing: number;
  by_key: number;
  by_code: number;
  by_member: number;
  tabs: number;
  joins: number;
  entries: number;
}

export interface UsageReport {
  /** the last STATS_DAYS days, oldest first, every one there (zeros when nothing happened) */
  days: UsageDay[];
  /** members: people who joined, counted once in each group or tab they joined (removed ones too) */
  totals: { groups: number; tabs: number; members: number; entries: number };
  /** how many groups STATS_SHOWCASE names (never which) */
  showcase: number;
  /** whether landing page visits are counted (STATS_LANDING) */
  landing: boolean;
}

/** The UTC day of an instant. */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** STATS_KEY, STATS_SHOWCASE and STATS_LANDING as set; undefined when the key is unset (nothing is counted). Throws on a key that is
 * short or is the create key (a key that only reads counts must open nothing else), and on a showcase entry that is
 * not a group id, or a landing page that is not a web address (only its origin is kept: what a browser sends). */
export function statsSettings(
  key: string | undefined,
  showcase: string | undefined,
  createKey?: string,
  landing?: string,
): { key: string; showcase: string[]; landing?: string } | undefined {
  const k = key?.trim();
  if (!k) return undefined;
  if (k.length < 32) throw new Error("STATS_KEY must be at least 32 characters (openssl rand -hex 32)");
  if (createKey !== undefined && k === createKey.trim()) throw new Error("STATS_KEY must not be the CREATE_KEY: make one of its own");
  const ids = (showcase ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const id of ids) if (!GROUP_ID.test(id)) throw new Error("STATS_SHOWCASE: each entry must be a group id (the part after /g/ in its link)");
  const page = landing?.trim();
  if (!page) return { key: k, showcase: [...new Set(ids)] };
  const url = URL.canParse(page) ? new URL(page) : null;
  if (url?.protocol !== "https:" && url?.protocol !== "http:") throw new Error("STATS_LANDING must be the landing page's web address (https://you.github.io)");
  return { key: k, showcase: [...new Set(ids)], landing: url.origin };
}

export class Usage {
  private readonly store: Store;
  private readonly showcase: ReadonlySet<string>;
  private readonly landing: boolean;
  /** the minute landing page visits were last counted in, and how many so far */
  private minute = { at: -1, n: 0 };
  private readonly now: () => number;
  private readonly log: (line: LogLine) => void;
  /** "<day> <kind>" -> how many, not written yet */
  private readonly waiting = new Map<string, number>();
  private readonly timer: ReturnType<typeof setInterval>;
  private warned = false;
  private cached?: { at: number; today: string; report: UsageReport };

  constructor(o: { store: Store; showcase?: Iterable<string>; landing?: boolean; now?: () => number; log?: (line: LogLine) => void; flushMs?: number }) {
    this.store = o.store;
    this.showcase = new Set(o.showcase ?? []);
    this.landing = o.landing === true;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.timer = setInterval(() => this.flush(), o.flushMs ?? FLUSH_MS);
    this.timer.unref();
  }

  /** A group's or a tab's page opened (`fresh`: on a device that had no copy of it). Memory only; never throws. */
  opened(group: string, fresh: boolean): void {
    try {
      const day = dayOf(this.now());
      this.add(day, "opens");
      if (!this.showcase.has(group)) return;
      this.add(day, "showcase_opens");
      if (fresh) this.add(day, "showcase_new");
    } catch (error) {
      this.warn(error);
    }
  }

  /** The landing page opened. Memory only, at most LANDING_PER_MINUTE a minute; never throws. */
  landed(): void {
    try {
      const now = this.now();
      const at = Math.floor(now / 60_000);
      if (this.minute.at !== at) this.minute = { at, n: 0 };
      if (this.minute.n >= LANDING_PER_MINUTE) return;
      this.minute.n++;
      this.add(dayOf(now), "landing");
    } catch (error) {
      this.warn(error);
    }
  }

  private add(day: string, kind: OpenKind): void {
    const k = `${day} ${kind}`;
    this.waiting.set(k, (this.waiting.get(k) ?? 0) + 1);
  }

  /** Writes what waits, in one transaction. A write that fails keeps it all waiting, so nothing is lost or counted
   * twice; never throws. */
  flush(): void {
    if (!this.waiting.size) return;
    const rows = [...this.waiting].map(([k, n]) => {
      const [day, kind] = k.split(" ") as [string, string];
      return { day, kind, n };
    });
    try {
      this.store.addStatDays(rows);
      this.waiting.clear();
      this.warned = false;
    } catch (error) {
      this.warn(error);
    }
  }

  /** Once until a write works again: the error's name only, never a path or a message that may hold one. */
  private warn(error: unknown): void {
    if (this.warned) return;
    this.warned = true;
    const name = error instanceof Error ? error.name : "unknown";
    this.log({ route: "stats", msg: "a usage count could not be written; it is kept and tried again", error: name });
  }

  /** The last STATS_DAYS days and the totals. Never a group id, a name, a member, an amount or a label. */
  report(): UsageReport {
    const now = this.now();
    const today = dayOf(now);
    // usageByDay scans every event. Reuse the counts for five minutes, or until the UTC day changes.
    // Add live opens to a fresh copy so they never accumulate in the cache.
    if (!this.cached || this.cached.today !== today || now - this.cached.at >= CACHE_MS) {
      this.cached = { at: now, today, report: this.fromRecords(today) };
    }
    const report = structuredClone(this.cached.report);
    const { days } = report;
    const byDay = new Map(days.map((d) => [d.day, d]));
    const opened = (day: string, kind: string, n: number) => {
      const d = byDay.get(day);
      if (d && KINDS.has(kind)) d[kind as OpenKind] += n;
    };
    for (const r of this.store.statDays(days[0]!.day)) opened(r.day, r.kind, r.n);
    for (const [k, n] of this.waiting) {
      const [day, kind] = k.split(" ") as [string, string];
      opened(day, kind, n);
    }
    return report;
  }

  private fromRecords(today: string): UsageReport {
    const start = Date.parse(`${today}T00:00:00.000Z`);
    const days: UsageDay[] = [];
    for (let i = STATS_DAYS - 1; i >= 0; i--) {
      const day = dayOf(start - i * DAY_MS);
      days.push({ day, opens: 0, showcase_opens: 0, showcase_new: 0, landing: 0, by_key: 0, by_code: 0, by_member: 0, tabs: 0, joins: 0, entries: 0 });
    }
    const byDay = new Map(days.map((d) => [d.day, d]));
    const { started, written } = this.store.usageByDay();
    const totals = { groups: 0, tabs: 0, members: 0, entries: 0 };
    const field = { key: "by_key", code: "by_code", member: "by_member", tab: "tabs" } as const;
    for (const r of started) {
      if (r.how === "tab") totals.tabs += r.n;
      else totals.groups += r.n;
      const d = byDay.get(r.day);
      if (d) d[field[r.how]] += r.n;
    }
    // everyone who started a record is in it; everyone else came in by a join
    totals.members = totals.groups + totals.tabs;
    for (const r of written) {
      totals.entries += r.entries;
      totals.members += r.joins;
      const d = byDay.get(r.day);
      if (d) {
        d.entries += r.entries;
        d.joins += r.joins;
      }
    }
    return { days, totals, showcase: this.showcase.size, landing: this.landing };
  }

  /** At a stop: what waits is written now. */
  close(): void {
    clearInterval(this.timer);
    this.flush();
  }
}
