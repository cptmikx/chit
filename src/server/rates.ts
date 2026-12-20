// Market rates: public USD-based tables, one per calendar day. They serve the VIEWS (an entry with no rate of its
// own is shown at the market rate of its own day) and the AUTOMATIC rate a new entry records (the market rate of its
// day into the group's main currency, marked automatic). A view never writes anything into a record.
//
// Two public sources, and every request carries only a day (nothing about any group or person):
// - the dated tables (fawazahmed0 currency-api, on jsdelivr, with its pages.dev mirror as the fallback): one file per
//   day. A past day's table never changes, so once fetched it is kept for good in the database (`rate_days`), and
//   neither a restart nor a phone asking again fetches it twice. Today's file is kept 6 hours in memory only.
// - the "latest" table (open.er-api.com, at most every 6 hours): GET /api/rates without a day, and today's table
//   while the dated source has no file for today yet.
// Never a request for a day after today (UTC), never one before FIRST_DAY; a day with no file (404) is "no market rate
// for that day". A day that has begun only east of UTC (an entry dated today in Auckland while it is still yesterday in
// UTC) gets today's table: the newest there is.
import { cappedText } from "./capped.ts";

export interface RateTable {
  /** every rate is units of that currency for 1 USD */
  base: "USD";
  /** the day the table is of, YYYY-MM-DD */
  day: string;
  /** shown next to every converted amount */
  source: string;
  rates: Record<string, number>;
  /** a past day's table kept for good: what corroborated it ("kept day 2026-12-09", "latest table of 2026-12-10");
   * unset on today's and on one used for an hour only (not corroborated) */
  checked?: string;
}

export const RATES_URL = "https://open.er-api.com/v6/latest/USD";
/** The dated tables: one file per day, its mirror when the first does not answer. */
export const dayUrl = (day: string): string => `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${day}/v1/currencies/usd.min.json`;
export const dayMirrorUrl = (day: string): string => `https://${day}.currency-api.pages.dev/v1/currencies/usd.min.json`;
export const DAY_SOURCE = "market rate (fawazahmed0 currency-api)";
/** The dated source starts in March 2024 (its first published version); an earlier day is never asked for. If it
 * turns out to start later, the 404 for such a day simply means "no market rate for that day". */
export const FIRST_DAY = "2024-03-01";
/** A table is a few KB; a larger answer is not one. */
const RATES_MAX_BYTES = 1024 * 1024;

/** At most this many days' tables are fetched for one view; the rest come in on the next call. */
export const DAYS_PER_CALL = 20;
/** A write waits at most this long for the automatic rate's table (both hosts and the latest table together); past it
 * the entry is saved without a rate. Views may wait for their fetches. */
export const WRITE_BUDGET_MS = 2500;

const KEEP_MS = 6 * 60 * 60 * 1000;
/** How long the last good latest table may still serve after refreshes started failing. */
const STALE_MAX_MS = 3 * 24 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
/** a day with no file: asked again after this long (a past day's file may still be on its way) */
const MISSING_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 6000;
/** the furthest any zone is ahead of UTC (UTC+14): a day has begun somewhere when it has begun there */
const AHEAD_MS = 14 * 60 * 60 * 1000;
/** fetches at once, within one call */
const POOL = 4;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day YYYY-MM-DD ("2026-02-31" is not one). */
export function isDay(v: unknown): v is string {
  if (typeof v !== "string" || !DAY_RE.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

/** A table must have at least this many currencies (both sources carry 150+). */
export const MIN_CURRENCIES = 100;
/** A value outside these bounds (units per 1 USD) is not believed: that currency is left out of the table. */
const MIN_VALUE = 1e-9;
const MAX_VALUE = 1e9;

/** Only three-letter codes with a finite number within [1e-9, 1e9] (others are left out); USD must be exactly 1 and
 * at least MIN_CURRENCIES currencies there, else the whole table is refused. */
function cleanRates(raw: unknown, upper: boolean): Record<string, number> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rates: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const code = upper ? key.toUpperCase() : key;
    if (!(upper ? /^[a-z]{3}$/ : /^[A-Z]{3}$/).test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value) && value >= MIN_VALUE && value <= MAX_VALUE) rates[code] = value;
  }
  return rates.USD === 1 && Object.keys(rates).length >= MIN_CURRENCIES ? rates : null;
}

