import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTestDatabase, skipMysqlSuite, type TestDatabase } from '../testing/mysqlTestDb';
import { applyMigrations, backupDatabase, checkBackupIntegrity, restoreDatabase } from '../recovery/rehearsal';
import { MysqlTaskStore, TaskWorker } from '../tasks';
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
});
