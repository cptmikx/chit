// The start page's numbers across every group and tab this device knows its person in: where they stand, and what
// they spent (their own shares) over time, by kind and by ledger. Pure (no DOM, no storage, no network), so
// `node --test` loads it directly (test/stats.test.ts). Each ledger becomes a small slice in one currency: what was spent
// at the rates of the time (core/convert.ts: an entry's own rate, else its day's market rate), and the open balance its
// own page and row show, at today's rate (so what is settled there is nothing here, whatever the rates did since).
// The slices are what this device keeps, to draw the page at once next time.
import { marketDays, entryIn, marketRate, nothingConverts, shareIn, viewIn, type DayTables, type MarketTable } from "../src/core/convert.ts";
import { balances, mainCurrencyOf, mergeNet, simplify } from "../src/core/ledger.ts";
import { apportion, convertMinor } from "../src/core/money.ts";
import type { Currency, Day, Entry, MemberId, Minor, Net, State, Transfer } from "../src/core/types.ts";
import { andList, capital, isParty, kindOf, meKeyOf, money, nameOf, sayName, type Kind } from "./render.ts";
import { CARRY_MARK, standingOf } from "./tab-view.ts";

// ------------------------------------------------------------------ where someone stands, in words

/** "Ben owes you", "You owe Ana and Cy", "You + Cy get back": the line of the one at `k` (the viewer, or their party)
 * whose net is `a`. The group page's header and the start page's rows say it with this one function. */
export function standLabel(st: State, me: MemberId, k: string, a: Minor, transfers: Transfer[]): string {
  const self = sayName(st, k, me);
  if (a > 0) {
    const from = transfers.filter((t) => t.to === k).map((t) => t.from);
    const many = from.length > 1 || from.some(isParty);
    return from.length ? `${capital(andList(from.map((f) => sayName(st, f, me))))} ${many ? "owe" : "owes"} ${self}` : `${capital(self)} get back`;
  }
  const to = transfers.filter((t) => t.from === k).map((t) => sayName(st, t.to, me));
  return to.length ? `${capital(self)} owe ${andList(to)}` : `${capital(self)} owe`;
}

/** The currencies a group's money can be shown in: those its live entries are in or carry a rate into, and the main
 * one a note chose. The same on the group's page. */
export function viewCurrencies(st: State): Currency[] {
  const set = new Set<Currency>();
  for (const e of st.entries) {
    if (e.voided) continue;
    set.add(e.body.currency);
    for (const f of e.body.fx ?? []) set.add(f.to);
  }
  if (st.mainCurrency && set.size) set.add(st.mainCurrency);
  return [...set].sort();
}

/** A group's nets as its own page opens: all in its main currency (an entry's own rate, else its day's market rate),
 * what has no rate apart; each currency as paid when nothing converts. People who settle together are one. */
function groupNets(st: State, days: DayTables): { cards: Array<{ cur: Currency; net: Net }>; lead: Currency; need: Day[]; missing: number; daily: boolean } {
  const merged = (net: Net) => (st.together?.length ? mergeNet(net, st.together) : net);
  const each = (nets: Record<Currency, Net>) => Object.keys(nets).sort().map((cur) => ({ cur, net: merged(nets[cur]!) }));
  const curs = viewCurrencies(st);
  const main = mainCurrencyOf(st)?.currency ?? "";
  let need: Day[] = [];
  let missing = 0;
  if (curs.length > 1 && curs.includes(main)) {
    const cv = viewIn(st, main, {}, days);
    need = cv.unknownDays;
    missing = cv.missing.length;
    if (!nothingConverts(st, cv)) return { cards: [{ cur: main, net: merged(cv.net) }, ...each(cv.unconverted)], lead: main, need, missing, daily: cv.daily.length > 0 };
  }
  const cards = each(balances(st));
  return { cards, lead: main || cards[0]?.cur || "", need, missing, daily: false };
}

