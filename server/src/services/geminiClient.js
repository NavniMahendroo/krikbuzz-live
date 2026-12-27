const DEFAULT_TIMEOUT_MS = 8000
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'

function logAiFailure(scope, reason, status = null) {
  console.warn(
    JSON.stringify({
      event: 'ai_provider_unavailable',
      scope,
      reason,
      status,
    }),
  )
}

function buildAbortSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (!externalSignal) return timeoutSignal
  return AbortSignal.any([timeoutSignal, externalSignal])
}

/**
 * Reusable, fail-closed Gemini REST JSON client for Milestone 8 features
 * (async ball-by-ball commentary and grounded Ask Match).
 *
 * Security guarantees:
 * - Requires both `apiKey` and `model` explicitly (no hardcoded model fallback).
 * - Sends `apiKey` strictly in the `x-goog-api-key` header (never in URL).
 * - Supports external `AbortSignal` for clean shutdown cancellation.
 * - Never logs API keys, prompts, raw provider error bodies, or user questions.
 */
export function createGeminiClient({
  apiKey = null,
  model = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const normalizedKey = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null
  const normalizedModel = typeof model === 'string' && model.trim() ? model.trim() : null
  const isConfigured = Boolean(normalizedKey && normalizedModel)

  async function generateJson({
    scope = 'ai',
    systemInstruction,
    untrustedPayload,
    responseSchema,
    zodSchema,
    temperature = 0,
    signal = null,
  }) {
    if (!isConfigured) {
      logAiFailure(scope, 'missing_configuration')
      return { ok: false, reason: 'missing_configuration' }
    }

    if (signal?.aborted) {
      return { ok: false, reason: 'aborted' }
    }

    if (typeof fetchImpl !== 'function') {
      logAiFailure(scope, 'fetch_unavailable')
      return { ok: false, reason: 'fetch_unavailable' }
    }

    const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(normalizedModel)}:generateContent`
    const body = {
      systemInstruction: {
        parts: [{ text: systemInstruction }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: JSON.stringify(untrustedPayload) }],
        },
      ],
      generationConfig: {
        temperature,
        responseMimeType: 'application/json',
        responseSchema,
      },
    }

    let response
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': normalizedKey,
        },
        body: JSON.stringify(body),
        signal: buildAbortSignal(timeoutMs, signal),
      })
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, reason: 'aborted' }
      }
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      logAiFailure(scope, isTimeout ? 'timeout' : 'network_error')
      return { ok: false, reason: isTimeout ? 'timeout' : 'network_error' }
    }

    if (!response || !response.ok) {
      logAiFailure(scope, 'provider_http_error', response?.status ?? null)
      return { ok: false, reason: 'provider_http_error', status: response?.status ?? null }
    }

    let providerBody
    try {
      providerBody = await response.json()
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, reason: 'aborted' }
      }
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      logAiFailure(scope, isTimeout ? 'timeout' : 'malformed_provider_json')
      return { ok: false, reason: isTimeout ? 'timeout' : 'malformed_provider_json' }
    }

    if (
      providerBody?.promptFeedback?.blockReason === 'SAFETY' ||
      providerBody?.candidates?.[0]?.finishReason === 'SAFETY'
    ) {
      logAiFailure(scope, 'safety_blocked')
      return { ok: false, reason: 'safety_blocked' }
    }

    const candidateText = providerBody?.candidates?.[0]?.content?.parts?.[0]?.text
    if (typeof candidateText !== 'string' || !candidateText.trim()) {
      logAiFailure(scope, 'missing_candidate_text')
      return { ok: false, reason: 'missing_candidate_text' }
    }

    let rawJson
    try {
      rawJson = JSON.parse(candidateText)
    } catch {
      logAiFailure(scope, 'malformed_verdict_json')
      return { ok: false, reason: 'malformed_verdict_json' }
    }

    const parsed = zodSchema.safeParse(rawJson)
    if (!parsed.success) {
      logAiFailure(scope, 'invalid_response_schema')
      return { ok: false, reason: 'invalid_response_schema' }
    }

    return {
      ok: true,
      data: parsed.data,
      model: normalizedModel,
    }
  }

  return {
    isConfigured,
    model: normalizedModel,
    generateJson,
  }
}
