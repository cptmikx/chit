// "Mark paid" for another amount than the row's: a part of the debt, or more than it. Pure maths and words over what is
// typed, no DOM, so `node --test` loads it directly (test/pay-part.test.ts). The confirm shows what these return and
// signs the same amount.
import type { Currency, MemberId, Minor, Net, State, Transfer } from "../src/core/types.ts";
import { balances, simplify } from "../src/core/ledger.ts";
import { formatMinor } from "../src/core/money.ts";

export interface After {
  /** still owed on this row once paid */
  left: Minor;
  /** paid beyond what the row says: the one who got it then owes this */
  over: Minor;
  /** Settle up will show just that, between the same two; false: with more people it may pair them differently */
  exact: boolean;
}

/** What paying `amount` on the row `t` leaves. `net`: the balances the row was worked out from (parties as shown). */
export function afterPaying(net: Net, t: Transfer, amount: Minor): After {
  const left = Math.max(0, t.amount - amount);
  const over = Math.max(0, amount - t.amount);
  const rows = simplify({ ...net, [t.from]: (net[t.from] ?? 0) + amount, [t.to]: (net[t.to] ?? 0) - amount });
  const there = rows.find((r) => r.from === t.from && r.to === t.to)?.amount ?? 0;
  const back = rows.find((r) => r.from === t.to && r.to === t.from)?.amount ?? 0;
  return { left, over, exact: there === left && back === over };
}

/** "20.00 EUR left after this." `payer` and `payee` as the page names them: "you", "Cy", "Ben + Cy". */
export function afterText(a: After, cur: Currency, payer: string, payee: string): string {
  const anew = a.exact ? "" : " Settle up then works out anew who pays whom.";
  if (a.left) return `${formatMinor(a.left, cur)} left after this.${anew}`;
  if (a.over) return `That's ${formatMinor(a.over, cur)} more than owed: ${payee} then ${payee === "you" || payee.includes(" + ") ? "owe" : "owes"} ${payer} ${formatMinor(a.over, cur)}.${anew}`;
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
