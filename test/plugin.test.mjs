// The pi/omp extension has no host to run inside during tests, so this harness
// supplies one: a faithful-enough `pi` object that records every registration,
// plus a stub free-pi upstream. Everything below is behavior a host can observe:
// provider shape, command output, tool result, oauth contract, and the wire the
// loopback server actually sends upstream (including ad-cycle ordering).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "freepi-plugin-host-"));
process.env.HOME = home;
const dataDir = join(home, "data");
process.env.FREEPI_PLUGIN_DATA_DIR = dataDir;
process.env.FREEPI_PLUGIN_PORT = "18610";
process.env.FREEPI_NO_GRAVITY_PIXEL = "1";

const JWT = `h.${Buffer.from(JSON.stringify({ exp: 2_000_000_000, sub: "user-1" })).toString("base64url")}.s`;
const EXPIRED = `h.${Buffer.from(JSON.stringify({ exp: 1_000_000 })).toString("base64url")}.s`;

// ---------- stub upstream ----------

const events = [];
const seen = [];
/** Bodies the stub received on POST /me/redeem, to prove the code travels intact. */
const redeemBodies = [];
const stub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const url = new URL(req.url, "http://127.0.0.1");
    seen.push({ path: url.pathname, headers: req.headers });
    if (url.pathname === "/me/redeem") {
      redeemBodies.push({ body: raw, headers: req.headers });
      let code;
      try { code = JSON.parse(raw).code; } catch { code = ""; }
      if (code === "FREEPI-TEC3-7B58") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, credits_added: 20_000, balance: 31_500 }));
        return;
      }
      if (code === "FREEPI-USED-0001") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "already_redeemed", message: "This code was already redeemed on this account." }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "not_found", message: "We couldn't find that code." }));
      return;
    }
    if (url.pathname === "/client-version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        min: "0.6.19",
        latest: "0.6.27",
        model: "free-a",
        models: [
          { id: "free-a", name: "Free A", free: true, usage_x: "0" },
          { id: "charged-b", name: "Charged B (0.8x)", free: false, usage_x: "0.8" },
          { id: "premium-c", name: "Premium C (1.6x)", free: false, usage_x: "1.6" },
          { id: "gone-d", name: "Gone D", free: true, unavailable: true },
        ],
      }));
      return;
    }
    if (url.pathname === "/me") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ handle: "tester", tier: "free", notice: "be nice" }));
      return;
    }
    if (url.pathname === "/me/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        tier: "free",
        cap_usd_today: 1.125,
        spent_usd_today: 0.25,
        remaining_usd_today: 0.875,
        allowance_credits: 15_000,
        remaining_credits_today: 12_000,
        refill_at: new Date(Date.now() + 3_600_000).toISOString(),
        request_count_today: 7,
        prompt_tokens_today: 1000,
        completion_tokens_today: 200,
        streak: { days: 3 },
      }));
      return;
    }
    if (url.pathname === "/ads/next") {
      setTimeout(() => {
        events.push("ad-next");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ad_id: "ad-1", click_token: "ct-1", source: "house" }));
      }, 60);
      return;
    }
    if (url.pathname === "/ads/impression") {
      setTimeout(() => {
        events.push("impression");
        res.writeHead(204);
        res.end();
      }, 30);
      return;
    }
    if (url.pathname === "/v1/chat/completions") {
      events.push("completions");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        model: "free-a",
        choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } },
      }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
});
await new Promise((r) => stub.listen(19911, "127.0.0.1", r));
process.env.FREEPI_BASE_URL = "http://127.0.0.1:19911";

// ---------- host harness ----------

const providers = new Map();
const commands = new Map();
const tools = new Map();
const handlers = new Map();

const pi = {
  registerProvider(name, config) { providers.set(name, config); },
  registerCommand(name, options) { commands.set(name, options); },
  registerTool(tool) { tools.set(tool.name, tool); },
  on(event, handler) { handlers.set(event, handler); },
};

const { default: plugin } = await import("../src/index.ts");
const { saveSettings, loadSettings, SETTINGS_PATH } = await import("../src/settings.ts");
const { saveToken } = await import("../src/token.ts");

await saveToken(JWT);
await plugin(pi);
const provider = providers.get("freepi");

/** Command context whose notify() collects text for assertions. */
function ctx(extra = {}) {
  const notes = [];
  return {
    notes,
    ui: {
      notify(message, type) { notes.push({ message, type }); },
      ...extra,
    },
  };
}

