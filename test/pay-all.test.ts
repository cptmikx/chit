// "Ways to pay me" for all groups at once (web/pay-all.ts): which of a person's groups and tabs can take the list from
// this device, which are ticked, and whether a group has other ways now. Records are real, signed and folded.
// Fixture people: Ana (m1), Ben (m2), Dana (a tab's m2).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PayWay } from "../src/core/types.ts";
import { alsoNamed, doneLine, picksFor, placeOf, pickLine, saveLine, sameWays, settleUnsure, startWays, type Place } from "../web/pay-all.ts";
import { makeGroup, type GroupBuilder } from "./helpers.ts";

const revolut: PayWay = { kind: "revolut", handle: "anaana" };
const iban: PayWay = { kind: "iban", iban: "DE89370400440532013000", name: "Ana Example" };
const setWays = async (g: GroupBuilder, ways: PayWay[]) => g.append(await g.signPasskey(g.next("m1", "pay_to", { ways } as never), g.admin.passkey));
const anaIn = (g: GroupBuilder) => ({ member: "m1", cred: g.state.members.find((m) => m.id === "m1")!.passkey!.cred });

test("which places can take the list: closed tabs, records that don't check out, a device that isn't the person there, someone removed", async () => {
  const lake = await makeGroup({ name: "Lake weekend" });
  await setWays(lake, [revolut]);
  const open = placeOf({ group: lake.state.group, name: "Lake weekend", tab: false }, lake.state, true, anaIn(lake));
  assert.equal(open.out, null);
  assert.deepEqual([open.ways, open.archived], [[revolut], false]);
  assert.ok(open.at, "when they were set");

  const tab = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
  await tab.join("m2", tab.tabInvite!);
  assert.equal(placeOf({ group: tab.state.group, name: "Dana", tab: true }, tab.state, true, anaIn(tab)).out, null, "an open tab takes it");
  const g = { group: "x", name: "Lake weekend", tab: false };
  assert.equal(placeOf(g, null, false, anaIn(lake)).out, "Couldn't be looked at just now. Try again online.");
  // nobody here on this device: said without the record (the page doesn't ask the server for it)
  assert.equal(placeOf(g, null, false, null).out, "This device doesn't know you there. Open it and tap “This is me”.");
  assert.equal(placeOf(g, lake.state, false, anaIn(lake)).out, "Its record didn't check out on this phone. Open it to see why.");
  assert.equal(placeOf(g, lake.state, true, null).out, "This device doesn't know you there. Open it and tap “This is me”.");
  assert.deepEqual(open.others, [], "nobody else in it yet");
  assert.equal(placeOf(g, lake.state, true, { member: "m1", cred: "another" }).out, "This device's passkey isn't yours there. Open it and tap “This is me”.");
  const ben = await lake.addMember("Ben");
  await lake.append(await lake.signPasskey(lake.next("m1", "remove_member", { member: ben.id }), lake.admin.passkey));
  assert.equal(placeOf(g, lake.state, true, { member: ben.id, cred: ben.passkey.cred }).out, "You're not in it any more.");
});

test("a closed tab takes nothing more; an archived group still does, and stays archived", async () => {
  const tab = await makeGroup({ name: "Ana and Dana", tab: "Dana", session: false });
  const dana = await tab.join("m2", tab.tabInvite!);
  await tab.add({ id: "m2", passkey: dana.passkey }, "close", {});
  assert.equal(placeOf({ group: tab.state.group, name: "Dana", tab: true }, tab.state, true, anaIn(tab)).out, "Closed: nothing more can be added.");
  const trip = await makeGroup({ name: "Trip" });
  await trip.assumption(trip.admin, { text: "Archived: the trip is over", archive: "on" });
  const p = placeOf({ group: trip.state.group, name: "Trip", tab: false }, trip.state, true, anaIn(trip));
  assert.deepEqual([p.out, p.archived], [null, true]);
  assert.equal(pickLine(picksFor([p], [revolut], [[]], new Map())[0]!), "No ways there yet. It stays archived.");
});

