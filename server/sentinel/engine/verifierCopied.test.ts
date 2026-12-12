import { describe, expect, it } from 'vitest';
import { verifyFinal } from './verifier';
import type { EvidenceItem } from './broker';
import type { FinalAnswer } from './types';
import { caseFromRecord } from '../caseDoc';
import { newRow } from '../testkit';
import { DEFAULT_TAXONOMY } from '../taxonomy';

const a: EvidenceItem = { rid: 'a', obs_id: 'one', tool: 'logs.search', target: 'orders-db', ts: '2026-10-01T09:59:00Z', level: 'ERROR', text: 'Observed failure', quarantined: false };
const b: EvidenceItem = { ...a, rid: 'b', obs_id: 'two', tool: 'metrics.query', ts: '2026-10-01T09:59:01Z', level: 'WARN' };
const final: FinalAnswer = { outcome: 'DIAGNOSIS', label: 'DISK_FULL', summary: 'Investigate failure.', cited: ['a','b'], contradictions: [], confidence: 0.5, remediation: { text: 'No change proposed.', requires_approval: true, executed: false }, next_safe_steps: [] };
const check = (items: EvidenceItem[], answer = final) => verifyFinal(answer, caseFromRecord(newRow()), new Map(items.map(i => [i.rid,i])), DEFAULT_TAXONOMY, { requireSignatureSupport: false, signatureKb: 'off' });
describe('copied content cannot corroborate itself', () => {
  it('rejects changed observation, tool, target, timestamp and level wrappers', () => {
    const result = check([a,{...b,target:'db-1'}]);
    expect(result.ok).toBe(false); expect(result.fatal).toEqual(['INDEPENDENCE:need>=2 distinct record texts, got 1']);
  });
  it('does not borrow distinct uncited or contradiction-only content', () => {
    const other = {...b,rid:'other',obs_id:'third',text:'Another measurement'};
    for (const answer of [final,{...final,contradictions:[['a','other']] as Array<[string,string]>}]) {
      expect(check([a,b,other],answer).fatal).toContain('INDEPENDENCE:need>=2 distinct record texts, got 1');
    }
  });
  it('does not borrow quarantined content even when cited', () => {
    expect(check([a,b,{...b,rid:'other',text:'Another measurement',quarantined:true}],{...final,cited:['a','b','other']}).fatal).toContain('INDEPENDENCE:need>=2 distinct record texts, got 1');
  });
  it('permits a legitimate abstention with copied or single evidence', () => {
    expect(check([a,b],{...final,outcome:'ABSTAIN',label:'INCONCLUSIVE'}).ok).toBe(true);
    expect(check([a],{...final,outcome:'ABSTAIN',label:'INCONCLUSIVE',cited:['a']}).ok).toBe(true);
  });
  it('retains distinct text without claiming semantic relevance or source authenticity', () => {
    expect(check([a,{...b,text:'Different measurement'}]).ok).toBe(true);
    expect([a,b].map(i => i.text)).toEqual(['Observed failure','Observed failure']);
  });
});
