// Print the free-pi quota for the logged-in account. Used by the opencode
// `/freepi-quota` command (and usable from any shell).
//
//   node scripts/quota.mjs
//
// Asks the running daemon, which is the only process with real cache counters.
// Port comes from server.json — never probed, or this would report a stranger's
// numbers. Without a daemon it reads quota in-process, binding nothing.

import { loadToken } from "../src/token.ts";
import { quotaView } from "../src/state.ts";
import { renderQuota } from "../src/format.ts";
import { effectiveSettings } from "../src/runtime.ts";
import { DaemonClient, readServerState } from "../src/api.ts";
import { SERVER_STATE_PATH } from "../src/config.ts";
import { createCtx } from "../src/server.ts";

const token = await loadToken();
if (!token) {
  console.error("Not logged in to free-pi. Run: node scripts/login.mjs");
  process.exit(1);
}

async function view() {
  const state = await readServerState(SERVER_STATE_PATH);
  if (state) {
    const live = await new DaemonClient(state.port).quota(token).catch(() => null);
    if (live) return live;
  }
  return quotaView(createCtx(await effectiveSettings()), token);
}

process.stdout.write(renderQuota(await view()) + "\n");
