// One group's record on this phone: fetch the events, check every signature and the chain (applyEvent, the same
// fold as foldAll but one event at a time so we can show progress and keep the part that checks out), the fork check
// against the last head this phone saw, this phone's own full copy (IndexedDB), and incremental pulls.
import type { ExpenseBody, SignedEvent, State } from "../src/core/types.ts";
import { applyEvent } from "../src/core/chain.ts";
import { b64, canonical, nameKey, sha256, utf8 } from "../src/core/codec.ts";
import { formatMinor } from "../src/core/money.ts";
import { ApiError, StaleError, getEvents, maybeSaved, type Opening } from "./api.ts";
import { loadCopy, saveCopy, within } from "./localcopy.ts";
import { loadGroup, saveGroup, type GroupStore } from "./store.ts";

export function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    // the code helps with a record that doesn't check out; on an amount just typed it is only noise
    return typeof code === "string" && err.name === "ChainError" && code !== "bad_money" ? `${err.message} (${code})` : err.message;
  }
  return String(err);
}

export interface Folded {
  state: State | null;
  events: SignedEvent[];
  hashes: string[];
  /** the first event that did not check out */
  failure: { seq: number; message: string } | null;
}

/** Apply `more` on top of `base`. Stops at the first bad event; what came before stays. */
export async function foldOnto(
  base: { state: State | null; events: SignedEvent[]; hashes: string[] },
  more: SignedEvent[],
  onProgress?: (done: number, total: number) => void,
): Promise<Folded> {
  let state = base.state;
  const events = base.events.slice();
  const hashes = base.hashes.slice();
  for (let i = 0; i < more.length; i++) {
    const e = more[i]!;
    let next: State;
    try {
      next = await applyEvent(state, e);
    } catch (err) {
      const seq = typeof e?.seq === "number" ? e.seq : (state?.head.seq ?? 0) + 1;
      return { state, events, hashes, failure: { seq, message: describeError(err) } };
    }
    state = next;
    events.push(e);
    hashes.push(next.head.hash);
    if (onProgress && (i % 5 === 4 || i === more.length - 1)) onProgress(i + 1, more.length);
  }
  return { state, events, hashes, failure: null };
}

const EMPTY: Folded = { state: null, events: [], hashes: [], failure: null };

/**
 * The server's events after `after`, page by page (the server sends a few hundred at a time and says whether more
 * follow), each page checked onto `base` as it arrives. After the first event that does not check out, the rest is
 * only fetched when `keepFetching` (so `fetched` is the server's whole chain from `after`, for the comparison with
 * this phone's copy); otherwise it stops there. `open`: said with the first page (a page that is opening).
 */
export async function fetchFolded(
  group: string,
  viewKey: string,
  base: { state: State | null; events: SignedEvent[]; hashes: string[] },
  after: number,
  keepFetching: boolean,
  onProgress?: (done: number, total: number) => void,
  open?: { kind: Opening; answered: () => void },
): Promise<{ folded: Folded; fetched: SignedEvent[] }> {
  let folded: Folded = { ...base, failure: null };
  const fetched: SignedEvent[] = [];
  let from = after;
  for (;;) {
    const page = await getEvents(group, viewKey, from, open?.kind);
    open?.answered();
    open = undefined;
    if (!page.events.length) break;
    const before = fetched.length;
    for (const e of page.events) fetched.push(e);
    if (!folded.failure) {
      const total = Math.max(page.head ? page.head.seq - after : 0, fetched.length);
      folded = await foldOnto(folded, page.events, onProgress && ((done) => onProgress(before + done, total)));
    } else if (!keepFetching) {
      break;
    }
    if (!page.more) break;
    const last = page.events[page.events.length - 1] as { seq?: unknown } | undefined;
    const lastSeq = typeof last?.seq === "number" ? last.seq : Number.NaN;
    if (!Number.isSafeInteger(lastSeq) || lastSeq <= from) throw new ApiError(500, "The server sent the group's pages out of order.");
    from = lastSeq;
  }
  return { folded, fetched };
}

function same(a: SignedEvent, b: SignedEvent): boolean {
  try {
    return canonical(a) === canonical(b);
  } catch {
    return false;
  }
}

/** Where the server's chain stops matching this phone's copy; null when the server's chain extends the copy. */
export function divergence(server: SignedEvent[], local: SignedEvent[]): { at: number; shorter: boolean } | null {
  const n = Math.min(server.length, local.length);
  for (let i = 0; i < n; i++) if (!same(server[i]!, local[i]!)) return { at: i, shorter: false };
  return server.length < local.length ? { at: server.length, shorter: true } : null;
}

/** An entry signed on this page whose answer never came: it may be in the record. `base`: the record it was signed on. */
export interface Unsure {
  event: SignedEvent;
  hash: string;
  base: State;
}

