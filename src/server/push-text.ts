/**
 * What a phone notification says, from the reader's side. Pure: the group's folded state, the events of one burst
 * (as stored, in order) and the member reading it. The share in the text is the fold's own number (the entry's
 * `owed` row for the reader), so it is exactly what the dashboard and chit_history show.
 *
 * One event is a "happening" unless it is the reader's own doing: the person who did it is the one named in
 * `said_by` when the entry carries it (a shared assistant account), else the event's actor. So the link's owner is
 * still told about what someone else said through their link. Several happenings in one burst make ONE message.
 *
 * A receipt (an expense with items) also says what the reader's share is for: "Your share: 31.50 USD for Steak
 * 22.00 + ½ Wine 6.00 + tip/tax 3.50", the fullest form that fits the message (see `partText`).
 */
import { withoutChatQuote } from "../core/note-text.ts";
import { apportion, formatMinor } from "../core/money.ts";
import { wayLabel } from "../core/payto.ts";
import { openRequests, requestBetween, sameSide, sideAt, sideOf, waysOf, type Owed } from "../core/requests.ts";
import type { CashBody, Currency, Entry, ExpenseBody, MemberId, Minor, PaymentBody, SignedEvent, State } from "../core/types.ts";

/** "Everything new" or "Only what changes my balance". */
export type NotifyMode = "all" | "balance";

export interface Happening {
  seq: number;
  /** the entry to open on the dashboard (#e<seq>); null: the group itself */
  open: number | null;
  /** who did it */
  who: MemberId;
  verb: "added" | "imported" | "changed" | "deleted" | "paid" | "joined" | "noted" | "cash" | "removed" | "closed" | "asked" | "unasked";
  title: string;
  body: string;
  /** a short name for a list of several: "Dinner", "a payment" */
  label: string;
  /** the reader's balance change, per currency (paid minus owed), zero rows dropped */
  delta: Record<Currency, Minor>;
  /** the reader's share of a new expense */
  share?: { amt: Minor; cur: Currency };
  /** what the reader's share of a receipt is made of (a new or corrected expense with items the reader is in) */
  part?: Part;
}

/** The reader's part of one item: their exact portion of it, and how many share it (1: theirs alone). */
export interface PartLine {
  label: string;
  amt: Minor;
  n: number;
}

/** What the reader's share of a receipt is made of: their items, largest first, and their part of the tip, tax or
 * discount (`extra`: the share minus the items, negative for a discount). The lines and `extra` add up to the share. */
export interface Part {
  cur: Currency;
  lines: PartLine[];
  extra: Minor;
}

export interface Message {
  title: string;
  body: string;
  /** the entry to open (the newest happening's), null: the group */
  open: number | null;
  /** how many happenings it sums up */
  n: number;
}

const TITLE_MAX = 100;
const BODY_MAX = 200;
const LABEL_MAX = 60;
const NOTE_MAX = 140;
/** one item's name in the "for …" list */
const PART_LABEL_MAX = 40;
const FRACTIONS: Record<number, string> = { 2: "½", 3: "⅓", 4: "¼" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function cut(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  // never half an emoji (or any character outside the BMP): a lone surrogate would reach the phone as "�"
  const head = t.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "");
  return `${head.trimEnd()}…`;
}

/** The body, cut to leave room for the day and the group's name, which always stay whole. */
function withSuffix(body: string, suffix: string): string {
  return `${cut(body, BODY_MAX - suffix.length)}${suffix}`;
}

function nameOf(state: State, id: MemberId): string {
  return state.members.find((m) => m.id === id)?.name ?? id;
}

