import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutChatQuote as w } from "../src/core/note-text.ts";

test("a leading quote of the chat is dropped, the facts after it stay", () => {
  assert.equal(w('His words: "I paid this one; just the yogurt, and almonds." then "Ben paid. Split the bag". Paid by card.'), "Paid by card.");
  assert.equal(w('His words: "Log this" (photo of the bill), then "I also had water". Split by who had what; 10% tip in proportion.'), "Split by who had what; 10% tip in proportion.");
  assert.equal(w("Ana's words: “log it”. Assumed 5 days."), "Assumed 5 days.");
  assert.equal(w('Their words: "log it"'), "");
});

test("any other note is left exactly as it is", () => {
  for (const n of ["Paid by card.", 'The sign said "no refunds". Ben kept the receipt.', "Key words: cheap, close", "His words were kind", 'Split as "two rooms"']) assert.equal(w(n), n);
});

test("the pattern reads exactly what its first version read", () => {
  const Q = `(?:"[^"]*"|“[^”]*”)`;
  const ASIDE = "(?:\\s*\\([^)]*\\))?";
  const first = new RegExp(`^\\s*(?:(?:his|her|their|my|the person's|[\\p{L}\\p{N}_-]+['’]s)\\s+(?:own\\s+|exact\\s+)?words|verbatim)\\s*:\\s*${Q}${ASIDE}(?:\\s*[,;.]?\\s*(?:and\\s+)?(?:then|and|later)?:?\\s*${Q}${ASIDE})*\\s*[.,;·]*\\s*`, "iu");
  const bits = [" ", "  ", '"a"', '"', "“b”", "“", "(x)", "(", ",", ";", ".", "·", ":", "and", "and ", "then", "later", "Then: ", "Split", "\n"];
  let s = 7; // a fixed sequence: a failure can be run again
  const next = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  let dropped = 0;
  for (let i = 0; i < 20_000; i++) {
    const tail = Array.from({ length: 1 + Math.floor(next() * 9) }, () => bits[Math.floor(next() * bits.length)]).join("");
    const note = `His words: "log it"${tail}`;
    const want = note.replace(first, "");
    assert.equal(w(note), want, JSON.stringify(note));
    if (want !== tail) dropped++;
  }
  assert.ok(dropped > 5_000, "the cases reach past the first quote");
});

test("a long note of spaces is read as fast as any other", () => {
  const gap = " ".repeat(490);
  const notes = [`His words: "a"${gap}${gap}x`, `His words: "a"${gap}and${gap}x`, `His words: "a"${gap}(${gap}x`, `His words:${gap}${gap}"a`, `${gap}${gap}x`];
  const t = performance.now();
  for (let i = 0; i < 20; i++) for (const n of notes) w(n);
  const ms = performance.now() - t;
  assert.ok(ms < 1_000, `100 reads took ${Math.round(ms)} ms`); // the first version: about 190 ms for one
});