async function run(command, args, extra) {
  const c = ctx(extra);
  await commands.get(command).handler(args, c);
  return c.notes;
}

const text = (notes) => notes.map((n) => n.message).join("\n");

test("provider points at the loopback server and mirrors the catalog", () => {
  assert.ok(provider, "no provider registered");
  assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.equal(provider.api, "openai-completions");
  // Placeholder only: the server treats a non-JWT value as "use the token file".
  assert.equal(provider.apiKey, "freepi");
  assert.deepEqual(provider.models.map((m) => m.id), ["free-a", "charged-b"]);
  const first = provider.models[0];
  // free-a has no published limits (fixture catalog + no scrape in tests), so
  // providerModels falls back to the documented legacy defaults.
  assert.equal(first.contextWindow, 200_000);
  assert.equal(first.maxTokens, 32_768);
  assert.equal(first.reasoning, true);
  assert.deepEqual(first.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(provider.models.some((m) => m.id === "gone-d"), false, "an unavailable model was registered");
});

test("oauth exposes refresh semantics the host can rely on", async () => {
  const oauth = provider.oauth;
  assert.ok(oauth, "no oauth block");
  assert.equal(oauth.getApiKey({ refresh: JWT, access: JWT, expires: 0 }), JWT);
  const fresh = await oauth.refreshToken({ refresh: JWT, access: JWT, expires: 0 });
  assert.ok(fresh.expires > Date.now());
  await assert.rejects(
    () => oauth.refreshToken({ refresh: EXPIRED, access: EXPIRED, expires: 0 }),
    /token expired/,
  );
});

test("/freepi reports server, models, login, and quota", async () => {
  const out = text(await run("freepi", ""));
  assert.match(out, /free-pi server: http:\/\/127\.0\.0\.1:\d+\/v1/);
  assert.match(out, /Models: 2 \(1 free\)/);
  assert.match(out, /Login: ok · @tester · free/);
  assert.match(out, /Quota: 12000 \/ 15000 credits left \(80%\)/);
});

test("/freepi quota renders the full credit report", async () => {
  const notes = await run("freepi", "quota");
  const out = notes[0].message;
  assert.equal(notes[0].type, "info");
  assert.match(out, /Credits: 12000 \/ 15000 left \(80%\)/);
  assert.match(out, /Used today: 3000 credits/);
  assert.match(out, /Requests today: 7/);
  assert.match(out, /Notice: be nice/);
  assert.match(out, /Streak: 3 day\(s\)/);
});

test("/freepi models marks free and charged models", async () => {
  const out = text(await run("freepi", "models"));
  assert.match(out, /free-pi models: 2/);
  assert.match(out, /free-a \(free\)/);
  assert.match(out, /charged-b \(0\.8x\)/);
});

test("/freepi server reports cache and login state", async () => {
  const out = text(await run("freepi", "server"));
  assert.match(out, /Response cache: \d+ entries/);
  assert.match(out, /Upstream prompt cache: 0% of 0 prompt tokens/);
  assert.match(out, /Login token: present/);
});

test("config get/set/unset persist and validate", async () => {
  const shown = text(await run("freepi", "config show"));
  assert.match(shown, /cache\.maxEntries\s+300/);

  text(await run("freepi", "config set cache.maxEntries 12"));
  assert.equal((await loadSettings()).cache.maxEntries, 12);

  const got = text(await run("freepi", "config get cache.maxEntries"));
  assert.match(got, /cache\.maxEntries = 12/);

  const bad = await run("freepi", "config set port 70000");
  assert.equal(bad[0].type, "error");
  assert.match(bad[0].message, /port must be an integer/);

  const unknown = await run("freepi", "config set nope 1");
  assert.match(unknown[0].message, /Unknown setting/);

  text(await run("freepi", "config unset cache.maxEntries"));
  assert.equal((await loadSettings()).cache.maxEntries, 300);

  const help = text(await run("freepi", "config help"));
  assert.match(help, /Usage: \/freepi config/);

  assert.equal(text(await run("freepi", "config path")), SETTINGS_PATH);

  text(await run("freepi", "config reset"));
  assert.equal((await loadSettings()).ads.gravity, true);
});

test("the interactive settings menu renders, filters, toggles, and exits", async () => {
  // Regression: the renderer read a binding that does not exist in this module,
  // so opening the menu was a ReferenceError and the command died silently.
  // Script 1 filters to `ads.gravity` and toggles it; script 2 escapes out.
  const scripts = [["ads.gravity", "\r"], ["\u001b"]];
  let opened = 0;
  const custom = async (factory) => {
    const inputs = scripts[opened++];
    const done = Promise.withResolvers();
    const component = factory(
      { requestRender() {} },
      { fg: (_c, t) => t, bold: (t) => t },
      {},
      (result) => done.resolve(result),
    );
    for (const key of inputs.slice(0, -1)) component.handleInput(key);
    const lines = component.render(80).join("\n");
    assert.match(lines, /ads\.gravity/, "the filtered row did not render");
    component.handleInput(inputs.at(-1));
    return await done.promise;
  };

  const notes = await run("freepi", "config", { custom });
  assert.equal(opened, 2, "the menu did not reopen after an edit");
  assert.equal((await loadSettings()).ads.gravity, false);
  assert.match(text(notes), /ads\.gravity = false/);
});

test("argument completions list subcommands and setting keys", async () => {
  const complete = commands.get("freepi").getArgumentCompletions;
  const subs = await complete("");
  assert.deepEqual(subs.map((c) => c.value).slice(0, 4), ["quota", "redeem", "models", "config"]);
  const keys = await complete("config set cache.");
  assert.deepEqual(keys.map((c) => c.value), [
    "set cache.enabled",
    "set cache.ttlMs",
    "set cache.maxEntries",
    "set cache.maxBytes",
  ]);
});

test("the API model list matches what the host registered", async () => {
  const listed = await (await fetch(`${provider.baseUrl}/models`)).json();
  // A host and its API disagreeing about which models exist is the exact bug
  // that makes a user pick a model id the endpoint then rejects.
  assert.deepEqual(listed.data.map((m) => m.id), provider.models.map((m) => m.id));
  const freeA = listed.data.find((m) => m.id === "free-a");
  assert.equal(freeA.free, true);
  assert.equal(freeA.name, "Free A (free)");
});

test("before the catalog loads, both sides fall back to the same models", async () => {
  const { startServer } = await import("../src/server.ts");
  const { defaultSettings } = await import("../src/settings.ts");
  const settings = { ...defaultSettings(), port: 18771, baseUrl: "http://127.0.0.1:1" };
  const cold = await startServer(settings);
  try {
    cold.ctx.upstream.catalog = null;
    const listed = await (await fetch(`${cold.url}/models`)).json();
    const { providerModels } = await import("../src/models.ts");
    assert.deepEqual(
      listed.data.map((m) => m.id),
      providerModels(null, settings).map((m) => m.id),
    );
    assert.ok(listed.data.length > 0, "an unloaded catalog produced an empty model list");
  } finally {
    await cold.close();
  }
});

test("the freepi_quota tool returns the rendered report", async () => {
  const tool = tools.get("freepi_quota");
  assert.ok(tool, "tool not registered");
  const result = await tool.execute();
  assert.match(result.content[0].text, /Credits: 12000 \/ 15000 left/);
});

test("/freepi redeem claims a code through the daemon and reports the new balance", async () => {
  redeemBodies.length = 0;
  const notes = await run("freepi", "redeem FREEPI-TEC3-7B58");
  assert.deepEqual(redeemBodies.map((r) => JSON.parse(r.body).code), ["FREEPI-TEC3-7B58"]);
  // The exact upstream contract the CLI uses: bearer auth, JSON code, no ad cycle.
  assert.equal(redeemBodies[0].headers.authorization, `Bearer ${JWT}`);
  assert.equal(redeemBodies[0].headers["content-type"], "application/json");
  assert.equal(events.includes("ad-next"), false, "redemption must not run an ad cycle");
  assert.match(notes[0].message, /Added 20,000 credits\. You now have 31,500 credits\./);
  assert.equal(notes[0].type, "info");
  // A claim changes the visible balance, so the command refreshes it once.
  assert.match(notes[1].message, /Credits: 12000 \/ 15000 left/);
});

test("a refusal is relayed verbatim as a warning, not treated as a plugin error", async () => {
  const used = await run("freepi", "redeem FREEPI-USED-0001");
  assert.match(used[0].message, /This code was already redeemed on this account\./);
  assert.equal(used[0].type, "warning");

  const missing = await run("freepi", "redeem FREEPI-NOPE-9999");
  assert.match(missing[0].message, /We couldn't find that code\./);
  assert.equal(missing[0].type, "warning");
});

test("/redeem works as a top-level command, and a missing code states the usage", async () => {
  const notes = [];
  await commands.get("redeem").handler("FREEPI-TEC3-7B58", {
    ui: { notify(message, type) { notes.push({ message, type }); } },
  });
  assert.match(notes[0].message, /Added 20,000 credits/);

  const empty = await run("freepi", "redeem");
  assert.match(empty[0].message, /Usage: \/freepi redeem FREEPI-XXXX-XXXX/);
  assert.equal(empty[0].type, "warning");
});

test("the freepi_redeem tool claims a code and exposes the typed result", async () => {
  const tool = tools.get("freepi_redeem");
  assert.ok(tool, "redeem tool not registered");
  const ok = await tool.execute({ code: "FREEPI-TEC3-7B58" });
  assert.match(ok.content[0].text, /Added 20,000 credits/);
  assert.deepEqual(ok.details, { ok: true, status: 200, credits_added: 20_000, balance: 31_500 });

  const bad = await tool.execute({ code: "FREEPI-USED-0001" });
  assert.match(bad.content[0].text, /already redeemed/);
  assert.equal(bad.details.ok, false);

  const empty = await tool.execute({});
  assert.match(empty.content[0].text, /Usage: freepi_redeem/);
});

test("a turn through the provider runs the ad cycle before the completion", async () => {
  events.length = 0;
  seen.length = 0;
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
    body: JSON.stringify({ model: "free-a", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].message.content, "hello");
  // Upstream pauses a turn whose ad cycle has not finished with ads_required.
  assert.deepEqual(events, ["ad-next", "impression", "completions"]);

  const chat = seen.find((s) => s.path === "/v1/chat/completions");
  assert.equal(chat.headers.authorization, `Bearer ${JWT}`);
  assert.match(chat.headers["x-session-id"], /^[0-9a-f-]{36}$/);
  assert.match(chat.headers["x-turn-id"], /^[0-9a-f-]{36}$/);
  assert.match(chat.headers["x-client-version"], /^\d+\.\d+\.\d+$/);
  // The client version was learned from the catalog, not left at the fallback.
  assert.equal(chat.headers["x-client-version"], "0.6.27");
  assert.match(chat.headers["user-agent"], /^freepi-plugin\//);
});

test("a permission-denied command and a missing login stay honest", async () => {
  const out = text(await run("freepi", "help"));
  assert.match(out, /Usage: \/freepi \[quota\|redeem\|models\|config\|settings\|login\|server\|help\]/);
  const login = text(await run("freepi", "login"));
  assert.match(login, /Run \/login freepi/);
  const unknown = await run("freepi", "config bogus");
  assert.equal(unknown[0].type, "error");
});

test("session_start nudges only when no token is stored", async () => {
  const handler = handlers.get("session_start");
  assert.ok(handler, "no session_start hook");
  const c = ctx();
  await handler({}, c);
  assert.equal(c.notes.length, 0, "nudged although a token exists");

  const { rm } = await import("node:fs/promises");
  await rm(join(dataDir, "token"), { force: true });
  const empty = ctx();
  await handler({}, empty);
  assert.match(empty.notes[0].message, /\/login freepi/);

  // Restore for later assertions.
  await saveToken(JWT);
});

test("a live config change is reflected by the next command", async () => {
  // `models.hidden` is restart-only for provider registration, but the model
  // list command reads live settings, so it must reflect the change at once.
  text(await run("freepi", "config set models.hidden charged-b"));
  const out = text(await run("freepi", "models"));
  assert.match(out, /free-pi models: 1/);
  assert.doesNotMatch(out, /charged-b/);

  text(await run("freepi", "config unset models.hidden"));
  assert.match(text(await run("freepi", "models")), /free-pi models: 2/);
});

test.after(async () => {
  // The extension is a client: it spawned the real daemon as a detached process,
  // so the test must stop it (and its state file) or the port leaks into the
  // next run and the next host would adopt a daemon built from stale code.
  const { ensureDaemon, removeServerState } = await import("../src/runtime.ts");
  const daemon = await ensureDaemon().catch(() => null);
  if (daemon) {
    await fetch(`http://127.0.0.1:${daemon.port}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => {});
    try { process.kill(daemon.health.pid, "SIGTERM"); } catch { /* already gone */ }
    for (let i = 0; i < 50; i++) {
      const alive = await fetch(`http://127.0.0.1:${daemon.port}/healthz`, { signal: AbortSignal.timeout(200) }).then(() => true).catch(() => false);
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await removeServerState();
  stub.close();
});
