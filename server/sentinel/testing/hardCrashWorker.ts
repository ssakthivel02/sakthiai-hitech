/** Fork-only synthetic recovery fixture. Never registered as an application worker. */
import mysql from 'mysql2';
import { drizzle } from 'drizzle-orm/mysql2';
import { assertSafeTarget } from '../../testing/mysqlTestDb';
import { MysqlTaskStore, TaskWorker } from '../../tasks';
import { MysqlSentinelStore } from '../store.mysql';
import { createSentinelInvestigateHandler } from '../handler';
import { FakeTools, goodModel, WS } from '../testkit';

async function main() {
  const [boundary, taskId] = process.argv.slice(2), url = new URL(process.env.TEST_DATABASE_URL ?? '');
  assertSafeTarget(url);
  if (!process.send || !['127.0.0.1', 'localhost'].includes(url.hostname) || !/^\/sakthi_it_[a-z0-9_]+$/.test(url.pathname) || !['tool-result', 'model-reservation', 'uncommitted-read'].includes(boundary ?? '') || !/^[a-f0-9-]{36}$/.test(taskId ?? '')) throw new Error('CRASH_FIXTURE_ARGUMENTS');
  const pool = mysql.createPool(url.toString()), db = drizzle(pool), store = new MysqlSentinelStore(async () => db), tasks = new MysqlTaskStore(async () => db), tools = new FakeTools();
  let scriptedCalls = 0;
  const pause = async (): Promise<never> => { process.send!({ kind: 'paused', pid: process.pid, boundary, scriptedCalls, toolCalls: tools.calls }); return new Promise<never>(() => {}); };
  const interruptedStore = new Proxy(store, { get(target, prop) { const value = Reflect.get(target, prop); if (typeof value !== 'function') return value;
    return async (...args: any[]) => { const out = await value.apply(target, args); if (boundary === 'tool-result' && prop === 'appendEvents' && args[2].some((e: any) => e.type === 'tool_result' && e.payload.status === 'OK')) await pause(); return out; };
  } });
  const interruptedTasks = new Proxy(tasks, { get(target, prop) { const value = Reflect.get(target, prop); if (typeof value !== 'function') return value;
    return async (...args: any[]) => { const out = await value.apply(target, args); if (boundary === 'model-reservation' && prop === 'checkpoint' && args[3]?.data?.modelCalls === 1) await pause(); return out; };
  } });
  const handler = createSentinelInvestigateHandler({ store: interruptedStore, mcp: { callTool: async () => { throw new Error('No live MCP'); } }, enabled: () => true,
    config: () => ({ policyTimeoutMs: 5000, toolAttemptTimeoutMs: 2000, maxModelCalls: 4, formatRetries: 1, cancelPollMs: 20 }), transportFor: () => boundary === 'uncommitted-read' ? { exec: async (tenant, tool, target) => { const out = await tools.exec(tenant, tool, target); await pause(); return out; } } : tools,
    modelFor: ctx => { if (ctx.task.id !== taskId || ctx.task.workspaceId !== WS) throw new Error('WRONG_OWNED_TASK'); const model = goodModel(); return { id: model.id, kind: model.kind, complete: async request => { scriptedCalls++; return model.complete(request); } }; } });
  try { await new TaskWorker({ store: interruptedTasks, handlers: { 'sentinel.investigate': handler }, owner: 'owned-crash-fixture', leaseMs: 2000 }).runOnce(); throw new Error('CRASH_BOUNDARY_NOT_REACHED'); }
  finally { await pool.promise().end(); }
}
main().catch(() => { process.send?.({ kind: 'failed', code: 'CRASH_FIXTURE_FAILED' }); process.exitCode = 1; });
