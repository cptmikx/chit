// What this phone remembers per group (localStorage). Never a session seed or an invite seed.
import type { RangeId, Slice } from "./stats.ts";
import type { Undone } from "./api.ts";
import { TICK_KEY, TICK_SYNC_KEY, TICK_UNDO_KEY } from "./ticks.ts";

export interface GroupStore {
  view_key: string;
  /** group name, for the list on the home page */
  name?: string;
  /** the member whose passkey is on this phone */
  me?: { member: string; cred: string };
  /** a join sent from this phone, until its answer comes: the member and the passkey it was signed with (settleJoin) */
  joining?: { member: string; cred: string };
  /** when a group or tab made on this phone was sent to the server, until it is known to be there: noted first, so one
   * whose answer never came can still be opened */
  starting?: number;
  /** this device's tick sync link (TICK_SYNC): its token, for the member and passkey that made it (any other person
   * signed in here never uses it); never shown, only sent to this server */
  tick_link?: { token: string; member: string; cred: string };
  /** this device's proof that it is the person's, got for their tabs ("Find my tabs", web/mytabs.ts): a token like
   * tick_link's, which the dashboard uses for their ticks too (borrowLink) */
  tabs_link?: { token: string; member: string; cred: string };
  /** the tick_link token the server no longer takes for tabs: "Find my tabs" gets a new one */
  tabs_dead?: string;
  /** the passkey this record no longer takes as a proof (its person left): "Find my tabs" goes through another one */
  tabs_not?: string;
  /** the passkey last unlinked here by hand ("Not you?"): never linked to this record again but by its person's own tap */
  unlinked?: string;
  /** this tab came from the person's other devices (never opened here by link): it goes when they are unlinked here */
  synced?: boolean;
  /** the person said no to Claude in this tab on this device: Settings still offers it, the top of the page doesn't */
  claude_no?: boolean;
  /** who ticked something off here by hand (a member id; "" for a visitor): their own ticks, worth keeping when this
   * device links for that member */
  ticked_by?: string;
  /** the ticks here began as this device's own guess (startTicks), nothing the person did: never sent as theirs until
   * they tick here (`ticked_by`) */
  ticks_guess?: boolean;
  /** whose ticks the ones here are since they came from the server (a member id): another person signed in here never
   * sees them, whether or not anyone ticked by hand */
  ticks_of?: string;
  /** the last head this phone saw and checked, for the fork check */
  head?: { seq: number; hash: string };
  /** the group fingerprint (who is in, with which key) this phone last saw, and the head seq it saw it at: when the
   * fingerprint differs on a later load, the dashboard says who joined, was invited or left since that seq */
  group_fp?: { fp: string; seq: number };
  /** a tab (two people, no group): the other person's name, whether it was closed, and the closed tab it was started
   * fresh from. Absent for a group. */
  tab?: { with: string; closed?: boolean; from?: string };
  /** what the home list shows before the record is loaded again: where this phone's person stands, as last drawn */
  summary?: { text: string; seq: number };
  /** hidden from home by hand, at this head seq: a newer entry brings it back */
  hidden?: number;
  /** a group archived (the note's seq), as last seen on its page: home lists it under Archived. Absent while open. */
  archived?: number;
}

const PREFIX = "chit:g:";

/** The localStorage key a group's record is kept under (another tab's change to it comes as a storage event). */
export function groupKey(group: string): string {
  return PREFIX + group;
}

export function loadGroup(group: string): GroupStore | null {
  try {
    const raw = localStorage.getItem(PREFIX + group);
    if (!raw) return null;
    const v = JSON.parse(raw) as GroupStore;
    return v && typeof v.view_key === "string" ? v : null;
  } catch {
    return null;
  }
}

export function saveGroup(group: string, patch: Partial<GroupStore> & { view_key: string }): void {
  try {
    const cur = loadGroup(group);
    const next: GroupStore = { ...(cur ?? {}), ...patch };
    localStorage.setItem(PREFIX + group, JSON.stringify(next));
  } catch {
    // private mode or storage full: the app still works, it just won't remember
  }
}

/** A join from this phone whose answer never came: the record has `m` with that very passkey, so it went through.
 * Notes them down as the person here. Whether it was so. */
export function settleJoin(group: string, m: { id: string; passkey: { cred: string } | null }): boolean {
  const g = loadGroup(group);
  if (!g?.joining || g.joining.member !== m.id || g.joining.cred !== m.passkey?.cred) return false;
  saveGroup(group, { view_key: g.view_key, me: g.joining, joining: undefined });
  return true;
}

/** This device's tick sync ended (the member left, or their passkey changed): forget its link. `all`: also who
 * ticked here (an explicit "Not you? Unlink": the next person starts clean). */
