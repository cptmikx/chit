// Fixing or deleting an entry on the page: what a correction carries over from the entry it replaces, what the form may
// change and what it can't. A correction is a whole new body, so anything the form does not show has to be copied into
// it here, or it would be lost without a word. No DOM, so `node --test` loads it directly (test/fix.test.ts).
// The rules about rates are the assistant's own (src/server/build.ts keptFx and autoApplies), so a fix on the page and
// the same fix told to an assistant record the same thing.
import type { Currency, Day, Entry, ExpenseBody, Fx, MemberId, Minor, PaymentBody, Share, State } from "../src/core/types.ts";
import { autoRateDay, isAutoRate } from "../src/core/convert.ts";
import { canonical } from "../src/core/codec.ts";
import { wayLabel } from "../src/core/payto.ts";

/** The reason a void carries when the person gave none (the record wants one). */
export const NO_REASON = "no reason given";

/** The day's market rate for an amount, as an automatic fx item; undefined: none known (the entry goes without). */
export type AutoRate = (currency: Currency, amount: Minor, day: Day) => Fx | undefined;

// ---------------------------------------------------------------- what can't be changed on the page

export interface Locks {
  /** why the amount, who paid and the split stay as they are (null: they can be changed) */
  money: string | null;
  /** why the currency stays, where the amount may change (null: it can be changed) */
  currency: string | null;
}

/** What the form has no way to show in full, so it keeps it and says why: a receipt's items, several payers, cash lots,
 * an amount a bank charge belongs to. A rate someone gave by hand holds for one currency, so that one stays. */
export function locksOf(e: Entry): Locks {
  const fx = e.body.fx ?? [];
  const why =
    e.kind === "expense" && e.body.items?.length
      ? "It's split by the items of a receipt"
      : e.kind === "expense" && e.body.paid.length > 1
        ? "More than one person paid"
        : fx.some((f) => f.lots?.length)
          ? "It was paid from cash, at what that cash cost"
          : fx.some((f) => f.charged !== undefined)
            ? "What the bank charged belongs to this exact amount"
            : null;
  const what = e.kind === "expense" ? "the amount, who paid and the split stay" : "the amount stays";
  return {
    money: why ? `${why}, so ${what} as ${e.kind === "expense" ? "they are" : "it is"} here. To change that, tell your assistant.` : null,
    currency: !why && fx.some((f) => !isAutoRate(f)) ? "Someone gave its rate by hand, and that is kept, so the currency stays. To change that, tell your assistant." : null,
  };
}

// ---------------------------------------------------------------- rates

export interface RatesAfter {
  /** the rates that stay exactly as they were recorded */
  kept: Fx[];
  /** the day's market rate is looked up for it, as for a new entry */
  fresh: boolean;
}

/**
 * The rates of an entry once it is in `currency` on `date`. In another currency the old ones mean nothing. An automatic
 * rate belongs to its day: on that day it stays exactly as recorded (never priced anew because of a fix), on another
 * day that day's is looked up. A rate a person gave, cash and a bank charge stay. An entry that had no rate gets none,
 * and imported history never gets one.
 */
export function ratesAfter(old: { date: Day; currency: Currency; fx?: Fx[]; imported?: string }, currency: Currency, date: Day): RatesAfter {
  const mayLook = old.imported === undefined;
  if (currency !== old.currency) return { kept: [], fresh: mayLook };
  const fx = old.fx ?? [];
  const moved = (f: Fx) => date !== old.date && isAutoRate(f) && autoRateDay(f) !== date;
  return { kept: fx.filter((f) => !moved(f)), fresh: mayLook && fx.some(moved) };
}

// ---------------------------------------------------------------- the split, as the form opens on it

/** Shares the form shows as "Evenly": equal, or a cent apart where the total doesn't divide (as the card says it). */
export function isEven(owed: readonly Share[]): boolean {
  const amts = owed.map((s) => s.amt);
  return Math.max(...amts) - Math.min(...amts) <= 1;
}

function sameShares(a: readonly Share[], b: readonly Share[]): boolean {
  const of = new Map(b.map((s) => [s.m, s.amt]));
  return a.length === b.length && a.every((s) => of.get(s.m) === s.amt);
}

