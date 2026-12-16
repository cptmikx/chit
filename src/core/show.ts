// How a rate and a day are shown to people (server text and dashboard share this). Display only: nothing is stored
// this way.

function group(n: string): string {
  const [i, f] = n.split(".");
  const int = (i ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return f ? `${int}.${f}` : int;
}

function tidy(v: number): string {
  const places = v >= 100 ? 2 : v >= 1 ? 4 : 6;
  const s = v.toFixed(places);
  return group(s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-10" -> "10 Dec" ("10 Dec 2025" with `year`). Anything that is not a day comes back as it is. */
export function dayText(day: string, year = false): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const mon = m ? MONTHS[Number(m[2]) - 1] : undefined;
  if (!m || !mon) return day;
  return `${Number(m[3])} ${mon}${year ? ` ${m[1]}` : ""}`;
}

/** The days a list of entries covers: "10 Dec", "7–10 Dec", "28 Nov – 3 Dec", "28 Dec 2025 – 3 Jan 2026". */
export function dayRange(first: string, last: string): string {
  if (first === last) return dayText(first);
  const years = first.slice(0, 4) !== last.slice(0, 4);
  if (!years && first.slice(0, 7) === last.slice(0, 7) && /^\d{4}-\d{2}-\d{2}$/.test(first)) return `${Number(first.slice(8))}–${dayText(last)}`;
  return `${dayText(first, years)} – ${dayText(last, years)}`;
}

/**
 * "1 EUR = 2,500 ARS": a rate the way round that reads as a number, never "0.0004".
 * `rate` is units of `to` for one `from` (the stored direction). When that is below 1, the line is turned around.
 */
export function rateText(from: string, rate: string, to: string): string {
  const r = Number(rate);
  if (!Number.isFinite(r) || r <= 0) return `1 ${from} = ${rate} ${to}`;
  if (r >= 1) return `1 ${from} = ${tidy(r)} ${to}`;
  return `1 ${to} = ${tidy(1 / r)} ${from}`;
}
