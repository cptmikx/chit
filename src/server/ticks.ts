// Tick sync (TICK_SYNC): a member's History ticks (web/ticks.ts), the same on each of their devices.
//
// Ticks are a private reading mark: never part of the record, never read by anyone but the member. Without sync they
// live in one browser. With it, the server keeps one copy per member of a group, and a device may read and write it
// once the member proved, with their passkey, that the device is theirs:
//
//   POST /ticks/challenge  -> a one-time challenge (made here, good for 5 minutes, used once)
//   POST /ticks/link       {challenge, sig}: the member's passkey signed that challenge (a WebAuthn assertion, checked
//                          against the passkey in the group's record) -> a device token, and the ticks kept so far
//   GET  /ticks            x-tick-token -> {member, ticks, rev}
//   PUT  /ticks            x-tick-token, {ticks, rev, off?, on?}: kept when rev is the one stored, else 409 with what
//                          is stored. A row ticked here stays ticked unless `off` names it (the person's own Undo): a
//                          device that lost a tick, or an older page that un-ticked by itself, can't take it from the
//                          others. Each Undo has an id and counts once ([{id, rows}]): sent again because its answer
//                          was lost, it can't take back a tick made since. Every answer with ticks names the Undos
//                          already counted (`undone`), so a device drops them. `on`, with a save on the way out that
//                          nobody waits for: the rows ticked since `rev`, added to whatever is stored by now (never
//                          a 409). Rows: each a seq, or [from, to]
//   POST /events {link: true}: an entry signed with the member's passkey and just accepted is the same proof as an
//                          answered challenge (`grant`): the answer brings the token, with no second passkey check
//
// A token stands for the person (their passkey's pkh), not for one group: it opens their ticks in every record that
// passkey is in. Every call also needs the group's view key, as reads do. The token is stored hashed; it stops working
// when the member leaves the group it was made in or their passkey in that record changes. Its own file beside the record: a tick never takes the record's lock.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { b64, unb64 } from "../core/codec.ts";
import { verifyWebAuthn } from "../core/crypto.ts";
import { MAX_EXCEPTIONS, compact, ticker, withTicks, type Ticks } from "../core/ticks.ts";
import type { MemberId, SigWebAuthn, State } from "../core/types.ts";
import { WriteLimiter } from "./limits.ts";

/** how long a challenge may be answered */
export const CHALLENGE_MS = 5 * 60_000;
/** devices one member may have linked in one group: the oldest unused goes first */
export const DEVICES_PER_MEMBER = 12;
/** the stored ticks, as web/ticks.ts writes them: usually a few dozen numbers */
export const MAX_TICKS_BYTES = 40_000;
/** the Undos remembered as counted, per member and group: far more than can be waiting for an answer */
const MAX_UNDONE = 100;
const UNDO_ID = /^[A-Za-z0-9_-]{8,40}$/;
/** failed links per group and hour (a link that works gives its slot back) */
const LINKS_PER_HOUR = 300;
const PUTS_PER_HOUR = 1_200;
const BUSY_MS = 2_000;

export class TickError extends Error {
  status: number;
  body?: Record<string, unknown>;
  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message);
    this.name = "TickError";
    this.status = status;
    if (body) this.body = body;
  }
}

export function ticksDbPath(dbPath: string): string {
  if (dbPath === ":memory:") return ":memory:";
  return dbPath.endsWith(".sqlite") ? `${dbPath.slice(0, -".sqlite".length)}-ticks.sqlite` : `${dbPath}-ticks`;
}

/** Ticks as web/ticks.ts stores them ({v: 1, upTo, holes, extra, head}), checked for shape only; null if not. */
export function ticksShape(raw: unknown, head: number): string | null {
  if (typeof raw !== "string" || raw.length > MAX_TICKS_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const seq = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (Object.keys(o).some((k) => !["v", "upTo", "holes", "extra", "head"].includes(k))) return null;
  if (o.v !== 1 || !seq(o.upTo) || !seq(o.head) || o.upTo > o.head || o.head > head) return null;
  const list = (x: unknown): boolean => Array.isArray(x) && x.length <= MAX_EXCEPTIONS && x.every((n) => seq(n) && n > 0 && n <= head);
  if (!list(o.holes) || !list(o.extra)) return null;
  return raw;
}

/** A merged state as it is stored: small again, over the record's own rows. */
function keep(t: Ticks, rows: number[]): string {
  const c = compact(t, rows);
  return JSON.stringify({ v: 1, upTo: c.upTo, holes: c.holes, extra: c.extra, head: c.head });
}

/** The Undos in a save: [{id, rows}]. */
function undoList(raw: unknown, rows: number[], head: number): Array<{ id: string; rows: number[] }> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_UNDONE) throw new TickError(400, "off must be a list of undos");
  return raw.map((o: unknown) => {
    const u = (o ?? {}) as { id?: unknown; rows?: unknown };
    if (typeof u.id !== "string" || !UNDO_ID.test(u.id) || u.rows === undefined) throw new TickError(400, "off must be a list of undos");
    return { id: u.id, rows: rowList(u.rows, rows, head)! };
  });
}

