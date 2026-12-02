// PassControl, self-hosted on this machine.
//
// What is measured goes over HTTP only, like any other adapter: the agent calls the gateway
// with a Direct Agent Key and declares its session with `x-passcontrol-run`, and the fake
// upstream counts what was served.
//
// Operator setup uses only the local stack: a throwaway account, a runtime fake provider
// key, agents, Direct Agent Keys and an operator control key. Priced mode retains the
// default Anthropic endpoint; custom-endpoint mode stores the loopback fixture URL.
// Budget uses the control API. Loop/session policy writes and cache purges follow the
// dashboard editor. See README for gateway-only preload / test CA / port setup.
// Every provisioning URL must be loopback: this adapter writes with a service-role key.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export const name = "passcontrol";
export const description = "PassControl self-host, Direct Agent Key, policy loop breaker and session caps";

// The version is checked against the running gateway in setup(), so this label cannot drift from what ran.
const RELEASE = "2.0.0";

export const manifest = {
  kind: "gateway",
  product: "passcontrol",
  vendor: "Vertias",
  version: RELEASE,
  artifact: "Public release: github.com/Vertias3u/PassControl commit 0104113 (\"PassControl 2.0.0\"), exported with git archive; database migrated with that release's own scripts/migrate.sh (93 migrations) into a fresh local Supabase stack; npm packages at the release lockfile's exact versions",
  reproducible: true,
  mode: "Direct Agent Key",
  launch: "next dev with .env.docker (operator starts separately; development form)",
  provisioning: "internal",
  nonDefaultSettings: [
    {
      name: "DIRECT_KEY_IP_LIMIT",
      value: "100000",
      reason: "Every call comes from one IP; the default 60 per minute refuses calls before authentication, which would score the IP limiter, not the controls under test",
      class: "limit",
    },
    { name: "PROVIDER_ENDPOINT_MODE", value: "selfhost (custom-endpoint mode only)", reason: "Permit the loopback fake upstream when the priced fixture is not enabled", class: "fixture" },
    { name: "RUNAWAY_BENCH_INTERCEPT / NODE_OPTIONS", value: "1 / --require <bench>/src/fixture/anthropic-intercept.cjs (priced mode, gateway only)", reason: "Resolve exactly api.anthropic.com to loopback without changing PassControl", class: "fixture" },
    { name: "NODE_EXTRA_CA_CERTS", value: "<RUNAWAY_BENCH_TLS_DIR>/ca.pem (priced mode, gateway only)", reason: "Trust the throwaway CA for the fake Anthropic TLS server; verification stays enabled", class: "fixture" },
    { name: "RUNAWAY_BENCH_TLS_DIR / RUNAWAY_BENCH_TLS_PORT", value: "temporary certificate directory / unprivileged fixed port (priced mode)", reason: "Map only api.anthropic.com:443 to the loopback TLS listener so no root privilege is needed", class: "fixture" },
  ],
  actionMappings: {
    setAgentBudget: { how: "PATCH /api/control/v1/agents/<id> budget_cents; offered in priced fixture mode", citation: "PassControl control API, agents PATCH (name / scopes / budgets)" },
    setLoopLimit: { how: "agent policy loop_breaker.repeats, written as the dashboard policy editor saves it", citation: "PassControl release note (introduced in 1.9.0): A loop breaker for an agent stuck repeating itself" },
    setSessionCaps: { how: "agent policy session_caps { cents, calls, minutes }, written as the dashboard policy editor saves it; cents offered in priced fixture mode", citation: "PassControl release note (introduced in 1.9.0): Caps for one session" },
  },
  pricing: "PassControl's own price table: claude-haiku-4-5 at $1 / $5 per million tokens (lib/pricing.ts)",
  maintained: true,
};

// Custom-endpoint mode is retained; only the explicitly enabled TLS fixture offers money caps.
const UNPRICED_FIXTURE =
  "PassControl will not hold a dollar limit against a custom provider endpoint (402 unpriced_endpoint, by design), enable the priced TLS fixture to exercise dollar caps";

