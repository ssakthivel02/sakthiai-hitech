# Local Sentinel model preflight

Operator-only development command. Does not enable Sentinel, admit production work, change HTTP readiness, execute diagnostics, contact an external provider, or prove incident accuracy. Production HOLD and independent semantic/provenance gates remain.

The 4B CPU configuration previously timed out on its first cold request at60s. Later requests reused the system-prompt KV cache. This helper tests an explicit preparation sequence rather than hiding a cold failure or extending request deadlines.

```
LOCAL_LLM_API_URL=http://127.0.0.1:8897/v1 \
LOCAL_LLM_MODEL=Qwen3-4B-Instruct-2507-Q4_K_M \
LOCAL_LLM_JSON_MODE=true SENTINEL_JSON_MODE=true \
corepack pnpm exec tsx scripts/sentinel-local-readiness.ts /workspace/NEW_READINESS_DIRECTORY
```

The parent directory must exist. The command exclusively creates the evidence directory and refuses to mix a new run with old inputs/events. Endpoint must be credential-free loopback; an optional LOCAL_LLM_API_KEY header stays private and is never written in metadata. External-provider environment settings are ignored; external/metered policy stays false. Gateway state is process-local memory, not managed SQL. Synthetic workspace7 is used unless a positive SENTINEL_READINESS_WORKSPACE_ID is supplied.

Two logical requests maximum, each with the existing gateway60s total deadline and one HTTP attempt:

1. Prime: same production Sentinel system prompt, a neutral no-incident/no-tools view and maxOutputTokens1. The intentionally incomplete response is retained but never qualifies readiness.
2. Qualify: same messages with maxOutputTokens256. Must return a valid FINAL/ABSTAIN/INCONCLUSIVE with no citations, contradictions or invented hypotheses. Existing parser/verifier reject unsafe claims, unknown references and output requiring sanitation. A CALL is refused; no diagnostic tool is available or executed.

Only a self_hosted/local_compute outcome from the configured local provider can qualify. Failure stops without retrying; evidence records actual request/reply, usage and elapsed time. JSON-object mode requires both the endpoint flag and explicit Sentinel request flag as usual. Plain mode remains available and unchanged.

The result scope is LOCAL_MODEL_CONTRACT_ONLY. ready=true means a neutral safe-abstention response was observed after priming, not that the app/worker/connector is operational or a diagnosis is correct. No global readiness flag is written. Successful priming alone is insufficient. Startup time, tokens and subsequent investigation latency must be reported separately. A failed/timed-out stage remains a failed preflight even if its abandoned work warmed the runtime.

Rerun after model process restart, prompt/taxonomy/config change or cache eviction. This is an operator sequence, not a persistent cache guarantee, request admission lock, health daemon or production cold-start fix. A shared/evicting model service can still lose the prefix before an investigation. Do not combine it with a sealed evaluator or reuse it to claim benchmark accuracy. OS file cache and model KV cache are different; label process-restart tests accordingly.

Evidence input/event files contain only a neutral synthetic control, not customer telemetry. The result records the system prompt SHA256, logical call count and total preflight duration; a result exists only after the preflight completed. Retain first attempts and failures. No source/policy/timeouts are changed based on whether a trial passes.

A valid neutral response does not predict permitted target selection. In one recorded2017c3c trial, preflight passed but the first subsequent incident repeatedly invented a log-index target, received scope denials, executed zero backend tools and abstained. The first request messages matched an earlier successful development run, so operational repeatability remains unqualified. Later prompt guidance exposes exact allowed_targets and denied_requests and asks the model to correct or abstain; the broker remains the authority and records denials. This is guidance, not a guarantee of model compliance. Retain both the failed trial and any later tuned result; do not call a same-case retry independent accuracy.

## Operator-only query qualification

The source-field guidance digest is part of the model policy identity. An in-flight checkpoint made with the older instruction is rejected with `POLICY_MISMATCH` before model/tool execution; its trace and reserved call count are retained. Continue it only with its original frozen source/configuration or start a separately authorized investigation. Do not rewrite checkpoint policy IDs or reset reservations to cross this boundary. Historical completed replays retain their original evidence and policy identity.

