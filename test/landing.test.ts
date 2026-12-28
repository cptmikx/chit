// The public landing page's one request (pitch/index.html): a visit counted on our own server (STATS_LANDING,
// src/server/usage.ts), and nothing sent from a copy of the page anywhere else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

test("the landing page counts a visit only on its own address, without cookies or a referrer, and never waits for it", () => {
  const html = readFileSync(fileURLToPath(new URL("../pitch/index.html", import.meta.url)), "utf8");
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).find((s) => s.includes("/api/landing"))!;
  const run = (origin: string, fetch?: (...a: unknown[]) => Promise<unknown>) =>
    new Function("location", "window", "fetch", script)({ origin }, { fetch }, fetch);
  const calls: any[][] = [];
  const down = (...a: unknown[]) => (calls.push(a), Promise.reject(new Error("server down")));
  run("https://someone-else.github.io", down);
  run("null", down);
  run("https://cptmikx.github.io"); // a browser without fetch
  assert.equal(calls.length, 0);
  run("https://cptmikx.github.io", down); // an unhandled rejection here would fail this test
  assert.equal(calls.length, 1);
  const [url, init] = calls[0]!;
  assert.match(url, /^https:\/\/[a-z0-9.-]+\/api\/landing$/);
  assert.deepEqual(init, { method: "POST", credentials: "omit", referrerPolicy: "no-referrer", keepalive: true });
});