export function forgetTickLink(group: string, all = false): void {
  try {
    const cur = loadGroup(group);
    if (!cur) return;
    delete cur.tick_link;
    if (all) {
      delete cur.ticked_by;
      delete cur.ticks_guess;
      delete cur.ticks_of;
    }
    localStorage.setItem(PREFIX + group, JSON.stringify(cur));
  } catch {
    // ignore
  }
}

/** The ticks kept here, and what they were last agreed as with the server. */
export function dropTicks(group: string): void {
  try {
    localStorage.removeItem(TICK_KEY + group);
    localStorage.removeItem(TICK_SYNC_KEY + group);
    dropUndos(group);
  } catch {
    // nothing kept
  }
}

/** The person's Undos the server hasn't counted yet. Each has a key of its own: two tabs of this browser run side by
 * side, so a list both read, change and write back would lose the Undo one tab notes while the other stores a save's
 * answer (the row was ticked again, on every device). Throws when the browser refuses its storage. */
export function loadUndos(group: string): Undone[] {
  const out: Undone[] = [];
  for (const id of undoIds(group)) {
    try {
      const rows = JSON.parse(localStorage.getItem(undoKey(group, id)) ?? "null") as unknown;
      if (Array.isArray(rows) && rows.every((s) => Number.isSafeInteger(s))) out.push({ id, rows: rows as number[] });
    } catch {
      // unreadable: not an Undo
    }
  }
  return out;
}

/** Note an Undo down, or what is left of one noted before (same id). Throws when the browser refuses. */
export function saveUndo(group: string, u: Undone): void {
  localStorage.setItem(undoKey(group, u.id), JSON.stringify(u.rows));
}

/** These Undos are done with (no list: all of this group's). */
export function dropUndos(group: string, ids: string[] = undoIds(group)): void {
  for (const id of ids) localStorage.removeItem(undoKey(group, id));
}

const undoKey = (group: string, id: string): string => `${TICK_UNDO_KEY}${group}:${id}`;

function undoIds(group: string): string[] {
  const prefix = undoKey(group, "");
  const ids: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith(prefix)) ids.push(k.slice(prefix.length));
  }
  return ids;
}

/** `member` is the person here now: ticks another member made or brought here go (they are private), and their link.
 * A visitor's (nobody had said who they are) stay: it is their browser. Whether there were any. */
export function dropOthersTicks(group: string, member: string): boolean {
  const g = loadGroup(group);
  const by = g?.ticked_by || g?.ticks_of || g?.tick_link?.member;
  if (!by || by === member) return false;
  forgetTickLink(group, true);
  dropTicks(group);
  return true;
}

/** The person is no longer known here in this record: their proof goes, and the tabs that came over with it. */
export function forgetMe(group: string): void {
  try {
    const cur = loadGroup(group);
    if (!cur) return;
    const cred = cur.me?.cred;
    delete cur.me;
    delete cur.joining;
    if (cred) cur.unlinked = cred;
    delete cur.summary; // where they stood
    delete cur.tabs_link;
    delete cur.tabs_dead;
    delete cur.tabs_not;
    localStorage.setItem(PREFIX + group, JSON.stringify(cur));
    dropHomeStats(cred);
    for (const g of listAll()) if (cred && g.group !== group && g.store.synced && g.store.me?.cred === cred) forgetGroup(g.group);
  } catch {
    // ignore
  }
}

/** This browser no longer lists a record (its own copy of the entries, if any, stays in the browser's database). Its
 * ticks go too: with who made them forgotten, the next person here could be shown them. */
export function forgetGroup(group: string): void {
  try {
    localStorage.removeItem(PREFIX + group);
  } catch {
    // ignore
  }
  dropTicks(group);
}

// ---------------------------------------------------------------- connector links this phone made

/**
 * A connector link this phone made or added to a group: only what is not secret (its public key, where, its name and
 * expiry), so the revoke question can say which other groups it is in. Never the seed, and never anything signed
 * with it: adding the link to another group takes the person pasting it (dashboard.ts).
 */
export interface LinkRecord {
  key: string;
  group: string;
  /** the group's name, to say where the link is */
  group_name: string;
  member: string;
  label: string;
  expires: string;
  /** when this phone saved it */
  made: string;
}

const LINKS = "chit:links";
const LINK_FIELDS = ["key", "group", "group_name", "member", "label", "expires", "made"] as const;

/** Exactly the non-secret fields (anything else, such as an older build's `proof`, is dropped). */
function onlyFields(x: Record<string, unknown>): LinkRecord {
  return Object.fromEntries(LINK_FIELDS.map((k) => [k, x[k]])) as unknown as LinkRecord;
}