`LOCAL_LLM_API_URL` is a base URL such as `http://127.0.0.1:8897/v1`; the gateway appends `/chat/completions`. A full completion URL is rejected with `QUALIFICATION_REQUIRES_MODEL_BASE_URL` before model-property requests, evidence-directory creation or disposable SQL setup. The existing loopback-only HTTP, no-credentials/query/fragment restrictions still apply. Correct the base URL rather than retrying the same setup.

`node_modules/.bin/tsx scripts/sentinel-query-qualification.ts --help` describes a separate synthetic application-quota qualification. It reuses the production gateway, worker, SQL stores and MCP connector over disposable loopback services. It does not enable a production handler or change the default prompt, parser, ledger, verifier, retry or authorization controls.

Prerequisites: clean committed source, Node 22, an already installed licensed local model with a frozen sampling profile and pinned weight receipt, and an existing disposable MySQL server. Independently verify the installed weight SHA256, native runtime/version, hardware and licence before invoking; a receipt alone does not authenticate loaded weights. The caller owns native service startup and shutdown. Do not use a managed or production database.

```sh
LOCAL_LLM_API_URL=http://127.0.0.1:8897/v1 \
LOCAL_LLM_MODEL=Qwen3.5-4B-Q4_K_M \
TEST_DATABASE_URL=mysql://root@127.0.0.1:13306 \
node_modules/.bin/tsx scripts/sentinel-query-qualification.ts \
  --evidence-dir /absolute/path/NEW_QUERY_TRIAL \
  --profile /absolute/path/FROZEN_PROFILE.json \
  --weight-receipt /absolute/path/PINNED_WEIGHT_RECEIPT.json
```

The profile must specify model, temperature, top_p, top_k, min_p, presence_penalty, frequency_penalty, repeat_penalty and seed matching native `/props`. This command makes no model downloads or paid-provider calls. It exclusively creates a new evidence directory, applies the checked-out migration journal to one newly owned random schema and drops that schema on exit. This is not validation of a canonical upgrade history or the separately owned migration collision. Cleanup failures are explicit; inspect cleanup receipts and stop only caller-owned processes.

The fixture makes an actual synthetic upload rejected by a 16 KiB application quota, then emits healthy traffic. Default log reads return eight recent records; a literal `args.query` and bounded integer `args.window_min` can retrieve an older matching request. Metrics read actual synthetic file size, quota configuration and host free space. Application quota and host disk exhaustion must not be conflated. There is no write/remediation connector. Setup observations are retained for review and excluded from initial model input.

A bounded request-specific schema exposes optional query arguments only for the selected read tool, including after its default read is cached. It is a format aid, not a semantic, citation-provenance or quarantine validator. Existing parser, broker, tenant scope, duplicate cache, ledger and verifier remain authoritative. Exact duplicate parameterized requests remain denied by policy; the schema itself does not enumerate every forbidden argument combination.

One unchanged two-request readiness sequence precedes one first-attempt incident (at most eight model calls, three tool calls, one format retry and 300 seconds). Failure stops without a warm retry. Ledger feedback remains off by default. Preserve raw replies, failures, tool arguments, SQL rows, trace, cleanup and source/config hashes. A generated development fixture is not a sealed benchmark or independent accuracy result. No model promotion or production readiness follows from success.

Diagnostic binding parameter names must be distinct: `targetParam`, `queryParam` and `windowParam` cannot refer to the same MCP argument. For example, use `service`, `q` and `window`, respectively. Creation rejects aliases, and the transport also returns `INVALID_BINDING` before any connector call for an ambiguous historical binding. Correct the binding through the normal authorized creation flow; do not retry with a wider target or weaken the broker. Fixed arguments cannot override the approved target. This protects argument mapping; it does not establish underlying evidence-source independence or general tenant isolation.

