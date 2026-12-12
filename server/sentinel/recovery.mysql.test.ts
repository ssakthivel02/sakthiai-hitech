import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTestDatabase, skipMysqlSuite, type TestDatabase } from '../testing/mysqlTestDb';
import { applyMigrations, backupDatabase, checkBackupIntegrity, restoreDatabase } from '../recovery/rehearsal';
import { MysqlTaskStore, TaskRetryableError, TaskWorker } from '../tasks';
import { MysqlSentinelStore } from './store.mysql';
import { createSentinelInvestigateHandler } from './handler';
import { buildView } from './view';
import { verifyTrace } from './engine/trace';
import { FakeTools, goodModel, ID, OTHER_WS, WS, newRow } from './testkit';

/** Real SQL logical backup/restore and terminal recovery. Scripted model/backend only; no AI accuracy or hosted-connector claim. */
describe.skipIf(skipMysqlSuite())('populated Sentinel backup and terminal recovery', () => {
  const owned: TestDatabase[] = [];
  const fresh = async () => { const db = await createTestDatabase({ migrate: false }); owned.push(db); return db; };
  afterEach(async () => { const results = await Promise.allSettled(owned.splice(0).map(db => db.close())); expect(results.every(r => r.status === 'fulfilled')).toBe(true); });
  const config = () => ({ policyTimeoutMs: 5000, toolAttemptTimeoutMs: 2000, maxModelCalls: 8, formatRetries: 1, cancelPollMs: 20 });

  it.each([false, true])('restores the actual trace and reservation; terminal retry makes no calls (tampered=%s)', async tampered => {
    const source = await fresh(), migrations = await applyMigrations(source.url), getSource = async () => source.db;
    const store = new MysqlSentinelStore(getSource), tasks = new MysqlTaskStore(getSource), tools = new FakeTools(), scripted = goodModel();
    let scriptedCalls = 0;
    const handler = createSentinelInvestigateHandler({ store, mcp: { callTool: async () => { throw new Error('No live MCP in recovery control'); } }, enabled: () => true, config,
      transportFor: () => tools, modelFor: () => ({ id: scripted.id, kind: scripted.kind, complete: async request => { scriptedCalls++; return scripted.complete(request); } }) });
    await store.create(newRow());
    await store.recordAudit({ workspaceId: WS, investigationId: ID, actorUserId: 3, action: 'CREATE', detail: 'Synthetic Sentinel restore control' });
    const queued = await tasks.create({ workspaceId: WS, type: 'sentinel.investigate', input: { investigationId: ID }, maxAttempts: 3 });
    await store.attachTask(WS, ID, queued.task.id);
    expect((await new TaskWorker({ store: tasks, handlers: { 'sentinel.investigate': handler }, leaseMs: 30000 }).runOnce()).status).toBe('succeeded');
    const before = (await store.get(WS, ID))!, events = await store.readEvents(WS, ID), task = (await tasks.get(WS, queued.task.id))!, audit = await store.listAudit(WS, ID);
    expect(before).toMatchObject({ status: 'COMPLETED', outcome: 'DIAGNOSIS', label: 'DISK_FULL', verified: true });
    expect(verifyTrace(events, ID).ok).toBe(true); expect(scriptedCalls).toBe(3); expect(tools.calls).toHaveLength(2);
    expect(task).toMatchObject({ state: 'SUCCEEDED', attempt: 1, checkpoint: { modelCalls: 3 } });
    const backup = await backupDatabase(source.url, { migrationTags: migrations }); expect(checkBackupIntegrity(backup)).toEqual([]);
    for (const name of ['sentinelInvestigations', 'sentinelEvents', 'sentinelAudit', 'durableTasks']) expect(backup.tables.find(t => t.name === name)!.rowCount).toBeGreaterThan(0);
    const target = await fresh(), restored = await restoreDatabase(target.url, backup); expect(restored.ok).toBe(true); expect(restored.mismatches).toEqual([]);
    const getTarget = async () => target.db, recoveredStore = new MysqlSentinelStore(getTarget), recoveredTasks = new MysqlTaskStore(getTarget);
    expect(await recoveredStore.get(WS, ID)).toEqual(before); expect(await recoveredStore.readEvents(WS, ID)).toEqual(events);
    expect(await recoveredTasks.get(WS, queued.task.id)).toEqual(task); expect(await recoveredStore.listAudit(WS, ID)).toEqual(audit);
    expect(buildView((await recoveredStore.get(WS, ID))!, await recoveredStore.readEvents(WS, ID))).toEqual(buildView(before, events));
    expect(await recoveredStore.get(OTHER_WS, ID)).toBeNull(); expect(await recoveredStore.readEvents(OTHER_WS, ID)).toEqual([]); expect(await recoveredTasks.get(OTHER_WS, task.id)).toBeNull();
    // Simulate a task-finalization retry after restoring a completed trace; preserve the durable reservation.
    await target.pool.promise().execute("UPDATE durableTasks SET state = 'WAITING', retryAfter = DATE_SUB(NOW(3), INTERVAL 1 SECOND), leaseOwner = NULL, leaseExpiresAt = NULL, finishedAt = NULL WHERE id = ?", [task.id]);
    if (tampered) await target.pool.promise().execute('UPDATE sentinelEvents SET payloadJson = ? WHERE investigationId = ? AND workspaceId = ? AND seq = 0', ['{"tampered":true}', ID, WS]);
    let repeatedCalls = 0;
    const forbidden = () => { repeatedCalls++; throw new Error('Restored terminal work must not execute again'); };
    const recoveryHandler = createSentinelInvestigateHandler({ store: recoveredStore, mcp: { callTool: async () => forbidden() }, enabled: () => true, config, modelFor: forbidden, transportFor: forbidden });
    const replay = await new TaskWorker({ store: recoveredTasks, handlers: { 'sentinel.investigate': recoveryHandler }, leaseMs: 30000 }).runOnce();
    expect(replay.status).toBe(tampered ? 'failed' : 'succeeded'); expect(repeatedCalls).toBe(0);
    const after = (await recoveredTasks.get(WS, task.id))!; expect(after.checkpoint).toEqual(task.checkpoint); expect(after.attempt).toBe(2);
    if (tampered) { expect(after.failureClass).toBe('NON_RETRYABLE'); expect(after.errorMessage).toMatch(/stored investigation trace failed/); expect(verifyTrace(await recoveredStore.readEvents(WS, ID), ID).ok).toBe(false); }
    else { expect(after.state).toBe('SUCCEEDED'); expect(await recoveredStore.readEvents(WS, ID)).toEqual(events); expect(await recoveredStore.get(WS, ID)).toEqual(before); }
    const evidenceDir = process.env.SENTINEL_RECOVERY_EVIDENCE_DIR;
    if (evidenceDir) writeFileSync(path.join(evidenceDir, tampered ? 'tampered-restored-trace.json' : 'terminal-restored-trace.json'), JSON.stringify({ scope: 'Disposable SQL; scripted model/tools; completed-trace recovery only', migrations, sourceDatabase: source.name, restoredDatabase: target.name, backupManifest: backup.manifest, verifiedTables: restored.tables, investigation: before, events, taskBefore: task, audit, replay, taskAfter: after, repeatedCalls, foreignRowsVisible: false, managedDatabaseTouched: false }, null, 2) + '\n', { flag: 'wx' });
  }, 30000);

  it.each(['tool-result', 'model-reservation', 'reservation-budget'] as const)('restores an interrupted %s boundary without a fresh budget or completed-read replay', async boundary => {
    const source = await fresh(), migrations = await applyMigrations(source.url), getSource = async () => source.db;
    const store = new MysqlSentinelStore(getSource), tasks = new MysqlTaskStore(getSource), firstTools = new FakeTools();
    const configForBoundary = () => ({ ...config(), maxModelCalls: boundary === 'reservation-budget' ? 3 : 4 });
    let faulted = false, actualModelCalls = 0;
    const interruptedStore = new Proxy(store, { get(target, prop) {
      const value = Reflect.get(target, prop); if (typeof value !== 'function') return value;
      return async (...args: any[]) => { const result = await value.apply(target, args);
        if (boundary === 'tool-result' && prop === 'appendEvents' && !faulted && args[2].some((e: any) => e.type === 'tool_result' && e.payload.status === 'OK')) { faulted = true; throw new TaskRetryableError('Synthetic persisted tool acknowledgement loss', 'INTERNAL', 0); }
        return result;
      };
    } });
    const interruptedTasks = new Proxy(tasks, { get(target, prop) {
      const value = Reflect.get(target, prop); if (typeof value !== 'function') return value;
      return async (...args: any[]) => { const result = await value.apply(target, args);
        if (boundary !== 'tool-result' && prop === 'checkpoint' && !faulted && args[3]?.data?.modelCalls === 1) { faulted = true; throw new TaskRetryableError('Synthetic persisted reservation acknowledgement loss', 'INTERNAL', 0); }
        return result;
      };
    } });
    const modelFor = () => { const model = goodModel(); return { id: model.id, kind: model.kind, complete: async (request: Parameters<typeof model.complete>[0]) => { actualModelCalls++; return model.complete(request); } }; };
    const disabledMcp = { callTool: async () => { throw new Error('No live connector in interrupted restore control'); } };
    await store.create(newRow());
    const queued = await tasks.create({ workspaceId: WS, type: 'sentinel.investigate', input: { investigationId: ID }, maxAttempts: 2 }); await store.attachTask(WS, ID, queued.task.id);
    const firstHandler = createSentinelInvestigateHandler({ store: interruptedStore, mcp: disabledMcp, enabled: () => true, config: configForBoundary, modelFor, transportFor: () => firstTools });
    const interrupted = await new TaskWorker({ store: interruptedTasks, handlers: { 'sentinel.investigate': firstHandler }, owner: 'before-backup', backoffBaseMs: 0, backoffMaxMs: 0 }).runOnce();
    expect(interrupted.status).toBe('waiting'); expect(faulted).toBe(true);
    const taskBefore = (await tasks.get(WS, queued.task.id))!, before = (await store.get(WS, ID))!, eventsBefore = await store.readEvents(WS, ID), modelCallsBefore = actualModelCalls;
    expect(taskBefore).toMatchObject({ state: 'WAITING', attempt: 1, checkpoint: { modelCalls: 1 } }); expect(before.status).toBe('RUNNING'); expect(eventsBefore.some(e => e.type === 'run_end')).toBe(false);
    if (boundary === 'tool-result') { expect(firstTools.calls.map(c => c.tool)).toEqual(['logs.search']); expect(modelCallsBefore).toBe(1); expect(eventsBefore.some(e => e.type === 'tool_result')).toBe(true); }
    else { expect(firstTools.calls).toEqual([]); expect(modelCallsBefore).toBe(0); }
    const backup = await backupDatabase(source.url, { migrationTags: migrations }); expect(checkBackupIntegrity(backup)).toEqual([]);
    const target = await fresh(), restored = await restoreDatabase(target.url, backup); expect(restored.ok).toBe(true); expect(restored.mismatches).toEqual([]);
    const getTarget = async () => target.db, recoveredStore = new MysqlSentinelStore(getTarget), recoveredTasks = new MysqlTaskStore(getTarget);
    expect(await recoveredStore.get(WS, ID)).toEqual(before); expect(await recoveredStore.readEvents(WS, ID)).toEqual(eventsBefore); expect(await recoveredTasks.get(WS, taskBefore.id)).toEqual(taskBefore);
    // Same observation ids in a genuinely new backend would hide duplicate reads; make them distinct.
    const secondTools = new FakeTools(); secondTools.n = 100;
    const recoveryHandler = createSentinelInvestigateHandler({ store: recoveredStore, mcp: disabledMcp, enabled: () => true, config: configForBoundary, modelFor, transportFor: () => secondTools });
    const resumed = await new TaskWorker({ store: recoveredTasks, handlers: { 'sentinel.investigate': recoveryHandler }, owner: 'after-backup', backoffBaseMs: 0, backoffMaxMs: 0 }).runOnce(); expect(resumed.status).toBe('succeeded');
    const taskAfter = (await recoveredTasks.get(WS, taskBefore.id))!, after = (await recoveredStore.get(WS, ID))!, eventsAfter = await recoveredStore.readEvents(WS, ID);
    expect(taskAfter).toMatchObject({ state: 'SUCCEEDED', attempt: 2, checkpoint: { modelCalls: boundary === 'model-reservation' ? 4 : 3 } });
    expect(after).toMatchObject(boundary === 'reservation-budget' ? { outcome: 'ABSTAIN', verified: false } : { outcome: 'DIAGNOSIS', label: 'DISK_FULL', verified: true });
    expect(actualModelCalls).toBe(boundary === 'reservation-budget' ? 2 : 3); expect([...firstTools.calls, ...secondTools.calls].map(c => c.tool)).toEqual(['logs.search', 'metrics.query']);
    expect(verifyTrace(eventsAfter, ID).ok).toBe(true); expect(eventsAfter.slice(0, eventsBefore.length)).toEqual(eventsBefore); expect(eventsAfter.filter(e => e.type === 'final')).toHaveLength(1);
    expect(await recoveredStore.get(OTHER_WS, ID)).toBeNull(); expect(await recoveredTasks.get(OTHER_WS, taskBefore.id)).toBeNull();
    const evidenceDir = process.env.SENTINEL_RECOVERY_EVIDENCE_DIR;
    if (evidenceDir) writeFileSync(path.join(evidenceDir, 'interrupted-' + boundary + '.json'), JSON.stringify({ scope: 'Disposable real SQL logical restore after simulated acknowledgement loss; scripted model/tools, no process kill or live provider', boundary, migrations, sourceDatabase: source.name, restoredDatabase: target.name, backupManifest: backup.manifest, verifiedTables: restored.tables, investigationBefore: before, investigationAfter: after, eventsBefore, eventsAfter, taskBefore, taskAfter, modelCallsBefore, actualModelCalls, firstReads: firstTools.calls, resumedReads: secondTools.calls, genuineModelCalls: 0, managedDatabaseTouched: false }, null, 2) + '\n', { flag: 'wx' });
  }, 30000);

  it.each(['tool-result', 'model-reservation', 'uncommitted-read'] as const)('resumes after SIGKILL and logical restore at %s with the original lease and budget', async boundary => {
    const source = await fresh(), migrations = await applyMigrations(source.url), store = new MysqlSentinelStore(async () => source.db), tasks = new MysqlTaskStore(async () => source.db);
    await store.create(newRow()); const queued = await tasks.create({ workspaceId: WS, type: 'sentinel.investigate', input: { investigationId: ID }, maxAttempts: 2 }); await store.attachTask(WS, ID, queued.task.id);
    const child = fork(fileURLToPath(new URL('./testing/hardCrashWorker.ts', import.meta.url)), [boundary, queued.task.id], { execArgv: ['--import', 'tsx'], env: { ...process.env, TEST_DATABASE_URL: source.url }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const paused = await new Promise<{ kind: string; pid: number; boundary: string; scriptedCalls: number; toolCalls: Array<{ tool: string }> }>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('CRASH_FIXTURE_PAUSE_TIMEOUT')), 15000);
        child.once('error', () => reject(new Error('CRASH_FIXTURE_START_FAILED')));
        child.once('exit', () => reject(new Error('CRASH_FIXTURE_EXITED_BEFORE_PAUSE')));
        child.on('message', (message: any) => { if (message.kind === 'paused') resolve(message); else reject(new Error('CRASH_FIXTURE_FAILED')); });
      });
      clearTimeout(timer); expect(paused.pid).toBe(child.pid); expect(paused.boundary).toBe(boundary);
      expect(child.kill('SIGKILL')).toBe(true); expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
      const taskBefore = (await tasks.get(WS, queued.task.id))!, before = (await store.get(WS, ID))!, eventsBefore = await store.readEvents(WS, ID);
      expect(taskBefore).toMatchObject({ state: 'RUNNING', attempt: 1, leaseOwner: 'owned-crash-fixture', checkpoint: { modelCalls: 1 } }); expect(before.status).toBe('RUNNING');
      expect(eventsBefore.some(e => e.type === 'run_end')).toBe(false); expect(paused.scriptedCalls).toBe(boundary === 'model-reservation' ? 0 : 1);
      expect(paused.toolCalls.map(c => c.tool)).toEqual(boundary === 'model-reservation' ? [] : ['logs.search']);
      expect(eventsBefore.some(e => e.type === 'tool_result')).toBe(boundary === 'tool-result');
      const backup = await backupDatabase(source.url, { migrationTags: migrations }), target = await fresh(), restored = await restoreDatabase(target.url, backup); expect(restored.ok).toBe(true);
      const recoveredStore = new MysqlSentinelStore(async () => target.db), recoveredTasks = new MysqlTaskStore(async () => target.db);
      expect(await recoveredTasks.get(WS, taskBefore.id)).toEqual(taskBefore); expect(await recoveredStore.readEvents(WS, ID)).toEqual(eventsBefore);
      const waitMs = Math.max(0, taskBefore.leaseExpiresAt!.getTime() - Date.now() + 100); expect(waitMs).toBeLessThan(5000); await new Promise(resolve => setTimeout(resolve, waitMs));
      // No SQL edits to release the lease, reset attempt or refund reserved budget.
      const resumedTools = new FakeTools(); resumedTools.n = 100; let resumedModelCalls = 0;
      const model = goodModel(), handler = createSentinelInvestigateHandler({ store: recoveredStore, mcp: { callTool: async () => { throw new Error('No live MCP'); } }, enabled: () => true, config: () => ({ ...config(), maxModelCalls: 4 }), transportFor: () => resumedTools,
        modelFor: () => ({ id: model.id, kind: model.kind, complete: async request => { resumedModelCalls++; return model.complete(request); } }) });
      expect((await new TaskWorker({ store: recoveredTasks, handlers: { 'sentinel.investigate': handler }, owner: 'after-hard-restore', leaseMs: 2000 }).runOnce()).status).toBe('succeeded');
      const taskAfter = (await recoveredTasks.get(WS, taskBefore.id))!, after = (await recoveredStore.get(WS, ID))!, eventsAfter = await recoveredStore.readEvents(WS, ID);
      expect(taskAfter).toMatchObject({ state: 'SUCCEEDED', attempt: 2, checkpoint: { modelCalls: boundary === 'model-reservation' ? 4 : 3 } }); expect(paused.scriptedCalls + resumedModelCalls).toBe(3);
      expect([...paused.toolCalls, ...resumedTools.calls].map(c => c.tool)).toEqual(boundary === 'uncommitted-read' ? ['logs.search', 'logs.search', 'metrics.query'] : ['logs.search', 'metrics.query']); expect(after).toMatchObject({ outcome: 'DIAGNOSIS', label: 'DISK_FULL', verified: true });
      expect(eventsAfter.slice(0, eventsBefore.length)).toEqual(eventsBefore); expect(verifyTrace(eventsAfter, ID).ok).toBe(true); expect(eventsAfter.filter(e => e.type === 'final')).toHaveLength(1);
      const evidenceDir = process.env.SENTINEL_RECOVERY_EVIDENCE_DIR;
      if (evidenceDir) writeFileSync(path.join(evidenceDir, 'hard-crash-' + boundary + '.json'), JSON.stringify({ scope: 'Actual owned test-worker SIGKILL; disposable same-version SQL backup/restore; scripted model and tools, no real provider or managed system', boundary, childPid: child.pid, exit: await exited, paused, sourceDatabase: source.name, restoredDatabase: target.name, backupManifest: backup.manifest, verifiedTables: restored.tables, taskBefore, taskAfter, investigationBefore: before, investigationAfter: after, eventsBefore, eventsAfter, leaseWaitMs: waitMs, leaseOrBudgetResetBySQL: false, resumedModelCalls, resumedReads: resumedTools.calls, genuineModelCalls: 0 }, null, 2) + '\n', { flag: 'wx' });
    } finally { if (timer) clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } }
  }, 30000);
});
