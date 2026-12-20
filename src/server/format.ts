/** Short, phone-readable text for tool results, plus the matching structured data. */
import { withoutChatQuote } from "../core/note-text.ts";
import { viaValue, wayLabel } from "../core/payto.ts";
import { rateText } from "../core/show.ts";
import { groupFingerprint, ledgerFingerprint } from "../core/chain.ts";
import { apportion, convertMinor, formatMinor } from "../core/money.ts";
import type { CashLot, CashLotView, Currency, Entry, ExpenseBody, Fx, MemberId, Minor, Net, PaymentBody, PayVia, Share, State, Transfer } from "../core/types.ts";
import type { OnChain } from "./payto.ts";

/** A member's name; a party key ("m2+m3") reads "Ben + Cy". */
export function nameOf(state: State, id: MemberId): string {
  if (id.includes("+")) return id.split("+").map((m) => nameOf(state, m)).join(" + ");
  return state.members.find((m) => m.id === id)?.name ?? id;
}

/**
 * The fingerprints ("check codes" for people) every tool result carries: the record's head ("#47 · K7Q2-M9XA",
 * changes with every entry) and the group ("G·A1B2-C3D4", changes only when membership changes), plus the closing
 * text line "Record #47 · K7Q2-M9XA · Group G·A1B2-C3D4".
 */
export async function stamp(state: State): Promise<{
  head: { seq: number; hash: string; fingerprint: string };
  group: { fingerprint: string; hash: string };
  line: string;
}> {
  const head = { seq: state.head.seq, hash: state.head.hash, fingerprint: ledgerFingerprint(state.head.seq, state.head.hash) };
  const g = await groupFingerprint(state);
  return { head, group: { fingerprint: g.fingerprint, hash: g.hash }, line: `Record ${head.fingerprint} · Group ${g.fingerprint}` };
}

/** "140,000.00 ARS" */
export function money(amount: Minor, currency: Currency): string {
  return formatMinor(amount, currency);
}

/** The number alone, without the currency code ("140,000.00"). */
export function num(amount: Minor, currency: Currency): string {
  const text = formatMinor(amount, currency);
  return text.endsWith(` ${currency}`) ? text.slice(0, -currency.length - 1) : text;
}

/** "+1,234.50" / "-1,234.50" */
export function signed(amount: Minor, currency: Currency): string {
  const text = num(amount, currency);
  return amount > 0 && !text.startsWith("+") ? `+${text}` : text;
}

