import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { qualificationActionSchema } from './actionSchema';
import { startQueryLab } from './queryLab';
import { buildPrompt } from '../engine/llm_contract';
import { Broker } from '../engine/broker';
import { GatewayPolicy } from '../engine/gateway_policy';
import { MockModelTransport } from '../engine/model_transport';
import { caseFromRecord } from '../caseDoc';
import { FakeTools, newRow } from '../testkit';
import { DEFAULT_TAXONOMY } from '../taxonomy';
import type { PolicyView } from '../engine/types';
const fresh = (): PolicyView => ({ case: caseFromRecord(newRow() as never), history: [], calls_left: 5, steps_left: 8, virtual_ms_left: 10000, force_final: false, taxonomy: { ...DEFAULT_TAXONOMY } });
const messages = (v: PolicyView) => { const p = buildPrompt(v); return [{ role: 'system', content: p.system }, { role: 'user', content: p.user }]; };
const branches = (v: PolicyView, queryTools = ['logs.search']) => qualificationActionSchema(messages(v), queryTools).anyOf as Array<any>;

describe('operator-only query-capable qualification schema', () => {
  it('does not enable arguments unless the operator explicitly selects a query tool', () => {
    expect(branches(fresh(), []).filter(b => b.properties.type.const === 'CALL').every(b => !b.properties.args)).toBe(true);
    const logs = branches(fresh()).find(b => b.properties.tool?.const === 'logs.search');
    expect(logs.properties.args.anyOf[0]).toMatchObject({ required: ['query'], properties: { query: { maxLength: 200 }, window_min: { type: 'integer', minimum: 1, maximum: 120 } }, additionalProperties: false });
  });
  it('retains query calls after the default is cached, without re-executing an identical parameterized request', async () => {
    const v = fresh(), fake = new FakeTools(), seen: unknown[] = [];
    const broker = new Broker(v.case, { exec: (tenant, tool, target, opts) => { seen.push(opts?.args); return fake.exec(tenant, tool, target); } });
    const first = await broker.callAsync({ tool: 'logs.search', target: 'orders-db' }); v.history.push(first);
    const queryBranch = branches(v).find(b => b.properties.tool?.const === 'logs.search' && b.properties.target.const === 'orders-db');
    expect(queryBranch.required).toContain('args');
    const raw = JSON.stringify({ type: 'CALL', tool: 'logs.search', target: 'orders-db', args: { query: 'request-r17', window_min: 5 }, rationale: 'Read the matching request', hypotheses: [] });
    const model = new MockModelTransport(() => raw), policy = new GatewayPolicy(model, { maxModelCalls: 2, formatRetries: 0 });
    const decision = await policy.next(v); if (decision.type !== 'CALL') throw Error('Expected read');
    const second = await broker.callAsync(decision.request); v.history.push(second);
    expect(seen).toEqual([undefined, { query: 'request-r17', window_min: 5 }]); expect(second.replayed).toBe(false);
    await expect(policy.next(v)).rejects.toThrow('request already cached'); expect(seen).toHaveLength(2);
  });
  it.each(['force', 'calls', 'steps', 'time'])('cannot add query calls beyond the %s boundary', boundary => {
    const v = fresh(); if (boundary === 'force') v.force_final = true; if (boundary === 'calls') v.calls_left = 0; if (boundary === 'steps') v.steps_left = 0; if (boundary === 'time') v.virtual_ms_left = 0;
    expect(branches(v).some(b => b.properties.type.const === 'CALL')).toBe(false);
  });
  it('rejects write-tool opt-ins and altered target guidance', () => {
    const v = fresh(); v.case.allowed_tools.push('service.restart');
    expect(() => branches(v, ['service.restart'])).toThrow('QUERY_TOOL_NOT_ALLOWED');
    const m = messages(fresh()), state = JSON.parse(m[1]!.content); state.tool_policy.allowed_targets.push('foreign-target'); m[1]!.content = JSON.stringify(state);
    expect(() => qualificationActionSchema(m, ['logs.search'])).toThrow('TARGET_GUIDANCE');
  });
  it('offers abstention but no diagnosis without the existing structural minimum', () => {
    const finals = branches(fresh()).filter(b => b.properties.type.const === 'FINAL');
    expect(finals.map(b => b.properties.outcome.const)).toEqual(['ABSTAIN']);
  });
  it('fails closed rather than truncating an oversized evidence schema', () => {
    const m = messages(fresh()), v = JSON.parse(m[1]!.content); v.history = [{ request: { tool: 'logs.search', target: 'orders-db' }, status: 'OK', records: Array.from({ length: 300 }, (_, i) => ({ rid: String(i).padEnd(80, 'x'), text: 'observed', ts: '2026-10-01T10:00:00Z', level: 'INFO' })) }];
    // Recompute trusted default guidance for this synthetic envelope rather than bypassing its check.
    v.tool_policy.uncached_default_requests = v.tool_policy.uncached_default_requests.filter((r: any) => !(r.tool === 'logs.search' && r.target === 'orders-db')); m[1]!.content = JSON.stringify(v);
    expect(() => qualificationActionSchema(m, ['logs.search'])).toThrow('SCHEMA_LIMIT');
  });
});

describe('physical synthetic quota/query fixture, without a model', () => {
  it('requires a scoped query to find the actual rejected request behind recent healthy traffic', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sentinel-query-lab-')); const lab = await startQueryLab(dir);
    try {
      await lab.setup(); const tail = lab.search({}); expect(tail).toHaveLength(8); expect(tail.every(r => !r.text.includes('upload-r17'))).toBe(true);
      const matches = lab.search({ q: 'upload-r17', window: 5 }); expect(matches).toHaveLength(1); expect(JSON.parse(matches[0]!.text)).toMatchObject({ request_id: 'upload-r17', status: 507 });
      const metrics = JSON.parse(lab.metrics().text); expect(metrics.usedBytes).toBe(16384); expect(metrics.applicationQuotaBytes).toBe(16384); expect(metrics.hostAvailableBytes).toBeGreaterThan(16384);
      expect(lab.search({ q: "'; DROP TABLE unrelated; --", window: 5 })).toEqual([]);
    } finally { await lab.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('rejects malformed query/window values before reading a diagnostic result', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sentinel-query-lab-')); const lab = await startQueryLab(dir);
    try { expect(() => lab.search({ q: ['not text'] })).toThrow('QUERY_TYPE'); for (const window of [0, 121, 1.5, '5']) expect(() => lab.search({ window })).toThrow('WINDOW_RANGE'); }
    finally { await lab.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
