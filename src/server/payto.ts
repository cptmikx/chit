// Ways to be paid, as the assistant reads them (chit_group, chit_balances), and what the chain lookup
// (src/server/onchain.ts) works from: the crypto payments that say where they went. Reading is always on; no tool ever writes a pay_to (passkey-only).
import type { Currency, IsoTime, Member, MemberId, Minor, PayVia, State } from "../core/types.ts";
import { CHANGED_WARN_DAYS, wayId, wayLabel, wayText } from "../core/payto.ts";

const DAY_MS = 86_400_000;

/** Members with a non-empty list, in member order. */
function withWays(state: State): Member[] {
  return state.members.filter((m) => m.pay_to && m.pay_to.ways.length > 0);
}

/** The list changed (replaced one the member had set) within CHANGED_WARN_DAYS of now. */
export function changedLately(m: Member, nowMs: number): boolean {
  const p = m.pay_to;
  return !!p?.changed && nowMs - Date.parse(p.ts) < CHANGED_WARN_DAYS * DAY_MS;
}

/**
 * chit_group's block: one line per member with ways, every value in full ("Ana (set 14 Dec, signed by Ana's passkey):
 * Revolut @ana · IBAN DE89 3704 0044 0532 0130 00 (Ana Example) · USDC on Base 0x…"). [] when nobody has any.
 */
export function waysLines(state: State, nowMs: number, day: (ts: IsoTime) => string): string[] {
  const people = withWays(state);
  if (!people.length) return [];
  return [
    "Ways to pay (each person's own list, signed by their passkey; give them exactly as here, never shortened):",
    ...people.map((m) => {
      const p = m.pay_to!;
      const when = changedLately(m, nowMs) ? `changed ${day(p.ts)}, signed by ${m.name}'s passkey; check with ${m.name} before sending` : `set ${day(p.ts)}, signed by ${m.name}'s passkey`;
      return `  ${m.name} (${when}): ${p.ways.map(wayText).join(" · ")}`;
    }),
  ];
}

/** chit_group's data: each member's list as stored, with what the assistant passes as via and the label. */
export function waysData(state: State, nowMs: number) {
  return withWays(state).map((m) => {
    const p = m.pay_to!;
    return {
      member: m.id,
      name: m.name,
      set_seq: p.seq,
      set_at: p.ts,
      signed_by: "passkey",
      ...(p.changed ? { changed: true } : {}),
      ...(changedLately(m, nowMs) ? { changed_lately: true } : {}),
      ways: p.ways.map((w) => ({ ...w, via: wayId(w), label: wayLabel(w) })),
    };
  });
}

/** chit_balances' lines after the transfers: "Ana takes: Revolut, IBAN, USDC on Base (chit_group has the details)",
 * for each payee (a party's members each) with a list. */
export function takesLines(state: State, payees: Iterable<string>): string[] {
  const ids = new Set<MemberId>();
  for (const p of payees) for (const id of p.split("+")) ids.add(id);
  return withWays(state)
    .filter((m) => ids.has(m.id))
    .map((m) => `${m.name} takes: ${m.pay_to!.ways.map(wayLabel).join(", ")} (chit_group has the details)`);
}

/** One payment that says it went on chain: what a lookup needs to find its transfer. */
export interface CryptoPayment {
  group: string;
  seq: number;
  from: MemberId;
  to: MemberId;
  amount: Minor;
  currency: Currency;
  /** when it was logged */
  ts: IsoTime;
  via: Extract<PayVia, { kind: "crypto" }>;
}

/**
 * What the chain lookup (src/server/onchain.ts, CHAIN_LOOKUP) goes through: every live payment of the group with a
 * crypto `via`, oldest first.
 * Nothing here calls a network. What a lookup finds comes back through `OnChain` (format.ts entryLine, the page's
 * payment card), which shows nothing while the lookup is off.
 */
export function cryptoPayments(group: string, state: State): CryptoPayment[] {
  const out: CryptoPayment[] = [];
  for (const e of state.entries) {
    // voided or replaced (a replaced payment is voided by its correction): only what still counts
    if (e.kind !== "payment" || e.voided) continue;
    const via = e.body.via;
    if (via?.kind !== "crypto") continue;
    out.push({ group, seq: e.seq, from: e.body.from, to: e.body.to, amount: e.body.amount, currency: e.body.currency, ts: e.ts, via });
  }
  return out;
}

/** What a chain lookup says about one payment ("found on Base · not final yet"), or undefined: nothing to show. */
export type OnChain = (seq: number) => string | undefined;
