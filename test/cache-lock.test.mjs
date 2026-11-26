// The disk tier is shared by separate processes (omp's in-process server and the
// opencode service). The index lock is the only thing serializing their
// read-modify-write cycles, so its two failure modes matter: it must not be
// held forever by a crashed writer, and it must not leak on success.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "freepi-plugin-lock-"));
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = join(home, "data");

const { ResponseCache } = await import("../src/cache.ts");

function ok(body) {
  return {
    status: 200,
    ctype: "application/json",
    upstream: new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    cacheable: true,
  };
}

test("a stale lock left by a crashed writer is broken, not awaited forever", async () => {
  const dir = join(home, "stale-lock");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "index.lock");
  writeFileSync(lock, "999999");
  // Older than the 5 s staleness window, measured on the wall clock: an injected
  // fake `now` must not fool the check into thinking the lock is fresh.
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);

  const cache = new ResponseCache({ enabled: true, ttlMs: 600_000, maxEntries: 10, maxBytes: 1 << 20, dir });
  const key = cache.key('{"model":"m","messages":[]}');
  const started = Date.now();
  await (await cache.run(key, async () => ok('{"ok":1}'))).done;
  assert.ok(Date.now() - started < 4_000, "the stale lock was waited on instead of broken");
  assert.deepEqual((await readdir(dir)).filter((f) => f === "index.lock"), [], "the lock leaked");
});

test("a freeze on the wall clock does not make a live lock look stale", async () => {
  const dir = join(home, "frozen-clock");
  mkdirSync(dir, { recursive: true });
  // Frozen injected time is a test seam, not evidence about real elapsed time.
  const frozen = () => 1_000;
  const lock = join(dir, "index.lock");
  writeFileSync(lock, "1");

  const cache = new ResponseCache({ enabled: true, ttlMs: 600_000, maxEntries: 10, maxBytes: 1 << 20, dir, now: frozen });
  const key = cache.key('{"model":"m","messages":[]}');
  const started = Date.now();
  await (await cache.run(key, async () => ok('{"ok":1}'))).done;
  // The lock belongs to nobody (pid 1), but it is brand new on the wall clock:
  // waiting the bounded window out and then writing anyway is correct; deleting
  // another writer's fresh lock is not.
  assert.ok(Date.now() - started < 15_000, "the lock wait was unbounded");
  assert.equal(cache.stats().entries, 1);
});

test("an evicted entry's body is unlinked by the index write, not by eviction", async () => {
  const dir = join(home, "evict-body");
  const cache = new ResponseCache({ enabled: true, ttlMs: 600_000, maxEntries: 2, maxBytes: 1 << 20, dir });
  const keyOf = (n) => cache.key(`{"model":"m","messages":[{"role":"user","content":"${n}"}]}`);
  for (const n of ["a", "b", "c"]) await (await cache.run(keyOf(n), async () => ok(`{"n":"${n}"}`))).done;

  const files = (await readdir(dir)).filter((f) => f.endsWith(".bin"));
  // Three stored, cap is two: one body must be gone, and only because the index
  // no longer references it. Leaving it would grow the disk tier forever.
  assert.equal(files.length, 2, `bodies on disk: ${files.join(", ")}`);
  const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
  assert.equal(Object.keys(index.entries).length, 2);
  assert.deepEqual(files.map((f) => f.slice(0, -4)).sort(), Object.keys(index.entries).sort());
});

test("two identical concurrent stores both leave a readable body", async () => {
  const dir = join(home, "same-key-twice");
  const cache = new ResponseCache({ enabled: true, ttlMs: 600_000, maxEntries: 10, maxBytes: 1 << 20, dir });
  const key = cache.key('{"model":"m","messages":[{"role":"user","content":"dup"}]}');
  const a = cache.run(key, async () => ok('{"n":1}'));
  const b = cache.run(key, async () => ok('{"n":2}'));
  await Promise.all([(await a).done, (await b).done]);
  // The temp file name is unique per write, so the second rename cannot fail on
  // the first one's leftover and leave the entry pointing at nothing.
  const files = await readdir(dir);
  assert.deepEqual(files.filter((f) => f.endsWith(".tmp")), [], "temp files leaked");
  const fresh = new ResponseCache({ enabled: true, ttlMs: 600_000, maxEntries: 10, maxBytes: 1 << 20, dir });
  const hit = await fresh.run(key, async () => ok('{"n":3}'));
  assert.equal(hit.hit, true);
  assert.match(new TextDecoder().decode(hit.payload.body), /^\{"n":[12]\}$/);
});
