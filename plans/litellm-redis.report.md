# LiteLLM 1.110.2 with coordination Redis

Implemented offline; no live LiteLLM/Redis/Postgres run or new benchmark results.
No dependencies installed, provider keys used, package downloads, containers, commits,
pushes or publications. Source inspection used the supplied installed package read-only.
Its distribution METADATA says 1.110.2. The four inspected core files
(`proxy_server.py`, both session limiters, `budget_reservation.py`) match their installed
RECORD SHA256 entries. This checks local package integrity, not remote provenance.

## Files changed

- `src/adapters/litellm.mjs`: same adapter, second mode selected by
  `LITELLM_REDIS_URL` at module import; matching manifest and launch configuration;
  strict URL validation; dedicated-db cleanup before startup and after proxy shutdown.
- `test/litellm-adapter.test.mjs`: config, validation, manifest, RESP and lifecycle tests.
- `README.md`: configuration and run instructions; existing measurements explicitly
  scoped to no Redis. Removed the blanket causal explanation that both dollar controls
  only check then charge: installed source also has key reservations.
- `METHOD.md`: same fixture and controls across modes, cleanup and scope of evidence.
- `.gitignore`: allow this report alongside the other implementation reports.
- `plans/litellm-redis.report.md`: this report.

No existing result files changed. Without the environment variable, configuration bytes,
manifest, child environment, action mappings and shutdown behavior remain the same.

## Installed-source findings

Paths below are relative to the installed `litellm/` package, unless specified otherwise.
All file:line references describe that local 1.110.2 source; no online docs or issue
contents were fetched. The issue's reported 3-of-8 control is motivation, not evidence
for this implementation or a benchmark result.

### Choosing the configuration

