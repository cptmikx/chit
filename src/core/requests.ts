/**
 * Payment requests ("please pay me back"), as the fold leaves them in State.requests, and what each one is about now:
 * the amount Settle up shows from the asked side to the asking side, in the group's main currency, by the very
 * conversion the dashboard and chit_balances use (core/convert.ts). Pure: the server, the push text and the page all
 * read requests through here, so the three never disagree.
 */
import { nothingConverts, viewIn, type DayTables } from "./convert.ts";
import { balances, mainCurrencyOf, mergeNet, simplify } from "./ledger.ts";
import type { Currency, MemberId, Minor, Net, OpenRequest, PayWay, State } from "./types.ts";

/** The same person, or two people who settle as one (a party in force). */
export function sameSide(state: State, a: MemberId, b: MemberId): boolean {
  return a === b || state.together.some((p) => p.includes(a) && p.includes(b));
}

/** A member's side as Settle up names it: their party's key ("m2+m3"), or the member id. */
export function sideKey(state: State, m: MemberId): string {
  return state.together.find((p) => p.includes(m))?.join("+") ?? m;
}

/**
 * A member's side as it was just before record `seq` ("m2+m3", or "m2"): the parties set by the newest note before it,
 * less anyone removed in between (a party left with one person is gone), exactly as the fold has them. History names who
 * a request asked then, and a withdrawal goes to who was asked, whatever the parties became since.
 */
export function sideAt(state: State, m: MemberId, seq: number): string {
  const steps: Array<{ seq: number; together?: MemberId[][]; removed?: MemberId }> = [
    ...state.assumptions.filter((a) => a.together !== undefined && a.seq < seq).map((a) => ({ seq: a.seq, together: a.together! })),
    ...state.members.filter((x) => x.removed_seq !== null && x.removed_seq < seq).map((x) => ({ seq: x.removed_seq!, removed: x.id })),
  ].sort((a, b) => a.seq - b.seq);
  let parties: MemberId[][] = [];
  for (const s of steps) parties = s.together ?? parties.map((p) => p.filter((x) => x !== s.removed)).filter((p) => p.length >= 2);
  return parties.find((p) => p.includes(m))?.join("+") ?? m;
}

/** Everyone on a member's side: their party in force, or just them. */
export function sideOf(state: State, m: MemberId): MemberId[] {
  return state.together.find((p) => p.includes(m)) ?? [m];
}

function live(state: State, m: MemberId): boolean {
  return state.members.some((x) => x.id === m && x.removed_seq === null);
}

/** Open requests that still mean something: both people still in, and not on one side since (parties change). */
export function openRequests(state: State): OpenRequest[] {
  return (state.requests ?? []).filter((r) => live(state, r.by) && live(state, r.from) && !sameSide(state, r.by, r.from));
}

/** The open requests asking this member's side to pay. */
export function requestsTo(state: State, m: MemberId): OpenRequest[] {
  return openRequests(state).filter((r) => sameSide(state, r.from, m));
}

/** The open requests this member's side made. */
export function requestsBy(state: State, m: MemberId): OpenRequest[] {
  return openRequests(state).filter((r) => sameSide(state, r.by, m));
}

/** The open request from one side to another, if there is one. */
export function requestBetween(state: State, by: MemberId, from: MemberId): OpenRequest | undefined {
  return openRequests(state).find((r) => sameSide(state, r.by, by) && sameSide(state, r.from, from));
}

export interface Owed {
  /** what Settle up shows from the asked side to the asking side: the main currency first, then each currency that has
   * no rate into it as paid (never left out: a request must not hide money); when nothing converts, each currency as
   * paid. Empty: they owe the asker nothing now. */
  rows: Array<{ amt: Minor; cur: Currency }>;
}

/** What `from`'s side owes `to`'s side now, the way Settle up shows it (parties as one, fewest transfers). */
export function owedNow(state: State, from: MemberId, to: MemberId, market?: DayTables): Owed {
  const a = sideKey(state, from);
  const b = sideKey(state, to);
  const merge = (net: Net): Net => (state.together.length ? mergeNet(net, state.together) : net);
  const between = (net: Net): Minor => simplify(merge(net)).filter((t) => t.from === a && t.to === b).reduce((s, t) => s + t.amount, 0);
  const main = mainCurrencyOf(state)?.currency;
  if (main) {
    const cv = viewIn(state, main, {}, market);
    if (!nothingConverts(state, cv)) {
      const rows = [{ amt: between(cv.net), cur: main }];
      for (const cur of Object.keys(cv.unconverted).sort()) rows.push({ amt: between(cv.unconverted[cur]!), cur });
      return { rows: rows.filter((r) => r.amt > 0) };
    }
  }
  const rows = Object.entries(balances(state))
    .map(([cur, net]) => ({ amt: between(net), cur }))
    .filter((r) => r.amt > 0);
  return { rows };
}

/** The asker's ways to be paid, as their own signed list has them (empty: none listed). */
export function waysOf(state: State, m: MemberId): PayWay[] {
  return state.members.find((x) => x.id === m)?.pay_to?.ways ?? [];
}
