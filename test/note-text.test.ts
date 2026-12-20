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
