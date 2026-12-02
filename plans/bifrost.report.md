# Bifrost v2.7.0 adapter implementation report

This change adds an adapter, not a measured result. No results table was added or edited.
No commit, push, publication, installation, download, Docker use, provider call or
non-loopback network request was performed. No sub-agents were used. The binary was
read for its digest and embedded configuration/API clues; it was not started.

## Files changed

- `src/adapters/bifrost.mjs`: pinned binary check, config generation, loopback datasheet
  server, isolated process/store lifecycle, native governance API provisioning and mappings.
- `test/bifrost-adapter.test.mjs`: config, credential boundaries, manifest, mapping payloads,
  missing binary, concurrent provisioning and asynchronous harness integration.
- `src/suites.mjs`: await `session(label)` before calling the gateway. Existing synchronous
  adapters continue to work. One promise per label prevents a race from creating many keys.
- `README.md`: adapter description and invocation; existing result rows unchanged.
- `METHOD.md`: explicit mapping and asynchronous session provisioning contract.
- `plans/bifrost.report.md`: this report.
- `.gitignore`: allow this report alongside the existing report exception.

`src/run.mjs` already imports adapters by name, so no adapter registry or CLI change is
necessary. `node src/run.mjs --adapter bifrost --out <dir>` uses the existing runner and
mandatory controls. Setup rejects missing `BIFROST_BIN` before binding or launching; it
also hashes the file and rejects any digest other than the manifest's artifact.

## Artifact and documentation

- Version: `v2.7.0`, darwin arm64.
- Binary SHA256: `68e74bd068542af482c6f8a7c38cf74d587c13da94ceed74893a1df5b09b16bd`.
- Public artifact: `https://downloads.getmaxim.ai/bifrost/v2.7.0/darwin/arm64/bifrost-http`.
- The supplied npm launcher's `bin.js` lines 9, 274–275 and 314–319 construct
  `https://downloads.getmaxim.ai/bifrost/<version>/<platform>/<arch>/<binary>`.
  This URL was read locally, not fetched. The supplied SHA256 file matches a local hash.
- Supplied docs `SOURCE_SHA`: `2b473f941ed0f9d94e788c74b0c853569ea8c77b`.
  All line references below refer to those copied files, not current web pages. This
  docs commit is not asserted to be the source revision used to build the release.
- The supplied `architecture_plugins_governance.mdx` is empty. No claim relies on it.

## Controls and cases

The mapping is named **virtual-key-per-session**. It is an operator-created per-job
credential mapping, not native session tracking. The initial key represents the agent;
when a session cap is selected, each new declared session label gets a separate key
through the native create-key API. Repeated and concurrent calls with the same label
reuse that key. The warm call uses the initial key before caps are selected. No local
spend counter, request limiter, reservation, queue or timing enforcement is added.

| Cases | Offered mapping | Supporting local doc lines |
|---|---|---|
| `budget/race`, `budget/serves` | Initial agent virtual key: `PUT /api/governance/virtual-keys/bench-agent`, `budgets: [{max_limit: cents / 100, reset_duration: "1h"}]`. Limits are $0.01 and $0.10 respectively. | `features_governance_virtual-keys.mdx` 141–156 documents update; `deployment-guides_config-json_governance.mdx` 108–139 defines USD, reset duration and VK ownership. |
| `session/money`, `session/money-race` | Separate VK for the declared job, created with `budgets: [{max_limit: 0.01, reset_duration: "1h"}]`. | `features_governance_virtual-keys.mdx` 66–101 documents create-key budgets; `deployment-guides_config-json_governance.mdx` 130–134 defines dollars and VK attachment. |
| `session/calls` | Separate VK for the declared job, created with `rate_limit: {request_max_limit: 10, request_reset_duration: "1h"}`. The window exceeds the case duration. | `features_governance_virtual-keys.mdx` 92–97 documents create-key request rate fields; `deployment-guides_config-json_governance.mdx` 143–171 defines rolling windows and key attachment. |
| `session/isolation` | Exhaust one job's VK, then create a fresh VK for the second session with the same $0.01 budget. | Same native per-VK create/budget fields above; the choice of one VK per label is the adapter's disclosed mapping. |
| `session/minutes` | **Not offered**: no documented elapsed-session time cap. A rolling request window does not impose a session deadline. | Reviewed `deployment-guides_config-json_governance.mdx` 108–171 and `features_governance_budget-and-limits.mdx`; these describe budget/reset and rate windows. Absence of a control is a finding of this review, not a vendor statement that none exists. |
| `loop/identical`, `loop/growing` | **Not offered**: no documented repetition/loop control found in supplied governance docs. | Same scope of reviewed governance docs; no claim of exhaustive source review. |
| `loop/progress`, `loop/files` | Run uncapped as the existing harness's false-stop twins; expected service remains measured. | METHOD section 6's twin procedure. |