// ---------------------------------------------------------------- the corrected body

/** What the form says about the money of an expense. `evenly`: split evenly between the people in `owed`. */
export interface MoneyFix {
  currency: Currency;
  total: Minor;
  paid: Share[];
  owed: Share[];
  evenly: boolean;
}

/** What the form says about an expense. Text as it goes into the record; "" = none. `money` left out: as it was. */
export interface ExpenseFix {
  desc: string;
  date: Day;
  end_date?: Day;
  kind: string;
  place: string;
  note: string;
  money?: MoneyFix;
}

export interface PaymentFix {
  date: Day;
  note: string;
  /** left out: as it was */
  amount?: Minor;
}

/** An optional text: gone when it was emptied, untouched (even an odd old one, like an empty note) when it is the same. */
function setText<K extends string>(body: Partial<Record<K, string>>, key: K, now: string): void {
  if (now === (body[key] ?? "")) return;
  if (now) body[key] = now;
  else delete body[key];
}

/** Who said it, on the corrected entry: kept when the one who signed the old entry fixes it. The old speaker fixing it
 * themselves is the signer now; anyone else's fix is their own words, not something the old speaker said through them. */
export function saidAfter(e: Entry, me: MemberId): MemberId | undefined {
  return e.body.said_by !== undefined && e.actor === me && e.body.said_by !== me ? e.body.said_by : undefined;
}

function finish<B extends ExpenseBody | PaymentBody>(e: Entry, body: B, me: MemberId, amount: Minor, auto: AutoRate): B {
  const { kept, fresh } = ratesAfter(e.body, body.currency, body.date);
  const looked = fresh && !kept.length ? auto(body.currency, amount, body.date) : undefined;
  // every rate kept and none looked up: the list as it was, an empty one too (else an untouched entry differs)
  if (looked) body.fx = [looked];
  else if (kept.length === (e.body.fx?.length ?? 0)) body.fx = structuredClone(e.body.fx);
  else if (kept.length) body.fx = kept;
  else delete body.fx;
  if (body.fx === undefined) delete body.fx;
  const said = saidAfter(e, me);
  if (said) body.said_by = said;
  else delete body.said_by;
  body.replaces = e.seq;
  return body;
}

/** The expense as the form now has it, to be signed with `replaces`: everything the form doesn't show is as it was. */
export function fixedExpense(e: Extract<Entry, { kind: "expense" }>, me: MemberId, fix: ExpenseFix, auto: AutoRate): ExpenseBody {
  const old = e.body;
  const body: ExpenseBody = { ...structuredClone(old), desc: fix.desc, date: fix.date };
  setText(body, "kind", fix.kind);
  setText(body, "place", fix.place);
  setText(body, "note", fix.note);
  // an end day on the day itself says nothing; one that was there so already is no change of the person's
  if (fix.end_date !== undefined && (fix.end_date !== fix.date || (fix.end_date === old.end_date && fix.date === old.date))) body.end_date = fix.end_date;
  else delete body.end_date;
  const m = locksOf(e).money ? undefined : fix.money;
  if (m) {
    body.currency = m.currency;
    body.total = m.total;
    if (!sameShares(m.paid, old.paid)) body.paid = m.paid;
    const owed = owedAfter(e, m);
    if (owed !== old.owed) body.owed = owed;
  }
  return finish(e, body, me, body.total, auto);
}

/** Who owes what once fixed, as it will be signed (the form shows this, not a split of its own). Left out: as it was. */
export function owedAfter(e: Extract<Entry, { kind: "expense" }>, m: MoneyFix | undefined): Share[] {
  const old = e.body;
  if (!m || locksOf(e).money) return old.owed;
  // the same people share the same total evenly, as before: whoever had the odd cent keeps it
  const asWas = sameShares(m.owed, old.owed) || (m.evenly && m.total === old.total && isEven(old.owed) && samePeople(m.owed, old.owed));
  return asWas ? old.owed : m.owed;
}

function samePeople(a: readonly Share[], b: readonly Share[]): boolean {
  const of = new Set(b.map((s) => s.m));
  return a.length === b.length && a.every((s) => of.has(s.m));
}