const place = (name: string, ways: PayWay[], o: Partial<Place> = {}): Place => ({ group: name, name, tab: false, out: null, ways, at: ways.length ? "2026-12-01T09:00:00Z" : "", archived: false, others: [], last: "", ...o });

test("what is ticked: none yet and the earlier list are; other ways are not until replaced; the same list is nothing to do", () => {
  const places = [
    place("Lake weekend", [iban], { at: "2026-12-01T10:00:00Z" }),
    place("Flat", [revolut], { at: "2026-12-10T10:00:00Z" }),
    place("Dana", [], { tab: true }),
    place("Old trip", [revolut], { out: "Closed: nothing more can be added.", at: "2026-12-19T10:00:00Z" }),
  ];
  const start = startWays(places);
  assert.deepEqual(start, [revolut], "the form starts from the list set most recently where it can be saved (not the closed one)");
  // the list as it started: Flat has it, Dana has none, Lake weekend has others
  // nothing set anywhere yet, nothing in the form: nothing to sign anywhere
  const bare = picksFor([place("Flat", []), place("Dana", [], { tab: true })], [], [[]], new Map());
  assert.deepEqual(bare.map((p) => [p.kind, p.can, p.ticked, pickLine(p)]), [["none", false, false, "No ways there yet."], ["none", false, false, "No ways there yet."]]);
  assert.equal(saveLine(bare, []), "");
  let picks = picksFor(places, start, [start], new Map());
  assert.deepEqual(picks.map((p) => [p.place.name, p.kind, p.can, p.ticked]), [["Lake weekend", "other", true, false], ["Flat", "same", false, false], ["Dana", "none", true, true], ["Old trip", "out", false, false]]);
  assert.deepEqual(picks.map(pickLine), ["Lake weekend has others now: IBAN ending 3000.", "Has these already.", "No ways there yet.", "Closed: nothing more can be added."], "what Replace overwrites is said before it");
  assert.equal(saveLine(picks, start), "Saves to 1 tab: your phone asks for your passkey at most once.");
  // an IBAN added: Flat's list is the earlier one now (ticked); "replace" ticks Lake weekend
  const draft = [revolut, iban];
  const by = (on: boolean, p: Place) => ({ on, ways: p.ways });
  picks = picksFor(places, draft, [start], new Map([["Lake weekend", by(true, places[0]!)]]));
  assert.deepEqual(picks.map((p) => [p.kind, p.ticked]), [["other", true], ["before", true], ["none", true], ["out", false]]);
  assert.equal(pickLine(picks[1]!), "Has your earlier ones.");
  assert.equal(saveLine(picks, draft), "Saves to 2 groups and 1 tab: your phone asks for your passkey up to 3 times, once for each.", "up to: one may turn out to have it, or to have moved on");
  // Replace was for the ways Lake weekend had then: changed since (on another device), it asks again
  const moved = [place("Lake weekend", [revolut, iban], { at: "2026-12-11T10:00:00Z" }), ...places.slice(1)];
  assert.deepEqual(picksFor(moved, [iban], [start], new Map([["Lake weekend", by(true, places[0]!)]])).map((p) => [p.kind, p.ticked])[0], ["other", false]);
  // ...even when its new ways are one of her own lists, or none at all: a box ticked by hand needs ticking again
  const back = [place("Lake weekend", [revolut], { at: "2026-12-11T10:00:00Z" }), place("Flat", [], { at: "2026-12-11T10:00:00Z" })];
  const hand = new Map([["Lake weekend", by(true, places[0]!)], ["Flat", by(true, places[1]!)]]);
  assert.deepEqual(picksFor(back, [iban, revolut], [start, []], hand).map((p) => [p.kind, p.ticked]), [["before", false], ["other", false]]);
  assert.deepEqual(picksFor(back, [iban, revolut], [start, []], new Map()).map((p) => p.ticked), [true, false], "no box ticked by hand: her own list is ticked; the emptied one isn't, though she saved an empty list once");
  // unticked by hand stays unticked, whatever happens there since; a closed one can't be ticked
  picks = picksFor(places, draft, [start], new Map([["Flat", by(false, places[1]!)], ["Old trip", by(true, places[3]!)]]));
  assert.deepEqual(picks.map((p) => p.ticked), [false, false, true, false]);
  assert.deepEqual(picksFor([place("Flat", [iban], { at: "2026-12-12T10:00:00Z" })], [revolut], [[iban]], new Map([["Flat", by(false, places[1]!)]])).map((p) => p.ticked), [false]);
  assert.equal(saveLine(picksFor(places, start, [start], new Map([["Dana", by(false, places[2]!)]])), start), "", "nothing ticked: nothing said");
  assert.equal(pickLine({ place: place("Dana", [iban, revolut], { tab: true }), kind: "other", can: true, ticked: false }), "Your tab with Dana has others now: IBAN ending 3000, Revolut @anaana.");
  // the list emptied: where it goes is cleared, and the line says so
  const clear = picksFor(places, [], [start], new Map());
  assert.deepEqual(clear.map((p) => [p.kind, p.ticked]), [["other", false], ["before", true], ["none", false], ["out", false]]);
  assert.equal(saveLine(clear, []), "Clears your ways in 1 group: your phone asks for your passkey at most once.");
  // a save that reached Flat but not Dana: both lists are hers, so a new one ticks both again (no Replace needed)
  const saved = [place("Flat", [revolut, iban]), place("Dana", [revolut], { tab: true }), place("Lake weekend", [iban])];
  const again = picksFor(saved, [iban], [start, [revolut, iban]], new Map());
  assert.deepEqual(again.map((p) => [p.kind, p.ticked]), [["before", true], ["before", true], ["same", false]]);
});

