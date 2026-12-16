// What this phone remembers per group (localStorage). Never a session seed or an invite seed.

export interface GroupStore {
  view_key: string;
  /** group name, for the list on the home page */
  name?: string;
  /** the member whose passkey is on this phone */
  me?: { member: string; cred: string };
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
}

const PREFIX = "chit:g:";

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

export function forgetMe(group: string): void {
  try {
    const cur = loadGroup(group);
    if (!cur) return;
    delete cur.me;
    localStorage.setItem(PREFIX + group, JSON.stringify(cur));
  } catch {
    // ignore
  }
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
