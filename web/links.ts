// Pure helpers for the web app: routes, links, short text formats. No DOM, no core imports, so `node --test` can load
// this file directly (test/web.test.ts).

export type Route =
  | { kind: "home" }
  | { kind: "new"; createKey: string }
  | { kind: "group"; group: string; viewKey: string }
  /** `link`: the connector link that asked (chit_join, MEMBER_GROUPS), by its public key */
  | { kind: "join"; group: string; viewKey: string; member: string; inviteSeed: string; link?: string }
  /** /join/<group>#<member>&added: no view key and no seed; the invite names the person's passkey (MEMBER_GROUPS:
   * added by someone they share a group with), opened from their start page. Marked, so a join link cut short stays
   * broken */
  | { kind: "joinNamed"; group: string; member: string }
  /** /tab#with=Dana: start a tab (two people, no group) with one friend; `with` may be "". `link`: the connector link
   * that asked (chit_start_tab), by its public key */
  | { kind: "tab"; with: string; from?: string; link?: string }
  /** /new#name=Rio%20Carnival&with=Ben&with=Cy&link=…: start a group with these people (chit_start_group,
   * MEMBER_GROUPS); `link`: the connector link that asked, by its public key */
  | { kind: "startGroup"; name: string; with: string[]; link?: string }
  /** /stats#<STATS_KEY>: the server's usage counts, for whoever runs it (the key only reads counts) */
  | { kind: "stats"; key: string }
  | { kind: "broken"; message: string }
  | { kind: "notfound" };

export const GROUP_RE = /^[A-Za-z0-9_-]{16,32}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const MEMBER_RE = /^m[1-9][0-9]*$/;

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Which view to show, from location.pathname and location.hash. Keys come only from the fragment. */
export function parseRoute(pathname: string, hash: string): Route {
  const frag = decode(hash.startsWith("#") ? hash.slice(1) : hash).trim();
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/" || path === "/index.html") return { kind: "home" };
  if (path === "/new") {
    // a group with people (chit_start_group): its name and the names, each on its own; never a create key or code
    const raw = hash.startsWith("#") ? hash.slice(1) : hash;
    if (/^name=/.test(raw)) return startGroupRoute(raw);
    return { kind: "new", createKey: frag };
  }
  if (path === "/stats") return { kind: "stats", key: frag };
  if (path === "/tab") {
    const raw = hash.startsWith("#") ? hash.slice(1) : hash;
    const w = /(?:^|&)with=([^&]*)/.exec(raw);
    const f = /(?:^|&)from=([^&]*)/.exec(raw);
    const l = /(?:^|&)link=([A-Za-z0-9_-]{43})(?:&|$)/.exec(raw);
    const from = f ? decode(f[1]!) : "";
    return { kind: "tab", with: w ? decode(w[1]!).replace(/\s+/g, " ").trim().slice(0, 80) : "", ...(GROUP_RE.test(from) ? { from } : {}), ...(l ? { link: l[1]! } : {}) };
  }

  let m = /^\/g\/([^/]+)$/.exec(path);
  if (m) {
    const group = decode(m[1]!);
    if (!GROUP_RE.test(group)) return { kind: "broken", message: "This group link is not complete. Open the full link again." };
    return { kind: "group", group, viewKey: frag };
  }

  m = /^\/join\/([^/]+)$/.exec(path);
  if (m) {
    const group = decode(m[1]!);
    // "&link=<key>" after the invite (chit_join): which Claude link asked; anything else after it is left out
    const [main, ...extra] = frag.split("&");
    const asked = extra.map((x) => /^link=([A-Za-z0-9_-]{43})$/.exec(x)?.[1]).find((x) => x !== undefined);
    const parts = main!.split(".");
    if (GROUP_RE.test(group) && extra.includes("added") && parts.length === 1 && MEMBER_RE.test(parts[0]!)) {
      return { kind: "joinNamed", group, member: parts[0]! };
    }
    if (!GROUP_RE.test(group) || parts.length !== 3) {
      return { kind: "broken", message: "This join link is not complete. Ask for the link again and open all of it." };
    }
    const [viewKey, member, inviteSeed] = parts as [string, string, string];
    if (!viewKey || !MEMBER_RE.test(member) || !B64URL_RE.test(inviteSeed)) {
      return { kind: "broken", message: "This join link is damaged. Ask for the link again and open all of it." };
    }
    return { kind: "join", group, viewKey, member, inviteSeed, ...(asked ? { link: asked } : {}) };
  }
  return { kind: "notfound" };
}