/** "Ben", "Ben and Cy", "Ana, Ben and Cy" */
function andList(xs: string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

function shareOf(rows: Array<{ m: MemberId; amt: Minor }>, m: MemberId): Minor {
  return rows.find((r) => r.m === m)?.amt ?? 0;
}

/** The reader's net on one entry body: what they paid minus what they owe (a payment: + for the payer). */
function netOf(kind: "expense" | "payment", body: ExpenseBody | PaymentBody, reader: MemberId): Record<Currency, Minor> {
  if (kind === "expense") {
    const b = body as ExpenseBody;
    const v = shareOf(b.paid, reader) - shareOf(b.owed, reader);
    return v ? { [b.currency]: v } : {};
  }
  const p = body as PaymentBody;
  const v = p.from === reader ? p.amount : p.to === reader ? -p.amount : 0;
  return v ? { [p.currency]: v } : {};
}

function minus(a: Record<Currency, Minor>, b: Record<Currency, Minor>): Record<Currency, Minor> {
  const out: Record<Currency, Minor> = {};
  for (const c of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const v = (a[c] ?? 0) - (b[c] ?? 0);
    if (v) out[c] = v;
  }
  return out;
}

/** "45.00 USD" */
const money = (amt: Minor, cur: Currency) => formatMinor(amt, cur);

/** "was 140.00, now 150.00 USD" (the code once when both are in one currency). */
function wasNow(oldAmt: Minor, oldCur: Currency, newAmt: Minor, newCur: Currency): string {
  if (oldCur === newCur) return `was ${money(oldAmt, oldCur).slice(0, -4)}, now ${money(newAmt, newCur)}`;
  return `was ${money(oldAmt, oldCur)}, now ${money(newAmt, newCur)}`;
}

/** "15 Dec" for a calendar day. */
function dayText(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}` : day;
}

/** "Ben paid you 50.00 USD", "You paid Ana 50.00 USD", "Ben paid Ana 50.00 USD". */
function paymentPhrase(state: State, b: PaymentBody, reader: MemberId): string {
  const from = b.from === reader ? "You" : nameOf(state, b.from);
  const to = b.to === reader ? "you" : nameOf(state, b.to);
  return `${from} paid ${to} ${money(b.amount, b.currency)}`;
}

/** The body of a new expense: "45.00 USD · Your share: 15.00 USD" (and "You paid …" when someone else logged it). */
function expenseBody(b: ExpenseBody, reader: MemberId): string {
  const parts = [money(b.total, b.currency)];
  const paid = shareOf(b.paid, reader);
  const owed = shareOf(b.owed, reader);
  if (paid) parts.push(`You paid ${money(paid, b.currency)}`);
  parts.push(owed ? `Your share: ${money(owed, b.currency)}` : "Not split with you");
  return parts.join(" · ");
}

/** "22.00" for 22.00 USD: an amount inside a line that already named its currency. */
function bare(amt: Minor, cur: Currency): string {
  return money(amt, cur).slice(0, -(cur.length + 1));
}

/**
 * What the reader's share of a receipt is made of, or null: no items, the reader in none of them, or a single item
 * named like the entry itself (it says nothing more). Each portion is the fold's own: an item is split among its
 * people exactly as computeShares splits it, and what is left of the share is the reader's part of the tip, tax or
 * discount spread in proportion.
 */
export function partOf(b: ExpenseBody, reader: MemberId): Part | null {
  const owed = shareOf(b.owed, reader);
  if (!b.items?.length || !owed) return null;
  const lines: PartLine[] = [];
  for (const it of b.items) {
    const i = it.for.indexOf(reader);
    if (i < 0) continue;
    lines.push({ label: it.label, amt: apportion(it.amt, it.for.map(() => 1))[i]!, n: it.for.length });
  }
  if (!lines.length) return null;
  if (b.items.length === 1 && cut(lines[0]!.label, 200).toLowerCase() === cut(b.desc, 200).toLowerCase()) return null;
  const extra = owed - lines.reduce((s, l) => s + l.amt, 0);
  // largest first, so a list cut short still names what most of the share went to (ties keep the receipt's order)
  lines.sort((x, y) => y.amt - x.amt);
  return { cur: b.currency, lines, extra };
}

/**
 * "for Steak 22.00 + ½ Wine 6.00 + tip/tax 3.50": the fullest of three forms that fits in `room` characters. Every
 * item with the reader's amount (and their tip, tax or discount), then every item's name, then the first names and
 * "+ 4 more"; null when not even one name and that count fit (a name alone would read as the whole share). "½ Wine":
 * the reader shares the wine with one other person, and the amount is their half. Joined with "+", as labels and
 * amounts can hold commas.
 */
export function partText(p: Part, room: number): string | null {
  const name = (l: PartLine) => `${l.n > 1 ? `${FRACTIONS[l.n] ?? `1/${l.n}`} ` : ""}${cut(l.label, PART_LABEL_MAX)}`;
  const fits = (s: string) => `for ${s}`.length <= room;
  let full = p.lines.map((l) => `${name(l)} ${bare(l.amt, p.cur)}`).join(" + ");
  if (p.extra > 0) full += ` + tip/tax ${bare(p.extra, p.cur)}`;
  if (p.extra < 0) full += ` − discount ${bare(-p.extra, p.cur)}`;
  if (fits(full)) return `for ${full}`;
  const names = p.lines.map(name);
  if (fits(names.join(" + "))) return `for ${names.join(" + ")}`;
  for (let k = names.length - 1; k >= 1; k--) {
    const s = `${names.slice(0, k).join(" + ")} + ${names.length - k} more`;
    if (fits(s)) return `for ${s}`;
  }
  return null;
}

/** The share line of a correction: "Your share: 50.00 USD (was 46.67 USD)", or the same one, or none at all. */
function shareChange(oldB: ExpenseBody, newB: ExpenseBody, reader: MemberId): string | null {
  const was = shareOf(oldB.owed, reader);
  const now = shareOf(newB.owed, reader);
  if (!was && !now) return null;
  const nowText = now ? money(now, newB.currency) : "none";
  if (was === now && oldB.currency === newB.currency) return `Your share: ${nowText}`;
  return `Your share: ${nowText} (was ${was ? money(was, oldB.currency) : "none"})`;
}

function entryAt(state: State, seq: number): Entry | undefined {
  return state.entries.find((e) => e.seq === seq);
}

function cashAt(state: State, seq: number) {
  return state.cash.find((c) => c.seq === seq);
}

/** Every happening of a burst that is not the reader's own doing, in record order. `owed`: what each payment request
 * in it (by its seq) stands for now, worked out by the sender (a view at send time); without it, no figure. */
export function happenings(state: State, events: SignedEvent[], reader: MemberId, owed?: Map<number, Owed>): Happening[] {
  const out: Happening[] = [];
  for (const e of events) {
    const saidBy = (e.body as { said_by?: MemberId }).said_by;
    const who = saidBy ?? e.actor;
    if (who === reader) continue;
    const name = nameOf(state, who);
    const h = describe(state, e, reader, who, name, owed);
    if (h) out.push(h);
  }
  return out;
}

function describe(state: State, e: SignedEvent, reader: MemberId, who: MemberId, name: string, owed?: Map<number, Owed>): Happening | null {
  const base = { seq: e.seq, who };
  switch (e.type) {
    case "expense": {
      const b = e.body;
      const desc = cut(b.desc, LABEL_MAX);
      const old = b.replaces !== undefined ? entryAt(state, b.replaces) : undefined;
      if (old && old.kind === "expense") {
        const parts: string[] = [];
        if (old.body.total !== b.total || old.body.currency !== b.currency) parts.push(wasNow(old.body.total, old.body.currency, b.total, b.currency));
        const share = shareChange(old.body, b, reader);
        if (share) parts.push(share);
        // the share line ends the body, so "for …" follows it: the receipt as it is now
        const part = share ? partOf(b, reader) : null;
        return {
          ...base,
          open: e.seq,
          verb: "changed",
          title: `${name} changed ${desc}`,
          body: parts.length ? parts.join(" · ") : "Details changed",
          label: desc,
          delta: minus(netOf("expense", b, reader), netOf("expense", old.body, reader)),
          ...(part ? { part } : {}),
        };
      }
      const owed = shareOf(b.owed, reader);
      const imported = b.imported !== undefined;
      const part = partOf(b, reader);
      return {
        ...base,
        open: e.seq,
        verb: imported ? "imported" : "added",
        title: `${name} ${imported ? "imported" : "added"} ${desc}`,
        body: expenseBody(b, reader),
        label: desc,
        delta: netOf("expense", b, reader),
        ...(owed ? { share: { amt: owed, cur: b.currency } } : {}),
        ...(part ? { part } : {}),
      };
    }
    case "payment": {
      const b = e.body;
      const old = b.replaces !== undefined ? entryAt(state, b.replaces) : undefined;
      const phrase = paymentPhrase(state, b, reader);
      if (old && old.kind === "payment") {
        const parts = [phrase];
        if (old.body.amount !== b.amount || old.body.currency !== b.currency) parts.push(`was ${money(old.body.amount, old.body.currency)}`);
        return {
          ...base,
          open: e.seq,
          verb: "changed",
          title: `${name} changed a payment`,
          body: parts.join(" · "),
          label: "a payment",
          delta: minus(netOf("payment", b, reader), netOf("payment", old.body, reader)),
        };
      }
      // the payer said it themselves: "Ben paid you 50.00 USD"; someone else wrote it down: "Cy recorded: …"
      const to = b.to === reader ? "you" : nameOf(state, b.to);
      const amount = money(b.amount, b.currency);
      const title = who === b.from ? `${name} paid ${to} ${amount}` : `${name} recorded: ${b.from === reader ? "you" : nameOf(state, b.from)} paid ${to} ${amount}`;
      const today = e.ts.slice(0, 10);
      const parts = [b.date !== today ? `Payment, ${dayText(b.date)}` : "Payment"];
      const facts = b.note ? withoutChatQuote(b.note) : "";
      if (facts) parts.push(cut(facts, 80));
      return { ...base, open: e.seq, verb: "paid", title, body: parts.join(" · "), label: "a payment", delta: netOf("payment", b, reader) };
    }
    case "void": {
      const target = entryAt(state, e.body.seq);
      if (target?.kind === "expense") {
        const b = target.body;
        const owed = shareOf(b.owed, reader);
        const desc = cut(b.desc, LABEL_MAX);
        return {
          ...base,
          open: target.seq,
          verb: "deleted",
          title: `${name} deleted ${desc}`,
          body: `${money(b.total, b.currency)} · ${owed ? `Your share was ${money(owed, b.currency)}` : "It wasn't split with you"}`,
          label: desc,
          delta: minus({}, netOf("expense", b, reader)),
        };
      }
      if (target?.kind === "payment") {
        return {
          ...base,
          open: target.seq,
          verb: "deleted",
          title: `${name} deleted a payment`,
          body: paymentPhrase(state, target.body, reader),
          label: "a payment",
          delta: minus({}, netOf("payment", target.body, reader)),
        };
      }
      const lot = cashAt(state, e.body.seq);
      if (lot) {
        return { ...base, open: lot.seq, verb: "deleted", title: `${name} deleted a cash source`, body: cashLine(lot.body), label: "a cash source", delta: {} };
      }
      return null;
    }
    case "cash":
      return {
        ...base,
        open: e.seq,
        verb: "cash",
        title: `${name} added cash: ${money(e.body.amount, e.body.currency)}`,
        body: `Cost ${money(e.body.cost, e.body.cost_currency)} · ${cut(e.body.source, 80)}`,
        label: "cash",
        delta: {},
      };
    case "assumption":
      if (e.body.request) return askedOf(state, e.seq, e.body.request, reader, who, name, owed?.get(e.seq));
      return { ...base, open: e.seq, verb: "noted", title: `${name} wrote a note`, body: cut(e.body.text, NOTE_MAX), label: "a note", delta: {} };
    case "join": {
      if (state.tab) return { ...base, open: null, verb: "joined", title: `${name} joined`, body: "You both see everything here now", label: `${name} joined`, delta: {} };
      const live = state.members.filter((m) => m.removed_seq === null && m.joined_seq !== null).length;
      return { ...base, open: null, verb: "joined", title: `${name} joined ${cut(state.name, 60)}`, body: `${live} people in the group now`, label: `${name} joined`, delta: {} };
    }
    case "remove_member": {
      const gone = nameOf(state, e.body.member);
      return { ...base, open: null, verb: "removed", title: `${name} removed ${gone}`, body: `${gone} is no longer in ${cut(state.name, 60)}`, label: `${gone} left`, delta: {} };
    }
    case "close":
      return { ...base, open: null, verb: "closed", title: `${name} closed the tab with you`, body: "Nothing more can be added. Everything in it stays readable.", label: "closed it", delta: {} };
    default:
      return null;
  }
}

/** "Revolut, IBAN or USDC on Base" */
function orList(xs: string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`;
}

