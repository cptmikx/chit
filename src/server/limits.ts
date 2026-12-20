/** Server limits in one place. */

/** Largest request body accepted on the REST routes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** Largest request body on the MCP route: a chit_import of 500 entries can pass 64 KB. */
export const MCP_MAX_BODY_BYTES = 512 * 1024;

/** Entries in one chit_import. */
export const MAX_IMPORT_ENTRIES = 500;

/** Confirmed chit_import calls per group and member per rolling hour (imports are not counted in WRITES_PER_HOUR). */
export const IMPORTS_PER_HOUR = 3;

/** Corrections in one chit_amend. */
export const MAX_AMEND_CHANGES = 100;

/** Confirmed chit_amend calls per group and member per rolling hour (each also counts as one write). */
export const AMENDS_PER_HOUR = 5;

/** chit_import and chit_amend calls per group and member per rolling hour, previews included: each one builds and signs
 * every entry, whether it is written or not. */
export const BATCH_CALLS_PER_HOUR = 40;

/** A request's whole body must arrive within this (a trickled body would otherwise hold a connection). */
export const BODY_DEADLINE_MS = 60_000;

/** Signed writes per group and member per rolling hour, over MCP, all their connector links together (someone busy in
 * one group can still write in another). */
export const WRITES_PER_HOUR = 120;

/** Accepted dashboard-signed (passkey) writes per group and actor per rolling hour, over REST. */
export const REST_WRITES_PER_HOUR = 60;

/** Connector links of one member that work at the same time in one group: revoke one to make an eleventh. */
export const LIVE_LINKS_PER_MEMBER = 10;

/**
 * How large one group's record may grow, as stored (canonical JSON, in bytes). 50,000 ordinary entries are about 30 MB,
 * so the count (MAX_EVENTS) comes first for those. Past it the record stays readable and takes no new entries.
 */
export const MAX_GROUP_BYTES = 32 * 1024 * 1024;

/** Places kept free below MAX_EVENTS for revoking a link, removing a member and closing a tab. */
export const SPARE_EVENTS = 100;

/** The part of a group's entries and of its bytes that one member may fill: nobody can use up the room of the others. */
export const MEMBER_SHARE = 0.5;

/**
 * Folded records kept in memory, counted as their stored JSON (the state takes about 1.3 times that). The least
 * recently used ones go first and are folded again when asked for. Fits a 256 MB machine.
 */
export const STATE_CACHE_BYTES = 48 * 1024 * 1024;

/** A record larger than this is not folded at all: the page still reads it, the connector says it is too large. */
export const MAX_FOLD_BYTES = 64 * 1024 * 1024;

/** Groups created per rolling hour, on the whole server. */
export const GROUPS_PER_HOUR = 20;

/** Tabs people start themselves (MEMBER_TABS): per person (passkey) in a rolling 24 hours, per person ever, and on the
 * whole server in a rolling 24 hours. Stored in SQLite (tab_starts), checked in the creation's own transaction, so they
 * hold across concurrent requests and restarts. A start at time t counts until t + 24 h, exclusive. */
export const TAB_CAPS = { perPerson: 3, total: 30, server: 50, windowMs: 86_400_000 } as const;

/** Groups people start themselves (MEMBER_GROUPS), counted the same way as TAB_CAPS but apart from them (group_starts).
 * Each one also counts as one of the GROUPS_PER_HOUR new groups the whole server takes. */
export const GROUP_CAPS = { perPerson: 3, total: 20, server: 30, windowMs: 86_400_000 } as const;

/** Random bytes in a create code (192 bits; 32 base64url characters). */
export const CREATE_CODE_BYTES = 24;

/** Longest label on a create code ("for Dana"). */
export const CREATE_CODE_LABEL_MAX = 80;

/** Events in one page of GET /api/g/:g/events, and about how many bytes (always at least one event). */
export const EVENTS_PAGE = 500;
export const EVENTS_PAGE_BYTES = 1024 * 1024;

/** One page of chit_record, and the entries of one chit_history: about this much JSON (always at least one entry). */
export const RECORD_PAGE_BYTES = 256 * 1024;
export const HISTORY_PAGE_BYTES = 256 * 1024;

/** Messages in one MCP request, and about how much they may answer together; they run one after another. */
export const MCP_BATCH = 10;
export const MCP_ANSWER_BYTES = 1024 * 1024;

