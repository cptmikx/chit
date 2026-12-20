// "Mark paid" for another amount than the row's: a part of the debt, or more than it. Pure maths and words over what is
// typed, no DOM, so `node --test` loads it directly (test/pay-part.test.ts). The confirm shows what these return and
// signs the same amount.
import type { Currency, Day, Entry, IsoTime, MemberId, Minor, Net, PaymentBody, State, Transfer } from "../src/core/types.ts";
import { entryIn, type DayTables } from "../src/core/convert.ts";
import { balances, simplify } from "../src/core/ledger.ts";
import { formatMinor } from "../src/core/money.ts";

export interface After {
  /** still owed on this row once paid */
  left: Minor;
  /** paid beyond what the row says: the one who got it then owes this */
  over: Minor;
  /** Settle up will show just that, between the same two; false: with more people it may pair them differently */
  exact: boolean;
  /** where the payer then stands in all, in this currency (< 0: still owes) */
  payer: Minor;
}

/** What paying `amount` on the row `t` leaves. `net`: the balances the row was worked out from (parties as shown). */
export function afterPaying(net: Net, t: Transfer, amount: Minor): After {
  const left = Math.max(0, t.amount - amount);
  const over = Math.max(0, amount - t.amount);
  const payer = (net[t.from] ?? 0) + amount;
  const rows = simplify({ ...net, [t.from]: payer, [t.to]: (net[t.to] ?? 0) - amount });
  const there = rows.find((r) => r.from === t.from && r.to === t.to)?.amount ?? 0;
  const back = rows.find((r) => r.from === t.to && r.to === t.from)?.amount ?? 0;
  return { left, over, exact: there === left && back === over, payer };
}

/** Where the payer then stands in all: "you then owe 25.00 EUR in all", "Ben + Cy are then owed 10.00 EUR in all". */
function standText(a: After, cur: Currency, payer: string): string {
  const many = payer === "you" || payer.includes(" + ");
  if (a.payer < 0) return `${payer} then ${many ? "owe" : "owes"} ${formatMinor(-a.payer, cur)} in all`;
  if (a.payer > 0) return `${payer} ${many ? "are" : "is"} then owed ${formatMinor(a.payer, cur)} in all`;
  return `${payer} ${many ? "are" : "is"} then even`;
}

const capitalFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "20.00 EUR left after this." `payer` and `payee` as the page names them: "you", "Cy", "Ben + Cy". When Settle up
 * pairs people anew afterwards, no pair is named (it may be someone else who then owes whom): only where the payer then
 * stands in all. */
export function afterText(a: After, cur: Currency, payer: string, payee: string): string {
  if (!a.exact) {
    const more = a.over ? `That's ${formatMinor(a.over, cur)} more than this row. ` : "";
    return `${more}${capitalFirst(standText(a, cur, payer))}; Settle up works out anew who pays whom.`;
  }
  if (a.left) return `${formatMinor(a.left, cur)} left after this.`;
  if (a.over) return `That's ${formatMinor(a.over, cur)} more than owed: ${payee} then ${payee === "you" || payee.includes(" + ") ? "owe" : "owes"} ${payer} ${formatMinor(a.over, cur)}.`;
  return "Nothing left after this.";
}

/** The other currencies either side has something open in, as paid: what a payment in `cur`, marked in a view in one
 * currency, stands against. `side`: a member id, or a party's key ("m2+m3"). */
export function openElsewhere(st: State, from: string, to: string, cur: Currency): Currency[] {
  const open = (net: Net, side: string) => side.split("+").reduce((s, m: MemberId) => s + (net[m] ?? 0), 0) !== 0;
  return Object.entries(balances(st))
    .filter(([c, net]) => c !== cur && (open(net, from) || open(net, to)))
    .map(([c]) => c)
    .sort();
}

/** What a payment does in a view in one currency. A row that view shows apart (its day has no rate) is not settled
 * there by a payment that converts at its own day's rate: that payment counts in the view's currency, beside the row.
 * Its amount in the view, and where the payer then stands there; null when it can't be converted either (it then joins
 * the row it pays, apart too); undefined while its day's table isn't known yet. `conv`: the view's own money card. */
export function paidApart(
  body: PaymentBody,
  view: Currency,
  market: DayTables,
  conv: { net: Net; transfers: readonly Transfer[] },
  t: Transfer,
): { inView: Minor; after: After } | null | undefined {
  // only its body is read: no seq, hash or time of its own yet
  const e: Entry = { seq: 0, hash: "", ts: "" as IsoTime, actor: body.from, kind: "payment", body, voided: null };
  const r = entryIn(e, view, {}, market);
  // (entryIn says "unknown day" for a day with no table too: only one not looked up yet waits)
  if ("reason" in r) return market(body.date) === undefined ? undefined : null;
  const row = conv.transfers.find((x) => x.from === t.from && x.to === t.to) ?? { from: t.from, to: t.to, amount: 0 };
  return { inView: r.total, after: afterPaying(conv.net, row, r.total) };
}

/** The confirm's words for it: plainly that this row stays open in the view, and what the payment does there. */
export function apartText(p: { inView: Minor; after: After }, view: Currency, day: Day, today: Day, payer: string): string {
  const rate = day === today ? "today's rate" : "its day's rate";
  return `This row has no rate for its day, so in ${view} it stays open as it is. The payment counts there at ${rate}, as ${formatMinor(p.inView, view)}: ${standText(p.after, view, payer)} there. Under Each currency it settles this row.`;
}
