import { describe, expect, it } from 'vitest';
import { encodeSharedJsonEvidence, decodeSharedJsonEvidence, type EncodedEvidenceBlock } from './shared_json_evidence';
import { buildPrompt } from './llm_contract';
import { GatewayPolicy } from './gateway_policy';
import { MockModelTransport } from './model_transport';
import { caseFromRecord } from '../caseDoc';
import { newRow } from '../testkit';
import { sha256 } from './canon';
import type { PolicyView } from './types';
const records = () => Array.from({ length: 8 }, (_, i) => {
  const ts = `2026-11-29T12:00:00.00${i}Z`;
  return { rid: `observation#${i}`, ts, level: 'INFO', text: JSON.stringify({ at: ts, path: '/healthz', host: 'synthetic-service', status: 200, requestId: `probe-${i}` }) };
});
const view = (): PolicyView => ({ case: caseFromRecord(newRow()), history: [{ seq: 0, request: { tool: 'logs.search', target: 'orders-db' }, status: 'OK', records: records().map(r => ({ ...r, obs_id: 'observation', quarantined: false })), quarantined: [], attempts: 1, replayed: false, virtual_ms: 1, truncated: false, result_hash: 'fixture' }], calls_left: 2, steps_left: 7, virtual_ms_left: 10000, force_final: false, taxonomy: { INCONCLUSIVE: 'Insufficient evidence' } });
const final = JSON.stringify({ type: 'FINAL', outcome: 'ABSTAIN', label: 'INCONCLUSIVE', summary: 'Evidence is insufficient', cited: [], confidence: 0, remediation_proposal: 'No change proposed' });
describe('lossless shared JSON evidence presentation', () => {
  it('restores every original byte and metadata field without modifying records or merging citation identities', () => {
    const source = records(), before = structuredClone(source), encoded = encodeSharedJsonEvidence(source);
    expect(encoded.text_encoding).toMatchObject({ format: 'shared-json-v1', from_record: { at: 'ts' }, shared: { path: '/healthz', host: 'synthetic-service', status: 200 } });
    expect(decodeSharedJsonEvidence(encoded)).toEqual(before); expect(source).toEqual(before);
    expect(encoded.records.map(r => r.rid)).toEqual(source.map(r => r.rid)); expect(JSON.stringify(encoded).length).toBeLessThan(JSON.stringify({ records: source }).length);
  });
  it('falls back for malformed, noncanonical, duplicate-key or precision-changing JSON instead of rewriting it', () => {
    for (const text of ['not JSON', '{ "a": 1 }', '{"a":1,"a":2}', '{"a":9007199254740993}', '[1,2]', 'null']) {
      const source = records(); source[2]!.text = text; expect(encodeSharedJsonEvidence(source)).toEqual({ records: source });
    }
  });
  it('preserves differing key order and unknown event timestamps', () => {
    const source = records(); source[2]!.text = '{"requestId":"different-order","at":""}'; source[2]!.ts = '';
    expect(encodeSharedJsonEvidence(source)).toEqual({ records: source }); expect(decodeSharedJsonEvidence({ records: source })[2]!.ts).toBe('');
  });
  it('keeps empty, single, or unprofitable blocks unencoded', () => {
    for (const source of [[], records().slice(0, 1), [{ rid: 'a', ts: '', level: '', text: '{"x":1}' }, { rid: 'b', ts: '', level: '', text: '{"x":2}' }]]) expect(encodeSharedJsonEvidence(source)).toEqual({ records: source });
  });
  it('handles own prototype-looking JSON keys as data without changing object prototypes', () => {
    const source = records().map((r, i) => ({ ...r, text: JSON.stringify(JSON.parse(`{"at":"${r.ts}","__proto__":{"polluted":true},"request":${i},"shared":"A sufficiently long common payload"}`)) }));
    expect(decodeSharedJsonEvidence(encodeSharedJsonEvidence(source))).toEqual(source); expect(({} as any).polluted).toBeUndefined();
  });
  it.each(['format', 'duplicate', 'overlap', 'reference', 'delta'])('rejects malformed %s encoding instead of silently discarding fields', kind => {
    const block = structuredClone(encodeSharedJsonEvidence(records()));
    if (kind === 'format') (block.text_encoding as any).format = 'unknown';
    if (kind === 'duplicate') block.text_encoding!.keys.push(block.text_encoding!.keys[0]!);
    if (kind === 'overlap') block.text_encoding!.shared.at = 'conflicting';
    if (kind === 'reference') (block.text_encoding!.from_record as any).at = 'retrievalTime';
    if (kind === 'delta') (block.records[0]!.text as any).injected = true;
    expect(() => decodeSharedJsonEvidence(block)).toThrow('EVIDENCE_ENCODING_INVALID');
  });
  it('keeps source policy state, history counts and final-only permissions unchanged in the opt-in prompt', async () => {
    const v = view(), before = structuredClone(v); v.force_final = true; v.calls_left = 0; const plain = buildPrompt(v), t = new MockModelTransport(() => final), p = new GatewayPolicy(t, { sharedJsonEvidence: true });
    const decision = await p.next(v); const state = JSON.parse(t.calls[0]!.user), decoded = decodeSharedJsonEvidence(state.history[0] as EncodedEvidenceBlock);
    expect(state.history[0].text_encoding?.format).toBe('shared-json-v1');
    expect(decoded).toEqual(JSON.parse(plain.user).history[0].records); expect(state.evidence_inventory).toEqual(JSON.parse(plain.user).evidence_inventory);
    expect(state.budget.structural_final_outcomes).toEqual(['ABSTAIN']); expect(state.tool_policy.uncached_default_requests).toEqual([]); expect(p.id).toContain(':shared-json-v1');
    expect(v.history).toEqual(before.history); expect(decision.model_meta?.prompt_sha256).toBe(sha256(t.calls[0]!.system + '\n' + t.calls[0]!.user));
  });
  it('does not encode quarantined histories or change default-off model messages', async () => {
    const v = view(); v.history[0]!.records[0]!.quarantined = true; const plain = buildPrompt(v), opted = buildPrompt(v, undefined, false, true);
    expect(JSON.parse(opted.user).history[0]).not.toHaveProperty('text_encoding');
    const t = new MockModelTransport(() => final); await new GatewayPolicy(t).next(v); expect(t.calls[0]!.system).toBe(plain.system); expect(t.calls[0]!.user).toBe(plain.user);
  });
  it('charges the exact encoded prompt against the unchanged cap before reserving a model request', async () => {
    const v = view(), prompt = buildPrompt(v, undefined, false, true), t = new MockModelTransport(() => final);
    await expect(new GatewayPolicy(t, { sharedJsonEvidence: true, maxPromptChars: prompt.system.length + prompt.user.length - 1 }).next(v)).rejects.toThrow('PROMPT_TOO_LARGE');
    expect(t.calls).toHaveLength(0);
  });
  it('retains the encoded earlier-history prefix as new tool results arrive', () => {
    const a = view(), b = structuredClone(a); b.history.push({ ...structuredClone(a.history[0]!), seq: 1, request: { tool: 'config.get', target: 'orders-db' } }); b.calls_left--;
    const first = buildPrompt(a, undefined, false, true).user, later = buildPrompt(b, undefined, false, true).user;
    const history = JSON.parse(first).history[0]; expect(history.text_encoding?.format).toBe('shared-json-v1'); const prefixEnd = first.indexOf(JSON.stringify(history)) + JSON.stringify(history).length;
    expect(prefixEnd).toBeGreaterThan(0); expect(later.slice(0, prefixEnd)).toBe(first.slice(0, prefixEnd));
  });
});
