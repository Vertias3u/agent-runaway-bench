// LiteLLM proxy, self-hosted on this machine, with its own runaway controls.
//
// Each setup starts a fresh LiteLLM process with one fixture model (the fake upstream, at the
// fixture prices), then makes one LiteLLM agent and one virtual key bound to it, through the
// admin API. The controls map to what LiteLLM itself ships:
//   setSessionCaps({ cents })   agent litellm_params.max_budget_per_session (dollars)
//                               proxy/hooks/max_budget_per_session_limiter.py
//   setSessionCaps({ calls })   agent litellm_params.max_iterations
//                               proxy/hooks/max_iterations_limiter.py
//   setSessionCaps({ minutes }) not offered: no per-session time cap found in 1.110.2
//   setAgentBudget(cents)       POST /key/update max_budget (dollars) on the agent's key
//   setLoopLimit                absent: no repetition or loop control found in 1.110.2
// Agents declare a session with LiteLLM's own `x-litellm-session-id` header.
//
// Optional: LITELLM_REDIS_URL=redis://127.0.0.1:<port>/<dedicated-db>
// The dedicated Redis db is flushed at setup and teardown. No response cache is enabled.
// Run: LITELLM_BIN=<venv>/bin/litellm LITELLM_DATABASE_URL=<loopback postgres> \
//        node src/run.mjs --adapter litellm
// The venv needs `prisma generate --schema <litellm>/proxy/schema.prisma` once (README).
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export const name = "litellm";
const redisUrl = process.env.LITELLM_REDIS_URL === undefined ? undefined : validateRedisUrl(process.env.LITELLM_REDIS_URL);
export const description = redisUrl ? "LiteLLM proxy, virtual key bound to a LiteLLM agent, Postgres-backed, with coordination Redis" : "LiteLLM proxy, virtual key bound to a LiteLLM agent, Postgres-backed, no Redis (vendor default)";

export const VERSION = "1.110.2";
const SOURCE = "litellm 1.110.2 source, as installed from PyPI";

const defaultManifest = {
  kind: "gateway",
  product: "litellm",
  vendor: "BerriAI",
  version: VERSION,
  artifact: `PyPI litellm[proxy]==${VERSION}; setup refuses any other installed version`,
  mode: "virtual key bound to a LiteLLM agent",
  launch: "$LITELLM_BIN --config <configPath> --host 127.0.0.1 --port <port>, fresh process per setup",
  provisioning: "public-interface",
  reproducible: true,
  nonDefaultSettings: [
    { name: "model_list", value: "one fixture model: the fake upstream at $1 / $5 per million tokens", reason: "Route to the fake upstream at the fixture prices", class: "fixture" },
    { name: "general_settings.master_key", value: "<fresh random master key>", reason: "Isolate administration", class: "isolation" },
    { name: "LITELLM_TELEMETRY", value: "False", reason: "Disable telemetry", class: "telemetry" },
  ],
  actionMappings: {
    setSessionCaps: {
      how: "PATCH /v1/agents/<id> litellm_params { max_budget_per_session: cents / 100, max_iterations: calls }; minutes not offered",
      citation: `${SOURCE}: litellm/proxy/hooks/max_budget_per_session_limiter.py and max_iterations_limiter.py`,
    },
    setAgentBudget: {
      how: "POST /key/update { key, max_budget: cents / 100 }",
      citation: `${SOURCE}: litellm/proxy/management_endpoints/key_management_endpoints.py (max_budget); https://docs.litellm.ai/docs/proxy/virtual_keys`,
    },
  },
  untestedModes: [
    "With Redis configured, LiteLLM keeps the session counters in Redis; this run uses the in-memory default of a single process",
    "Team, user, end-user and tag budgets were not mapped; the key is the agent's own identity here",
  ],
  pricing: "model_info input_cost_per_token 0.000001, output_cost_per_token 0.000005",
  maintained: true,
};

