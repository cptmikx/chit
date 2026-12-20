// Pure helpers for tabs (two people, no group) in the web app: who the other person is, the add form's four choices,
// the balance a fresh tab carries over, and the few words the screens use. No DOM, so `node --test` loads it directly
// (test/tabs-web.test.ts).
import type { Currency, ExpenseBody, Member, MemberId, Share, State } from "../src/core/types.ts";
import { ledgerFingerprint } from "../src/core/chain.ts";
import { balances } from "../src/core/ledger.ts";
import { apportion, formatMinor } from "../src/core/money.ts";

/** The other person of a tab, seen from `me` (for a phone with nobody signed in: the one who did not start it). */
export function otherOf(st: State, me: MemberId | null): Member | undefined {
  if (!st.tab) return undefined;
  return st.members.find((m) => m.id !== (me ?? "m1"));
}

/** The four ways an expense between two people goes, as the add form offers them. */
export type Split4 = "me-even" | "me-all" | "them-even" | "them-all";
export const SPLIT4: readonly Split4[] = ["me-even", "me-all", "them-even", "them-all"];

/** What each of the four choices says, from `me`'s side: "I paid, split evenly", "I paid, Dana owes all", ... */
export function split4Label(choice: Split4, other: string): { paid: string; how: string } {
  switch (choice) {
    case "me-even":
      return { paid: "I paid", how: "split evenly" };
    case "me-all":
      return { paid: "I paid", how: `${other} owes all` };
    case "them-even":
      return { paid: `${other} paid`, how: "split evenly" };
    case "them-all":
      return { paid: `${other} paid`, how: "I owe all" };
  }
}

/**
 * The shares of one of the four choices: who paid all of `total`, who owes what. An even split puts the odd minor
 * unit (an odd total) on the lower member id, as the ordinary form's split does (apportion, in member order).
 */
export function split4(choice: Split4, me: MemberId, other: MemberId, total: number): { paid: Share[]; owed: Share[] } {
  const payer = choice === "me-even" || choice === "me-all" ? me : other;
  if (choice === "me-all") return { paid: [{ m: me, amt: total }], owed: [{ m: other, amt: total }] };
  if (choice === "them-all") return { paid: [{ m: other, amt: total }], owed: [{ m: me, amt: total }] };
  const pair = [me, other].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const parts = apportion(total, [1, 1]);
  return { paid: [{ m: payer, amt: total }], owed: pair.map((m, i) => ({ m, amt: parts[i]! })).filter((s) => s.amt > 0) };
}

/** The choice that says what the ordinary form said (who paid, who is in), when a group comes down to two people. */
export function choiceOf(payer: MemberId, picks: readonly MemberId[], me: MemberId, other: MemberId): Split4 {
  const mine = payer !== other;
  const ower = mine ? other : me;
  const all = picks.length === 1 && picks[0] === ower;
  return mine ? (all ? "me-all" : "me-even") : all ? "them-all" : "them-even";
}

/** What `me`'s side of a choice comes to: their share of it (never "you owe": a row states what is theirs). */
export function myShare(choice: Split4, me: MemberId, other: MemberId, total: number): number {
  return split4(choice, me, other, total).owed.find((s) => s.m === me)?.amt ?? 0;
}

/** A tab's stored name: "Ana and Dana" (the screens show the other person's name instead). */
export function tabName(me: string, other: string): string {
  const both = `${me} and ${other}`;
  return both.length <= 80 ? both : other;
}

