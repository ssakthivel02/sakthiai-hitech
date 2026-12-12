import { isBoundedResponseSchema } from "./responseSchema";
import { isRetryableHttpStatus } from "../_core/llm";
export { isRetryableHttpStatus };
import { isPinnedProfile, validatePinnedOrigin, type EndpointProfileId } from "./endpointProfiles";
import {
  ERROR_TRAITS,
  ProviderCallError,
  type AdapterCall,
  type AdapterSuccess,
  type ProviderAdapter,
  type ProviderErrorClass,
} from "./types";

export type OpenAiCompatibleOptions = {
  providerId: string;
  /** e.g. https://api.example.com, http://localhost:11434/v1 (a trailing /v1 is honoured, not doubled). */
  baseUrl: string;
  /** Default "openai-v1". Pinned profiles fix host+path and disable redirects (see endpointProfiles.ts). */
  endpointProfile?: EndpointProfileId;
  apiKey?: string;
  /** Set only for endpoints explicitly configured to support JSON-object mode. */
  jsonMode?: boolean;
  /** Opt-in local llama-compatible response_format.schema extension. Not inferred from JSON mode. */
  llamaJsonSchema?: boolean;
  /** Per-HTTP-attempt timeout. */
  timeoutMs?: number;
  /** Bounded HTTP attempts (first try included). */
  maxAttempts?: number;
  /** Hard ceiling across all attempts and backoff sleeps. */
  totalDeadlineMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  fetchImpl?: typeof fetch;
  /** Retained for call-site compatibility. Redirects are now refused for EVERY profile and binding (a redirect would re-send the prompt body to
   *  a destination nobody configured, including internal addresses); this option no longer changes behaviour. */
  noRedirect?: boolean;
  /** Local/self-hosted binding configured by NAME: called with the URL hostname before each attempt; false = refuse (fail closed, no request is sent). */
  hostGuard?: (hostname: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
};

export const ADAPTER_DEFAULTS = {
  timeoutMs: 30_000,
  maxAttempts: 3,
  totalDeadlineMs: 60_000,
  backoffBaseMs: 250,
  backoffMaxMs: 5_000,
} as const;

/** Fixed request paths of the pinned profiles. Exact strings, never taken from configuration or request data. */
const PINNED_PATHS: Readonly<Record<Exclude<EndpointProfileId, "openai-v1">, string>> = {
  "gemini-openai": "/v1beta/openai/chat/completions",
  "sarvam-chat": "/v1/chat/completions",
};

export function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return /\/v1$/.test(trimmed) ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
}

/** Route recognition for operator base-URL validation; never sends a request. */
export function isChatCompletionsEndpoint(endpoint: URL): boolean {
  return endpoint.pathname.replace(/\/+$/, "").endsWith("/chat/completions");
}

export function classifyStatus(status: number): ProviderErrorClass {
  if (status === 401 || status === 403) return "auth_failed";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "server_error";
  if (status >= 400 && status <= 499) return "bad_request";
  return "unexpected_status";
}

export function parseRetryAfterMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

const finiteNonNegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Parses an OpenAI-compatible chat completion into the provider-neutral shape. Throws
 * ProviderCallError("malformed_response" | "empty_response"); never returns vendor objects.
 */
export function normalizeCompletion(payload: unknown): Omit<AdapterSuccess, "attempts"> {
  if (!payload || typeof payload !== "object") throw new ProviderCallError("malformed_response");
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) throw new ProviderCallError("malformed_response");
  const first = choices[0] as { message?: { content?: unknown }; finish_reason?: unknown } | null;
  if (!first || typeof first !== "object" || !first.message || typeof first.message !== "object") throw new ProviderCallError("malformed_response");
  // Only plain string content is accepted: structured/array content is treated as malformed rather than guessed at.
  const content = first.message.content;
  if (typeof content !== "string") throw new ProviderCallError("malformed_response");
  if (!content.trim()) throw new ProviderCallError("empty_response");

  const usageRaw = (payload as { usage?: unknown }).usage;
  let usage: AdapterSuccess["usage"] = null;
  if (usageRaw && typeof usageRaw === "object") {
    const u = usageRaw as Record<string, unknown>;
    const promptTokens = finiteNonNegative(u.prompt_tokens);
    const completionTokens = finiteNonNegative(u.completion_tokens);
    const totalTokens = finiteNonNegative(u.total_tokens) ?? (promptTokens !== undefined && completionTokens !== undefined ? promptTokens + completionTokens : undefined);
    if (promptTokens !== undefined || completionTokens !== undefined || totalTokens !== undefined) usage = { promptTokens, completionTokens, totalTokens };
  }
  return { content, finishReason: typeof first.finish_reason === "string" ? first.finish_reason : null, usage };
}