/** The fiat currencies (ISO 4217) the neighbour check compares; crypto can move more than that in a week. */
const FIAT = new Set(
  (
    "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF " +
    "CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG " +
    "HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA " +
    "MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD " +
    "RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX " +
    "UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWL " +
    // newer or replacing codes (ISO 4217 amendments 2021-2025), and ones the sources still carry after withdrawal
    "CUC SLL VED XCG ZWG"
  ).split(" "),
);
/** A fiat currency that moved by more than this factor against a kept day at most NEIGHBOUR_DAYS away makes the two
 * tables disagree. */
export const SUSPECT_FACTOR = 3;
const NEIGHBOUR_DAYS = 7;
/** Against the independent latest table the bound grows with the gap: 3x up to this many days, FAR_FACTOR beyond. */
const NEAR_LATEST_DAYS = 30;
const FAR_FACTOR = 10;

/** Two honest sources still disagree wildly on a handful of currencies (redenominated or with several official
 * rates: SYP, ZWL, ...). Up to this many fiat currencies off: those currencies are left out, the table stands. More:
 * the table as a whole disagrees. */
export const ODD_MAX = 5;

/** Every fiat currency of `rates` that is off by more than `factor` against `near`. */
export function oddOnes(rates: Record<string, number>, near: Record<string, number>, factor: number = SUSPECT_FACTOR): string[] {
  const out: string[] = [];
  for (const [code, v] of Object.entries(rates)) {
    const w = near[code];
    if (!FIAT.has(code) || w === undefined) continue;
    if (v / w > factor || w / v > factor) out.push(code);
  }
  return out;
}

/** A fiat currency of `rates` that is off by more than `factor` against `near`, when more than ODD_MAX are (the two
 * tables disagree as a whole); undefined when at most ODD_MAX are (see oddOnes: those are left out instead). */
export function suspectMove(rates: Record<string, number>, near: Record<string, number>, factor: number = SUSPECT_FACTOR): string | undefined {
  const odd = oddOnes(rates, near, factor);
  return odd.length > ODD_MAX ? odd[0] : undefined;
}

/** How far a day's table may be from the latest table of `latestDay`: 3x within 30 days, 10x beyond. */
export function latestFactor(day: string, latestDay: string): number {
  const gap = Math.abs(Date.parse(`${day}T00:00:00Z`) - Date.parse(`${latestDay}T00:00:00Z`)) / 86_400_000;
  return gap <= NEAR_LATEST_DAYS ? SUSPECT_FACTOR : FAR_FACTOR;
}

/** Parses the latest source's answer; null when it is not what we expect. */
export function parseRates(body: unknown): RateTable | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.result !== "success" || b.base_code !== "USD") return null;
  const rates = cleanRates(b.rates, false);
  if (!rates) return null;
  const unix = typeof b.time_last_update_unix === "number" ? b.time_last_update_unix : NaN;
  const when = Number.isFinite(unix) ? new Date(unix * 1000) : new Date();
  return { base: "USD", day: when.toISOString().slice(0, 10), source: "market rate (exchangerate-api.com)", rates };
}

/** Parses a dated file ({"date": "2026-12-08", "usd": {"clp": 1028.51, ...}}) for `day`; null when it is not that. */
export function parseDayRates(body: unknown, day: string): RateTable | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.date !== day) return null;
  const rates = cleanRates(b.usd, true);
  return rates ? { base: "USD", day, source: DAY_SOURCE, rates } : null;
}

