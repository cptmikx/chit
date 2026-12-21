// "Ways to pay me" for all of a person's groups and tabs at once, on the start page. Pure: which of them can take the
// list (a pay_to, signed with the person's passkey there), which are ticked, and the words around them. No DOM, so
// `node --test` loads it directly (test/pay-all.test.ts); web/ways-all.ts draws and signs.
import type { MemberId, PayWay, State } from "../src/core/types.ts";
import { canonical } from "../src/core/codec.ts";
import { shortRef, wayLabel } from "../src/core/payto.ts";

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
  /** when they were last set there (the record's time), "" never; an emptied list has its time too */
  at: string;
  archived: boolean;
  /** the others in it now, by name, and when its last entry was ("" unknown): tell apart two of the same name */
  others: string[];
  last: string;
}

/** What the record and this device allow, in words. `st` null: it couldn't be loaded (offline), or wasn't (no `me`);
 * `ok` false: it didn't check out. `me`: who this device knows the person as there. */
export function placeOf(g: { group: string; name: string; tab: boolean }, st: State | null, ok: boolean, me: { member: MemberId; cred: string } | null): Place {
  const m = st && me ? st.members.find((x) => x.id === me.member) : undefined;
  const p = m?.pay_to;
  const others = st ? st.members.filter((x) => x.id !== me?.member && x.removed_seq === null).map((x) => x.name) : [];
  const place = { ...g, ways: p?.ways ?? [], at: p?.ts ?? "", archived: !!st?.archived, others, last: st?.head.ts ?? "" };
  // nobody here on this device: known without the record, so it isn't asked for
  const out = !me
    ? "This device doesn't know you there. Open it and tap “This is me”."
    : !st
      ? "Couldn't be looked at just now. Try again online."
      : !ok
        ? "Its record didn't check out on this phone. Open it to see why."
        : st.closed
          ? "Closed: nothing more can be added."
          : !m || m.removed_seq !== null
            ? "You're not in it any more."
            : m.passkey?.cred !== me.cred
              ? "This device's passkey isn't yours there. Open it and tap “This is me”."
              : null;
  return { ...place, out };
}

export const sameWays = (a: readonly PayWay[], b: readonly PayWay[]): boolean => canonical(a) === canonical(b);

/** The list the form starts from: the one set most recently where a list can be saved, an emptied one too (cleared
 * on purpose, it isn't brought back); none set anywhere: empty. */
export function startWays(places: readonly Place[]): PayWay[] {
  const latest = places.filter((p) => !p.out && p.at).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))[0];
  return latest ? latest.ways.map((w) => ({ ...w })) : [];
}

/**
 * - out: can't be saved there (said why)
 * - none: never set there: ticked (once the form has some)
 * - same: has the form's list already: nothing to sign
 * - before: has one of the person's own lists (the one the form started from, or one saved from it since): ticked;
 *   never an empty one (emptied on purpose, it isn't filled unasked)
 * - other: has another list now (an emptied one too): left unticked, "replace" ticks it
 */
export type Kind = "out" | "same" | "none" | "before" | "other";

export interface Pick {
  place: Place;
  kind: Kind;
  /** there is something to sign there: the box can be ticked */
  can: boolean;
  ticked: boolean;
}

/** A box ticked or unticked by hand, and the ways the place had then. */
export interface Chosen {
  on: boolean;
  ways: readonly PayWay[];
}

/** Each place against the list in the form (`draft`), the person's own lists (`mine`: the one the form started from,
 * and each saved from it since, so a place a save missed is still theirs to retry; an empty one never counts: a place
 * emptied on purpose is ticked only by hand), and the boxes the person ticked or unticked by hand (`chosen`, by
 * group): unticked stays so; ticked holds only while the place has the ways it had then (other ways since, whatever
 * they are: unticked until ticked again, never overwritten unseen). */
export function picksFor(places: readonly Place[], draft: readonly PayWay[], mine: ReadonlyArray<readonly PayWay[]>, chosen: ReadonlyMap<string, Chosen>): Pick[] {
  return places.map((place) => {
    const kind: Kind = place.out ? "out" : !place.ways.length && !place.at ? "none" : sameWays(place.ways, draft) ? "same" : place.ways.length && mine.some((m) => sameWays(place.ways, m)) ? "before" : "other";
    // the record refuses a list it has already (none, and an empty form, too)
    const can = kind !== "out" && !sameWays(place.ways, draft);
    const c = chosen.get(place.group);
    const hand = c ? c.on && sameWays(c.ways, place.ways) : undefined;
    return { place, kind, can, ticked: can && (hand ?? (kind === "none" || kind === "before")) };
  });
}

/** "Saves to 2 groups and 1 tab: your phone asks for your passkey up to 3 times, once for each." Said before the tap
 * ("up to": a place found to have the list already, or moved on, isn't asked); "" with nothing ticked. */