/** Most people one start-group link names (the fold takes 50 in a genesis: MAX_GENESIS_INVITES). */
export const START_GROUP_PEOPLE = 50;

/** One name from the start-group link: spaces made one, trimmed, at most 80 characters. */
function personText(s: string): string {
  return decode(s).replace(/\s+/g, " ").trim().slice(0, 80);
}

function startGroupRoute(raw: string): Route {
  const parts = raw.split("&");
  const name = personText(parts.find((p) => p.startsWith("name="))?.slice(5) ?? "");
  const seen = new Set<string>();
  const people: string[] = [];
  for (const p of parts) {
    if (!p.startsWith("with=")) continue;
    const n = personText(p.slice(5));
    if (n && !seen.has(n.toLowerCase()) && people.length < START_GROUP_PEOPLE) {
      seen.add(n.toLowerCase());
      people.push(n);
    }
  }
  const l = /(?:^|&)link=([A-Za-z0-9_-]{43})(?:&|$)/.exec(raw);
  return { kind: "startGroup", name, with: people, ...(l ? { link: l[1]! } : {}) };
}

export function dashboardUrl(origin: string, group: string, viewKey: string): string {
  return `${origin}/g/${group}#${viewKey}`;
}

/** The page that starts a tab with `name` (the assistant's chit_start_tab gives the same link); `from`: a closed one
 * to start fresh from, with its balance. */
export function tabUrl(origin: string, name: string, from?: string): string {
  const parts = [...(name ? [`with=${encodeURIComponent(name)}`] : []), ...(from ? [`from=${encodeURIComponent(from)}`] : [])];
  return parts.length ? `${origin}/tab#${parts.join("&")}` : `${origin}/tab`;
}

export function joinUrl(origin: string, group: string, viewKey: string, member: string, inviteSeed: string): string {
  return `${origin}/join/${group}#${viewKey}.${member}.${inviteSeed}`;
}

/** The join for someone added by their passkey, from their start page: no view key (it comes with the join) and no
 * seed (only that passkey can sign it). */
export function namedJoinUrl(origin: string, group: string, member: string): string {
  return `${origin}/join/${group}#${member}&added`;
}

export function connectorUrl(origin: string, seed: string): string {
  return `${origin}/mcp/${seed}`;
}

/** The seed (43 base64url characters) in a pasted connector link (`<origin>/mcp/<seed>`) or the seed alone; else null. */
export function seedFromConnectorLink(text: string): string | null {
  const t = text.trim();
  const m = /^(?:https?:\/\/[^\s/]+\/mcp\/)?([A-Za-z0-9_-]{43})\/?$/.exec(t);
  return m ? m[1]! : null;
}

/**
 * The revoke question for a connector link. A link can be in several of the person's groups (LINK_REUSE): revoking it
 * here stops it here only, so say where else this phone knows it is, or that it may be elsewhere. With links in one
 * group only (reuse off, nothing known), the question as it always was.
 */
export function revokeQuestion(label: string, otherGroups: string[], reuseOn: boolean): string {
  if (!otherGroups.length && !reuseOn) return `Revoke “${label}”? An assistant using this link can't add entries any more.`;
  const here = `Revoke “${label}”? An assistant using this link can't add entries to this group any more.`;
  return otherGroups.length
    ? `${here} This stops the link in this group only. It also works in: ${otherGroups.join(", ")} (open each to stop it there).`
    : `${here} If you added this link to other groups, stop it there too.`;
}

/** First characters of a hash or key, for display. */
export function short(id: string, n = 8): string {
  return id.length > n ? id.slice(0, n) : id;
}