/**
 * A payment request, told only to the side it asks (nobody else's business): "Ana asks you and Cy to pay 1,035.29
 * USD" / "Revolut, IBAN or USDC on Base · tap for the details". The figure is Settle up's at send time; when Settle up
 * shows nothing owed by then, there is nothing to say. A withdrawn one is said too, so nobody pays what is no longer
 * asked.
 */
function askedOf(state: State, seq: number, r: { from: MemberId; cancel?: "yes" }, reader: MemberId, asker: MemberId, name: string, owed: Owed | undefined): Happening | null {
  // an open ask goes to the side asked now (the fold keeps it in step with the parties); a withdrawal to who it was
  // withdrawn from then, not to someone whose party it became since
  if (r.cancel ? !sideAt(state, r.from, seq).split("+").includes(reader) : !sameSide(state, r.from, reader)) return null;
  const others = sideOf(state, r.from)
    .filter((m) => m !== reader)
    .map((m) => cut(nameOf(state, m), 40));
  const you = others.length ? `you and ${andList(others)}` : "you";
  const base = { seq, who: asker, delta: {} };
  // told as things stand when it goes out: an ask answered, withdrawn or replaced by then is not told; a withdrawal
  // is not told when they were asked again since
  if (r.cancel ? requestBetween(state, asker, r.from) : !openRequests(state).some((o) => o.seq === seq)) return null;
  if (r.cancel) {
    return { ...base, open: null, verb: "unasked", title: `${name} withdrew the payment request`, body: `${name} no longer asks ${you} to pay now. Settle up still shows what is owed.`, label: "a withdrawn request" };
  }
  if (owed && !owed.rows.length) return null;
  const amount = owed ? owed.rows.map((x) => money(x.amt, x.cur)).join(" + ") : null;
  const ways = [...new Set(waysOf(state, asker).map(wayLabel))];
  return {
    ...base,
    open: seq,
    verb: "asked",
    title: amount ? `${name} asks ${you} to pay ${amount}` : `${name} asks ${you} to settle up`,
    body: ways.length ? `${orList(ways)} · tap for the details` : `Tap to see Settle up · ${name} has listed no ways to be paid yet`,
    label: "a payment request",
  };
}

