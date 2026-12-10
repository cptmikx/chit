// Today's market rates, for VIEWS only: the dashboard uses them to fold a currency with no recorded rate into the
// leading one. Nothing here is ever written into a record: an entry keeps its own currency and its own rate.
// One public table (USD-based, updated daily) is fetched at most every 6 hours and kept in memory. The request
// carries nothing about any group or person.

export interface RateTable {
  /** every rate is units of that currency for 1 USD */
  base: "USD";
  /** the day the provider last updated the table, YYYY-MM-DD */
  day: string;
  /** shown next to every converted amount */
  source: string;
  rates: Record<string, number>;
}

export const RATES_URL = "https://open.er-api.com/v6/latest/USD";
const KEEP_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;

/** Parses the provider's answer; null when it is not what we expect. */
export function parseRates(body: unknown): RateTable | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.result !== "success" || b.base_code !== "USD" || typeof b.rates !== "object" || b.rates === null) return null;
  const rates: Record<string, number> = {};
  for (const [code, value] of Object.entries(b.rates as Record<string, unknown>)) {
    if (/^[A-Z]{3}$/.test(code) && typeof value === "number" && Number.isFinite(value) && value > 0) rates[code] = value;
  }
  if (rates.USD !== 1 || Object.keys(rates).length < 20) return null;
  const unix = typeof b.time_last_update_unix === "number" ? b.time_last_update_unix : NaN;
  const when = Number.isFinite(unix) ? new Date(unix * 1000) : new Date();
  return { base: "USD", day: when.toISOString().slice(0, 10), source: "market rate (exchangerate-api.com)", rates };
}

/** A getter that fetches the table when its copy is older than 6 hours. On failure: the last copy, else null. */
export function marketRates(fetchImpl: typeof fetch = fetch, now: () => number = Date.now): () => Promise<RateTable | null> {
  let kept: RateTable | null = null;
  let at = -Infinity;
  let tried = -Infinity;
  let running: Promise<RateTable | null> | null = null;
  return () => {
    const t = now();
    if (kept && t - at < KEEP_MS) return Promise.resolve(kept);
    if (t - tried < RETRY_MS) return Promise.resolve(kept);
    if (running) return running;
    tried = t;
    running = (async () => {
      try {
        const res = await fetchImpl(RATES_URL, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } });
        if (!res.ok) return kept;
        const table = parseRates(await res.json());
        if (table) {
          kept = table;
          at = now();
        }
        return kept;
      } catch {
        return kept;
      } finally {
        running = null;
      }
    })();
    return running;
  };
}
