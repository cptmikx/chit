// "Ways to pay me" for all of a person's groups and tabs at once, on the start page. Pure: which of them can take the
// list (a pay_to, signed with the person's passkey there), which are ticked, and the words around them. No DOM, so
// `node --test` loads it directly (test/pay-all.test.ts); web/ways-all.ts draws and signs.
import type { MemberId, PayWay, State } from "../src/core/types.ts";
import { canonical } from "../src/core/codec.ts";

/** One group or tab this device knows the person in, as its record says now. */
export interface Place {
  group: string;
  /** as the start page lists it (a tab: the friend's name) */
  name: string;
  tab: boolean;
  /** why a list can't be saved there from this device; null: it can */
  out: string | null;
  /** the person's ways there now */
  ways: readonly PayWay[];
  /** when they were last set there (the record's time), "" never */
  at: string;
  archived: boolean;
}

/** What the record and this device allow, in words. `st` null: it couldn't be loaded (offline); `ok` false: it
 * didn't check out. `me`: who this device knows the person as there. */
export function placeOf(g: { group: string; name: string; tab: boolean }, st: State | null, ok: boolean, me: { member: MemberId; cred: string } | null): Place {
  const m = st && me ? st.members.find((x) => x.id === me.member) : undefined;
  const p = m?.pay_to;
  const place = { ...g, ways: p?.ways ?? [], at: p?.ts ?? "", archived: !!st?.archived };
  const out = !st
    ? "Couldn't be looked at just now. Try again online."
    : !ok
      ? "Its record didn't check out on this phone. Open it to see why."
      : st.closed
        ? "Closed: nothing more can be added."
        : !me
          ? "This device doesn't know you there. Open it and tap “This is me”."
          : !m || m.removed_seq !== null
            ? "You're not in it any more."
            : m.passkey?.cred !== me.cred
              ? "This device's passkey isn't yours there. Open it and tap “This is me”."
              : null;
  return { ...place, out };
}

export const sameWays = (a: readonly PayWay[], b: readonly PayWay[]): boolean => canonical(a) === canonical(b);

/** The list the form starts from: the one set most recently where a list can be saved; none yet: empty. */
export function startWays(places: readonly Place[]): PayWay[] {
  const latest = places.filter((p) => !p.out && p.ways.length).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))[0];
  return latest ? latest.ways.map((w) => ({ ...w })) : [];
}

/**
 * - out: can't be saved there (said why)
 * - none: no ways there yet: ticked (once the form has some)
 * - same: has the form's list already: nothing to sign
 * - before: has the list the form started from (the person's own, before this edit): ticked
 * - other: has another list now: left unticked, "replace" ticks it
 */
export type Kind = "out" | "same" | "none" | "before" | "other";

export interface Pick {
  place: Place;
  kind: Kind;
  /** there is something to sign there: the box can be ticked */
  can: boolean;
  ticked: boolean;
}

/** Each place against the list in the form (`draft`), the list it started from (`start`), and the boxes the person
 * ticked or unticked by hand (`chosen`, by group). */
export function picksFor(places: readonly Place[], draft: readonly PayWay[], start: readonly PayWay[], chosen: ReadonlyMap<string, boolean>): Pick[] {
  return places.map((place) => {
    const kind: Kind = place.out ? "out" : !place.ways.length ? "none" : sameWays(place.ways, draft) ? "same" : sameWays(place.ways, start) ? "before" : "other";
    // the record refuses a list it has already (none, and an empty form, too)
    const can = kind !== "out" && !sameWays(place.ways, draft);
    return { place, kind, can, ticked: can && (chosen.get(place.group) ?? (kind === "none" || kind === "before")) };
  });
}

/** "Saves to 2 groups and 1 tab: your phone asks 3 times." Said before the tap; "" with nothing ticked. */
export function saveLine(picks: readonly Pick[]): string {
  const on = picks.filter((p) => p.ticked);
  if (!on.length) return "";
  const groups = on.filter((p) => !p.place.tab).length;
  const tabs = on.length - groups;
  const count = (n: number, one: string) => (n ? `${n} ${one}${n === 1 ? "" : "s"}` : "");
  const where = [count(groups, "group"), count(tabs, "tab")].filter(Boolean).join(" and ");
  const times = on.length === 1 ? "once" : on.length === 2 ? "twice" : `${on.length} times`;
  return `Saves to ${where}: your phone asks for your passkey ${times}, one for each.`;
}

/** The line under a place's name. `name`: how the page names its person ("Dana" for a tab). */
export function pickLine(p: Pick): string {
  const archived = p.place.archived ? " It stays archived." : "";
  switch (p.kind) {
    case "out":
      return p.place.out!;
    case "same":
      return "Has these already.";
    case "none":
      return `No ways there yet.${archived}`;
    case "before":
      return `Has your earlier ones.${archived}`;
    case "other":
      return `${p.place.tab ? `Your tab with ${p.place.name}` : p.place.name} has others now.${archived}`;
  }
}
