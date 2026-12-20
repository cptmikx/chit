// The start-group page's pure parts (web/group-start-view.ts) and its route (web/links.ts): the people checked as the
// fold will check them, the words each person is sent, the tag that finds a group made from the same link. Fixture
// people: Ana, Ben, Cy, Dana, Eli.
import { test } from "node:test";
import assert from "node:assert/strict";
import { allText, andText, checkPeople, cleanName, oneText, sharedPkh, startTag } from "../web/group-start-view.ts";
import { joinUrl, namedJoinUrl, parseRoute, START_GROUP_PEOPLE } from "../web/links.ts";
import { MAX_GENESIS_INVITES } from "../src/core/chain.ts";

const KEY = "A".repeat(43);

test("the route: /new#name=…&with=…&link=… is a start-group page; a create key or a code stays what it was", () => {
  assert.deepEqual(parseRoute("/new", `#name=Rio%20Carnival&with=Ben&with=Cy&with=Dana&with=Eli&link=${KEY}`), {
    kind: "startGroup",
    name: "Rio Carnival",
    with: ["Ben", "Cy", "Dana", "Eli"],
    link: KEY,
  });
  // no link (opened by hand), extra spaces, a repeated name, an empty one: tidied, once each
  assert.deepEqual(parseRoute("/new", "#name=%20Rio%20%20Carnival%20&with=Ben&with=&with=ben&with=Cy%20%20D"), { kind: "startGroup", name: "Rio Carnival", with: ["Ben", "Cy D"] });
  // a link that is not a public key is left out, never guessed
  assert.equal("link" in parseRoute("/new", "#name=Trip&with=Ben&link=short"), false);
  // a name of 200 characters is cut to 80, and at most START_GROUP_PEOPLE people come through
  const long = parseRoute("/new", `#name=${"x".repeat(200)}&${Array.from({ length: 60 }, (_, i) => `with=P${i}`).join("&")}`);
  assert.equal(long.kind, "startGroup");
  if (long.kind === "startGroup") {
    assert.equal(long.name.length, 80);
    assert.equal(long.with.length, START_GROUP_PEOPLE);
  }
  assert.equal(START_GROUP_PEOPLE, MAX_GENESIS_INVITES, "the page takes what the fold takes");
  // what /new always was
  assert.deepEqual(parseRoute("/new", "#code=abcdefghijklmnopqrstuvwxyz012345"), { kind: "new", createKey: "code=abcdefghijklmnopqrstuvwxyz012345" });
  assert.deepEqual(parseRoute("/new", "#0123456789abcdef0123456789abcdef"), { kind: "new", createKey: "0123456789abcdef0123456789abcdef" });
  assert.deepEqual(parseRoute("/new", ""), { kind: "new", createKey: "" });
});

test("the people: empty rows left out, names tidied; the person themselves, a name twice, a member number or a hidden character are said, with the row", () => {
  assert.deepEqual(checkPeople(["Ben", " Cy ", "", "Dana  Ló", "Eli"], "Ana"), { names: ["Ben", "Cy", "Dana Ló", "Eli"] });
  assert.deepEqual(checkPeople([], "Ana"), { names: [] }, "nobody yet is fine: the group starts with the person alone");
  const self = checkPeople(["Ben", "ana"], "Ana");
  assert.ok("error" in self && self.row === 1 && /ana is you: you're in it already/.test(self.error), JSON.stringify(self));
  const twice = checkPeople(["Ben", "Cy", "BEN"], "Ana");
  assert.ok("error" in twice && twice.row === 2 && /BEN is there twice/.test(twice.error), JSON.stringify(twice));
  const id = checkPeople(["m3"], "Ana");
  assert.ok("error" in id && /looks like a member number/.test(id.error));
  const hidden = checkPeople(["Ben", "Cy\u200b"], "Ana");
  assert.ok("error" in hidden && hidden.row === 1, JSON.stringify(hidden));
  const many = checkPeople(Array.from({ length: MAX_GENESIS_INVITES + 1 }, (_, i) => `Guest ${i}`), "Ana");
  assert.ok("error" in many && /At most 50 people at once/.test(many.error));
  assert.equal(cleanName("  Dana \n Ló "), "Dana Ló");
});

test("the words sent: one person's, and everyone's at once with each name on its own line", () => {
  assert.equal(oneText("Rio Carnival", "Ben"), "Join Rio Carnival on Chit, as Ben");
  assert.equal(
    allText("Rio Carnival", [
      { name: "Ben", url: "https://chit.example/join/g#v.m2.s2" },
      { name: "Cy", url: "https://chit.example/join/g#v.m3.s3" },
    ]),
    "Rio Carnival on Chit. Your own link to join (it works once, for you only):\nBen: https://chit.example/join/g#v.m2.s2\nCy: https://chit.example/join/g#v.m3.s3",
  );
});

test("the tag of a start link: the same link the same tag (any letter case), any other name, person or link another", () => {
  const a = startTag("Rio Carnival", ["Ben", "Cy"], KEY);
  assert.equal(startTag("rio carnival", ["ben", "CY"], KEY), a);
  assert.notEqual(startTag("Rio Carnival", ["Ben", "Cy", "Dana"], KEY), a);
  assert.notEqual(startTag("Rio Carnival", ["Ben"], KEY), a);
  assert.notEqual(startTag("Rio", ["Ben", "Cy"], KEY), a);
  assert.notEqual(startTag("Rio Carnival", ["Ben", "Cy"], undefined), a);
  assert.match(a, /^s[0-9a-z]+$/);
  assert.equal(a.includes(KEY), false, "not the link itself");
});

test("added by passkey: one passkey under a name adds them, two (or none) give a link; the seedless join route", () => {
  const shared = new Map([
    ["ben", new Set(["pkhBen"])],
    ["cy", new Set(["pkhCy1", "pkhCy2"])],
  ]);
  assert.equal(sharedPkh(shared, "BEN"), "pkhBen");
  assert.equal(sharedPkh(shared, "Cy"), null, "two people called Cy: a link, never a guess");
  assert.equal(sharedPkh(shared, "Dana"), null);
  assert.deepEqual([andText([]), andText(["Ben"]), andText(["Ben", "Cy"]), andText(["Ben", "Cy", "Dana"])], ["", "Ben", "Ben and Cy", "Ben, Cy and Dana"]);
  const g = "AAAAAAAAAAAAAAAAAAAAAA";
  // no view key and no seed in it: the view key comes only with the join
  const named = namedJoinUrl("https://chit.example", g, "m2");
  assert.equal(named, `https://chit.example/join/${g}#m2&added`);
  const u = new URL(named);
  assert.deepEqual(parseRoute(u.pathname, u.hash), { kind: "joinNamed", group: g, member: "m2" });
  // the usual join link stays what it was; a damaged one stays damaged
  const usual = new URL(joinUrl("https://chit.example", g, "viewkey_123", "m2", "seed"));
  assert.equal(parseRoute(usual.pathname, usual.hash).kind, "join");
  assert.equal(parseRoute(u.pathname, "#x2&added").kind, "broken");
  assert.equal(parseRoute(u.pathname, "#viewkey_123.m2&added").kind, "broken");
  // a join link cut short (no seed, no mark) is still a broken link, never this
  assert.equal(parseRoute(u.pathname, "#viewkey_123.m2").kind, "broken");
});