/** MCP requests of one person working at the same time, and how many more wait their turn (past that: 429). */
export const MCP_AT_ONCE = 4;
export const MCP_WAITING = 20;

/** Answers waiting for slow readers, all together: past this the ones that have waited longest are cut off. */
export const UNREAD_BYTES = 24 * 1024 * 1024;
/** A reader that takes nothing for this long is cut off. */
export const UNREAD_MS = 60_000;

/** A dashboard-signed event (and a genesis) must carry a ts within this of the server's clock. */
export const CLOCK_SKEW_MS = 10 * 60_000;

/** The duplicate guard looks back this far. */
export const DUPLICATE_WINDOW_MS = 10 * 60_000;

/** A slot of a WriteLimiter: when it was taken. */
export interface Slot {
  at: number;
}

/** A rolling one-hour cap on writes, per key: group + member, or one key for new groups. */
export class WriteLimiter {
  private readonly stamps = new Map<string, Slot[]>();
  private readonly perHour: number;
  private readonly clock: () => number;

  constructor(perHour: number = WRITES_PER_HOUR, clock: () => number = Date.now) {
    this.perHour = perHour;
    this.clock = clock;
  }

  get limit(): number {
    return this.perHour;
  }

  /** Whether `key` has a slot left this hour (takes nothing). */
  available(key: string): boolean {
    const cutoff = this.clock() - 3_600_000;
    return (this.stamps.get(key) ?? []).filter((t) => t.at > cutoff).length < this.perHour;
  }

  /** Takes one slot for `key`; null when the hour's slots are used up. */
  take(key: string): Slot | null {
    const now = this.clock();
    const cutoff = now - 3_600_000;
    const list = (this.stamps.get(key) ?? []).filter((t) => t.at > cutoff);
    const slot = list.length < this.perHour ? { at: now } : null;
    if (slot) list.push(slot);
    this.stamps.set(key, list);
    if (this.stamps.size > 10_000) this.prune(cutoff);
    return slot;
  }

  /** Gives back this very slot (the write it was taken for did not happen). */
  refund(key: string, slot: Slot): void {
    const list = this.stamps.get(key);
    const i = list?.indexOf(slot) ?? -1;
    if (i >= 0) list!.splice(i, 1);
  }

  /** Takes a slot, runs `fn`, and gives the slot back if `fn` throws: only writes that happen count. */
  async counted<T>(key: string, refused: () => Error, fn: () => Promise<T>): Promise<T> {
    const slot = this.take(key);
    if (!slot) throw refused();
    try {
      return await fn();
    } catch (error) {
      this.refund(key, slot);
      throw error;
    }
  }

  /**
   * Runs `fn(admit)`: `admit` takes the slot and belongs right before the write, after every check, so a request that
   * is refused never holds one. The hour being full already and `admit` finding it full both throw `refused()`.
   */
  async admitted<T>(key: string, refused: () => Error, fn: (admit: () => void) => Promise<T>): Promise<T> {
    if (!this.available(key)) throw refused();
    let slot: Slot | null = null;
    try {
      return await fn(() => {
        slot = this.take(key);
        if (!slot) throw refused();
      });
    } catch (error) {
      if (slot) this.refund(key, slot);
      throw error;
    }
  }

  private prune(cutoff: number): void {
    for (const [key, list] of this.stamps) {
      if (!list.some((t) => t.at > cutoff)) this.stamps.delete(key);
    }
  }
}

/** At most `n` at a time per key; up to `line` more wait in order, and one past that gets `refused()`. */
export class Lanes {
  private readonly lanes = new Map<string, { busy: number; waiting: Array<() => void> }>();
  private readonly n: number;
  private readonly line: number;

  constructor(n: number, line = Number.POSITIVE_INFINITY) {
    this.n = n;
    this.line = line;
  }

  async run<T>(key: string, fn: () => Promise<T>, refused: () => Error = () => new Error("too many waiting")): Promise<T> {
    const lane = this.lanes.get(key) ?? { busy: 0, waiting: [] };
    if (lane.busy >= this.n && lane.waiting.length >= this.line) throw refused();
    this.lanes.set(key, lane);
    // a place given up goes straight to the next in line, so `busy` stays as it is
    if (lane.busy >= this.n) await new Promise<void>((resolve) => lane.waiting.push(resolve));
    else lane.busy++;
    try {
      return await fn();
    } finally {
      const next = lane.waiting.shift();
      if (next) next();
      else if (--lane.busy === 0) this.lanes.delete(key);
    }
  }
}