export function loadLinks(): LinkRecord[] {
  try {
    const raw = localStorage.getItem(LINKS);
    const v: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(v)) return [];
    const ok = v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && LINK_FIELDS.every((k) => typeof (x as Record<string, unknown>)[k] === "string"));
    const list = ok.map(onlyFields);
    // an earlier build kept a reusable proof here: strip it from the stored copy too
    if (ok.length !== v.length || ok.some((x) => Object.keys(x).length !== LINK_FIELDS.length)) storeLinks(list);
    return list;
  } catch {
    return [];
  }
}

function storeLinks(list: LinkRecord[]): void {
  try {
    localStorage.setItem(LINKS, JSON.stringify(list.map((x) => onlyFields(x as unknown as Record<string, unknown>))));
  } catch {
    // private mode or storage full: the link works; only the revoke question can't name its other groups
  }
}

/** Remember a link in a group (one record per key and group). */
export function saveLink(rec: LinkRecord): void {
  storeLinks([...loadLinks().filter((x) => !(x.key === rec.key && x.group === rec.group)), rec]);
}

/** Forget a link in one group (revoked or run out there); its records in other groups stay. */
export function forgetLink(key: string, group: string): void {
  const list = loadLinks();
  const kept = list.filter((x) => !(x.key === key && x.group === group));
  if (kept.length !== list.length) storeLinks(kept);
}

export function listGroups(): Array<{ group: string; name: string; viewKey: string }> {
  return listAll().map(({ group, name, viewKey }) => ({ group, name, viewKey }));
}

/** This phone knows its person is in another group: a link it made or added there, or another group they are in here
 * (a passkey of theirs signed in; a group only looked at through its link, or a tab, doesn't count: no Claude link came
 * with it). With LINK_REUSE on, the page then offers the link they already use (the Group tab's "Use my existing link
 * here too", the welcome's "Already use Chit in Claude?"). */
export function knownElsewhere(group: string): boolean {
  return loadLinks().some((r) => r.group !== group) || listAll().some((g) => g.group !== group && !!g.store.me && !g.store.tab);
}

/** Every group and tab this phone knows, with what it remembers of each (sorted by name). */
export function listAll(): Array<{ group: string; name: string; viewKey: string; store: GroupStore }> {
  const out: Array<{ group: string; name: string; viewKey: string; store: GroupStore }> = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(PREFIX)) continue;
      const group = k.slice(PREFIX.length);
      const g = loadGroup(group);
      if (g) out.push({ group, name: g.tab?.with ?? g.name ?? "A group", viewKey: g.view_key, store: g });
    }
  } catch {
    // ignore
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- the person's own main currency (this device)

const MY_CURRENCY = "chit:my-main-currency";

/** The currency this person last chose as a group's main currency on this device ("" if none yet): the create page
 * starts with it, so a new group is born in it. Never guessed from the browser's language or region. */
export function myCurrency(): string {
  try {
    const v = localStorage.getItem(MY_CURRENCY) ?? "";
    return /^[A-Z]{3}$/.test(v) ? v : "";
  } catch {
    return "";
  }
}

/** Remember a main currency the person just chose (on the create page or a Group tab), for their next new group. */
export function rememberMyCurrency(cur: string): void {
  if (!/^[A-Z]{3}$/.test(cur)) return;
  try {
    localStorage.setItem(MY_CURRENCY, cur);
  } catch {
    // private mode: the next new group just starts empty
  }
}

// ---------------------------------------------------------------- today's market rates (a view aid, this device)

const MARKET = "chit:market-rates";
/** A kept table older than this many days (by its own day, in UTC) is not used at all: no total at a stale rate. */
export const MARKET_MAX_DAYS = 3;

export interface KeptMarket {
  /** the day the provider published the table, YYYY-MM-DD */
  day: string;
  source: string;
  /** units of each currency for one unit of the table's base */
  rates: Record<string, number>;
}

/** The kept /api/rates table, for the first paint and offline; null when there is none, it is unreadable, or its day
 * is more than MARKET_MAX_DAYS before `now`. The page replaces it as soon as /api/rates answers. */
export function keptMarket(now: number = Date.now()): KeptMarket | null {
  try {
    const m = JSON.parse(localStorage.getItem(MARKET) ?? "null") as Partial<KeptMarket> | null;
    if (!m || typeof m.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(m.day) || typeof m.source !== "string") return null;
    if (typeof m.rates !== "object" || m.rates === null || Array.isArray(m.rates)) return null;
    const day = Date.parse(`${m.day}T00:00:00Z`);
    // "2026-02-31" parses (as March 3): only a real calendar day counts
    if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== m.day || Math.floor(now / 86_400_000) - Math.floor(day / 86_400_000) > MARKET_MAX_DAYS) return null;
    return { day: m.day, source: m.source, rates: m.rates };
  } catch {
    return null;
  }
}

