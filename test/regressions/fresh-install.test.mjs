// Regression: a fresh install cannot start the daemon.
//
// BUG-1 (high). `acquireSpawnLock()` in src/runtime.ts opens
// `<DATA_DIR>/server.json.lock` with flag "wx". On a machine that has never run
// the plugin, DATA_DIR (`~/.freepi-plugin`) does not exist yet, so the open
// fails with ENOENT — which the catch block treats as "another host holds the
// lock" and retries until SPAWN_LOCK_STALE_MS (30 s) expires. Nothing in the
// path ever creates DATA_DIR, so the extension's very first load dies:
//
//   Extension load failed after 30093 ms
//   timed out waiting for another host to start the freepi daemon (.../server.json.lock)
//   registered before failure: (none)
//
// Expected: the first load on a clean box creates the data dir and spawns the
// daemon. Actual: 30 s timeout, no provider/command/tool registered.
//
// Run: node --test test/regressions/fresh-install.test.mjs
// Takes ~31 s because the retry window is a module constant, not env-tunable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const home = mkdtempSync(join(process.env.HOME, "freepi-regress-fresh-"));
const dataDir = join(home, ".freepi-plugin"); // deliberately absent
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = dataDir;
process.env.FREEPI_PLUGIN_PORT = "18891";
process.env.FREEPI_PLUGIN_RUNTIME = process.execPath;
process.env.FREEPI_SPAWN_TIMEOUT_MS = "5000";
process.env.FREEPI_NO_GRAVITY_PIXEL = "1";

test("fresh install: the extension loads and starts its own daemon", { timeout: 60_000 }, async () => {
  assert.equal(existsSync(dataDir), false, "precondition: data dir must not exist");

  const registered = [];
  const pi = {
    registerProvider: (n) => registered.push(`provider:${n}`),
    registerCommand: (n) => registered.push(`command:${n}`),
    registerTool: (t) => registered.push(`tool:${t.name}`),
    on: () => {},
  };
  const mod = await import("../../src/index.ts");

  let daemonPid = null;
  try {
    await assert.doesNotReject(() => mod.default(pi), /timed out waiting for another host/);
    assert.ok(registered.includes("provider:freepi"), `provider not registered (got ${registered.join(",")})`);
    const health = await (await fetch("http://127.0.0.1:18891/healthz")).json();
    daemonPid = health.pid;
  } finally {
    if (daemonPid) {
      try { process.kill(daemonPid, "SIGTERM"); } catch { /* gone */ }
    }
    rmSync(home, { recursive: true, force: true });
  }
});
