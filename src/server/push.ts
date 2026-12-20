/**
 * Phone notifications (Web Push). On only when the server has a VAPID key (VAPID_PRIVATE_KEY); without one nothing
 * here runs, no file is made and GET /api/config has no `push_key`, so the page shows nothing about it.
 *
 * - Its own SQLite file next to the record (pushDbPath: `chit.sqlite` -> `chit-push.sqlite`), on its own connection
 *   with a BUSY_MS busy timeout: nothing here ever takes the record's write lock, and a locked push file costs at
 *   most BUSY_MS of the event loop before the work is tried again later. Not part of any record: no event, fold or
 *   hash changes, and losing the file only means phones turn notifications on again.
 * - Subscriptions (`push_subs`): one row per group + endpoint (a device), for a member of that group, with the
 *   member's choice: "all" (everything new) or "balance" (only what changes my balance). Reached with the group's
 *   view key, as reads are; a new device also needs the member's own proof (a device token, or one passkey check:
 *   proof.ts); no call ever removes or takes over another device's row (see subscribe). At most
 *   DEVICES_PER_MEMBER per member and DEVICES_PER_GROUP per group: past that, a new device is refused. Removed from
 *   the device itself (its exact endpoint), when the member is removed, or when the push service answers 404/410.
 * - The endpoint is a URL a client hands us and the server POSTs to, so only https to the push services browsers use
 *   is taken (pushService): Apple, Google FCM, Mozilla, Windows; no other port, no user info, no fragment, exactly as
 *   the URL parser writes it, and the POST never follows a redirect. A test may add its own origin through
 *   StartOptions, never through the environment.
 * - Off the write path: an append (any route: REST, every MCP write, an import, an amend) only notes its group in
 *   memory (`noted`, no SQLite, no await). The group's window closes QUIET_MS after its last entry or MAX_WAIT_MS
 *   after its first, after the write has returned; then everything logged since the group's cursor (`push_cursor`:
 *   the last seq handed to push) becomes ONE outbox row per device and the cursor moves to the head, in one
 *   transaction. A crash between a commit and that hand-over loses nothing: on start every subscribed group is
 *   handed over from its cursor (start). A group's first device, and a group with no cursor yet, start at the head:
 *   nothing from before is ever announced.
 * - Sending (`push_outbox`): each message is built at send time from the stored events (push-text.ts, nothing of it
 *   is kept), encrypted (RFC 8291) and signed (RFC 8292), with a SEND_TIMEOUT_MS timeout. 429, 5xx or no answer: tried
 *   again after RETRY_MS (the last wait repeats), for up to MAX_AGE_MS. The machine may sleep when idle: a stop hands
 *   every open window over and tries every waiting row once (also those waiting for a later try) within its
 *   deadline, and a start tries every waiting row once. A send the push service took is never sent again, except when
 *   the machine stopped between its answer and our note of it. Sent more than LATE_MS after it was logged, a message
 *   says the day it was logged.
 * - A payment found on chain (CHAIN_LOOKUP, onchain.ts): one outbox row per device of the payee (`kind` "chain", the
 *   payment's seq), its words built at send time from what the lookup stored (chainText); nothing of it is kept here.
 *   An older server reading such a row sends it as the payment itself ("Ben paid you").
 * - Logs: one line per send with the service's name ("apple", "fcm", ...), the status and the time. Never an endpoint,
 *   a key or a message's text.
 */
import { DatabaseSync } from "node:sqlite";
import { openRequests, sameSide, type Owed } from "../core/requests.ts";
import type { MemberId, SignedEvent, State } from "../core/types.ts";
import { WriteLimiter } from "./limits.ts";
import { messageFor, placeName, type NotifyMode } from "./push-text.ts";
import { KeyedMutex, type Store } from "./store.ts";
import { encryptPush, isP256Point, unb64u, Vapid, vapidKeys } from "./webpush.ts";

/** A burst closes this long after its last entry (an assistant logging receipts one call at a time). */
export const QUIET_MS = 20_000;
/** ... or this long after its first, whichever comes first. */
export const MAX_WAIT_MS = 120_000;
/** One POST to a push service may take this long. */
export const SEND_TIMEOUT_MS = 10_000;
/** Waits before the next try after a 429, a 5xx or no answer; the last one repeats until MAX_AGE_MS. */
export const RETRY_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000];
/** A message not delivered within this of its logging is dropped (the push service down for a day, or no visit
 * woke the machine). */
export const MAX_AGE_MS = 24 * 3_600_000;
/** A message sent this long after its first entry was logged says the day it was logged. */
export const LATE_MS = 3 * 3_600_000;
/** How long a push service may keep a message for an offline phone (seconds). */
export const PUSH_TTL_S = 12 * 3600;
export const DEVICES_PER_MEMBER = 10;
export const DEVICES_PER_GROUP = 60;
/** Subscribe calls per member and group per hour, each proved theirs (or from their own device). */
export const SUBSCRIBES_PER_HOUR = 30;
export const ENDPOINT_MAX = 1024;
/** The push file's busy timeout (ms): push waits at most this long for a lock, then tries again later. */
export const BUSY_MS = 50;
/** The first wait before trying again after the push file was busy or failed; it doubles up to a minute. */
export const BUSY_RETRY_MS = 500;

