/**
 * The ledger store: SQLite (node:sqlite) + the folded State per group, cached in memory.
 *
 * - `events` is append-only. This file holds the only SQL in the server. None of it updates or deletes a group, an
 *   event or a session. The one UPDATE marks a create code used (`create_codes`: one-time permissions to start a
 *   group, kept apart from every record; a code is stored only as its SHA-256).
 * - Every append runs inside a per-group async mutex: load the cached state, build the event against its head,
 *   `applyEvent` (verifies shape, chain, signature, rules), and only then INSERT, in one transaction.
 * - `session_groups` is an index (session public key -> the groups it was granted in), derived from events. It is
 *   filled in the same transaction as the event, and rebuilt from the events on boot (INSERT OR IGNORE). One key is in
 *   one group, except a connector link a person adds to another group of theirs (only when the server allows it,
 *   LINK_REUSE): a delegate of a key that another group already holds is accepted only with a v2 link proof (a
 *   signature by that key's own seed over this group, the delegating member and the delegate's time, made in the
 *   person's browser from the pasted link), only while the key still works in another group, and only up to the
 *   latest expiry it has there. Every stored event passed that check, so the rebuild takes every (key, group).
 * - `sessions` (key -> its first group) is the older index, kept and still filled the same way (first group wins), so
 *   an older server can open this database.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { activeSession, applyEvent } from "../core/chain.ts";
import { canonical, unb64 } from "../core/codec.ts";
import { ed25519Verify, linkReuseMessage } from "../core/crypto.ts";
import { ChainError } from "../core/errors.ts";
import type { B64, IsoTime, SignedEvent, State } from "../core/types.ts";

export interface Head {
  seq: number;
  hash: B64;
  ts: IsoTime;
}

/** The event was built against an older head (someone appended first). Carries the current head. */
export class StaleError extends Error {
  head: Head;
  constructor(head: Head) {
    super("stale");
    this.name = "StaleError";
    this.head = head;
  }
}

/**
 * The group's stored chain no longer verifies (someone changed the database). Its events are still served as they
 * are (the phones need them to show the red banner); writes and the MCP endpoint are refused.
 */
export class BrokenError extends Error {
  constructor(detail: string) {
    super(`this group's stored record does not verify (${detail}); nothing can be added until that is sorted out`);
    this.name = "BrokenError";
  }
}

export class NotFoundError extends Error {
  constructor() {
    super("not found");
    this.name = "NotFoundError";
  }
}

/** The create code was used by someone else between the check and the write. Answered like a wrong create key. */
export class CreateCodeError extends Error {
  constructor() {
    super("unauthorized");
    this.name = "CreateCodeError";
  }
}

/** A create code as listed to the owner: never the code, never its hash. Times in ms since the epoch. */
export interface CreateCodeRow {
  label: string | null;
  created_at: number;
  used_at: number | null;
  used_group: string | null;
}

/** Session keys an event brings into its group. */
export function sessionKeysOf(e: SignedEvent): B64[] {
  if (e.type === "delegate") return [e.body.key];
  if ((e.type === "genesis" || e.type === "join") && e.body.session) return [e.body.session.key];
  return [];
}