export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The later of two IsoTimes (same toISOString() form, so string order is time order). */
export function laterIso(a: string, b: string): string {
  return a >= b ? a : b;
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-09" -> "9 Dec" (or "9 Dec 2025" when not in `nowYear`). Read as a calendar day, no time zone shift. */
export function fmtDay(day: string, nowYear = new Date().getFullYear()): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const y = Number(m[1]);
  const label = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]}`;
  return y === nowYear ? label : `${label} ${y}`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** An IsoTime in the phone's local time: "9 Dec, 14:03" (year added when not this year). */
export function fmtTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
  return `${day}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** An IsoTime as a local calendar day: "9 Mar 2027" style, year always shown. */
export function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** Drop the trailing currency code from a formatMinor() string: "140,000.00 ARS" -> "140,000.00". */
export function bareAmount(formatted: string): string {
  return formatted.replace(/\s+[A-Z]{3}$/, "");
}

/** A minus sign that reads as one (U+2212) in place of a leading hyphen. */
export function prettyMinus(s: string): string {
  return s.startsWith("-") ? `−${s.slice(1)}` : s;
}

/** Byte size for humans: "820 B", "24 KB", "1.2 MB". */
export function fmtBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  if (n < 1_000_000) return `${Math.round(n / 1000)} KB`;
  return `${(n / 1_000_000).toFixed(1)} MB`;
}

/**
 * The `together` for a new assumption event from the form: `undefined` = leave the parties as they are; `[]` = clear.
 * Ticking 2+ members adds them as one party and keeps the other current parties that don't share a member with it.
 * `order` lists member ids in group order so a party is always written the same way.
 */
export function nextParties(current: string[][], ticked: string[], clear: boolean, order: string[]): string[][] | undefined {
  const pick = order.filter((id) => ticked.includes(id));
  if (pick.length === 1) throw new Error("Tick two or more people to count as one, or none.");
  if (clear) return pick.length ? [pick] : [];
  if (!pick.length) return undefined;
  const kept = current.filter((p) => !p.some((m) => pick.includes(m)));
  return [...kept, pick];
}

/** A default name for a new connector link that none of `taken` has: "Claude connector", then "Claude connector 2", ... */
export function nextLinkLabel(taken: string[], base = "Claude connector"): string {
  const have = new Set(taken);
  if (!taken.length) return base;
  let n = Math.max(2, taken.length + 1);
  while (have.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/** When an expense or payment happened: "9 Dec", "9 Dec, 21:40", "5 Dec → 7 Dec". */
export function whenText(b: { date: string; time?: string; end_date?: string }, nowYear?: number): string {
  let s = fmtDay(b.date, nowYear);
  if (b.time) s += `, ${b.time}`;
  if (b.end_date && b.end_date !== b.date) s += ` → ${fmtDay(b.end_date, nowYear)}`;
  return s;
}

/** What a phone's keyboard puts inside an ordinary emoji (❤️, 🏔️, 👩‍👧, a flag's tags) or between letters (Persian): the
 * zero-width joiners, variation selectors and tags. The record takes none of them, and nobody can see or retype them. */
const KEYBOARD_HIDDEN = /[\u200c\u200d\ufe00-\ufe0f]|[\udb40-\udb43][\udc00-\udfff]/g;

/** Text typed into a field, as it goes into a signed event: no spaces or line breaks at either end, and without the
 * hidden characters keyboards add to emoji (an assistant's text loses them too; any other hidden character is refused,
 * fieldText). A note may not hold line breaks at all (they are control characters): `oneLine` turns each into a space. */
export function cleanInput(raw: string, oneLine = false): string {
  const s = oneLine ? raw.replace(/[ \t]*(?:\r\n|\r|\n)+[ \t]*/g, " ") : raw;
  return s.replace(KEYBOARD_HIDDEN, "").trim();
}

/** Less than `ms` since `at`. A clock set back since then makes `at` a time still to come: that says nothing, so no. */
export function justNow(at: number, ms: number, now: number = Date.now()): boolean {
  return now >= at && now - at < ms;
}

/** A safe file name part from a group name. */
export function fileSlug(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return s || "group";
}
