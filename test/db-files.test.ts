// The server's SQLite files stay its own user's: the record holds every group's read key. A folder the server makes is
// 0700; a folder that is there already (a mounted volume) keeps its mode; the files, -wal and -shm included, are 0600.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/server/store.ts";
import { TickSync, ticksDbPath } from "../src/server/ticks.ts";

const mode = (p: string): string => (statSync(p).mode & 0o777).toString(8);
const unix = process.platform !== "win32";

test("a fresh DB_PATH: the folders made are 0700, the record and its -wal and -shm files 0600, the ticks file too", { skip: !unix }, () => {
  const root = mkdtempSync(join(tmpdir(), "chit-files-"));
  try {
    const path = join(root, "data", "chit.sqlite");
    const store = Store.open(path);
    const ticks = new TickSync({ path: ticksDbPath(path), state: async () => ({}) as never, publicOrigin: "http://localhost:8080" });
    try {
      assert.equal(mode(join(root, "data")), "700");
      for (const file of [path, `${path}-wal`, `${path}-shm`, ticksDbPath(path)]) {
        assert.ok(existsSync(file), file);
        assert.equal(mode(file), "600", file);
      }
    } finally {
      ticks.close();
      store.close();
    }
    // made a level deeper: every folder made on the way is 0700
    const deep = join(root, "a", "b", "chit.sqlite");
    Store.open(deep).close();
    assert.deepEqual([mode(join(root, "a")), mode(join(root, "a", "b")), mode(deep)], ["700", "700", "600"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a folder already there keeps its mode; a record an older start left readable is narrowed to 0600", { skip: !unix }, () => {
  const root = mkdtempSync(join(tmpdir(), "chit-files-"));
  try {
    const volume = join(root, "volume");
    mkdirSync(volume);
    chmodSync(volume, 0o755);
    const path = join(volume, "chit.sqlite");
    new DatabaseSync(path).close();
    chmodSync(path, 0o644);
    const store = Store.open(path);
    try {
      assert.equal(mode(volume), "755");
      for (const file of [path, `${path}-wal`, `${path}-shm`]) assert.equal(mode(file), "600", file);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