/** A getter for the latest table, fetched when its copy is older than 6 hours. On failure: the last copy, else null. */
export function marketRates(fetchImpl: typeof fetch = fetch, now: () => number = Date.now): () => Promise<RateTable | null> {
  let kept: RateTable | null = null;
  let at = -Infinity;
  let tried = -Infinity;
  let running: Promise<RateTable | null> | null = null;
  return () => {
    const t = now();
    if (kept && t - at < KEEP_MS) return Promise.resolve(kept);
    // When a refresh fails, the copy of before still serves, but only while it is recent: after STALE_MAX_MS it is
    // nobody's "latest" any more (it must not vouch for a day's table, nor price anything), so: no table.
    const stale = (): RateTable | null => (kept && now() - at < STALE_MAX_MS ? kept : null);
    // a fetch on its way first: a second caller waits for it (not the empty copy of before it)
    if (running) return running;
    if (t - tried < RETRY_MS) return Promise.resolve(stale());
    tried = t;
    running = (async () => {
      try {
        const res = await fetchImpl(RATES_URL, { signal: AbortSignal.timeout(8000), redirect: "error", headers: { accept: "application/json" } });
        if (!res.ok) return stale();
        const table = parseRates(JSON.parse(await cappedText(res, RATES_MAX_BYTES)));
        if (table) {
          kept = table;
          at = now();
        }
        return stale();
      } catch {
        return stale();
      } finally {
        running = null;
      }
    })();
    return running;
  };
}

/** Where past days' tables are kept for good (the server's SQLite `rate_days`). */
export interface DayStore {
  getRateDay(day: string): { source: string; json: string; checked: string } | undefined;
  keepRateDay(day: string, source: string, json: string, fetchedAt: number, checked: string): void;
  dropRateDay(day: string): number;
}

/** What a fetched table may be used for: kept for good (corroborated, by what), used for an hour, or not at all. */
type Verdict = { keep: string } | "use" | "refuse";

const plusDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** What views and the automatic rate ask for. */
export interface Market {
  /** the newest table: GET /api/rates without a day */
  latest(): Promise<RateTable | null>;
  /**
   * The tables of these days. Known ones (memory, database) at once; at most `max` of the missing ones fetched (newest
   * first). In the answer: a table, null (no table for that day: a future day, one before FIRST_DAY, a 404, or the
   * source down), or the day left out (not fetched this call: not known yet).
   */
  days(days: string[], max?: number): Promise<Map<string, RateTable | null>>;
  /** today (UTC) by this market's clock */
  today(): string;
}

/** The answer of one dated request: a table, "none" (no such file), or "down" (network or server error). */
type Got = RateTable | "none" | "down";

/**
 * The market: dated tables for past days (kept for good in `store` once corroborated), today's dated table for 6 hours
 * (else the latest table, while the dated source has no file for today yet), the latest table for GET /api/rates.
 * Concurrent asks for one day share one fetch; a source that is down is not asked again for 10 minutes.
 *
 * Corroboration, before a fetched table is used: kept days at most 7 days around it agree (no fiat currency moved more
 * than 3x): kept. No kept day near it: the independent latest table decides (3x up to 30 days apart, 10x beyond); no
 * latest table to ask: used for an hour, never kept. It disagrees with exactly one kept day: the latest table decides
 * which of the two is wrong (a wrong kept day is dropped); undecided: neither is used for an hour. It disagrees with
 * two or more kept days that agree among themselves: not used.
 */