The disposable SQL recovery suite (`MYSQL_REQUIRED=1 pnpm exec vitest run server/sentinel/recovery.mysql.test.ts`, with a loopback `TEST_DATABASE_URL`) covers completed-trace recovery, simulated acknowledgement loss and actual `SIGKILL` of an owned forked test worker. The latter restores a quiescent backup into another scratch database and waits for the original lease to expire naturally; it does not reset the lease or refund model-call reservations. Model responses and diagnostic tools in these tests are scripted. Optional `SENTINEL_RECOVERY_EVIDENCE_DIR` must point to a fresh existing directory; evidence writes refuse to overwrite prior results. These tests do not activate managed services or prove concurrent backup, cross-version upgrade, provider exactly-once delivery or production RTO/RPO.

New successful diagnostic results record known pipeline clipping as `truncated: true/false`; historical results lacking that field remain unknown (`null` in the model/view/report) and retain their original hashes on restore. The adapter still keeps at most 200 source records (plus a bounded notice), and the broker still keeps at most 50 records and 600 characters per line before its existing truncation suffix. A clipping notice can itself fall outside a cap, so consumers use the recorded flag. “Not observed” does not establish complete source telemetry or semantic correctness. The additive field is covered by result hashes and cache/replay checks; old software reading new traces is not qualified by this change.

The same qualification CLI accepts `--scenario dependency-rate-limit` for an operator-only two-service loopback development control. Setup makes an actual checkout succeed, a second checkout receive dependency HTTP429/Retry-After, and sixty health probes succeed. Diagnostics read the actual log and limiter counters. Default log reads return eight recent rows; one real synthetic probe header is deliberately longer than the unchanged broker line limit, and a literal query can retrieve the failed request separately. No expected label or setup result is included in the initial model case. The preflight, request deadlines, model/tool budgets, parser and verifier are unchanged. Freeze source/profile before inference, keep the first attempt, and report whether clipping/query/revision were actually exercised rather than assuming them. This fixture is authored development data, not independent evaluation. Omitting `--scenario` retains the original application-quota control; do not repeat old controls to label them independent.

The operator-only query CLI also accepts `--decision-context`. This default-off experiment supplies a server decision timestamp and latest-result structural recap, retaining the full history and unchanged budgets, authorization and verifier. It does not certify evidence freshness or semantic correctness. Its policy ID includes `decision-context-v1`; there is no production environment flag or API-payload switch. Repeating an already authored case with this mode is a **seen regression**, never an independent benchmark or a reason to discard an earlier failure.

`--scenario virtual-host-routing` selects a distinct authored development fixture: actual requests using the locally published Host header receive HTTP421, an alternate accepted Host succeeds, and health probes succeed. `config.get` reads the active HTTP policy and local published routing contract; `logs.search` reads actual observations. The initial case contains only the failed request ID and read-only tool interface. Freeze the existing candidate settings before the first attempt; do not tune to the result or call this independent benchmark evidence. The default application-quota and existing rate-limit scenarios retain their behavior.

Empty structured connector arrays (`[]`) now produce `NO_DATA` with zero evidence records. Known clipping metadata remains available even with no records; missing event timestamps are still unknown, never filled from retrieval time. Historical traces that contain an undated `[]` placeholder retain their original status, records and hashes on restore, and unknown-time citations remain subject to the temporal verifier. The first virtual-host model attempt preceded this normalization fix and must not be presented as model qualification of the fixed adapter.

`--literal-query-guidance` is a default-off operator declaration for these known fixtures only. It supplies a compact model-visible literal-substring/minute interface and latest-request parameter interpretation; it does not discover connector semantics, authorize a call, rewrite pipe expressions, change window arguments or verify diagnosis. Do not enable it for a connector with different semantics. Its policy ID includes `literal-query-v1`; there is no environment or API-payload switch. Any rerun of an earlier fixture is a seen regression, and the original failure must remain visible.

`--shared-json-evidence` is a default-off, model-input-only representation of groups of canonical JSON record texts. It keeps every record/citation ID and references equal ts/level fields or equal shared JSON values, with an exact round-trip check before sending. Noncanonical, mixed, quarantined, single or unprofitable groups keep original strings. Broker/SQL/trace/verifier/report evidence stays original. The mode is labeled shared-json-v1, has no environment/API-payload switch and does not guarantee fewer tokens, lower latency or correct model interpretation. Qualify each frozen candidate without relaxing budgets; seen fixtures remain seen.