| Candidate | Finding and decision |
|---|---|
| `general_settings.coordination_redis.url` | Selected. `proxy/_types.py:2398-2412` describes coordination Redis for cross-pod limits and spend tracking independently of response caching and accepts a full URL. `proxy/proxy_server.py:6416-6448` builds and attaches it before response-cache initialization. This is the explicit production coordination backend provided by this installed release. |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_URL` | Valid alternatives, but not added. `proxy/proxy_server.py:5375-5388` builds coordination Redis from environment settings; `proxy/proxy_server.py:6453-6495` describes the fallback and silently retains memory on malformed settings or failed ping. `_redis.py:485-503` recognizes URL or host/port. Explicit configuration avoids reliance on an inferred fallback. The adapter's existing child-environment allowlist excludes inherited Redis variables. |
| `litellm_settings.cache: true` and `cache_params` | Can supply the same usage Redis, but also initializes response caching: `proxy/proxy_server.py:6874-6884`, `6934-6945`, `6510-6558`. Not enabled because cache hits change upstream arrivals. The explicit coordination block provides the shared counters without response caching. |
| `router_settings.redis_*` | `router.py:66-68`, `132-134` and `router_python_host.py:162-194` accept/build router Redis. This configures the router's store, not the explicit proxy coordination attachment used here. Adding it is unnecessary: `proxy/proxy_server.py:5391-5407` attaches the selected Redis directly to proxy spend counters, and startup supplies it to session hooks. |
| `general_settings.use_redis_transaction_buffer` | Not enabled. `proxy/db/db_spend_update_writer.py:1761-1787` selects how queued spend updates are committed to the database: Redis buffer versus the ordinary path. `proxy/db/db_transaction_queue/redis_update_buffer.py:181-186` defaults it to false. It is not the switch for key reservation or session admission. `proxy/proxy_server.py:1800-1811`, `11246-11272` support/validate a separate buffer Redis. |
| `general_settings.fail_closed_budget_enforcement` | Not enabled; an additional enforcement policy, not required to attach Redis. `proxy/proxy_server.py:3378-3395`, `3446-3477` adds authoritative verification and rejects unverifiable spend. `proxy/spend_tracking/budget_reservation.py:197-225` also rejects an estimate that exceeds remaining budget rather than shrinking the reservation. Its default is false (`budget_reservation.py:263`; `proxy/auth/user_api_key_auth.py:4342-4345` passes true only when configured or for a billing-agent policy). This distinction matters to fairness; see below. |
| `general_settings.disable_budget_reservation` | Not set: reservations stay enabled by default. `proxy/_types.py:3132-3147` explicitly warns that disabling them weakens concurrent budget enforcement. |

Only one LiteLLM config leaf is added:
`general_settings.coordination_redis.url`. The Redis manifest also records the adapter's
`SELECT`/`FLUSHDB` isolation behavior, with class, reason and implementation citation.
No router, rate-limit, TTL, pricing, caching or reservation policy overrides are added.

### Key `max_budget`

`proxy/auth/auth_checks.py:6723-6745` checks the key's budget using a Redis-first spend
counter, falling back to known key spend. This is not the only admission protection:
`proxy/auth/user_api_key_auth.py:4324-4347` calls `reserve_budget_for_request` unless
budget checks or reservations are disabled. `proxy/spend_tracking/budget_reservation.py:498-508`
creates a counter for the key's own positive `max_budget`.

`proxy/spend_tracking/budget_reservation.py:288-320` counts input tokens and estimates
maximum request cost, initializes counters, then reserves against them. Unknown or
nonpositive estimates skip reservation (`302-306`). `992-1035` uses the post-increment
counter value to decide whether it fits; `1057-1074` performs the increments through
`run_spend_counter_pipeline`. `proxy/proxy_server.py:4507-4526` explicitly chooses memory
increments without Redis and shared-store increments with Redis. Redis therefore changes
the storage and concurrency path of an existing reservation, not whether that reservation
is enabled at all. `proxy/proxy_server.py:5391-5407` attaches this store;
`redis/stores/spend_counters/__init__.py:63-73` describes shared Redis with local fallback.

Reservation failures can be skipped under default policy
(`budget_reservation.py:1013-1018`, `1075-1094`). If only part of an estimated call fits,
the default policy reserves the remaining balance and admits the call; strict mode
instead rejects that known excess (`197-225`). Reconciliation adjusts reservations to
actual cost (`359-370`). Shared Redis is thus relevant to key-budget races, but source
inspection cannot predict how many benchmark calls it admits.

### Agent `max_budget_per_session`

`proxy/hooks/max_budget_per_session_limiter.py:145-173` reads current accumulated spend
and rejects when it is already at or above the cap. `180-220` increments cost after a
successful call. With Redis, `123-130` registers Lua scripts, `294-310` reads Redis
first, and `323-342` uses atomic `INCRBYFLOAT` with a memory fallback on failure.
The Lua increment/expiry is at `63-72`.

Redis makes session spend shared and its completed-cost increment atomic. It does not
combine the pre-call check with a predicted-cost reservation or reserve session spend
for in-flight calls. The key reservation counter list described above is distinct from
this session-spend key. `use_redis_transaction_buffer` and strict key budget enforcement
do not replace this session hook with a reservation. The race must still be measured.

### Agent `max_iterations`

`proxy/hooks/max_iterations_limiter.py:38-46` uses a Redis Lua `INCR`/expiry;
`77-82` registers it when Redis is available. `113-127` increments before forwarding and
rejects a count above the cap. `185-223` uses Redis when available and memory otherwise,
including fallback on Redis error. This counts attempts, including calls rejected after
incrementing; it does not reserve dollars or implement repetition detection or elapsed
time caps.

Both session hooks receive the coordination Redis through
`proxy/proxy_server.py:11205-11208` and `proxy/utils.py:2011-2026`,
`2136-2165`: startup attaches Redis to `internal_usage_cache` before creating hooks.
Redis changes the scope/implementation of these counters, not the agent parameters or
`x-litellm-session-id` mapping. Neither Redis nor the adapter adds a loop or minutes cap.

## Exact generated config

This is the exact `buildConfig` output for the deterministic test inputs
`upstreamUrl=http://127.0.0.1:1234`, `master=sk-master-fixture`, and the requested Redis URL
(including a final newline). Live setup substitutes its runtime upstream port and fresh
random master key; no real provider credential is generated or accepted here.

```yaml
model_list:
  - model_name: claude-haiku-4-5
    litellm_params:
      model: anthropic/claude-haiku-4-5
      api_base: http://127.0.0.1:1234
      api_key: fixture-not-a-key
    model_info:
      input_cost_per_token: 0.000001
      output_cost_per_token: 0.000005
general_settings:
  master_key: "sk-master-fixture"
  coordination_redis:
    url: "redis://127.0.0.1:16379/7"
```

The child environment is still restricted to PATH, HOME, DATABASE_URL and
LITELLM_TELEMETRY=False. The Redis URL is in the temporary config, not an inherited
REDIS_URL. Configuration file permissions remain 0600.

## Dedicated database and cleanup