/** What a reader calls the record: the group's name, or in a tab the other person ("you and Dana"). */
export function placeName(state: State, reader: MemberId): string {
  const other = state.tab ? state.members.find((m) => m.id !== reader) : undefined;
  return other ? `you and ${cut(other.name, 40)}` : state.name;
}

function cashLine(b: CashBody): string {
  return `${money(b.amount, b.currency)} for ${money(b.cost, b.cost_currency)}`;
}

/** Whether a happening changes the reader's balance (the "Only what changes my balance" choice). */
export function movesBalance(h: Happening): boolean {
  return Object.values(h.delta).some((v) => v !== 0);
}

/** "85.00 USD", "85.00 USD + 12,000 ARS", three or more: the first two "and more". */
function sums(rows: Record<Currency, Minor>): string {
  const list = Object.entries(rows).map(([c, v]) => money(v, c));
  return list.length > 2 ? `${list.slice(0, 2).join(" + ")} and more` : list.join(" + ");
}

const VERB_TITLE: Partial<Record<Happening["verb"], (n: number) => string>> = {
  added: (n) => `added ${n} entries`,
  imported: (n) => `imported ${n} entries`,
  changed: (n) => `changed ${n} entries`,
  deleted: (n) => `deleted ${n} entries`,
  paid: (n) => `recorded ${n} payments`,
};