test("a list cleared on purpose counts: the form starts from it when it is the latest, and it isn't filled again unasked", () => {
  const places = [
    place("Lake weekend", [iban], { at: "2026-12-01T10:00:00Z" }),
    place("Flat", [], { at: "2026-12-10T10:00:00Z" }),
    place("Dana", [], { tab: true }),
  ];
  assert.deepEqual(startWays(places), [], "Flat was emptied last: the form starts empty, not from Lake weekend's older list");
  // emptied, then Lake weekend set later: the form starts from it; Flat (emptied by hand) isn't ticked, Dana (never set) is
  places[0] = place("Lake weekend", [iban], { at: "2026-12-12T10:00:00Z" });
  const start = startWays(places);
  assert.deepEqual(start, [iban]);
  const picks = picksFor(places, [iban, revolut], [start], new Map());
  assert.deepEqual(picks.map((p) => [p.kind, p.ticked]), [["before", true], ["other", false], ["none", true]]);
  assert.equal(pickLine(picks[1]!), "Flat has none now: you cleared them there.");
  assert.equal(pickLine(picksFor([places[1]!], [], [[]], new Map())[0]!), "None there now.");
});

test("an emptied list is never one of her own for ticking: a way added to a form that started empty leaves the places she cleared unticked", () => {
  const places = [
    place("Lake weekend", [iban], { at: "2026-12-01T10:00:00Z" }),
    place("Flat", [], { at: "2026-12-10T10:00:00Z" }),
    place("Dana", [], { tab: true }),
  ];
  const start = startWays(places);
  assert.deepEqual(start, [], "Flat was emptied last: the form starts empty");
  // a way added: Flat (cleared on purpose) isn't ticked, Dana (never set) is, Lake weekend (other ways) isn't
  const picks = picksFor(places, [revolut], [start], new Map());
  assert.deepEqual(picks.map((p) => [p.place.name, p.kind, p.ticked]), [["Lake weekend", "other", false], ["Flat", "other", false], ["Dana", "none", true]]);
  assert.equal(pickLine(picks[1]!), "Flat has none now: you cleared them there.");
  // an empty list saved from the form since (cleared everywhere), then a way added: the cleared places stay unticked
  assert.deepEqual(picksFor(places, [revolut], [[iban], []], new Map()).map((p) => [p.kind, p.ticked]), [["before", true], ["other", false], ["none", true]]);
  // ticked by hand, it is saved there
  assert.deepEqual(picksFor(places, [revolut], [start], new Map([["Flat", { on: true, ways: [] }]])).map((p) => p.ticked), [false, true, true]);
});

