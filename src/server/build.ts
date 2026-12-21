/**
 * Tool input -> event bodies. People via findMember (or "me"), amounts via parseAmount, weights scaled to exact
 * integers, rates taken as given / derived from a bank charge / derived from the payer's cash sources. Every bad
 * input throws InputError with a sentence that says what to fix. Nothing here writes.
 */
import { withoutChatQuote } from "../core/note-text.ts";
import { dayText, rateText } from "../core/show.ts";
import { findMember } from "../core/chain.ts";
import { autoFx, autoRateDay, autoTarget, isAutoRate, reservedSource, type DayTables } from "../core/convert.ts";
import { BAD_TEXT_RE, canonical, nameKey } from "../core/codec.ts";
import { isCurrency } from "../core/currencies.ts";
import { ChainError } from "../core/errors.ts";
import { liveLotSeq } from "../core/ledger.ts";
import { apportion, computeShares, convertMinor, parseAmount, rateFrom } from "../core/money.ts";
import type {
  Assumption,
  AssumptionBody,
  CashBody,
  CashLot,
  Currency,
  DecimalString,
  Entry,
  ExpenseBody,
  Fx,
  Item,
  Member,
  MemberId,
  Minor,
  PaymentBody,
  PayVia,
  PayWay,
  Share,
  State,
} from "../core/types.ts";
import { PAY_PAIRS, VIA_IDS, ibanCompact, revolutHandle, shortRef, txFromInput, viaIsWay, viaOf, wayId, wayLabel } from "../core/payto.ts";
import { money, nameOf } from "./format.ts";
import { DUPLICATE_WINDOW_MS } from "./limits.ts";

/** Bad input: the message goes back to Claude as is. */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

export type Amount = string | number;

export interface FxArg {
  to?: string;
  rate?: string | number;
  charged?: Amount;
  cash_from?: "auto" | number | Array<{ seq: number; amount: Amount }>;
  source?: string;
  as_of?: string;
}

// ---------------------------------------------------------------- small parsers

export function checkTz(zone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    throw new InputError(`tz "${zone}" is not an IANA time zone. Use one like "America/Argentina/Buenos_Aires", or leave it out.`);
  }
  return zone;
}

