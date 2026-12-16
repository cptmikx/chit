/** Server limits in one place. */

/** Largest request body accepted on the REST routes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** Largest request body on the MCP route: a chit_import of 500 entries can pass 64 KB. */
export const MCP_MAX_BODY_BYTES = 512 * 1024;

/** Entries in one chit_import. */
export const MAX_IMPORT_ENTRIES = 500;

/** Confirmed chit_import calls per group and session key per rolling hour (imports are not counted in WRITES_PER_HOUR). */
export const IMPORTS_PER_HOUR = 3;

/** Corrections in one chit_amend. */
export const MAX_AMEND_CHANGES = 100;

/** Confirmed chit_amend calls per group and session key per rolling hour (each also counts as one write). */
export const AMENDS_PER_HOUR = 5;

/** A request's whole body must arrive within this (a trickled body would otherwise hold a connection). */
export const BODY_DEADLINE_MS = 60_000;

/** Signed writes per group and session key per rolling hour, over MCP (a link busy in one group can still write in another). */
export const WRITES_PER_HOUR = 120;

/** Accepted dashboard-signed (passkey) writes per group and actor per rolling hour, over REST. */
export const REST_WRITES_PER_HOUR = 60;

/** Groups created per rolling hour, on the whole server. */
export const GROUPS_PER_HOUR = 20;

/** Tabs people start themselves (MEMBER_TABS): per person (passkey) in a rolling 24 hours, per person ever, and on the
 * whole server in a rolling 24 hours. Stored in SQLite (tab_starts), checked in the creation's own transaction, so they
 * hold across concurrent requests and restarts. A start at time t counts until t + 24 h, exclusive. */
export const TAB_CAPS = { perPerson: 3, total: 30, server: 50, windowMs: 86_400_000 } as const;

/** Random bytes in a create code (192 bits; 32 base64url characters). */
export const CREATE_CODE_BYTES = 24;

/** Longest label on a create code ("for Dana"). */
export const CREATE_CODE_LABEL_MAX = 80;

/** Events in one page of GET /api/g/:g/events. */
export const EVENTS_PAGE = 500;

/** A dashboard-signed event (and a genesis) must carry a ts within this of the server's clock. */
export const CLOCK_SKEW_MS = 10 * 60_000;

/** The duplicate guard looks back this far. */
export const DUPLICATE_WINDOW_MS = 10 * 60_000;

/** A rolling one-hour cap on writes, per key: group + session key on MCP, group + actor on REST, one key for new groups. */
export class WriteLimiter {
  private readonly stamps = new Map<string, number[]>();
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
    return (this.stamps.get(key) ?? []).filter((t) => t > cutoff).length < this.perHour;
  }

  /** Takes one slot for `key`; false when the hour's slots are used up. */
  take(key: string): boolean {
    const now = this.clock();
    const cutoff = now - 3_600_000;
    const list = (this.stamps.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length >= this.perHour) {
      this.stamps.set(key, list);
      return false;
    }
    list.push(now);
    this.stamps.set(key, list);
    if (this.stamps.size > 10_000) this.prune(cutoff);
    return true;
  }

  /** Gives back the last slot taken for `key` (the write it was taken for did not happen). */
  refund(key: string): void {
    const list = this.stamps.get(key);
    if (list?.length) list.pop();
  }

  /** Takes a slot, runs `fn`, and gives the slot back if `fn` throws: only writes that happen count. */
  async counted<T>(key: string, refused: () => Error, fn: () => Promise<T>): Promise<T> {
    if (!this.take(key)) throw refused();
    try {
      return await fn();
    } catch (error) {
      this.refund(key);
      throw error;
    }
  }

  private prune(cutoff: number): void {
    for (const [key, list] of this.stamps) {
      if (!list.some((t) => t > cutoff)) this.stamps.delete(key);
    }
  }
}