/** The push file for a record at `dbPath`: beside it, its own file. */
export function pushDbPath(dbPath: string): string {
  if (dbPath === ":memory:") return ":memory:";
  return dbPath.endsWith(".sqlite") ? `${dbPath.slice(0, -".sqlite".length)}-push.sqlite` : `${dbPath}-push`;
}

/** The push services browsers use (Apple's own doc: allow *.push.apple.com). Hostnames only; https on 443 only. */
const PUSH_HOSTS: Array<{ service: string; exact?: string; suffix?: string }> = [
  { service: "apple", suffix: ".push.apple.com" },
  { service: "fcm", exact: "fcm.googleapis.com" },
  { service: "fcm", exact: "android.googleapis.com" },
  { service: "mozilla", suffix: ".push.services.mozilla.com" },
  { service: "windows", suffix: ".notify.windows.com" },
];

/**
 * The push service an endpoint belongs to, or null when the server will not POST there. `testOrigins`: exact origins
 * a test allows besides (its fake push service on localhost), from StartOptions only.
 */
export function pushService(endpoint: unknown, testOrigins: readonly string[] = []): { url: URL; service: string } | null {
  if (typeof endpoint !== "string" || endpoint.length > ENDPOINT_MAX) return null;
  // no spaces, control characters or backslashes anywhere: a URL a browser hands out has none
  if (/[\s\\\u0000-\u001f\u007f-\u009f]/.test(endpoint)) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  // exactly as the parser writes it back: no ":443", no upper-case or percent-encoded host, no dot tricks
  if (url.href !== endpoint || url.username || url.password || url.hash) return null;
  if (testOrigins.includes(url.origin)) return { url, service: "test" };
  if (url.protocol !== "https:" || url.port !== "") return null;
  const host = url.hostname;
  if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.endsWith(".") || host.includes("..")) return null;
  for (const h of PUSH_HOSTS) {
    if (h.exact !== undefined ? host === h.exact : host.endsWith(h.suffix!) && host.length > h.suffix!.length) return { url, service: h.service };
  }
  return null;
}

/** A refusal the page shows as it is (status + plain sentence). */
export class PushError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "PushError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

/** Event types a notification can be about (the rest: invites, links, confirmations, boxes, ways to be paid, never). */
const NOTABLE = new Set(["expense", "payment", "void", "cash", "assumption", "join", "remove_member", "close"]);
const MEMBER_ID = /^m[1-9][0-9]{0,5}$/;
const MODES = new Set<NotifyMode>(["all", "balance"]);
const OUT_COLS = "id, sub_id, group_id, from_seq, to_seq, created_at, attempts, kind";

interface SubRow {
  id: number;
  group_id: string;
  member: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  mode: string;
}

interface OutRow {
  id: number;
  sub_id: number;
  group_id: string;
  from_seq: number;
  to_seq: number;
  created_at: number;
  attempts: number;
  /** null: what the group logged from from_seq to to_seq; "chain": the payment from_seq was found on chain */
  kind: string | null;
}

type Timer = ReturnType<typeof setTimeout>;

export interface PusherOptions {
  store: Store;
  /** the push file (pushDbPath of the record's path) */
  path: string;
  /** VAPID_PRIVATE_KEY: base64url of the 32-byte P-256 scalar */
  privateKey: string;
  /** the server's public https origin: the VAPID contact claim (never an email) */
  publicOrigin: string;
  now?: () => number;
  log?: (line: Record<string, string | number | boolean>) => void;
  fetchImpl?: typeof fetch;
  /** tests only (StartOptions): origins taken as push endpoints besides the push services */
  testOrigins?: string[];
  quietMs?: number;
  maxWaitMs?: number;
  sendTimeoutMs?: number;
  retryMs?: number[];
  maxAgeMs?: number;
}

/** A row's number from node:sqlite (an INTEGER may come back as a bigint). */
const n = (v: unknown) => Number(v);

function later(fn: () => void, ms: number): Timer {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return t;
}

/** `p`, or nothing more to wait for after `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let t: Timer | undefined;
  await Promise.race([p.catch(() => {}), new Promise<void>((resolve) => (t = setTimeout(resolve, Math.max(0, ms))))]);
  clearTimeout(t);
}

/** "16 Dec": the day an event was logged, in the zone it names (an expense's place), else UTC. */
export function loggedDay(e: SignedEvent | undefined, fallback: number): string {
  const at = new Date(e ? Date.parse(e.ts) : fallback);
  const tz = e && typeof (e.body as { tz?: unknown }).tz === "string" ? (e.body as { tz: string }).tz : "UTC";
  for (const timeZone of [tz, "UTC"]) {
    try {
      return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone }).format(at);
    } catch {
      // not a zone this runtime knows: UTC
    }
  }
  return at.toISOString().slice(0, 10);
}

function live(state: State, member: string): boolean {
  const m = state.members.find((x) => x.id === member);
  return !!m && m.joined_seq !== null && m.removed_seq === null;
}