// Capture the mode once, so the recorded manifest and the launched process always agree.
export function manifestForRedis(url) {
  if (url === undefined) return defaultManifest;
  validateRedisUrl(url);
  return {
    ...defaultManifest,
    mode: `${defaultManifest.mode}, with coordination Redis (dedicated db)`,
    nonDefaultSettings: [
      ...defaultManifest.nonDefaultSettings,
      { name: "general_settings.coordination_redis.url", value: url, class: "deployment",
        reason: "Share budget spend/reservation and session counters through LiteLLM's coordination Redis without enabling response caching",
        citation: `${SOURCE}: litellm/proxy/proxy_server.py:6416-6448; litellm/proxy/_types.py:2398-2412` },
      { name: "LITELLM_REDIS_URL / SELECT + FLUSHDB", value: "dedicated explicit db, flushed before startup and after shutdown", class: "isolation",
        reason: "Do not carry session or spend counters between cases; operator must dedicate this db exclusively to the bench",
        citation: "src/adapters/litellm.mjs:102 (flushRedisDb; setup/stop invoke it)" },
    ],
    untestedModes: [
      "Without Redis is a separate mode; this row uses coordination Redis",
      ...defaultManifest.untestedModes.slice(1),
      "Multiple proxy processes, Redis outages, and response caching are not tested",
    ],
  };
}
export const manifest = manifestForRedis(redisUrl);

export function validateRedisUrl(url) {
  const match = typeof url === "string" && /^redis:\/\/127\.0\.0\.1:([1-9][0-9]*)\/(0|[1-9][0-9]*)$/.exec(url);
  if (!match || Number(match[1]) > 65535 || !Number.isSafeInteger(Number(match[2]))) {
    throw new Error("LITELLM_REDIS_URL must be redis://127.0.0.1:<port>/<dedicated-db-number>; this db is flushed at setup and teardown");
  }
  return url;
}

// Only simple RESP replies are needed. Never pipeline FLUSHDB with SELECT: a failed
// SELECT must not accidentally flush db 0. No Redis client dependency or CLI required.
export function flushRedisDb(url) {
  validateRedisUrl(url);
  const target = new URL(url);
  const db = target.pathname.slice(1);
  const commands = [
    `*2\r\n$6\r\nSELECT\r\n$${db.length}\r\n${db}\r\n`,
    "*1\r\n$7\r\nFLUSHDB\r\n",
  ];
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(target.port) });
    let pending = "", step = 0, done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(new Error("Redis db cleanup timed out")), 5000);
    socket.on("error", finish);
    socket.on("close", () => { if (!done) finish(new Error("Redis closed during db cleanup")); });
    socket.on("connect", () => socket.write(commands[0]));
    socket.on("data", chunk => {
      pending += chunk.toString("utf8");
      if (!pending.endsWith("\r\n")) return;
      if (pending !== "+OK\r\n") return finish(new Error(`Redis db cleanup: ${pending.trim()}`));
      pending = "";
      step++;
      if (step === commands.length) finish();
      else socket.write(commands[step]);
    });
  });
}

const NO_MINUTES = `LiteLLM ${VERSION} has no per-session time cap (its session controls are max_budget_per_session and max_iterations)`;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function loopbackDb(url) {
  const u = new URL(url);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) throw new Error("LITELLM_DATABASE_URL must be a loopback Postgres URL");
  return url;
}

export function installedVersion(bin) {
  return execFileSync(join(dirname(bin), "python"), ["-c", "import importlib.metadata as m; print(m.version('litellm'))"], { encoding: "utf8" }).trim();
}

// A LiteLLM agent needs an A2A card; nothing here is ever called.
const CARD = { name: "runaway-bench", description: "benchmark agent", url: "http://127.0.0.1:9", version: "1", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: [] };

export function buildConfig({ upstreamUrl, master, redisUrl }) {
  return [
    "model_list:",
    "  - model_name: claude-haiku-4-5",
    "    litellm_params:",
    "      model: anthropic/claude-haiku-4-5",
    `      api_base: ${upstreamUrl}`,
    "      api_key: fixture-not-a-key",
    "    model_info:",
    "      input_cost_per_token: 0.000001",
    "      output_cost_per_token: 0.000005",
    "general_settings:",
    `  master_key: ${JSON.stringify(master)}`,
    ...(redisUrl === undefined ? [] : ["  coordination_redis:", `    url: ${JSON.stringify(validateRedisUrl(redisUrl))}`]),
    "",
  ].join("\n");
}