export function createOpenAiCompatibleAdapter(options: OpenAiCompatibleOptions): ProviderAdapter {
  const timeoutMs = options.timeoutMs ?? ADAPTER_DEFAULTS.timeoutMs;
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? ADAPTER_DEFAULTS.maxAttempts, 6));
  const totalDeadlineMs = options.totalDeadlineMs ?? ADAPTER_DEFAULTS.totalDeadlineMs;
  const backoffBaseMs = options.backoffBaseMs ?? ADAPTER_DEFAULTS.backoffBaseMs;
  const backoffMaxMs = options.backoffMaxMs ?? ADAPTER_DEFAULTS.backoffMaxMs;
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const profile = options.endpointProfile ?? "openai-v1";
  const pinned = isPinnedProfile(profile);
  let url: string;
  if (pinned) {
    const resolved = validatePinnedOrigin(profile as Exclude<EndpointProfileId, "openai-v1">, options.baseUrl);
    if (!resolved.ok) throw new Error(`endpoint profile ${profile} refused the configured base URL: ${resolved.reason}`);
    url = `${resolved.origin}${PINNED_PATHS[profile as Exclude<EndpointProfileId, "openai-v1">]}`;
  } else url = chatCompletionsUrl(options.baseUrl);
  const urlHostname = new URL(url).hostname;

  async function attemptOnce(call: AdapterCall, attemptTimeoutMs: number): Promise<Omit<AdapterSuccess, "attempts">> {
    if (call.responseFormat !== undefined && (call.responseFormat !== "json_object" || !options.jsonMode)) throw new ProviderCallError("bad_request");
    if (call.responseSchema !== undefined && (call.responseFormat !== "json_object" || !options.llamaJsonSchema || !isBoundedResponseSchema(call.responseSchema))) throw new ProviderCallError("bad_request");
    if (call.signal?.aborted) throw new ProviderCallError("cancelled", undefined, 0);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    call.signal?.addEventListener("abort", cancel, { once: true });
    if (call.signal?.aborted) cancel();
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
    try {
      let response: Response;
      try {
        if (options.hostGuard) {
          const allowed = await Promise.race([
            options.hostGuard(urlHostname),
            new Promise<boolean>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
          ]);
          if (!allowed) throw new ProviderCallError("bad_request"); // policy refusal: terminal, no retry, no fallback masking it as an outage
        }
        if (call.signal?.aborted) throw new ProviderCallError("cancelled");
        if (controller.signal.aborted) throw new ProviderCallError("timeout");
        response = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) },
          body: JSON.stringify({
            model: call.model,
            ...(call.responseFormat ? { response_format: { type: call.responseFormat, ...(call.responseSchema !== undefined ? { schema: call.responseSchema } : {}) } } : {}),
            messages: call.messages,
            ...(call.maxOutputTokens ? { max_tokens: call.maxOutputTokens } : {}),
          }),
          signal: controller.signal,
          // Never follow a redirect: the prompt (and, same-origin, the credential) would be re-sent to a destination nobody configured,
          // which is also a server-side request to wherever the response points. A redirect is a terminal network failure.
          redirect: "error",
        });
      } catch (error) {
        if (call.signal?.aborted) throw new ProviderCallError("cancelled");
        if (error instanceof ProviderCallError) throw error;
        if (controller.signal.aborted || (error as { name?: string })?.name === "AbortError") throw new ProviderCallError("timeout");
        throw new ProviderCallError("network");
      }

      if (call.signal?.aborted) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        throw new ProviderCallError("cancelled");
      }
      if (!response.ok) {
        const status = response.status;
        const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"), now());
        try { await response.body?.cancel(); } catch { /* ignore */ }
        const error = new ProviderCallError(classifyStatus(status), status);
        (error as ProviderCallError & { retryAfterMs?: number }).retryAfterMs = retryAfter;
        throw error;
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        if (call.signal?.aborted) throw new ProviderCallError("cancelled");
        if (controller.signal.aborted) throw new ProviderCallError("timeout");
        throw new ProviderCallError("malformed_response");
      }
      if (call.signal?.aborted) throw new ProviderCallError("cancelled");
      return normalizeCompletion(payload);
    } finally {
      clearTimeout(timer);
      call.signal?.removeEventListener("abort", cancel);
    }
  }

  return {
    providerId: options.providerId,
    async complete(call: AdapterCall): Promise<AdapterSuccess> {
      const startedAt = now();
      let last: ProviderCallError | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (call.signal?.aborted) throw new ProviderCallError("cancelled", undefined, attempt - 1);
        const remaining = totalDeadlineMs - (now() - startedAt);
        if (remaining <= 0) break;
        try {
          const result = await attemptOnce(call, Math.min(timeoutMs, remaining));
          return { ...result, attempts: attempt };
        } catch (error) {
          const failure = error instanceof ProviderCallError ? error : new ProviderCallError("network");
          last = new ProviderCallError(failure.errorClass, failure.httpStatus, attempt);
          const traits = ERROR_TRAITS[failure.errorClass];
          // 408 and the retryable statuses are retried; everything else (4xx, auth, malformed) fails fast.
          const statusRetryable = failure.httpStatus === undefined || isRetryableHttpStatus(failure.httpStatus);
          if (!traits.retryable || !statusRetryable || attempt >= maxAttempts) throw last;

          const retryAfter = (failure as ProviderCallError & { retryAfterMs?: number }).retryAfterMs;
          const cap = Math.min(backoffBaseMs * 2 ** (attempt - 1), backoffMaxMs);
          const jittered = cap / 2 + random() * (cap / 2);
          const delay = Math.max(jittered, retryAfter ?? 0);
          const left = totalDeadlineMs - (now() - startedAt);
          if (delay >= left) throw last; // would blow the deadline: give up now rather than sleep past it
          if (!call.signal) await sleep(delay);
          else {
            const signal = call.signal;
            let cancel: () => void = () => {};
            try {
              await new Promise<void>((resolve, reject) => {
                cancel = () => reject(new ProviderCallError("cancelled", undefined, attempt));
                signal.addEventListener("abort", cancel, { once: true });
                if (signal.aborted) { cancel(); return; }
                Promise.resolve().then(() => sleep(delay)).then(resolve, reject);
              });
            } finally { signal.removeEventListener("abort", cancel); }
          }
        }
      }
      throw last ?? new ProviderCallError("timeout", undefined, 1);
    },
  };
}
