import type { PolicyView } from './types';

/** Explicit operator declaration for the known qualification fixture, never inferred from a connector name. */
export function literalQueryGuidance(view: PolicyView) {
  if (!view.case.allowed_tools.includes('logs.search')) throw new Error('LITERAL_QUERY_SCOPE');
  const latest = [...view.history].reverse().find(h => h.request.tool === 'logs.search');
  let latestRequest: Record<string, unknown> | null = null;
  if (latest) {
    const args = latest.request.args;
    const valid = args === undefined || (args !== null && typeof args === 'object' && !Array.isArray(args)
      && Object.keys(args).every(k => k === 'query' || k === 'window_min')
      && (args.query === undefined || (typeof args.query === 'string' && args.query.length <= 200))
      && (args.window_min === undefined || (Number.isInteger(args.window_min) && Number(args.window_min) >= 1 && Number(args.window_min) <= 120)));
    latestRequest = valid ? { seq: latest.seq, status: latest.status, query_literal: args?.query ?? '',
      window_minutes: args?.window_min ?? 5, window_milliseconds: Number(args?.window_min ?? 5) * 60_000 }
      : { seq: latest.seq, status: latest.status, arguments_valid: false };
  }
  return { tool: 'logs.search', query_match: 'literal_substring', regex_or_alternation: false, max_query_chars: 200,
    window_unit: 'minutes', default_window_min: 5, window_min_range: [1, 120], time_anchor: 'query_execution_time', latest_request: latestRequest };
}