test("two of the same name are told apart: who else is in a group, else when its last entry was", () => {
  const a = place("Flat", [], { others: ["Ben", "Cy"], last: "2026-12-06T12:00:00Z" });
  const b = place("Flat", [], { group: "Flat 2", others: ["Dana", "Eli", "Ben", "Cy"] });
  const c = place("Lake weekend", [], { others: ["Ben"] });
  const d = place("Trip", [], { others: ["Ben"], last: "2026-11-02T12:00:00Z" });
  const e = place("Trip", [], { group: "Trip 2", others: ["Ben"], last: "2026-12-19T12:00:00Z" });
  const t = place("Dana", [], { tab: true, others: ["Dana"], last: "2026-12-01T12:00:00Z" });
  const u = place("Dana", [], { group: "old", tab: true, others: ["Dana"], last: "2026-10-30T12:00:00Z" });
  const g = place("Dana", [], { group: "a group", others: ["Ben"] });
  const all = [a, b, c, d, e, t, u, g];
  assert.deepEqual(all.map((p) => alsoNamed(p, all)), [
    "with Ben, Cy",
    "with Dana, Eli, Ben and 1 more",
    "",
    "with Ben · last entry 2 Nov",
    "with Ben · last entry 19 Dec",
    "last entry 1 Dec",
    "last entry 30 Oct",
    "",
  ]);
});

test("a write whose answer was lost: saved only when its own entry is in the record", () => {
  const sent = { seq: 3, hash: "h3-mine" };
  assert.equal(settleUnsure(sent, ["h1", "h2", "h3-mine", "h4"], [revolut], [revolut]), "saved");
  assert.equal(settleUnsure(sent, ["h1", "h2", "h3-other", "h4"], [revolut], [revolut]), "has", "the same ways, from another entry: maybe another device");
  assert.equal(settleUnsure(sent, ["h1", "h2"], [revolut], [revolut]), "has", "not that far yet, the ways there: not from this one");
  assert.equal(settleUnsure(sent, ["h1", "h2", "h3-other"], [iban], [revolut]), "failed", "neither: it didn't get in");
});

test("once saved: each outcome counted or named, never one for another", () => {
  const at = (name: string, tab = false) => place(name, [], { tab });
  assert.deepEqual(doneLine([{ place: at("Flat"), outcome: "saved" }, { place: at("Cy", true), outcome: "saved" }]), { ok: true, text: "Saved in all 2." });
  assert.deepEqual(doneLine([{ place: at("Flat"), outcome: "saved" }]), { ok: true, text: "Saved there." });
  assert.deepEqual(doneLine([{ place: at("Flat"), outcome: "saved" }, { place: at("Cy", true), outcome: "same" }]), { ok: true, text: "Saved in 1. Had them already: your tab with Cy." });
  assert.deepEqual(
    doneLine([
      { place: at("Flat"), outcome: "failed" },
      { place: at("Lake weekend"), outcome: "saved" },
      { place: at("Trip"), outcome: "unsure" },
      { place: at("Cy", true), outcome: "skipped" },
      { place: at("Dana", true), outcome: "skipped" },
    ]),
    { ok: false, text: "Saved in 1. Not confirmed: Trip. Not saved: Flat. Not asked: your tab with Cy, your tab with Dana. Why is said beside each." },
  );
  assert.deepEqual(doneLine([{ place: at("Flat"), outcome: "saved" }, { place: at("Trip"), outcome: "has" }]), { ok: true, text: "Saved in 1. Has them now, maybe from another device: Trip." }, "never counted as saved");
});

test("the same list means the same ways in the same order, as the record compares them", () => {
  assert.ok(sameWays([revolut, iban], [{ ...revolut }, { ...iban }]));
  assert.ok(!sameWays([revolut, iban], [iban, revolut]), "another order is another list to the record");
  assert.ok(!sameWays([revolut], []));
  assert.deepEqual(startWays([place("A", []), place("B", [], { out: "x" })]), [], "nothing set anywhere: the form starts empty");
});
