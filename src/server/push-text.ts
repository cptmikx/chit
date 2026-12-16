/**
 * What a phone notification says, from the reader's side. Pure: the group's folded state, the events of one burst
 * (as stored, in order) and the member reading it. The share in the text is the fold's own number (the entry's
 * `owed` row for the reader), so it is exactly what the dashboard and chit_history show.
 *
 * One event is a "happening" unless it is the reader's own doing: the person who did it is the one named in
 * `said_by` when the entry carries it (a shared assistant account), else the event's actor. So the link's owner is
 * still told about what someone else said through their link. Several happenings in one burst make ONE message.
 */
import { formatMinor } from "../core/money.ts";
import type { CashBody, Currency, Entry, ExpenseBody, MemberId, Minor, PaymentBody, SignedEvent, State } from "../core/types.ts";

/** "Everything new" or "Only what changes my balance". */
export type NotifyMode = "all" | "balance";

export interface Happening {
  seq: number;
  /** the entry to open on the dashboard (#e<seq>); null: the group itself */
  open: number | null;
  /** who did it */
  who: MemberId;
  verb: "added" | "imported" | "changed" | "deleted" | "paid" | "joined" | "noted" | "cash" | "removed" | "closed";
  title: string;
  body: string;
  /** a short name for a list of several: "Dinner", "a payment" */
  label: string;
  /** the reader's balance change, per currency (paid minus owed), zero rows dropped */
  delta: Record<Currency, Minor>;
  /** the reader's share of a new expense */
  share?: { amt: Minor; cur: Currency };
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
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function cut(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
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

/** Every happening of a burst that is not the reader's own doing, in record order. */
export function happenings(state: State, events: SignedEvent[], reader: MemberId): Happening[] {
  const out: Happening[] = [];
  for (const e of events) {
    const saidBy = (e.body as { said_by?: MemberId }).said_by;
    const who = saidBy ?? e.actor;
    if (who === reader) continue;
    const name = nameOf(state, who);
    const h = describe(state, e, reader, who, name);
    if (h) out.push(h);
  }
  return out;
}

function describe(state: State, e: SignedEvent, reader: MemberId, who: MemberId, name: string): Happening | null {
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
        return {
          ...base,
          open: e.seq,
          verb: "changed",
          title: `${name} changed ${desc}`,
          body: parts.length ? parts.join(" · ") : "Details changed",
          label: desc,
          delta: minus(netOf("expense", b, reader), netOf("expense", old.body, reader)),
        };
      }
      const owed = shareOf(b.owed, reader);
      const imported = b.imported !== undefined;
      return {
        ...base,
        open: e.seq,
        verb: imported ? "imported" : "added",
        title: `${name} ${imported ? "imported" : "added"} ${desc}`,
        body: expenseBody(b, reader),
        label: desc,
        delta: netOf("expense", b, reader),
        ...(owed ? { share: { amt: owed, cur: b.currency } } : {}),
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
      if (b.note) parts.push(cut(b.note, 80));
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
export function messageFor(state: State, events: SignedEvent[], reader: MemberId, mode: NotifyMode, opts: { groupName?: boolean; logged?: string } = {}): Message | null {
  const all = happenings(state, events, reader);
  const list = mode === "balance" ? all.filter((h) => movesBalance(h) || h.verb === "closed") : all;
  if (!list.length) return null;
  // sent long after it was logged: the day, so it isn't taken for now; then the group's name, for a phone in several
  const suffix = `${opts.logged ? ` · logged ${opts.logged}` : ""}${opts.groupName ? ` · ${cut(placeName(state, reader), 48)}` : ""}`;
  // who joined or left is context for the entries around it ("Ben joined · 45.00 USD · Your share: 22.50 USD"),
  // not an entry of its own; on their own, several joins read "Dana and Eli joined Test trip"
  const people = list.filter((h) => h.verb === "joined" || h.verb === "removed");
  const rest = list.filter((h) => h.verb !== "joined" && h.verb !== "removed");
  if (!rest.length) {
    const last = people[people.length - 1]!;
    if (people.length > 1 && people.every((h) => h.verb === "joined")) {
      const title = `${andList(people.map((h) => nameOf(state, h.who)))} joined${state.tab ? "" : ` ${cut(state.name, 60)}`}`;
      return { title: cut(title, TITLE_MAX), body: cut(`${last.body}${suffix}`, BODY_MAX), open: null, n: people.length };
    }
    if (people.length === 1) return { title: cut(last.title, TITLE_MAX), body: cut(`${last.body}${suffix}`, BODY_MAX), open: null, n: 1 };
  }
  const m = compose(state, rest.length ? rest : people);
  const lead = rest.length && people.length ? `${andList(people.map((h) => h.label))} · ` : "";
  return { title: cut(m.title, TITLE_MAX), body: cut(`${lead}${m.body}${suffix}`, BODY_MAX), open: m.open, n: list.length };
}

/** One message about these happenings (at least one), before the group's name is added. */
function compose(state: State, list: Happening[]): Message {
  const last = list[list.length - 1]!;
  if (list.length === 1) return { title: last.title, body: last.body, open: last.open, n: 1 };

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
