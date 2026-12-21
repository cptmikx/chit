/**
 * The ledger store: SQLite (node:sqlite) + the folded State per group, cached in memory.
 *
 * - `events` is append-only. This file holds the only SQL in the server that touches a record (push.ts has SQL only
 *   for its own file, beside this one). None of it updates or deletes a group, an
 *   event or a session. One UPDATE marks a create code used (`create_codes`: one-time permissions to start a
 *   group, kept apart from every record; a code is stored only as its SHA-256); the other adds to a day's usage count
 *   (`stat_days`, below).
 * - `rate_days` keeps public market-rate tables of past days (src/server/rates.ts), one row per day, written once:
 *   public numbers, nothing about any group. Made only when the first day is looked up (a server with market rates
 *   off never adds it); an older server ignores it. A day is kept only once corroborated (`checked` says by what).
 *   The one DELETE drops a wrong day (scripts/rates-drop-day.ts, or the market when a later table proves it wrong).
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
 * - Memory: the folded states are kept up to STATE_CACHE_BYTES (the least recently used go first), so one large record
 *   cannot push the others out of the process. What decides rights (members, links, closed) is kept for every group
 *   folded so far (`facts`): small, and read inside transactions, where nothing may be folded.
 * - Room: a record takes new entries up to MAX_GROUP_BYTES and just under MAX_EVENTS, at most MEMBER_SHARE of either by
 *   one member, and a member has at most LIVE_LINKS_PER_MEMBER working links (`checkRoom`). These are this server's rules
 *   for what it adds, not rules of the record: one that is past them already stays readable.
 * - `onchain_checks` (CHAIN_LOOKUP, src/server/onchain.ts): what the server found on chain for a crypto payment, one
 *   row per payment (group, seq), rewritten at each lookup. Not part of any record: no event, fold or hash depends on
 *   it, and losing it only means looking again. Made at boot only with the switch on; an older server ignores it.
 * - `stat_days` (STATS_KEY, src/server/usage.ts): page opens, one integer per UTC day and kind, nothing else; a count
 *   only goes up. Not part of any record. Made at boot only with the key set; an older server ignores it. The other
 *   usage counts are worked out when asked, read only, from the tables above (`usageByDay`).
 * - Phone notifications (src/server/push.ts) keep their own file beside this one, made only when the server has a
 *   VAPID key: nothing of them is in here. An append tells `onAppend` listeners after it is stored; a listener only
 *   notes it in memory (no SQLite, no await) and nothing it does can fail or slow the append.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { activeSession, applyEvent } from "../core/chain.ts";
import { canonical, nameKey, unb64 } from "../core/codec.ts";
import { ed25519Verify, linkReuseMessage } from "../core/crypto.ts";
import { ChainError } from "../core/errors.ts";
import { MAX_EVENTS } from "../core/money.ts";
import type { B64, IsoTime, MemberId, SignedEvent, State } from "../core/types.ts";
import { LIVE_LINKS_PER_MEMBER, MAX_FOLD_BYTES, MAX_GROUP_BYTES, MEMBER_SHARE, SPARE_EVENTS, STATE_CACHE_BYTES } from "./limits.ts";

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

/** The new group's id is another group's. */
export class GroupTakenError extends Error {
  constructor() {
    super("that group id is taken");
    this.name = "GroupTakenError";
  }
}

/** No room for this entry on this server (checkRoom). Nothing was written; the record stays readable. */
export class FullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FullError";
  }
}

/** The record is too large to be folded in this server's memory: the page still reads it, nothing else can. */
export class TooLargeError extends Error {
  constructor(bytes: number) {
    super(`this group's record is too large for this server (${Math.round(bytes / 1024 / 1024)} MB): the dashboard can still read and download it, but nothing can be added. Start a new group`);
    this.name = "TooLargeError";
  }
}

/** The store's limits (limits.ts); tests set them low. */
export interface StoreLimits {
  cacheBytes: number;
  foldBytes: number;
  groupBytes: number;
  groupEvents: number;
  share: number;
  liveLinks: number;
}

const STORE_LIMITS: StoreLimits = {
  cacheBytes: STATE_CACHE_BYTES,
  foldBytes: MAX_FOLD_BYTES,
  groupBytes: MAX_GROUP_BYTES,
  groupEvents: MAX_EVENTS - SPARE_EVENTS,
  share: MEMBER_SHARE,
  liveLinks: LIVE_LINKS_PER_MEMBER,
};

/** A folded group in short: its state without the entries, and how much each member stored in it. */
interface Facts {
  /** the state with no entries, cash or notes */
  state: State;
  bytes: number;
  by: Map<MemberId, { events: number; bytes: number }>;
}

/** A state without its long lists: who is in, which links work, whether it is closed. */
const light = (st: State): State => ({ ...st, entries: [], cash: [], assumptions: [] });

/** These always find room: they take rights away or end a tab, and a full group may need them most. */
const ALWAYS = new Set<SignedEvent["type"]>(["revoke", "remove_member", "close"]);

/** The event types indexSessions reads, in an event's stored JSON. A text may hold the same words: it is then parsed for nothing. */
const BRINGS_KEYS = /"type"\s*:\s*"(?:genesis|join|delegate)"/;

/** Records up to this size are folded side by side; larger ones one at a time. */
const SMALL_FOLD_BYTES = 1024 * 1024;
/** Stored events read at once while folding. */
const FOLD_STEP = 50;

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

/** What an append listener hears: the group, the events just stored (in order), the state before and after. */
/** One payment's chain lookup (CHAIN_LOOKUP, onchain.ts), as stored in `onchain_checks`. */
export interface OnchainRow {
  group_id: string;
  /** the payment's seq: the live entry (a correction gets its own row) */
  seq: number;
  network: string;
  token: string;
  /** the payee's address, as the payment's via says */
  to_addr: string;
  /** the transaction: the payment's via.tx, or the one a search matched */
  tx: string | null;
  /** wrong_amount: the transaction moved the token to the payee, but not the payment's amount; taken: another payment
   * (not of this one's correction chain) found that transaction first */
  state: "looking" | "pending" | "seen" | "final" | "not_found" | "wrong_transfer" | "wrong_amount" | "taken" | "failed";
  /** what was searched for, in token units ("128.82"): the payment at its day's market rate */
  expected: string | null;
  /** what reached the payee, in token units */
  amount: string | null;
  from_addr: string | null;
  /** the block's time, ISO */
  at: string | null;
  confirmations: number | null;
  url: string | null;
  /** how the amount compares: exact, close (within the tolerance), or unchecked (no market rate to compare with) */
  match: string | null;
  note: string | null;
  /** when the payment was logged (ms) */
  paid_at: number;
  created_at: number;
  /** when the transfer was first found (ms) */
  found_at: number | null;
  checked_at: number | null;
  /** the next lookup (ms); null: no more */
  next_at: number | null;
  tries: number;
  /** the payee was told it was found (once) */
  notified: number;
}

const ONCHAIN_COLS =
  "group_id, seq, network, token, to_addr, tx, state, expected, amount, from_addr, at, confirmations, url, match, note, paid_at, created_at, found_at, checked_at, next_at, tries, notified";

export type AppendListener = (appended: { group: string; events: SignedEvent[]; previous: State; state: State }) => void;

/** A tab start was refused before anything was written: the starter is not in a group here, or not in the closed tab
 * it starts fresh from (`not_eligible`), a cap is reached (`limit`), or that closed tab was started fresh already
 * (`used`: one fresh tab per closed one). */
export class TabStartError extends Error {
  kind: "not_eligible" | "limit" | "used";
  constructor(kind: "not_eligible" | "limit" | "used", message: string) {
    super(message);
    this.name = "TabStartError";
    this.kind = kind;
  }
}

