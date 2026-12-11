// Client-side runtime. There is exactly one server process per user
// (`freepi-loopback`, started by scripts/serve.mjs); every host — omp, pi,
// pi-bolt, opencode — only *finds* it. The daemon owns the loopback port, the
// upstream session id, the response cache and the ad cycles.
//
// Why: free-pi allows 4 concurrent sessions. Six hosts each starting a server
// meant six sessions, six caches fighting over one index lock, and six ports
// that a host pinning a fixed baseURL could disagree with. Port probing made
// that worse, so the port is now exact and published in server.json.

import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SERVER_STATE_PATH, SPAWN_TIMEOUT_MS } from "./config.ts";
import { DaemonClient, clearServerState, readServerState, type Health } from "./api.ts";
import { loadSettings, type Settings } from "./settings.ts";

export interface Daemon {
  client: DaemonClient;
  port: number;
  /** OpenAI-compatible base, e.g. `http://127.0.0.1:8473/v1`. */
  url: string;
  /** Handshake snapshot taken when this host connected. */
  health: Health;
}

const SERVE_SCRIPT = fileURLToPath(new URL("../scripts/serve.mjs", import.meta.url));
const LOG_PATH = `${SERVER_STATE_PATH}.log`;
const SPAWN_LOCK_PATH = `${SERVER_STATE_PATH}.lock`;
/** A daemon that is starting publishes nothing yet; the lock covers that gap. */
const SPAWN_LOCK_STALE_MS = 30_000;

let cachedSettings: Settings | null = null;
let daemonPromise: Promise<Daemon> | null = null;

export async function effectiveSettings(): Promise<Settings> {
  cachedSettings ??= await loadSettings();
  return cachedSettings;
}

/** Settings the host changed: persist, then push the live half to the daemon.
 * Port, baseUrl and the model lists only apply on the next daemon start. */
export async function saveAndApply(next: Settings, daemon: Daemon | null): Promise<void> {
  cachedSettings = next;
  // The daemon reads settings.json itself at startup; pushing is what makes a
  // cache or ads change take effect without a restart.
  await daemon?.client.applySettings(next);
}

/** Publish the daemon's own address. Only the daemon calls this. */
export async function writeServerState(port: number): Promise<void> {
  const body = JSON.stringify({ port, pid: process.pid, startedAt: Date.now(), service: "freepi-plugin" });
  const tmp = `${SERVER_STATE_PATH}.${process.pid}.tmp`;
  await writeFile(tmp, body + "\n");
  await rename(tmp, SERVER_STATE_PATH);
}

export async function removeServerState(): Promise<void> {
  await clearServerState(SERVER_STATE_PATH);
}

/** Find the running daemon, or start it. Idempotent across hosts and processes. */
export function ensureDaemon(): Promise<Daemon> {
  if (!daemonPromise) {
    daemonPromise = connectOrSpawn().catch((e: unknown) => {
      // A failed connect must not poison the process: the next command retries.
      daemonPromise = null;
      throw e;
    });
  }
  return daemonPromise;
}

async function connectOrSpawn(): Promise<Daemon> {
  const found = await connectExisting();
  if (found) return found;

  if (process.env.FREEPI_NO_SPAWN === "1") {
    throw new Error("no freepi daemon is running (FREEPI_NO_SPAWN=1 set, so none was started)");
  }

  // Two hosts starting at once must not spawn two daemons; whoever loses the
  // lock waits for the winner's handshake instead.
  const release = await acquireSpawnLock();
  try {
    const again = await connectExisting();
    if (again) return again;
    await spawnDaemon();
    return await waitForDaemon();
  } finally {
    await release();
  }
}

async function connectExisting(): Promise<Daemon | null> {
  const state = await readServerState(SERVER_STATE_PATH);
  if (!state) return null;
  try {
    const client = new DaemonClient(state.port);
    const health = await client.health();
    if (!health) {
      // The file outlived its process (crash, kill -9). Remove it so the fresh
      // daemon does not have to fight a stale claim for the port.
      await removeServerState();
      return null;
    }
    return { client, port: state.port, url: client.baseUrl, health };
  } catch (e) {
    // Something else holds the published port. Never adopt it: a host pointed
    // at a stranger's server is exactly the failure this design removes.
    throw new Error(
      `port ${state.port} is claimed by a process that is not freepi-plugin (${e instanceof Error ? e.message : String(e)}). ` +
        `Stop it, then retry; nothing was started.`,
    );
  }
}

