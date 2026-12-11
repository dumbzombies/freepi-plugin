// Regression: a human-style numeric env value silently disarms a safety cap.
//
// BUG-7 (medium). Every bound in src/config.ts is `Number(process.env.X || default)`
// with no finiteness check. A value the operator naturally writes — `16MiB`,
// `10m`, `5m` — parses to NaN, and NaN is not "use the default", it is
// "the bound no longer exists":
//
//   FREEPI_MAX_BODY_BYTES=16MiB  -> MAX_BODY_BYTES = NaN
//       `size > NaN` is always false, so readBody stops enforcing the cap and
//       buffers the whole body. Measured: a 40 MiB body was read and answered
//       400 (invalid JSON) instead of 413 (body_too_large).
//
//   FREEPI_STREAM_IDLE_MS=5m     -> STREAM_IDLE_MAX_MS = NaN
//       `setTimeout(fn, NaN)` fires at ~1 ms, so the idle watchdog aborts every
//       streaming turn: measured "content frames delivered: 1 of 60" plus an
//       error frame reading "upstream stream idle for over NaN ms".
//
//   FREEPI_TURN_TIMEOUT_MS=10m   -> JSON_TURN_MAX_MS = NaN
//       `AbortSignal.timeout(NaN)` throws RangeError inside the handler; the
//       client gets a 500 whose message leaks Node internals
//       ("The value of \"delay\" is out of range ... Received NaN") for every
//       non-streaming turn.
//
// Expected: a non-numeric (or non-positive) value falls back to the documented
// default, so a typo degrades to the safe bound instead of removing it.
//
// Run: node --test test/regressions/env-bounds.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.FREEPI_MAX_BODY_BYTES = "16MiB";
process.env.FREEPI_STREAM_IDLE_MS = "5m";
process.env.FREEPI_TURN_TIMEOUT_MS = "10m";
process.env.FREEPI_STREAM_TIMEOUT_MS = "1h";
process.env.FREEPI_CACHE_TTL_MS = "24h";
process.env.FREEPI_PLUGIN_PORT = "0"; // legal for listen(), never for a published address

const cfg = await import("../../src/config.ts");

const CASES = [
  ["MAX_BODY_BYTES", cfg.MAX_BODY_BYTES, "FREEPI_MAX_BODY_BYTES"],
  ["STREAM_IDLE_MAX_MS", cfg.STREAM_IDLE_MAX_MS, "FREEPI_STREAM_IDLE_MS"],
  ["JSON_TURN_MAX_MS", cfg.JSON_TURN_MAX_MS, "FREEPI_TURN_TIMEOUT_MS"],
  ["STREAM_TURN_MAX_MS", cfg.STREAM_TURN_MAX_MS, "FREEPI_STREAM_TIMEOUT_MS"],
  ["CACHE_TTL_MS", cfg.CACHE_TTL_MS, "FREEPI_CACHE_TTL_MS"],
];

for (const [name, value, env] of CASES) {
  test(`${name} stays a usable positive number when ${env} is not one`, () => {
    assert.ok(Number.isFinite(value), `${name} is ${value}; a bad env value must fall back, not become NaN`);
    assert.ok(value > 0, `${name} is ${value}`);
  });
}

test("PREFERRED_PORT is a real port, not 0 or NaN", () => {
  // `listen(0)` picks an ephemeral port, but `writeServerState()` publishes
  // `settings.port` — so server.json says 0, `readServerState()` rejects
  // `port > 0`, and every host concludes no daemon is running and spawns
  // another (measured: three spawned daemons, three live listeners, one
  // overwritten state file).
  assert.ok(Number.isInteger(cfg.PREFERRED_PORT), `PREFERRED_PORT is ${cfg.PREFERRED_PORT}`);
  assert.ok(cfg.PREFERRED_PORT >= 1 && cfg.PREFERRED_PORT <= 65535, `PREFERRED_PORT is ${cfg.PREFERRED_PORT}`);
});