/**
 * A group's line on the start page for `me`, as its own page opens: "Ben owes you 120.00 EUR"; what has no rate into
 * the main currency after it, so the rows are all the top number is made of. `need`: days whose market table would
 * change it and is not known here yet.
 */
export function groupLine(st: State, me: MemberId, days: DayTables): { text: string; need: Day[] } {
  if (!st.entries.length) return { text: "Nothing logged yet", need: [] };
  const { cards, lead, need } = groupNets(st, days);
  const mine = cards.flatMap((c) => {
    const k = meKeyOf(c.net, me);
    return k && c.net[k] ? [{ ...c, k, a: c.net[k]! }] : [];
  });
  if (!mine.length) return { text: "You're all square", need };
  mine.sort((a, b) => Number(b.cur === lead) - Number(a.cur === lead));
  return { text: mine.map((x) => `${standLabel(st, me, x.k, x.a, simplify(x.net))} ${money(Math.abs(x.a), x.cur)}`).join(" · "), need };
}

/** An open balance in another currency, at the latest market rate: what it is worth now. undefined: no rate. */
function worth(a: Minor, from: Currency, to: Currency, latest: MarketTable | null): Minor | undefined {
  if (from === to) return a;
  const rate = marketRate(latest, from, to);
  if (!rate) return undefined;
  try {
    return convertMinor(a, from, to, rate);
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ one ledger's slice

/** One day's spending of one kind: day, kind, the person's share, what they paid, how many expenses. */
export type Row = [day: Day, kind: Kind, share: Minor, paid: Minor, n: number];

/** What the start page needs of one ledger, all in `cur`. */
export interface Slice {
  /** the passkey and the member it is of here, and the name that member goes by */
  cred: string;
  member: MemberId;
  who: string;
  seq: number;
  hash: string;
  cur: Currency;
  /** > 0: they get back, < 0: they owe; null in a closed tab (its balance lives on in a fresh one, if any) */
  stand: Minor | null;
  /** where they stand in entries with no rate into `cur`, per currency */
  rest: Array<[Currency, Minor]>;
  /** who they count as one with ("Cy"), when they settle together */
  party?: string;
  rows: Row[];
  /** expenses of theirs with no rate into `cur`: not in `rows` */
  left: number;
  /** open balances with no rate into `cur`, and entries the record's own page has no rate for now */
  out: number;
  /** some expense went in at its day's market rate: what was spent is "about" */
  approx: boolean;
  /** the same of `stand`: today's rate, or a day's, is in it */
  about: boolean;
  /** live entries: how big the ledger is */
  live: number;
  /** nothing in it can change while the record stays the same (every market rate used is of a day that is final) */
  final: boolean;
}

/** An expense that is spending. Not: a closed tab's balance carried into the fresh one (its expenses are counted in the
 * closed one), and what was brought in from elsewhere only to move money (an opening balance, a settlement). An entry
 * logged here as an expense is one, whatever it is called. */
export function isSpending(e: Entry): boolean {
  if (e.kind !== "expense" || e.voided) return false;
  const { imported, kind, desc } = e.body;
  if (imported === undefined) return true;
  if (imported.startsWith(CARRY_MARK)) return false;
  if (/^\s*opening balance/i.test(desc)) return false; // "Opening balance for rent" is no rent, whatever its category
  if (kind && kind.trim().toLowerCase() !== "other") return kindOf(kind, desc) !== "payment";
  return !/^\s*(settl|vyrovnan)/i.test(desc) && kindOf(undefined, desc) !== "payment"; // no category: the words say it
}

/** How much a slice is missing for want of a rate (counted, not added: two entries that cancel out in their own
 * currency are missing all the same). */
const gaps = (s: Slice): number => s.left + s.out;

/**
 * Which of two slices of one ledger to keep: `next`, just worked out, or `old`, kept from before. Never an older record
 * over a newer one, and never, of the same record, one missing more (its rates could not be had just now).
 */
export function better(old: Slice | undefined, next: Slice): Slice {
  if (!old || old.cur !== next.cur || old.cred !== next.cred || old.member !== next.member) return next;
  if (old.seq > next.seq) return old;
  return old.hash === next.hash && gaps(old) < gaps(next) ? old : next;
}

/** An expense `me` paid for or has a share of: what their spending is made of. */
const isTheirs = (e: Entry, me: MemberId): boolean => e.kind === "expense" && isSpending(e) && (e.body.paid.some((p) => p.m === me) || e.body.owed.some((o) => o.m === me));

/** The days whose market rates `me`'s slice in `cur` is made with: into `cur` for what they spent, and into a group's
 * own main currency for what is open in it. Newest first. */
export function rateDays(st: State, me: MemberId, cur: Currency): Day[] {
  const main = st.tab ? undefined : mainCurrencyOf(st)?.currency;
  return [...new Set([...marketDays(st.entries.filter((e) => isTheirs(e, me)), cur), ...(main ? marketDays(st.entries, main) : [])])].sort().reverse();
}

/** `latest`: the newest market table, for what is open now. `isFinal`: that day's market table will not change any
 * more. `need`: days whose table is not known here yet. */
export function sliceOf(st: State, me: { member: MemberId; cred: string }, cur: Currency, days: DayTables, latest: MarketTable | null, isFinal: (day: Day) => boolean): { slice: Slice; need: Day[] } {
  const need = new Set<Day>();
  const rows = new Map<string, Row>();
  let left = 0;
  let approx = false;
  for (const e of st.entries) {
    if (e.kind !== "expense" || !isTheirs(e, me.member)) continue;
    const b = e.body;
    const at = b.paid.findIndex((p) => p.m === me.member);
    const r = entryIn(e, cur, {}, days);
    if ("reason" in r) {
      left++;
      if (r.unknownDay) need.add(r.unknownDay);
      continue;
    }
    if (r.rate?.day) approx = true;
    const share = shareIn(e, me.member, r.total);
    const paid = at >= 0 && r.total > 0 ? apportion(r.total, b.paid.map((p) => p.amt))[at]! : 0;
    if (!share && !paid) continue;
    const kind = kindOf(b.kind, b.desc);
    const key = `${b.date}|${kind}`;
    const row = rows.get(key) ?? [b.date, kind, 0, 0, 0];
    row[2] += share;
    row[3] += paid;
    if (share) row[4]++;
    rows.set(key, row);
  }
  let stand: Minor | null = null;
  let party: string | undefined;
  let out = 0;
  let about = false;
  let moves = false; // today's rate is in it: worked out again at every visit
  const rest: Array<[Currency, Minor]> = [];
  if (!st.closed) {
    let open: Array<[Currency, Minor]>;
    if (st.tab) open = standingOf(st, me.member).map((x) => [x.currency, x.amount]);
    else {
      const g = groupNets(st, days);
      for (const d of g.need) need.add(d);
      out = g.missing;
      about = g.daily;
      open = g.cards.flatMap(({ cur: c, net }) => {
        const k = meKeyOf(net, me.member);
        return k && net[k] ? [[c, net[k]!] as [Currency, Minor]] : [];
      });
    }
    stand = 0;
    for (const [c, a] of open) {
      if (c !== cur) moves = true;
      const w = worth(a, c, cur, latest);
      if (w === undefined) {
        rest.push([c, a]);
        out++;
      } else {
        stand += w;
        if (c !== cur) about = true;
      }
    }
    const p = st.together?.find((x) => x.includes(me.member));
    if (p) party = andList(p.filter((m) => m !== me.member).map((m) => nameOf(st, m)));
  }
  return {
    slice: {
      cred: me.cred,
      member: me.member,
      who: nameOf(st, me.member),
      seq: st.head.seq,
      hash: st.head.hash,
      cur,
      stand,
      rest,
      ...(party ? { party } : {}),
      rows: [...rows.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)),
      left,
      out,
      approx,
      about,
      live: st.entries.filter((e) => !e.voided).length,
      final: !need.size && !moves && rateDays(st, me.member, cur).every(isFinal),
    },
    need: [...need].sort().reverse(),
  };
}

// ------------------------------------------------------------------ across ledgers

/** The currency the totals start in: the main one of the ledgers with the most live entries. `prev`, what the page
 * showed last, stays until another has more than twice its entries, so two of a size never take turns. */
export function pickCurrency(states: State[], prev?: Currency): Currency | undefined {
  const count = new Map<Currency, number>();
  for (const st of states) {
    const main = mainCurrencyOf(st)?.currency;
    if (main) count.set(main, (count.get(main) ?? 0) + st.entries.filter((e) => !e.voided).length);
  }
  const top = [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
  return prev && count.has(prev) && count.get(prev)! * 2 >= top![1] ? prev : top?.[0];
}

const some = <X>(xs: Iterable<X>, is: (x: X) => boolean): boolean => [...xs].some(is);

/**
 * One person's ledgers out of the slices of a device. A phone two people share never adds them up: the one with the
 * most in their ledgers is shown, `others` names the rest. The same person: the same passkey; the same name (each
 * group makes its own passkey), unless some record has the two as different people (`records`: the passkeys in each);
 * or both passkeys in `same` (the person said so here).
 */
export function onePerson<T extends { slice: Slice }>(all: T[], records: string[][] = [], same: string[] = []): { who: string; mine: T[]; others: string[] } {
  const pair = (a: string, b: string) => (a < b ? `${a} ${b}` : `${b} ${a}`);
  // everyone in one record is someone else than the others in it, whoever is looking
  const apart = new Set<string>();
  for (const creds of records) creds.forEach((c, i) => creds.slice(i + 1).forEach((d) => apart.add(pair(c, d))));
  const said = new Set(same);
  type Person = { creds: Set<string>; names: Set<string>; list: T[] };
  const by = new Map<string, Person>();
  for (const x of all) {
    const p = by.get(x.slice.cred) ?? { creds: new Set([x.slice.cred]), names: new Set<string>(), list: [] };
    p.names.add(x.slice.who.trim().toLowerCase());
    p.list.push(x);
    by.set(x.slice.cred, p);
  }
  const people = [...by.values()];
  const one = (a: Person, b: Person) =>
    ((some(a.creds, (c) => said.has(c)) && some(b.creds, (c) => said.has(c))) || some(a.names, (n) => b.names.has(n))) && !some(a.creds, (c) => some(b.creds, (d) => apart.has(pair(c, d))));
  for (let i = 0; i < people.length; i++) {
    for (let j = i + 1; j < people.length; j++) {
      const [a, b] = [people[i]!, people[j]!];
      if (!one(a, b)) continue;
      people.splice(j, 1);
      people[i] = { creds: new Set([...a.creds, ...b.creds]), names: new Set([...a.names, ...b.names]), list: [...a.list, ...b.list] };
      i = -1; // a bigger one may take in, or keep out, one already looked at
      break;
    }
  }
  const size = (p: Person) => p.list.reduce((n, x) => n + x.slice.live, 0);
  const biggest = (p: Person) => p.list.reduce((m, x) => (x.slice.live > m.slice.live ? x : m)).slice.who;
  people.sort((a, b) => size(b) - size(a) || (biggest(a) < biggest(b) ? -1 : 1));
  const top = people[0];
  if (!top) return { who: "", mine: [], others: [] };
  return { who: biggest(top), mine: all.filter((x) => top.list.includes(x)), others: people.slice(1).map(biggest) };
}

export interface Stand {
  /** what others owe them, and what they owe, added up ledger by ledger */
  get: Minor;
  owe: Minor;
  net: Minor;
  approx: boolean;
  /** left out, no rate into the currency: per currency what others owe them and what they owe (never set off against
   * each other, so two open debts can't look like none) */
  rest: Array<[cur: Currency, get: Minor, owe: Minor]>;
}

export function standOf(slices: Slice[]): Stand {
  const rest = new Map<Currency, [Minor, Minor]>();
  const out: Stand = { get: 0, owe: 0, net: 0, approx: false, rest: [] };
  for (const s of slices) {
    if (s.stand === null) continue;
    if (s.stand > 0) out.get += s.stand;
    else out.owe -= s.stand;
    if (s.stand && s.about) out.approx = true;
    for (const [c, a] of s.rest) {
      const [get, owe] = rest.get(c) ?? [0, 0];
      rest.set(c, a > 0 ? [get + a, owe] : [get, owe - a]);
    }
  }
  out.net = out.get - out.owe;
  out.rest = [...rest].sort(([a], [b]) => (a < b ? -1 : 1)).map(([c, [get, owe]]) => [c, get, owe]);
  return out;
}

// ------------------------------------------------------------------ spending over time

export type RangeId = "30d" | "12m" | "all";
export type Unit = "day" | "week" | "month" | "year";

export interface Bucket {
  from: Day;
  to: Day;
  share: Minor;
  n: number;
}

/** Which part of the spending: all of it, one kind, or one ledger. */
export type Pick = { kind: Kind } | { ledger: string } | null;

export interface Spend {
  from: Day;
  to: Day;
  /** calendar days from..to, both counted */
  days: number;
  unit: Unit;
  share: Minor;
  paid: Minor;
  n: number;
  buckets: Bucket[];
  /** biggest first */
  kinds: Array<{ kind: Kind; share: Minor; n: number }>;
  ledgers: Array<{ id: string; share: Minor; n: number }>;
}

const DAY = 86_400_000;
/** The ledger takes any calendar day from 0001-01-01 to 9999-12-31 (a typo too): everything below steps in time, never
 * in text, and only writes days inside that. */
const at = (d: Day): number => Date.parse(`${d}T00:00:00Z`);
const dayOf = (ms: number): Day => new Date(ms).toISOString().slice(0, 10);
const utc = (y: number, m: number): number => new Date(0).setUTCFullYear(y, m, 1);
export const addDays = (d: Day, n: number): Day => dayOf(at(d) + n * DAY);
const span = (from: Day, to: Day): number => Math.round((at(to) - at(from)) / DAY) + 1;

/** Where "the last 30 days" and "12 months" end: tomorrow when something is dated tomorrow (a friend in a later time
 * zone, while it is still today here), else today. They stay 30 days and 12 months long. A booking further ahead is not
 * in them. */
const reach = (days: Day[], today: Day): Day => {
  const soon = addDays(today, 1);
  return days.reduce((a, b) => (b > a && b <= soon ? b : a), today);
};

function rangeOf(range: RangeId, oldest: Day, newest: Day, today: Day, end: Day = today): { from: Day; to: Day } {
  if (range === "all") return { from: oldest, to: newest };
  const [y, m] = today.split("-").map(Number) as [number, number];
  const from = range === "30d" ? addDays(end, -29) : end > today ? addDays(dayOf(utc(y, m - 12)), 1) : dayOf(utc(y, m - 12));
  return { from: oldest > from ? oldest : from, to: end };
}

/** The ranges worth offering: all of it, and each shorter one that has something in it and leaves something out. */
export function rangesFor(rows: Row[], today: Day): RangeId[] {
  const spent = rows.filter((r) => r[2] > 0).map((r) => r[0]);
  const out: RangeId[] = [];
  for (const id of ["30d", "12m"] as const) {
    const { from, to } = rangeOf(id, "0001-01-01", today, today, reach(spent, today));
    const inside = spent.filter((d) => d >= from && d <= to).length;
    if (inside && inside < spent.length) out.push(id);
  }
  return [...out, "all"];
}

/** At most this many yearly columns: a longer stretch puts several years into each. */
const MAX_YEARS = 40;

/** The start of the bucket a moment is in (the day, its Monday, the month's first, the first of `years` years), and the
 * next one's. */
function bucketAt(ms: number, unit: Unit, years: number): [start: number, next: number] {
  if (unit === "day") return [ms, ms + DAY];
  const d = new Date(ms);
  if (unit === "week") {
    const monday = ms - ((d.getUTCDay() + 6) % 7) * DAY;
    return [monday, monday + 7 * DAY];
  }
  const y = d.getUTCFullYear();
  if (unit === "month") return [utc(y, d.getUTCMonth()), utc(y, d.getUTCMonth() + 1)];
  const first = y - (y % years);
  return [utc(first, 0), utc(first + years, 0)];
}

/** What the person spent in `range`, cut into days, weeks, months or years so that the columns stay few enough to read
 * on a phone. null: nothing in it. The kinds and ledgers are of the whole range; `pick` narrows only the buckets. */
export function spendOf(ledgers: Array<{ id: string; rows: Row[] }>, range: RangeId, today: Day, pick: Pick = null): Spend | null {
  const all = ledgers.flatMap((l) => l.rows.map((r) => ({ id: l.id, r })));
  const days_ = all.map((x) => x.r[0]); // a day they only paid for others too: "you paid" has it
  if (!days_.length) return null;
  const { from, to } = rangeOf(range, days_.reduce((a, b) => (b < a ? b : a)), days_.reduce((a, b) => (b > a ? b : a)), today, reach(days_, today));
  const inside = all.filter((x) => x.r[0] >= from && x.r[0] <= to);
  if (!inside.some((x) => x.r[2] > 0)) return null;
  const days = span(from, to);
  const unit: Unit = days <= 35 ? "day" : days <= 190 ? "week" : days <= 1100 ? "month" : "year";
  const buckets: Bucket[] = [];
  const index = new Map<number, Bucket>();
  const years = Math.ceil((days / 365.25 + 1) / MAX_YEARS);
  for (let t = at(from); t <= at(to); ) {
    const [start, next] = bucketAt(t, unit, years);
    const b: Bucket = { from: dayOf(t), to: next > at(to) ? to : dayOf(next - DAY), share: 0, n: 0 };
    buckets.push(b);
    index.set(start, b);
    t = next;
  }
  const kinds = new Map<Kind, { kind: Kind; share: Minor; n: number }>();
  const by = new Map<string, { id: string; share: Minor; n: number }>();
  let share = 0;
  let paid = 0;
  let n = 0;
  for (const { id, r } of inside) {
    share += r[2];
    paid += r[3];
    n += r[4];
    const k = kinds.get(r[1]) ?? { kind: r[1], share: 0, n: 0 };
    k.share += r[2];
    k.n += r[4];
    kinds.set(r[1], k);
    const l = by.get(id) ?? { id, share: 0, n: 0 };
    l.share += r[2];
    l.n += r[4];
    by.set(id, l);
    if (pick && ("kind" in pick ? pick.kind !== r[1] : pick.ledger !== id)) continue;
    const b = index.get(bucketAt(at(r[0]), unit, years)[0])!;
    b.share += r[2];
    b.n += r[4];
  }
  const big = (a: { share: Minor }, b: { share: Minor }) => b.share - a.share;
  return { from, to, days, unit, share, paid, n, buckets, kinds: [...kinds.values()].filter((k) => k.share > 0).sort(big), ledgers: [...by.values()].filter((l) => l.share > 0).sort(big) };
}

/** What a kind is called here. */
export const KIND_LABEL: Partial<Record<Kind, string>> = {
  food: "Food and drinks",
  groceries: "Groceries",
  stay: "Places to stay",
  transport: "Getting around",
  flight: "Flights",
  ticket: "Activities",
  sport: "Sport",
  health: "Health",
  shopping: "Shopping",
  fees: "Fees",
};
export const kindLabel = (k: Kind): string => KIND_LABEL[k] ?? "Other";
