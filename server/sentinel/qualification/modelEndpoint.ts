import { isChatCompletionsEndpoint } from '../../gateway/openaiCompatible';

/** Pure operator preflight. Do not contact a model or allocate evidence/SQL resources here. */
export function qualificationModelBase(raw: string): URL {
  let endpoint: URL;
  try { endpoint = new URL(raw); } catch { throw new Error('QUALIFICATION_REQUIRES_LOOPBACK_MODEL'); }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.protocol !== 'http:') throw new Error('QUALIFICATION_REQUIRES_LOOPBACK_MODEL');
  // The gateway appends its own completion route. A full route would be appended twice.
  if (isChatCompletionsEndpoint(endpoint)) throw new Error('QUALIFICATION_REQUIRES_MODEL_BASE_URL');
  return endpoint;
}
