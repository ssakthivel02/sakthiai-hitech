import type { PolicyView } from './types';

/** Server-owned structural recap only: neither diagnostic truth nor source attestation. */
export function decisionContext(view: PolicyView, asOf: string) {
  const now = Date.parse(asOf);
  if (!Number.isFinite(now) || new Date(now).toISOString() !== asOf) throw new Error('DECISION_TIME_INVALID');
  const alert = Date.parse(view.case.alert.fired_at), latest = view.history.at(-1);
  return {
    as_of: asOf,
    alert_age_ms: Number.isFinite(alert) ? now - alert : null,
    // Never promote an earlier successful read over the latest failed/empty/replayed read.
    latest_result: latest ? {
      seq: latest.seq, request: structuredClone(latest.request), status: latest.status, replayed: latest.replayed,
      truncated: typeof latest.truncated === 'boolean' ? latest.truncated : null,
      clean_rids: latest.status === 'OK' ? latest.records.filter(r => !r.quarantined).map(r => r.rid) : [],
    } : null,
  };
}