/** A person's own tab, as GET /my-tabs lists it: its link is theirs already, from any device they used it on. */
export interface OwnTab {
  group: string;
  view_key: string;
  member: MemberId;
  name: string;
  /** the other person's name */
  with: string;
  closed: boolean;
  /** the closed tab it was started fresh from */
  from?: string;
}

/** A tab start was refused before anything was written: the person (their passkey signed the start) has an open tab with
 * a friend of that name already. Only when the page asked for this check (`once`); it goes to that person alone. */
export class HaveTabError extends Error {
  tabs: OwnTab[];
  constructor(tabs: OwnTab[]) {
    super("You already have a tab with that friend.");
    this.name = "HaveTabError";
    this.tabs = tabs;
  }
}

/** The caps on tabs people start themselves (MEMBER_TABS), over a rolling window of `windowMs`. */
export interface TabCaps {
  /** per person (pkh) within the window */
  perPerson: number;
  /** per person, ever */
  total: number;
  /** on the whole server within the window */
  server: number;
  windowMs: number;
}

/** The pkh a genesis or join brings into its group (b64url sha256 of the passkey's SPKI), worked out synchronously
 * (the index is filled inside a transaction). Only an index: eligibility is decided by folding the record. */
/** An invite that names a person's passkey, as their start page shows it (LinkStore.invitesFor). */
export interface OpenInvite {
  group: string;
  name: string;
  by: string;
  by_group: string;
  member: MemberId;
  as: string;
  head: { seq: number; hash: B64; ts: string };
}

/** The people a genesis named by passkey (MEMBER_GROUPS), with their member ids: m2, m3, ... in order. */
function namedInvitesOf(e: SignedEvent): Array<{ pkh: B64; member: MemberId }> {
  if (e.type !== "genesis" || !Array.isArray(e.body.invites)) return [];
  return e.body.invites.flatMap((x, i) => (typeof x.pkh === "string" ? [{ pkh: x.pkh, member: `m${i + 2}` }] : []));
}

export function memberPkhOf(e: SignedEvent): B64 | null {
  if (e.type !== "genesis" && e.type !== "join") return null;
  const spki = (e.body as { passkey?: { spki?: unknown } }).passkey?.spki;
  if (typeof spki !== "string") return null;
  try {
    return createHash("sha256").update(unb64(spki)).digest("base64url");
  } catch {
    return null;
  }
}

/** The closed tab a genesis starts fresh from (`tab.from`), if any. */
function tabFromOf(e: SignedEvent): { group: string; head: B64 } | null {
  if (e.type !== "genesis") return null;
  const f = (e.body as { tab?: { from?: { group?: unknown; head?: unknown } } }).tab?.from;
  return f && typeof f.group === "string" && typeof f.head === "string" ? { group: f.group, head: f.head } : null;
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

/**
 * Opens one of the server's SQLite files (the record; the push and ticks files beside it), kept to the server's own
 * user: the record holds every group's read key. A folder made here is the owner's alone (0700); a folder that is there
 * already (a mounted volume, the working folder) keeps its mode. The file is made 0600 before anything is written, so
 * the -wal and -shm files SQLite makes beside it take the same mode; ones left by an older start are narrowed too.
 * Best effort: a disk that can't change modes still opens, with a warning in the log naming the file.
 */
export function openPrivateDb(path: string, timeout: number): DatabaseSync {
  if (path === ":memory:") return new DatabaseSync(path, { timeout });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout });
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      if (existsSync(file)) chmodSync(file, 0o600);
    } catch (e) {
      // a file system without modes (or a file of another user's): opened as it is, and said
      console.warn(`warning: could not make ${file} owner-only (${(e as Error).message}); it holds every group's read key`);
    }
  }
  return db;
}

export class Store {
  private readonly db: DatabaseSync;
  /** folded states, the least recently used first, up to limits.cacheBytes of stored JSON */
  private readonly cache = new Map<string, State>();
  private cached = 0;
  /** every group folded so far, in short (reads inside transactions go here: they can't fold) */
  private readonly facts = new Map<string, Facts>();
  private readonly limits: StoreLimits;
  /** groups whose stored chain failed to fold, with why (append-only: it stays broken) */
  private readonly broken = new Map<string, string>();
  /** for a broken group: the state up to its last entry that verifies, in short */
  private readonly lastGood = new Map<string, State>();
  private readonly loading = new Map<string, Promise<State>>();
  private readonly mutex = new KeyedMutex();
  /** large records are folded one at a time */
  private readonly folds = new KeyedMutex();
  private readonly appended: AppendListener[] = [];
  /** MEMBER_TABS: the tab starts (tab_starts) and fresh starts (tab_successors) are kept */
  private readonly tabTables: boolean;
  /** MEMBER_GROUPS: the group starts (group_starts) are kept */
  private readonly groupTables: boolean;
  /** MEMBER_TABS or MEMBER_GROUPS: the passkey index (member_pkhs) is kept */
  private readonly pkhIndex: boolean;

  private constructor(db: DatabaseSync, tables: { tabs: boolean; groups: boolean }, limits: StoreLimits) {
    this.db = db;
    this.tabTables = tables.tabs;
    this.groupTables = tables.groups;
    this.pkhIndex = tables.tabs || tables.groups;
    this.limits = limits;
  }

  /** Told after every stored append (one event or many), with the state before and after. */
  onAppend(listener: AppendListener): void {
    this.appended.push(listener);
  }

  private tell(group: string, events: SignedEvent[], previous: State, state: State): void {
    for (const listener of this.appended) {
      try {
        listener({ group, events, previous, state });
      } catch {
        // a listener (notifications) never fails a write that is already stored
      }
    }
  }

