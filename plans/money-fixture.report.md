# Priced money fixture implementation report

Implemented in the bench only. No PassControl file was edited, no database was accessed,
and no gateway or benchmark live run was performed. No install, Docker, commit, push or
publication was performed. The existing results table and result artifacts are unchanged.

## Files changed

- `src/fixture/anthropic-intercept.cjs`: opt-in gateway preload; exact-host callback and
  promise DNS lookup patches; TLS host:443 port mapping; one active line on stderr per
  process; local setup marker containing PID, port and trusted CA path.
- `src/fixture/certificates.mjs`, `src/fixture/setup.mjs`: existing OpenSSL generates a
  throwaway CA and an `api.anthropic.com` leaf in a private temporary directory. Two-day
  validity, private key permissions 0600. No packages, network or real provider keys.
- `src/fake-upstream.mjs`, `src/http.mjs`: optional HTTPS listener bound to 127.0.0.1,
  configurable port; same request handler, arrival records and exact cost calculation.
- `src/adapters/passcontrol.mjs`: TLS fixture options and matching live marker check;
  priced mode stores the runtime fake Anthropic key without an endpoint override;
  session cents writes the existing policy and agent cents uses the control API PATCH.
  Custom-endpoint mode retains its refusal of dollar caps. Manifest discloses all
  intercept, CA trust and port settings as fixture changes.
- `src/run.mjs`: passes adapter-specific upstream options and records the actual fixture
  mode beside each case's upstream evidence. Mandatory controls still use HTTP.
- `test/money-fixture.test.mjs`, `test/passcontrol-adapter.test.mjs`: preload isolation,
  TLS integration, connector mapping and mocked provisioning/control coverage.
- `.gitignore`: keeps other plans ignored while allowing this requested report.
- `METHOD.md` §5/§10, `README.md`: priced fixture disclosure, historical-result context
  and startup instructions. This report is `plans/money-fixture.report.md`.

## Why this reaches the public release

All paths below are relative to the read-only `<PassControl 2.0.0 checkout>`.

- `app/api/v1/[provider]/[...path]/route.ts:9` declares `runtime = "edge"`.
  At line 3225 it chooses the custom base or `upstreamBaseUrl`; line 3438 calls `fetch`
  with `redirect: "manual"`. This is Next's Edge fetch, not an Anthropic SDK.
- `lib/providers.ts:149` supplies `https://api.anthropic.com` by default.
  `lib/pricing.ts:408` returns `!endpointBaseUrl` from `isPricedEndpoint`.
  Thus even `https://api.anthropic.com:18443` stored as an override remains unpriced.
  `lib/providers/endpoint.ts:150` permits arbitrary ports in selfhost mode, but that
  does not make them priced. Keeping a default endpoint and mapping the socket port
  is necessary to avoid root/443. `lib/gate.ts:315` onward and proxy step 5b refuse
  dollar holds on unpriced endpoints.
- `node_modules/next/dist/server/web/sandbox/context.js:237` creates EdgeRuntime;
  lines 319–358 wrap its fetch. The compiled Undici connector in
  `node_modules/next/dist/compiled/@edge-runtime/primitives/load.js:2293` imports
  Node's `tls`, and line 2300 calls `tls.connect` with `host: hostname`, `port` and
  `servername`. The separately exported `primitives/fetch.js:2293` has the same path.
  The preload patches that shared Node TLS module before Next loads it. It keeps
  SNI/hostname verification for `api.anthropic.com`, changes destination to loopback,
  and leaves every other host and every non-443 port untouched. The DNS patches also
  implement callback, all-address and promise forms for exactly the requested name;
  this TLS mapping uses the literal loopback IP, so that connection needs no DNS query.
  No global dispatcher or Undici package is needed.
- The socket-free optional test loads the **actual installed Next EdgeRuntime** and
  evaluates its fetch. A stub beneath the preload observed host `127.0.0.1`, port
  `18443`, SNI `api.anthropic.com`, and verification not disabled. It deliberately
  throws before creating a socket. This proves connector reach, not a TLS handshake.
- `app/dashboard/actions.ts:938` uses `store_provider_key_for_user` with tenant,
  provider, label and plaintext key; the adapter uses that same RPC with a fresh fake
  key, and omits the optional endpoint write in priced mode.
- `lib/pricing.ts:199` lists `claude-haiku-4-5` at $1/$5 per million input/output tokens.

## Response and metering

The existing fixture already supplies the required non-streaming Messages shape:
`id`, `type: "message"`, `role: "assistant"`, `model`, `content` containing a text
block, `stop_reason: "max_tokens"`, `stop_sequence: null`, and numeric
`usage.input_tokens` / `usage.output_tokens`.