/** Whether `make` asks for what `u` recorded: the same body from the same record. The market rate a page adds by itself
 * is left out: a later look may find another one. */
export function asksFor(u: Unsure, make: (st: State) => { type: string; body: object } | null): boolean {
  const said = (x: { type: string; body: object }) => {
    const { fx: _rate, ...body } = x.body as { fx?: unknown };
    return canonical({ type: x.type, body });
  };
  try {
    const now = make(u.base);
    return !!now && said(now) === said(u.event);
  } catch {
    return false;
  }
}

/** The same expense, added here by the same person a moment ago: after a reload the page no longer knows of a try whose
 * answer was lost, but the record has it, and the person may type it once more. Each dated its own "today" is the same
 * date, with midnight in between. */
export function twinOf(st: State, actor: string, b: ExpenseBody, now: number = Date.now()): { seq: number; ts: string } | null {
  const key = (x: ExpenseBody, date: string) => canonical([nameKey(x.desc), date, x.currency, x.total, x.paid, x.owed]);
  const date = (x: ExpenseBody, at: number) => (x.date === dayOf(at) ? "today" : x.date);
  const mine = [key(b, b.date), key(b, date(b, now))];
  const since = now - TWIN_MS;
  const e = st.entries.find((e) => {
    if (e.kind !== "expense" || e.voided || e.actor !== actor || !(Date.parse(e.ts) >= since)) return false;
    return key(e.body, e.body.date) === mine[0] || key(e.body, date(e.body, Date.parse(e.ts))) === mine[1];
  });
  return e ? { seq: e.seq, ts: e.ts } : null;
}
const TWIN_MS = 10 * 60_000;

/** The day on this device's calendar. */
function dayOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** One entry in a few words, for a message: "Taxi, 12.00 EUR", "the payment of 12.00 EUR", else "#7 in the record". */
export function entryWords(e: SignedEvent): string {
  if (e.type === "expense") return `${e.body.desc}, ${formatMinor(e.body.total, e.body.currency)}`;
  if (e.type === "payment") return `the payment of ${formatMinor(e.body.amount, e.body.currency)}`;
  return `#${e.seq} in the record`;
}

export class GroupData {
  readonly group: string;
  readonly viewKey: string;
  /** the events that checked out, in order (what is shown, downloaded and saved) */
  events: SignedEvent[] = [];
  /** hashes[i] = eventHash of the event with seq i + 1 */
  hashes: string[] = [];
  state: State | null = null;
  /** why the record does not check out, if it doesn't */
  failure: string | null = null;
  /** why we think history was rewritten, if we do (red banner) */
  fork: string | null = null;
  /** the server could not be read: what is shown is this phone's copy */
  offline = false;
  /** the server's chain, kept when it differs from this phone's copy (shown: the copy) */
  serverEvents: SignedEvent[] | null = null;
  /** events in this phone's saved copy (IndexedDB), when known */
  copyCount: number | null = null;
  /** the last pull failed (offline) */
  pullError: string | null = null;
  lastPull = 0;
  /** called when the saved copy changed (for the footer) */
  onCopy: (() => void) | null = null;
  private pulling: Promise<boolean> | null = null;
  /** entries whose answer was lost, until the record says (landed()); kept while this page is open */
  unsure: Unsure[] = [];

  /** a record this device listed when the load began (the start page, a look at the person's other records): noted down
   * only while it still is, so one taken off the list meanwhile ("Not you?") never comes back */
  known = false;
  /** the server answered, and opens nothing with this link: the record isn't there any more (its key never changes) */
  refused = false;
  /** the group's own page was just opened on this record: its first read the server answers says so (the server may
   * count it, STATS_KEY), with whether this browser had the group already. Not the start page, nor create or join. */
  opening = false;

  constructor(group: string, viewKey: string) {
    this.group = group;
    this.viewKey = viewKey;
  }

  get ok(): boolean {
    return !!this.state && !this.failure && !this.fork;
  }