export function saveLine(picks: readonly Pick[], draft: readonly PayWay[]): string {
  const on = picks.filter((p) => p.ticked);
  if (!on.length) return "";
  const groups = on.filter((p) => !p.place.tab).length;
  const tabs = on.length - groups;
  const count = (n: number, one: string) => (n ? `${n} ${one}${n === 1 ? "" : "s"}` : "");
  const where = [count(groups, "group"), count(tabs, "tab")].filter(Boolean).join(" and ");
  const times = on.length === 1 ? "at most once" : `up to ${on.length} times, once for each`;
  return `${draft.length ? "Saves to" : "Clears your ways in"} ${where}: your phone asks for your passkey ${times}.`;
}

/** A way in a few words, for the line that says what Replace overwrites: "Revolut @ana", "IBAN ending 3000". */
function brief(w: PayWay): string {
  return w.kind === "revolut" ? `Revolut @${w.handle}` : w.kind === "iban" ? `IBAN ending ${w.iban.slice(-4)}` : `${wayLabel(w)} ${shortRef(w.address)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A group's others, for telling it apart: "with Ben, Cy" ("" for a tab: its name is the friend already). */
const withWhom = (p: Place) => (p.tab || !p.others.length ? "" : `with ${p.others.slice(0, 3).join(", ")}${p.others.length > 3 ? ` and ${p.others.length - 3} more` : ""}`);

/** Beside a name another place of the same kind has too: who else is in it ("with Ben, Cy"), and when that still
 * reads the same (a tab, the same people), when its last entry was ("last entry 6 Dec"); "" when the name is its own. */
export function alsoNamed(p: Place, all: readonly Place[]): string {
  const twins = all.filter((x) => x !== p && x.name === p.name && x.tab === p.tab);
  if (!twins.length) return "";
  const who = withWhom(p);
  const d = p.last ? new Date(p.last) : null;
  const last = twins.some((x) => withWhom(x) === who) && d && !Number.isNaN(d.getTime()) ? `last entry ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` : "";
  return [who, last].filter(Boolean).join(" · ");
}

/**
 * What became of a place when saving:
 * - saved: signed and in the record
 * - same: had the list already, nothing signed
 * - unsure: signed and sent, the answer lost and the record not reachable to ask
 * - failed: not saved (said why)
 * - has: the answer lost, and the record has the list but not this entry (set some other way, maybe another device)
 * - skipped: not asked, after a cancelled passkey check
 */
export type Outcome = "saved" | "same" | "unsure" | "has" | "failed" | "skipped";

/** A write whose answer was lost, held against its record looked at again (`hashes`: the record's entry hashes;
 * `there`: the person's ways in it now): saved only when its own entry is in there; the same ways without it were set
 * some other way; neither: it didn't get in. */
export function settleUnsure(sent: { seq: number; hash: string }, hashes: readonly string[], there: readonly PayWay[], ways: readonly PayWay[]): "saved" | "has" | "failed" {
  if (hashes[sent.seq - 1] === sent.hash) return "saved";
  return sameWays(there, ways) ? "has" : "failed";
}

/** The line under the list once saving is done: each kind counted or named, never one for another. */
export function doneLine(done: ReadonlyArray<{ place: Place; outcome: Outcome }>): { ok: boolean; text: string } {
  if (done.every((d) => d.outcome === "saved")) return { ok: true, text: done.length === 1 ? "Saved there." : `Saved in all ${done.length}.` };
  const named = (o: Outcome) => done.filter((d) => d.outcome === o).map((d) => (d.place.tab ? `your tab with ${d.place.name}` : d.place.name));
  const saved = named("saved").length;
  const [same, has, unsure, failed, skipped] = (["same", "has", "unsure", "failed", "skipped"] as const).map(named);
  const ok = !unsure!.length && !failed!.length && !skipped!.length;
  return {
    ok,
    text: [
      saved ? `Saved in ${saved}.` : "",
      same!.length ? `Had them already: ${same!.join(", ")}.` : "",
      has!.length ? `Has them now, maybe from another device: ${has!.join(", ")}.` : "",
      unsure!.length ? `Not confirmed: ${unsure!.join(", ")}.` : "",
      failed!.length ? `Not saved: ${failed!.join(", ")}.` : "",
      skipped!.length ? `Not asked: ${skipped!.join(", ")}.` : "",
      ok ? "" : "Why is said beside each.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

/** The line under a place's name. `name`: how the page names its person ("Dana" for a tab). */
export function pickLine(p: Pick): string {
  const archived = p.place.archived ? " It stays archived." : "";
  switch (p.kind) {
    case "out":
      return p.place.out!;
    case "same":
      return p.place.ways.length ? "Has these already." : "None there now.";
    case "none":
      return `No ways there yet.${archived}`;
    case "before":
      return `Has your earlier ones.${archived}`;
    case "other": {
      const where = p.place.tab ? `Your tab with ${p.place.name}` : p.place.name;
      // what Replace would overwrite, said before it is tapped
      return p.place.ways.length ? `${where} has others now: ${p.place.ways.map(brief).join(", ")}.${archived}` : `${where} has none now: you cleared them there.${archived}`;
    }
  }
}