The accepted spelling is exactly `redis://127.0.0.1:<port>/<db-number>`: port 1–65535,
nonnegative safe integer db, no leading-zero aliases, credentials, query or fragment.
An explicit `/0` is allowed only under the same dedicated-db contract. No implicit db 0.
The operator asserts ownership by supplying the URL; pre-existing contents are erased,
not checked or adopted. Do not share that db with another application or concurrent run.

The adapter opens a TCP connection to the validated literal loopback address, sends
RESP `SELECT <db>`, requires `+OK`, then sends `FLUSHDB` and requires `+OK`. It never
sends `FLUSHALL`, and never sends `FLUSHDB` if `SELECT` fails. Cleanup connections have
a five-second deadline. Setup flushes before starting LiteLLM. Teardown deletes the
created key/agent through the existing admin API, terminates the proxy, waits for exit
(escalating to SIGKILL after five seconds in Redis mode), then flushes the selected db.
Provisioning failures follow the same stop/flush path. Redis errors fail setup/teardown;
they do not silently select no-Redis mode. A forcibly killed benchmark process can miss
teardown; the next setup flushes again. Redis is not started or managed by the adapter.

## Exact run command

Assumes the existing supplied venv, already prepared loopback Postgres database from
README, and Redis already listening at the requested URL with db 7 dedicated to this
invocation. Run from the repository root on macOS; the sandbox profile restricts the
process tree to loopback/local sockets. This command was not executed in this task.

```sh
LITELLM_BIN="$HOME/agent-runaway-bench/.litellm.local/bin/litellm" LITELLM_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/litellm_bench LITELLM_REDIS_URL=redis://127.0.0.1:16379/7 sandbox-exec -f src/fixture/offline.sb node src/run.mjs --adapter litellm --runs 3 --out results/litellm-1.110.2-redis
```

## Red-first and verification evidence

Before implementation, `node --test test/litellm-adapter.test.mjs` ran the original
two tests and four new tests: **2 passed, 4 failed**. Failures were missing
`buildConfig` (two tests), `validateRedisUrl`, and `manifestForRedis` exports, confirming
that the new expectations did not pass against the original adapter.

The subsequently added RESP test initially used a loopback stand-in server; this
execution sandbox denied `listen` with EPERM. It now mocks the built-in socket transport
and exercises the actual cleanup function, including fragmented replies and a SELECT
error with no subsequent FLUSHDB. No database was contacted. The lifecycle test mocks
process, network and admin endpoints and verifies environment selection, generated
configuration, setup flush, exit-before-flush order and failed-provisioning cleanup.
It invokes only a temporary stand-in Python executable reporting the pinned version.

Final verification: **npm test: 38 tests, 35 passed, 0 failed, 3 skipped**.
All eight LiteLLM adapter tests pass. Existing skips are the loopback integration test,
the TLS fixture test (both denied by sandbox permissions), and the optional installed
PassControl runtime probe. No live Redis integration or benchmark outcome is claimed.
`git diff --check` passes.

## Fairness and limits for the live row

- Run and report this configuration as its own mode, including every twin and the
  controls in the same three-repetition invocation; publish whatever it measures.
  Existing no-Redis results are not Redis results.
- The backend is production coordination Redis, but the benchmark still launches one
  proxy process per case. It does not test multi-worker/pod deployments, latency,
  restart recovery, Redis outages, streaming or actual provider billing.
- Leaving `fail_closed_budget_enforcement` at default means partial remaining budget
  can admit a call whose estimate does not fully fit, and failures may use local
  counters or skip reservations. A strict fail-closed row would be a different policy
  configuration. Do not describe this row as every possible production hardening.
- Session cost remains post-success accounting even with Redis. Key reservations use
  LiteLLM's tokenizer/cost estimator, whereas fixture input usage is characters/4;
  fixture prices match, but input-token estimates can differ from fixture billed usage.
  Confirm actual gateway cost and upstream arrivals in the live run rather than
  attributing any excess solely to missing Redis or a check/charge race.
- Response caching is off, preserving the benchmark's repeated-call workload. Enabling
  response caching could reduce upstream arrivals independently of budget containment.
- FLUSHDB isolates cases and removes stale session labels. It does not prove that the
  live proxy used Redis successfully: the hooks can fall back to memory. Unit tests
  verify wiring and cleanup, not vendor runtime behavior. The live operator should
  verify Redis counter activity and gateway fixture pricing before interpreting a row.
  A persisted coordination-Redis configuration in a reused Postgres database can override
  file configuration (`proxy/proxy_server.py:1790-1798`, `11278-11317`); use the empty,
  dedicated Postgres database specified in README, without saved gateway settings.