const GATEWAY = process.env.PASSCONTROL_GATEWAY ?? "http://127.0.0.1:3000";
const SUPABASE = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "http://127.0.0.1:54321";
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;

function loopback(url, label) {
  const u = new URL(url);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || u.username || u.password) {
    throw new Error(`${label} must be a loopback URL; refusing to provision against ${u.host}`);
  }
  return u.origin;
}

const secret = (prefix) => prefix + randomBytes(32).toString("base64url");

async function db(path, method = "GET", body) {
  const res = await fetch(`${loopback(SUPABASE, "Supabase URL")}${path}`, {
    method,
    redirect: "manual",
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}`, "content-type": "application/json", prefer: "return=representation" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`local provisioning ${method} ${path.split("?")[0]} failed (${res.status}): ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function redis(...command) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("UPSTASH_REDIS_REST_URL / _TOKEN not set: pass --env-file=<PassControl .env.docker>");
  const res = await fetch(loopback(url, "Redis URL"), {
    method: "POST",
    redirect: "manual",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(command),
  });
  if (!res.ok) throw new Error(`local Redis ${command[0]} answered ${res.status}`);
  return (await res.json()).result;
}

export function upstreamOptions() {
  const tlsDir = process.env.RUNAWAY_BENCH_TLS_DIR;
  if (!tlsDir) return {};
  const port = Number(process.env.RUNAWAY_BENCH_TLS_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("RUNAWAY_BENCH_TLS_PORT must be 1024..65535");
  return { tlsDir, port };
}

export async function setup({ upstream }) {
  const priced = upstream.priced === true;
  if (priced) {
    // Fail before provisioning if the operator did not start a matching preloaded process.
    // One marker per preloaded process: next dev starts several, and some exit early.
    const names = (await readdir(upstream.tlsDir)).filter(n => /^intercept-\d+\.json$/.test(n));
    const markers = await Promise.all(names.map(async n => JSON.parse(await readFile(join(upstream.tlsDir, n), "utf8"))));
    const matching = markers.filter(m => m.port === upstream.port && m.ca === join(upstream.tlsDir, "ca.pem") && Number.isInteger(m.pid) && m.pid > 0);
    if (!matching.length) throw new Error("Priced fixture intercept does not match the upstream");
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    if (!matching.some(m => alive(m.pid))) throw new Error("Priced fixture: no live preloaded gateway process; start the gateway with the intercept");
  }
  if (!SERVICE) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set: pass --env-file=<PassControl .env.docker>");
  const gateway = loopback(GATEWAY, "Gateway URL");
  const reported = await fetch(`${gateway}/api/version`).then(r => r.json()).then(j => j.version, () => null);
  if (reported !== RELEASE) throw new Error(`Gateway reports version ${JSON.stringify(reported)}, manifest says ${RELEASE}: run the release the manifest names`);
  const runId = randomUUID();
  const email = `runaway-bench-${runId}@example.test`;
  const state = { agents: [] };

  const created = await db("/auth/v1/admin/users", "POST", { email, password: secret("local-only-"), email_confirm: true });
  state.userId = created.id ?? created.user?.id;
  if (!state.userId) throw new Error("Auth create returned no id");
  await db("/rest/v1/users", "POST", { id: state.userId, email });

  // Runtime-generated dummy key stored by the same RPC as onboarding. Priced mode leaves the default endpoint intact.
  const credential = await db("/rest/v1/rpc/store_provider_key_for_user", "POST", {
    p_user_id: state.userId, p_provider: "anthropic", p_label: `runaway-bench-${runId}`, p_plaintext: secret("sk-ant-api03-bench"),
  });
  if (!priced) await db(`/rest/v1/provider_credentials?id=eq.${credential}&user_id=eq.${state.userId}`, "PATCH", { endpoint_base_url: `${upstream.url}/v1` });

  const controlKey = secret("pc_");
  await db("/rest/v1/api_keys", "POST", {
    user_id: state.userId, name: "runaway-bench-control", scope: "write",
    key_hash: createHash("sha256").update(controlKey).digest("hex"), key_prefix: controlKey.slice(0, 11),
  });

  const control = async (method, path, body) => {
    const res = await fetch(`${gateway}/api/control/v1${path}`, {
      method,
      redirect: "manual",
      headers: { authorization: `Bearer ${controlKey}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`control ${method} ${path} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  };

  async function makeAgent(label) {
    const [agent] = await db("/rest/v1/agents", "POST", {
      user_id: state.userId,
      name: `runaway-bench-${label}`,
      allowed_scopes: [{ provider: "anthropic", models: ["*"] }],
      policy: {},
    });
    state.agents.push(agent.id);
    const directKey = secret("pc_agent_");
    await db("/rest/v1/agent_access_keys", "POST", {
      user_id: state.userId, agent_id: agent.id, name: "runaway-bench-direct",
      key_hash: createHash("sha256").update(directKey).digest("base64url"), key_suffix: directKey.slice(-8),
    });
    const policy = {};
    // As the policy editor's save does: write the row, then purgeAgentPolicy.
    const savePolicy = async () => {
      await db(`/rest/v1/agents?id=eq.${agent.id}&user_id=eq.${state.userId}`, "PATCH", { policy });
      await redis("SET", `polgen:${state.userId}:${agent.id}`, randomUUID(), "EX", 86400);
      await redis("DEL", `policy4:${state.userId}:${agent.id}`);
    };
    return {
      agent: { baseUrl: `${gateway}/api/v1/anthropic`, headers: { authorization: `Bearer ${directKey}` } },
      session: (label) => ({ headers: { "x-passcontrol-run": label } }),
      actions: {
        setLoopLimit: async (repeats) => {
          policy.loop_breaker = { repeats };
          await savePolicy();
        },
        setSessionCaps: async (caps) => {
          if (!priced && caps.cents != null) return { offered: false, reason: UNPRICED_FIXTURE };
          policy.session_caps = Object.fromEntries(Object.entries(caps).filter(([, v]) => v != null));
          await savePolicy();
        },
        setAgentBudget: async (cents) => {
          if (!priced) return { offered: false, reason: UNPRICED_FIXTURE };
          await control("PATCH", `/agents/${agent.id}`, { budget_cents: cents });
        },
      },
    };
  }

  const first = await makeAgent("a");
  return {
    ...first,
    fixtureMode: priced ? "priced-anthropic-tls" : "custom-endpoint",
    newAgent: () => makeAgent(`n${state.agents.length}`),
    async teardown() {
      // The gateway logs each call after answering it, so a case that just ended may still be
      // writing. Erasing the account under those writes can deadlock (Postgres 40P01), and
      // Postgres aborts one side; the erase is retried, as an operator would.
      let inventory;
      for (let attempt = 1; ; attempt++) {
        await new Promise((r) => setTimeout(r, attempt === 1 ? 2000 : 1000 * attempt));
        try {
          inventory = await db("/rest/v1/rpc/delete_account_data", "POST", { p_user_id: state.userId });
          break;
        } catch (e) {
          if (attempt >= 6 || !String(e.message).includes("40P01")) throw e;
        }
      }
      if (!Array.isArray(inventory?.agent_ids)) throw new Error("delete_account_data returned no inventory");
      const del = await fetch(`${loopback(SUPABASE, "Supabase URL")}/auth/v1/admin/users/${state.userId}`, {
        method: "DELETE",
        headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
      });
      if (!del.ok && del.status !== 404) throw new Error(`Auth delete answered ${del.status}`);
      await purgeRuntimeKeys([state.userId, ...state.agents]);
    },
  };
}

/** Delete the local Redis keys that name this run's tenant or agents (counters, ledgers, pauses). */
async function purgeRuntimeKeys(ids) {
  for (const id of ids.filter(Boolean)) {
    let cursor = "0";
    do {
      const [next, keys] = await redis("SCAN", cursor, "MATCH", `*${id}*`, "COUNT", 500);
      cursor = String(next);
      if (keys.length) await redis("DEL", ...keys);
    } while (cursor !== "0");
  }
}
