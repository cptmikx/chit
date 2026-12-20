// "Ways to pay me" for all groups at once (web/pay-all.ts): which of a person's groups and tabs can take the list from
// this device, which are ticked, and whether a group has other ways now. Records are real, signed and folded.
// Fixture people: Ana (m1), Ben (m2), Dana (a tab's m2).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PayWay } from "../src/core/types.ts";
import { picksFor, placeOf, pickLine, saveLine, sameWays, startWays, type Place } from "../web/pay-all.ts";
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
  assert.equal(placeOf(g, null, false, null).out, "Couldn't be looked at just now. Try again online.");
  assert.equal(placeOf(g, lake.state, false, anaIn(lake)).out, "Its record didn't check out on this phone. Open it to see why.");
  assert.equal(placeOf(g, lake.state, true, null).out, "This device doesn't know you there. Open it and tap “This is me”.");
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
  assert.equal(pickLine(picksFor([p], [revolut], [], new Map())[0]!), "No ways there yet. It stays archived.");
});

const place = (name: string, ways: PayWay[], o: Partial<Place> = {}): Place => ({ group: name, name, tab: false, out: null, ways, at: "", archived: false, ...o });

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
  const bare = picksFor([place("Flat", []), place("Dana", [], { tab: true })], [], [], new Map());
  assert.deepEqual(bare.map((p) => [p.kind, p.can, p.ticked, pickLine(p)]), [["none", false, false, "No ways there yet."], ["none", false, false, "No ways there yet."]]);
  assert.equal(saveLine(bare), "");
  let picks = picksFor(places, start, start, new Map());
  assert.deepEqual(picks.map((p) => [p.place.name, p.kind, p.can, p.ticked]), [["Lake weekend", "other", true, false], ["Flat", "same", false, false], ["Dana", "none", true, true], ["Old trip", "out", false, false]]);
  assert.deepEqual(picks.map(pickLine), ["Lake weekend has others now.", "Has these already.", "No ways there yet.", "Closed: nothing more can be added."]);
  assert.equal(saveLine(picks), "Saves to 1 tab: your phone asks for your passkey once, one for each.");
  // an IBAN added: Flat's list is the earlier one now (ticked); "replace" ticks Lake weekend
  const draft = [revolut, iban];
  picks = picksFor(places, draft, start, new Map([["Lake weekend", true]]));
  assert.deepEqual(picks.map((p) => [p.kind, p.ticked]), [["other", true], ["before", true], ["none", true], ["out", false]]);
  assert.equal(pickLine(picks[1]!), "Has your earlier ones.");
  assert.equal(saveLine(picks), "Saves to 2 groups and 1 tab: your phone asks for your passkey 3 times, one for each.");
  // unticked by hand stays unticked; a closed one can't be ticked
  picks = picksFor(places, draft, start, new Map([["Flat", false], ["Old trip", true]]));
  assert.deepEqual(picks.map((p) => p.ticked), [false, false, true, false]);
  assert.equal(saveLine(picksFor(places, start, start, new Map([["Dana", false]]))), "", "nothing ticked: nothing said");
  assert.equal(pickLine({ place: place("Dana", [iban], { tab: true }), kind: "other", can: true, ticked: false }), "Your tab with Dana has others now.");
});

test("the same list means the same ways in the same order, as the record compares them", () => {
  assert.ok(sameWays([revolut, iban], [{ ...revolut }, { ...iban }]));
  assert.ok(!sameWays([revolut, iban], [iban, revolut]), "another order is another list to the record");
  assert.ok(!sameWays([revolut], []));
  assert.deepEqual(startWays([place("A", []), place("B", [], { out: "x" })]), [], "nothing set anywhere: the form starts empty");
});
