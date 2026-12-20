// How an expense added by hand splits when it isn't even: by shares ("2 : 1 : 1") or by exact amounts per person.
// Pure maths over what was typed, no DOM, so `node --test` loads it directly (test/split.test.ts). The form shows what
// these return and signs the same thing: an expense's record holds what each one owes, so the form's mode is not in it.
import type { Currency, MemberId, Minor, Share } from "../src/core/types.ts";
import { apportion, exponentOf, formatMinor, parseAmount } from "../src/core/money.ts";

export type SplitMode = "even" | "shares" | "amounts";
export const SPLIT_MODES: ReadonlyArray<readonly [SplitMode, string]> = [
  ["even", "Evenly"],
  ["shares", "Shares"],
  ["amounts", "Amounts"],
];

/** One person's row: what is typed in it ("" = nothing yet). */
export interface SplitRow {
  m: MemberId;
  text: string;
}

const compactAmount = (s: string) => s.trim().replace(/[\s\u00a0\u202f']/g, "");

/** "12,500" in a currency with three decimals (KWD, TND): twelve and a half, or twelve thousand five hundred. */
function eitherWay(raw: string, c: Currency): boolean {
  return /^(0|[1-9]\d{0,2}),\d{3}$/.test(raw) && /^[A-Z]{3}$/.test(c) && exponentOf(c) >= 3;
}

/** A typed amount as parseAmount reads it: "12,000" and "1,234.50" with thousands commas, "12,50" and "1.234,50" with a
 * decimal comma. Where "12,500" could be either (eitherWay) the comma is the decimal one: never a thousand times more
 * than was meant, and the form says how it was read (readAs). Anything else goes through as typed, and parseAmount
 * says plainly what is wrong with it. */
export function amountText(s: string, c: Currency): string {
  const raw = compactAmount(s);
  if (eitherWay(raw, c)) return raw.replace(",", ".");
  const comma = raw.lastIndexOf(",");
  const dot = raw.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) return comma > dot ? raw.replace(/\./g, "").replace(",", ".") : raw.replace(/,/g, "");
  if (comma >= 0) return /^\d{1,3}(,\d{3})+$/.test(raw) ? raw.replace(/,/g, "") : raw.replace(",", ".");
  return raw;
}

/** How an amount that could be read two ways was read, and how to type the other one; "" when there is only one way. */
export function readAs(s: string, c: Currency): string {
  const raw = compactAmount(s);
  if (!eitherWay(raw, c)) return "";
  const other = raw.replace(",", "").replace(/^0+(?=\d)/, "");
  return `${raw} is read as ${formatMinor(parseAmount(amountText(raw, c), c), c)}. For ${formatMinor(parseAmount(other, c), c)}, type ${other}.`;
}

/** An amount as it goes into a field: "3000.00", "1500" in CLP (the currency's own decimals, no commas). */
export function typedAmount(a: Minor, c: Currency): string {
  return formatMinor(a, c).split(" ")[0]!.replace(/,/g, "");
}

/** A typed number of shares in hundredths ("2" = 200, "1.5" or "1,5" = 150, "" = 0), at most 9999.99; null if it isn't one. */
export function shareWeight(text: string): number | null {
  const s = text.trim().replace(",", ".");
  if (!s) return 0;
  const m = /^(\d{1,4})(?:\.(\d{1,2}))?$/.exec(s);
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null;
}

/** The − and + beside a person's shares: whole steps, never below 0. Something that isn't a number starts over. */
export function stepShares(text: string, by: 1 | -1): string {
  const next = Math.min(999_900, Math.max(0, (shareWeight(text) ?? 0) + by * 100));
  return String(next / 100);
}

export interface SharesSplit {
  /** what each person with a share owes; sums to the total exactly. Empty with no total, no shares, or a bad row */
  owed: Share[];
  /** all the shares together, as a person says it: "4", "3.5" */
  shares: string;
  /** the first row that isn't a number of shares */
  bad?: MemberId;
}

/** By shares: the total over the weights, leftover cents by largest remainder (apportion, in member order). */
export function splitByShares(total: Minor | null, rows: readonly SplitRow[]): SharesSplit {
  const ws = rows.map((r) => shareWeight(r.text));
  const bad = ws.indexOf(null);
  if (bad >= 0) return { owed: [], shares: "", bad: rows[bad]!.m };
  const weights = ws as number[];
  const sum = weights.reduce((a, b) => a + b, 0);
  const shares = String(sum / 100);
  if (total === null || sum === 0) return { owed: [], shares };
  const parts = apportion(total, weights);
  return { owed: rows.map((r, i) => ({ m: r.m, amt: parts[i]! })).filter((s) => s.amt > 0), shares };
}

export interface AmountsSplit {
  /** the typed amounts, people with none or zero left out (they are not in the split) */
  owed: Share[];
  /** total minus what is given out: 0 = adds up, > 0 still to give out, < 0 too much; null with no total */
  left: Minor | null;
  /** people with nothing typed */
  blank: MemberId[];
  /** the first row that isn't an amount in this currency, and the error that says why */
  bad?: { m: MemberId; error: unknown };
}

/** By exact amounts: nothing is rounded or filled in; only a split with `left` 0 may be saved. */
export function splitByAmounts(total: Minor | null, rows: readonly SplitRow[], c: Currency): AmountsSplit {
  const owed: Share[] = [];
  const blank: MemberId[] = [];
  let sum = 0;
  let bad: AmountsSplit["bad"];
  for (const r of rows) {
    const raw = amountText(r.text, c);
    if (!raw) {
      blank.push(r.m);
      continue;
    }
    try {
      const amt = parseAmount(raw, c);
      if (amt > 0) owed.push({ m: r.m, amt });
      sum += amt;
    } catch (error) {
      bad ??= { m: r.m, error };
    }
  }
  return { owed, left: total === null ? null : total - sum, blank, ...(bad ? { bad } : {}) };
}