/** Keep the table /api/rates just answered with, for the next first paint. */
export function keepMarket(m: KeptMarket): void {
  try {
    localStorage.setItem(MARKET, JSON.stringify(m));
  } catch {
    // private mode: the next load waits for /api/rates
  }
}

// ---------------------------------------------------------------- each day's market rates (views, the automatic rate)

const DAY_PREFIX = "chit:rates:";
/** Past days' tables kept on this phone (a past day's table never changes); the oldest-fetched go first past this. */
export const MARKET_KEPT_DAYS = 60;

/** A past day's table this phone kept, or null. Only a real table of exactly that day counts. */
export function keptDay(day: string): KeptMarket | null {
  try {
    const m = JSON.parse(localStorage.getItem(DAY_PREFIX + day) ?? "null") as (Partial<KeptMarket> & { at?: number }) | null;
    if (!m || m.day !== day || typeof m.source !== "string" || typeof m.rates !== "object" || m.rates === null || Array.isArray(m.rates)) return null;
    return { day: m.day, source: m.source, rates: m.rates };
  } catch {
    return null;
  }
}

/** Keep a PAST day's table (today's may still change: never kept). At most MARKET_KEPT_DAYS days are kept. */
export function keepDay(m: KeptMarket, now: number = Date.now()): void {
  try {
    if (m.day >= new Date(now).toISOString().slice(0, 10)) return;
    const kept: Array<{ key: string; at: number }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(DAY_PREFIX) || key === DAY_PREFIX + m.day) continue;
      let at = 0;
      try {
        at = Number((JSON.parse(localStorage.getItem(key) ?? "{}") as { at?: unknown }).at) || 0;
      } catch {
        // unreadable: first to go
      }
      kept.push({ key, at });
    }
    kept.sort((a, b) => a.at - b.at);
    for (const k of kept.slice(0, Math.max(0, kept.length - (MARKET_KEPT_DAYS - 1)))) localStorage.removeItem(k.key);
    localStorage.setItem(DAY_PREFIX + m.day, JSON.stringify({ ...m, at: now }));
  } catch {
    // private mode or full: the next load asks the server again
  }
}

// ---------------------------------------------------------------- the start page's numbers (web/stats.ts, this device)

export const HOME_STATS = "chit:home-stats";
/** Raised when a slice is worked out differently: what an older page kept is then not drawn. */
const HOME_STATS_V = 1;

export interface HomeStatsKept {
  /** the currency the slices are in */
  cur?: string;
  /** the one chosen by hand, from the moment it is */
  choice?: string;
  range?: RangeId;
  /** passkeys the person said are all theirs ("Both are me") */
  same?: string[];
  /** by ledger id: the passkeys of its members, different people all of them */
  records?: Record<string, string[]>;
  /** by ledger id: what the page drew last, so it draws at once next time */
  slices: Record<string, Slice>;
}

const isCur = (v: unknown): v is string => typeof v === "string" && /^[A-Z]{3}$/.test(v);

export function loadHomeStats(): HomeStatsKept {
  try {
    const v = JSON.parse(localStorage.getItem(HOME_STATS) ?? "null") as (Partial<HomeStatsKept> & { v?: unknown }) | null;
    if (!v || typeof v !== "object") return { slices: {} };
    const own = {
      ...(isCur(v.cur) ? { cur: v.cur } : {}),
      ...(isCur(v.choice) ? { choice: v.choice } : {}),
      ...(v.range === "30d" || v.range === "12m" || v.range === "all" ? { range: v.range } : {}),
      ...(Array.isArray(v.same) && v.same.every((c) => typeof c === "string") ? { same: v.same } : {}),
      ...(v.records && typeof v.records === "object" && Object.values(v.records).every(Array.isArray) ? { records: v.records } : {}),
    };
    return { ...own, slices: v.v === HOME_STATS_V && v.slices && typeof v.slices === "object" && !Array.isArray(v.slices) ? v.slices : {} };
  } catch {
    return { slices: {} };
  }
}

export function saveHomeStats(k: HomeStatsKept): void {
  try {
    localStorage.setItem(HOME_STATS, JSON.stringify({ v: HOME_STATS_V, ...k }));
  } catch {
    // private mode or full: worked out again next time
  }
}

/** The person behind this passkey is no longer known in some record here: none of their numbers stay. */
function dropHomeStats(cred: string | undefined): void {
  const { same, ...k } = loadHomeStats();
  const left = same?.filter((c) => c !== cred) ?? [];
  saveHomeStats({ ...k, ...(left.length > 1 ? { same: left } : {}), slices: Object.fromEntries(Object.entries(k.slices).filter(([, s]) => s.cred !== cred)) });
}
