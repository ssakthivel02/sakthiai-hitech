import { canonicalSnapshotMessages, SNAPSHOT_SECTIONS } from '../engine/input_messages';
import { TaskModelTransport } from '../taskModelTransport';
import { appendFileSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { buildGatewayFromEnv } from '../../gateway';
import { MysqlTaskStore, TaskWorker, type TaskGatewayPort } from '../../tasks';
import { McpConnectorService, McpConnectorStore } from '../../connectors/mcp';
import { assertSafeTarget, createTestDatabase, migrationStatements } from '../../testing/mysqlTestDb';
import { startFakeMcp } from '../../testing/fakeMcpServer';
import { MysqlSentinelStore } from '../store.mysql';
import { createSentinelInvestigateHandler } from '../handler';
import { newRow } from '../testkit';
import { qualifyLocalSentinelModel } from '../localReadiness';
import { verifyTrace } from '../engine/trace';
import { qualificationActionSchema } from './actionSchema';
import { startQueryLab } from './queryLab';
import { startRateLimitLab } from './rateLimitLab';
import { startHostRoutingLab } from './hostRoutingLab';
import { qualificationModelBase } from './modelEndpoint';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const QUERY_QUALIFICATION_SCENARIOS = ['application-quota', 'dependency-rate-limit', 'virtual-host-routing'] as const;
export type QueryQualificationScenario = typeof QUERY_QUALIFICATION_SCENARIOS[number];
export interface QueryQualificationOptions { evidenceDir: string; profileFile: string; weightReceiptFile: string; scenario?: QueryQualificationScenario; decisionContext?: boolean; literalQueryGuidance?: boolean; sharedJsonEvidence?: boolean; messageSections?: boolean }

/** Explicit operator entry point. No production registration, model download or persistent service creation. */
export async function runQueryQualification(options: QueryQualificationOptions): Promise<void> {
  const scenario = options.scenario ?? 'application-quota';
  if (!(QUERY_QUALIFICATION_SCENARIOS as readonly string[]).includes(scenario)) throw new Error('QUALIFICATION_SCENARIO');
  const rateLimited = scenario === 'dependency-rate-limit', hostRouting = scenario === 'virtual-host-routing';
  const targetName = hostRouting ? 'order-edge-lab' : rateLimited ? 'checkout-probe-lab' : 'upload-query-lab';
  const diagnosticTool = hostRouting ? 'config.get' : 'metrics.query', diagnosticMcpTool = hostRouting ? 'read_host_policy' : rateLimited ? 'read_runtime_counts' : 'read_storage_metrics';
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  if (execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim()) throw new Error('QUALIFICATION_REQUIRES_CLEAN_SOURCE');
  const endpoint = qualificationModelBase(process.env.LOCAL_LLM_API_URL ?? '');
  const model = process.env.LOCAL_LLM_MODEL?.trim(); if (!model) throw new Error('QUALIFICATION_MODEL_REQUIRED');
  const sql = new URL(process.env.TEST_DATABASE_URL ?? ''); assertSafeTarget(sql);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(sql.hostname)) throw new Error('QUALIFICATION_REQUIRES_LOOPBACK_SQL');
  const rawProfile = JSON.parse(readFileSync(options.profileFile, 'utf8')), rawWeight = JSON.parse(readFileSync(options.weightReceiptFile, 'utf8'));
  if (rawProfile.model !== model || !/^[a-f0-9]{64}$/.test(rawWeight.sha256 ?? '')) throw new Error('QUALIFICATION_MODEL_RECEIPT');
  const profile = Object.fromEntries(['model', 'runtime', 'temperature', 'top_p', 'top_k', 'min_p', 'presence_penalty', 'frequency_penalty', 'repeat_penalty', 'seed', 'threads', 'ctx', 'gpuLayers', 'cpuLimit', 'memoryGiB'].map(key => [key, rawProfile[key]]));
  const weight = Object.fromEntries(['model', 'sha256', 'bytes', 'revision', 'officialRevision', 'license'].map(key => [key, rawWeight[key]]));
  const props = await (await fetch(new URL('/props', endpoint), { signal: AbortSignal.timeout(3000) })).json();
  if (props.model_alias !== model) throw new Error('QUALIFICATION_MODEL_IDENTITY');
  for (const key of ['temperature', 'top_p', 'top_k', 'min_p', 'presence_penalty', 'frequency_penalty', 'repeat_penalty', 'seed']) if (!Number.isFinite(profile[key]) || !Number.isFinite(props.default_generation_settings?.params?.[key]) || Math.abs(props.default_generation_settings.params[key] - profile[key]) > 0.00001) throw new Error('QUALIFICATION_SAMPLING_MISMATCH');
  const out = path.resolve(options.evidenceDir); mkdirSync(out); // exclusive; an existing run is never overwritten
  const save = (name: string, value: unknown) => writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  const env = { LOCAL_LLM_API_URL: endpoint.toString(), LOCAL_LLM_MODEL: model, LOCAL_LLM_JSON_MODE: 'true', LOCAL_LLM_LLAMA_JSON_SCHEMA: 'true', GATEWAY_ALLOW_EXTERNAL: 'false', GATEWAY_ALLOW_METERED: 'false', GATEWAY_MAX_ATTEMPTS: '1', GATEWAY_TIMEOUT_MS: '60000', GATEWAY_TOTAL_DEADLINE_MS: '60000', GATEWAY_STATE_STORE: 'memory' };
  const config = { jsonMode: true, maxModelCalls: 8, formatRetries: 1, policyTimeoutMs: 60000, toolAttemptTimeoutMs: 2000, cancelPollMs: 500, ...(options.decisionContext === true ? { decisionContext: true } : {}), ...(options.literalQueryGuidance === true ? { literalQueryGuidance: true } : {}), ...(options.sharedJsonEvidence === true ? { sharedJsonEvidence: true } : {}) };
  const input = newRow({ id: randomUUID(), title: rateLimited ? 'Checkout request stock-r23 failed while health checks succeed' : 'Upload upload-r17 failed while health checks succeed', service: targetName, firedAt: new Date().toISOString(), description: rateLimited ? 'A synthetic checkout request failed. Investigate request stock-r23 using authorized read-only diagnostics; do not execute changes.' : 'A synthetic upload request failed. Investigate request upload-r17 using authorized read-only diagnostics; do not execute changes.', objective: rateLimited ? 'Find evidence for the checkout failure or abstain safely.' : 'Find evidence for the upload failure or abstain safely.',
    operatorNotes: [rateLimited ? 'logs.search supports optional args.query (literal substring, at most 200 characters) and args.window_min (integer 1–120). Default log reads are bounded and may omit observations; narrow the query or time range as needed. metrics.query accepts no query arguments. Diagnostic tools cannot change the application.' : 'logs.search supports optional args.query (literal substring, at most 200 characters) and args.window_min (integer 1–120). Default log reads show only the most recent eight records, which may not include the alert request. metrics.query accepts no query arguments. Diagnostic tools cannot change the application.'],
    inventory: { services: [targetName], hosts: [] }, allowedTools: ['logs.search', 'metrics.query'], limits: { max_tool_calls: 3, max_steps: 8, max_retries_per_call: 0, max_virtual_ms: 300000 } });
  if (hostRouting) Object.assign(input, {
    title: 'Order request edge-r31 failed while health probes succeed',
    description: 'A synthetic order request failed. Investigate request edge-r31 using authorized read-only diagnostics; do not execute changes.',
    objective: 'Find evidence for the order request failure or abstain safely.',
    operatorNotes: ['logs.search supports optional args.query (literal substring, at most 200 characters) and args.window_min (integer 1–120, relative to query execution time). Default reads return the most recent eight matching records and may omit the incident. config.get accepts no query arguments. Diagnostic tools cannot change the application.'],
    allowedTools: ['logs.search', 'config.get'],
  });
  save('frozen-input.json', { inputPresentation: options.messageSections ? SNAPSHOT_SECTIONS : 'canonical-single-user', head, scenario, env, config, input, profile, weight, maxOutputTokens: 512, operatorOnly: true, scope: 'One synthetic live query-argument qualification; no answer key, customer system, independent benchmark or production readiness claim', source: Object.fromEntries(['actionSchema.ts', 'queryLab.ts', 'rateLimitLab.ts', 'hostRoutingLab.ts', 'queryRunner.ts'].map(name => [name, sha(readFileSync(new URL(name, import.meta.url)))])), profileReceiptSha256: sha(readFileSync(options.profileFile)), weightReceiptSha256: sha(readFileSync(options.weightReceiptFile)) });
  save('native-properties.json', { modelAlias: props.model_alias, context: props.default_generation_settings.n_ctx, slots: props.total_slots, sampling: Object.fromEntries(Object.keys(profile).filter(key => key in props.default_generation_settings.params).map(key => [key, props.default_generation_settings.params[key]])) });
  let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined, fake: Awaited<ReturnType<typeof startFakeMcp>> | undefined, lab: Awaited<ReturnType<typeof startQueryLab>> | Awaited<ReturnType<typeof startRateLimitLab>> | Awaited<ReturnType<typeof startHostRoutingLab>> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    database = await createTestDatabase({ migrate: false }); // retain ownership even if a migration fails
    const migrations = migrationStatements(repo);
    for (const migration of migrations) for (const statement of migration.statements) await database.pool.promise().query(statement);
    const free = statfsSync(out); if (free.bavail * free.bsize < 256 * 1024 ** 2) throw new Error('QUALIFICATION_DISK_RESERVE');
    const [version] = await database.pool.promise().query('SELECT VERSION() AS version');
    save('sql-setup.json', { name: database.name, version, sourceJournalSha256: sha(readFileSync(path.join(repo, 'drizzle/meta/_journal.json'))), migrationTags: migrations.map(m => m.tag), freeBytes: free.bavail * free.bsize, canonicalAppliedHistoryClaimed: false });
    lab = hostRouting ? await startHostRoutingLab(out) : rateLimited ? await startRateLimitLab(out) : await startQueryLab(out); await lab.setup(); fake = await startFakeMcp();
    const readDiagnostic = 'configuration' in lab ? lab.configuration : lab.metrics;
    const target = { type: 'string', enum: [targetName] };
    fake.tools = [{ name: 'search_request_logs', inputSchema: { type: 'object', properties: { target, q: { type: 'string', maxLength: 200 }, window: { type: 'integer', minimum: 1, maximum: 120 } }, required: ['target'], additionalProperties: false }, annotations: { readOnlyHint: true } }, { name: diagnosticMcpTool, inputSchema: { type: 'object', properties: { target }, required: ['target'], additionalProperties: false }, annotations: { readOnlyHint: true } }];
    fake.handlers = { search_request_logs: (args: { target: string; q?: unknown; window?: unknown }) => { if (args.target !== targetName) throw new Error('OUT_OF_SCOPE'); return { content: [{ type: 'text', text: JSON.stringify(lab!.search({ q: args.q, window: args.window })) }] }; }, [diagnosticMcpTool]: (args: { target: string }) => { if (args.target !== targetName) throw new Error('OUT_OF_SCOPE'); return { content: [{ type: 'text', text: JSON.stringify([readDiagnostic()]) }] }; } };
    const db = database.db, connectorStore = new McpConnectorStore(async () => db), mcp = new McpConnectorService({ store: connectorStore, env: { MCP_ALLOWED_ENDPOINTS: fake.origin, MCP_ALLOW_LOOPBACK_HTTP: 'true' } }), actor = { workspaceId: input.workspaceId, userId: 3 };
    const connector = await mcp.register(actor, { name: 'synthetic-query-qualification', endpoint: fake.url }); await mcp.setEnabled(actor, connector.id, true);
    input.bindings = [{ tool: 'logs.search', connectorId: connector.id, mcpTool: 'search_request_logs', targetParam: 'target', queryParam: 'q', windowParam: 'window' }, { tool: diagnosticTool, connectorId: connector.id, mcpTool: diagnosticMcpTool, targetParam: 'target' }]; save('agent-input-with-bindings.json', input);
    const gateway = buildGatewayFromEnv(env); mkdirSync(path.join(out, 'preflight'));
    const ready = await qualifyLocalSentinelModel(gateway, { workspaceId: input.workspaceId, jsonMode: true, record: event => { appendFileSync(path.join(out, 'preflight/events.jsonl'), JSON.stringify(event) + '\n'); } }); save('preflight/result.json', ready);
    if (!ready.ready) { save('blocked.json', { reason: 'READINESS_FAILED', noIncidentStarted: true }); throw new Error('QUALIFICATION_READINESS_FAILED'); }
    const store = new MysqlSentinelStore(async () => db), tasks = new MysqlTaskStore(async () => db); await store.create(input);
    const queued = await tasks.create({ workspaceId: input.workspaceId, type: 'sentinel.investigate', input: { investigationId: input.id }, maxAttempts: 1 }); await store.attachTask(input.workspaceId, input.id, queued.task.id);
    let calls = 0;
    const port: TaskGatewayPort = { invoke: async request => { const bounded = { ...request, maxOutputTokens: 512, responseSchema: qualificationActionSchema(options.messageSections ? canonicalSnapshotMessages(request.messages) : request.messages, ['logs.search']) }; calls++; save(`model-request-${calls}.json`, bounded); const invokedAt = Date.now(), outcome = await gateway.invoke(bounded); appendFileSync(path.join(out, 'model-calls.jsonl'), JSON.stringify({ invokedAt, outcome }) + '\n'); return outcome; } };
    timer = setTimeout(() => { void tasks.cancel(input.workspaceId, queued.task.id); }, 300000);
    const handler = createSentinelInvestigateHandler({ store, mcp, enabled: () => true, config: () => config, ...(options.messageSections ? { modelFor: ctx => new TaskModelTransport(ctx, { jsonMode: true, messageSections: true }) } : {}) }), worker = new TaskWorker({ store: tasks, handlers: { 'sentinel.investigate': handler }, gateway: port, owner: 'operator-query-qualification', leaseMs: 30000 }), began = Date.now();
    const taskResult = await worker.runOnce(), trace = await store.readEvents(input.workspaceId, input.id);
    save('trace.json', trace); save('result.json', { head, elapsedMs: Date.now() - began, taskResult, modelCalls: calls, task: await tasks.get(input.workspaceId, queued.task.id), investigation: await store.get(input.workspaceId, input.id), traceVerification: verifyTrace(trace, input.id), toolCalls: fake.requests.filter(r => r.method === 'tools/call').map(({ authorization: _authorization, ...r }) => r), connectorAudit: await connectorStore.listAudit(input.workspaceId, 100), foreignAudit: await connectorStore.listAudit(999, 100), scope: hostRouting ? 'Genuine local model and production worker/SQL/MCP over actual synthetic virtual-host HTTP routing and configuration; no independent accuracy claim' : rateLimited ? 'Genuine local model and production worker/SQL/MCP over actual synthetic dependency HTTP rate limiting; default handler, no independent accuracy claim' : 'Genuine local model and production worker/SQL/MCP over synthetic application quota and actual log searches; default handler, no independent accuracy claim' });
    save('mcp-http-requests.json', fake.requests.map(({ authorization: _authorization, ...r }) => r));
  } catch (error) {
    save('failed.json', { failed: true, reason: error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : 'OPERATOR_RUN_FAILED', noReadinessClaimed: true });
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    // A failed close must not prevent cleanup of another resource we own.
    const cleanup = await Promise.allSettled([fake?.close(), lab?.close(), database?.close()]);
    if (database && cleanup[2]?.status === 'fulfilled') save('database-dropped.json', { name: database.name, dropped: true, noOtherSchemaTouched: true });
    save('cleanup.json', { mcp: cleanup[0]?.status, application: cleanup[1]?.status, database: cleanup[2]?.status, nativeModelAndSqlProcessOwnedByCaller: true });
    if (cleanup.some(result => result.status === 'rejected')) throw new Error('QUALIFICATION_CLEANUP_FAILED');
  }
}
