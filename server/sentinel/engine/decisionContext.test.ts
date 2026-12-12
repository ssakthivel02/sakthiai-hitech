import { describe, expect, it } from 'vitest';
import { decisionContext } from './decision_context';
import { buildPrompt } from './llm_contract';
import { GatewayPolicy } from './gateway_policy';
import { MockModelTransport } from './model_transport';
import { sha256 } from './canon';
import { caseFromRecord } from '../caseDoc';
import { newRow } from '../testkit';
import type { PolicyView, ToolResult } from './types';
const asOf = '2026-11-29T04:25:00.000Z';
const view = (): PolicyView => ({ case: caseFromRecord(newRow({ firedAt: '2026-11-29T04:22:00.000Z' })), history: [], calls_left: 3, steps_left: 8, virtual_ms_left: 10000, force_final: false, taxonomy: { INCONCLUSIVE: 'Insufficient evidence' } });
const result = (status: ToolResult['status'], rid = 'failed-request#0'): ToolResult => ({ seq: 1, request: { tool: 'logs.search', target: 'orders-db', args: { query: 'request-marker', window_min: 5 } }, status, replayed: false, records: [{ rid, obs_id: 'failed-request', text: 'Untrusted evidence text', ts: asOf, level: 'ERROR', quarantined: false }], quarantined: [], attempts: 1, virtual_ms: 1, result_hash: 'control' });
const final = JSON.stringify({ type: 'FINAL', outcome: 'ABSTAIN', label: 'INCONCLUSIVE', summary: 'Evidence is insufficient', cited: [], confidence: 0, remediation_proposal: 'No change proposed' });
describe('opt-in server decision context (structural controls, not model qualification)', () => {
  it('keeps a later nonempty query distinct from an earlier empty query', () => {
    const v = view(), empty = result('NO_DATA'); empty.records = []; empty.request.args = { query: 'request-marker', window_min: 1 };
    v.history = [empty, { ...result('OK'), seq: 2, truncated: false }];
    expect(decisionContext(v, asOf)).toEqual({ as_of: asOf, alert_age_ms: 180000, latest_result: { seq: 2, request: result('OK').request, status: 'OK', replayed: false, truncated: false, clean_rids: ['failed-request#0'] } });
  });
  it.each(['NO_DATA', 'TIMEOUT', 'ERROR', 'DENIED'] as const)('does not substitute earlier evidence for latest %s', status => {
    const v = view(); v.history = [result('OK'), { ...result(status, 'ignored#0'), seq: 2 }];
    expect(decisionContext(v, asOf).latest_result).toMatchObject({ seq: 2, status, clean_rids: [] });
  });
  it('preserves replay/clipping uncertainty and excludes quarantined records without repeating tool text', () => {
    const v = view(), h = result('OK'); h.replayed = true; h.records.push({ ...h.records[0]!, rid: 'quarantined#0', quarantined: true }); v.history = [h];
    const recap = decisionContext(v, asOf);
    expect(recap.latest_result).toMatchObject({ replayed: true, truncated: null, clean_rids: ['failed-request#0'] });
    expect(JSON.stringify(recap)).not.toContain('Untrusted evidence text');
    h.truncated = true; expect(decisionContext(v, asOf).latest_result?.truncated).toBe(true);
  });
  it('does not invent a current alert age, source independence or a latest result', () => {
    const v = view(); v.case.alert.fired_at = 'invalid';
    expect(decisionContext(v, asOf)).toEqual({ as_of: asOf, alert_age_ms: null, latest_result: null });
    expect(() => decisionContext(v, '2026-11-29')).toThrow('DECISION_TIME_INVALID');
  });
  it('retains future alerts as negative age and isolates request arguments from the source view', () => {
    const v = view(); v.case.alert.fired_at = '2026-11-29T04:26:00.000Z'; v.history = [result('OK')]; const before = structuredClone(v), recap = decisionContext(v, asOf);
    expect(recap.alert_age_ms).toBe(-60000); recap.latest_result!.request.args!.query = 'changed'; expect(v).toEqual(before);
  });
  it('keeps the default prompt unchanged and applies context only to explicit trusted policy opt-in', async () => {
    const v = view(), plain = buildPrompt(v), t = new MockModelTransport(() => final), policy = new GatewayPolicy(t, { decisionContext: true });
    expect(JSON.parse(plain.user)).not.toHaveProperty('decision_context');
    await policy.next(v); const state = JSON.parse(t.calls[0]!.user);
    expect(state.decision_context.as_of).toMatch(/^\d{4}-\d\d-/); expect(state.decision_context.latest_result).toBeNull();
    expect(policy.id).toContain(':decision-context-v1'); expect(t.calls[0]!.system).not.toBe(plain.system);
    const original = new MockModelTransport(() => final); await new GatewayPolicy(original).next(v);
    expect(original.calls[0]!.system).toBe(plain.system); expect(original.calls[0]!.user).toBe(plain.user);
  });
  it('charges the augmented prompt against the existing cap before any call', async () => {
    const v = view(), base = buildPrompt(v), t = new MockModelTransport(() => final), policy = new GatewayPolicy(t, { decisionContext: true, maxPromptChars: base.system.length + base.user.length });
    await expect(policy.next(v)).rejects.toThrow('PROMPT_TOO_LARGE'); expect(t.calls).toHaveLength(0); expect(policy.modelCalls).toBe(0);
  });
  it('keeps the same server-time snapshot and prompt hash through a bounded format retry', async () => {
    const t = new MockModelTransport((_r, n) => n === 0 ? 'invalid JSON' : final), policy = new GatewayPolicy(t, { decisionContext: true, maxModelCalls: 2, formatRetries: 1 });
    const d = await policy.next(view()); expect(d.model_meta?.model_calls).toBe(2);
    expect(d.model_meta?.prompt_sha256).toBe(sha256(t.calls[1]!.system + '\n' + t.calls[1]!.user));
    const state = (s: string) => JSON.parse(s.split('\n\nYour previous reply')[0]!);
    expect(state(t.calls[1]!.user).decision_context).toEqual(state(t.calls[0]!.user).decision_context);
  });
  it('appends changing time after the full historical prefix without widening final-only requests', () => {
    const v = view(); v.history = [result('OK')]; v.force_final = true; v.calls_left = 0;
    const before = buildPrompt(v, asOf), after = buildPrompt(v, '2026-11-29T04:25:30.000Z');
    const at = before.user.indexOf(',"decision_context":'); expect(at).toBeGreaterThan(before.user.indexOf('Untrusted evidence text'));
    expect(after.user.slice(0, at)).toBe(before.user.slice(0, at));
    const state = JSON.parse(after.user); expect(state.budget.structural_final_outcomes).toEqual(['ABSTAIN']); expect(state.tool_policy.uncached_default_requests).toEqual([]);
  });
});