  /** Opens (or creates) the database file; ":memory:" works too. `memberTabs`: keep the tables tabs people start
   * themselves need; `memberGroups`: the ones for groups people start themselves (made then, and only then; the passkey
   * index is rebuilt from the events at every open). */
  static open(path: string, opts: { memberTabs?: boolean; memberGroups?: boolean; onchain?: boolean; stats?: boolean; limits?: Partial<StoreLimits> } = {}): Store {
    const db = openPrivateDb(path, 5_000);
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
    // MEMBER_TABS: who is in which record by passkey (an index, rebuilt from the events like session_groups: it only
    // names candidates) and the tabs people started themselves (the caps count these rows, so they survive restarts).
    // Made only with the switch on, so a server without it keeps exactly its tables; an older server ignores both.
    const tabTables = opts.memberTabs === true;
    const groupTables = opts.memberGroups === true;
    if (tabTables || groupTables) {
      db.exec("CREATE TABLE IF NOT EXISTS member_pkhs (pkh TEXT NOT NULL, group_id TEXT NOT NULL, PRIMARY KEY (pkh, group_id));");
    }
    if (tabTables) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tab_starts (pkh TEXT NOT NULL, group_id TEXT NOT NULL, created_at INTEGER NOT NULL, source_group TEXT NOT NULL, source_seq INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS tab_starts_at ON tab_starts (created_at);
        CREATE TABLE IF NOT EXISTS tab_successors (source_group TEXT PRIMARY KEY, group_id TEXT NOT NULL, pkh TEXT NOT NULL);
      `);
    }
    // MEMBER_GROUPS: the groups people started themselves, as tab_starts (the caps count these rows); made only with the
    // switch on, and an older server ignores it
    if (groupTables) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS group_starts (pkh TEXT NOT NULL, group_id TEXT NOT NULL, created_at INTEGER NOT NULL, source_group TEXT NOT NULL, source_seq INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS group_starts_at ON group_starts (created_at);
        CREATE TABLE IF NOT EXISTS group_invites (pkh TEXT NOT NULL, group_id TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY (pkh, group_id));
        CREATE TABLE IF NOT EXISTS invite_declines (pkh TEXT NOT NULL, group_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (pkh, group_id));
      `);
    }
    // STATS_KEY: usage counts, one integer per UTC day and kind (src/server/usage.ts), nothing about any group or
    // person; made only with the key set (a server without it keeps exactly its tables), and an older server ignores it
    if (opts.stats === true) {
      db.exec("CREATE TABLE IF NOT EXISTS stat_days (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, kind));");
    }
    // CHAIN_LOOKUP: the lookups' findings, made only with the switch on (a server without it keeps exactly its tables)
    if (opts.onchain === true) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS onchain_checks (
          group_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          network TEXT NOT NULL,
          token TEXT NOT NULL,
          to_addr TEXT NOT NULL,
          tx TEXT,
          state TEXT NOT NULL,
          expected TEXT,
          amount TEXT,
          from_addr TEXT,
          at TEXT,
          confirmations INTEGER,
          url TEXT,
          match TEXT,
          note TEXT,
          paid_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          found_at INTEGER,
          checked_at INTEGER,
          next_at INTEGER,
          tries INTEGER NOT NULL,
          notified INTEGER NOT NULL,
          PRIMARY KEY (group_id, seq)
        );
        CREATE INDEX IF NOT EXISTS onchain_next ON onchain_checks (next_at);
      `);
    }
    const store = new Store(db, { tabs: tabTables, groups: groupTables }, { ...STORE_LIMITS, ...opts.limits });
    store.rebuildSessionIndex();
    return store;
  }

  close(): void {
    this.db.close();
  }

  /** Re-derives the session index from the events, a row at a time (the whole database never is in memory; no
   * signature checks). Only the three types that bring a key or a passkey are parsed. */
  private rebuildSessionIndex(): void {
    this.transaction(() => {
      for (const row of this.db.prepare("SELECT group_id, json FROM events ORDER BY rowid").iterate() as Iterable<{ group_id: string; json: string }>) {
        if (BRINGS_KEYS.test(row.json)) this.indexSessions(row.group_id, JSON.parse(row.json) as SignedEvent);
      }
    });
  }

  /** Puts the session keys an event brings into both indexes (inside the caller's transaction). */
  private indexSessions(group: string, event: SignedEvent): void {
    const pkh = this.pkhIndex ? memberPkhOf(event) : null;
    if (pkh) this.db.prepare("INSERT OR IGNORE INTO member_pkhs (pkh, group_id) VALUES (?, ?)").run(pkh, group);
    // a fresh start: which tab continues which closed one (also rebuilt from the events at every boot)
    const from = pkh && this.tabTables ? tabFromOf(event) : null;
    if (from) this.db.prepare("INSERT OR IGNORE INTO tab_successors (source_group, group_id, pkh) VALUES (?, ?, ?)").run(from.group, group, pkh);
    // MEMBER_GROUPS: whose passkey a genesis named (someone the creator shares a group with), for their start page; an
    // index, rebuilt from the events at every boot; the record decides
    if (this.groupTables) {
      for (const x of namedInvitesOf(event)) this.db.prepare("INSERT OR IGNORE INTO group_invites (pkh, group_id, member) VALUES (?, ?, ?)").run(x.pkh, group, x.member);
    }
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

  private rateDays = false;

  /** `rate_days`, made the first time a day is looked up. */
  private ensureRateDays(): void {
    if (this.rateDays) return;
    // checked: what corroborated the table before it was kept (a kept neighbouring day, or the independent latest table)
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS rate_days (day TEXT PRIMARY KEY, source TEXT NOT NULL, json TEXT NOT NULL, fetched_at INTEGER NOT NULL, checked TEXT NOT NULL)",
    );
    this.rateDays = true;
  }

  /** A past day's market-rate table, as kept (rates.ts DayStore). */
  getRateDay(day: string): { source: string; json: string; checked: string } | undefined {
    this.ensureRateDays();
    const row = this.db.prepare("SELECT source, json, checked FROM rate_days WHERE day = ?").get(day) as { source: string; json: string; checked: string } | undefined;
    return row ? { source: row.source, json: row.json, checked: row.checked } : undefined;
  }

  /** Drops a kept day's market-rate table (scripts/rates-drop-day.ts: a wrong day is fetched again). Rows removed. */
  dropRateDay(day: string): number {
    this.ensureRateDays();
    return Number(this.db.prepare("DELETE FROM rate_days WHERE day = ?").run(day).changes);
  }

  /** Keeps a past day's market-rate table for good (the first one kept for a day stays), with what corroborated it. */
  keepRateDay(day: string, source: string, json: string, fetchedAt: number, checked: string): void {
    this.ensureRateDays();
    this.db.prepare("INSERT OR IGNORE INTO rate_days (day, source, json, fetched_at, checked) VALUES (?, ?, ?, ?, ?)").run(day, source, json, fetchedAt, checked);
  }

  // ---------------------------------------------------------------- onchain_checks (CHAIN_LOOKUP)

  private onchainRowOf(r: Record<string, unknown>): OnchainRow {
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    return {
      group_id: String(r.group_id),
      seq: Number(r.seq),
      network: String(r.network),
      token: String(r.token),
      to_addr: String(r.to_addr),
      tx: (r.tx as string | null) ?? null,
      state: String(r.state) as OnchainRow["state"],
      expected: (r.expected as string | null) ?? null,
      amount: (r.amount as string | null) ?? null,
      from_addr: (r.from_addr as string | null) ?? null,
      at: (r.at as string | null) ?? null,
      confirmations: num(r.confirmations),
      url: (r.url as string | null) ?? null,
      match: (r.match as string | null) ?? null,
      note: (r.note as string | null) ?? null,
      paid_at: Number(r.paid_at),
      created_at: Number(r.created_at),
      found_at: num(r.found_at),
      checked_at: num(r.checked_at),
      next_at: num(r.next_at),
      tries: Number(r.tries),
      notified: Number(r.notified),
    };
  }

  /** A group's chain lookups, by payment seq. */
  onchainRows(group: string): OnchainRow[] {
    const rows = this.db.prepare(`SELECT ${ONCHAIN_COLS} FROM onchain_checks WHERE group_id = ? ORDER BY seq`).all(group) as Array<Record<string, unknown>>;
    return rows.map((r) => this.onchainRowOf(r));
  }

  onchainRow(group: string, seq: number): OnchainRow | undefined {
    const r = this.db.prepare(`SELECT ${ONCHAIN_COLS} FROM onchain_checks WHERE group_id = ? AND seq = ?`).get(group, seq) as Record<string, unknown> | undefined;
    return r ? this.onchainRowOf(r) : undefined;
  }

  /** Every lookup still to come (boot: their timers are set again). */
  onchainScheduled(): OnchainRow[] {
    const rows = this.db.prepare(`SELECT ${ONCHAIN_COLS} FROM onchain_checks WHERE next_at IS NOT NULL ORDER BY next_at`).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.onchainRowOf(r));
  }

  /** Writes a lookup's row whole (a new one, or what the latest lookup found). */
  putOnchain(row: OnchainRow): void {
    const cols = ONCHAIN_COLS.split(", ");
    const values = cols.map((c) => row[c as keyof OnchainRow] ?? null) as Array<string | number | null>;
    this.db.prepare(`INSERT OR REPLACE INTO onchain_checks (${ONCHAIN_COLS}) VALUES (${cols.map(() => "?").join(", ")})`).run(...values);
  }

  /** Inserts the row unless the payment has one already; whether it did. */
  addOnchain(row: OnchainRow): boolean {
    const cols = ONCHAIN_COLS.split(", ");
    const values = cols.map((c) => row[c as keyof OnchainRow] ?? null) as Array<string | number | null>;
    return Number(this.db.prepare(`INSERT OR IGNORE INTO onchain_checks (${ONCHAIN_COLS}) VALUES (${cols.map(() => "?").join(", ")})`).run(...values).changes) > 0;
  }

  // ---------------------------------------------------------------- usage counts (STATS_KEY, usage.ts)

  /** Adds to the day counters, in one transaction: a day, a kind and how many, nothing else. */
  addStatDays(rows: Array<{ day: string; kind: string; n: number }>): void {
    const add = this.db.prepare("INSERT INTO stat_days (day, kind, n) VALUES (?, ?, ?) ON CONFLICT (day, kind) DO UPDATE SET n = n + excluded.n");
    this.transaction(() => {
      for (const r of rows) add.run(r.day, r.kind, r.n);
    });
  }

  /** The day counters from `from` (a day) on. */
  statDays(from: string): Array<{ day: string; kind: string; n: number }> {
    const rows = this.db.prepare("SELECT day, kind, n FROM stat_days WHERE day >= ?").all(from) as Array<{ day: string; kind: string; n: number | bigint }>;
    return rows.map((r) => ({ day: r.day, kind: r.kind, n: Number(r.n) }));
  }

  /**
   * What the server stores anyway, counted per UTC day, read only: the records started each day (`groups.created_at`)
   * by how (a tab's genesis says it is one; a used create code names its group; MEMBER_GROUPS keeps the groups people
   * started themselves; any other was made with the create key), and the entries and joins written each day (an event's
   * `ts`, which is when it was signed: within minutes of when it was stored). A record's first entry, its genesis, is an
   * entry too. Counts only: no row says which group.
   */
  usageByDay(): {
    started: Array<{ day: string; how: "key" | "code" | "member" | "tab"; n: number }>;
    written: Array<{ day: string; entries: number; joins: number }>;
  } {
    const own = this.db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'group_starts'").get() !== undefined;
    const started = this.db
      .prepare(
        `SELECT substr(g.created_at, 1, 10) AS day,
           CASE WHEN json_extract(e.json, '$.body.tab') IS NOT NULL THEN 'tab'
                WHEN g.id IN (SELECT used_group FROM create_codes WHERE used_group IS NOT NULL) THEN 'code'
                ${own ? "WHEN g.id IN (SELECT group_id FROM group_starts) THEN 'member'" : ""}
                ELSE 'key' END AS how,
           COUNT(*) AS n
         FROM groups g JOIN events e ON e.group_id = g.id AND e.seq = 1
         GROUP BY day, how`,
      )
      .all() as Array<{ day: string; how: "key" | "code" | "member" | "tab"; n: number | bigint }>;
    const written = this.db
      .prepare(
        `SELECT day, COUNT(*) AS entries, SUM(type = 'join') AS joins
         FROM (SELECT substr(json_extract(json, '$.ts'), 1, 10) AS day, json_extract(json, '$.type') AS type FROM events)
         GROUP BY day`,
      )
      .all() as Array<{ day: string; entries: number | bigint; joins: number | bigint }>;
    return {
      started: started.map((r) => ({ day: r.day, how: r.how, n: Number(r.n) })),
      written: written.map((r) => ({ day: r.day, entries: Number(r.entries), joins: Number(r.joins) })),
    };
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
    for (const group of this.groupsOfSession(key)) if (group !== except) await this.rights(group).catch(() => undefined);
    return this.reachNow(key, at, except);
  }

  /** linkReach from the states folded so far (every committed append and creation leaves its own there). */
  private reachNow(key: B64, at: IsoTime, except?: string): { expires: IsoTime; label: string } | null {
    let best: { expires: IsoTime; label: string } | null = null;
    for (const group of this.groupsOfSession(key)) {
      const st = group === except ? undefined : this.facts.get(group)?.state;
      const s = st ? activeSession(st, key, at) : undefined;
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
  private async checkSessionKeys(group: string, event: SignedEvent, linkProof?: B64, coverage?: State): Promise<{ proven: boolean }> {
    let checked = false;
    for (const key of sessionKeysOf(event)) {
      const elsewhere = this.groupsOfSession(key).filter((g) => g !== group);
      if (!elsewhere.length) continue;
      // "Let Claude log here too" (TAB_WRITES): a tab may take the link its person already uses, by their passkey alone,
      // in its own delegate or in the genesis that starts it (one passkey check for both); and so may the genesis of a
      // group a person starts themselves (MEMBER_GROUPS: the caller passes `coverage` only then)
      if (coverable(event, coverage) && linkProof === undefined) {
        await this.coveredByPasskey(group, event, coverage!);
        continue;
      }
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
      await this.linkReach(key, event.ts, group); // folds them; decided in reachCovers
      this.reachCovers(group, event, key);
      checked = true;
    }
    return { proven: checked };
  }

  /** A link brought with its own proof still works in another group, and runs no longer here than it does there. */
  private reachCovers(group: string, event: SignedEvent, key: B64): void {
    const reach = this.reachNow(key, event.ts, group);
    if (!reach) throw new ChainError("not_authorised", "That connector link no longer works in any group (revoked or expired). Make a new one.");
    const expires = (event.body as { expires?: unknown }).expires;
    if (typeof expires !== "string" || expires > reach.expires) {
      throw new ChainError("bad_time", `The link works until ${reach.expires.slice(0, 10)} in your other groups; here it can run until then at most.`);
    }
  }

  /**
   * checkSessionKeys' rule looked at again inside the transaction that commits the event, with nothing able to get in
   * between: a key another record took meanwhile, a link revoked meanwhile. `proven`: the link's own proof was verified
   * then (it is about this one event); a proof nobody looked at, because the key was in no other record yet, isn't one.
   */
  private sessionKeysNow(group: string, event: SignedEvent, proven: boolean, coverage?: State): void {
    for (const key of sessionKeysOf(event)) {
      if (!this.groupsOfSession(key).some((g) => g !== group)) continue;
      if (proven) {
        this.reachCovers(group, event, key);
        continue;
      }
      if (!coverable(event, coverage)) {
        throw new ChainError("duplicate", "That session key is already used in another group. Make a new one.");
      }
      this.coverageNow(group, event, coverage!);
    }
  }

  /**
   * A tab's delegate (or its genesis, with `session`; or a join, MEMBER_GROUPS) that carries a connector key another record already holds, with no
   * link proof: allowed only when the passkey that signs it is the one that granted that link (the same pkh as the key's
   * member) in a record where that member is joined, not removed, and the key is live (not revoked, not expired, not a
   * closed tab); and only up to the latest expiry it has there. So only the person whose passkey granted the link can bring it here, by a
   * passkey signature they chose to make; nobody else, and no link alone. `state`: the tab before the delegate, or the
   * one its genesis makes. Folds the other records, then decides (coverageNow); the caller decides again inside its
   * transaction, so a revoke that lands meanwhile counts.
   */
  private async coveredByPasskey(group: string, event: SignedEvent, state: State): Promise<void> {
    const { key } = (event.type === "genesis" || event.type === "join" ? event.body.session : event.body) as { key: B64 };
    for (const other of this.groupsOfSession(key)) await this.rights(other).catch(() => undefined);
    this.coverageNow(group, event, state);
  }

  /** coveredByPasskey's decision, from the states folded so far (every committed append leaves its own there). */
  private coverageNow(group: string, event: SignedEvent, state: State): void {
    const body = (event.type === "genesis" || event.type === "join" ? event.body.session : event.body) as { key: B64; expires: IsoTime };
    const pkh = state.members.find((m) => m.id === event.actor)?.pkh ?? null;
    let until: IsoTime | null = null;
    for (const other of this.groupsOfSession(body.key)) {
      const st = other === group ? undefined : this.facts.get(other)?.state;
      if (!st) continue;
      const s = activeSession(st, body.key, event.ts);
      if (!s || pkh === null) continue;
      const owner = st.members.find((m) => m.id === s.member);
      if (!owner || owner.pkh !== pkh) continue;
      if (until === null || s.expires > until) until = s.expires;
    }
    if (until === null) {
      throw new ChainError("not_authorised", "That Claude link isn't one your passkey made, or it no longer works anywhere (revoked or expired). Make a new one here.");
    }
    if (body.expires > until) throw new ChainError("bad_time", `That Claude link works until ${until.slice(0, 10)}; here it can run until then at most.`);
  }

  // ---------------------------------------------------------------- tabs and groups people start (MEMBER_TABS, MEMBER_GROUPS)

  /**
   * Where a person (a passkey's pkh) may start a tab or a group from: a record that is not a tab, where that exact
   * passkey's member has joined and is not removed, decided by folding that record now. The index only names
   * candidates. null: none. (A closed tab is a source only when named in the genesis, `tab.from`: see freshSource.)
   */
  async startSource(pkh: B64): Promise<{ group: string; member: MemberId; seq: number } | null> {
    if (!this.pkhIndex) return null;
    const rows = this.db.prepare("SELECT group_id FROM member_pkhs WHERE pkh = ? ORDER BY rowid").all(pkh) as Array<{ group_id: string }>;
    for (const { group_id: group } of rows) {
      let st: State;
      try {
        st = await this.rights(group);
      } catch {
        continue; // unknown, or a record that does not verify: never a source
      }
      const m = eligible(st, pkh);
      if (m) return { group, member: m, seq: st.head.seq };
    }
    return null;
  }

  /**
   * The closed tab a fresh one starts from (its genesis `tab.from`), checked against the record folded now: a tab,
   * closed, its head is the signed one, and the starter's passkey is one of its two joined people. Then: not started
   * fresh already. Throws TabStartError; run again inside the creation transaction (freshCheck).
   */
  private async freshSource(from: { group: string; head: B64 }, pkh: B64): Promise<void> {
    let st: State | null = null;
    try {
      st = await this.rights(from.group);
    } catch {
      // unknown, or a record that does not verify: never a source (said below, like any other)
    }
    this.freshCheck(st, from, pkh);
  }

  private freshCheck(st: State | null | undefined, from: { group: string; head: B64 }, pkh: B64): void {
    const in_ = st?.tab ? st.members.find((m) => m.pkh === pkh && m.joined_seq !== null && m.removed_seq === null) : undefined;
    if (!st || !st.tab || !in_) {
      throw new TabStartError("not_eligible", "Only one of the two people in that tab, with the passkey they used in it, can start it fresh.");
    }
    if (!st.closed) throw new TabStartError("not_eligible", "That tab isn't closed: only a closed tab can be started fresh.");
    if (st.head.hash !== from.head) throw new TabStartError("not_eligible", "That closed tab doesn't match what this page signed. Open it again and start fresh from there.");
    const used = this.db.prepare("SELECT pkh FROM tab_successors WHERE source_group = ?").get(from.group) as { pkh: string } | undefined;
    if (used) {
      const by = st.members.find((m) => m.pkh === used.pkh);
      throw new TabStartError(
        "used",
        used.pkh === pkh ? "You already started a fresh one from this tab." : `${by?.name ?? "The other person"} already started a fresh one from this tab. Ask ${by?.name ?? "them"} for the link.`,
      );
    }
  }

  /**
   * Every tab this person (a passkey's pkh) is in, open or closed, with its view key: for a device that proved the
   * passkey (GET /my-tabs). Decided by folding each record now; the index only names candidates. Never a tab they were
   * only invited to or whose invite was cancelled.
   */
  async tabsOf(pkh: B64): Promise<OwnTab[]> {
    if (!this.tabTables) return [];
    for (const group of this.groupsOfPkh(pkh)) await this.rights(group).catch(() => undefined);
    return this.tabsNow(pkh);
  }

  private groupsOfPkh(pkh: B64): string[] {
    if (!this.pkhIndex) return [];
    return (this.db.prepare("SELECT group_id FROM member_pkhs WHERE pkh = ? ORDER BY rowid").all(pkh) as Array<{ group_id: string }>).map((r) => r.group_id);
  }

  /** tabsOf from the states folded so far (every committed append and creation leaves its own there). */
  private tabsNow(pkh: B64): OwnTab[] {
    const out: OwnTab[] = [];
    for (const group of this.groupsOfPkh(pkh)) {
      const st = this.facts.get(group)?.state;
      if (!st) continue; // unknown, or a record that does not verify
      const me = st.tab ? st.members.find((m) => m.pkh === pkh && m.joined_seq !== null && m.removed_seq === null) : undefined;
      const other = me ? st.members.find((m) => m.id !== me.id) : undefined;
      const viewKey = this.viewKeyOf(group);
      if (!me || !other || !viewKey) continue;
      out.push({ group, view_key: viewKey, member: me.id, name: st.name, with: other.name, closed: !!st.closed, ...(st.tab_from ? { from: st.tab_from.group } : {}) });
    }
    return out;
  }

  /**
   * Each passkey a new group's genesis names (added without a join link) must be a joined, not removed member of a group
   * here (not a tab) that the creator (`pkh`) is a joined, not removed member of too, decided on the states folded so
   * far. Else nothing is made: a creator can't put an invite on the start page of someone they share no group with.
   */
  private sharedNow(state: State, pkh: B64): void {
    const mine = this.groupsOfPkh(pkh)
      .map((g) => this.facts.get(g)?.state)
      .filter((st): st is State => !!st && !st.tab && st.members.some((m) => m.pkh === pkh && m.joined_seq !== null && m.removed_seq === null));
    for (const inv of state.invites) {
      if (inv.pkh === undefined) continue;
      const shared = mine.some((st) => st.members.some((m) => m.pkh === inv.pkh && m.joined_seq !== null && m.removed_seq === null));
      const who = state.members.find((m) => m.id === inv.member)?.name ?? inv.member;
      if (!shared) throw new ChainError("not_authorised", `${who} can't be added without a link: you share no group with them here. Send them a join link instead.`);
    }
  }

  /**
   * The groups whose first entry named this passkey and that it hasn't joined, declined or been taken out of, while it
   * still shares a live group with the one who started it: for the person's start page ("Ana (Patagonia) added you to
   * Rio Carnival"), as GET /my-tabs gives a person's tabs. Never the view key: that comes with their join (joinNamed).
   * `by`: the starter's name in a group the two share, `by_group` its name; `head`: what the join is signed on top of.
   * Decided by folding each record now; the index only names candidates.
   */
  async invitesFor(pkh: B64): Promise<OpenInvite[]> {
    if (!this.groupTables) return [];
    const rows = this.db.prepare("SELECT group_id, member FROM group_invites WHERE pkh = ? AND group_id NOT IN (SELECT group_id FROM invite_declines WHERE pkh = ?) ORDER BY rowid").all(pkh, pkh) as Array<{ group_id: string; member: string }>;
    const out: OpenInvite[] = [];
    for (const r of rows) {
      let st: State;
      try {
        st = await this.rights(r.group_id);
      } catch {
        continue;
      }
      const open = st.invites.find((i) => i.member === r.member && i.pkh === pkh && i.used_seq === null);
      const m = st.members.find((x) => x.id === r.member);
      if (!open || !m || m.joined_seq !== null || m.removed_seq !== null) continue;
      // in it already as someone else (they joined by a link under another name): this invite can't be used
      if (st.members.some((x) => x.pkh === pkh && x.joined_seq !== null && x.removed_seq === null)) continue;
      const starter = st.members.find((x) => x.id === "m1")?.pkh ?? null;
      const known = starter ? await this.knownAs(pkh, starter) : null;
      if (!known) continue; // they share no live group any more (either one left it): nothing on their start page
      out.push({ group: r.group_id, name: st.name, by: known.name, by_group: known.group, member: m.id, as: m.name, head: { seq: st.head.seq, hash: st.head.hash, ts: st.head.ts } });
    }
    return out;
  }

  /** The group's view key and head for `pkh`, when it joined `group` on an invite that named it and is in it still. */
  async joinedByInvite(pkh: B64, group: string): Promise<{ viewKey: string; head: { seq: number; hash: B64 } } | null> {
    if (!this.groupTables) return null;
    const row = this.db.prepare("SELECT member FROM group_invites WHERE pkh = ? AND group_id = ?").get(pkh, group) as { member: string } | undefined;
    if (!row) return null;
    const st = await this.rights(group).catch(() => undefined);
    const m = st?.members.find((x) => x.id === row.member);
    const viewKey = this.viewKeyOf(group);
    if (!st || !m || m.pkh !== pkh || m.joined_seq === null || m.removed_seq !== null || !viewKey) return null;
    return { viewKey, head: { seq: st.head.seq, hash: st.head.hash } };
  }

  /**
   * How `pkh` knows `other`: `other`'s name in a non-tab group here where both are joined and not removed, and that
   * group's name; the first such group. null: they share none now.
   */
  async knownAs(pkh: B64, other: B64): Promise<{ name: string; group: string } | null> {
    for (const group of this.groupsOfPkh(pkh)) {
      const st = await this.rights(group).catch(() => undefined);
      if (!st || st.tab) continue;
      const live = (k: B64) => st.members.find((m) => m.pkh === k && m.joined_seq !== null && m.removed_seq === null);
      const them = live(other);
      if (live(pkh) && them) return { name: them.name, group: st.name };
    }
    return null;
  }

  /**
   * The people this passkey can add with no join link, by name (nameKey): joined, not removed members of the groups here
   * (not tabs) it is a joined, not removed member of, each with the passkeys answering to that name across them (two:
   * a link, never a guess). The page decides the same from the records on the person's phone.
   */
  async sharedPeople(pkh: B64): Promise<Map<string, Set<B64>>> {
    const found = new Map<string, Set<B64>>();
    for (const group of this.groupsOfPkh(pkh)) {
      const st = await this.rights(group).catch(() => undefined);
      if (!st || st.tab || !st.members.some((m) => m.pkh === pkh && m.joined_seq !== null && m.removed_seq === null)) continue;
      for (const m of st.members) {
        if (m.pkh === null || m.pkh === pkh || m.joined_seq === null || m.removed_seq !== null) continue;
        const key = nameKey(m.name);
        found.set(key, (found.get(key) ?? new Set<B64>()).add(m.pkh));
      }
    }
    return found;
  }

  /** Whether this passkey declined its invite to `group` (a message about it is then not sent). */
  declined(pkh: B64, group: string): boolean {
    if (!this.groupTables) return false;
    return !!this.db.prepare("SELECT 1 FROM invite_declines WHERE pkh = ? AND group_id = ?").get(pkh, group);
  }

  /** Decline an invite by passkey: it leaves the person's start page on every device. Only an invite naming them. */
  async decline(pkh: B64, group: string): Promise<boolean> {
    if (!(await this.invitesFor(pkh)).some((i) => i.group === group)) return false;
    this.db.prepare("INSERT OR IGNORE INTO invite_declines (pkh, group_id, at) VALUES (?, ?, ?)").run(pkh, group, Date.now());
    return true;
  }

  /** Where this passkey is a joined, not removed member now (folded): for its devices' notifications. */
  async membersOfPkh(pkh: B64): Promise<Array<{ group: string; member: MemberId }>> {
    const out: Array<{ group: string; member: MemberId }> = [];
    for (const group of this.groupsOfPkh(pkh)) {
      const st = await this.rights(group).catch(() => undefined);
      const m = st?.members.find((x) => x.pkh === pkh && x.joined_seq !== null && x.removed_seq === null);
      if (m) out.push({ group, member: m.id });
    }
    return out;
  }

  /** Who started a closed tab fresh (their member id in it), or null: never which tab, nor its link. */
  async continuedBy(group: string): Promise<MemberId | null> {
    if (!this.tabTables) return null;
    const row = this.db.prepare("SELECT pkh FROM tab_successors WHERE source_group = ?").get(group) as { pkh: string } | undefined;
    if (!row) return null;
    const st = await this.rights(group);
    return st.members.find((m) => m.pkh === row.pkh)?.id ?? null;
  }

  /** Tabs started by this person: within `sinceMs` (ms since the epoch, exclusive) and ever. */
  tabStarts(pkh: B64, sinceMs: number): { recent: number; total: number } {
    return this.tabTables ? this.starts("tab_starts", pkh, sinceMs) : { recent: 0, total: 0 };
  }

  /** Groups started by this person themselves (MEMBER_GROUPS): within `sinceMs` (exclusive) and ever. */
  groupStarts(pkh: B64, sinceMs: number): { recent: number; total: number } {
    return this.groupTables ? this.starts("group_starts", pkh, sinceMs) : { recent: 0, total: 0 };
  }

  private starts(table: "tab_starts" | "group_starts", pkh: B64, sinceMs: number): { recent: number; total: number } {
    const recent = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE pkh = ? AND created_at > ?`).get(pkh, sinceMs) as { n: number | bigint };
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE pkh = ?`).get(pkh) as { n: number | bigint };
    return { recent: Number(recent.n), total: Number(total.n) };
  }

  private insertEvent(group: string, event: SignedEvent, hash: B64, json: string): void {
    this.db.prepare("INSERT INTO events (group_id, seq, hash, json) VALUES (?, ?, ?, ?)").run(group, event.seq, hash, json);
    this.indexSessions(group, event);
  }

  /**
   * Whether this server takes one more entry in the record (`f`: the group before it, `bytes`: the entry's stored
   * size), else FullError. Taking rights away and closing a tab go on into the places kept for them (ALWAYS, SPARE_EVENTS).
   */
  private checkRoom(f: Facts, event: SignedEvent, bytes: number): void {
    if (ALWAYS.has(event.type)) return;
    const max = this.limits;
    const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
    if (f.state.head.seq >= max.groupEvents || f.bytes + bytes > max.groupBytes) {
      throw new FullError(`This group is full (${max.groupEvents.toLocaleString("en")} entries or ${mb(max.groupBytes)} at most on this server). It stays readable; start a new group to go on.`);
    }
    const mine = f.by.get(event.actor) ?? { events: 0, bytes: 0 };
    const name = f.state.members.find((m) => m.id === event.actor)?.name ?? event.actor;
    if (mine.events >= max.groupEvents * max.share || mine.bytes + bytes > max.groupBytes * max.share) {
      throw new FullError(`${name} has used the room one person can have in a group (${Math.floor(max.groupEvents * max.share).toLocaleString("en")} entries or ${mb(max.groupBytes * max.share)} at most on this server). The others can still add entries.`);
    }
    if (event.type === "delegate") {
      const working = f.state.sessions.filter((s) => s.member === event.actor && s.revoked_seq === null && s.expires > event.ts).length;
      if (working >= max.liveLinks) throw new FullError(`${name} has ${working} connector links here that still work, the most one person can have in a group. Revoke one you don't use, then make the new one.`);
    }
  }

  /** The group in short after one more entry. */
  private grown(f: Facts, state: State, actor: MemberId, bytes: number): Facts {
    const mine = f.by.get(actor) ?? { events: 0, bytes: 0 };
    return { state: light(state), bytes: f.bytes + bytes, by: new Map(f.by).set(actor, { events: mine.events + 1, bytes: mine.bytes + bytes }) };
  }

  /** Keeps a folded group: in short for good, whole while there is room for it. */
  private remember(group: string, state: State, facts: Facts): void {
    this.forget(group);
    this.facts.set(group, facts);
    this.makeRoom(facts.bytes);
    this.cache.set(group, state);
    this.cached += facts.bytes;
  }

  /** Drops a group's whole state (`facts` stays): the next read folds it again. */
  private forget(group: string): void {
    if (this.cache.delete(group)) this.cached -= this.facts.get(group)?.bytes ?? 0;
  }

  /** Drops the least recently used states until `bytes` more fit, or none is left. */
  private makeRoom(bytes: number): void {
    for (const group of this.cache.keys()) {
      if (this.cached + bytes <= this.limits.cacheBytes) return;
      this.forget(group);
    }
  }

  /** The group's state without its entries: who is in, which links work, whether it is closed. Folds it once. */
  async rights(group: string): Promise<State> {
    const known = this.facts.get(group);
    if (known) return known.state;
    return light(await this.state(group));
  }

  /** Whether an event is signed by its member's passkey (on the dashboard), not by a connector link. */
  passkeySigned(group: string, seq: number): boolean {
    return this.db.prepare("SELECT 1 FROM events WHERE group_id = ? AND seq = ? AND json_extract(json, '$.sig.alg') = 'webauthn'").get(group, seq) !== undefined;
  }

  /** The group's state: from memory, else folded from its events. Throws NotFoundError for an unknown group,
   * TooLargeError for a record larger than this server folds. */
  async state(group: string): Promise<State> {
    const cached = this.cache.get(group);
    if (cached) {
      // used now: the last one to go
      this.cache.delete(group);
      this.cache.set(group, cached);
      return cached;
    }
    const broken = this.broken.get(group);
    if (broken !== undefined) throw new BrokenError(broken);
    const pending = this.loading.get(group);
    if (pending) return pending;
    const { n, bytes } = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(octet_length(json)), 0) AS bytes FROM events WHERE group_id = ?").get(group) as { n: number; bytes: number };
    if (n === 0) throw new NotFoundError();
    if (bytes > this.limits.foldBytes) throw new TooLargeError(bytes);
    const load = bytes <= SMALL_FOLD_BYTES ? this.fold(group, bytes) : this.folds.run("large", () => this.fold(group, bytes));
    this.loading.set(group, load);
    try {
      return await load;
    } finally {
      this.loading.delete(group);
    }
  }

  /** Folds a group from its stored events, a few at a time, and keeps the state. `bytes`: what it takes, made free first. */
  private async fold(group: string, bytes: number): Promise<State> {
    this.makeRoom(bytes);
    const step = this.db.prepare("SELECT seq, json FROM events WHERE group_id = ? AND seq > ? ORDER BY seq LIMIT ?");
    const facts: Omit<Facts, "state"> = { bytes: 0, by: new Map() };
    // the same fold as foldAll, one event at a time, so a group that breaks keeps what verified before the break
    let state: State | null = null;
    try {
      let last = -1;
      for (;;) {
        const rows = step.all(group, last, FOLD_STEP) as Array<{ seq: number; json: string }>;
        if (!rows.length) break;
        for (const row of rows) {
          const event = JSON.parse(row.json) as SignedEvent;
          state = await applyEvent(state, event);
          const size = Buffer.byteLength(row.json);
          const mine = facts.by.get(event.actor) ?? { events: 0, bytes: 0 };
          facts.by.set(event.actor, { events: mine.events + 1, bytes: mine.bytes + size });
          facts.bytes += size;
          last = row.seq;
        }
      }
    } catch (error) {
      const detail = error instanceof ChainError ? `${error.code}: ${error.message}` : "an event cannot be read";
      this.broken.set(group, detail);
      if (state) this.lastGood.set(group, light(state));
      throw new BrokenError(detail);
    }
    if (!state) throw new NotFoundError();
    // An append that finished while we folded wins: it holds the newer state. Dropped from memory since: once more
    const raced = this.cache.get(group);
    if (raced && raced.head.seq >= state.head.seq) return raced;
    if ((this.facts.get(group)?.state.head.seq ?? 0) > state.head.seq) return this.fold(group, bytes);
    this.remember(group, state, { state: light(state), ...facts });
    return state;
  }

  /**
   * Creates a group from its genesis event. The caller has checked origin, view hash and time; this verifies the
   * event itself (applyEvent) before anything is written. With `code` (a create code's hash), the code is marked used
   * in the same transaction: the group and the used mark land together or not at all, so a failed creation never
   * burns a code, and of two creations racing on one code exactly one gets it (the other: CreateCodeError). `admit` runs
   * last of the checks, right before the write (the hour's limit counts only what is written): it refuses by throwing.
   * `own`: started by a person with their own passkey and no key or code (a tab with MEMBER_TABS, a group with
   * MEMBER_GROUPS): who may, and the caps (`caps`: the ones for its kind), are decided here.
   */
  async createGroup(
    genesis: SignedEvent,
    viewKey: string,
    createdAt: IsoTime,
    code?: { hash: string; at: number },
    own?: { at: number; caps: TabCaps; once?: boolean },
    admit?: () => void,
  ): Promise<State> {
    const group = genesis.group;
    return this.mutex.run(group, async () => {
      const state = await applyEvent(null, genesis);
      // the same one sent again after its answer got lost: said first, or the fresh tab it made itself would be in its
      // way (freshSource). Only to who has that group's view key, so it tells nobody anything new
      if (this.viewKeyOf(group) === viewKey) throw new GroupTakenError();
      // a tab or a group a person starts themselves (MEMBER_TABS, MEMBER_GROUPS): their passkey (the genesis signature
      // proved it) must be a joined member of a record here that is not a tab; found by folding, checked again inside
      // the transaction below
      const pkh = state.members[0]!.pkh!;
      const isTab = state.tab === true;
      const what = isTab ? "a tab" : "a group this way";
      // a fresh start names its closed tab (signed): that tab, and only it, is the source, whatever else the starter is
      // in; one fresh tab per closed one, however it is created
      const from = state.tab_from ?? null;
      if (from && !this.tabTables) throw new TabStartError("not_eligible", "Starting a tab fresh isn't switched on on this server.");
      if (from) await this.freshSource(from, pkh);
      // the kind's own switch, here too (the caller checked it): a group with no key or code only with MEMBER_GROUPS
      if (own && !(isTab ? this.tabTables : this.groupTables)) throw new TabStartError("not_eligible", `Starting ${what} isn't switched on on this server.`);
      const source = own && !from ? await this.startSource(pkh) : null;
      if (own && !from && !source) throw new TabStartError("not_eligible", `Only someone who is in a group on this server can start ${what}.`);
      // only now: whether an id is taken or a link is known here is no answer for someone who may not start one
      if (this.groupExists(group)) throw new GroupTakenError();
      // the link the person already uses may come in by their passkey alone: into a tab, or into a group they start
      // themselves (one passkey check for both); anything else keeps the rule as it was
      const coverage = isTab || own ? state : undefined;
      await this.checkSessionKeys(group, genesis, undefined, coverage);
      // MEMBER_GROUPS: a person added by their passkey (no join link) is someone the creator shares a group with here
      const named = state.invites.filter((i) => i.pkh !== undefined);
      if (named.length) {
        if (!this.groupTables) throw new ChainError("bad_shape", "adding people by their passkey isn't switched on on this server");
        for (const g of this.groupsOfPkh(pkh)) await this.rights(g).catch(() => undefined);
        this.sharedNow(state, pkh);
      }
      const json = canonical(genesis);
      const once = !!own?.once && isTab && !from;
      if (once) await this.tabsOf(pkh); // folds them; decided below
      this.transaction(() => {
        // decided here, with no await before the commit: a revoke, the same key taken elsewhere, or a start on another
        // device that got in since the checks above counts
        this.sessionKeysNow(group, genesis, false, coverage);
        if (named.length) this.sharedNow(state, pkh);
        // the page that started it didn't know of one with this friend (another browser's): that one, not a second
        if (once) {
          const key = nameKey(state.members[1]!.name);
          const have = this.tabsNow(pkh).filter((t) => !t.closed && nameKey(t.with) === key);
          if (have.length) throw new HaveTabError(have);
        }
        let sourceGroup = from?.group ?? source?.group ?? "";
        let sourceSeq = 0;
        if (from) {
          // again inside the transaction: of two starts from one closed tab, exactly one gets past this
          const now = this.facts.get(from.group)?.state;
          this.freshCheck(now, from, pkh);
          this.db.prepare("INSERT INTO tab_successors (source_group, group_id, pkh) VALUES (?, ?, ?)").run(from.group, group, pkh);
          sourceSeq = now!.head.seq;
        } else if (own && source) {
          // in the same transaction as the creation, so neither a removal since the fold nor a request racing this one
          // gets past it: the state in `facts` is what every committed append left (single process), and the counts see
          // every row committed before. Rolling window: a start at time t counts until t + windowMs (exclusive).
          const now = this.facts.get(source.group)?.state;
          if (!now || !eligible(now, pkh)) {
            throw new TabStartError("not_eligible", `Only someone who is in a group on this server can start ${what}.`);
          }
          sourceGroup = source.group;
          sourceSeq = now.head.seq;
        }
        if (own) {
          // tabs and groups are counted apart, each with its own caps
          const table = isTab ? "tab_starts" : "group_starts";
          const things = isTab ? "tabs" : "groups";
          const since = own.at - own.caps.windowMs;
          const mine = this.starts(table, pkh, since);
          const all = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE created_at > ?`).get(since) as { n: number | bigint }).n);
          if (mine.total >= own.caps.total) throw new TabStartError("limit", `You have started ${own.caps.total} ${things} on this server, the most one person can.`);
          if (mine.recent >= own.caps.perPerson) throw new TabStartError("limit", `You started ${own.caps.perPerson} ${things} in the last 24 hours. Try again tomorrow.`);
          if (all >= own.caps.server) throw new TabStartError("limit", `Too many ${things} were started on this server in the last 24 hours. Try again later.`);
          this.db
            .prepare(`INSERT INTO ${table} (pkh, group_id, created_at, source_group, source_seq) VALUES (?, ?, ?, ?, ?)`)
            .run(pkh, group, own.at, sourceGroup, sourceSeq);
        }
        if (code) {
          const used = this.db
            .prepare("UPDATE create_codes SET used_at = ?, used_group = ? WHERE code_hash = ? AND used_at IS NULL")
            .run(code.at, group, code.hash);
          if (Number(used.changes) !== 1) throw new CreateCodeError();
        }
        admit?.();
        this.db.prepare("INSERT INTO groups (id, view_key, created_at) VALUES (?, ?, ?)").run(group, viewKey, createdAt);
        this.insertEvent(group, genesis, state.head.hash, json);
      });
      const bytes = Buffer.byteLength(json);
      this.remember(group, state, { state: light(state), bytes, by: new Map([[genesis.actor, { events: 1, bytes }]]) });
      return state;
    });
  }

  /**
   * Appends one event, serialised per group. `build` gets the latest state and returns the signed event (or throws,
   * e.g. StaleError); the event is verified by applyEvent BEFORE the INSERT. Nothing is written on any error.
   * `linkProof`: with a delegate of a connector link the person already uses in another group (checkSessionKeys).
   * `admit`: as in createGroup.
   */
  async append(
    group: string,
    build: (state: State) => Promise<SignedEvent>,
    opts: { linkProof?: B64; tabCoverage?: boolean; joinCoverage?: boolean; admit?: () => void } = {},
  ): Promise<{ event: SignedEvent; state: State; previous: State }> {
    return this.mutex.run(group, async () => {
      const previous = await this.state(group);
      const event = await build(previous);
      if (event.group !== group) throw new ChainError("bad_shape", "The event is for another group.");
      const state = await applyEvent(previous, event);
      // a join that brings the person's own Claude link (MEMBER_GROUPS, "join through Claude"): decided on the state the
      // join makes, where the joiner's passkey is theirs; any other event as before (a tab's delegate: the tab before it)
      const coverage = event.type === "join" ? (opts.joinCoverage ? state : undefined) : opts.tabCoverage ? previous : undefined;
      const { proven } = await this.checkSessionKeys(group, event, opts.linkProof, coverage);
      const json = canonical(event);
      const bytes = Buffer.byteLength(json);
      const before = this.facts.get(group)!; // state() above left it, and the group's lock is ours
      this.checkRoom(before, event, bytes);
      this.transaction(() => {
        this.sessionKeysNow(group, event, proven, coverage);
        opts.admit?.();
        this.insertEvent(group, event, state.head.hash, json);
      });
      this.remember(group, state, this.grown(before, state, event.actor, bytes));
      this.tell(group, [event], previous, state);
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
      const done: Array<{ event: SignedEvent; hash: B64; json: string }> = [];
      let facts = this.facts.get(group)!;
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
        const json = canonical(event);
        const bytes = Buffer.byteLength(json);
        this.checkRoom(facts, event, bytes);
        facts = this.grown(facts, next, event.actor, bytes);
        working = next;
        done.push({ event, hash: next.head.hash, json });
        return next;
      };
      try {
        await build(previous, apply);
      } finally {
        open = false;
      }
      if (done.length > 0) {
        this.transaction(() => {
          for (const { event, hash, json } of done) this.insertEvent(group, event, hash, json);
        });
        this.remember(group, working, facts);
        this.tell(group, done.map((d) => d.event), previous, working);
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
   * Where one page ends: at most `limit` events after `after` (seq) and about `bytes` bytes of them (always at least
   * one), the head, and whether more follow. Sizes only: no event is read.
   */
  pageAfter(group: string, after: number, limit: number, bytes: number): { to: number; head: Head; more: boolean } {
    const last = this.db.prepare("SELECT seq, hash, json_extract(json, '$.ts') AS ts FROM events WHERE group_id = ? ORDER BY seq DESC LIMIT 1").get(group) as
      | { seq: number; hash: string; ts: string }
      | undefined;
    if (!last) throw new NotFoundError();
    const rows = this.db.prepare("SELECT seq, octet_length(json) AS size FROM events WHERE group_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(group, after, limit + 1) as Array<{
      seq: number;
      size: number;
    }>;
    let n = 0;
    for (let sum = 0; n < rows.length && n < limit; n++) {
      sum += rows[n]!.size;
      if (n > 0 && sum > bytes) break;
    }
    return { to: n ? rows[n - 1]!.seq : after, head: { seq: last.seq, hash: last.hash, ts: last.ts }, more: n < rows.length };
  }

  /** The stored JSON of the events after `after`, up to `to`, a few at a time. */
  *storedJson(group: string, after: number, to: number): Generator<string> {
    const step = this.db.prepare("SELECT seq, json FROM events WHERE group_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 4");
    for (let at = after; at < to; ) {
      const rows = step.all(group, at, to) as Array<{ seq: number; json: string }>;
      if (!rows.length) return;
      for (const row of rows) yield row.json;
      at = rows[rows.length - 1]!.seq;
    }
  }

  /** One page as events (pageAfter). */
  eventsAfter(group: string, after: number, limit: number, bytes = Number.MAX_SAFE_INTEGER): { events: SignedEvent[]; head: Head; more: boolean } {
    const { to, head, more } = this.pageAfter(group, after, limit, bytes);
    return { events: [...this.storedJson(group, after, to)].map((json) => JSON.parse(json) as SignedEvent), head, more };
  }
}

/** The member of `st` with this pkh, when they joined and were not removed, and `st` is not a tab. A tab is never a
 * source for an ordinary start (a closed one is, named in the genesis: freshCheck). */
/** A key an event brings that another record holds may come in by passkey alone (coverageNow): a delegate into a tab,
 * a genesis the caller passed `coverage` for (a tab's, or a group a person starts themselves), or a join the caller
 * passed it for (MEMBER_GROUPS: a person joins with the passkey and the Claude link they already use). */
function coverable(event: SignedEvent, coverage: State | undefined): boolean {
  if (!coverage) return false;
  return event.type === "genesis" || event.type === "join" || (event.type === "delegate" && coverage.tab === true);
}

function eligible(st: State, pkh: B64): MemberId | null {
  if (st.tab) return null;
  const m = st.members.find((x) => x.pkh === pkh);
  return m && m.joined_seq !== null && m.removed_seq === null ? m.id : null;
}