/** A per-key async mutex: callers with the same key run one after another, in arrival order. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, State>();
  /** groups whose stored chain failed to fold, with why (append-only: it stays broken) */
  private readonly broken = new Map<string, string>();
  /** for a broken group: the state up to its last entry that verifies */
  private readonly lastGood = new Map<string, State>();
  private readonly loading = new Map<string, Promise<State>>();
  private readonly mutex = new KeyedMutex();

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Opens (or creates) the database file; ":memory:" works too. */
  static open(path: string): Store {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path, { timeout: 5_000 });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        view_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        group_id TEXT NOT NULL REFERENCES groups(id),
        seq INTEGER NOT NULL,
        hash TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (group_id, seq)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        key TEXT PRIMARY KEY,
        group_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_groups (
        key TEXT NOT NULL,
        group_id TEXT NOT NULL,
        PRIMARY KEY (key, group_id)
      );
      CREATE TABLE IF NOT EXISTS create_codes (
        code_hash TEXT PRIMARY KEY,
        label TEXT,
        created_at INTEGER,
        used_at INTEGER,
        used_group TEXT
      );
    `);
    const store = new Store(db);
    store.rebuildSessionIndex();
    return store;
  }

  close(): void {
    this.db.close();
  }

  /** Re-derives the session index from the events (cheap: a JSON parse per event, no signature checks). */
  private rebuildSessionIndex(): void {
    const rows = this.db.prepare("SELECT group_id, json FROM events ORDER BY rowid").all() as Array<{ group_id: string; json: string }>;
    this.transaction(() => {
      for (const row of rows) this.indexSessions(row.group_id, JSON.parse(row.json) as SignedEvent);
    });
  }

  /** Puts the session keys an event brings into both indexes (inside the caller's transaction). */
  private indexSessions(group: string, event: SignedEvent): void {
    const keys = sessionKeysOf(event);
    if (!keys.length) return;
    const first = this.db.prepare("INSERT OR IGNORE INTO sessions (key, group_id) VALUES (?, ?)");
    const each = this.db.prepare("INSERT OR IGNORE INTO session_groups (key, group_id) VALUES (?, ?)");
    for (const key of keys) {
      first.run(key, group);
      each.run(key, group);
    }
  }

  private transaction(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  groupExists(group: string): boolean {
    return this.db.prepare("SELECT 1 AS one FROM groups WHERE id = ?").get(group) !== undefined;
  }

  /** The dashboard read key, used only to compare and to build links; never logged. */
  viewKeyOf(group: string): string | undefined {
    const row = this.db.prepare("SELECT view_key FROM groups WHERE id = ?").get(group) as { view_key: string } | undefined;
    return row?.view_key;
  }

  /** The name a group started with (its first entry, unchecked): only a label, for a group whose record does not
   * verify and so has no state to read the name from. "" if there is none. */
  firstName(group: string): string {
    try {
      const row = this.db.prepare("SELECT json FROM events WHERE group_id = ? AND seq = 1").get(group) as { json: string } | undefined;
      const name = row ? (JSON.parse(row.json) as { body?: { name?: unknown } }).body?.name : undefined;
      return typeof name === "string" ? name.slice(0, 120) : "";
    } catch {
      return "";
    }
  }

  // ---------------------------------------------------------------- create codes (not part of any record)

  /** Stores a new create code by its hash (the code itself is never stored). */
  addCreateCode(codeHash: string, label: string | null, createdAt: number): void {
    this.db.prepare("INSERT INTO create_codes (code_hash, label, created_at) VALUES (?, ?, ?)").run(codeHash, label, createdAt);
  }

  /** True when a code with this hash exists and has not been used. */
  createCodeUsable(codeHash: string): boolean {
    return this.db.prepare("SELECT 1 AS one FROM create_codes WHERE code_hash = ? AND used_at IS NULL").get(codeHash) !== undefined;
  }

  /** Every create code, oldest first: label and times only. */
  createCodes(): CreateCodeRow[] {
    const rows = this.db.prepare("SELECT label, created_at, used_at, used_group FROM create_codes ORDER BY created_at, rowid").all() as Array<{
      label: string | null;
      created_at: number | bigint | null;
      used_at: number | bigint | null;
      used_group: string | null;
    }>;
    return rows.map((r) => ({
      label: r.label,
      created_at: Number(r.created_at ?? 0),
      used_at: r.used_at === null ? null : Number(r.used_at),
      used_group: r.used_group,
    }));
  }

  /** Every group a session key was granted in, in the order they got it (revoked or expired ones too). */
  groupsOfSession(key: B64): string[] {
    const rows = this.db.prepare("SELECT group_id FROM session_groups WHERE key = ? ORDER BY rowid").all(key) as Array<{ group_id: string }>;
    return rows.map((r) => r.group_id);
  }

  /** When a session was granted in a group: the time of the event that granted it ("" if unknown). */
  eventTs(group: string, seq: number): IsoTime {
    const row = this.db.prepare("SELECT json_extract(json, '$.ts') AS ts FROM events WHERE group_id = ? AND seq = ?").get(group, seq) as { ts: string | null } | undefined;
    return typeof row?.ts === "string" ? row.ts : "";
  }

  /** For a group whose stored record does not verify: the state up to its last entry that does (none if not broken). */
  lastVerified(group: string): State | undefined {
    return this.broken.has(group) ? this.lastGood.get(group) : undefined;
  }

  /**
   * Where a connector link works at `at`, across every group it was granted in: the latest expiry and that grant's
   * label (none: it works nowhere). Groups whose record does not verify give it nothing.
   */
  async linkReach(key: B64, at: IsoTime, except?: string): Promise<{ expires: IsoTime; label: string } | null> {
    let best: { expires: IsoTime; label: string } | null = null;
    for (const group of this.groupsOfSession(key)) {
      if (group === except) continue;
      let s;
      try {
        s = activeSession(await this.state(group), key, at);
      } catch {
        continue;
      }
      if (s && (!best || s.expires > best.expires)) best = { expires: s.expires, label: s.label };
    }
    return best;
  }

  /**
   * Throws `duplicate` if the event brings a session key that another group already holds, unless it is a person
   * adding their own connector link to this group: a delegate with `linkProof` = the key's own signature over
   * linkReuseMessage(key, this group, the event's actor, the event's ts) (only the holder of the link's seed can make
   * it, and it is good for this one delegate), while the key still works in another group, and expiring no later than
   * it does there (so adding it around can never stretch its life). Without `linkProof` (or with LINK_REUSE off, when
   * the caller never passes one) it is refused exactly as before.
   */
  private async checkSessionKeys(group: string, event: SignedEvent, linkProof?: B64): Promise<void> {
    for (const key of sessionKeysOf(event)) {
      const elsewhere = this.groupsOfSession(key).filter((g) => g !== group);
      if (!elsewhere.length) continue;
      if (event.type !== "delegate" || linkProof === undefined) {
        throw new ChainError("duplicate", "That session key is already used in another group. Make a new one.");
      }
      let proven = false;
      try {
        proven = await ed25519Verify(unb64(key), unb64(linkProof), linkReuseMessage(key, group, event.actor, event.ts));
      } catch {
        proven = false;
      }
      if (!proven) throw new ChainError("not_authorised", "The proof that this link is yours does not check out. Paste your connector link again, or make a new one.");
      const reach = await this.linkReach(key, event.ts, group);
      if (!reach) throw new ChainError("not_authorised", "That connector link no longer works in any group (revoked or expired). Make a new one.");
      const expires = (event.body as { expires?: unknown }).expires;
      if (typeof expires !== "string" || expires > reach.expires) {
        throw new ChainError("bad_time", `The link works until ${reach.expires.slice(0, 10)} in your other groups; here it can run until then at most.`);
      }
    }
  }

  private insertEvent(group: string, event: SignedEvent, hash: B64): void {
    this.db.prepare("INSERT INTO events (group_id, seq, hash, json) VALUES (?, ?, ?, ?)").run(group, event.seq, hash, canonical(event));
    this.indexSessions(group, event);
  }

  /** Folds a group's events once and caches the state. Throws NotFoundError for an unknown group. */
  async state(group: string): Promise<State> {
    const cached = this.cache.get(group);
    if (cached) return cached;
    const broken = this.broken.get(group);
    if (broken !== undefined) throw new BrokenError(broken);
    const pending = this.loading.get(group);
    if (pending) return pending;
    const load = (async () => {
      const rows = this.db.prepare("SELECT json FROM events WHERE group_id = ? ORDER BY seq").all(group) as Array<{ json: string }>;
      if (rows.length === 0) throw new NotFoundError();
      // the same fold as foldAll, one event at a time, so a group that breaks keeps what verified before the break
      let state: State | null = null;
      try {
        for (const row of rows) state = await applyEvent(state, JSON.parse(row.json) as SignedEvent);
      } catch (error) {
        const detail = error instanceof ChainError ? `${error.code}: ${error.message}` : "an event cannot be read";
        this.broken.set(group, detail);
        if (state) this.lastGood.set(group, state);
        throw new BrokenError(detail);
      }
      if (!state) throw new NotFoundError();
      // An append that finished while we folded wins: it holds the newer state.
      const raced = this.cache.get(group);
      if (raced && raced.head.seq >= state.head.seq) return raced;
      this.cache.set(group, state);
      return state;
    })();
    this.loading.set(group, load);
    try {
      return await load;
    } finally {
      this.loading.delete(group);
    }
  }

  /**
   * Creates a group from its genesis event. The caller has checked origin, view hash and time; this verifies the
   * event itself (applyEvent) before anything is written. With `code` (a create code's hash), the code is marked used
   * in the same transaction: the group and the used mark land together or not at all, so a failed creation never
   * burns a code, and of two creations racing on one code exactly one gets it (the other: CreateCodeError).
   */
  async createGroup(genesis: SignedEvent, viewKey: string, createdAt: IsoTime, code?: { hash: string; at: number }): Promise<State> {
    const group = genesis.group;
    return this.mutex.run(group, async () => {
      if (this.groupExists(group)) throw new ChainError("duplicate", "A group with that id already exists.");
      const state = await applyEvent(null, genesis);
      await this.checkSessionKeys(group, genesis);
      this.transaction(() => {
        if (code) {
          const used = this.db
            .prepare("UPDATE create_codes SET used_at = ?, used_group = ? WHERE code_hash = ? AND used_at IS NULL")
            .run(code.at, group, code.hash);
          if (Number(used.changes) !== 1) throw new CreateCodeError();
        }
        this.db.prepare("INSERT INTO groups (id, view_key, created_at) VALUES (?, ?, ?)").run(group, viewKey, createdAt);
        this.insertEvent(group, genesis, state.head.hash);
      });
      this.cache.set(group, state);
      return state;
    });
  }

  /**
   * Appends one event, serialised per group. `build` gets the latest state and returns the signed event (or throws,
   * e.g. StaleError); the event is verified by applyEvent BEFORE the INSERT. Nothing is written on any error.
   * `linkProof`: with a delegate of a connector link the person already uses in another group (checkSessionKeys).
   */
  async append(
    group: string,
    build: (state: State) => Promise<SignedEvent>,
    opts: { linkProof?: B64 } = {},
  ): Promise<{ event: SignedEvent; state: State; previous: State }> {
    return this.mutex.run(group, async () => {
      const previous = await this.state(group);
      const event = await build(previous);
      if (event.group !== group) throw new ChainError("bad_shape", "The event is for another group.");
      const state = await applyEvent(previous, event);
      await this.checkSessionKeys(group, event, opts.linkProof);
      this.transaction(() => this.insertEvent(group, event, state.head.hash));
      this.cache.set(group, state);
      return { event, state, previous };
    });
  }

  /**
   * Appends many events as one unit, serialised per group (an import). `build` gets the latest state and an `apply`
   * function; it hands each signed event to `apply`, which verifies it with applyEvent against a working copy of the
   * state and returns the new working state. Only when `build` returns are all events INSERTed, in ONE transaction,
   * and the cached state swapped. Any error (in `build`, in `apply`, or in the INSERTs) writes nothing.
   */
  async appendMany(
    group: string,
    build: (state: State, apply: (event: SignedEvent) => Promise<State>) => Promise<void>,
  ): Promise<{ events: SignedEvent[]; state: State; previous: State }> {
    return this.mutex.run(group, async () => {
      const previous = await this.state(group);
      let working = previous;
      let open = true;
      const done: Array<{ event: SignedEvent; hash: B64 }> = [];
      const apply = async (event: SignedEvent): Promise<State> => {
        if (!open) throw new Error("appendMany: apply called after build returned");
        if (event.group !== group) throw new ChainError("bad_shape", "The event is for another group.");
        const next = await applyEvent(working, event);
        await this.checkSessionKeys(group, event);
        for (const earlier of done) {
          for (const key of sessionKeysOf(event)) {
            if (sessionKeysOf(earlier.event).includes(key)) throw new ChainError("duplicate", "That session key is used twice.");
          }
        }
        working = next;
        done.push({ event, hash: next.head.hash });
        return next;
      };
      try {
        await build(previous, apply);
      } finally {
        open = false;
      }
      if (done.length > 0) {
        this.transaction(() => {
          for (const { event, hash } of done) this.insertEvent(group, event, hash);
        });
        this.cache.set(group, working);
      }
      return { events: done.map((d) => d.event), state: working, previous };
    });
  }

  /** The stored hash of each of `seqs` in a group (rows that exist). */
  hashesOf(group: string, seqs: number[]): Map<number, string> {
    const out = new Map<number, string>();
    if (!seqs.length) return out;
    const get = this.db.prepare("SELECT hash FROM events WHERE group_id = ? AND seq = ?");
    for (const seq of seqs) {
      const row = get.get(group, seq) as { hash: string } | undefined;
      if (row) out.set(seq, row.hash);
    }
    return out;
  }

  /**
   * What one connector link (a session key: the event's sig.key) signed in a group at or after `since`, newest first:
   * each event's seq, ts, type and body.said_by (null when it has none). Read straight from the stored JSON.
   */
  signedBy(group: string, key: B64, since: IsoTime): Array<{ seq: number; ts: IsoTime; type: string; said_by: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT seq, json_extract(json, '$.ts') AS ts, json_extract(json, '$.type') AS type, json_extract(json, '$.body.said_by') AS said_by
         FROM events WHERE group_id = ? AND json_extract(json, '$.sig.key') = ? AND json_extract(json, '$.ts') >= ? ORDER BY seq DESC`,
      )
      .all(group, key, since) as Array<{ seq: number | bigint; ts: string; type: string; said_by: string | null }>;
    return rows.map((r) => ({ seq: Number(r.seq), ts: r.ts, type: r.type, said_by: typeof r.said_by === "string" ? r.said_by : null }));
  }

  /** The newest event one connector link (session key) signed in a group, if any: its seq, ts, and `order` (when it
   * was stored, comparable across groups). */
  lastSignedBy(group: string, key: B64): { seq: number; ts: IsoTime; order: number } | undefined {
    const row = this.db
      .prepare(
        "SELECT rowid AS r, seq, json_extract(json, '$.ts') AS ts FROM events WHERE group_id = ? AND json_extract(json, '$.sig.key') = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(group, key) as { r: number | bigint; seq: number | bigint; ts: string } | undefined;
    return row ? { seq: Number(row.seq), ts: row.ts, order: Number(row.r) } : undefined;
  }

  /**
   * One page: at most `limit` events after `after` (seq), in order, the head, and whether more follow. Straight from
   * the database; never the whole chain at once.
   */
  eventsAfter(group: string, after: number, limit: number): { events: SignedEvent[]; head: Head; more: boolean } {
    const last = this.db.prepare("SELECT seq, hash, json FROM events WHERE group_id = ? ORDER BY seq DESC LIMIT 1").get(group) as
      | { seq: number; hash: string; json: string }
      | undefined;
    if (!last) throw new NotFoundError();
    const rows = this.db.prepare("SELECT json FROM events WHERE group_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(group, after, limit + 1) as Array<{
      json: string;
    }>;
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const head: Head = { seq: Number(last.seq), hash: last.hash, ts: (JSON.parse(last.json) as SignedEvent).ts };
    return { events: page.map((row) => JSON.parse(row.json) as SignedEvent), head, more };
  }
}
