// Standalone freepi daemon. One process per user owns the loopback port, the
// upstream session id, the response cache and the ad cycles; every host plugin
// (omp, pi, pi-bolt, opencode) is a client of it.
//
// Normally started automatically by a host on first use, but it is a plain
// long-lived process and is also installed as the runit service
// `freepi-loopback`:
//
//   node scripts/serve.mjs
//
// Environment:
//   FREEPI_PLUGIN_PORT      exact loopback port to own (default 8473)
//   FREEPI_NO_SPAWN=1       refuse to auto-start (tests, supervisors)
//
// Exit codes: 0 clean shutdown, or a daemon of ours already answers (this copy
// is redundant); 1 the port is held by something else, or startup failed.
// Exiting 0 when we are the redundant copy is what lets a supervisor restart us
// without a crash loop.

import { effectiveSettings, removeServerState, writeServerState } from "../src/runtime.ts";
import { DaemonClient, readServerState } from "../src/api.ts";
import { SERVER_STATE_PATH } from "../src/config.ts";
import { startServer } from "../src/server.ts";

const settings = await effectiveSettings();

/** What answers on `port`: our daemon's health, "foreign" for anything else,
 * null when the port is free (the predecessor already closed it). */
async function probePort(port) {
  try {
    return await new DaemonClient(port).health();
  } catch {
    return "foreign";
  }
}

/** A live daemon of ours, wherever `server.json` says it is. Port drift (the
 * setting changed while a daemon runs) must not produce a second daemon: two
 * would mean two upstream sessions and two caches against one account. */
async function existingDaemon() {
  const state = await readServerState(SERVER_STATE_PATH);
  if (!state) return null;
  const health = await probePort(state.port);
  // `settings.port` inside a health document is mutable (POST /settings), so the
  // authoritative address is the port the state file published.
  return health === "foreign" ? health : health && { ...health, port: state.port };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Bind, tolerating a predecessor that is still draining: `sv restart` sends TERM
 * to the old process and starts this one before the old listening socket is
 * released. A live daemon of ours means this invocation is redundant; a foreign
 * listener means the port was never available, so it fails at once.
 */
async function bindOrFindPredecessor() {
  const live = await existingDaemon();
  if (live && live !== "foreign") return { predecessor: live };
  const deadline = Date.now() + 2_500;
  for (;;) {
    try {
      return { running: await startServer(settings) };
    } catch (e) {
      const holder = await probePort(settings.port);
      if (holder === "foreign") {
        throw new Error(
          `127.0.0.1:${settings.port} is held by a process that answers as something other than freepi-plugin; ` +
            `refusing to share the port (change settings.port and regenerate host configs that pin the URL)`,
        );
      }
      if (holder) return { predecessor: holder };
      if (Date.now() >= deadline) throw e;
      await sleep(100);
    }
  }
}

let started;
try {
  started = await bindOrFindPredecessor();
} catch (e) {
  const state = await readServerState(SERVER_STATE_PATH);
  console.error(
    `freepi daemon: ${e instanceof Error ? e.message : String(e)}` +
      (state ? ` (state file claims port ${state.port}, which is not answering as freepi-plugin)` : ""),
  );
  process.exit(1);
}
if (started.predecessor) {
  const live = started.predecessor;
  const port = live.port ?? settings.port;
  process.stdout.write(
    `freepi daemon: already serving on 127.0.0.1:${port} (pid ${live.pid})` +
      (port === settings.port ? "" : `, not the configured ${settings.port} — stop that daemon to move it`) +
      `; this process exits so a supervisor restart is a no-op\n`,
  );
  process.exit(0);
}
const running = started.running;

await writeServerState(running.port);
process.stdout.write(`freepi daemon: ${running.url} (pid ${process.pid})\n`);

/** Remove the state file only while it is still ours: a successor daemon may
 * have published its own claim during a restart. */
async function removeOwnState() {
  const state = await readServerState(SERVER_STATE_PATH);
  if (state && state.pid !== process.pid) return;
  await removeServerState();
}

let stopping = false;
const stop = async (signal) => {
  if (stopping) return;
  stopping = true;
  process.stdout.write(`freepi daemon: ${signal}, shutting down\n`);
  await removeOwnState();
  await running.close();
  process.exit(0);
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => void stop(sig));
}
// A crashing daemon must not leave a state file claiming a dead port. Both
// channels matter: a rejected promise from a request handler does not reach
// `uncaughtException` under every rejection mode, and one that leaks past the
// handshake makes every host refuse its own dead port.
const crash = async (label, e) => {
  if (stopping) return;
  stopping = true;
  console.error(`freepi daemon: ${label}`, e);
  try {
    await removeOwnState();
  } finally {
    process.exit(1);
  }
};
process.on("uncaughtException", (e) => void crash("uncaught exception", e));
process.on("unhandledRejection", (e) => void crash("unhandled rejection", e));