/** Where `me` stands in a tab, per currency, from their side: > 0 the other owes them, < 0 they owe the other. */
export function standingOf(st: State, me: MemberId): Array<{ currency: Currency; amount: number }> {
  return Object.entries(balances(st))
    .map(([currency, net]) => ({ currency, amount: net[me] ?? 0 }))
    .filter((x) => x.amount !== 0)
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

/** One line for where `me` stands with the other person: "Dana owes you 12.00 EUR", "You owe Dana 5.00 USD", "Settled". */
export function standingText(st: State, me: MemberId, other: string): string {
  const rows = standingOf(st, me);
  if (!rows.length) return "Settled";
  return rows.map((r) => (r.amount > 0 ? `${other} owes you ${formatMinor(r.amount, r.currency)}` : `You owe ${other} ${formatMinor(-r.amount, r.currency)}`)).join(" · ");
}

/**
 * What a closed tab's balance becomes in the fresh one: one expense per currency with anything open, between the same
 * two people (who is who comes from the new tab: `ids` maps the old member ids to the new ones), so that each person
 * stands exactly where they stood, in every currency. `from` points at the closed record (its id and head).
 */
export function carryOver(
  st: State,
  ids: Record<MemberId, MemberId>,
  from: { group: string; seq: number; hash: string; code: string },
  date: string,
): ExpenseBody[] {
  const out: ExpenseBody[] = [];
  for (const [currency, net] of Object.entries(balances(st)).sort(([a], [b]) => a.localeCompare(b))) {
    const up = Object.entries(net).find(([, a]) => a > 0);
    const down = Object.entries(net).find(([, a]) => a < 0);
    if (!up || !down) continue;
    const amt = up[1];
    const creditor = ids[up[0]];
    const debtor = ids[down[0]];
    if (!creditor || !debtor) continue;
    out.push({
      desc: "Balance from before",
      date,
      kind: "other",
      currency,
      total: amt,
      paid: [{ m: creditor, amt }],
      owed: [{ m: debtor, amt }],
      imported: `${CARRY_MARK}${from.code}`,
      note: `Carried over from the closed tab ${from.group} at #${from.seq}, head ${from.hash}.`,
    });
  }
  return out;
}

/** How a balance brought over says where it came from (`imported`): "the closed tab, record #6 · ABCD-EFGH". */
export const CARRY_MARK = "the closed tab, record ";

/**
 * Who is who between a closed tab and the fresh one started from it: the fresh tab's starter (m1) is the closed tab's
 * member with the same passkey (the server lets nobody else start it), the other is m2. null when that does not hold.
 */
export function freshIds(closed: State, fresh: State): Record<MemberId, MemberId> | null {
  const pkh = fresh.members.find((m) => m.id === "m1")?.pkh;
  const starter = pkh ? closed.members.find((m) => m.pkh === pkh && m.joined_seq !== null) : undefined;
  const other = starter ? closed.members.find((m) => m.id !== starter.id) : undefined;
  return starter && other ? { [starter.id]: "m1", [other.id]: "m2" } : null;
}

/**
 * What is still to bring over from `closed` into `fresh` (a tab started fresh from it, `tab_from`): the closed tab's
 * balance per currency, less every currency already brought over (voided or not: never a second time). Empty when
 * `fresh` does not continue exactly this closed record.
 */
export function missingCarry(closed: State, fresh: State, date: string): ExpenseBody[] {
  const from = fresh.tab_from;
  if (!from || from.group !== closed.group || from.head !== closed.head.hash || !closed.closed) return [];
  const ids = freshIds(closed, fresh);
  if (!ids) return [];
  const done = new Set(fresh.entries.filter((e) => e.kind === "expense" && e.body.imported?.startsWith(CARRY_MARK)).map((e) => e.body.currency));
  const code = ledgerFingerprint(closed.head.seq, closed.head.hash);
  return carryOver(closed, ids, { group: closed.group, seq: closed.head.seq, hash: closed.head.hash, code }, date).filter((b) => !done.has(b.currency));
}

/** The line under a tab's name on home: where `me` stands (and who hasn't joined yet); a closed one says only when it
 * was closed (its balance lives on in a fresh one, if any: never shown twice). */
export function homeSummary(st: State, me: MemberId, other: string, day: (d: string) => string): string {
  if (st.closed) return `Closed on ${day(st.closed.ts.slice(0, 10))}`;
  const w = waitingFor(st, me);
  return `${standingText(st, me, other)}${w ? ` · ${w.name} hasn't joined yet` : ""}`;
}

/** What this phone keeps about a tab (GroupStore.tab): the other person's name, closed, the closed tab it continues. */
export function tabMemo(st: State, other: string): { with: string; closed?: boolean; from?: string } {
  return { with: other, ...(st.closed ? { closed: true } : {}), ...(st.tab_from ? { from: st.tab_from.group } : {}) };
}

/** Nothing here knows of an entry past a record's start: every seq known (the loaded one, this device's copy, what it
 * noted down) is 1 at most. */
export function emptyHere(seqs: ReadonlyArray<number | null | undefined>): boolean {
  return seqs.every((n) => (n ?? 0) <= 1);
}

/** A tab's quiet status for the home list and the line under the title, while the other person has not joined. */
export function waitingFor(st: State, me: MemberId | null): Member | undefined {
  const o = otherOf(st, me);
  return o && o.joined_seq === null && o.removed_seq === null ? o : undefined;
}