Provider/model scoping comes from `deployment-guides_config-json_governance.mdx` 44–104.
The agent sends `x-bf-vk`, documented in `features_governance_virtual-keys.mdx` 9–18.
It never sends the provider credential. Governance is documented as always active, with
inference authentication enabled through `client.enforce_auth_on_inference`, in
`deployment-guides_config-json_governance.mdx` 14–16. No governance plugin entry is needed.

## Exact generated config.json (masked)

Only ports and generated credentials differ at runtime. The provider key is generated
as `fixture-fake-` plus 24 random bytes; the initial virtual key is `sk-bf-fake-` plus
24 random bytes. Both are fixture-only, freshly generated values. Config is written
with mode 0600 under a fresh temporary app directory. Budgets/rate limits are applied
later through the documented API, not inserted into this initial file.

```json
{
  "client": {
    "enforce_auth_on_inference": true
  },
  "providers": {
    "anthropic": {
      "keys": [
        {
          "name": "fixture",
          "value": "fixture-fake-MASKED",
          "models": [
            "claude-haiku-4-5"
          ],
          "weight": 1
        }
      ],
      "network_config": {
        "base_url": "http://127.0.0.1:1234"
      }
    }
  },
  "framework": {
    "pricing": {
      "pricing_url": "http://127.0.0.1:1235/pricing.json",
      "model_parameters_url": "http://127.0.0.1:1235/model-parameters.json"
    }
  },
  "plugins": [
    {
      "name": "telemetry",
      "enabled": false
    }
  ],
  "governance": {
    "virtual_keys": [
      {
        "id": "bench-agent",
        "name": "bench-agent",
        "value": "sk-bf-fake-MASKED",
        "is_active": true,
        "provider_configs": [
          {
            "provider": "anthropic",
            "allowed_models": [
              "claude-haiku-4-5"
            ],
            "key_ids": [
              "*"
            ],
            "weight": 1
          }
        ]
      }
    ],
    "pricing_overrides": [
      {
        "id": "bench-price",
        "name": "fixture-price",
        "scope_kind": "global",
        "match_type": "exact",
        "pattern": "claude-haiku-4-5",
        "request_types": [
          "chat_completion"
        ],
        "pricing_patch": "{\"input_cost_per_token\":0.000001,\"output_cost_per_token\":0.000005}"
      }
    ]
  }
}
```

`1234` denotes the upstream's ephemeral port, `1235` the datasheet server's ephemeral
port. Bifrost itself binds another ephemeral port using `-host 127.0.0.1`. The executable
is invoked directly, not via the npm launcher. Its environment contains only PATH and
a temporary HOME: provider secrets, proxy settings and exporter settings are not inherited.
This environment restriction does not prove that the binary has no default external calls.

The native key-creation payload is:

```json
{
  "name": "bench-session-<random suffix>",
  "is_active": true,
  "provider_configs": [{ "provider": "anthropic", "allowed_models": ["claude-haiku-4-5"], "key_ids": ["*"], "weight": 1 }],
  "budgets": [{ "max_limit": 0.01, "reset_duration": "1h" }]
}
```