/** Rows named in a save (`on`, an Undo's), each a seq or a stretch [from, to]: which of `rows` (the record's History rows)
 * they are. Missing is fine (null), anything else is not. */
function rowList(raw: unknown, rows: number[], head: number): number[] | null {
  if (raw === undefined) return null;
  const seq = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= head;
  const bad = () => new TickError(400, "on and off must be lists of rows");
  if (!Array.isArray(raw)) throw bad();
  const named = new Uint8Array(head + 1);
  let room = 2 * head; // stretches over the same rows again and again are nobody's ticks
  for (const x of raw) {
    const [from, to] = Array.isArray(x) && x.length === 2 ? (x as [unknown, unknown]) : [x, x];
    if (!seq(from) || !seq(to) || from > to || (room -= to - from + 1) < 0) throw bad();
    named.fill(1, from, to + 1);
  }
  return rows.filter((s) => named[s] === 1);
}

/** What a device gets once it is proved a member's: its token, and the ticks kept so far. */
export interface LinkedDevice {
  member: MemberId;
  token: string;
  ticks: string | null;
  rev: number;
  /** the Undos counted already */
  undone: string[];
}

export class TickSync {
  private readonly db: DatabaseSync;
  private readonly key = randomBytes(32);
  private readonly used = new Map<string, number>();
  private readonly now: () => number;
  private readonly rpId: string;
  private readonly origin: string;
  private readonly state: (group: string) => Promise<State>;
  private readonly links: WriteLimiter;
  private readonly puts: WriteLimiter;

