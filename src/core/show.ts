// How a rate is shown to people (server text and dashboard share this). Display only: nothing is stored this way.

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