/**
 * The one message for a reader about a burst, or null when there is nothing for them (only their own doing, or
 * nothing that moves their balance when that is all they want). `groupName`: add the group's name (this device
 * follows several groups). `logged`: the day it was logged ("16 Dec"), for a message sent long after.
 */
export function messageFor(
  state: State,
  events: SignedEvent[],
  reader: MemberId,
  mode: NotifyMode,
  opts: { groupName?: boolean; logged?: string; owed?: Map<number, Owed> } = {},
): Message | null {
  const all = happenings(state, events, reader, opts.owed);
  // a request to the reader is for them whatever they chose: it is addressed to them
  const list = mode === "balance" ? all.filter((h) => movesBalance(h) || h.verb === "closed" || h.verb === "asked" || h.verb === "unasked") : all;
  if (!list.length) return null;
  // sent long after it was logged: the day, so it isn't taken for now; then the group's name, for a phone in several
  const suffix = `${opts.logged ? ` · logged ${opts.logged}` : ""}${opts.groupName ? ` · ${cut(placeName(state, reader), 48)}` : ""}`;
  // being asked to pay is the message, never one label among several: the newest request (or withdrawal) leads, and
  // the rest of the burst is counted after it
  const ask = [...list].reverse().find((h) => h.verb === "asked" || h.verb === "unasked");
  if (ask) {
    const more = list.length - 1;
    const tail = more ? ` · and ${more} more update${more === 1 ? "" : "s"}` : "";
    return { title: cut(ask.title, TITLE_MAX), body: withSuffix(`${ask.body}${tail}`, suffix), open: ask.open, n: list.length };
  }
  // who joined or left is context for the entries around it ("Ben joined · 45.00 USD · Your share: 22.50 USD"),
  // not an entry of its own; on their own, several joins read "Dana and Eli joined Test trip"
  const people = list.filter((h) => h.verb === "joined" || h.verb === "removed");
  const rest = list.filter((h) => h.verb !== "joined" && h.verb !== "removed");
  if (!rest.length) {
    const last = people[people.length - 1]!;
    if (people.length > 1 && people.every((h) => h.verb === "joined")) {
      const title = `${andList(people.map((h) => nameOf(state, h.who)))} joined${state.tab ? "" : ` ${cut(state.name, 60)}`}`;
      return { title: cut(title, TITLE_MAX), body: withSuffix(last.body, suffix), open: null, n: people.length };
    }
    if (people.length === 1) return { title: cut(last.title, TITLE_MAX), body: withSuffix(last.body, suffix), open: null, n: 1 };
  }
  const m = compose(state, rest.length ? rest : people);
  const lead = rest.length && people.length ? `${andList(people.map((h) => h.label))} · ` : "";
  let body = `${lead}${m.body}`;
  // one receipt: what the reader's share is for, in the room left before the day and the group's name
  const part = m.part ? partText(m.part, BODY_MAX - body.length - suffix.length - 1) : null;
  if (part) body += ` ${part}`;
  return { title: cut(m.title, TITLE_MAX), body: withSuffix(body, suffix), open: m.open, n: list.length };
}