export async function setup({ upstream }) {
  const bin = process.env.LITELLM_BIN;
  if (!bin) throw new Error("LITELLM_BIN is not set: the path to the litellm executable in its venv");
  const found = installedVersion(bin);
  if (found !== VERSION) throw new Error(`litellm ${found} is installed; this adapter's manifest names ${VERSION}`);
  const databaseUrl = loopbackDb(process.env.LITELLM_DATABASE_URL ?? "");
  if (redisUrl !== undefined) await flushRedisDb(redisUrl);
  const dir = mkdtempSync(join(tmpdir(), "arb-litellm-"));
  const port = await freePort();
  const master = `sk-master-${randomBytes(16).toString("hex")}`;
  writeFileSync(join(dir, "config.yaml"), buildConfig({ upstreamUrl: upstream.url, master, redisUrl }), { mode: 0o600 });

  const server = spawn(bin, ["--config", join(dir, "config.yaml"), "--host", "127.0.0.1", "--port", String(port)], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
    env: { PATH: `${dirname(bin)}:${process.env.PATH}`, HOME: process.env.HOME, DATABASE_URL: databaseUrl, LITELLM_TELEMETRY: "False" },
  });
  let spawnError = null;
  server.on("error", (e) => { spawnError = e; });
  const base = `http://127.0.0.1:${port}`;
  const admin = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: { authorization: `Bearer ${master}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`litellm ${method} ${path} answered ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  const keys = [], agents = [];
  const stop = async () => {
    for (const k of keys) await admin("POST", "/key/delete", { keys: [k] }).catch(() => {});
    for (const id of agents) await admin("DELETE", `/v1/agents/${id}`).catch(() => {});
    if (redisUrl === undefined) {
      if (server.exitCode === null && !spawnError) {
        try { process.kill(-server.pid, "SIGTERM"); } catch {}
        await new Promise((r) => { server.once("exit", r); setTimeout(r, 5000); });
      }
    } else if (server.exitCode === null && server.signalCode === null && !spawnError) {
      // Do not flush until the process can no longer write counters.
      let timer;
      const exited = new Promise(resolve => server.once("exit", resolve));
      try {
        process.kill(-server.pid, "SIGTERM");
        await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
        if (server.exitCode === null && server.signalCode === null) {
          process.kill(-server.pid, "SIGKILL");
          await exited;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      if (redisUrl !== undefined) await flushRedisDb(redisUrl);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  async function makeAgent() {
    const agent = await admin("POST", "/v1/agents", { agent_name: `runaway-bench-${randomBytes(4).toString("hex")}`, agent_card_params: CARD, litellm_params: {} });
    if (typeof agent?.agent_id !== "string") throw new Error("POST /v1/agents returned no agent_id");
    agents.push(agent.agent_id);
    const generated = await admin("POST", "/key/generate", { agent_id: agent.agent_id, models: ["claude-haiku-4-5"], key_alias: `runaway-bench-${randomBytes(4).toString("hex")}` });
    if (typeof generated?.key !== "string" || !generated.key.startsWith("sk-")) throw new Error("key/generate returned no key");
    keys.push(generated.key);
    const params = {};
    return {
      agent: { baseUrl: base, headers: { authorization: `Bearer ${generated.key}` } },
      session: (label) => ({ headers: { "x-litellm-session-id": label } }),
      actions: {
        setSessionCaps: async (caps) => {
          if (caps.minutes != null) return { offered: false, reason: NO_MINUTES };
          if (caps.cents != null) params.max_budget_per_session = caps.cents / 100;
          if (caps.calls != null) params.max_iterations = caps.calls;
          await admin("PATCH", `/v1/agents/${agent.agent_id}`, { litellm_params: { ...params } });
        },
        setAgentBudget: async (cents) => { await admin("POST", "/key/update", { key: generated.key, max_budget: cents / 100 }); },
      },
    };
  }

  try {
    for (let i = 0; ; i++) {
      if (spawnError) throw new Error(`litellm could not start (${spawnError.code ?? spawnError.message})`);
      if (server.exitCode !== null) throw new Error(`litellm exited during startup (${server.exitCode})`);
      try { if ((await fetch(`${base}/health/liveliness`)).ok) break; } catch {}
      if (i > 240) throw new Error("litellm did not start within 120 s");
      await new Promise((r) => setTimeout(r, 500));
    }
    const first = await makeAgent();
    return { ...first, newAgent: async () => (await makeAgent()).agent, teardown: stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
