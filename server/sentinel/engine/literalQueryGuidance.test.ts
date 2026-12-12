import { describe, expect, it } from 'vitest';
import { literalQueryGuidance } from './literal_query_guidance';
import { buildPrompt } from './llm_contract';
import { GatewayPolicy } from './gateway_policy';
import { MockModelTransport } from './model_transport';
import { caseFromRecord } from '../caseDoc';
import { newRow } from '../testkit';
import { sha256 } from './canon';
import type { PolicyView, ToolResult } from './types';
const view = (): PolicyView => ({ case: caseFromRecord(newRow({ allowedTools: ['logs.search', 'config.get'] })), history: [], taxonomy: { INCONCLUSIVE: 'Insufficient evidence' }, calls_left: 3, steps_left: 8, virtual_ms_left: 10000, force_final: false });
const result = (args?: Record<string, unknown>): ToolResult => ({ seq: 0, request: { tool: 'logs.search', target: 'orders-db', ...(args === undefined ? {} : { args }) }, status: 'NO_DATA', records: [], quarantined: [], replayed: false, truncated: false, attempts: 1, virtual_ms: 1, result_hash: 'control' });
const final = JSON.stringify({ type: 'FINAL', outcome: 'ABSTAIN', label: 'INCONCLUSIVE', summary: 'Evidence is insufficient', cited: [], confidence: 0, remediation_proposal: 'No change proposed' });
describe('opt-in known literal query interface (not connector attestation)', () => {
  it('keeps a pipe expression literal and states60minutes as3600000milliseconds without changing the request', () => {
    const v = view(); v.history = [result({ query: 'failed|error|500', window_min: 60 })]; const before = structuredClone(v);
    expect(literalQueryGuidance(v)).toMatchObject({ query_match: 'literal_substring', regex_or_alternation: false, window_unit: 'minutes', latest_request: { status: 'NO_DATA', query_literal: 'failed|error|500', window_minutes: 60, window_milliseconds: 3600000 } });
    expect(v).toEqual(before);
  });
  it('describes only the latest log request and keeps missing/default arguments distinct in original history', () => {
    const v = view(); v.history = [result({ query: 'old', window_min: 1 }), { ...result(), seq: 1 }, { ...result(), seq: 2, request: { tool: 'config.get', target: 'orders-db' } }];
    expect(literalQueryGuidance(v).latest_request).toEqual({ seq: 1, status: 'NO_DATA', query_literal: '', window_minutes: 5, window_milliseconds: 300000 });
    expect(v.history[1]!.request).not.toHaveProperty('args');
  });
  it('does not invent an executed request or result when history is empty', () => { expect(literalQueryGuidance(view()).latest_request).toBeNull(); });
  it.each([{ window_min: 0 }, { window_min: '60' }, { query: 'x'.repeat(201) }, { query: { untrusted: true } }, { injected: true }])('does not normalize invalid historical arguments into a valid search: %j', args => {
    const v = view(); v.history = [{ ...result(args), status: 'DENIED' }];
    expect(literalQueryGuidance(v).latest_request).toEqual({ seq: 0, status: 'DENIED', arguments_valid: false });
  });
  it('refuses a declaration for a tool outside the case before spending a model call', async () => {
    const v = view(); v.case.allowed_tools = ['config.get']; const t = new MockModelTransport(() => final), p = new GatewayPolicy(t, { literalQueryGuidance: true });
    await expect(p.next(v)).rejects.toThrow('LITERAL_QUERY_SCOPE'); expect(t.calls).toHaveLength(0);
  });
  it('does not change the default prompt or permit a diagnosis at a final-only boundary', async () => {
    const v = view(); v.force_final = true; v.calls_left = 0; const original = buildPrompt(v), t = new MockModelTransport(() => final);
    await new GatewayPolicy(t).next(v); expect(t.calls[0]!.system).toBe(original.system); expect(t.calls[0]!.user).toBe(original.user);
    const opted = new MockModelTransport(() => final), policy = new GatewayPolicy(opted, { literalQueryGuidance: true }); await policy.next(v);
    const state = JSON.parse(opted.calls[0]!.user); expect(state.tool_interfaces).toBeDefined(); expect(state.budget.structural_final_outcomes).toEqual(['ABSTAIN']); expect(state.tool_policy.uncached_default_requests).toEqual([]); expect(policy.id).toContain(':literal-query-v1');
  });
  it('charges the added contract against the same prompt cap and records the actual augmented hash', async () => {
    const v = view(), base = buildPrompt(v), t = new MockModelTransport(() => final), p = new GatewayPolicy(t, { literalQueryGuidance: true, maxPromptChars: base.system.length + base.user.length });
    await expect(p.next(v)).rejects.toThrow('PROMPT_TOO_LARGE'); expect(t.calls).toHaveLength(0);
    const actual = new MockModelTransport(() => final), d = await new GatewayPolicy(actual, { literalQueryGuidance: true }).next(v);
    expect(d.model_meta?.prompt_sha256).toBe(sha256(actual.calls[0]!.system + '\n' + actual.calls[0]!.user));
  });
});
