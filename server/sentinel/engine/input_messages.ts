import { hashOf } from './canon';

export const SNAPSHOT_SECTIONS = 'snapshot-sections-v1' as const;
export interface InputMessage { role: 'system' | 'user'; content: string }
export interface InputPresentation { layout: typeof SNAPSHOT_SECTIONS; messages_sha256: string; message_count: number }
const MAX_CHARS = 200_000, MAX_HISTORY = 32, FEEDBACK = '\n\nYour previous reply';
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function jsonAndFeedback(text: string): [string,string] {
  const at = text.indexOf(FEEDBACK); return at < 0 ? [text,''] : [text.slice(0,at),text.slice(at)];
}

/** Representation only: never repairs, drops, summarizes or authorizes evidence. */
export function snapshotSections(system: string, user: string): InputMessage[] {
  if (typeof system !== 'string' || typeof user !== 'string' || system.length + user.length > MAX_CHARS) throw Error('MODEL_SNAPSHOT_TOO_LARGE');
  const [body,feedback] = jsonAndFeedback(user);
  let state: unknown; try { state = JSON.parse(body); } catch { throw Error('MODEL_SNAPSHOT_INVALID'); }
  if (!object(state) || ['case','history','budget','evidence_inventory','tool_policy'].some(k => !Object.hasOwn(state,k)) || !object(state.case) || !Array.isArray(state.history) || state.history.length > MAX_HISTORY || !object(state.budget) || !object(state.evidence_inventory) || !object(state.tool_policy) || JSON.stringify(state) !== body) throw Error('MODEL_SNAPSHOT_INVALID');
  const { case: caseData, history, ...rest } = state;
  if (history.some(h => !object(h))) throw Error('MODEL_SNAPSHOT_INVALID');
  const messages: InputMessage[] = [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify({ case: caseData }) },
    ...(history.length ? history.map(h => ({ role: 'user' as const, content: JSON.stringify({ history: [h] }) })) : [{ role: 'user' as const, content: '{"history":[]}' }]), { role: 'user', content: JSON.stringify(rest) + feedback }];
  const reconstructed = canonicalSnapshotMessages(messages);
  if (reconstructed[0]!.content !== system || reconstructed[1]!.content !== user) throw Error('MODEL_SNAPSHOT_ROUNDTRIP');
  return messages;
}

/** Exact inverse used only for trusted operator schema construction and audit; not a model-output parser. */
export function canonicalSnapshotMessages(messages: ReadonlyArray<{ role: string; content: string }>): InputMessage[] {
  if (!Array.isArray(messages) || messages.length < 4 || messages.length > MAX_HISTORY + 3 || messages.some(m => !object(m) || Object.keys(m).sort().join() !== 'content,role' || typeof m.content !== 'string') || messages[0]?.role !== 'system' || messages.slice(1).some(m => m.role !== 'user') || messages.reduce((n,m) => n + m.content.length,0) > MAX_CHARS) throw Error('MODEL_SECTIONS_INVALID');
  try {
    const first = JSON.parse(messages[1]!.content);
    if (!object(first) || Object.keys(first).join() !== 'case' || !object(first.case) || JSON.stringify(first) !== messages[1]!.content) throw Error('shape');
    const parts = messages.slice(2,-1);
    const history = parts.flatMap(m => {
      const h = JSON.parse(m.content);
      if (!object(h) || Object.keys(h).join() !== 'history' || !Array.isArray(h.history) || h.history.length > 1 || (h.history.length === 0 ? parts.length !== 1 : !object(h.history[0])) || JSON.stringify(h) !== m.content) throw Error('shape');
      return h.history;
    });
    const [body,feedback] = jsonAndFeedback(messages.at(-1)!.content), rest = JSON.parse(body);
    if (!object(rest) || Object.hasOwn(rest,'case') || Object.hasOwn(rest,'history') || ['budget','evidence_inventory','tool_policy'].some(k => !Object.hasOwn(rest,k)) || !object(rest.budget) || !object(rest.evidence_inventory) || !object(rest.tool_policy) || JSON.stringify(rest) !== body) throw Error('shape');
    return [{ role: 'system', content: messages[0]!.content }, { role: 'user', content: JSON.stringify({ case: first.case, history, ...rest }) + feedback }];
  } catch { throw Error('MODEL_SECTIONS_INVALID'); }
}

export const inputPresentation = (messages: ReadonlyArray<InputMessage>): InputPresentation => ({ layout: SNAPSHOT_SECTIONS, messages_sha256: hashOf(messages), message_count: messages.length });
export function parseInputPresentation(raw: unknown): InputPresentation | null {
  if (!object(raw) || Object.keys(raw).sort().join() !== 'layout,message_count,messages_sha256' || raw.layout !== SNAPSHOT_SECTIONS || typeof raw.messages_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.messages_sha256) || !Number.isInteger(raw.message_count) || (raw.message_count as number) < 4 || (raw.message_count as number) > MAX_HISTORY + 3) return null;
  return { layout: SNAPSHOT_SECTIONS, messages_sha256: raw.messages_sha256, message_count: raw.message_count as number };
}
