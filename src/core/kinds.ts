// The standard categories ("kind") of an expense. The assistant picks one when it logs; the dashboard only maps the
// word to an icon. `kind` stays free text in the record (an old or unusual word is still valid): this list is the
// shared vocabulary, not a rule of the ledger.
export const KINDS = [
  ["food", "restaurants, cafes, bars, snacks, drinks out"],
  ["groceries", "supermarket, market, water, things to cook"],
  ["stay", "hotel, hostel, cabin, camping, rent"],
  ["transport", "taxi, bus, train, ferry, car rental, fuel, parking, tolls"],
  ["flight", "plane tickets and airline fees"],
  ["activities", "tours, park and museum tickets, shows, rentals for fun"],
  ["sport", "gym, classes, gear rental for sport"],
  ["health", "pharmacy, doctor, insurance"],
  ["shopping", "clothes, gear, gifts, household things"],
  ["fees", "ATM and bank fees, taxes, visas, tips with no bill"],
  ["other", "anything else"],
] as const;

export type StandardKind = (typeof KINDS)[number][0];

export const KIND_NAMES: readonly string[] = KINDS.map(([k]) => k);

/** "food (restaurants, cafes, ...), groceries (...), ..." for tool descriptions. */
export function kindsText(): string {
  return KINDS.map(([k, what]) => `${k} (${what})`).join("; ");
}