/** One message about these happenings (at least one), before the group's name is added; one receipt brings its part. */
function compose(state: State, list: Happening[]): Message & { part?: Part } {
  const last = list[list.length - 1]!;
  if (list.length === 1) return { title: last.title, body: last.body, open: last.open, n: 1, ...(last.part ? { part: last.part } : {}) };

  const whos = [...new Set(list.map((h) => h.who))];
  const verbs = new Set(list.map((h) => h.verb));
  const n = list.length;
  let title: string;
  if (whos.length === 1) {
    const one = verbs.size === 1 ? VERB_TITLE[[...verbs][0]!] : undefined;
    title = `${nameOf(state, whos[0]!)} ${one ? one(n) : `made ${n} changes`}`;
  } else {
    const lead = whos.length <= 3 ? andList(whos.map((w) => nameOf(state, w))) : `${whos.length} people`;
    title = `${lead}: ${n} updates`;
  }
  const labels = list.map((h) => h.label);
  const named = labels.length <= 3 ? andList(labels) : `${labels.slice(0, 2).join(", ")} and ${labels.length - 2} more`;
  const parts = [named];
  const onlyNew = list.every((h) => h.verb === "added" || h.verb === "imported");
  if (onlyNew) {
    const shares: Record<Currency, Minor> = {};
    for (const h of list) if (h.share) shares[h.share.cur] = (shares[h.share.cur] ?? 0) + h.share.amt;
    parts.push(Object.keys(shares).length ? `Your share: ${sums(shares)} in all` : "None split with you");
  } else {
    const delta: Record<Currency, Minor> = {};
    for (const h of list) for (const [c, v] of Object.entries(h.delta)) delta[c] = (delta[c] ?? 0) + v;
    const more = Object.fromEntries(Object.entries(delta).filter(([, v]) => v > 0));
    const less = Object.fromEntries(Object.entries(delta).filter(([, v]) => v < 0).map(([c, v]) => [c, -v]));
    if (Object.keys(less).length) parts.push(`You owe ${sums(less)} more`);
    if (Object.keys(more).length) parts.push(`You're owed ${sums(more)} more`);
  }
  return { title, body: parts.join(" · "), open: last.open, n };
}