  constructor(o: { path: string; state: (group: string) => Promise<State>; publicOrigin: string; now?: () => number }) {
    this.now = o.now ?? Date.now;
    this.state = o.state;
    this.origin = o.publicOrigin;
    this.rpId = new URL(o.publicOrigin).hostname;
    this.links = new WriteLimiter(LINKS_PER_HOUR, this.now);
    this.puts = new WriteLimiter(PUTS_PER_HOUR, this.now);
    this.db = new DatabaseSync(o.path, { timeout: BUSY_MS });
    try {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tick_devices (
          token_hash TEXT PRIMARY KEY,
          group_id TEXT NOT NULL,
          member TEXT NOT NULL,
          cred TEXT NOT NULL,
          made_at INTEGER NOT NULL,
          used_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS tick_devices_member ON tick_devices (group_id, member);
        CREATE TABLE IF NOT EXISTS tick_state (
          group_id TEXT NOT NULL,
          member TEXT NOT NULL,
          ticks TEXT NOT NULL,
          rev INTEGER NOT NULL,
          at INTEGER NOT NULL,
          undone TEXT NOT NULL DEFAULT '[]',
          PRIMARY KEY (group_id, member)
        );
      `);
      // a file from before Undos had ids
      const columns = this.db.prepare("PRAGMA table_info(tick_state)").all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === "undone")) this.db.exec("ALTER TABLE tick_state ADD COLUMN undone TEXT NOT NULL DEFAULT '[]'");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /** `head`: the challenge's time (8 bytes) and its own random bytes (8) */
  private mac(group: string, head: Buffer): Buffer {
    return createHmac("sha256", this.key).update(`chit-ticks|${group}|`).update(head).digest().subarray(0, 16);
  }

  /** A challenge for this group's devices: its time, 8 random bytes and a MAC over both, so nothing is stored until it
   * is answered. */
  challenge(group: string): { challenge: string } {
    const head = Buffer.alloc(16);
    head.writeBigUInt64BE(BigInt(this.now()));
    randomBytes(8).copy(head, 8);
    return { challenge: b64(new Uint8Array(Buffer.concat([head, this.mac(group, head)]))) };
  }

  /** The challenge was made here for this group, is fresh and was not answered before (then it is spent). */
  private spend(group: string, challenge: unknown): string {
    if (typeof challenge !== "string" || challenge.length > 64) throw new TickError(400, "challenge missing");
    let raw: Buffer;
    try {
      raw = Buffer.from(unb64(challenge));
    } catch {
      throw new TickError(400, "challenge is not one of ours");
    }
    if (raw.length !== 32) throw new TickError(400, "challenge is not one of ours");
    const head = raw.subarray(0, 16);
    if (!timingSafeEqual(raw.subarray(16), this.mac(group, head))) throw new TickError(400, "challenge is not one of ours");
    const at = Number(head.readBigUInt64BE());
    const t = this.now();
    if (at > t + 60_000 || t - at > CHALLENGE_MS) throw new TickError(400, "challenge ran out: try again");
    for (const [c, until] of this.used) if (until < t) this.used.delete(c);
    if (this.used.has(challenge)) throw new TickError(400, "challenge already used: try again");
    this.used.set(challenge, at + CHALLENGE_MS);
    return challenge;
  }

  /** The member's passkey signed a fresh challenge: this device may keep their ticks from now on. */
  async link(group: string, body: unknown): Promise<LinkedDevice> {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new TickError(400, "body must be {challenge, sig}");
    const b = body as Record<string, unknown>;
    const slot = this.links.take(group);
    if (!slot) throw new TickError(429, "too many tries this hour");
    const challenge = this.spend(group, b.challenge);
    const sig = b.sig as SigWebAuthn;
    if (!sig || typeof sig !== "object" || sig.alg !== "webauthn" || typeof sig.cred !== "string") throw new TickError(400, "sig must be a passkey assertion");
    const st = await this.state(group);
    const m = st.members.find((x) => x.passkey?.cred === sig.cred && x.removed_seq === null);
    if (!m || !m.passkey) throw new TickError(403, "that passkey isn't a member here", { code: "not_member" });
    if (!(await verifyWebAuthn(sig, m.passkey.spki, challenge, this.origin, this.rpId))) throw new TickError(403, "the passkey's signature doesn't check out");
    const made = this.issue(group, m.id, m.passkey.cred);
    this.links.refund(group, slot);
    return made;
  }

  /** A device token for this member, and the ticks kept so far. Only after their passkey proved the device theirs. */
  private issue(group: string, member: MemberId, cred: string): LinkedDevice {
    const token = b64(new Uint8Array(randomBytes(32)));
    const t = this.now();
    this.db.prepare("INSERT INTO tick_devices (token_hash, group_id, member, cred, made_at, used_at) VALUES (?, ?, ?, ?, ?, ?)").run(hash(token), group, member, cred, t, t);
    // the oldest unused go when there are too many
    const extra = this.db
      .prepare("SELECT token_hash FROM tick_devices WHERE group_id = ? AND member = ? ORDER BY used_at DESC, made_at DESC LIMIT -1 OFFSET ?")
      .all(group, member, DEVICES_PER_MEMBER) as Array<{ token_hash: string }>;
    for (const r of extra) this.db.prepare("DELETE FROM tick_devices WHERE token_hash = ?").run(r.token_hash);
    return { member, token, ...this.read(group, member) };
  }

  /** The device that sent `event` is its signer's: called only right after the record took it as a new entry (`state`:
   * with it), so its passkey signature was checked, over this very place in the record, and can't be one read from the
   * record and sent again. null: not a joined member's passkey entry. Never throws: the entry is stored already. */
  grant(group: string, state: State, event: { actor: string; sig: unknown }): LinkedDevice | null {
    try {
      const sig = event.sig as { alg?: unknown; cred?: unknown } | null;
      const m = state.members.find((x) => x.id === event.actor);
      if (!sig || sig.alg !== "webauthn" || !m?.passkey || m.passkey.cred !== sig.cred || m.joined_seq === null || m.removed_seq !== null) return null;
      return this.issue(group, m.id, m.passkey.cred);
    } catch {
      return null;
    }
  }

  private read(group: string, member: MemberId): { ticks: string | null; rev: number; undone: string[] } {
    const r = this.db.prepare("SELECT ticks, rev, undone FROM tick_state WHERE group_id = ? AND member = ?").get(group, member) as { ticks: string; rev: number; undone: string } | undefined;
    return r ? { ticks: r.ticks, rev: r.rev, undone: JSON.parse(r.undone) as string[] } : { ticks: null, rev: 0, undone: [] };
  }

  /** The person a token stands for, as a member of `group`: the one it was made for, while they are still in that record
   * with the same passkey; in another record, whoever joined it with that same passkey. By the key itself (pkh), never
   * by its credential id: a record's own people write that id, so anyone could name someone else's in theirs. */
  private async device(group: string, token: string | null): Promise<{ member: MemberId; st: State }> {
    if (!token || token.length > 64) throw new TickError(401, "this device isn't linked");
    const h = hash(token);
    const r = this.db.prepare("SELECT group_id, member, cred, used_at FROM tick_devices WHERE token_hash = ?").get(h) as
      | { group_id: string; member: string; cred: string; used_at: number }
      | undefined;
    if (!r) throw new TickError(401, "this device isn't linked");
    const home = await this.state(r.group_id);
    const p = home.members.find((x) => x.id === r.member);
    if (!p || p.removed_seq !== null || p.passkey?.cred !== r.cred) {
      this.db.prepare("DELETE FROM tick_devices WHERE group_id = ? AND member = ? AND cred = ?").run(r.group_id, r.member, r.cred);
      throw new TickError(401, "this device isn't linked");
    }
    let st = home;
    let member = p.id;
    if (r.group_id !== group) {
      st = await this.state(group);
      const here = st.members.find((x) => x.pkh !== null && x.pkh === p.pkh && x.joined_seq !== null && x.removed_seq === null);
      if (!here) throw new TickError(401, "this device isn't linked");
      member = here.id;
    }
    const t = this.now();
    if (t - r.used_at > 3_600_000) this.db.prepare("UPDATE tick_devices SET used_at = ? WHERE token_hash = ?").run(t, h);
    return { member, st };
  }

  /** The person a linked device is: their passkey's pkh in this record (their tabs on every device, GET /my-tabs). */
  async person(group: string, token: string | null): Promise<{ member: MemberId; pkh: string }> {
    const { member, st } = await this.device(group, token);
    return { member, pkh: st.members.find((m) => m.id === member)!.pkh! };
  }

  async get(group: string, token: string | null): Promise<{ member: MemberId; ticks: string | null; rev: number; undone: string[] }> {
    const { member } = await this.device(group, token);
    return { member, ...this.read(group, member) };
  }

  /** Keep this device's ticks, if it saw the latest (rev); else 409 with the ticks kept, to merge and send again. What
   * was ticked stays so, unless `off` says the person undid it; when that kept more than the device sent, the answer
   * says what is kept, and its `rev` is one short of the stored one, so an older page fetches it at its next look. */
  async put(group: string, token: string | null, body: unknown): Promise<{ rev: number; kept?: { ticks: string; rev: number } }> {
    const { member, st } = await this.device(group, token);
    if (!this.puts.take(`${group}:${member}`)) throw new TickError(429, "too many saves this hour");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new TickError(400, "body must be {ticks, rev}");
    const b = body as Record<string, unknown>;
    if (typeof b.rev !== "number" || !Number.isSafeInteger(b.rev) || b.rev < 0) throw new TickError(400, "rev must be a whole number");
    const ticks = ticksShape(b.ticks, st.head.seq);
    if (ticks === null) throw new TickError(400, "ticks are not in the expected form");
    // the record's History rows only: what a state says of any other seq (a join, an invite) means nothing
    const rows = [...st.entries, ...(st.cash ?? []), ...(st.assumptions ?? [])].map((r) => r.seq);
    const on = rowList(b.on, rows, st.head.seq);
    const undos = undoList(b.off, rows, st.head.seq);
    const now = this.read(group, member);
    const moved = () => new TickError(409, "changed on another device", { ...now });
    // an Undo counts once: one that comes again (its answer was lost) must not take back a tick made since
    const fresh = undos.filter((u) => !now.undone.includes(u.id));
    const off = new Set(fresh.flatMap((u) => u.rows));
    let next = ticks;
    if (now.ticks === null) {
      if (b.rev !== now.rev) throw moved();
    } else {
      const kept = JSON.parse(now.ticks) as Ticks;
      const sent = JSON.parse(ticks) as Ticks;
      const head = Math.max(kept.head, sent.head);
      const was = ticker(kept);
      const is = ticker(sent);
      if (b.rev !== now.rev) {
        if (!on) throw moved();
        next = keep(withTicks({ ...kept, head }, on, off), rows);
      } else {
        const lost = rows.filter((s) => was(s) && !is(s) && !off.has(s));
        if (lost.length) {
          // it has nothing the stored ticks don't: they stand as they are
          if (head === kept.head && !fresh.length && !rows.some((s) => is(s) && !was(s))) return { rev: now.rev - 1, kept: { ticks: now.ticks, rev: now.rev } };
          next = keep(withTicks({ ...sent, head }, lost), rows);
        }
      }
    }
    const whole = next === ticks;
    const rev = now.rev + (whole ? 1 : 2);
    const undone = JSON.stringify([...now.undone, ...new Set(fresh.map((u) => u.id))].slice(-MAX_UNDONE));
    this.db
      .prepare("INSERT INTO tick_state (group_id, member, ticks, rev, at, undone) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (group_id, member) DO UPDATE SET ticks = excluded.ticks, rev = excluded.rev, at = excluded.at, undone = excluded.undone")
      .run(group, member, next, rev, this.now(), undone);
    return whole ? { rev } : { rev: rev - 1, kept: { ticks: next, rev } };
  }
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