async function acquireSpawnLock(): Promise<() => Promise<void>> {
  // A fresh install has no DATA_DIR yet: without it the first `open(..., "wx")`
  // fails with ENOENT, which the retry loop below would read as "locked".
  await mkdir(dirname(SPAWN_LOCK_PATH), { recursive: true });
  const deadline = Date.now() + SPAWN_LOCK_STALE_MS;
  for (;;) {
    try {
      const handle = await open(SPAWN_LOCK_PATH, "wx");
      await handle.writeFile(String(process.pid));
      await handle.close();
      return async () => {
        await rm(SPAWN_LOCK_PATH, { force: true });
      };
    } catch (e) {
      // ENOENT means the directory vanished underneath us, not that a peer
      // holds the lock; only EEXIST does.
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        await mkdir(dirname(SPAWN_LOCK_PATH), { recursive: true });
        continue;
      }
      // A crashed spawner leaves the lock behind; age it out on the wall clock.
      try {
        const { mtimeMs } = await stat(SPAWN_LOCK_PATH);
        if (Date.now() - mtimeMs > SPAWN_LOCK_STALE_MS) {
          await rm(SPAWN_LOCK_PATH, { force: true });
          continue;
        }
      } catch { /* vanished between attempts */ }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for another host to start the freepi daemon (${SPAWN_LOCK_PATH})`);
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 100);
      await promise;
    }
  }
}

/**
 * A JavaScript runtime that can execute `serve.mjs`, or undefined.
 *
 * `process.execPath` is not one under Termux: the omp/pi launcher execs
 * `$PREFIX/libexec/omp/omp.bin`, so spawning it with a script path starts a
 * whole agent session whose prompt is that path. That session loads this
 * plugin, which spawns another session — an unbounded chain that competes for
 * ports with every other loopback plugin on the box.
 */
function resolveRuntime(): { command: string; prefix: string[] } | undefined {
  const override = process.env.FREEPI_PLUGIN_RUNTIME;
  if (override) return { command: override, prefix: [] };
  const dirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const find = (name: string): string | undefined => {
    for (const dir of dirs) {
      if (!dir) continue;
      try {
        if (statSync(join(dir, name)).isFile()) return join(dir, name);
      } catch {
        // not in this dir
      }
    }
    return undefined;
  };
  const bun = find(process.platform === "win32" ? "bun.exe" : "bun");
  if (bun) return { command: bun, prefix: [] };
  const node = find(process.platform === "win32" ? "node.exe" : "node");
  if (node) return { command: node, prefix: [] };
  return undefined;
}

async function spawnDaemon(): Promise<void> {
  const runtime = resolveRuntime();
  if (!runtime) throw new Error("freepi: no bun or node on PATH to run the daemon");
  const out = await open(LOG_PATH, "a").catch(() => null);
  const env = { ...process.env };
  delete env.OMP_BIN_NAME;
  delete env.OMP_PACKAGE_DIR;
  delete env.OMP_MANAGED_INSTALL;
  const child = spawn(runtime.command, [...runtime.prefix, SERVE_SCRIPT], {
    detached: true,
    stdio: ["ignore", out?.fd ?? "ignore", out?.fd ?? "ignore"],
    env,
  });
  child.unref();
  await out?.close();
  // A spawn that dies immediately (bad script, syntax error) would otherwise
  // surface only as a handshake timeout; keep the exit detail for the error.
  const exited = Promise.withResolvers<{ code: number | null; signal: string | null }>();
  child.once("exit", (code, signal) => exited.resolve({ code, signal }));
  const raced = await Promise.race([
    exited.promise.then((e) => ({ kind: "exit" as const, ...e })),
    (async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 500);
      await promise;
      return { kind: "running" as const };
    })(),
  ]);
  if (raced.kind === "exit" && raced.code !== 0) {
    const log = await readFile(LOG_PATH, "utf8").catch(() => "");
    throw new Error(
      `freepi daemon exited immediately (code ${raced.code ?? raced.signal}). Log ${LOG_PATH}:\n${log.slice(-2_000)}`,
    );
  }
}

async function waitForDaemon(): Promise<Daemon> {
  const settings = await effectiveSettings();
  const client = new DaemonClient(settings.port, SPAWN_TIMEOUT_MS);
  const health = await client.waitUntilReady(SPAWN_TIMEOUT_MS);
  return { client, port: health.pid ? client.port : settings.port, url: client.baseUrl, health };
}
