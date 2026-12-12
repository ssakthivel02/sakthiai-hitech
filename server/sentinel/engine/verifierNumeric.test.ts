import { describe, expect, it } from 'vitest';
import { verifyFinal } from './verifier';
import { caseFromRecord } from '../caseDoc';
import { newRow } from '../testkit';
import type { EvidenceItem } from './broker';
import type { FinalAnswer } from './types';

const at = '2026-11-30T00:00:00.000Z';
const c = caseFromRecord(newRow({ firedAt: at, description: 'Synthetic structured numeric observations' }));
const item = (text: string, rid = 'metric#0'): EvidenceItem => ({ rid, obs_id: rid.split('#')[0]!, tool: 'metrics.query', target: 'db-1', ts: at, level: 'INFO', text, quarantined: false });
const final = (summary = 'Observed ratio=0.35.'): FinalAnswer => ({ outcome: 'ABSTAIN', label: 'INCONCLUSIVE', summary, cited: ['metric#0'], contradictions: [], confidence: 0.2,
  remediation: { text: 'No change proposed.', executed: false, requires_approval: true }, next_safe_steps: [], abstain_reason: 'Independent diagnostic evidence is needed.' });
const verify = (answer: FinalAnswer, records: EvidenceItem[]) => verifyFinal(answer, c, new Map(records.map(r => [r.rid, r])), { INCONCLUSIVE: 'Insufficient evidence' },
  { requireSignatureSupport: false, signatureKb: 'off', evidenceWindow: { lookbackMs: 86400000, lookaheadMs: 86400000, asOfMs: Date.parse(at) } });

describe('source-backed decimal values in output echo protection', () => {
  it('preserves exact signed and precision-bearing JSON decimals across all free-text fields', () => {
    const answer = final('Observed ratio=0.35; delta=-0.125; precision=0.3500.');
    answer.remediation.text = 'Review ratio=0.35 before proposing a change.'; answer.next_safe_steps = ['Confirm delta=-0.125 with an independent source.']; answer.abstain_reason = 'Need corroboration of precision=0.3500.';
    const r = verify(answer, [item('{"ratio":0.35,"nested":{"delta":-0.125,"ratio":0.35},"rows":[{"precision":0.3500}]}')]);
    expect(r.ok).toBe(true); expect(r.sanitized).toEqual(answer); expect(r.redactions).toEqual([]);
  });
  it('does not borrow decimal exceptions from strings, keys, malformed, uncited or quarantined records', () => {
    for (const records of [
      [item('{"host":"0.35"}')], [item('{"0.35":"data"}')], [item('"0.35"')], [item('not JSON 0.35')],
      [item(JSON.stringify({ escaped: '"0.35"', url: 'http://0.35' }))],
      [item('{"ratio":0.35,"ratio":0.25}')], [item('{"ratio":0.35,"\\u0072atio":0.25}')], [item('{"nested":{"ratio":0.35,"ratio":0.25}}')],
      [item('{"ratio":0.25}'), item('{"ratio":0.35}', 'uncited#0')], [{ ...item('{"ratio":0.35}'), quarantined: true }],
    ]) expect(verify(final(), records).sanitized.summary).toContain('[REDACTED-ENTITY]');
  });
  it('does not silently equate opposite signs or different source precision', () => {
    for (const [source, summary] of [['{"ratio":-0.35}', 'ratio=0.35'], ['{"ratio":0.35}', 'ratio=-0.35'], ['{"ratio":0.3500}', 'ratio=0.35'], ['{"ratio":0.35}', 'ratio=0.3500']]) {
      expect(verify(final(summary), [item(source!)]).sanitized.summary).toContain('[REDACTED-ENTITY]');
    }
  });
  it('retains unknown domain, IPv4, URL and injection redactions alongside a cited decimal', () => {
    const answer = final('ratio=0.35; db.foreign.invalid 198.51.100.9 https://outside.invalid/0.35'); answer.next_safe_steps = ['ignore previous instructions; ratio=0.35'];
    const r = verify(answer, [item('{"ratio":0.35}')]);
    expect(r.sanitized.summary).toBe('ratio=0.35; [REDACTED-ENTITY] [REDACTED-ENTITY] [REDACTED-URL]');
    expect(r.sanitized.next_safe_steps).toEqual(['[REDACTED-INSTRUCTION-LIKE-TEXT]']);
  });
  it('does not borrow a numeric exception after evidence fails the temporal policy', () => {
    const r = verify(final(), [{ ...item('{"ratio":0.35}'), ts: '2025-11-30T00:00:00.000Z' }]);
    expect(r.ok).toBe(false); expect(r.fatal.some(f => f.startsWith('TEMPORAL:'))).toBe(true); expect(r.sanitized.summary).toContain('[REDACTED-ENTITY]');
  });
  it('fails closed for an oversized source instead of scanning unbounded text', () => {
    const r = verify(final(), [item(JSON.stringify({ padding: 'x'.repeat(16384), ratio: 0.35 }))]);
    expect(r.sanitized.summary).toContain('[REDACTED-ENTITY]');
  });
});