/** Today's date (YYYY-MM-DD) in `zone`, or UTC. */
export function today(nowMs: number, zone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(
    new Date(nowMs),
  );
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The `tz` of the group's most recent entry that has one (expenses carry it), or undefined. */
export function groupTz(state: State): string | undefined {
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const e = state.entries[i]!;
    if (e.kind === "expense" && e.body.tz) {
      try {
        return checkTz(e.body.tz);
      } catch {
        // a zone this runtime does not know: look further back
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- lenient input (strict only on output)

const BAD_TEXT_ALL = new RegExp(BAD_TEXT_RE.source, "g");

/**
 * Free text made acceptable instead of refused: line breaks and tabs become spaces, control and invisible characters
 * (the core's list) are dropped, runs of whitespace collapse, the ends are trimmed, and it is cut to `max` characters
 * (ending in "…").
 */
export function cleanText(value: string, max: number): string {
  let s = value.replace(/[\t\n\r\u000b\u000c\u0085\u2028\u2029]+/g, " ").replace(BAD_TEXT_ALL, "");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > max) s = `${s.slice(0, max - 1).replace(BAD_TEXT_ALL, "").trimEnd()}…`;
  return s;
}

/** Optional free text: cleaned, and undefined when nothing is left. */
export function optText(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  const s = cleanText(value, max);
  return s ? s : undefined;
}

/** "21:30", "9:30pm", "9 pm", "2130", "21.30", "21h30" -> "HH:MM"; undefined when it cannot be read. */
export function parseTime(raw: string): string | undefined {
  let s = raw.trim().toLowerCase().replace(/\s+/g, "");
  let ap: "am" | "pm" | undefined;
  const suffix = /(a|p)\.?m\.?$/.exec(s);
  if (suffix) {
    ap = suffix[1] === "a" ? "am" : "pm";
    s = s.slice(0, suffix.index);
  }
  let h: number;
  let m = 0;
  let match: RegExpExecArray | null;
  if ((match = /^(\d{1,2})[:.h](\d{2})(?::\d{2})?$/.exec(s))) {
    h = Number(match[1]);
    m = Number(match[2]);
  } else if ((match = /^(\d{3,4})$/.exec(s))) {
    h = Math.floor(Number(match[1]) / 100);
    m = Number(match[1]) % 100;
  } else if ((match = /^(\d{1,2})h?$/.exec(s)) && (ap || s.endsWith("h"))) {
    h = Number(match[1]);
  } else {
    return undefined;
  }
  if (ap) {
    if (h < 1 || h > 12) return undefined;
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
  }
  if (h > 23 || m > 59) return undefined;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function realDay(y: number, mo: number, d: number): string | undefined {
  if (!Number.isInteger(y) || y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1) return undefined;
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return undefined;
  return t.toISOString().slice(0, 10);
}

function plusDays(dayText: string, n: number): string {
  return new Date(Date.parse(`${dayText}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Days relative to today, in English, Slovak and Spanish (accents stripped before the lookup). */
const RELATIVE_DAYS: Record<string, number> = {
  today: 0,
  tonight: 0,
  dnes: 0,
  hoy: 0,
  yesterday: -1,
  "last night": -1,
  vcera: -1,
  ayer: -1,
  anoche: -1,
  "day before yesterday": -2,
  "the day before yesterday": -2,
  predvcerom: -2,
  anteayer: -2,
  tomorrow: 1,
};

/** Weekday names (0 = Sunday), in English (with short forms), Slovak and Spanish, accents stripped. */
const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
  nedela: 0,
  pondelok: 1,
  utorok: 2,
  streda: 3,
  stvrtok: 4,
  piatok: 5,
  sobota: 6,
  domingo: 0,
  lunes: 1,
  martes: 2,
  miercoles: 3,
  jueves: 4,
  viernes: 5,
  sabado: 6,
};

/** A day word as looked up: lower case, accents and a trailing dot dropped, "on Friday" / "el sábado" / "v piatok" -> the day. */
function dayWord(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\.$/, "")
    .replace(/^(on|el|v|vo) /, "");
}

/** What kind of relative day `raw` is: "day" ("yesterday", "včera": from today), "weekday" ("Friday"), or undefined. */
export function relativeKind(raw: string): "day" | "weekday" | undefined {
  const word = dayWord(raw);
  if (RELATIVE_DAYS[word] !== undefined) return "day";
  if (WEEKDAYS[word] !== undefined) return "weekday";
  return undefined;
}

/**
 * A relative day: "today", "yesterday", "last night", "včera", "ayer", ... (from `today`, the date where the person
 * is), or a weekday name: the most recent such day, today included; for an end date (`notBefore`), the first such
 * day on or after it. Undefined when it is neither.
 */
function relativeDay(s: string, today: string, notBefore?: string): string | undefined {
  const word = dayWord(s);
  const shift = RELATIVE_DAYS[word];
  if (shift !== undefined) return plusDays(today, shift);
  const dow = WEEKDAYS[word];
  if (dow === undefined) return undefined;
  if (notBefore !== undefined) {
    const from = new Date(`${notBefore}T00:00:00Z`).getUTCDay();
    return plusDays(notBefore, (dow - from + 7) % 7);
  }
  const now = new Date(`${today}T00:00:00Z`).getUTCDay();
  return plusDays(today, -((now - dow + 7) % 7));
}

/**
 * A day read leniently: "2026-12-05", "2026/12/5", "5.12.2026", "Dec 5", "5 December 2026", "December 5th, 2026",
 * and relative days ("today", "yesterday", "last night", "Friday"; Slovak "dnes", "včera", "predvčerom"; Spanish
 * "hoy", "ayer", "anteayer", "anoche"), counted from `today` (the date where the person is).
 * Without a year: the year of `today`, or the one before when that would be more than 60 days ahead; with
 * `notBefore` (an end date) the year after when it would fall before it. Undefined when it cannot be read
 * ("05/12/2026": day and month order unknown).
 */
export function parseDay(raw: string, today: string, notBefore?: string): string | undefined {
  const s = raw.trim().toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ");
  const relative = relativeDay(s, today, notBefore);
  if (relative !== undefined) return relative;
  let y: number | undefined;
  let mo: number;
  let d: number;
  let m: RegExpExecArray | null;
  const month = (word: string) => MONTHS.findIndex((p) => word.startsWith(p)) + 1;
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s))) {
    [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else if ((m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s))) {
    [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else if ((m = /^(\d{1,2})(?:st|nd|rd|th)?\.? ([a-z]{3,})\.?(?: (\d{4}))?$/.exec(s))) {
    [d, mo, y] = [Number(m[1]), month(m[2]!), m[3] ? Number(m[3]) : undefined];
  } else if ((m = /^([a-z]{3,})\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(s))) {
    [mo, d, y] = [month(m[1]!), Number(m[2]), m[3] ? Number(m[3]) : undefined];
  } else {
    return undefined;
  }
  if (y !== undefined) return realDay(y, mo, d);
  const year = Number((notBefore ?? today).slice(0, 4));
  let out = realDay(year, mo, d);
  if (!out) return undefined;
  if (notBefore !== undefined) {
    if (out < notBefore) out = realDay(year + 1, mo, d);
  } else if (out > plusDays(today, 60)) {
    out = realDay(year - 1, mo, d);
  }
  return out;
}

/** Date and time now in `zone` (or UTC). */
export function nowIn(nowMs: number, zone?: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone ?? "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour").replace(/^24$/, "00")}:${get("minute")}` };
}

export interface When {
  date: string;
  time?: string;
  end_date?: string;
  /** the zone to store with the entry: the one given, or the assumed one when the time is "now" */
  tz?: string;
  /** the time was set to now (not given): left out of the confirm_token, so a minute passing does not refuse a write */
  timeIsNow: boolean;
  /** no date was given: the date is today where the person is */
  dateIsToday: boolean;
  /** today's date where the person is (the zone given, else the group's last one, else UTC) */
  today: string;
  /** preview lines: the day assumed when no time zone is known, and what could not be read */
  lines: string[];
  /** needs a look: a relative day ("yesterday") counted in UTC because no time zone is known */
  warn: string[];
  /** what was given but could not be read: kept in the note, word for word */
  leftovers: string[];
}

/**
 * When an entry happened, read leniently. Given date (and time) as given; neither date nor time: now, date AND time,
 * in tz, else the group's last time zone, else UTC; a date without a time stores no time; a time without a date is
 * today. Unreadable date, time, end date or tz are never an error: they go to `leftovers` (into the note). A day
 * taken from now is said only when no time zone is known (UTC may be the wrong day where the person is); a relative
 * day ("yesterday", "Friday") counted in UTC is said and needs a look (`warn`).
 */
export function whenOf(
  state: State,
  a: { date?: string; time?: string; end_date?: string; tz?: string },
  nowMs: number,
  opts: { time: boolean; span: boolean },
): When {
  const leftovers: string[] = [];
  const lines: string[] = [];
  const warn: string[] = [];
  let given: string | undefined;
  const tzText = a.tz?.trim();
  if (tzText) {
    try {
      given = checkTz(tzText);
    } catch {
      leftovers.push(`tz ${cleanText(tzText, 64)}`);
    }
  }
  const zone = given ?? groupTz(state);
  const now = nowIn(nowMs, zone);
  let date = a.date?.trim() ? parseDay(a.date, now.date) : undefined;
  if (a.date?.trim() && !date) leftovers.push(`date ${cleanText(a.date, 60)}`);
  // "yesterday" or "Friday" counted from today in UTC may be a day off where the person is
  const utcWord = (raw: string, day: string) => {
    const word = cleanText(raw, 40);
    lines.push(`Date assumed: ${day} ("${word}" counted from today in UTC; no time zone given or on record).`);
    warn.push(`"${word}" counted from today in UTC, no time zone known`);
  };
  if (date && !zone && relativeKind(a.date!)) utcWord(a.date!, date);
  let time = opts.time && a.time?.trim() ? parseTime(a.time) : undefined;
  if (opts.time && a.time?.trim() && !time) leftovers.push(`time ${cleanText(a.time, 40)}`);
  let tz = given;
  let timeIsNow = false;
  const dateIsToday = !date;
  if (!date) {
    date = now.date;
    // With no time zone known, a clock time would be UTC and read wrong on every phone: store the day only.
    if (opts.time && !time && zone) {
      time = now.time;
      timeIsNow = true;
      tz = zone;
    } else if (!zone) {
      lines.push(`Date assumed: ${date}, today in UTC (no time zone given or on record).`);
    }
  }
  let end: string | undefined;
  if (opts.span && a.end_date?.trim()) {
    const e = parseDay(a.end_date, now.date, date);
    if (!e || e < date || e > plusDays(date, 366)) leftovers.push(`end date ${cleanText(a.end_date, 60)}`);
    else {
      if (e !== date) end = e;
      // a weekday end date counts from the start date; "tomorrow" counts from today
      if (!zone && relativeKind(a.end_date) === "day") utcWord(a.end_date, e);
    }
  }
  if (leftovers.length) lines.push(`Kept in the note as given (could not read it): ${leftovers.join("; ")}.`);
  const out: When = { date, timeIsNow, dateIsToday, today: now.date, lines, warn, leftovers };
  if (time) out.time = time;
  if (end) out.end_date = end;
  if (tz) out.tz = tz;
  return out;
}

/** The note: facts for the group (a leading quote of the chat is dropped, note-text.ts), plus anything given that could
 * not be read; cleaned, at most 1000 characters. */
function noteOf(note: string | undefined, leftovers: string[]): string | undefined {
  const parts = [note === undefined ? "" : withoutChatQuote(cleanText(note, 1000)), ...leftovers.map((l) => cleanText(l, 200))].filter((p) => p);
  return parts.length ? cleanText(parts.join(" · "), 1000) : undefined;
}

/** A currency to show things in or read a record by: any 3-letter code, as records may hold any. */
export function codeOf(value: string, field = "currency"): Currency {
  const code = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new InputError(`${field} must be a 3-letter currency code like "ARS" or "USD" (got "${value}").`);
  return code;
}

/** A currency to write something new in: one that exists. */
export function currencyOf(value: string, field = "currency"): Currency {
  const code = codeOf(value, field);
  if (!isCurrency(code)) throw new InputError(`${field}: "${code}" is not a currency. Check the code, like "EUR" or "ARS". Nothing was written.`);
  return code;
}

export function amountOf(value: Amount, cur: Currency, field: string): Minor {
  try {
    return parseAmount(typeof value === "string" ? value.trim() : value, cur);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "not a valid amount";
    throw new InputError(`${field}: ${JSON.stringify(value)} is not a valid ${cur} amount (${detail}). Use a decimal string like "140000" or "12.50".`);
  }
}

export function positive(value: Amount, cur: Currency, field: string): Minor {
  const minor = amountOf(value, cur, field);
  if (minor <= 0) throw new InputError(`${field} must be more than 0.`);
  return minor;
}

/** A JS number as a plain decimal string, exponent expanded (1e-7 -> "0.0000001"): the digits the sender wrote. */
function plainDecimal(n: number): string {
  const s = String(n);
  const m = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const digits = m[1]! + (m[2] ?? "");
  const point = m[1]!.length + Number(m[3]);
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return digits + "0".repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * A rate as stored: a plain positive decimal, normalised (no leading zeros, no trailing zeros: "0.00068900" ->
 * "0.000689", "007" -> "7"), at most 12 significant digits and 18 characters. Anything else is refused here with a
 * plain sentence, before it reaches the core.
 */
export function rateOf(value: string | number, field: string): DecimalString {
  const text = typeof value === "number" ? (Number.isFinite(value) && value > 0 ? plainDecimal(value) : String(value)) : value.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) {
    throw new InputError(`${field}: ${JSON.stringify(value)} is not a rate. Give a positive decimal like "0.000689": digits and one dot, no sign, exponent, comma or spaces.`);
  }
  const whole = m[1]!.replace(/^0+(?=\d)/, "");
  const frac = (m[2] ?? "").replace(/0+$/, "");
  const rate = frac ? `${whole}.${frac}` : whole;
  const significant = (whole + frac).replace(/^0+/, "").replace(/0+$/, "");
  if (!significant) throw new InputError(`${field}: the rate must be more than 0.`);
  if (significant.length > 12) throw new InputError(`${field}: "${rate}" has ${significant.length} significant digits; round it to at most 12.`);
  if (rate.length > 18) throw new InputError(`${field}: "${rate}" is too small to store (at most 16 decimals). Is the rate the right way round?`);
  return rate;
}

function memberList(state: State): string {
  return state.members
    .filter((m) => m.removed_seq === null)
    .map((m) => `${m.name} (${m.id})`)
    .join(", ");
}

/** A person: "me", a member id or an exact name. Removed members are refused, except where `allowRemoved` (a payment
 * may still settle up with someone who left). */
export function resolve(state: State, me: MemberId, who: string, field: string, allowRemoved = false): MemberId {
  const text = who.trim();
  let member: Member;
  // "me", or "I" as people say it ("I paid"), unless a member is called that
  const key = nameKey(text);
  if ((key === "me" || key === "i") && !state.members.some((m) => nameKey(m.name) === key)) {
    member = state.members.find((m) => m.id === me)!;
  } else {
    try {
      member = findMember(state, text);
    } catch {
      throw new InputError(`${field}: "${who}" is not a member of this group (or the name matches two). Members: ${memberList(state)}.`);
    }
  }
  if (member.removed_seq !== null && !allowRemoved) throw new InputError(`${field}: ${member.name} was removed from the group.`);
  return member.id;
}

/** Keys whose values are text, amounts, days or currencies: never a person. */
const NOT_PEOPLE = new Set([
  "desc",
  "note",
  "place",
  "kind",
  "source",
  "text",
  "reason",
  "label",
  "said_by",
  "imported",
  "currency",
  "cost_currency",
  "date",
  "time",
  "end_date",
  "tz",
  "total",
  "amount",
  "tip",
  "cost",
  "rate",
  "charged",
  "as_of",
  "weight",
  "type",
  "confirm_token",
]);

/** Whether a call names "me" or "I" as a person anywhere (paid_by, from, to, who, a split, an item's for, together). */
export function saysMe(args: unknown, key = ""): boolean {
  if (typeof args === "string") return !NOT_PEOPLE.has(key) && (nameKey(args) === "me" || nameKey(args) === "i");
  if (Array.isArray(args)) return args.some((x) => saysMe(x, key));
  if (args !== null && typeof args === "object") return Object.entries(args).some(([k, v]) => saysMe(v, k));
  return false;
}

/**
 * Who is speaking on a write, when two people share one assistant account (and so one connector link): `said_by`
 * names them. The actor (the link's owner) still signs; the speaker is who "me" / "I" means in the person's words
 * (paid_by, from, to, who, the split, the parties), and the default payer. Returns the speaker and the said_by to
 * store, which is never the actor itself ("me", the owner's own name or "" leave it out). A correction that leaves
 * said_by out keeps the replaced entry's label when the same member's link writes it, and "me" is that person again,
 * as in the entry it corrects; but when the call says "me" or "I" (`saysMe`), who is typing is not guessed: a warn
 * turns a confirmed call into a preview that asks. From another member's link the label is not carried over.
 */
export function voiceOf(
  state: State,
  actor: MemberId,
  given: string | undefined,
  notes: Notes,
  old?: { seq: number; actor: MemberId; said_by?: MemberId },
  saysMeToo = false,
): { speaker: MemberId; said_by?: MemberId } {
  if (given === undefined) {
    if (old?.said_by === undefined || old.said_by === actor) return { speaker: actor };
    if (old.actor === actor) {
      const name = nameOf(state, old.said_by);
      // Only worth a look when it can move money: people who settle as one are one line in the balances either way.
      const asOne = state.together.some((p) => p.includes(actor) && p.includes(old.said_by!));
      if (saysMeToo && !asOne) notes.warn.push(`#${old.seq} was said by ${name}; say who is typing: said_by "${name}" or said_by "me" for the link's owner`);
      notes.other.push(`Said by ${name}, as #${old.seq} was ("me" is ${name}; send said_by to change that).`);
      return { speaker: old.said_by, said_by: old.said_by };
    }
    notes.other.push(`Note: #${old.seq} was said by ${nameOf(state, old.said_by)} through ${nameOf(state, old.actor)}'s link; this correction is not, so it carries no said by.`);
    return { speaker: actor };
  }
  if (!given.trim()) return { speaker: actor };
  const id = resolve(state, actor, given, "said_by");
  if (id === actor) return { speaker: actor };
  notes.other.push(`Said by ${nameOf(state, id)} through ${nameOf(state, actor)}'s link ("me" is ${nameOf(state, id)}).`);
  return { speaker: id, said_by: id };
}

export function noRepeats(ids: MemberId[], state: State, field: string): void {
  const seen = new Set<MemberId>();
  for (const id of ids) {
    if (seen.has(id)) throw new InputError(`${field}: ${nameOf(state, id)} is listed twice.`);
    seen.add(id);
  }
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

/** Positive decimal weights ("2", "1.5", 0.25) -> exact integer weights for apportion, scaled and reduced. */
export function weightsOf(values: Array<string | number>): number[] {
  const texts = values.map((v, i) => {
    const text = typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : v.trim();
    if (!/^\d+(\.\d+)?$/.test(text) || !/[1-9]/.test(text)) {
      throw new InputError(`split_by_weight[${i}].weight: ${JSON.stringify(v)} is not a positive number. Use e.g. 2 and 1 for a 2:1 split.`);
    }
    return text;
  });
  const decimals = Math.max(...texts.map((t) => (t.split(".")[1] ?? "").length));
  const ints = texts.map((t) => {
    const [whole, frac = ""] = t.split(".");
    return BigInt(whole! + frac.padEnd(decimals, "0"));
  });
  const divisor = ints.reduce((g, x) => gcd(g, x));
  const reduced = ints.map((x) => x / divisor);
  if (reduced.some((x) => x > BigInt(Number.MAX_SAFE_INTEGER))) throw new InputError("split_by_weight: the weights are too precise; use fewer digits.");
  return reduced.map(Number);
}

/** Parties for `together`: names resolved, 2+ different people each, nobody in two parties. */
export function resolveParties(state: State, me: MemberId, lists: string[][], field: string): MemberId[][] {
  const seen = new Map<MemberId, number>();
  return lists.map((list, i) => {
    if (list.length < 2) throw new InputError(`${field}[${i}]: a party needs at least two people.`);
    const ids = list.map((w, j) => resolve(state, me, w, `${field}[${i}][${j}]`));
    noRepeats(ids, state, `${field}[${i}]`);
    for (const id of ids) {
      const other = seen.get(id);
      if (other !== undefined) {
        throw new InputError(`${field}: ${nameOf(state, id)} is in party ${other + 1} and party ${i + 1}; a person can be in one party only.`);
      }
      seen.set(id, i);
    }
    return ids;
  });
}

export function liveEntry(state: State, n: number, kind?: Entry["kind"]): Entry {
  const entry = state.entries.find((e) => e.seq === n);
  if (!entry) {
    const what = kind ?? "expense or payment";
    throw new InputError(`There is no ${what} #${n}. chit_history lists entries with their numbers.`);
  }
  if (kind && entry.kind !== kind) throw new InputError(`#${n} is a ${entry.kind}, not a ${kind}.`);
  if (entry.voided) {
    const by = entry.voided.replaced_by !== undefined ? `replaced by #${entry.voided.replaced_by}` : `voided by #${entry.voided.by_seq}`;
    throw new InputError(`#${n} is no longer live (${by}). Use the live entry instead.`);
  }
  return entry;
}

export function liveCash(state: State, n: number, cur?: Currency, field = "cash"): CashLot {
  const lot = state.cash.find((c) => c.seq === n);
  if (!lot) throw new InputError(`${field}: there is no cash source #${n}. chit_group lists them.`);
  if (lot.voided) {
    const by = lot.voided.replaced_by !== undefined ? `replaced by #${lot.voided.replaced_by}` : `voided by #${lot.voided.by_seq}`;
    throw new InputError(`${field}: cash source #${n} is no longer live (${by}).`);
  }
  if (cur !== undefined && lot.body.currency !== cur) {
    throw new InputError(`${field}: cash source #${n} is ${lot.body.currency} cash, but this entry is in ${cur}.`);
  }
  return lot;
}

// ---------------------------------------------------------------- rates

/** Lines for a preview: `rate` says where a new rate comes from (shown in place of the stored rate line); `other`
 * holds the rest (assumed defaults, warnings, people left out). `warn`: short reasons the entry needs a look before
 * it is saved (a share rounded to zero, cash that is not the payer's or is overdrawn, a removed member, something
 * that could not be read): a confirmed call without a confirm_token then returns the preview instead of writing. */
export interface Notes {
  rate: string[];
  other: string[];
  warn: string[];
  /** the automatic rate this build recorded, as the result shows it after "Rate: " */
  auto?: string;
}

export function newNotes(): Notes {
  return { rate: [], other: [], warn: [] };
}

/** The warning for what was given but could not be read (it is kept in the note). */
function unreadWarn(leftovers: string[]): string[] {
  return leftovers.length ? [`could not read ${leftovers.join("; ")}; kept in the note`] : [];
}

/** round(n / d) half to even, in BigInt. n >= 0, d > 0. */
function divHalfEven(n: bigint, d: bigint): bigint {
  let q = n / d;
  const twice = (n % d) * 2n;
  if (twice > d || (twice === d && q % 2n === 1n)) q += 1n;
  return q;
}

/**
 * What drawing `take` from a cash lot costs when `before` of it was already drawn: priced cumulatively, the cost of
 * the first before + take units minus the cost of the first `before` units (each cost * units / amount, rounded half
 * to even). Draws on one lot therefore add up exactly to its cost; past its amount the lot's own rate goes on.
 */
export function drawCost(lot: CashBody, before: Minor, take: Minor): Minor {
  const cost = BigInt(lot.cost);
  const amount = BigInt(lot.amount);
  const upTo = (units: number) => divHalfEven(cost * BigInt(Math.max(0, units)), amount);
  return Number(upTo(before + take) - upTo(before));
}

/**
 * How much of each live cash lot the live entries drew on, counted through liveLotSeq: a lot corrected with
 * `replaces` keeps what was drawn on the lot it replaced. `except`: an entry left out (the one being replaced).
 */
export function lotUsage(state: State, except?: number): Map<number, Minor> {
  const used = new Map<number, Minor>();
  for (const e of state.entries) {
    if (e.voided || e.seq === except) continue;
    for (const f of e.body.fx ?? []) {
      for (const l of f.lots ?? []) {
        const live = liveLotSeq(state, l.seq);
        if (live !== null) used.set(live, (used.get(live) ?? 0) + l.amt);
      }
    }
  }
  return used;
}

/** Live entries that drew on cash lot `seq` (or on a lot it replaced), with how much. */
export function drawsOn(state: State, seq: number): Array<{ entry: Entry; amt: Minor }> {
  const out: Array<{ entry: Entry; amt: Minor }> = [];
  for (const e of state.entries) {
    if (e.voided) continue;
    let amt = 0;
    for (const f of e.body.fx ?? []) for (const l of f.lots ?? []) if (liveLotSeq(state, l.seq) === seq) amt += l.amt;
    if (amt > 0) out.push({ entry: e, amt });
  }
  return out;
}

function derivedRate(cost: Minor, costCur: Currency, amount: Minor, cur: Currency, field: string): DecimalString {
  try {
    return rateFrom(cost, costCur, amount, cur);
  } catch (error) {
    throw new InputError(`${field}: cannot derive a rate from ${money(cost, costCur)} for ${money(amount, cur)} (${error instanceof Error ? error.message : "bad numbers"}).`);
  }
}

/**
 * Each fx item: ONE of rate (looked up, with its source) · charged (what the bank took, in `to`) · cash_from (the
 * payer's recorded cash; at most one such item per entry). Notes for the preview go into `notes`.
 */
export function resolveFx(
  state: State,
  list: FxArg[] | undefined,
  cur: Currency,
  total: Minor,
  payers: MemberId[],
  replaces: number | undefined,
  notes: Notes,
): Fx[] | undefined {
  if (!list || list.length === 0) return undefined;
  if (list.filter((f) => f.cash_from !== undefined).length > 1) {
    throw new InputError("fx: only one item can use cash_from; an entry is paid from one set of cash sources.");
  }
  return list.map((f, i): Fx => {
    const field = `fx[${i}]`;
    const ways = [f.rate, f.charged, f.cash_from].filter((x) => x !== undefined).length;
    if (ways !== 1) {
      throw new InputError(`${field}: give exactly one of rate (looked up, with source), charged (what the bank took, in fx.to) or cash_from (paid from recorded cash).`);
    }
    if (f.rate !== undefined || f.charged !== undefined) {
      if (!f.to) throw new InputError(`${field}.to: which currency does the rate convert to? e.g. "EUR".`);
      const to = currencyOf(f.to, `${field}.to`);
      if (to === cur) throw new InputError(`${field}.to is the entry's own currency (${cur}); a rate converts to another one.`);
      let out: Fx;
      if (f.rate !== undefined) {
        const source = f.source?.trim();
        if (!source) throw new InputError(`${field}.source: say where the rate came from (e.g. "Google Finance"). Never invent a rate.`);
        const rate = rateOf(f.rate, `${field}.rate`);
        let converted: Minor;
        try {
          converted = convertMinor(total, cur, to, rate);
        } catch {
          throw new InputError(`${field}: at 1 ${cur} = ${rate} ${to} the total is too large in ${to}. Check the rate is the right way round: units of ${to} for ONE ${cur}.`);
        }
        out = { to, rate, source };
        // the converted total makes a rate given the wrong way round obvious
        notes.rate.push(`Rate: ${rateText(cur, rate, to)}, looked up (${source}): ${money(total, cur)} = ${money(converted, to)} in all.`);
      } else {
        const charged = positive(f.charged!, to, `${field}.charged`);
        const rate = derivedRate(charged, to, total, cur, field);
        out = { to, rate, source: f.source?.trim() || "what the bank charged", charged };
        notes.rate.push(`Rate: ${rateText(cur, rate, to)}, from what was charged: ${money(charged, to)} for ${money(total, cur)} (${out.source}).`);
      }
      if (f.as_of) out.as_of = f.as_of.trim();
      return out;
    }
    const out = cashFx(state, f, cur, total, payers, replaces, field, notes);
    if (f.as_of) out.as_of = f.as_of.trim();
    return out;
  });
}

function cashFx(
  state: State,
  f: FxArg,
  cur: Currency,
  total: Minor,
  payers: MemberId[],
  replaces: number | undefined,
  field: string,
  notes: Notes,
): Fx {
  // usage of every live lot, without the entry being replaced (its draws are given back)
  const used = lotUsage(state, replaces);
  const left = (lot: CashLot) => lot.body.amount - (used.get(lot.seq) ?? 0);
  const picks: Array<{ lot: CashLot; amt: Minor }> = [];
  let uncovered = 0;
  const from = f.cash_from!;
  if (from === "auto") {
    if (payers.length !== 1) {
      throw new InputError(`${field}.cash_from "auto" needs a single payer. With several payers, name the lots: cash_from: [{seq, amount}].`);
    }
    const payer = payers[0]!;
    const lots = state.cash.filter((l) => !l.voided && l.body.member === payer && l.body.currency === cur);
    if (lots.length === 0) {
      throw new InputError(
        `${nameOf(state, payer)} has no ${cur} cash sources on record. Record the withdrawal first with chit_cash, or use rate or charged.`,
      );
    }
    const open = lots.filter((l) => left(l) > 0);
    const candidates = open.length ? open : [lots[lots.length - 1]!];
    const costs = [...new Set(candidates.map((l) => l.body.cost_currency))];
    if (costs.length > 1) {
      const which = candidates.map((l) => `#${l.seq} (${money(l.body.amount, cur)} for ${money(l.body.cost, l.body.cost_currency)}, ${l.body.source})`).join("; ");
      throw new InputError(`${nameOf(state, payer)}'s ${cur} cash was bought with ${costs.join(" and ")}. Which was used? Give cash_from: <seq> or [{seq, amount}]. Sources: ${which}.`);
    }
    let need = total;
    for (const lot of open) {
      if (need === 0) break;
      const take = Math.min(left(lot), need);
      picks.push({ lot, amt: take });
      need -= take;
    }
    uncovered = need;
    if (uncovered > 0) {
      const last = picks.length ? picks[picks.length - 1]! : { lot: candidates[candidates.length - 1]!, amt: 0 };
      if (!picks.length) picks.push(last);
      last.amt += uncovered;
    }
  } else if (typeof from === "number") {
    picks.push({ lot: liveCash(state, from, cur, `${field}.cash_from`), amt: total });
  } else {
    if (from.length === 0) throw new InputError(`${field}.cash_from is empty: give "auto", a cash source's seq, or [{seq, amount}].`);
    const seen = new Set<number>();
    for (const [j, p] of from.entries()) {
      if (seen.has(p.seq)) throw new InputError(`${field}.cash_from lists #${p.seq} twice.`);
      seen.add(p.seq);
      picks.push({ lot: liveCash(state, p.seq, cur, `${field}.cash_from[${j}]`), amt: positive(p.amount, cur, `${field}.cash_from[${j}].amount`) });
    }
    const named = picks.reduce((s, p) => s + p.amt, 0);
    if (named > total) throw new InputError(`${field}.cash_from adds up to ${money(named, cur)}, more than the total ${money(total, cur)}.`);
    if (named < total) {
      throw new InputError(
        `${field}.cash_from names ${money(named, cur)} of the ${money(total, cur)} total: name the rest too, or log the card part as its own entry.`,
      );
    }
  }
  if (from !== "auto") {
    // a named lot may go past what it has left (flexible on purpose); say so plainly
    for (const p of picks) {
      const had = left(p.lot);
      if (p.amt <= had) continue;
      const before = had > 0 ? `had ${money(had, cur)} left` : had === 0 ? "had nothing left" : `was already overdrawn by ${money(-had, cur)}`;
      notes.other.push(`Note: cash #${p.lot.seq} ${before}; this takes ${money(p.amt, cur)}, so it ends up overdrawn by ${money(p.amt - had, cur)} (priced at its own rate).`);
      notes.warn.push(`cash #${p.lot.seq} ends up overdrawn`);
    }
  }

  const costs = [...new Set(picks.map((p) => p.lot.body.cost_currency))];
  if (costs.length > 1) {
    throw new InputError(`${field}.cash_from mixes cash bought with ${costs.join(" and ")}. Use lots bought with one currency per entry, or split the entry.`);
  }
  const to = costs[0]!;
  if (f.to !== undefined && currencyOf(f.to, `${field}.to`) !== to) {
    throw new InputError(`${field}.to is ${currencyOf(f.to)}, but that cash was bought with ${to}. Leave to out, or use rate/charged instead.`);
  }
  // cumulative pricing: each draw costs what it adds to the lot's running cost, so a lot's draws sum to its cost
  const charged = picks.reduce((s, p) => s + drawCost(p.lot.body, used.get(p.lot.seq) ?? 0, p.amt), 0);
  if (charged <= 0) throw new InputError(`${field}: the amount is too small to price in ${to}. Leave fx out for this entry.`);
  const rate = derivedRate(charged, to, total, cur, field);
  const label = picks.map((p) => `${p.lot.body.source} #${p.lot.seq}`).join(" + ");
  const short = picks.map((p) => `#${p.lot.seq}`).join(" + ");
  const source = `cash: ${label}`.length <= 120 ? `cash: ${label}` : `cash: ${short}`.slice(0, 120);
  const usedText = picks.map((p) => `#${p.lot.seq} ${money(p.amt, cur)}`).join(" + ");
  notes.rate.push(`Rate: ${rateText(cur, rate, to)}, from ${nameOf(state, picks[0]!.lot.body.member)}'s cash (${usedText}) = ${money(charged, to)}, fees included.`);
  if (uncovered > 0) {
    const last = picks[picks.length - 1]!.lot;
    notes.rate.push(`Note: ${money(uncovered, cur)} more than the cash sources had left; that part is priced at the rate of #${last.seq}.`);
    notes.warn.push(`${money(uncovered, cur)} more than the cash on record`);
  }
  for (const owner of [...new Set(picks.map((p) => p.lot.body.member))]) {
    if (payers.includes(owner)) continue;
    const lots = picks.filter((p) => p.lot.body.member === owner).map((p) => `#${p.lot.seq}`);
    notes.other.push(
      `WARNING: cash ${lots.join(", ")} ${lots.length === 1 ? "is" : "are"} ${nameOf(state, owner)}'s, but ${nameOf(state, owner)} is not among the payers of this entry. Check who paid.`,
    );
    notes.warn.push(`cash ${lots.join(", ")} is ${nameOf(state, owner)}'s, who did not pay this`);
  }
  return { to, rate, source, charged, lots: picks.map((p) => ({ seq: p.lot.seq, amt: p.amt })) };
}

// ---------------------------------------------------------------- bodies

export interface ExpenseArgs {
  desc?: string;
  date?: string;
  time?: string;
  end_date?: string;
  kind?: string;
  place?: string;
  tz?: string;
  currency?: string;
  total?: Amount;
  paid_by?: string | Array<{ who: string; amount: Amount }>;
  split_equally?: string[];
  split_by_weight?: Array<{ who: string; weight: string | number }>;
  items?: Array<{ label: string; amount: Amount; for: string[] }>;
  tip?: Amount;
  owed?: Array<{ who: string; amount: Amount }>;
  fx?: FxArg[];
  note?: string;
  replaces?: number;
  imported?: string;
  /** who is speaking, when not the link's owner (see voiceOf) */
  said_by?: string;
  /** chit_amend only, on the person's word: record the automatic rate of the corrected entry's day */
  pin_rate?: boolean;
  allow_duplicate?: boolean;
  confirmed?: boolean;
  confirm_token?: string;
}

/** `imported`: where an entry came over from (another app), cleaned, at most 120 characters. */
function importedOf(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const t = cleanText(text, 120);
  if (!t) throw new InputError('imported: say where the entry came from, e.g. "Splitwise, as of 2026-12-09".');
  return t;
}

/** What a build made, besides the body. */
export interface Built<B> {
  body: B;
  notes: Notes;
  /** the time was set to now (left out of the confirm_token) */
  timeIsNow: boolean;
  /** no date was given: it is today (a saved result then leaves the date out) */
  dateIsToday: boolean;
  /** the day whose market table the automatic rate asked for (the entry's date); set whenever the rule applied */
  autoDay?: string;
  /** the currency the automatic rate was tried into in THIS build (whether or not a table was there) */
  autoTo?: Currency;
  /** the fx item THIS build computed from a market table: the only thing the confirm token and the double-send guard
   * treat as automatic (never a source text, which a caller could write) */
  auto?: Fx;
}

/** The automatic rate for one build: the market tables known for this call (AUTO_RATE on and a market present). */
export interface AutoRates {
  tables: DayTables;
  /** the rate source did not answer within the write's budget: the entry is saved without a rate, and says so */
  slow?: boolean;
}

/** What applyAuto did: the day and currency it tried, and the item it added (none without a table). */
interface AutoDone {
  day: string;
  to: Currency;
  fx?: Fx;
}

/** A rate the assistant sends may not carry the automatic rate's label: that label is written only by Chit itself (this
 * server, and the dashboard when it fills in a rate before signing). It is a label, not a proof. */
function refuseReserved(list: FxArg[] | undefined): void {
  for (const [i, f] of (list ?? []).entries()) {
    if (typeof f.source === "string" && reservedSource(f.source)) {
      throw new InputError(`fx[${i}].source: that source text is reserved for the server's automatic rate; say where this rate came from (e.g. "Google Finance", "the bank's app").`);
    }
  }
}

/**
 * The automatic rate (docs/DESIGN.md "The automatic rate"): an entry in another currency than the group's main
 * currency, with no rate of its own after the other ways (what the bank charged, cash, a rate the person gave) and not
 * imported history, records the market rate of ITS day into the main currency: {to, rate, source "market rate
 * (<provider>), <day>, automatic"}. With no table for that day (none known yet, the source down) nothing is added and
 * the result says so; with a currency missing from the table, nothing (as before). `forced`: chit_amend pin_rate, the
 * person asked: anything that stops it is an error. Returns what it tried (undefined: the rule does not apply).
 */
function applyAuto(
  state: State,
  body: ExpenseBody | PaymentBody,
  amount: Minor,
  today: string,
  auto: AutoRates,
  notes: Notes,
  forced: string | undefined,
): AutoDone | undefined {
  const to = autoTarget(state, body);
  if (to === undefined) {
    if (forced === undefined) return undefined;
    if (body.imported !== undefined) throw new InputError(`${forced} is imported history; it keeps its record as it came (give fx to set a rate by hand).`);
    if (body.fx?.length) throw new InputError(`${forced} already has a rate of its own (${rateText(body.currency, body.fx[0]!.rate, body.fx[0]!.to)}); nothing to pin.`);
    throw new InputError(`${forced} is in the group's main currency (or there is none yet); nothing to pin.`);
  }
  const day = body.date;
  const table = auto.tables(day);
  const got = autoFx(table, body.currency, to, amount, day);
  if (!got) {
    const why = table
      ? `the market table of ${day} has no ${body.currency} or ${to} rate`
      : auto.slow
        ? "the market rate source did not answer in time"
        : `no market rate is known for ${day} yet`;
    if (forced !== undefined) throw new InputError(`${forced}: nothing pinned: ${why}.`);
    // a table missing a currency adds nothing, as before; a day with no table (or no answer in time) is said
    if (!table) notes.other.push(`No automatic rate: ${why}; saved without a rate. Give a rate if the person has one; views show it at that day's market rate once it is known.`);
    return { day, to };
  }
  body.fx = [got.fx];
  const when = day === today ? "today's market rate" : `the market rate of ${dayText(day)}`;
  const line = `${rateText(body.currency, got.fx.rate, to)} (${got.fx.source}); ${money(amount, body.currency)} = ${money(got.converted, to)} at ${when} (automatic; say what the bank charged to replace it)`;
  notes.rate.push(`Rate: ${line}`);
  notes.auto = line;
  return { day, to, fx: got.fx };
}

/** Built's automatic-rate fields from what applyAuto did. */
function autoFields(done: AutoDone | undefined): Pick<Built<unknown>, "autoDay" | "autoTo" | "auto"> {
  return done ? { autoDay: done.day, autoTo: done.to, ...(done.fx ? { auto: done.fx } : {}) } : {};
}

function sum(list: Share[]): Minor {
  return list.reduce((s, x) => s + x.amt, 0);
}

/**
 * apportion, with the order of the people rotated by `turn` (then mapped back): the leftover minor units of an
 * equal (or tied) split fall on a different person from one entry to the next instead of always the first listed.
 */
export function apportionTurned(total: Minor, weights: number[], turn: number): Minor[] {
  const n = weights.length;
  const r = ((turn % n) + n) % n;
  const order = weights.map((_, k) => (k + r) % n);
  const turned = apportion(total, order.map((i) => weights[i]!));
  const parts = new Array<Minor>(n);
  order.forEach((i, k) => (parts[i] = turned[k]!));
  return parts;
}

/** "Note: Cy gets 0.00 ..." for the people a split leaves with nothing (they are dropped from the entry), and the warning. */
function droppedNote(state: State, ids: MemberId[], owed: Share[], cur: Currency, total: Minor, notes: Notes): void {
  const kept = new Set(owed.map((s) => s.m));
  const dropped = [...new Set(ids)].filter((m) => !kept.has(m));
  if (!dropped.length) return;
  const names = dropped.map((m) => nameOf(state, m)).join(", ");
  notes.other.push(
    `Note: ${names} ${dropped.length === 1 ? "gets" : "get"} ${money(0, cur)} of ${money(total, cur)} (the share rounds to zero), so ${dropped.length === 1 ? "is" : "are"} left out of this entry.`,
  );
  notes.warn.push(`${names}'s share rounds to zero`);
}

/**
 * The group default currency, when the person names none: the newest live expense logged here (not imported: an
 * opening balance from another app says nothing about what is spent now; nor a payment).
 */
export function defaultCurrency(state: State): Currency | undefined {
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const e = state.entries[i]!;
    if (!e.voided && e.kind === "expense" && e.body.imported === undefined) return e.body.currency;
  }
  return undefined;
}

/** The currencies of the live expenses and payments, sorted. */
export function currenciesInUse(state: State): Currency[] {
  return [...new Set(state.entries.filter((e) => !e.voided).map((e) => e.body.currency))].sort();
}

/**
 * The currency given; else the replaced entry's; else the group default (said in the notes). A default taken while
 * the group's entries are in more than one currency needs a look (the person may have meant another).
 */
function currencyFor(state: State, given: string | undefined, kept: Currency | undefined, notes: Notes): Currency {
  if (given !== undefined && given.trim()) return currencyOf(given);
  if (kept !== undefined) return kept;
  const last = defaultCurrency(state);
  // nothing logged here yet: the main currency someone chose for the group, as the dashboard's form does
  const d = last ?? state.mainCurrency;
  if (d === undefined) throw new InputError('currency is missing: say which currency it was paid in, e.g. "ARS" (no expense logged here yet to take a default from).');
  notes.other.push(`Currency: ${d}, ${last === undefined ? "the group's main currency" : "the group default (its last expense's)"}.`);
  if (currenciesInUse(state).length > 1) notes.warn.push(`currency assumed: ${d}`);
  return d;
}

/** A string field that was actually given (not left out, not blank). */
function given(v: string | undefined): v is string {
  return v !== undefined && v.trim() !== "";
}

/**
 * Shares an equal split wrote, so a new total may split them equally again: all the same, or exactly what Chit's own
 * equal split gives for that entry (the connector turns the leftover cents with the entry's #, the dashboard gives
 * them to the first listed). Shares a cent apart in any other order were given one by one (owed): a new total then
 * needs a split. Equal shares written by hand in one of those two orders cannot be told apart from an equal split.
 */
function writtenAsEqualSplit(entry: { seq: number; body: ExpenseBody }): boolean {
  const { owed, total, items } = entry.body;
  if (items || owed.length === 0) return false;
  const amts = owed.map((s) => s.amt);
  if (amts.every((a) => a === amts[0])) return true;
  const ones = owed.map(() => 1);
  const same = (parts: Minor[]) => parts.every((p, i) => p === amts[i]);
  return same(apportionTurned(total, ones, entry.seq - 1)) || same(apportion(total, ones));
}

/** The payers as one comparable list (expense `paid`, or a payment's from and amount). */
function samePayers(a: Share[], b: Share[]): boolean {
  const key = (list: Share[]) =>
    [...list]
      .sort((x, y) => (x.m < y.m ? -1 : x.m > y.m ? 1 : 0))
      .map((s) => `${s.m}:${s.amt}`)
      .join(",");
  return key(a) === key(b);
}

/**
 * The rates of a replaced entry, for a correction that sends no fx: a looked-up rate is kept (applied to the new
 * amount); one from what was charged or from cash only if the same people paid the same amounts (it priced that
 * payer's money for that amount). `oldPaid` and `paid`: an expense's paid, or a payment's from with its amount.
 */
function keptFx(
  state: State,
  old: { fx?: Fx[]; currency: Currency },
  oldPaid: Share[],
  n: number,
  cur: Currency,
  paid: Share[],
  notes: Notes,
  date: string,
): Fx[] | undefined {
  if (!old.fx?.length) return undefined;
  if (cur !== old.currency) {
    notes.other.push(`Note: the rate of #${n} is not carried over (that was in ${old.currency}).`);
    return undefined;
  }
  const oldAmount = sum(oldPaid);
  const amount = sum(paid);
  const names = (list: Share[]) => list.map((s) => nameOf(state, s.m)).join(" and ");
  const samePeople = samePayers(
    oldPaid.map((s) => ({ m: s.m, amt: 0 })),
    paid.map((s) => ({ m: s.m, amt: 0 })),
  );
  const out: Fx[] = [];
  for (const f of old.fx) {
    if (isAutoRate(f) && autoRateDay(f) !== date) {
      // the entry moved to another day: its automatic rate was that other day's; the new day's is looked up afresh
      notes.other.push(`Note: the automatic rate of #${n} was the market rate of ${dayText(autoRateDay(f) ?? "")}; the date moved, so it is not carried over.`);
    } else if (isAutoRate(f)) {
      // the automatic rate stays exactly as recorded: a fix that says nothing about rates never re-prices an entry at
      // a newer market rate (it is the rate of the entry's day, not of the day it is fixed)
      let converted: Minor;
      try {
        converted = convertMinor(amount, cur, f.to, f.rate);
      } catch {
        throw new InputError(`the automatic rate of #${n} (${rateText(cur, f.rate, f.to)}) makes ${money(amount, cur)} too large in ${f.to}; send fx for this correction.`);
      }
      out.push({ to: f.to, rate: f.rate, source: f.source });
      notes.rate.push(`Rate: ${rateText(cur, f.rate, f.to)}, the automatic market rate of ${dayText(autoRateDay(f) ?? "")} kept from #${n}: ${money(amount, cur)} = ${money(converted, f.to)}.`);
    } else if (f.lots?.length || f.charged !== undefined) {
      const what = f.lots?.length ? "cash" : "what was charged";
      if (samePayers(oldPaid, paid)) {
        out.push(JSON.parse(JSON.stringify(f)) as Fx);
        notes.rate.push(`Rate: ${rateText(cur, f.rate, f.to)}, from ${what}, kept from #${n}.`);
      } else if (!samePeople || oldAmount === amount) {
        const owner = f.lots?.length ? state.cash.find((c) => c.seq === f.lots![0]!.seq)?.body.member : undefined;
        const from = owner !== undefined ? `${nameOf(state, owner)}'s cash` : `what ${names(oldPaid)} ${oldPaid.length === 1 ? "was" : "were"} charged`;
        notes.other.push(`Note: #${n}'s rate to ${f.to} came from ${from}; now ${names(paid)} paid, so it is not carried over; send fx again if wanted.`);
        notes.warn.push(`the rate from ${from} is not carried over: ${names(paid)} paid`);
      } else {
        notes.other.push(`Note: #${n}'s rate to ${f.to} came from ${what} for ${money(oldAmount, cur)}, so it is not carried over to ${money(amount, cur)}; send fx again if wanted.`);
        notes.warn.push(`the rate to ${f.to} from ${what} of #${n} is not carried over`);
      }
    } else {
      out.push(...resolveFx(state, [{ to: f.to, rate: f.rate, source: f.source, ...(f.as_of ? { as_of: f.as_of } : {}) }], cur, amount, paid.map((p) => p.m), n, notes)!);
    }
  }
  return out.length ? out : undefined;
}

/**
 * An expense body from the tool input. With `replaces`, what is left out is kept from the replaced entry: desc,
 * currency, date, time, end_date, tz, kind, place, note, imported, paid_by, its looked-up rate (a rate from what was charged or
 * from cash only when the same people paid the same amounts), its total (also under a new split or new items that
 * send none; a total that changes without being given needs a look), and its split (when the total is unchanged; a
 * new total re-splits a split the equal split wrote among the same people, anything else needs a split).
 */
export function buildExpense(state: State, actor: MemberId, args: ExpenseArgs, nowMs: number, auto?: AutoRates): Built<ExpenseBody> {
  const notes = newNotes();
  const n = args.replaces;
  const oldEntry = n !== undefined ? (liveEntry(state, n, "expense") as Extract<Entry, { kind: "expense" }>) : undefined;
  const old = oldEntry?.body;
  const voice = voiceOf(state, actor, args.said_by, notes, oldEntry && { seq: oldEntry.seq, actor: oldEntry.actor, said_by: old!.said_by }, saysMe(args));
  // "me" in what the person said: who is speaking
  const me = voice.speaker;
  const desc = cleanText(args.desc ?? old?.desc ?? "", 200);
  if (!desc) throw new InputError('desc is empty: say what it was, e.g. "Dinner".');
  const cur = currencyFor(state, args.currency, old?.currency, notes);
  const modes = [args.split_equally, args.split_by_weight, args.items, args.owed].filter((m) => m !== undefined).length;
  if (modes > 1 || (modes === 0 && !old)) {
    throw new InputError("Give exactly one of split_equally (equal split), split_by_weight (e.g. 2:1), items (itemised receipt) or owed (exact amounts per person).");
  }
  if (args.tip !== undefined && !args.items) throw new InputError("tip goes with items. Without items, put the tip into total.");
  let total = args.total !== undefined ? positive(args.total, cur, "total") : undefined;

  // Who paid first, so an equal or weighted split can take its total from the payers.
  let paidList: Array<{ m: MemberId; amt: Minor | undefined }>;
  if (args.paid_by === undefined && old) {
    if (old.paid.length === 1) {
      paidList = [{ m: old.paid[0]!.m, amt: undefined }];
    } else {
      const changed = cur !== old.currency ? "currency" : total !== undefined && total !== old.total ? "total" : undefined;
      if (changed) {
        const who = old.paid.map((p) => `${nameOf(state, p.m)} ${money(p.amt, old.currency)}`).join(" + ");
        throw new InputError(`#${n} was paid by several people (${who}); with a new ${changed}, say paid_by too.`);
      }
      paidList = old.paid.map((p) => ({ m: p.m, amt: p.amt }));
    }
  } else if (args.paid_by === undefined || typeof args.paid_by === "string") {
    paidList = [{ m: args.paid_by === undefined ? me : resolve(state, me, args.paid_by, "paid_by"), amt: undefined }];
  } else {
    if (args.paid_by.length === 0) throw new InputError("paid_by is empty: name who paid.");
    paidList = args.paid_by.map((p, i) => ({ m: resolve(state, me, p.who, `paid_by[${i}]`), amt: positive(p.amount, cur, `paid_by[${i}].amount`) }));
  }
  noRepeats(paidList.map((p) => p.m), state, "paid_by");
  const paidSum = paidList.every((p) => p.amt !== undefined) ? paidList.reduce((s, p) => s + (p.amt ?? 0), 0) : undefined;
  // a correction that gives no total (and no split that sets one) keeps the replaced entry's
  const keptTotal = old && cur === old.currency ? old.total : undefined;

  let owed: Share[];
  let items: Item[] | undefined;
  if (args.items) {
    if (args.items.length === 0) throw new InputError("items is empty. Give at least one item, or use split_equally.");
    items = args.items.map((item, i) => {
      const label = cleanText(item.label, 200);
      if (!label) throw new InputError(`items[${i}].label is empty.`);
      if (item.for.length === 0) throw new InputError(`items[${i}] (${label}): for is empty; name who shares it.`);
      const forIds = item.for.map((w, j) => resolve(state, me, w, `items[${i}].for[${j}]`));
      noRepeats(forIds, state, `items[${i}].for`);
      return { label, amt: positive(item.amount, cur, `items[${i}].amount (${label})`), for: forIds };
    });
    const itemsSum = items.reduce((s, i) => s + i.amt, 0);
    if (args.tip !== undefined) {
      const tip = amountOf(args.tip, cur, "tip");
      const withTip = itemsSum + tip;
      if (total !== undefined && total !== withTip) {
        throw new InputError(
          `total ${money(total, cur)} does not match items ${money(itemsSum, cur)} + tip ${money(tip, cur)} = ${money(withTip, cur)}. Give total or tip, or fix the numbers.`,
        );
      }
      total = withTip;
    }
    if (total === undefined && !Array.isArray(args.paid_by) && keptTotal !== undefined) {
      // new items, no total: the total stays (its tip or discount is spread over the new items)
      total = keptTotal;
      const before = old!.items ? old!.items.reduce((s, i) => s + i.amt, 0) : old!.total;
      if (itemsSum !== before) {
        notes.other.push(
          `Note: the items add up to ${money(itemsSum, cur)} (in #${n}: ${money(before, cur)}); the total stays ${money(keptTotal, cur)} as in #${n}, the difference spread over the items. Send total if it changed.`,
        );
        notes.warn.push(`the items add up to ${money(itemsSum, cur)}, the total stays ${money(keptTotal, cur)} as in #${n}`);
      }
    }
    total ??= paidSum ?? itemsSum;
    try {
      owed = computeShares(items, total);
    } catch (error) {
      if (error instanceof ChainError) {
        throw new InputError(`The items don't fit the total ${money(total, cur)} (items add up to ${money(itemsSum, cur)}): ${error.message}.`);
      }
      throw error;
    }
    droppedNote(state, items.flatMap((i) => i.for), owed, cur, total, notes);
  } else if (modes === 0) {
    // a correction that sends no split: keep the replaced entry's, or re-split it equally for a new total
    const o = old!;
    total ??= paidSum;
    if (total === undefined) {
      if (cur !== o.currency) throw new InputError(`total is missing: give the total in ${cur} (#${n} was in ${o.currency}).`);
      total = o.total;
    }
    if (total === o.total && cur === o.currency) {
      owed = o.owed.map((s) => ({ ...s }));
      if (o.items) items = o.items.map((i) => ({ ...i, for: [...i.for] }));
    } else if (writtenAsEqualSplit(oldEntry!)) {
      const ids = o.owed.map((s) => s.m);
      const parts = apportionTurned(total, ids.map(() => 1), state.head.seq);
      owed = ids.map((m, i) => ({ m, amt: parts[i]! })).filter((s) => s.amt > 0);
      notes.other.push(`Split equally again among ${ids.map((m) => nameOf(state, m)).join(", ")}, as #${n} was.`);
      droppedNote(state, ids, owed, cur, total, notes);
    } else {
      const what = cur !== o.currency ? "currency" : "total";
      throw new InputError(
        `#${n} was not split equally, so with a new ${what} say how to split it: split_equally, split_by_weight, items or owed (as it was: ${o.owed.map((s) => `${nameOf(state, s.m)} ${money(s.amt, o.currency)}`).join(", ")}).`,
      );
    }
  } else if (args.split_equally || args.split_by_weight) {
    const field = args.split_equally ? "split_equally" : "split_by_weight";
    const people = args.split_equally ?? args.split_by_weight!.map((w) => w.who);
    if (people.length === 0) throw new InputError(`${field} is empty: name who shares the cost.`);
    const ids = people.map((w, i) => resolve(state, me, w, `${field}[${i}]`));
    noRepeats(ids, state, field);
    total ??= paidSum ?? keptTotal;
    if (total === undefined) throw new InputError(`${field} needs total: the amount actually paid, tip and tax included.`);
    const weights = args.split_by_weight ? weightsOf(args.split_by_weight.map((w) => w.weight)) : ids.map(() => 1);
    // who gets a leftover cent turns with the ledger's head, so it is not always the same person
    const parts = apportionTurned(total, weights, state.head.seq);
    owed = ids.map((m, i) => ({ m, amt: parts[i]! })).filter((s) => s.amt > 0);
    droppedNote(state, ids, owed, cur, total, notes);
  } else {
    const list = args.owed!;
    if (list.length === 0) throw new InputError("owed is empty: give each person's amount.");
    owed = list.map((o, i) => ({ m: resolve(state, me, o.who, `owed[${i}]`), amt: positive(o.amount, cur, `owed[${i}].amount`) }));
    noRepeats(owed.map((s) => s.m), state, "owed");
    const owedSum = sum(owed);
    if (total !== undefined && total !== owedSum) {
      throw new InputError(`owed adds up to ${money(owedSum, cur)} but total is ${money(total, cur)}. They must match.`);
    }
    total ??= owedSum;
  }

  if (total <= 0) throw new InputError("The total must be more than 0.");
  if (old && args.total === undefined && cur === old.currency && total !== old.total) {
    notes.other.push(`Note: the total becomes ${money(total, cur)} (#${n} was ${money(old.total, cur)}), worked out from what was sent; send total if that is wrong.`);
    notes.warn.push(`the total becomes ${money(total, cur)} (#${n} was ${money(old.total, cur)}) without a total given`);
  }
  const paid: Share[] = paidList.map((p) => ({ m: p.m, amt: p.amt ?? total }));
  const paidTotal = sum(paid);
  if (paidTotal !== total) throw new InputError(`paid_by adds up to ${money(paidTotal, cur)} but the total is ${money(total, cur)}. They must match.`);

  const when = whenOf(state, old ? keptWhen(args, old) : args, nowMs, { time: true, span: true });
  notes.other.unshift(...when.lines);
  notes.warn.push(...when.warn, ...unreadWarn(when.leftovers));
  const body: ExpenseBody = { desc, date: when.date, currency: cur, total, paid, owed };
  if (when.time) body.time = when.time;
  if (when.end_date) body.end_date = when.end_date;
  if (old?.end_date !== undefined && args.end_date === undefined) {
    // a correction keeps the old end date while it still fits the (new) date ("" clears it)
    if (old.end_date >= when.date && old.end_date <= plusDays(when.date, 366)) {
      if (old.end_date !== when.date) body.end_date = old.end_date;
    } else {
      notes.other.push(`Note: #${n} ran to ${old.end_date}, which does not fit the date ${when.date}: end_date left out (send end_date if it spans days).`);
      notes.warn.push(`#${n}'s end date ${old.end_date} does not fit the new date`);
    }
  }
  const kind = args.kind !== undefined ? optText(args.kind, 60) : old?.kind;
  if (kind) body.kind = kind;
  const place = args.place !== undefined ? optText(args.place, 120) : old?.place;
  if (place) body.place = place;
  if (when.tz) body.tz = when.tz;
  if (items) body.items = items;
  const payers = paid.map((p) => p.m);
  if (args.pin_rate && args.fx !== undefined) throw new InputError("give either fx (a rate of your own) or pin_rate (the market rate of the entry's day), not both.");
  if (args.pin_rate && old?.imported !== undefined) throw new InputError(`#${n} is imported history; it keeps its record as it came (give fx to set a rate by hand).`);
  refuseReserved(args.fx);
  const fx = old && args.fx === undefined ? keptFx(state, old, old.paid, n!, cur, paid, notes, when.date) : resolveFx(state, args.fx, cur, total, payers, n, notes);
  if (fx) body.fx = fx;
  const note = noteOf(args.note !== undefined ? args.note : old?.note, when.leftovers);
  if (note) body.note = note;
  if (n !== undefined) body.replaces = n;
  // a correction keeps where the entry came from (imported history stays imported, as on the dashboard)
  const imported = args.imported !== undefined ? importedOf(args.imported) : old?.imported;
  if (imported) body.imported = imported;
  if (voice.said_by) body.said_by = voice.said_by;
  const done = auto && autoApplies(args, old, cur, when.date) ? applyAuto(state, body, total, when.today, auto, notes, args.pin_rate ? `#${n}` : undefined) : undefined;
  return { body, notes, timeIsNow: when.timeIsNow, dateIsToday: when.dateIsToday, ...autoFields(done) };
}

/**
 * Whether the automatic rate is tried: a new entry that sends no rate (fx left out or empty); a correction only when
 * it sends no fx and moves the entry into another currency (the old rate, of the other currency, is dropped) or moves
 * an entry with an automatic rate to another day (that rate was the other day's), or when the person asked to pin it
 * (pin_rate). A correction that says nothing about rates otherwise keeps the rates it had, and one that sends fx (even
 * []) has said what it wants.
 */
function autoApplies(args: { fx?: FxArg[]; pin_rate?: boolean }, old: { currency: Currency; fx?: Fx[]; imported?: string } | undefined, cur: Currency, date: string): boolean {
  if (args.pin_rate) return args.fx === undefined;
  if (!old) return args.fx === undefined || args.fx.length === 0;
  if (args.fx !== undefined) return false;
  // imported history never gets one, also through a correction
  if (old.imported !== undefined) return false;
  // a new currency, or an automatic rate of another day than the entry's (the date moved): looked up afresh
  return cur !== old.currency || !!old.fx?.some((f) => isAutoRate(f) && autoRateDay(f) !== date);
}

/**
 * When a correction happened: what it gives, else the replaced entry's date, time and zone (end_date apart). A blank
 * date or tz keeps the old one (never "now"); time sent empty ("") clears it.
 */
function keptWhen(args: { date?: string; time?: string; tz?: string; end_date?: string }, old: { date: string; time?: string; tz?: string }) {
  return {
    date: given(args.date) ? args.date : old.date,
    time: args.time !== undefined ? args.time : old.time,
    tz: given(args.tz) ? args.tz : old.tz,
    end_date: args.end_date,
  };
}

export interface PaymentArgs {
  from?: string;
  to?: string;
  currency?: string;
  amount?: Amount;
  date?: string;
  time?: string;
  tz?: string;
  fx?: FxArg[];
  note?: string;
  replaces?: number;
  imported?: string;
  /** who is speaking, when not the link's owner (see voiceOf) */
  said_by?: string;
  /** chit_amend only, on the person's word: record the automatic rate of the corrected payment's day */
  pin_rate?: boolean;
  /** how it was paid (PAY_TO_WRITES): one of VIA_IDS; the address comes from the payee's own list. "" removes it */
  via?: string;
  /** which of the payee's ways of that kind, when they list more than one: the handle, IBAN or address, or its end */
  via_to?: string;
  /** with a crypto via: the transaction, its hash or a link to it on an explorer */
  tx?: string;
  allow_duplicate?: boolean;
  confirmed?: boolean;
  confirm_token?: string;
}

/**
 * A payment body from the tool input. With `replaces`, what is left out is kept from the replaced payment: from, to,
 * currency, amount (same currency), date, time, note, imported, its looked-up rate (one from what was charged or from cash
 * only when the amount is unchanged).
 */
export function buildPayment(state: State, actor: MemberId, args: PaymentArgs, nowMs: number, auto?: AutoRates, viaOn = false): Built<PaymentBody> {
  const notes = newNotes();
  const n = args.replaces;
  const oldEntry = n !== undefined ? liveEntry(state, n, "payment") : undefined;
  const old = oldEntry?.body as PaymentBody | undefined;
  const voice = voiceOf(state, actor, args.said_by, notes, oldEntry && { seq: oldEntry.seq, actor: oldEntry.actor, said_by: old!.said_by }, saysMe(args));
  const me = voice.speaker;
  const cur = currencyFor(state, args.currency, old?.currency, notes);
  if (args.to === undefined && !old) throw new InputError("to is missing: say who received the money.");
  if (args.amount === undefined && !old) throw new InputError('amount is missing: how much was handed over, e.g. "45000".');
  // settling up with someone who has left the group is allowed
  const from = args.from !== undefined ? resolve(state, me, args.from, "from", true) : old ? old.from : me;
  const to = args.to !== undefined ? resolve(state, me, args.to, "to", true) : old!.to;
  if (from === to) throw new InputError(`from and to are both ${nameOf(state, from)}; a payment goes between two people.`);
  for (const m of [from, to]) {
    if (state.members.find((x) => x.id === m)?.removed_seq != null) {
      notes.other.push(`Note: ${nameOf(state, m)} was removed from the group; the payment still counts.`);
      notes.warn.push(`${nameOf(state, m)} was removed from the group`);
    }
  }
  let amount: Minor;
  if (args.amount !== undefined) amount = positive(args.amount, cur, "amount");
  else if (cur === old!.currency) amount = old!.amount;
  else throw new InputError(`amount is missing: give it in ${cur} (#${n} was in ${old!.currency}).`);
  const when = whenOf(state, old ? keptWhen(args, old) : args, nowMs, { time: true, span: false });
  notes.other.unshift(...when.lines);
  notes.warn.push(...when.warn, ...unreadWarn(when.leftovers));
  const body: PaymentBody = { from, to, currency: cur, amount, date: when.date };
  if (when.time) body.time = when.time;
  if (args.pin_rate && args.fx !== undefined) throw new InputError("give either fx (a rate of your own) or pin_rate (the market rate of the payment's day), not both.");
  if (args.pin_rate && old?.imported !== undefined) throw new InputError(`#${n} is imported history; it keeps its record as it came (give fx to set a rate by hand).`);
  refuseReserved(args.fx);
  const fx =
    old && args.fx === undefined
      ? keptFx(state, old, [{ m: old.from, amt: old.amount }], n!, cur, [{ m: from, amt: amount }], notes, when.date)
      : resolveFx(state, args.fx, cur, amount, [from], n, notes);
  if (fx) body.fx = fx;
  const note = noteOf(args.note !== undefined ? args.note : old?.note, when.leftovers);
  if (note) body.note = note;
  if (n !== undefined) body.replaces = n;
  const imported = args.imported !== undefined ? importedOf(args.imported) : old?.imported;
  if (imported) body.imported = imported;
  if (voice.said_by) body.said_by = voice.said_by;
  const via = viaFor(state, to, args, old, viaOn, notes);
  if (via) body.via = via;
  const done = auto && autoApplies(args, old, cur, when.date) ? applyAuto(state, body, amount, when.today, auto, notes, args.pin_rate ? `#${n}` : undefined) : undefined;
  return { body, notes, timeIsNow: when.timeIsNow, dateIsToday: when.dateIsToday, ...autoFields(done) };
}

/**
 * How a payment was made (PAY_TO_WRITES): `via` names the kind ("revolut", "iban", "usdc-base", ...) and the address is
 * copied from the payee's own list as it is now, never typed by the assistant (a typed address could be anyone's). A
 * correction keeps the old one unless it names another, removes it (""), or goes to someone else.
 */
function viaFor(state: State, to: MemberId, args: PaymentArgs, old: PaymentBody | undefined, on: boolean, notes: Notes): PayVia | undefined {
  if (!on) {
    if (args.via !== undefined || args.tx !== undefined || args.via_to !== undefined) throw new InputError("how a payment was made (via) is not switched on on this server.");
    if (old?.via) notes.other.push("How it was paid is not kept: that is not switched on on this server.");
    return undefined;
  }
  const payee = nameOf(state, to);
  const listed = findMember(state, to)?.pay_to?.ways ?? [];
  const pickTo = args.via_to?.trim() ? args.via_to.trim() : undefined;
  const sameOld = old?.via && old.to === to ? old.via : undefined;
  if (pickTo && !args.via) throw new InputError('via_to goes with via: say which kind too, e.g. via "iban".');
  // on a correction, no via (or the same kind again, none picked) keeps the one it had: exactly as signed, which the
  // fold takes even after the payee changed their list
  if (args.via === undefined || (sameOld && args.via === wayId(sameOld) && !pickTo)) {
    if (old?.via && !sameOld && args.via === undefined) notes.other.push(`How it was paid is not kept: it was a way of ${nameOf(state, old.to)}'s.`);
    if (sameOld && !listed.some((w) => viaIsWay(sameOld, w))) notes.other.push(`How it was paid is kept as signed (${wayLabel(sameOld)} ${viaShort(sameOld)}), though ${payee} no longer lists it.`);
    if (args.tx === undefined) return sameOld;
    if (sameOld?.kind !== "crypto") throw new InputError('tx goes with a crypto via: say which, e.g. via "usdc-base".');
    const next = withTx(sameOld, args.tx);
    if (canonical(next) === canonical(sameOld) || listed.some((w) => viaIsWay(next, w))) return next;
    throw new InputError(
      `${payee} doesn't list ${shortRef(sameOld.to)} for ${wayLabel(sameOld)} any more: a correction can keep how it was paid as it was, not change its tx. Leave tx out, or pick one of ${payee}'s ways now with via.`,
    );
  }
  if (args.via === "") {
    if (args.tx) throw new InputError("tx goes with a crypto via: give via too, or leave tx out.");
    return undefined;
  }
  if (!VIA_IDS.includes(args.via)) throw new InputError(`via: one of ${VIA_IDS.map((v) => `"${v}"`).join(", ")}.`);
  const label = args.via === "revolut" ? "Revolut" : args.via === "iban" ? "IBAN" : PAY_PAIRS.find((p) => p.id === args.via)!.label;
  const ways = listed.filter((w) => wayId(w) === args.via);
  if (!ways.length) {
    throw new InputError(
      listed.length
        ? `${payee} takes no ${label}: ${payee} takes ${listed.map((w) => wayLabel(w)).join(", ")}. Ask which way it went, or leave via out.`
        : `${payee} has no ways to be paid listed: leave via out (${payee} adds them on the dashboard's Group tab, with their passkey).`,
    );
  }
  // never a guess between two accounts: the money went to one of them
  const fits = pickTo ? ways.filter((w) => wayFits(w, pickTo)) : ways;
  if (fits.length !== 1) {
    const many = `${payee} lists ${COUNT[ways.length] ?? ways.length} ${plural(label)}: ${ways.map(wayChoice).join(", ")}.`;
    if (!pickTo) throw new InputError(`${many} Which one? Pass via_to.`);
    throw new InputError(fits.length ? `via_to "${pickTo}" fits ${fits.map(wayChoice).join(" and ")}: give more of it.` : `via_to: ${payee} lists no ${label} like "${pickTo}". ${ways.length > 1 ? many : `${payee}'s ${label}: ${wayChoice(ways[0]!)}.`}`);
  }
  const via = viaOf(fits[0]!);
  if (args.tx === undefined || args.tx === "") return via;
  if (via.kind !== "crypto") throw new InputError("tx goes only with a crypto via (a transaction on chain).");
  return withTx(via, args.tx);
}

function viaShort(v: PayVia): string {
  return v.kind === "revolut" ? `@${v.to}` : v.kind === "iban" ? `…${v.to.slice(-4)}` : shortRef(v.to);
}

const COUNT: Record<number, string> = { 2: "two", 3: "three", 4: "four", 5: "five", 6: "six" };

function plural(label: string): string {
  return label === "IBAN" ? "IBANs" : label === "Revolut" ? "Revolut tags" : `${label} addresses`;
}

/** One way among several of its kind, short enough to tell apart: "…3000 (Ana Example)", "@ana", "0x4b1e…a07d". */
function wayChoice(w: PayWay): string {
  return w.kind === "iban" ? `…${w.iban.slice(-4)} (${w.name})` : w.kind === "revolut" ? `@${w.handle}` : shortRef(w.address);
}

/** Whether what was said picks this way: the whole handle, IBAN or address, or its last 4 or more characters, in any
 * letter case and spacing. */
function wayFits(w: PayWay, said: string): boolean {
  const value = (w.kind === "revolut" ? w.handle : w.kind === "iban" ? w.iban : w.address).toLowerCase();
  const raw = said.replace(/^(…|\.\.\.)/, "");
  const typed = (w.kind === "revolut" ? revolutHandle(raw) : w.kind === "iban" ? ibanCompact(raw) : raw.trim()).toLowerCase();
  return typed === value || (typed.length >= 4 && value.endsWith(typed));
}

function withTx(via: Extract<PayVia, { kind: "crypto" }>, raw: string): PayVia {
  const pair = PAY_PAIRS.find((p) => p.network === via.network && p.token === via.token)!;
  const tx = txFromInput(raw, pair);
  if (tx === null) throw new InputError(`tx: that is not a transaction on ${wayLabel(via).replace(/^\S+ on /, "")} (give its hash, or the link to it on an explorer).`);
  const { tx: _old, ...rest } = via;
  return tx ? { ...rest, tx } : rest;
}

export interface CashArgs {
  who?: string;
  currency: string;
  amount: Amount;
  cost_currency: string;
  cost: Amount;
  source: string;
  date?: string;
  tz?: string;
  note?: string;
  replaces?: number;
  /** who is speaking, when not the link's owner (see voiceOf) */
  said_by?: string;
  allow_duplicate?: boolean;
  confirmed?: boolean;
  confirm_token?: string;
}

export function buildCash(state: State, actor: MemberId, args: CashArgs, nowMs: number): Built<CashBody> {
  const notes = newNotes();
  const oldLot = args.replaces !== undefined ? liveCash(state, args.replaces, undefined, "replaces") : undefined;
  const voice = voiceOf(state, actor, args.said_by, notes, oldLot && { seq: oldLot.seq, actor: oldLot.actor, said_by: oldLot.body.said_by }, saysMe(args));
  const me = voice.speaker;
  const cur = currencyOf(args.currency);
  const costCur = currencyOf(args.cost_currency, "cost_currency");
  if (cur === costCur) throw new InputError(`currency and cost_currency are both ${cur}; a cash source is money got in one currency, paid for in another.`);
  const member = args.who === undefined ? me : resolve(state, me, args.who, "who");
  const source = cleanText(args.source, 120);
  if (!source) throw new InputError('source: say where the cash came from, e.g. "ATM Banco Nacion, Revolut, fee included".');
  const when = whenOf(state, args, nowMs, { time: false, span: false });
  notes.other.push(...when.lines);
  notes.warn.push(...when.warn, ...unreadWarn(when.leftovers));
  const body: CashBody = {
    member,
    currency: cur,
    amount: positive(args.amount, cur, "amount"),
    cost_currency: costCur,
    cost: positive(args.cost, costCur, "cost"),
    source,
    date: when.date,
  };
  const note = noteOf(args.note, when.leftovers);
  if (note) body.note = note;
  if (args.replaces !== undefined) body.replaces = args.replaces;
  if (voice.said_by) body.said_by = voice.said_by;
  return { body, notes, timeIsNow: false, dateIsToday: when.dateIsToday };
}

// ---------------------------------------------------------------- duplicate guard

/**
 * Two splits that are the same: the same people and amounts, except that a leftover cent may sit with someone else
 * (an equal or tied split turns it with the record's head): the same amounts as a whole, each person's share at most
 * one minor unit off. "Ana 99, Ben 1" is not "Ana 1, Ben 99".
 */
function sameShares(a: Share[], b: Share[]): boolean {
  if (a.length !== b.length) return false;
  const byMember = new Map(a.map((s) => [s.m, s.amt]));
  for (const s of b) {
    const x = byMember.get(s.m);
    if (x === undefined || Math.abs(x - s.amt) > 1) return false;
  }
  const sorted = (list: Share[]) => list.map((s) => s.amt).sort((x, y) => x - y);
  const sa = sorted(a);
  const sb = sorted(b);
  return sa.every((v, i) => v === sb[i]);
}

/** Each rate as the currency it converts to and its kind (cash, charged, looked up), sorted (the order they were sent
 * in says nothing): a draw on cash is priced by what was drawn before it, so the rate itself can differ for the same
 * expense sent twice. `autoInto`: the build tried the automatic rate into that currency (Built.autoTo, known from the
 * build itself, never from a source text): a plain rate into it counts for nothing on either side, since the same call
 * sent again a little later may meet a refreshed table (another rate) or none at all; it is the same entry either way. */
function fxKinds(fx: Fx[] | undefined, autoInto?: Currency): string[] {
  return (fx ?? [])
    .map((f) => `${f.to}:${f.lots?.length ? "cash" : f.charged !== undefined ? "charged" : "rate"}`)
    .filter((k) => k !== `${autoInto}:rate`)
    .sort();
}

/**
 * What a confirm_token hashes for an entry: its body, a time of "now" left out (a minute passing refuses nothing), and
 * the automatic rate THIS build computed (`auto`, by identity) as its target only: the table may refresh between the
 * preview and the yes; the rate the record gets is still that day's market rate, said in the result. Every other fx
 * item, whatever its source says, is hashed with all its values.
 */
export function tokenBody(body: ExpenseBody | PaymentBody, timeIsNow: boolean, auto?: Fx): unknown {
  const fx = body.fx?.map((f) => (auto !== undefined && f === auto ? { to: f.to, automatic: true } : f));
  return { ...body, ...(timeIsNow ? { time: undefined } : {}), ...(fx ? { fx } : {}) };
}

/**
 * What two expenses or payments must share to be the same one (the shares are compared apart, by sameShares): who,
 * what, when, how much. Note, time, category, place and where it came from aside. `guard` (a double send from one
 * chat) also compares the kinds of rate and what it corrects.
 */
function matchKey(kind: Entry["kind"], body: ExpenseBody | PaymentBody, guard: boolean, autoInto?: Currency): string {
  const extra = guard ? [fxKinds(body.fx, autoInto), body.replaces ?? 0] : [];
  if (kind === "expense") {
    const b = body as ExpenseBody;
    const paid = [...b.paid].sort((x, y) => (x.m < y.m ? -1 : x.m > y.m ? 1 : 0)).map((s) => [s.m, s.amt]);
    return canonical(["expense", nameKey(b.desc), b.date, b.currency, b.total, paid, b.owed.map((s) => s.m).sort(), ...extra]);
  }
  const b = body as PaymentBody;
  return canonical(["payment", b.from, b.to, b.currency, b.amount, b.date, ...extra]);
}

function sameEntry(kind: Entry["kind"], a: ExpenseBody | PaymentBody, b: ExpenseBody | PaymentBody): boolean {
  return kind !== "expense" || sameShares((a as ExpenseBody).owed, (b as ExpenseBody).owed);
}

/**
 * A double send: a live entry of the same kind, by the same actor, logged in the last 10 minutes, that is the same
 * expense or payment (matchKey with the guard's fields, then the shares).
 */
export function duplicateOf(
  state: State,
  actor: MemberId,
  kind: Entry["kind"],
  body: ExpenseBody | PaymentBody,
  nowMs: number,
  autoInto?: Currency,
): Entry | undefined {
  const key = matchKey(kind, body, true, autoInto);
  const since = new Date(nowMs - DUPLICATE_WINDOW_MS).toISOString();
  return state.entries.find(
    (e) => e.kind === kind && e.actor === actor && !e.voided && e.ts >= since && matchKey(e.kind, e.body, true, autoInto) === key && sameEntry(kind, e.body, body),
  );
}

const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

/**
 * A live entry that may be this very one. Never refused, only asked about: nobody can know. Told to another assistant:
 * both people of a payment say it happened (same people, same amount, within 2 days), or two friends log the same
 * dinner (someone else's, same day, total, payers and people, whatever it was called). Or sent again a few minutes
 * later with no date (`dateless`), after midnight made it the next day.
 */
export function alikeOf(state: State, actor: MemberId, kind: Entry["kind"], body: ExpenseBody | PaymentBody, nowMs: number, dateless: boolean): Entry | undefined {
  const days = (e: Entry) => daysApart(e.body.date, body.date);
  const since = new Date(nowMs - DUPLICATE_WINDOW_MS).toISOString();
  const people = (xs: Share[]) => xs.map((s) => s.m).sort();
  const paid = (b: ExpenseBody) => b.paid.map((s) => `${s.m}:${s.amt}`).sort();
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const e = state.entries[i]!;
    if (e.kind !== kind || e.voided || e.seq === body.replaces || e.body.currency !== body.currency) continue;
    // the same message a few minutes later, midnight in between (one from another app's history too)
    if (dateless && e.actor === actor && e.ts >= since && days(e) === 1 && matchKey(kind, { ...e.body, date: body.date }, false) === matchKey(kind, body, false)) return e;
    if (e.body.imported !== undefined) continue;
    if (e.kind === "payment") {
      const b = body as PaymentBody;
      if (e.body.from === b.from && e.body.to === b.to && e.body.amount === b.amount && days(e) <= 2) return e;
      continue;
    }
    const b = body as ExpenseBody;
    if (e.actor === actor || e.body.total !== b.total || e.body.date !== b.date) continue;
    if (canonical([paid(e.body), people(e.body.owed)]) === canonical([paid(b), people(b.owed)])) return e;
  }
  return undefined;
}

/** A live cash source of the same person, amount and cost (currencies included), day and source, recorded in the last
 * 10 minutes. A correction (replaces) is never one: sent twice, the second finds its target no longer live. `days` 1:
 * the same a day apart (sent again just after midnight with no date), which is asked about, never taken for it. */
export function cashDuplicateOf(state: State, body: CashBody, nowMs: number, days = 0): CashLot | undefined {
  if (body.replaces !== undefined) return undefined;
  const since = new Date(nowMs - DUPLICATE_WINDOW_MS).toISOString();
  return state.cash.find(
    (c) =>
      !c.voided &&
      c.ts >= since &&
      c.body.member === body.member &&
      c.body.currency === body.currency &&
      c.body.amount === body.amount &&
      c.body.cost_currency === body.cost_currency &&
      c.body.cost === body.cost &&
      daysApart(c.body.date, body.date) === days &&
      nameKey(c.body.source) === nameKey(body.source),
  );
}

/** The group's newest note, when it is the same note by the same author from the last 10 minutes (a double send). */
export function noteDuplicateOf(state: State, actor: MemberId, body: AssumptionBody, nowMs: number): Assumption | undefined {
  const last = state.assumptions[state.assumptions.length - 1];
  if (!last || last.actor !== actor || last.ts < new Date(nowMs - DUPLICATE_WINDOW_MS).toISOString()) return undefined;
  const same =
    last.text === body.text &&
    JSON.stringify(last.together ?? "kept") === JSON.stringify(body.together ?? "kept") &&
    (last.main_currency ?? "kept") === (body.main_currency ?? "kept");
  return same ? last : undefined;
}

/**
 * Each of `list` (by its index) that matches a live entry already in the record, with that entry's seq; each live
 * entry is matched once. Same as matchKey (rates and corrections aside) and sameShares.
 */
export function alreadyRecorded(state: State, list: Array<{ kind: Entry["kind"]; body: ExpenseBody | PaymentBody }>): Array<{ index: number; seq: number }> {
  const pool = new Map<string, Entry[]>();
  for (const e of state.entries) {
    if (e.voided) continue;
    const key = matchKey(e.kind, e.body, false);
    const same = pool.get(key);
    if (same) same.push(e);
    else pool.set(key, [e]);
  }
  const out: Array<{ index: number; seq: number }> = [];
  list.forEach((x, index) => {
    const same = pool.get(matchKey(x.kind, x.body, false));
    const i = same ? same.findIndex((e) => sameEntry(x.kind, e.body, x.body)) : -1;
    if (i < 0) return;
    out.push({ index, seq: same![i]!.seq });
    same!.splice(i, 1);
  });
  return out;
}
