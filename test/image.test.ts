// The image copies web files one by one (Dockerfile). Every file the server serves from web/ must be on that list:
// notify.css once was not, so the live page had no card styles and phones' service workers never installed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the Docker image ships every web file the server serves", () => {
  const docker = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  const http = readFileSync(new URL("../src/server/http.ts", import.meta.url), "utf8");
  const served = new Set<string>(["index.html"]);
  for (const m of http.matchAll(/serve(?:File|Built)\((?:request, )?"([^"]+)"/g)) served.add(m[1]!);
  for (const m of http.matchAll(/\{ file: "([^"]+)"/g)) served.add(m[1]!);
  for (const m of http.matchAll(/const BUILT = \[([^\]]+)\]/g)) for (const f of m[1]!.matchAll(/"([^"]+)"/g)) served.add(f[1]!);
  assert.ok(served.has("notify.css") && served.has("sw.js") && served.has("dist/app.js"), [...served].join(", "));
  for (const f of served) {
    const shipped = f.startsWith("dist/") ? /COPY --from=build \/app\/web\/dist \.\/web\/dist/.test(docker) : docker.includes(`/app/web/${f} `) || docker.includes(`/app/web/${f}\n`);
    assert.ok(shipped, `web/${f} is served but not copied into the image (Dockerfile)`);
  }
});