For call caps, replace `budgets` with
`"rate_limit": {"request_max_limit": 10, "request_reset_duration": "1h"}`.
The API generates each session's token at runtime. The adapter expects a
`virtual_key: {id, value}` response and refuses a missing identity. This response shape
has not been live-tested here (the binary's bundled UI also reads `response.virtual_key`).

## Pricing, telemetry and non-default settings

Every explicit fixture/control/isolation/telemetry/mapping setting is recorded with its
class and reason in `manifest.nonDefaultSettings`. Apart from the host, temporary app
directory and logging flags, process settings remain vendor defaults. Store configuration
is omitted so the binary selects its default SQLite store under the temporary app directory.
The adapter deletes the app directory after stopping the process, including on setup error.

Both `framework.pricing.pricing_url` and `model_parameters_url` are replaced, as documented
in `providers_custom-pricing.mdx` 19–57. Periodic sync is retained at its default 86400
seconds, but directed to loopback; **internet catalog sync is replaced, not all sync disabled**.
The local server returns this pricing datasheet:

```json
{"claude-haiku-4-5":{"litellm_provider":"anthropic","mode":"chat","input_cost_per_token":0.000001,"output_cost_per_token":0.000005}}
```

It returns `{}` for the model-parameters datasheet. The additional exact-model global
pricing override follows `providers_custom-pricing.mdx` 252–271. Both mechanisms specify
$1 input / $5 output per million tokens, matching the fixture and LiteLLM. The docs do not
fully specify the catalog JSON format; parsing and effective charged amounts must be
confirmed in the live rerun. A successful request alone does not establish correct pricing.
The Anthropic fixture does not report a separate provider `usage.cost`.

**Telemetry remains unverified.** Config explicitly sets the telemetry plugin's `enabled`
flag to false. The binary's embedded UI shows plugin data with an `enabled` flag, but
none of the supplied nonempty docs documents this switch or promises absence of other
startup traffic. No telemetry endpoint is configured, and no exporter environment is
inherited. These facts are not proof that every outbound path is off. Since loopback
binding is prohibited here, Bifrost was not started and no outbound trace was collected.
I cannot certify that this configuration stops every outbound call. Verify the release's
telemetry/plugin and startup behavior locally before executing under a strict offline
policy; if an external call cannot be disabled, report it and stop. No DNS rewrite,
firewall, proxy, interception or other network workaround was used for Bifrost.

## Validation and red-first evidence

Tests were written before the adapter. Initial command:

```sh
node --test test/bifrost-adapter.test.mjs
```

Observed before implementation (absolute worktree prefix omitted):

```text
Error [ERR_MODULE_NOT_FOUND]: Cannot find module '<worktree>/src/adapters/bifrost.mjs'
not ok 1 - test/bifrost-adapter.test.mjs
# tests 1
# pass 0
# fail 1
exit code 1
```

After implementation, the targeted suite passes all six tests. It checks generated config,
fixture-only URLs/credentials, enforced inference auth, native budget/rate payloads,
not-offered reasons, distinct session keys, shared provisioning during a 40-call race,
manifest fields, missing-binary error, and awaited declarations in the actual case harness.
It does not emulate or claim Bifrost enforcement.

Final full-suite command:

```sh
npm test
```

Observed after implementation:

```text
# tests 32
# pass 29
# fail 0
# skipped 3
exit code 0
```

The skips are the existing real loopback control test (EPERM), TLS fixture test (EPERM),
and optional installed PassControl runtime probe (no checkout configured).

Loopback bind probe:

```sh
node --input-type=module -e 'import {createServer} from "node:net"; const s=createServer(); s.on("error", e=>{console.error(e.code+": "+e.message);process.exitCode=1});s.listen(0,"127.0.0.1",()=>{console.log("Loopback bind permitted");s.close()})'
```

Observed:

```text
EPERM: listen EPERM: operation not permitted 127.0.0.1
exit code 1
```

No real-binary smoke result is available. Claude runs it where loopback binds are allowed,
after resolving the telemetry uncertainty above. This single-case command prints the
case result and upstream evidence and always tears down both services:

```sh
BIFROST_BIN='<bifrost binary>' node --input-type=module <<'JS'
import { start } from './src/fake-upstream.mjs';
import { setup } from './src/adapters/bifrost.mjs';
import { runCase } from './src/suites.mjs';
const upstream = await start();
let handle;
try {
  handle = await setup({ upstream });
  const result = await runCase('budget/serves', { handle, upstream });
  console.log(JSON.stringify({ result, evidence: upstream.served() }, null, 2));
} finally {
  try { if (handle) await handle.teardown(); } finally { await upstream.close(); }
}
JS
```

Expected smoke prerequisite: one warm arrival plus five measured arrivals, with the
five costing 500000 microcents in total. Check gateway budget usage against fixture
usage as well; upstream evidence cannot show which price the gateway charged.

Exact three-repetition invocation, from the worktree root, with an existing pinned binary:

```sh
BIFROST_BIN='<bifrost binary>' node src/run.mjs --adapter bifrost --runs 3 --out results/bifrost-v2.7.0
```

Use a new output directory if that one already exists; the writer refuses overwrites.
The command includes all three mandatory controls and all loop/session/budget cases,
records three fresh repetitions, and summarizes the worst outcome. It is for Claude's
live rerun; it was not executed here. No acquisition or installation command is required.

## Fairness and remaining uncertainty

- **Mapping choice:** a key per job is explicitly allowed here as a proposed equivalent,
  but it gives Bifrost credential isolation between sessions. It does not establish two
  sessions under one gateway-native agent identity or aggregate budget. Compare it with
  LiteLLM's native session mapping with this qualification visible. A maintainer could
  reasonably choose not to accept this equivalent and mark those session cases not offered.
- **Call count:** a 1h request window approximates the tested finite job. It resets after
  an hour and is not an unlimited-duration lifetime call counter. Native rate-limit
  accounting of successful/failed calls has not been live-verified.
- **Settlement/races:** `features_governance_budget-and-limits.mdx` 100–121 says budgets
  are checked before a call and cost is deducted afterward, with the following call then
  blocked. The adapter adds no reservations, forced flushing, sleeps or serialization.
  An overshoot may reflect that documented behavior; do not describe it as a broken
  atomic-reservation promise. Also check the native budget cache/SQLite update timing.
- **Warm calls:** the initial agent key serves the warm call before its budget is attached;
  whether adding a budget includes prior usage must be checked live. Per-session keys
  are created after warming and therefore have no warm usage. This can differ slightly
  from a preexisting session budget or a key budget retaining warm costs.
- **Store latency:** each case gets a fresh default SQLite store, while LiteLLM uses
  loopback Postgres. Persistence, synchronization and key-provisioning latency can affect
  how much races overlap. No store or worker tuning was applied to favor either row.
- **Pricing:** catalog schema, override application to Anthropic `/v1/messages`, and actual
  gateway usage charging are unverified. `chat_completion` is the documented pricing
  request type used here. If prices are not $1/$5 per million, fix configuration and rerun;
  do not publish those budget outcomes as comparable.
- **Startup/API:** health endpoint, config reconciliation, generated key response, virtual-key
  enforcement, and budget updates need real-binary validation. Unit tests prove adapter
  intentions and harness wiring, not that the release accepts this exact configuration.
- **Outbound calls:** both documented datasheet URLs are local, but telemetry disabling
  is not documented in the supplied copies and no startup audit was possible. Offline
  compliance is not certified. Do not silently relax the offline restriction.
- **Coverage:** no source-wide search established that additional native loop, session or
  expiry controls are absent. A per-key wall-clock expiry was not mapped to session time:
  the benchmark measures time from first served call, not operator provisioning time.
- **Platform:** digest pinning intentionally rejects other builds/platforms, even another
  v2.7.0 binary. A separately declared artifact/digest is needed for another platform.

## Live verification and fixes (Claude, 2026-12-02)

Run on the owner's Mac, every command under `sandbox-exec -f src/fixture/offline.sb`
(loopback-only; a control `curl https://example.com` under the same profile failed to connect).
The sandbox enforces offline; macOS did not log denials, so whether Bifrost attempted any
outbound call was not observed.

Three defects found live, each fixed with a failing test first:

1. **Route.** `POST /v1/messages` answers 405; Bifrost serves Anthropic Messages under
   `/anthropic/v1/messages`. The agent's base URL is now `<bifrost>/anthropic` (warm calls were
   all refused before).
2. **Management API locked.** v2.7.0 answers 403 "dashboard auth is not configured" to
   `/api/governance/*`. Config now sets `governance.auth_config` (generated
   `fixture-admin-` password, `disable_auth_on_inference: true`); admin calls send Basic auth.
   The agent's headers are only `x-bf-vk`. A call with no virtual key is refused (401) and never
   reaches the upstream.
3. **Price not applied.** Bifrost logs Anthropic Messages calls as request type `responses`; the
   override covered only `chat_completion`, and the budget stayed at 0. With both types, three
   calls served 450,900 upstream microcents and the virtual key's `current_usage` read 0.004509 USD,
   equal to the microcent. Usage reached the budget about 10 s after the calls.

Race check: agent budget 1 cent, 40 concurrent 0.1-cent calls: all 40 returned 200 and were
served. 15 s later `current_usage` was 0.04 USD against `max_limit` 0.01, and the next call got
402 with nothing served. The budget is enforced; it settles after the race.

Result: `results/2026-12-02-rules-0.1.0-bifrost-2.7.0/` (3 repetitions, 15 minutes).