  /** Fetch everything and check it; compare with this phone's copy. Throws only when there is nothing to show. */
  async loadAll(onProgress?: (done: number, total: number) => void): Promise<void> {
    // read before asking the server: another tab of this browser may see a newer entry while this one is still checking
    const known = loadGroup(this.group);
    const seen = known?.head;
    const localP = loadCopy(this.group);
    let server: SignedEvent[] | null = null;
    // the server's chain, checked page by page as it arrived
    let serverFold: Folded = EMPTY;
    let netErr: unknown = null;
    try {
      // A page opened offline says it with the first read that gets through, even if a later page fails.
      const got = await fetchFolded(this.group, this.viewKey, EMPTY, 0, true, onProgress, this.opening ? {
        kind: known ? "seen" : "new",
        answered: () => { this.opening = false; },
      } : undefined);
      server = got.fetched;
      serverFold = got.folded;
      this.lastPull = Date.now();
      this.pullError = null;
    } catch (err) {
      netErr = err;
      if (!(err instanceof ApiError && err.status === 0)) this.opening = false; // the server answered it
    }
    // online: compare with the copy if it's quick (never hold up the page for long); offline: the copy is all there is
    const local = await within(localP, server ? 1500 : 15000, null);
    // the server answered that it doesn't know this group: it holds zero entries
    if (!server && netErr instanceof ApiError && netErr.status === 404 && local && local.length) server = [];
    if (local) this.copyCount = local.length;
    this.offline = false;
    this.refused = !server && netErr instanceof ApiError && netErr.status === 401;
    this.serverEvents = null;

    if (!server) {
      // the server can't be read: show this phone's copy if it has one
      if (local && local.length) {
        const ok = await this.show(local, onProgress, true);
        if (ok) {
          this.offline = true;
          this.pullError = describeError(netErr);
          return;
        }
      }
      throw netErr;
    }

    const d = local && local.length ? divergence(server, local) : null;
    if (d && local) {
      // the server has fewer or different entries than this phone: keep showing this phone's copy
      if (await this.show(local, onProgress, true)) {
        this.serverEvents = server;
        this.fork = d.shorter
          ? `The server's history differs from this phone's copy: it has ${server.length} entries, this phone has ${local.length}.`
          : `The server's history differs from this phone's copy from entry #${d.at + 1} on.`;
        return;
      }
    }
    await this.adopt(serverFold, false, seen);
    if (this.ok) this.keepCopy();
  }

  /** Fold `events` into the shown state. `own` = this phone's copy (skip the stored-head check). */
  private async show(events: SignedEvent[], onProgress: ((done: number, total: number) => void) | undefined, own: boolean): Promise<boolean> {
    const r = await foldOnto(EMPTY, events, onProgress);
    if (own && (r.failure || !r.state)) return false;
    await this.adopt(r, own);
    return !!this.state;
  }

  /** Show a folded chain (what checked out, and where it stopped checking out). */
  private async adopt(r: Folded, own: boolean, seen?: GroupStore["head"]): Promise<void> {
    this.state = r.state;
    this.events = r.events;
    this.hashes = r.hashes;
    this.failure = r.failure ? `Entry #${r.failure.seq} doesn't check out: ${r.failure.message}` : null;
    await this.checks(own, seen);
  }

  /** Save the verified chain on this phone, in the background. */
  private keepCopy(): void {
    const events = this.events.slice();
    void saveCopy(this.group, events).then((ok) => {
      if (!ok) return;
      this.copyCount = events.length;
      this.onCopy?.();
    });
  }

  /** Use a record this page just built (create or join), without refetching. */
  adoptAll(events: SignedEvent[], state: State, hashes: string[]): void {
    this.events = events.slice();
    this.state = state;
    this.hashes = hashes.slice();
    this.failure = null;
    this.fork = null;
    this.offline = false;
    this.lastPull = Date.now();
    this.saveHead();
    this.keepCopy();
  }

  /**
   * Send an entry signed here on top of `base` (`next`: the record with it). When the answer is lost, or the server says
   * the record moved on, the record itself is asked: an entry found in it was saved. Returns the server's answer, null
   * when it was saved without one, and the record here has the entry. Otherwise throws what went wrong, and the entry
   * is kept in `unsure`: nothing more may be signed before `landed()` was asked, or it could end up in there twice.
   */
  async send<T>(event: SignedEvent, base: State, next: State, post: () => Promise<T>): Promise<T | null> {
    let answer: T;
    try {
      answer = await post();
    } catch (err) {
      const lost = maybeSaved(err);
      if (!lost && !(err instanceof StaleError)) throw err;
      this.unsure.push({ event, hash: next.head.hash, base });
      await this.pulling; // one on its way may have been answered before the entry came
      await this.pull();
      if (this.hashes[event.seq - 1] === next.head.hash) {
        this.unsure = this.unsure.filter((u) => u.hash !== next.head.hash);
        return null;
      }
      if (lost && this.pullError) throw new Error("No answer from the server, so this may be saved or not. Try again when you're online: the record is looked at first, so it's never added twice.");
      throw err;
    }
    this.adoptOwn(event, next);
    return answer;
  }

  /** After a pull: the entry whose answer was lost and that is in the record after all, said once. Those that another
   * entry took the place of can never get in any more: they are forgotten. */
  landed(): Unsure | null {
    const was = this.unsure.find((u) => this.hashes[u.event.seq - 1] === u.hash) ?? null;
    this.unsure = this.unsure.filter((u) => u.event.seq > this.hashes.length);
    return was;
  }