/** Sort key of a member id or party key: the (first) member's number. */
export function memberOrder(id: MemberId): number {
  const n = Number(id.split("+")[0]!.slice(1));
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

export function shareRows(state: State, shares: Share[], currency: Currency) {
  return shares.map((s) => ({ member: s.m, name: nameOf(state, s.m), amount: s.amt, formatted: num(s.amt, currency) }));
}

export function sharesLine(state: State, shares: Share[], currency: Currency): string {
  return shares.map((s) => `${nameOf(state, s.m)} ${num(s.amt, currency)}`).join(" · ");
}

export function netRows(state: State, net: Net, currency: Currency) {
  return Object.entries(net)
    .filter(([, amount]) => amount !== 0)
    .sort(([a], [b]) => memberOrder(a) - memberOrder(b))
    .map(([member, amount]) => ({ member, name: nameOf(state, member), amount, formatted: signed(amount, currency) }));
}

export function transferRows(state: State, transfers: Transfer[], currency: Currency) {
  return transfers.map((t) => ({
    from: t.from,
    from_name: nameOf(state, t.from),
    to: t.to,
    to_name: nameOf(state, t.to),
    amount: t.amount,
    formatted: money(t.amount, currency),
  }));
}

/** "Ben owes Ana 12.00 ARS · Ben + Cy owe Ana 61,000.00 ARS" */
export function settleText(state: State, transfers: Transfer[], currency: Currency): string {
  return transfers.map((t) => `${nameOf(state, t.from)} ${t.from.includes("+") ? "owe" : "owes"} ${nameOf(state, t.to)} ${money(t.amount, currency)}`).join(" · ");
}

export function fxLine(fx: Fx[] | undefined, currency: Currency): string | undefined {
  if (!fx?.length) return undefined;
  return fx
    .map((f) => {
      let text = `${rateText(currency, f.rate, f.to)} (${said(f.source)}${f.as_of ? `, ${f.as_of}` : ""})`;
      if (f.charged !== undefined) text += `, ${money(f.charged, f.to)} in all`;
      return text;
    })
    .join("; ");
}

/** Rate lines: the notes that say where a new rate comes from, else the stored rate. */
function rateLines(fx: Fx[] | undefined, currency: Currency, rateNotes: string[]): string[] {
  if (rateNotes.length) return rateNotes;
  const line = fxLine(fx, currency);
  return line ? [`Rate: ${line}`] : [];
}

/** "2026-12-05 21:30", or "2026-12-05 → 12-07" for something spanning days. */
export function whenText(b: { date: string; time?: string; end_date?: string }): string {
  let t = b.time ? `${b.date} ${b.time}` : b.date;
  if (b.end_date) t += ` → ${b.end_date.slice(0, 4) === b.date.slice(0, 4) ? b.end_date.slice(5) : b.end_date}`;
  return t;
}

/**
 * An expense at a glance (phone): one header line, one line per person, the rate line, note, replaces. Items and the
 * full body are in structuredContent.
 */
export function expenseLines(state: State, b: ExpenseBody, rateNotes: string[] = []): string[] {
  const payers = b.paid.length === 1 ? nameOf(state, b.paid[0]!.m) : b.paid.map((p) => `${nameOf(state, p.m)} ${num(p.amt, b.currency)}`).join(" + ");
  let head = `${said(b.desc)}${b.place ? ` · ${said(b.place)}` : ""} · ${whenText(b)}${b.kind ? ` · ${said(b.kind)}` : ""} · ${money(b.total, b.currency)} · paid by ${payers}`;
  if (b.items?.length) {
    const extra = b.total - b.items.reduce((s, i) => s + i.amt, 0);
    if (extra > 0) head += ` (incl. tip/tax ${num(extra, b.currency)})`;
    if (extra < 0) head += ` (incl. discount ${num(-extra, b.currency)})`;
  }
  const lines = [head, ...b.owed.map((s) => `  ${nameOf(state, s.m)} ${num(s.amt, b.currency)}`), ...rateLines(b.fx, b.currency, rateNotes)];
  const facts = b.note ? withoutChatQuote(b.note) : "";
  if (facts) lines.push(`Note: ${said(facts)}`);
  if (b.imported) lines.push(`Imported: ${b.imported}`);
  if (b.replaces !== undefined) lines.push(`Replaces #${b.replaces} (the old one gets voided)`);
  return lines;
}

export function paymentLines(state: State, b: PaymentBody, rateNotes: string[] = []): string[] {
  const lines = [`${nameOf(state, b.from)} paid ${nameOf(state, b.to)} ${money(b.amount, b.currency)} · ${whenText(b)}`, ...rateLines(b.fx, b.currency, rateNotes)];
  if (b.via) lines.push(`Paid ${viaText(b.via)}`);
  const facts = b.note ? withoutChatQuote(b.note) : "";
  if (facts) lines.push(`Note: ${said(facts)}`);
  if (b.imported) lines.push(`Imported: ${b.imported}`);
  if (b.replaces !== undefined) lines.push(`Replaces #${b.replaces} (the old one gets voided)`);
  return lines;
}

/** Words a member typed, inside a line whose fields are set apart by " · ": without that mark of their own, so that no
 * description can pass for another field ("… · Ways to pay Ana: …"). The data beside the text keeps them as typed. */
export function said(text: string): string {
  return text.replace(/ ?· ?/g, ", ");
}

/** Whether an event carries its member's passkey signature itself (the state doesn't say; the store does). */
export type ByPasskey = (seq: number) => boolean;

/**
 * Whether the member who logged an entry stands behind it with their passkey: they signed it on the dashboard, or
 * have sealed since (a `confirm` event covers everything up to its seq). Otherwise a connector link alone logged it.
 */
export function isConfirmed(state: State, e: { seq: number; actor: MemberId }, byPasskey?: ByPasskey): boolean {
  if (byPasskey?.(e.seq)) return true;
  const c = state.members.find((m) => m.id === e.actor)?.confirmed_seq ?? null;
  return c !== null && e.seq <= c;
}

/** How a payment was made, every value in full: "via USDC on Base to 0x4b1e… · tx 0xab…", "via Revolut to @ana". */
export function viaText(v: PayVia): string {
  return `via ${wayLabel(v)} to ${viaValue(v)}${v.kind === "crypto" && v.tx ? ` · tx ${v.tx}` : ""}`;
}

/** One line per entry, for history and void previews. `onChain`: what a chain lookup found for a payment (nothing
 * while there is no lookup). */
export function entryLine(state: State, e: Entry, onChain?: OnChain, byPasskey?: ByPasskey): string {
  let line: string;
  if (e.kind === "expense") {
    const b = e.body;
    const paid = b.paid.map((s) => nameOf(state, s.m)).join(", ");
    line = `#${e.seq} ${whenText(b)}${b.kind ? ` · ${said(b.kind)}` : ""} · ${said(b.desc)}${b.place ? ` · ${said(b.place)}` : ""} · ${money(b.total, b.currency)} · paid ${paid} · ${sharesLine(state, b.owed, b.currency)}`;
  } else {
    const b = e.body;
    line = `#${e.seq} ${whenText(b)} · payment ${nameOf(state, b.from)} → ${nameOf(state, b.to)} ${money(b.amount, b.currency)}`;
    if (b.via) line += ` · ${viaText(b.via)}`;
    const chain = onChain?.(e.seq);
    if (chain) line += ` · on chain: ${chain}`;
  }
  const fx = e.body.fx?.[0];
  if (fx) line += ` · ${rateText(e.body.currency, fx.rate, fx.to)}${fx.lots ? " (cash)" : ""}`;
  if (e.body.said_by !== undefined) line += ` · ${addedSaid(state, e.actor, e.body.said_by)}`;
  else if (e.actor !== (e.kind === "expense" ? e.body.paid[0]?.m : e.body.from)) line += ` · logged by ${nameOf(state, e.actor)}`;
  if (e.body.imported) line += " · imported";
  line += isConfirmed(state, e, byPasskey) ? " · confirmed by passkey" : " · via link";
  return line + voidSuffix(e.voided);
}

/** "added by Ben, said by Cy": an entry Cy said through Ben's connector link (one assistant account, two people). */
export function addedSaid(state: State, actor: MemberId, saidBy: MemberId): string {
  return `added by ${nameOf(state, actor)}, said by ${nameOf(state, saidBy)}`;
}

function voidSuffix(v: Entry["voided"]): string {
  if (!v) return "";
  return v.replaced_by !== undefined ? ` · REPLACED by #${v.replaced_by}` : ` · VOIDED (#${v.by_seq}${v.reason ? `: ${said(v.reason)}` : ""})`;
}

/** The note as an assistant gets to see it: an older one that quotes the chat comes without the quote, so nobody's
 * assistant repeats it or copies the habit. The signed record itself (chit_record) stays whole: hashes cover it. */
function shownNote(note: string | undefined): { note?: string } {
  return note === undefined ? {} : { note: withoutChatQuote(note) || undefined };
}

/**
 * The full data of an entry for structuredContent. `type` is the entry type ("expense" | "payment"), `category` an
 * expense's category when set; `kind` stays for older readers: the category when set, else the type.
 */
export function entryData(state: State, e: Entry, byPasskey?: ByPasskey) {
  const base = {
    seq: e.seq,
    type: e.kind,
    kind: e.kind as string,
    hash: e.hash,
    logged_at: e.ts,
    actor: e.actor,
    actor_name: nameOf(state, e.actor),
    ...(e.body.said_by !== undefined ? { said_by_name: nameOf(state, e.body.said_by) } : {}),
    confirmed: isConfirmed(state, e, byPasskey),
    voided: e.voided ? { ...e.voided, actor_name: nameOf(state, e.voided.actor) } : null,
  };
  if (e.kind === "expense") {
    const b = e.body;
    return {
      ...base,
      ...b,
      ...shownNote(b.note),
      kind: b.kind ?? e.kind,
      ...(b.kind !== undefined ? { category: b.kind } : {}),
      total_formatted: money(b.total, b.currency),
      paid: shareRows(state, b.paid, b.currency),
      owed: shareRows(state, b.owed, b.currency),
      ...(b.items ? { items: b.items.map((i) => ({ ...i, for_names: i.for.map((m) => nameOf(state, m)), formatted: num(i.amt, b.currency) })) } : {}),
    };
  }
  const b = e.body;
  return {
    ...base,
    ...b,
    ...shownNote(b.note),
    from_name: nameOf(state, b.from),
    to_name: nameOf(state, b.to),
    amount_formatted: money(b.amount, b.currency),
    ...(b.via ? { via_label: wayLabel(b.via) } : {}),
  };
}

// ---------------------------------------------------------------- the caller's own share

export interface MyShare {
  currency: Currency;
  /** what the caller owes on this expense, minor units */
  my_share: Minor;
  my_share_formatted: string;
  /** what the caller paid on it, minor units */
  my_paid: Minor;
  my_paid_formatted: string;
  /** my_share in the first fx's currency, apportioned exactly as balances convert it (charged when known) */
  my_share_converted?: { amount: Minor; currency: Currency; formatted: string };
}

/** The caller's own figures on an expense, for a hand-off to a personal tracker. */
export function myShareData(me: MemberId, b: ExpenseBody): MyShare {
  const i = b.owed.findIndex((s) => s.m === me);
  const share = i >= 0 ? b.owed[i]!.amt : 0;
  const paid = b.paid.find((s) => s.m === me)?.amt ?? 0;
  const out: MyShare = {
    currency: b.currency,
    my_share: share,
    my_share_formatted: money(share, b.currency),
    my_paid: paid,
    my_paid_formatted: money(paid, b.currency),
  };
  const fx = b.fx?.[0];
  if (fx) {
    const total = fx.charged ?? convertMinor(b.total, b.currency, fx.to, fx.rate);
    const amount = i >= 0 ? apportion(total, b.owed.map((s) => s.amt))[i]! : 0;
    out.my_share_converted = { amount, currency: fx.to, formatted: money(amount, fx.to) };
  }
  return out;
}

/** "Your share: 20,655.74 ARS (8.26 EUR)" */
export function myShareLine(mine: MyShare): string {
  if (mine.my_share === 0) return "Your share: none (you are not in this one)";
  return `Your share: ${mine.my_share_formatted}${mine.my_share_converted ? ` (${mine.my_share_converted.formatted})` : ""}`;
}

// ---------------------------------------------------------------- saved results, short

/**
 * A saved expense, short: "Saved #48: Taxi · transport · 12,000.00 ARS · paid by Ana · Ana, Ben, Cy 4,000.00 each ·
 * your share 4,000.00". Shares that differ go one per line below. The date shows only when it was given (not today).
 */
export function savedExpenseLines(state: State, seq: number, b: ExpenseBody, mine: MyShare, showDate: boolean): string[] {
  const payers = b.paid.length === 1 ? nameOf(state, b.paid[0]!.m) : b.paid.map((p) => `${nameOf(state, p.m)} ${num(p.amt, b.currency)}`).join(" + ");
  const parts = [said(b.desc)];
  if (b.place) parts.push(said(b.place));
  if (showDate) parts.push(whenText(b));
  if (b.kind) parts.push(said(b.kind));
  parts.push(money(b.total, b.currency), `paid by ${payers}`);
  const amts = b.owed.map((s) => s.amt);
  const equal = amts.every((a) => a === amts[0]);
  if (equal) {
    const names = b.owed.map((s) => nameOf(state, s.m)).join(", ");
    parts.push(`${names} ${num(amts[0]!, b.currency)}${b.owed.length > 1 ? " each" : ""}`);
  }
  parts.push(
    mine.my_share === 0
      ? "your share: none"
      : `your share ${num(mine.my_share, b.currency)}${mine.my_share_converted ? ` (${mine.my_share_converted.formatted})` : ""}`,
  );
  const lines = [`Saved #${seq}: ${parts.join(" · ")}`];
  if (!equal) lines.push(...b.owed.map((s) => `  ${nameOf(state, s.m)} ${num(s.amt, b.currency)}`));
  return lines;
}

/** A saved payment, short: "Saved #49: Ben paid Ana 3,000.00 ARS". The date shows only when it was given. */
export function savedPaymentLine(state: State, seq: number, b: PaymentBody, showDate: boolean): string {
  return `Saved #${seq}: ${nameOf(state, b.from)} paid ${nameOf(state, b.to)} ${money(b.amount, b.currency)}${showDate ? ` · ${whenText(b)}` : ""}${b.via ? ` · ${viaText(b.via)}` : ""}`;
}

// ---------------------------------------------------------------- cash sources

/** "#14 Ana: 1,000,000.00 ARS for 400.00 EUR (ATM Banco Nacion) · 1 ARS = 0.0004 EUR · 600,000.00 ARS left" */
export function cashViewLine(state: State, v: CashLotView): string {
  const left = v.remaining < 0 ? `overdrawn by ${money(-v.remaining, v.currency)}` : `${money(v.remaining, v.currency)} left`;
  return `#${v.seq} ${nameOf(state, v.member)}: ${money(v.amount, v.currency)} for ${money(v.cost, v.cost_currency)} (${said(v.source)}) · ${rateText(v.currency, v.rate, v.cost_currency)} · ${left}`;
}

export function cashViewData(state: State, v: CashLotView) {
  return {
    ...v,
    member_name: nameOf(state, v.member),
    amount_formatted: money(v.amount, v.currency),
    cost_formatted: money(v.cost, v.cost_currency),
    remaining_formatted: money(v.remaining, v.currency),
  };
}

/** A cash event as a history line. */
export function cashLotLine(state: State, lot: CashLot): string {
  const b = lot.body;
  let line = `#${lot.seq} ${b.date} · cash: ${nameOf(state, b.member)} got ${money(b.amount, b.currency)} for ${money(b.cost, b.cost_currency)} (${said(b.source)})`;
  if (b.said_by !== undefined) line += ` · ${addedSaid(state, lot.actor, b.said_by)}`;
  else if (lot.actor !== b.member) line += ` · logged by ${nameOf(state, lot.actor)}`;
  return line + voidSuffix(lot.voided);
}

export function cashLotData(state: State, lot: CashLot) {
  return {
    seq: lot.seq,
    type: "cash" as const,
    kind: "cash" as const,
    hash: lot.hash,
    logged_at: lot.ts,
    actor: lot.actor,
    actor_name: nameOf(state, lot.actor),
    voided: lot.voided ? { ...lot.voided, actor_name: nameOf(state, lot.voided.actor) } : null,
    ...lot.body,
    ...(lot.body.said_by !== undefined ? { said_by_name: nameOf(state, lot.body.said_by) } : {}),
    member_name: nameOf(state, lot.body.member),
    amount_formatted: money(lot.body.amount, lot.body.currency),
    cost_formatted: money(lot.body.cost, lot.body.cost_currency),
  };
}