export class Pusher {
  /** the applicationServerKey the page subscribes with */
  readonly publicKey: string;
  private readonly store: Store;
  private readonly db: DatabaseSync;
  private readonly vapid: Vapid;
  private readonly now: () => number;
  private readonly log: (line: Record<string, string | number | boolean>) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly testOrigins: string[];
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly sendTimeoutMs: number;
  private readonly retryMs: number[];
  private readonly maxAgeMs: number;
  private readonly limiter: WriteLimiter;
  /** groups with at least one device, in memory: the append hook needs no SQLite */
  private readonly subscribed = new Set<string>();
  /** open windows (a burst being collected, or a hand-over waiting to be tried again) */
  private readonly windows = new Map<string, { quiet?: Timer; cap?: Timer }>();
  /** one hand-over at a time per group */
  private readonly lanes = new KeyedMutex();
  /** hand-overs under way */
  private readonly work = new Set<Promise<void>>();
  /** per group: the last wait before trying a hand-over again (the push file was busy) */
  private readonly busyWait = new Map<string, number>();
  private sending: Promise<void> | null = null;
  private again = false;
  /** the next drain tries every waiting row once, whatever its next try (on start and on stop) */
  private sweep = false;
  private retryTimer: Timer | undefined;
  private readonly stop = new AbortController();
  /** past the stop's deadline: nothing new is handed over or sent */
  private stopping = false;
  /** the push file is closed */
  private closed = false;
  /** CHAIN_LOOKUP: the words for a payment found on chain (onchain.ts foundMessage), read at send time */
  chainText: ((group: string, seq: number, state: State) => { title: string; body: string } | null) | undefined;
  /** what a payment request stands for at send time (core/requests.ts owedNow at the market's rates); absent: the
   * request is told without a figure */
  owedOn: ((state: State, from: MemberId, to: MemberId) => Promise<Owed>) | undefined;