  /** After this phone appended an event the server accepted. */
  adoptOwn(e: SignedEvent, next: State): void {
    if (this.hashes[e.seq - 1] === next.head.hash) return; // a pull brought it already
    this.events.push(e);
    this.hashes.push(next.head.hash);
    this.state = next;
    this.saveHead();
    this.keepCopy();
  }

  /** `seen`: the head this phone knew when the server was asked. */
  private async checks(own: boolean, seen?: GroupStore["head"]): Promise<void> {
    this.fork = null;
    const st = this.state;
    if (!st) {
      if (!this.failure) this.failure = "The group's record is empty.";
      return;
    }
    if (st.group !== this.group) {
      this.failure = "The server sent the record of a different group.";
      return;
    }
    const viewHash = b64(await sha256(utf8(this.viewKey)));
    if (viewHash !== st.view_hash) {
      this.failure = "The key in this link doesn't match the group's record.";
      return;
    }
    if (own) return;
    if (seen && typeof seen.seq === "number" && typeof seen.hash === "string") {
      if (seen.seq <= this.hashes.length) {
        if (this.hashes[seen.seq - 1] !== seen.hash) {
          this.fork = `History was rewritten: entry #${seen.seq} is not the one this phone saw before.`;
        }
      } else if (!this.failure) {
        this.fork = `History was cut: this phone saw ${seen.seq} entries, the server now has ${this.hashes.length}.`;
      }
    }
    if (this.failure || this.fork) return;
    // what another tab saw meanwhile is newer: it stays
    if ((loadGroup(this.group)?.head?.seq ?? 0) <= st.head.seq) this.saveHead();
  }

  saveHead(): void {
    if (this.known && !loadGroup(this.group)) return;
    if (!this.state) return;
    saveGroup(this.group, { view_key: this.viewKey, name: this.state.name, starting: undefined, head: { seq: this.state.head.seq, hash: this.state.head.hash } });
  }

  /**
   * The group agreed the record was rebuilt: trust the server's chain as it is now (this phone's copy is replaced).
   * Only a server chain that checks out replaces it: otherwise this phone keeps its copy and the server's chain, the
   * red banner says why, and the reason is returned (null when the server's chain was taken).
   */
  async acceptCurrent(): Promise<string | null> {
    const server = this.serverEvents;
    if (server) {
      const r = await foldOnto(EMPTY, server);
      if (!r.state || r.failure) {
        const why = r.failure ? `entry #${r.failure.seq} doesn't check out: ${r.failure.message}` : "it holds no entries";
        const message = `The server's record does not verify (${why}), so this phone keeps its own copy.`;
        if (!this.fork?.includes(message)) this.fork = `${this.fork ? `${this.fork} ` : ""}${message}`;
        return message;
      }
      this.serverEvents = null;
      this.state = r.state;
      this.events = r.events;
      this.hashes = r.hashes;
      this.failure = null;
    }
    if (!this.state) return "There is no record to keep.";
    if (this.failure) return this.failure;
    this.fork = null;
    this.saveHead();
    this.keepCopy();
    return null;
  }

  /** A pull that starts now: one already on its way may have been answered before the latest entry came (a fix or a
   * delete is checked on the record as it is when the person taps). Never throws. */
  async pullNow(): Promise<boolean> {
    const was = this.pulling ? await this.pulling : false;
    return (await this.pull()) || was;
  }

  /** Fetch only new events and apply them. Returns true when something changed. Never throws. */
  pull(): Promise<boolean> {
    this.pulling ??= this.doPull().finally(() => {
      this.pulling = null;
    });
    return this.pulling;
  }

  private async doPull(): Promise<boolean> {
    const base = this.state;
    if (!base || this.failure || this.fork || this.offline) {
      try {
        await this.loadAll();
        return true;
      } catch (err) {
        this.pullError = describeError(err);
        return false;
      }
    }
    try {
      // only what is new, page by page, each page checked on top of what this phone already verified
      const { folded: r, fetched } = await fetchFolded(this.group, this.viewKey, { state: base, events: this.events, hashes: this.hashes }, base.head.seq, false);
      this.lastPull = Date.now();
      this.pullError = null;
      if (this.state !== base) return true; // this phone appended meanwhile; the next pull catches up
      if (!fetched.length) return false;
      if (r.failure) {
        // e.g. the server's chain no longer extends ours: a full reload compares it with this phone's copy
        await this.loadAll();
        return true;
      }
      this.events = r.events;
      this.hashes = r.hashes;
      this.state = r.state;
      this.saveHead();
      this.keepCopy();
      return true;
    } catch (err) {
      this.pullError = describeError(err);
      return false;
    }
  }
}