export function market(opts: {
  fetchImpl?: typeof fetch;
  now?: () => number;
  store?: DayStore;
  latest?: () => Promise<RateTable | null>;
  /** one line when a table is refused as suspect */
  log?: (msg: string) => void;
}): Market {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const latest = opts.latest ?? marketRates(fetchImpl, now);
  /** kept for good (corroborated) */
  const past = new Map<string, RateTable>();
  /** past days used for an hour only (nothing to corroborate them with yet) */
  const brief = new Map<string, { table: RateTable; until: number }>();
  /** kept days not used until then (a disagreement nothing could decide) */
  const distrust = new Map<string, number>();
  const todays = new Map<string, { table: RateTable; at: number }>();
  /** day -> until when it counts as having no file */
  const missing = new Map<string, number>();
  const running = new Map<string, Promise<RateTable | null>>();
  let downUntil = -Infinity;
  /** the first host did not answer: straight to the mirror until then (one slow host costs one timeout, not 20) */
  let cdnDownUntil = -Infinity;
  const today = () => new Date(now()).toISOString().slice(0, 10);

  async function get(url: string, day: string): Promise<Got> {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error", headers: { accept: "application/json" } });
      if (res.status === 404) return "none";
      if (!res.ok) return "down";
      return parseDayRates(JSON.parse(await cappedText(res, RATES_MAX_BYTES)), day) ?? "none";
    } catch {
      return "down";
    }
  }

  /** What is known about `day` without asking anyone: a table, null (none), or undefined (to fetch). A day after
   * today is asked as today. */
  function known(day: string, t: string): RateTable | null | undefined {
    if (!isDay(day) || day < FIRST_DAY || day > new Date(now() + AHEAD_MS).toISOString().slice(0, 10)) return null;
    if (day > t) {
      const k = known(t, t);
      return k ? { ...k, day } : k;
    }
    if (day < t) {
      if ((distrust.get(day) ?? -Infinity) > now()) return null;
      const k = keptTable(day);
      if (k) return k;
      const b = brief.get(day);
      if (b && b.until > now()) return b.table;
    } else {
      const kept = todays.get(day);
      if (kept && now() - kept.at < KEEP_MS) return kept.table;
    }
    if ((missing.get(day) ?? -Infinity) > now()) return null;
    return undefined;
  }

  /** A day kept for good, from memory or the database (read once). */
  function keptTable(day: string): RateTable | undefined {
    const mem = past.get(day);
    if (mem) return mem;
    const row = opts.store?.getRateDay(day);
    if (!row) return undefined;
    try {
      const rates = cleanRates(JSON.parse(row.json), false);
      if (!rates) return undefined;
      const table: RateTable = { base: "USD", day, source: row.source, rates, checked: row.checked };
      past.set(day, table);
      return table;
    } catch {
      return undefined; // an unreadable row is fetched again
    }
  }

  /** The kept past days at most NEIGHBOUR_DAYS around `day`, nearest first (none that is distrusted for now). */
  function neighbours(day: string, t: string): RateTable[] {
    const out: RateTable[] = [];
    for (let i = 1; i <= NEIGHBOUR_DAYS; i++) {
      for (const d of [plusDays(day, -i), plusDays(day, i)]) {
        if (d >= t || d < FIRST_DAY || (distrust.get(d) ?? -Infinity) > now()) continue;
        const k = keptTable(d);
        if (k) out.push(k);
      }
    }
    return out;
  }

  const say = (table: RateTable) => `market table of ${table.day} (${table.source})`;

  /** What a fetched table may be used for (see the comment on market()). Logs one line whenever it refuses or drops. */
  async function judge(fetched: RateTable, t: string): Promise<{ verdict: Verdict; table: RateTable }> {
    // a handful of currencies (at most ODD_MAX) the reference prices wildly differently are left out of this day's
    // table (a new object: nothing shared is changed): nothing is priced with them, and they do not condemn the rest.
    // The reference is the independent latest table, asked every time, so a currency a kept day lacks cannot come back
    // unchecked; only when it cannot be fetched, the kept days around it.
    const ref0 = await latest().catch(() => null);
    const leftOut = new Set<string>();
    const strip = (other: Record<string, number>, factor: number): void => {
      const odd = oddOnes(fetched.rates, other, factor);
      if (odd.length && odd.length <= ODD_MAX) for (const c of odd) leftOut.add(c);
    };
    if (ref0) strip(ref0.rates, latestFactor(fetched.day, ref0.day));
    else for (const n of neighbours(fetched.day, t)) strip(n.rates, SUSPECT_FACTOR);
    const table: RateTable = leftOut.size ? { ...fetched, rates: Object.fromEntries(Object.entries(fetched.rates).filter(([c]) => !leftOut.has(c))) } : fetched;
    if (leftOut.size) opts.log?.(`${say(table)}: ${[...leftOut].sort().join(", ")} left out (far off ${ref0 ? `the latest table of ${ref0.day}` : "a kept day near it"})`);
    return { verdict: await decide(table, t, ref0), table };
  }

  /** The table as a whole (see the comment on market()): kept, used for the hour, or refused. */
  async function decide(table: RateTable, t: string, ref0: RateTable | null): Promise<Verdict> {
    const near = neighbours(table.day, t);
    const against = near.filter((n) => suspectMove(table.rates, n.rates));
    if (near.length && !against.length) return { keep: `kept day ${near[0]!.day}` };
    if (against.length >= 2 && against.length === near.length) {
      opts.log?.(`${say(table)} not used: ${suspectMove(table.rates, against[0]!.rates)} moved more than ${SUSPECT_FACTOR}x against ${against.map((n) => n.day).join(" and ")}`);
      return "refuse";
    }
    // nothing kept near it, or exactly one kept day that disagrees: the independent latest table decides
    const ref = ref0;
    const off = (x: RateTable) => (ref ? suspectMove(x.rates, ref.rates, latestFactor(x.day, ref.day)) : undefined);
    const bound = (x: RateTable) => (ref ? `${latestFactor(x.day, ref.day)}x off the latest table of ${ref.day}` : "");
    const old = against[0];
    if (!old) {
      if (!ref) return "use";
      const moved = off(table);
      if (!moved) return { keep: `latest table of ${ref.day}` };
      opts.log?.(`${say(table)} not used: ${moved} is more than ${bound(table)}`);
      return "refuse";
    }
    const moved = suspectMove(table.rates, old.rates)!;
    const newOff = off(table);
    const oldOff = off(old);
    if (ref && oldOff && !newOff) {
      past.delete(old.day);
      try {
        opts.store?.dropRateDay(old.day);
      } catch {
        // gone from memory at least; asked again after a restart
      }
      opts.log?.(`${say(old)} dropped: ${oldOff} is more than ${bound(old)}, and the table of ${table.day} disagrees with it`);
      return { keep: `latest table of ${ref.day}` };
    }
    if (ref && newOff && !oldOff) {
      opts.log?.(`${say(table)} not used: ${moved} moved more than ${SUSPECT_FACTOR}x against ${old.day}, and is more than ${bound(table)}`);
      return "refuse";
    }
    // no latest table, or it does not tell the two apart: neither for an hour
    distrust.set(old.day, now() + MISSING_MS);
    opts.log?.(`${say(table)} and the kept table of ${old.day} disagree (${moved} more than ${SUSPECT_FACTOR}x) and ${ref ? `the latest table of ${ref.day} does not tell which is wrong` : "no latest table to decide"}: neither used for an hour`);
    return "refuse";
  }

  async function fetchDay(day: string, t: string): Promise<RateTable | null> {
    let got: Got = "down";
    if (now() >= downUntil) {
      const cdnUp = now() >= cdnDownUntil;
      if (cdnUp) {
        got = await get(dayUrl(day), day);
        if (got === "down") cdnDownUntil = now() + RETRY_MS;
      }
      if (got === "none" || got === "down") {
        // the mirror: its table wins; "none" from either is "none"; "down" only when both are down
        const second = await get(dayMirrorUrl(day), day);
        if (second !== "down") got = second;
      }
    }
    let verdict: Verdict = "refuse";
    if (got !== "none" && got !== "down") ({ verdict, table: got } = await judge(got, t));
    if (got !== "none" && got !== "down" && verdict !== "refuse") {
      if (day >= t) {
        todays.set(day, { table: got, at: now() });
        return got;
      }
      if (verdict === "use") {
        // nothing to corroborate it with: this hour only, never kept; asked again after
        brief.set(day, { table: got, until: now() + MISSING_MS });
        return got;
      }
      const kept: RateTable = { ...got, checked: verdict.keep };
      past.set(day, kept);
      try {
        opts.store?.keepRateDay(day, got.source, JSON.stringify(got.rates), now(), verdict.keep);
      } catch {
        // kept in memory at least; the database gets it next time
      }
      return kept;
    }
    if (got !== "none" && got !== "down") got = "none"; // refused: no rate for that day, for an hour
    if (got === "down") downUntil = now() + RETRY_MS;
    if (day === t) {
      // no dated file for today yet: the latest table, when it is of today or yesterday, stands for today
      const l = await latest().catch(() => null);
      const yesterday = new Date(Date.parse(`${t}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
      // the latest table cannot judge itself: a kept day near today that disagrees with it as a whole is enough to
      // leave it out; a handful of currencies it prices far off a kept day are left out of today's copy (the shared
      // latest table itself is not changed)
      const nearDays = l ? neighbours(t, t) : [];
      const near = l ? nearDays.find((n) => suspectMove(l.rates, n.rates)) : undefined;
      if (l && near) opts.log?.(`${say({ ...l, day: t })} not used for today: ${suspectMove(l.rates, near.rates)} moved more than ${SUSPECT_FACTOR}x against ${near.day}`);
      if (l && (l.day === t || l.day === yesterday) && !near) {
        const odd = new Set(nearDays.flatMap((n) => oddOnes(l.rates, n.rates)));
        const table: RateTable = { ...l, day: t, rates: Object.fromEntries(Object.entries(l.rates).filter(([c]) => !odd.has(c))) };
        // kept like today's dated table, but only 10 minutes: the dated file is asked for again soon
        todays.set(t, { table, at: now() - KEEP_MS + RETRY_MS });
        return table;
      }
    }
    missing.set(day, now() + (got === "down" ? RETRY_MS : MISSING_MS));
    return null;
  }

  function one(day: string, t: string): Promise<RateTable | null> {
    let p = running.get(day);
    if (!p) {
      p = fetchDay(day, t).finally(() => running.delete(day));
      running.set(day, p);
    }
    return p;
  }

  return {
    latest,
    today,
    async days(list, max = DAYS_PER_CALL) {
      const t = today();
      const out = new Map<string, RateTable | null>();
      const todo: string[] = [];
      for (const day of [...new Set(list)].sort().reverse()) {
        const k = known(day, t);
        if (k !== undefined) out.set(day, k);
        else todo.push(day);
      }
      const take = todo.slice(0, Math.max(0, max));
      for (let i = 0; i < take.length; i += POOL) {
        const batch = take.slice(i, i + POOL);
        // a day begun only east of UTC is fetched as today (one request for both), then carries its own day
        const got = await Promise.all(batch.map((d) => one(d > t ? t : d, t)));
        batch.forEach((d, j) => {
          const g = got[j]!;
          out.set(d, g && d > t ? { ...g, day: d } : g);
        });
      }
      return out;
    },
  };
}

/** A market with one fixed "latest" table (a test, or a caller that has only that): it stands for today only. */
export function latestOnly(latest: () => Promise<RateTable | null>, now: () => number = Date.now): Market {
  const today = () => new Date(now()).toISOString().slice(0, 10);
  return {
    latest,
    today,
    async days(list) {
      const t = today();
      const out = new Map<string, RateTable | null>();
      for (const day of new Set(list)) {
        if (day !== t) {
          out.set(day, null);
          continue;
        }
        const l = await latest().catch(() => null);
        out.set(day, l ? { ...l, day } : null);
      }
      return out;
    },
  };
}