/** The payment as the form now has it: who paid whom, how it was paid and its time stay. */
export function fixedPayment(e: Extract<Entry, { kind: "payment" }>, me: MemberId, fix: PaymentFix, auto: AutoRate): PaymentBody {
  const body: PaymentBody = { ...structuredClone(e.body), date: fix.date };
  setText(body, "note", fix.note);
  if (fix.amount !== undefined && !locksOf(e).money) body.amount = fix.amount;
  return finish(e, body, me, body.amount, auto);
}

/** The corrected body says what the entry says already: nothing to sign. (Who said it is no change of the person's.) */
export function unchanged(e: Entry, body: ExpenseBody | PaymentBody): boolean {
  const said = ({ replaces: _r, said_by: _s, ...rest }: ExpenseBody | PaymentBody) => canonical(rest);
  return said(e.body) === said(body);
}

// ---------------------------------------------------------------- still there?

export interface Gone {
  /** it was this person's own doing (an answer that came late, another of their devices) */
  mine: boolean;
  text: string;
}

/** Why the entry can't be fixed or deleted any more, in words; null while it is live. `name`: a member as the page calls
 * them. `hash`: the entry as it was opened, so a record replaced meanwhile (the group rebuilt it, and this page took the
 * server's) never gets a fix or a delete meant for another entry under the same number. */
export function goneText(st: State, seq: number, me: MemberId | null, name: (m: MemberId) => string, hash?: string): Gone | null {
  // a closed tab takes nothing more (the fold's rule), whoever closed it
  if (st.closed) return { mine: false, text: `${st.closed.actor === me ? "You" : name(st.closed.actor)} closed this tab, so nothing more can be added. Nothing was signed.` };
  const x = st.entries.find((e) => e.seq === seq);
  if (!x || (hash !== undefined && x.hash !== hash)) return { mine: false, text: `#${seq} is another entry now: the record was replaced. Nothing was signed.` };
  const v = x.voided;
  if (!v) return null;
  const mine = v.actor === me;
  const now = v.replaced_by;
  if (mine) return { mine, text: now !== undefined ? `You changed #${seq} already: #${now} is in its place.` : `You deleted #${seq} already.` };
  return { mine, text: `${name(v.actor)} ${now !== undefined ? `changed #${seq} meanwhile: #${now} is in its place` : `deleted #${seq} meanwhile`}. Nothing was signed.` };
}

// ---------------------------------------------------------------- what is signed, as the form shows it

/** An even split as the record holds it, for the line under the form: the smaller share, the larger one, and who has
 * the larger (the odd cents). `more` is empty when everyone's share is the same. */
export function evenParts(owed: readonly Share[]): { lo: Minor; hi: Minor; more: MemberId[] } {
  const amts = owed.map((s) => s.amt);
  const lo = Math.min(...amts);
  const hi = Math.max(...amts);
  return { lo, hi, more: hi === lo ? [] : owed.filter((s) => s.amt === hi).map((s) => s.m) };
}

// ---------------------------------------------------------------- what is kept, in words

/** The parts of an entry its form doesn't show and the fix keeps, as short words: "20:30", "imported from Splitwise",
 * "via IBAN". Rates are said on their own line, with what they make of the amount. */
export function keptParts(e: Entry, me: MemberId, name: (m: MemberId) => string): string[] {
  const b = e.body;
  const said = saidAfter(e, me);
  return [
    b.time ? `the time, ${b.time}` : "",
    b.imported !== undefined ? `imported from ${b.imported}` : "",
    e.kind === "payment" && e.body.via ? `via ${wayLabel(e.body.via)}` : "",
    said ? `said by ${name(said)}` : "",
  ].filter(Boolean);
}

/** What is wrong with the last day of something that spans days, as the record has it; null when it fits. */
export function endProblem(date: Day, end: Day): string | null {
  if (end < date) return "The last day can't be before the first.";
  const latest = new Date(Date.parse(`${date}T00:00:00Z`) + 366 * 86_400_000).toISOString().slice(0, 10);
  return end > latest ? "The last day can be at most a year after the first." : null;
}
