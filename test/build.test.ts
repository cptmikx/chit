// The lenient readers in src/server/build.ts that need no server: relative days.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDay } from "../src/server/build.ts";

test("parseDay: relative days and weekdays, in English, Slovak and Spanish", () => {
  const today = "2026-12-09"; // a Wednesday
  assert.equal(new Date(`${today}T00:00:00Z`).getUTCDay(), 3);
  const cases: Array<[string, string]> = [
    ["today", "2026-12-09"],
    ["dnes", "2026-12-09"],
    ["hoy", "2026-12-09"],
    ["yesterday", "2026-12-08"],
    ["Yesterday", "2026-12-08"],
    ["last night", "2026-12-08"],
    ["včera", "2026-12-08"],
    ["vcera", "2026-12-08"],
    ["ayer", "2026-12-08"],
    ["anoche", "2026-12-08"],
    ["predvčerom", "2026-12-07"],
    ["anteayer", "2026-12-07"],
    ["tomorrow", "2026-12-10"],
    // a weekday: the most recent such day, today included
    ["Wednesday", "2026-12-09"],
    ["Tuesday", "2026-12-08"],
    ["Friday", "2026-12-04"],
    ["fri", "2026-12-04"],
    ["on Monday", "2026-12-07"],
    ["Thursday", "2026-12-03"],
    ["piatok", "2026-12-04"],
    ["v piatok", "2026-12-04"],
    ["štvrtok", "2026-12-03"],
    ["nedeľa", "2026-12-06"],
    ["viernes", "2026-12-04"],
    ["el sábado", "2026-12-05"],
    ["miércoles", "2026-12-09"],
    // the absolute forms read as before
    ["2026-12-05", "2026-12-05"],
    ["Dec 5", "2026-12-05"],
    ["5.12.2026", "2026-12-05"],
  ];
  for (const [raw, want] of cases) assert.equal(parseDay(raw, today), want, raw);
  // an end date: the first such day on or after the start
  assert.equal(parseDay("Sunday", today, "2026-12-04"), "2026-12-06");
  assert.equal(parseDay("Friday", today, "2026-12-04"), "2026-12-04");
  // still unreadable: unknown words, day/month order unknown, "last friday" (ambiguous), "mañana" (tomorrow or morning)
  for (const raw of ["someday", "05/12/2026", "last friday", "mañana"]) assert.equal(parseDay(raw, today), undefined, raw);
});