The proxy reads `usageFromJson` at `route.ts:3800`. The Anthropic JSON branch at
`lib/usage/parseStream.ts:904–926` reads those two token fields, optional
`usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`,
`usage.cache_creation`, `usage.server_tool_use` / advisor iterations, and code-execution
blocks in `content`. `optionalToken` at line 261 treats absent cache token fields as
zero, so the two present token counts make this fixture's usage complete. The fixture
has no caching or hosted tools. Model/content/stop metadata maintains Messages shape;
the base token meter relies on the usage numbers. The synthetic text is `ok` even when
100 output tokens are reported, as before; both products receive the same declared usage.
Every served arrival still contributes exactly that usage at $1/$5 to upstream ground truth.

## Red first and checks

Before adding implementation:

1. `node --test test/money-fixture.test.mjs` exited 1: both tests failed. The preload
   assertion found MODULE_NOT_FOUND instead of the required opt-in error, and the TLS
   test could not import the not-yet-written certificate helper.
2. `node --test test/passcontrol-adapter.test.mjs` exited 1: `setSessionCaps({cents:1})`
   returned `{offered:false, reason: ...unpriced_endpoint...}` instead of applying the cap.

After implementation:

- `npm test` passed with the initial new tests (22 passed, 2 skipped).
  The final plain `npm test` also passed (23 passed, 3 skipped); the extra skip
  is the optional installed-runtime probe when `PASSCONTROL_CHECKOUT` is unset.
- After adding unrelated-destination/overload coverage, custom-mode regression checks,
  marker mismatch rejection and the exact installed EdgeRuntime probe,
  `PASSCONTROL_CHECKOUT=<PassControl 2.0.0 checkout> npm test` passed:
  **26 tests, 24 passed, 0 failed, 2 skipped**.
- Both skips are real loopback integrations: this sandbox rejects listener binds with
  `EPERM`, including the existing control integration. The new TLS test is written to
  check built-in fetch and node:https at the default provider hostname through the
  preload with CA trust, then refusal without that CA and no additional served request.
  Its handshake assertions have **not run here**. Certificate generation did run.
- The optional EdgeRuntime probe passed without opening any socket. DNS tests use
  stub originals, so unrelated-host checks do not contact any network.
- `git diff --check` passed.

## Commands for Claude's live rerun

Use an already running local stack and the installed dependencies in the public release.
Stop any old gateway on port 3000 first. Generate the certificates once:

```sh
cd <this bench>
node src/fixture/setup.mjs > /tmp/runaway-bench-money-dir
```

Gateway terminal:

```sh
cd <PassControl 2.0.0 checkout>
set -a
. ./.env.docker
set +a
RUNAWAY_BENCH_TLS_DIR="$(cat /tmp/runaway-bench-money-dir)" RUNAWAY_BENCH_TLS_PORT=18443 RUNAWAY_BENCH_INTERCEPT=1 NODE_EXTRA_CA_CERTS="$(cat /tmp/runaway-bench-money-dir)/ca.pem" NODE_OPTIONS="--require <this bench>/src/fixture/anthropic-intercept.cjs" DIRECT_KEY_IP_LIMIT=100000 node node_modules/next/dist/bin/next dev
```

Bench terminal (do not export the gateway-only preload or CA settings here):

```sh
cd <this bench>
PASSCONTROL_CHECKOUT=<PassControl 2.0.0 checkout> npm test
RUNAWAY_BENCH_TLS_DIR="$(cat /tmp/runaway-bench-money-dir)" RUNAWAY_BENCH_TLS_PORT=18443 node --env-file=<PassControl 2.0.0 checkout>/.env.docker src/run.mjs --adapter passcontrol --out results/passcontrol-2.0.0-priced-tls
```

The port must be free and match in both terminals. Setup fails on a port collision,
missing/mismatched marker or dead preload PID. Certificates expire after two
days. Regenerate and restart together if necessary. After stopping the gateway, remove
the temporary certificate directory and the `/tmp/runaway-bench-money-dir` pointer.

## Remaining uncertainties and comparison limits

- A live PassControl rerun and the TLS trust/refusal integration remain necessary.
  No containment or overshoot result is claimed here. The existing table stays historical.
- The marker detects a matching live preloaded process, not that the gateway URL belongs
  to it. PID reuse, a second gateway or Next worker lifecycle could make it stale or
  misleading. A fresh setup and stopped old gateway matter; actual upstream arrivals,
  warm-call success, complete usage settlement and all false-stop twins must be inspected.
- This selects PassControl's supported built-in provider pricing path. It must not be
  described as support for enforcing money on arbitrary custom endpoints.
- TLS and host impersonation differ from LiteLLM's custom HTTP transport. Neither changes
  prices, caps, concurrency or truth measurement, but transport overhead and provider-call
  timing can change a race's observed excess. Rerun LiteLLM as well before claiming a fresh
  side-by-side comparison; its old measured row is not a measurement under this transport.
- Exact synthetic token/cost reports, no provider latency, no streaming, no cache/tool
  billing, and ideal agreement between declared usage and table pricing limit both rows.
  The fixture exercises reservations/reconciliation, not real provider billing accuracy.
- Source and release dependencies were only read. The socket-free probe confirms the
  connector used by this local Next version; other runtimes or deployments need rechecking.
