import { uncachedDefaultRequests } from '../engine/default_requests';
import { WRITE_TOOLS, type PolicyView } from '../engine/types';
import { DEFAULT_TAXONOMY } from '../taxonomy';
import { isBoundedResponseSchema } from '../../gateway/responseSchema';

/** Operator qualification only. A format aid, never authorization or diagnostic verification. */
export function qualificationActionSchema(messages: Array<{ role: string; content: string }>, queryTools: string[] = []): Record<string, unknown> {
  const user = messages.find(m => m.role === 'user');
  if (!user || user.content.length > 200_000) throw new Error('QUALIFICATION_STATE_REQUIRED');
  const state = JSON.parse(user.content.split('\n\nYour previous reply')[0]!);
  if (!state?.case?.inventory || !Array.isArray(state.history) || !Array.isArray(state.budget?.structural_final_outcomes)) throw new Error('QUALIFICATION_GUIDANCE_REQUIRED');
  const view = { ...state, ...state.budget } as PolicyView;
  const defaults = uncachedDefaultRequests(view);
  if (defaults.omitted || JSON.stringify(defaults.requests) !== JSON.stringify(state.tool_policy?.uncached_default_requests)) throw new Error('QUALIFICATION_GUIDANCE_MISMATCH');
  if (queryTools.some(tool => !state.case.allowed_tools.includes(tool) || (WRITE_TOOLS as readonly string[]).includes(tool))) throw new Error('QUALIFICATION_QUERY_TOOL_NOT_ALLOWED');
  const targets = [...new Set([...view.case.inventory.services, ...view.case.inventory.hosts])];
  if (JSON.stringify(targets) !== JSON.stringify(state.tool_policy.allowed_targets) || targets.some(t => typeof t !== 'string' || !t || t.length > 120 || /[^\w.\-:]/.test(t))) throw new Error('QUALIFICATION_TARGET_GUIDANCE');
  const labels = Object.keys(DEFAULT_TAXONOMY);
  const rids = [...new Set<string>(state.history.flatMap((h: { records: Array<{ rid: string }> }) => h.records.map(r => r.rid)))];
  if (rids.some(r => typeof r !== 'string' || r.length > 80)) throw new Error('QUALIFICATION_EVIDENCE_ID');
  const refs = (minItems = 0): Record<string, unknown> => rids.length ? { type: 'array', items: { type: 'string', enum: rids }, minItems, maxItems: 20 } : { type: 'array', items: { type: 'string' }, maxItems: 0 };
  const hypotheses = { type: 'array', items: { $ref: '#/$defs/hypothesis' }, maxItems: 8 };
  const args = {
    anyOf: ['query', 'window_min'].map(key => ({
      type: 'object', properties: { query: { type: 'string', maxLength: 200 }, window_min: { type: 'integer', minimum: 1, maximum: 120 } },
      required: [key], additionalProperties: false,
    })),
  };
  const anyOf: Array<Record<string, unknown>> = [];
  const pairs = defaults.requests.map(request => ({ ...request, queryOnly: false }));
  const mayCall = !view.force_final && view.calls_left > 0 && view.steps_left > 0 && view.virtual_ms_left > 0;
  if (mayCall) for (const target of targets) for (const tool of new Set(queryTools)) {
    if (!pairs.some(p => p.tool === tool && p.target === target)) pairs.push({ tool, target, queryOnly: true });
  }
  for (const { tool, target, queryOnly } of pairs) {
    const properties = { type: { const: 'CALL' }, tool: { const: tool }, target: { const: target }, rationale: { type: 'string', maxLength: 300 }, hypotheses,
      ...(queryTools.includes(tool) ? { args } : {}) };
    anyOf.push({ type: 'object', properties, required: ['type', 'tool', 'target', 'rationale', ...(queryOnly ? ['args'] : [])], additionalProperties: false });
  }
  const common = {
    summary: { type: 'string', maxLength: 1500 }, cited: refs(), contradictions: { type: 'array', items: { type: 'array', items: rids.length ? { type: 'string', enum: rids } : { type: 'string' }, minItems: 2, maxItems: 2 }, maxItems: rids.length ? 20 : 0 },
    confidence: { type: 'number', minimum: 0, maximum: 1 }, remediation_proposal: { type: 'string', maxLength: 1500 }, next_safe_steps: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 8 }, hypotheses, abstain_reason: { type: 'string', maxLength: 200 },
  };
  const required = ['type', 'outcome', 'label', 'summary', 'cited', 'confidence', 'remediation_proposal'];
  anyOf.push({ type: 'object', properties: { ...common, type: { const: 'FINAL' }, outcome: { const: 'ABSTAIN' }, label: { const: 'INCONCLUSIVE' } }, required, additionalProperties: false });
  if (state.evidence_inventory?.structural_minimum_met && state.budget.structural_final_outcomes.includes('DIAGNOSIS')) {
    if (rids.length < 2) throw new Error('QUALIFICATION_GUIDANCE_MISMATCH');
    anyOf.push({ type: 'object', properties: { ...common, type: { const: 'FINAL' }, outcome: { const: 'DIAGNOSIS' }, label: { type: 'string', enum: labels.filter(label => label !== 'INCONCLUSIVE') }, cited: refs(2) }, required, additionalProperties: false });
  }
  const schema = { $defs: { hypothesis: { type: 'object', properties: { label: { type: 'string', enum: labels }, score: { type: 'number', minimum: 0, maximum: 1 }, status: { type: 'string', enum: ['ACTIVE', 'LEADING', 'REJECTED', 'SUPPORTED'] }, supporting: refs(), refuted_by: refs() }, required: ['label', 'score', 'status'], additionalProperties: false } }, anyOf };
  if (!isBoundedResponseSchema(schema)) throw new Error('QUALIFICATION_SCHEMA_LIMIT');
  return schema;
}