  constructor(o: PusherOptions) {
    this.vapid = new Vapid(vapidKeys(o.privateKey), o.publicOrigin);
    this.publicKey = this.vapid.keys.publicKey;
    this.store = o.store;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.testOrigins = o.testOrigins ?? [];
    this.quietMs = o.quietMs ?? QUIET_MS;
    this.maxWaitMs = o.maxWaitMs ?? MAX_WAIT_MS;
    this.sendTimeoutMs = o.sendTimeoutMs ?? SEND_TIMEOUT_MS;
    this.retryMs = o.retryMs?.length ? o.retryMs : RETRY_MS;
    this.maxAgeMs = o.maxAgeMs ?? MAX_AGE_MS;
    this.limiter = new WriteLimiter(SUBSCRIBES_PER_HOUR, this.now);
    // never waits longer than BUSY_MS for a lock, not while setting up either
    this.db = new DatabaseSync(o.path, { timeout: BUSY_MS });
    try {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = FULL");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS push_subs (
          id INTEGER PRIMARY KEY,
          group_id TEXT NOT NULL,
          member TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          mode TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (group_id, endpoint)
        );
        CREATE TABLE IF NOT EXISTS push_cursor (
          group_id TEXT PRIMARY KEY,
          seq INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_outbox (
          id INTEGER PRIMARY KEY,
          sub_id INTEGER NOT NULL,
          group_id TEXT NOT NULL,
          from_seq INTEGER NOT NULL,
          to_seq INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL,
          next_at INTEGER NOT NULL
        );
      `);
      // a message about a payment found on chain (CHAIN_LOOKUP): added to a file an older server made
      const cols = this.db.prepare("PRAGMA table_info(push_outbox)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "kind")) this.db.exec("ALTER TABLE push_outbox ADD COLUMN kind TEXT");
      // MEMBER_GROUPS: whether the person's own passkey proved this device theirs (1), as every new device has had to
      // since the proof rule; rows from before it are null and never get a message about another group
      const subCols = this.db.prepare("PRAGMA table_info(push_subs)").all() as Array<{ name: string }>;
      if (!subCols.some((c) => c.name === "proved")) this.db.exec("ALTER TABLE push_subs ADD COLUMN proved INTEGER");
      for (const r of this.db.prepare("SELECT DISTINCT group_id FROM push_subs").all() as Array<{ group_id: string }>) this.subscribed.add(r.group_id);
    } catch (error) {
      this.db.close();
      throw error;
    }
    o.store.onAppend((a) => this.noted(a.group, a.events));
  }

  /**
   * On boot: every subscribed group is handed over from its cursor (what a crash left between a commit and its
   * hand-over goes out once; a group with no cursor starts at its head), then every waiting row is tried once: the
   * machine may have slept through its next try.
   */
  start(): void {
    this.track(
      (async () => {
        for (const group of [...this.subscribed]) await this.handOver(group);
        this.sweep = true;
        this.kick();
      })(),
    );
  }

  /**
   * Before a graceful stop, within `ms`: every open window is handed over and every waiting row tried once, also
   * those waiting for a later try. Then what is still out is cut off; a send that came back is noted first (a 2xx is
   * not sent again), the rest stays for the next start.
   */
  async close(ms = 3000): Promise<void> {
    if (this.stopping || this.closed) return;
    const until = Date.now() + ms;
    for (const group of [...this.windows.keys()]) this.closeWindow(group);
    await within(this.idle(), until - Date.now());
    this.sweep = true;
    this.kick();
    await within(this.idle(), until - Date.now());
    this.stopping = true;
    this.stop.abort();
    await within(this.idle(), 500);
    this.shut();
  }

  /** Tests: stop as a crash would. Timers dropped, nothing handed over or sent, the file closed. */
  abandon(): void {
    this.stopping = true;
    this.stop.abort();
    this.shut();
  }

  /** Resolves once no hand-over is under way and nothing is being sent. */
  async idle(): Promise<void> {
    for (;;) {
      if (this.work.size) await Promise.allSettled([...this.work]);
      else if (this.sending) await this.sending.catch(() => {});
      else return;
    }
  }

  /** Sends what is due now, then resolves (tests; start() does the same on boot). */
  async flush(): Promise<void> {
    this.kick();
    await this.idle();
  }

  // ---------------------------------------------------------------- subscriptions (the page, with the view key)

  /**
   * POST /api/g/:g/push: {member, endpoint, keys: {p256dh, auth}, mode}. The view key was checked by the caller.
   *
   * The view key is shared by everyone in the group, so it is no proof of who someone is: a new device needs the
   * member's own proof (`prove`: the member this request's device token or passkey answer stands for, null without
   * one), so nobody fills up another's devices. Nothing here removes or takes over another device: a new device past a
   * cap is refused (never someone else's pushed out), and a device's row changes only when the request carries that
   * subscription's own keys (`p256dh`, `auth`), which only the browser holding it has (and this server). With them it
   * may change its mode with no other proof, and with the proof its member: one phone shared by two members gets the
   * notifications of whoever turned them on last there.
   */
  async subscribe(group: string, body: unknown, prove: () => Promise<MemberId | null>): Promise<{ on: true; mode: NotifyMode; member: MemberId }> {
    if (!isObj(body) || !isObj(body.keys)) throw new PushError(400, "body must be {member, endpoint, keys: {p256dh, auth}, mode}");
    const { member, endpoint, mode } = body;
    const keys = body.keys;
    const target = pushService(endpoint, this.testOrigins);
    if (!target) throw new PushError(400, "That isn't a push address this server sends to.");
    if (typeof mode !== "string" || !MODES.has(mode as NotifyMode)) throw new PushError(400, 'mode must be "all" or "balance"');
    if (typeof member !== "string" || !MEMBER_ID.test(member)) throw new PushError(400, "member must be a member id like m2");
    const p256dh = key(keys.p256dh);
    const auth = key(keys.auth);
    if (!p256dh || !isP256Point(p256dh) || !auth || auth.length !== 16) throw new PushError(400, "The browser's push keys are not readable.");
    const p256dhText = keys.p256dh as string;
    const authText = keys.auth as string;
    let state: State;
    try {
      state = await this.store.rights(group);
    } catch {
      throw new PushError(409, "This group can't take notifications now.");
    }
    const m = state.members.find((x) => x.id === member);
    if (!m || m.joined_seq === null || m.removed_seq !== null) throw new PushError(400, "Only someone who is in the group can get its notifications.");
    // the same device (its own push keys) for the same person changes only its choice; anything else needs that person
    const same = (row: { member: string; p256dh: string; auth: string } | undefined) => row?.member === member && row.p256dh === p256dhText && row.auth === authText;
    const here = () => this.db.prepare("SELECT id, member, p256dh, auth FROM push_subs WHERE group_id = ? AND endpoint = ?").get(group, target.url.href) as { id: number; member: string; p256dh: string; auth: string } | undefined;
    let known: ReturnType<typeof here>;
    this.storage(() => (known = here()));
    const proving = !same(known);
    if (proving) {
      const who = await prove();
      if (who === null) throw new PushError(401, "Turning notifications on now asks for your passkey once. Reload this page, then tap Notify me again.", "prove");
      if (who !== member) throw new PushError(403, `That passkey isn't ${m.name}'s in this group.`);
    }
    if (!this.limiter.take(`${group}:${member}`)) throw new PushError(429, "Too many changes to notifications in this group in the last hour. Try again later.");
    const url = target.url.href;
    const roomFor = () => {
      const mine = n((this.db.prepare("SELECT COUNT(*) AS c FROM push_subs WHERE group_id = ? AND member = ?").get(group, member) as { c: number }).c);
      if (mine < DEVICES_PER_MEMBER) return;
      throw new PushError(
        409,
        `${m.name} already gets notifications on ${DEVICES_PER_MEMBER} devices in this group. Turn them off on one you no longer use; a phone that was reset drops out by itself after the next message.`,
      );
    };
    this.storage(() =>
      this.tx(() => {
        const had = here();
        if (had) {
          // the device's own row: only with its own keys (an endpoint seen somewhere is not enough)
          if (had.p256dh !== p256dhText || had.auth !== authText) {
            throw new PushError(409, "Notifications on this device were turned on with other keys. Turn them off, then on again.");
          }
          if (had.member !== member) roomFor();
          this.db.prepare("UPDATE push_subs SET member = ?, mode = ? WHERE id = ?").run(member, mode, n(had.id));
          if (proving) this.db.prepare("UPDATE push_subs SET proved = 1 WHERE id = ?").run(n(had.id));
          return;
        }
        roomFor();
        const all = n((this.db.prepare("SELECT COUNT(*) AS c FROM push_subs WHERE group_id = ?").get(group) as { c: number }).c);
        if (all >= DEVICES_PER_GROUP) throw new PushError(409, `This group already has notifications on ${DEVICES_PER_GROUP} devices. Turn some off first.`);
        this.db
          .prepare("INSERT INTO push_subs (group_id, member, endpoint, p256dh, auth, mode, created_at, proved) VALUES (?, ?, ?, ?, ?, ?, ?, 1)")
          .run(group, member, url, p256dhText, authText, mode, this.now());
        // the group's first device starts at the head: nothing from before is ever announced
        if (all === 0) this.setCursor(group, state.head.seq);
      }),
    );
    this.subscribed.add(group);
    return { on: true, mode: mode as NotifyMode, member };
  }

  /** DELETE /api/g/:g/push: {endpoint}. Only that device (its exact endpoint), only in this group. */
  unsubscribe(group: string, body: unknown): { on: false } {
    if (!isObj(body) || typeof body.endpoint !== "string") throw new PushError(400, "body must be {endpoint}");
    const endpoint = body.endpoint;
    this.storage(() => {
      const row = this.db.prepare("SELECT id FROM push_subs WHERE group_id = ? AND endpoint = ?").get(group, endpoint) as { id: number } | undefined;
      if (row) this.tx(() => this.deleteSub(n(row.id)));
      this.recount(group);
    });
    return { on: false };
  }

  /** POST /api/g/:g/push/check: {endpoint} -> what this device gets here. */
  check(group: string, body: unknown): { on: boolean; mode?: NotifyMode; member?: MemberId } {
    if (!isObj(body) || typeof body.endpoint !== "string") throw new PushError(400, "body must be {endpoint}");
    const endpoint = body.endpoint;
    let row: { member: string; mode: string } | undefined;
    this.storage(() => {
      row = this.db.prepare("SELECT member, mode FROM push_subs WHERE group_id = ? AND endpoint = ?").get(group, endpoint) as { member: string; mode: string } | undefined;
    });
    return row ? { on: true, mode: row.mode as NotifyMode, member: row.member } : { on: false };
  }

  /** How many devices get notifications in a group (tests, the startup line). */
  count(group?: string): number {
    const row = (group === undefined ? this.db.prepare("SELECT COUNT(*) AS c FROM push_subs").get() : this.db.prepare("SELECT COUNT(*) AS c FROM push_subs WHERE group_id = ?").get(group)) as { c: number };
    return n(row.c);
  }

  /** Waiting work, for tests: open windows and outbox rows. */
  pending(): { windows: number; outbox: number } {
    return { windows: this.windows.size, outbox: n((this.db.prepare("SELECT COUNT(*) AS c FROM push_outbox").get() as { c: number }).c) };
  }

  /**
   * CHAIN_LOOKUP: the payment `seq` was found on chain; one message to each device of the payee (a payment to them
   * moves their balance, so both choices take it). Whether any row was made; a busy push file drops it.
   */
  /**
   * MEMBER_GROUPS: `member` of the new `group` was added by their passkey (`pkh`), no join link: one message to each
   * device they turned notifications on with, in any group they are in ("Ana added you to Rio Carnival"). A row per
   * device, `kind` "added", the new group's id and the member's number; the words are built at send time, and only
   * while the invite still waits for that same passkey.
   */
  async added(group: string, member: MemberId, pkh: string): Promise<boolean> {
    if (this.stopping || this.closed) return false;
    const where = await this.store.membersOfPkh(pkh);
    let made = 0;
    try {
      this.tx(() => {
        const add = this.db.prepare("INSERT INTO push_outbox (sub_id, group_id, from_seq, to_seq, created_at, attempts, next_at, kind) VALUES (?, ?, ?, ?, ?, 0, ?, 'added')");
        const seen = new Set<string>();
        for (const w of where) {
          // only a device the person's own passkey proved theirs: this message is about another group
          const subs = this.db.prepare("SELECT id, endpoint FROM push_subs WHERE group_id = ? AND member = ? AND proved = 1").all(w.group, w.member) as Array<{ id: number; endpoint: string }>;
          for (const sub of subs) {
            if (seen.has(sub.endpoint)) continue; // one message per device, however many groups it follows
            seen.add(sub.endpoint);
            const no = Number(member.slice(1));
            add.run(n(sub.id), group, no, no, this.now(), this.now());
            made++;
          }
        }
      });
    } catch {
      return false;
    }
    if (made) this.kick();
    return made > 0;
  }

  chainFound(group: string, seq: number, payee: MemberId): boolean {
    if (this.stopping || this.closed || !this.subscribed.has(group)) return false;
    let made = 0;
    try {
      this.tx(() => {
        const subs = this.db.prepare("SELECT id FROM push_subs WHERE group_id = ? AND member = ?").all(group, payee) as Array<{ id: number }>;
        const add = this.db.prepare("INSERT INTO push_outbox (sub_id, group_id, from_seq, to_seq, created_at, attempts, next_at, kind) VALUES (?, ?, ?, ?, ?, 0, ?, 'chain')");
        for (const sub of subs) {
          add.run(n(sub.id), group, seq, seq, this.now(), this.now());
          made++;
        }
      });
    } catch {
      return false;
    }
    if (made) this.kick();
    return made > 0;
  }

  // ---------------------------------------------------------------- bursts

  /** The append hook, inside the write: memory and timers only. Everything else runs after the write returned. */
  private noted(group: string, events: SignedEvent[]): void {
    if (this.stopping || !this.subscribed.has(group) || !events.some((e) => NOTABLE.has(e.type))) return;
    const w = this.windows.get(group) ?? {};
    clearTimeout(w.quiet);
    w.quiet = later(() => this.closeWindow(group), this.quietMs);
    if (!w.cap) w.cap = later(() => this.closeWindow(group), this.maxWaitMs);
    this.windows.set(group, w);
  }

  private closeWindow(group: string): void {
    const w = this.windows.get(group);
    if (w) {
      clearTimeout(w.quiet);
      clearTimeout(w.cap);
      this.windows.delete(group);
    }
    this.track(this.handOver(group));
  }

  private track(p: Promise<void>): void {
    const done = p.catch(() => {}).finally(() => this.work.delete(done));
    this.work.add(done);
  }

  /**
   * Everything the group logged after its cursor becomes one outbox row per device, and the cursor moves to the head,
   * in one transaction. The devices of members no longer in go. No cursor yet: it starts at the head, announcing
   * nothing. The push file busy or failing: tried again later, the cursor keeps what is owed.
   */
  private handOver(group: string): Promise<void> {
    return this.lanes.run(group, async () => {
      if (this.stopping || this.closed) return;
      let state: State;
      try {
        state = await this.store.state(group);
      } catch {
        return; // a group whose record does not verify says nothing
      }
      if (this.stopping || this.closed) return;
      try {
        const head = state.head.seq;
        const cursor = this.cursorOf(group);
        const events = cursor === null || cursor >= head ? [] : this.eventsIn(group, cursor + 1, head);
        const loggedAt = events.length ? Date.parse(events[0]!.ts) : this.now();
        const tell = events.some((e) => NOTABLE.has(e.type)) && !(loggedAt < this.now() - this.maxAgeMs);
        this.tx(() => {
          const subs = this.db.prepare("SELECT id, member FROM push_subs WHERE group_id = ?").all(group) as Array<{ id: number; member: string }>;
          const keep = subs.filter((s) => live(state, s.member));
          for (const s of subs) if (!keep.includes(s)) this.deleteSub(n(s.id));
          if (cursor !== null && tell) {
            const add = this.db.prepare("INSERT INTO push_outbox (sub_id, group_id, from_seq, to_seq, created_at, attempts, next_at) VALUES (?, ?, ?, ?, ?, 0, ?)");
            for (const s of keep) add.run(n(s.id), group, cursor + 1, head, Number.isFinite(loggedAt) ? loggedAt : this.now(), this.now());
          }
          if (cursor === null || cursor < head) this.setCursor(group, head);
        });
        this.recount(group);
        this.busyWait.delete(group);
      } catch {
        this.retryHandOver(group);
        return;
      }
      this.kick();
    });
  }

  /** The push file was busy (or failed): hand the group over again a little later, waiting longer each time. */
  private retryHandOver(group: string): void {
    if (this.stopping || this.closed) return;
    const wait = Math.min(60_000, (this.busyWait.get(group) ?? BUSY_RETRY_MS / 2) * 2);
    this.busyWait.set(group, wait);
    const w = this.windows.get(group) ?? {};
    clearTimeout(w.quiet);
    w.quiet = later(() => this.closeWindow(group), wait);
    this.windows.set(group, w);
  }

  // ---------------------------------------------------------------- sending

  private kick(): void {
    if (this.stopping || this.closed) return;
    if (this.sending) {
      this.again = true;
      return;
    }
    this.sending = this.drain().finally(() => {
      this.sending = null;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    });
  }

  private async drain(): Promise<void> {
    const sweep = this.sweep;
    this.sweep = false;
    let after = 0;
    try {
      for (;;) {
        if (this.closed || this.stop.signal.aborted) return;
        this.dropOld();
        // each row at most once per drain; a sweep (start, stop) takes every row, whatever its next try
        const due = (
          sweep
            ? this.db.prepare(`SELECT ${OUT_COLS} FROM push_outbox WHERE id > ? ORDER BY id LIMIT 8`).all(after)
            : this.db.prepare(`SELECT ${OUT_COLS} FROM push_outbox WHERE id > ? AND next_at <= ? ORDER BY id LIMIT 8`).all(after, this.now())
        ) as unknown as OutRow[];
        if (!due.length) break;
        after = n(due[due.length - 1]!.id);
        // a few at a time; one slow push service holds only its own rows
        await Promise.all(due.map((r) => this.sendRow(r).catch(() => this.quietly(() => this.forget(n(r.id))))));
      }
    } catch {
      this.scheduleRetry(BUSY_RETRY_MS); // the push file is busy or failing: the rows wait
      return;
    }
    this.scheduleRetry();
  }

  private scheduleRetry(wait?: number): void {
    clearTimeout(this.retryTimer);
    if (this.stopping || this.closed) return;
    let ms = wait;
    if (ms === undefined) {
      let next: number | null = null;
      try {
        const row = this.db.prepare("SELECT MIN(next_at) AS t FROM push_outbox").get() as { t: number | null };
        next = row.t === null ? null : n(row.t);
      } catch {
        next = this.now() + BUSY_RETRY_MS;
      }
      if (next === null) return;
      ms = Math.max(1000, next - this.now());
    }
    this.retryTimer = later(() => this.kick(), ms);
  }

  private async sendRow(row: OutRow): Promise<void> {
    const id = n(row.id);
    const sub = this.db.prepare("SELECT id, group_id, member, endpoint, p256dh, auth, mode FROM push_subs WHERE id = ?").get(n(row.sub_id)) as SubRow | undefined;
    if (!sub) return this.forget(id);
    const target = pushService(sub.endpoint, this.testOrigins);
    if (!target) return this.dropSub(sub);
    let state: State;
    try {
      state = await this.store.state(sub.group_id);
    } catch {
      return this.forget(id); // a group whose record does not verify says nothing
    }
    if (this.closed) return;
    if (!live(state, sub.member)) return this.dropSub(sub);
    const several = n((this.db.prepare("SELECT COUNT(*) AS c FROM push_subs WHERE endpoint = ?").get(sub.endpoint) as { c: number }).c) > 1;
    let msg: { title: string; body: string; open: number | null; n: number } | null;
    let added: { tag: string; url: string; gname: string } | null = null;
    if (row.kind === "added") {
      // added to a new group by their passkey: said while that invite still waits for this subscriber's very passkey
      const me = state.members.find((m) => m.id === sub.member);
      let st: State | null = null;
      try {
        st = await this.store.state(row.group_id);
      } catch {
        st = null;
      }
      if (this.closed) return;
      const member = `m${n(row.from_seq)}`;
      const open = st?.invites.find((i) => i.member === member && i.used_seq === null && i.pkh !== undefined && i.pkh === me?.pkh);
      // declined meanwhile, or already in that group as someone else: nothing to say
      const moot = !open || !me?.pkh || this.store.declined(me.pkh, row.group_id) || !!st?.members.some((m) => m.pkh === me.pkh && m.joined_seq !== null && m.removed_seq === null);
      // the starter as this person knows them, from a group they still share (none: no message)
      const starter = st?.members.find((m) => m.id === "m1")?.pkh ?? null;
      const known = st && open && !moot && me?.pkh && starter ? await this.store.knownAs(me.pkh, starter) : null;
      if (this.closed) return;
      msg = st && open && !moot && known ? { title: `${known.name} (${known.group}) added you to ${st.name}`, body: "Open Chit to join or decline. Until you join, you're invited, not in.", open: null, n: 1 } : null;
      // opens the start page, where the invite waits; never the new group's own address (no view key in a message)
      // tagged by the new group (the service worker takes chit-<group id> only), so a second one replaces it
      if (msg && st) added = { tag: `chit-${row.group_id}`, url: "/", gname: st.name.slice(0, 80) };
    } else if (row.kind === "chain") {
      // a payment found on chain: the words from what the lookup found, as it is now
      const found = this.chainText?.(sub.group_id, n(row.from_seq), state) ?? null;
      const where = several ? ` · ${placeName(state, sub.member).slice(0, 48)}` : "";
      msg = found ? { title: found.title, body: `${found.body}${where}`, open: n(row.from_seq), n: 1 } : null;
    } else {
      const events = this.eventsIn(sub.group_id, n(row.from_seq), n(row.to_seq));
      // long after it was logged (the machine slept, the service was down): say the day, so it isn't taken for now
      const late = this.now() - n(row.created_at) >= LATE_MS ? loggedDay(events[0], n(row.created_at)) : undefined;
      // a payment request to this reader's side: its figure as Settle up shows it now (a view; never stored)
      const owed = new Map<number, Owed>();
      for (const e of events) {
        if (e.type !== "assumption" || !e.body.request || e.body.request.cancel || !this.owedOn) continue;
        if (!sameSide(state, e.body.request.from, sub.member) || !openRequests(state).some((o) => o.seq === e.seq)) continue;
        try {
          owed.set(e.seq, await this.owedOn(state, e.body.request.from, e.body.said_by ?? e.actor));
        } catch {
          // the request is still told, without the figure
        }
      }
      if (this.closed) return;
      if (owed.size) {
        // the rates took a while: the record as it is now decides whether the ask still stands (paid meanwhile: not told)
        try {
          state = await this.store.state(sub.group_id);
        } catch {
          return this.forget(id);
        }
        if (this.closed) return;
        if (!live(state, sub.member)) return this.dropSub(sub);
      }
      msg = messageFor(state, events, sub.member, sub.mode === "balance" ? "balance" : "all", { groupName: several, owed, ...(late ? { logged: late } : {}) });
    }
    if (!msg) return this.forget(id); // nothing for this reader: no message at all
    const payload = {
      v: 1,
      title: msg.title,
      body: msg.body,
      tag: `chit-${sub.group_id}`,
      url: msg.open === null ? `/g/${sub.group_id}` : `/g/${sub.group_id}?entry=${msg.open}`,
      group: sub.group_id,
      gname: placeName(state, sub.member).slice(0, 80),
      n: msg.n,
      ...(added ?? {}),
    };
    const body = encryptPush(new TextEncoder().encode(JSON.stringify(payload)), unb64u(sub.p256dh), unb64u(sub.auth));
    const started = Date.now();
    let status = 0;
    try {
      const res = await this.fetchImpl(target.url, {
        method: "POST",
        headers: {
          TTL: String(PUSH_TTL_S),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          Urgency: "normal",
          Authorization: this.vapid.authorization(target.url, this.now()),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.any([AbortSignal.timeout(this.sendTimeoutMs), this.stop.signal]),
      });
      status = res.status;
      await res.body?.cancel().catch(() => {});
    } catch {
      status = 0; // no answer in time, refused, or cut off by the stop
    }
    // noted even while stopping (the file closes only after this): a message the service took is not sent again
    if (this.closed) return;
    this.log({ route: "push", service: target.service, status, ms: Date.now() - started });
    if (status >= 200 && status < 300) return this.forget(id);
    if (status === 404 || status === 410) return this.dropSub(sub); // the device is gone
    if (status === 0 || status === 429 || status >= 500) {
      const tries = n(row.attempts) + 1;
      const wait = this.retryMs[Math.min(tries, this.retryMs.length) - 1]!;
      this.db.prepare("UPDATE push_outbox SET attempts = ?, next_at = ? WHERE id = ?").run(tries, this.now() + wait, id);
      return;
    }
    this.forget(id); // 3xx, 400, 401, 403, 413: sending it again would not help
  }

  /** The stored events from `from` to `to` (seq), in order. */
  private eventsIn(group: string, from: number, to: number): SignedEvent[] {
    const out: SignedEvent[] = [];
    let after = from - 1;
    while (after < to) {
      const page = this.store.eventsAfter(group, after, Math.min(500, to - after));
      const take = page.events.filter((e) => e.seq <= to);
      out.push(...take);
      if (!take.length || !page.more) break;
      after = take[take.length - 1]!.seq;
    }
    return out;
  }

  // ---------------------------------------------------------------- the push file

  /** Push storage for a route: a busy or failing push file is a plain 503, never a 500. */
  private storage(fn: () => void): void {
    try {
      if (this.closed) throw new Error("closed");
      fn();
    } catch (error) {
      if (error instanceof PushError) throw error;
      throw new PushError(503, "Notifications can't be changed right now. Try again in a moment.");
    }
  }

  private quietly(fn: () => void): void {
    try {
      fn();
    } catch {
      // the push file is busy: the row waits for the next try
    }
  }

  private cursorOf(group: string): number | null {
    const row = this.db.prepare("SELECT seq FROM push_cursor WHERE group_id = ?").get(group) as { seq: number } | undefined;
    return row ? n(row.seq) : null;
  }

  private setCursor(group: string, seq: number): void {
    this.db.prepare("INSERT INTO push_cursor (group_id, seq) VALUES (?, ?) ON CONFLICT(group_id) DO UPDATE SET seq = excluded.seq").run(group, seq);
  }

  /** Whether a group still has a device (kept in memory for the append hook). */
  private recount(group: string): void {
    if (this.db.prepare("SELECT 1 AS one FROM push_subs WHERE group_id = ? LIMIT 1").get(group)) this.subscribed.add(group);
    else this.subscribed.delete(group);
  }

  private forget(id: number): void {
    if (this.closed) return;
    this.db.prepare("DELETE FROM push_outbox WHERE id = ?").run(id);
  }

  private dropSub(sub: SubRow): void {
    if (this.closed) return;
    this.tx(() => this.deleteSub(n(sub.id)));
    this.recount(sub.group_id);
  }

  /** Inside the caller's transaction. */
  private deleteSub(id: number): void {
    this.db.prepare("DELETE FROM push_outbox WHERE sub_id = ?").run(id);
    this.db.prepare("DELETE FROM push_subs WHERE id = ?").run(id);
  }

  private dropOld(): void {
    this.db.prepare("DELETE FROM push_outbox WHERE created_at < ?").run(this.now() - this.maxAgeMs);
  }

  private tx(fn: () => void): void {
    if (this.closed) throw new Error("the push file is closed");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private shut(): void {
    clearTimeout(this.retryTimer);
    for (const w of this.windows.values()) {
      clearTimeout(w.quiet);
      clearTimeout(w.cap);
    }
    this.windows.clear();
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A browser key field (base64url), or null. */
function key(v: unknown): Uint8Array | null {
  if (typeof v !== "string" || v.length > 200) return null;
  try {
    return unb64u(v);
  } catch {
    return null;
  }
}
