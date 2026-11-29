/** Lossless model-input presentation only. The broker, trace and verifier keep original record text. */
export interface VisibleEvidenceRecord { rid: string; ts: string; level: string; text: string }
type JsonObject = Record<string, unknown>;
interface Encoding { format: 'shared-json-v1'; keys: string[]; shared: JsonObject; from_record: Record<string, 'ts' | 'level'> }
export interface EncodedEvidenceBlock { records: Array<Omit<VisibleEvidenceRecord, 'text'> & { text: string | JsonObject }>; text_encoding?: Encoding }
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const object = (o: unknown): o is JsonObject => !!o && typeof o === 'object' && !Array.isArray(o);
const invalid = () => { throw new Error('EVIDENCE_ENCODING_INVALID'); };

/** Strict audit/test decoder. Never used to translate model output or change citation identities. */
export function decodeSharedJsonEvidence(block: EncodedEvidenceBlock): VisibleEvidenceRecord[] {
  const e = block.text_encoding;
  if (!e) return block.records.map(r => { if (typeof r.text !== 'string') return invalid(); return { ...r, text: r.text }; });
  if (e.format !== 'shared-json-v1' || !Array.isArray(e.keys) || e.keys.length < 1 || e.keys.length > 64
    || e.keys.some(k => typeof k !== 'string') || new Set(e.keys).size !== e.keys.length || !object(e.shared) || !object(e.from_record)) return invalid();
  if (Object.keys(e.shared).some(k => !e.keys.includes(k) || own(e.from_record, k))
    || Object.entries(e.from_record).some(([k, v]) => !e.keys.includes(k) || !['ts', 'level'].includes(v))) return invalid();
  const deltaKeys = e.keys.filter(k => !own(e.shared, k) && !own(e.from_record, k));
  return block.records.map(r => {
    const delta = r.text;
    if (!object(delta) || Object.keys(delta).length !== deltaKeys.length || deltaKeys.some(k => !own(delta, k))) return invalid();
    const entries = e.keys.map(k => {
      const value = own(e.from_record, k) ? r[e.from_record[k]!] : own(e.shared, k) ? e.shared[k] : delta[k];
      if (own(e.from_record, k) && typeof value !== 'string') return invalid();
      return [k, value] as [string, unknown];
    });
    return { ...r, text: JSON.stringify(Object.fromEntries(entries)) };
  });
}

export function encodeSharedJsonEvidence(records: VisibleEvidenceRecord[]): EncodedEvidenceBlock {
  const original = { records };
  if (records.length < 2 || records.length > 50) return original;
  let texts: JsonObject[];
  try {
    texts = records.map(r => {
      const parsed: unknown = JSON.parse(r.text);
      // No duplicate-key loss, numeric rounding, whitespace or escape normalization is permitted.
      if (!object(parsed) || JSON.stringify(parsed) !== r.text) throw new Error('not canonical');
      return parsed;
    });
  } catch { return original; }
  const keys = Object.keys(texts[0]!);
  if (!keys.length || keys.length > 64 || texts.some(t => JSON.stringify(Object.keys(t)) !== JSON.stringify(keys))) return original;
  const from_record = Object.fromEntries(keys.flatMap(k => {
    const field = (['ts', 'level'] as const).find(f => texts.every((t, i) => typeof t[k] === 'string' && t[k] === records[i]![f]));
    return field ? [[k, field]] : [];
  })) as Encoding['from_record'];
  const shared = Object.fromEntries(keys.filter(k => !own(from_record, k) && texts.every(t => JSON.stringify(t[k]) === JSON.stringify(texts[0]![k]))).map(k => [k, texts[0]![k]]));
  const encoded: EncodedEvidenceBlock = {
    records: records.map((r, i) => ({ ...r, text: Object.fromEntries(keys.filter(k => !own(shared, k) && !own(from_record, k)).map(k => [k, texts[i]![k]])) })),
    text_encoding: { format: 'shared-json-v1', keys, shared, from_record },
  };
  if (JSON.stringify(encoded).length >= JSON.stringify(original).length) return original;
  // Fail before a model call if an implementation error would alter any source text or metadata.
  if (JSON.stringify(decodeSharedJsonEvidence(encoded)) !== JSON.stringify(records)) return invalid();
  return encoded;
}
