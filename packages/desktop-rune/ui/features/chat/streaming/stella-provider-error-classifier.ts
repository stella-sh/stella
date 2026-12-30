import { CAPABILITIES, type Capability } from '@stella/contracts/capabilities'
import { translateNow } from '@/shared/i18n/active-translator'
import { CHATGPT_PLAN_ERROR_MARK, chatGptRefusedSignIn } from '@stella/contracts/chatgpt-siwc'
import { engineFailureMarkOf } from '@stella/contracts/engine-failure-marks'
import {
  stellaUsageLimitOf,
  stripStellaUsageLimitMark,
} from '@stella/contracts/stella-usage-limit'
import {
  modelUnavailableText,
  STELLA_COULDNT_ANSWER_MESSAGE,
  STELLA_SESSION_UNAVAILABLE_MESSAGE,
} from '@stella/contracts/gateway/model-unavailable'
import {
  LOCAL_MODEL_MISSING_MARK,
  LOCAL_MODEL_UNREACHABLE_MARK,
} from '@stella/contracts/local-model'

export type StellaProviderErrorKind =
  | 'account-auth'
  | 'billing'
  | 'capability-required'
  | 'chatgpt-auth'
  | 'chatgpt-plan-unavailable'
  | 'chatgpt-usage-limit'
  | 'claude-code-login'
  | 'claude-code-not-installed'
  | 'claude-code-unusable'
  | 'claude-code-usage-limit'
  | 'content-blocked'
  | 'context-limit'
  | 'free-allowance-exhausted'
  | 'gemini-login'
  | 'gemini-usage-limit'
  | 'local-model-missing'
  | 'local-model-unreachable'
  | 'malformed-request'
  | 'model-restriction'
  | 'model-unavailable'
  | 'network'
  | 'provider-access'
  | 'provider-usage-limit'
  | 'rate-limit'
  | 'service-unavailable'
  | 'sign-in-required'
  | 'timeout'
  | 'unknown'

export type StellaProviderErrorClassification = {
  kind: StellaProviderErrorKind
  message: string
  detail?: string
  capability?: Capability
  accessRefusedByGateway?: boolean
}

const signInRequiredMatchers = [
  'sign in required',
  'stella models need a stella account',
] as const

const signInRequiredCodePattern = /(?<!engine_)sign_in_required/

const capabilityMarkerPattern = /\[capability\/([a-z0-9_]+)\]/

const extractCapability = (normalized: string): Capability | null => {
  const marked = normalized.match(capabilityMarkerPattern)?.[1]
  if (marked) {
    const match = CAPABILITIES.find((capability) => capability === marked)
    if (match) return match
  }
  return (
    CAPABILITIES.find((capability) => normalized.includes(capability)) ?? null
  )
}

const chatGptUsageLimitMatcher = 'you have hit your chatgpt usage limit'

/*
 * A ChatGPT plan's own refusals (Sign in with ChatGPT,
 * https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery).
 * The ChatGPT provider marks every error of a turn on a ChatGPT plan with
 * CHATGPT_PLAN_ERROR_MARK, so its 401s, 403s and missing models name ChatGPT.
 */
const chatGptUsageLimitCodes = [
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_workplace_individual_usage_limit_exceeded',
] as const

const chatGptPlanUnavailableCodes = [
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_route_not_supported',
  'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context',
] as const

// OpenAI's "The model `x` does not exist or you do not have access to it."
const modelMissingMatchers = [
  'model_not_found',
  'does not exist or you do not have access',
] as const

export const isChatGptPlanError = (reason: string | null | undefined): boolean =>
  (reason ?? '').toLowerCase().includes(CHATGPT_PLAN_ERROR_MARK)

export const stripChatGptPlanMark = (message: string): string =>
  message.split(CHATGPT_PLAN_ERROR_MARK).join('').trim()

const claudeUsageLimitMatchers = [
  'claude usage limit reached',
  'claude ai usage limit reached',
] as const

const providerUsageLimitMatchers = [
  'usage limit reached',
  'usage_limit_reached',
  'hit your usage limit',
  'insufficient_quota',
  'exceeded your current quota',
  'quota exceeded',
  'exhausted your quota',
  'resource_exhausted',
  'credit balance is too low',
  'insufficient credits',
  'insufficient balance',
] as const

const chatGptAuthMatchers = [
  'token_expired',
  'token_revoked',
  'authentication token is expired',
  'token is expired',
  'token has expired',
  'try signing in again',
  'refresh token was revoked',
] as const

const isCodexTransportError = (normalized: string): boolean =>
  /(?:^|\s)codex\s+error\b/.test(normalized)

const rateLimitMatchers = [
  'rate limit exceeded',
  'too many requests',
] as const

const stellaRateLimitMatchers = [
  'rate_limited',
  'concurrency_limit',
  'tier_paused',
  'too many capability exchanges',
  'too many refused capability exchanges',
  'sending model requests too quickly',
  'too many model requests',
  'managed model access is paused',
] as const

const authMatchers = [
  'unauthorized',
  'unauthenticated',
  'invalid token',
  'token expired',
  'expired token',
] as const

const providerCredentialMatchers = [
  'authentication failed',
  'api key',
  'forbidden',
  'permission denied',
] as const

const claudeCodeLoginRequiredMatcher = '[claude-code/login-required]'
const claudeCodeUsageLimitMatcher = '[claude-code/usage-limit]'
const claudeCodeNotInstalledMatcher = '[claude-code/not-installed]'
const claudeCodeUnusableMatcher = '[claude-code/cli-unusable]'
export const claudeCodeKeychainUnreachableMatcher = '[claude-code/keychain-unreachable]'
const antigravityLoginRequiredMatcher = '[antigravity/login-required]'
const antigravityUsageLimitMatcher = '[antigravity/usage-limit]'

const modelRestrictionMatchers = [
  'unsupported stella model selection',
  'invalid stella model selection',
  'model not available',
  'model is not available',
  'model not found',
  'unknown model',
  ...modelMissingMatchers,
] as const

const serviceUnavailableMatchers = [
  'upstream gateway is not configured',
  'stella runtime returned no response body',
  'stella runtime error: 5',
  'failed to generate stella completion',
  'streaming completion failed',
  'server_error',
  'server_is_overloaded',
  'service_unavailable_error',
  'model_unavailable',
  'budget_exhausted',
  'spending budget is exhausted',
  'spending budget is exhausted',
] as const

const contextLimitMatchers = [
  'context overflow',
  'context length',
  'context window',
  'maximum context',
  'max context',
  'too many tokens',
  'input is too long',
  'request too large',
  'output-token cap',
] as const

const timeoutMatchers = [
  'timed out',
  'timeout',
  'etimedout',
  'deadline exceeded',
  'did not produce activity',
] as const

const networkMatchers = [
  "couldn't renew this computer's chatgpt sign-in",
  'connection refused',
  'connection reset',
  'connection closed',
  'network error',
  'network offline',
  "gemini couldn't reach google's servers",
  'fetch failed',
  'failed to fetch',
  'socket hang up',
  'unexpected eof',
  'premature close',
  'econnrefused',
  'econnreset',
  'econnaborted',
  'enetunreach',
  'enetdown',
  'ehostunreach',
  'enotfound',
  'eai_again',
  'eai_fail',
  'eai_noname',
  'getaddrinfo',
  'temporary failure in name resolution',
  'name or service not known',
  'nodename nor servname provided',
  'no such host is known',
  'could not resolve host',
  "couldn't resolve host",
  // The Anthropic and OpenAI SDKs' words for a request that got no answer.
  'connection error',
  // Bun's fetch, which Stella's runtime runs on.
  'unable to connect. is the computer able to access the url',
  'the socket connection was closed unexpectedly',
  'failedtoopensocket',
] as const

const contentBlockedMatchers = [
  'blocked by policy',
  'content filter',
  'content policy',
  'content_filter',
  'content blocked',
  'moderation blocked',
  'prompt blocked',
  'prohibited content',
  'safety filter',
  'safety refusal',
  'stop reason: "refusal"',
  'stop reason: "safety"',
] as const

const malformedRequestMatchers = [
  'bad request',
  'invalid_request_error',
  'request validation',
  'stella request body must be valid json',
  'validation error',
  'received text_delta for non-text content',
  'received text_end for non-text content',
  'received thinking_delta for non-thinking content',
  'received thinking_end for non-thinking content',
  'received toolcall_delta for non-toolcall content',
] as const

const includesAny = (
  normalized: string,
  matchers: readonly string[],
): boolean => matchers.some((matcher) => normalized.includes(matcher))

const ENGINE_MARK = /^\s*\[([a-z-]+)\/([a-z-]+)\]\s*/

const withoutEngineMark = (text: string): string =>
  engineFailureMarkOf(text) ? text.replace(ENGINE_MARK, '') : text

const statusCodeFromError = (marked: string): number | null => {
  const normalized = withoutEngineMark(marked)
  // OpenAI-style SDKs report "<status> <message>", with no word before it;
  // pi's providers report "<provider> API error (<status>): <body>".
  const match =
    normalized.match(/\bapi error \(([45]\d{2})\)/) ??
    normalized.match(
      /\b(?:http(?: status)?|status(?: code)?|error(?: code)?|code)\s*[:=]?\s*([45]\d{2})\b/i,
    ) ?? normalized.match(/^([45]\d{2})\s/)
  if (!match?.[1]) return null
  const status = Number(match[1])
  return Number.isFinite(status) ? status : null
}

const nestedErrorMessage = (value: unknown, depth = 0): string | null => {
  if (depth > 4 || value == null) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || null
  }
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  for (const key of ['message', 'error', 'detail', 'reason']) {
    const candidate = nestedErrorMessage(record[key], depth + 1)
    if (candidate) return candidate
  }
  return null
}

const extractJsonErrorMessage = (message: string): string | null => {
  const candidates = [message]
  const objectStart = message.indexOf('{')
  const objectEnd = message.lastIndexOf('}')
  if (objectStart >= 0 && objectEnd > objectStart) {
    candidates.push(message.slice(objectStart, objectEnd + 1))
  }
  for (const candidate of candidates) {
    try {
      const extracted = nestedErrorMessage(JSON.parse(candidate))
      if (extracted) return extracted
    } catch {}
  }
  return null
}

const redactErrorSecrets = (message: string): string =>
  message
    .replace(/\bbearer\s+[a-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk)-[a-z0-9_-]{8,}\b/gi, '[redacted]')
    .replace(
      /([?&](?:api[_-]?key|access[_-]?token|token|secret)=)[^&\s]+/gi,
      '$1[redacted]',
    )
    .replace(
      /((?:api[_-]?key|access[_-]?token|token|secret)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[redacted]',
    )

const friendlyUnknownErrorDetail = (marked: string): string => {
  const message = withoutEngineMark(marked)
  const extracted = stripStellaUsageLimitMark(
    extractJsonErrorMessage(stripChatGptPlanMark(message)) ??
      stripChatGptPlanMark(message),
  )
  const firstUsefulLine =
    extracted.split(/\n\s*(?:at\s+|caused by:)/i, 1)[0] ?? ''
  const cleaned = redactErrorSecrets(firstUsefulLine)
    .replace(
      /^\s*(?:codex|provider|stella runtime)\s+error(?:\s*\([^)]*\))?\s*[:=-]\s*/i,
      '',
    )
    .replace(/^\s*\[(?:error|fatal)[^\]]*\]\s*/i, '')
    .replace(/^\s*\{\{\s*(?:error|fatal)[^}]*\}\}\s*/i, '')
    .replace(/^\s*(?:error|fatal|exception)\s*[:=-]\s*/i, '')
    .replace(
      /^\s*(?:http(?: status)?|status(?: code)?|error(?: code)?|code)\s*[:=]?\s*[45]\d{2}\s*[:=-]?\s*/i,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim()
  if (
    !cleaned ||
    /^(?:unknown error|an unknown error occurred|something went wrong)$/i.test(
      cleaned,
    )
  ) {
    return translateNow('chat.providerError.unknown.description')
  }
  if (cleaned.length <= 280) return cleaned
  return `${cleaned.slice(0, 277).trimEnd()}…`
}

const UNAVAILABLE_SENTENCES = [
  'is unavailable right now. try again in a few minutes, or choose another model.',
  'is unavailable right now. try again in a few minutes, or pick another model.',
]
const COULDNT_ANSWER_SENTENCE = STELLA_COULDNT_ANSWER_MESSAGE.toLowerCase()

// The CLI frames both Google account refusals and server failures as warning text.
// Only named temporary failures get a manual retry. Never replay a Google warning automatically.
export const geminiWarningCause = (text: string) => {
  if (/disabled in this account|submit an appeal|violation of terms of service/.test(text)) return 'account_disabled'
  if (/verify your account|verification required/.test(text)) return 'verification_required'
  if (/doesn't offer gemini through antigravity/.test(text)) return 'location_refused'
  if (/didn't give gemini a model/.test(text)) return 'no_models'
  if (/google refused this gemini request|permission[_ ]denied|not authorized|not available in your (?:region|country)/.test(text)) return 'access_denied'
  if (text.includes("gemini couldn't reach google's servers")) return 'network'
  if (/unspecified provider stop reason|response attempt was discarded/.test(text)) return 'provider_stop'
  if (/temporarily unavailable|server encountered an error|internal server error|overloaded|capacity shortage|http 50[0234]\b/.test(text)) return 'server_error'
  return 'warning'
}

export const geminiOffersRetry = (reason: string | null | undefined): boolean => {
  const text = (reason ?? '').trim().toLowerCase()
  const mark = engineFailureMarkOf(text)
  if (mark?.engine !== 'antigravity') return false
  if (mark.reason === 'warning') return ['network', 'provider_stop', 'server_error'].includes(geminiWarningCause(text))
  return ['empty-result', 'idle-timeout', 'process-ended', 'spawn-failed'].includes(mark.reason)
}

export const classifyStellaProviderError = (
  reason: string | null | undefined,
): StellaProviderErrorClassification => {
  const message = (reason ?? '').trim()
  const normalized = message.toLowerCase()
  // A session start that outlasted a short outage of ours: not the person's provider access, whatever wraps it.
  if (message.includes(STELLA_SESSION_UNAVAILABLE_MESSAGE)) return { kind: 'service-unavailable', message }
  const usageLimit = stellaUsageLimitOf(normalized)
  if (usageLimit === 'free_allowance') {
    return { kind: 'free-allowance-exhausted', message }
  }
  if (usageLimit === 'plan_limit') {
    return { kind: 'billing', message }
  }
  const unavailable =
    modelUnavailableText(message) ??
    (normalized.includes(COULDNT_ANSWER_SENTENCE)
      ? STELLA_COULDNT_ANSWER_MESSAGE
      : UNAVAILABLE_SENTENCES.some((sentence) => normalized.includes(sentence))
        ? message.replace(/^stella couldn't answer:\s*/iu, '')
        : null)
  if (unavailable) {
    return { kind: 'model-unavailable', message, detail: unavailable }
  }
  const statusCode = statusCodeFromError(normalized)

  if (normalized.includes(claudeCodeLoginRequiredMatcher)) {
    return { kind: 'claude-code-login', message }
  }
  if (normalized.includes(claudeCodeUsageLimitMatcher)) {
    return { kind: 'claude-code-usage-limit', message }
  }
  if (normalized.includes(claudeCodeNotInstalledMatcher)) {
    return { kind: 'claude-code-not-installed', message }
  }
  if (
    normalized.includes(claudeCodeUnusableMatcher) ||
    normalized.includes(claudeCodeKeychainUnreachableMatcher)
  ) {
    return { kind: 'claude-code-unusable', message }
  }
  if (normalized.includes(antigravityLoginRequiredMatcher)) {
    return { kind: 'gemini-login', message }
  }
  if (normalized.includes(antigravityUsageLimitMatcher)) {
    return { kind: 'gemini-usage-limit', message }
  }
  const mark = engineFailureMarkOf(normalized)
  if (mark?.engine === 'antigravity') {
    const detail = withoutEngineMark(message)
    if (mark.reason === 'warning' && geminiOffersRetry(normalized)) {
      return { kind: geminiWarningCause(normalized) === 'network' ? 'network' : 'service-unavailable', message, detail }
    }
    if (mark.reason === 'warning' || mark.reason === 'refusal') return { kind: 'provider-access', message, detail }
    if (mark.reason === 'model-restriction') return { kind: 'model-restriction', message, detail }
    if (mark.reason === 'idle-timeout') return { kind: 'timeout', message, detail }
  }
  if (normalized.includes(LOCAL_MODEL_UNREACHABLE_MARK)) {
    return { kind: 'local-model-unreachable', message }
  }
  if (normalized.includes(LOCAL_MODEL_MISSING_MARK)) {
    return { kind: 'local-model-missing', message }
  }
  if (engineFailureMarkOf(normalized)?.engine === 'claude-code' && engineFailureMarkOf(normalized)?.reason === 'unreachable') {
    return { kind: 'network', message }
  }
  if (includesAny(normalized, claudeUsageLimitMatchers)) {
    return { kind: 'claude-code-usage-limit', message }
  }
  if (
    includesAny(normalized, signInRequiredMatchers) ||
    signInRequiredCodePattern.test(normalized) ||
    /\b(?:stella is not signed in|this computer is not signed in to stella)(?=$|[.!?])/.test(normalized)
  ) {
    return { kind: 'sign-in-required', message }
  }
  if (
    normalized.includes(chatGptUsageLimitMatcher) ||
    includesAny(normalized, chatGptUsageLimitCodes) ||
    (isCodexTransportError(normalized) &&
      normalized.includes('usage_limit_reached'))
  ) {
    return { kind: 'chatgpt-usage-limit', message }
  }
  if (includesAny(normalized, chatGptPlanUnavailableCodes)) {
    return { kind: 'chatgpt-plan-unavailable', message }
  }
  if (normalized.includes(CHATGPT_PLAN_ERROR_MARK)) {
    if (includesAny(normalized, modelMissingMatchers)) {
      return { kind: 'model-restriction', message }
    }
    if (
      statusCode === 401 ||
      normalized.includes('chatgpt sign-in on this computer has ended') ||
      (statusCode === null && chatGptRefusedSignIn(normalized))
    ) {
      return { kind: 'chatgpt-auth', message }
    }
    if (statusCode === 403) {
      return { kind: 'chatgpt-plan-unavailable', message }
    }
  }
  if (
    includesAny(normalized, chatGptAuthMatchers) ||
    (isCodexTransportError(normalized) &&
      (includesAny(normalized, authMatchers) || statusCode === 401))
  ) {
    return { kind: 'chatgpt-auth', message }
  }
  if (capabilityMarkerPattern.test(normalized)) {
    const capability = extractCapability(normalized)
    return {
      kind: 'capability-required',
      message,
      ...(capability ? { capability } : {}),
    }
  }
  // The gateway can refuse access for the account or its network. Don't infer
  // a Terms violation from the code, or offer a different key as a remedy.
  if (normalized.includes('stella model gateway') && /\bowner_suspended\b/.test(normalized)) {
    return {
      kind: 'provider-access',
      message,
      detail: translateNow('chat.providerError.providerAccess.gatewayRefused'),
      accessRefusedByGateway: true,
    }
  }
  if (includesAny(normalized, providerUsageLimitMatchers)) {
    return { kind: 'provider-usage-limit', message }
  }
  // Payment required doesn't say which account, or that a quota ran out.
  if (statusCode === 402) {
    return { kind: 'provider-access', message, detail: translateNow('chat.providerError.providerAccess.paymentRequired') }
  }
  if (includesAny(normalized, stellaRateLimitMatchers)) {
    return { kind: 'rate-limit', message, detail: translateNow('chat.providerError.rateLimit.stellaDetail') }
  }
  if (includesAny(normalized, rateLimitMatchers) || statusCode === 429) {
    return { kind: 'rate-limit', message }
  }
  const answeredWithRefusal =
    statusCode !== null && statusCode >= 400 && statusCode < 500 && statusCode !== 408
  if (!answeredWithRefusal) {
    if (includesAny(normalized, timeoutMatchers) || statusCode === 504) {
      return { kind: 'timeout', message }
    }
    if (includesAny(normalized, networkMatchers)) {
      return { kind: 'network', message }
    }
  }
  if (includesAny(normalized, authMatchers)) {
    return { kind: 'account-auth', message }
  }
  if (
    includesAny(normalized, providerCredentialMatchers) ||
    /\bauthentication_error\b/.test(normalized) ||
    statusCode === 401 ||
    statusCode === 403
  ) {
    return { kind: 'provider-access', message }
  }
  if (includesAny(normalized, modelRestrictionMatchers)) {
    return { kind: 'model-restriction', message }
  }
  if (includesAny(normalized, contextLimitMatchers) || statusCode === 413) {
    return { kind: 'context-limit', message }
  }
  if (includesAny(normalized, contentBlockedMatchers)) {
    return { kind: 'content-blocked', message }
  }
  if (
    includesAny(normalized, timeoutMatchers) ||
    statusCode === 408 ||
    statusCode === 504
  ) {
    return { kind: 'timeout', message }
  }
  if (includesAny(normalized, networkMatchers)) {
    return { kind: 'network', message }
  }
  if (
    includesAny(normalized, serviceUnavailableMatchers) ||
    (statusCode !== null && statusCode >= 500)
  ) {
    return { kind: 'service-unavailable', message }
  }
  if (
    includesAny(normalized, malformedRequestMatchers) ||
    statusCode === 400 ||
    statusCode === 422
  ) {
    return { kind: 'malformed-request', message }
  }
  return {
    kind: 'unknown',
    message,
    detail: friendlyUnknownErrorDetail(message),
  }
}

const LIMIT_OR_AUTH_KINDS = new Set<StellaProviderErrorKind>([
  'account-auth',
  'billing',
  'capability-required',
  'chatgpt-auth',
  'chatgpt-plan-unavailable',
  'chatgpt-usage-limit',
  'claude-code-login',
  'claude-code-not-installed',
  'claude-code-usage-limit',
  'free-allowance-exhausted',
  'gemini-login',
  'gemini-usage-limit',
  'provider-access',
  'provider-usage-limit',
  'rate-limit',
  'sign-in-required',
])

export const isStellaLimitOrAuthClassification = (
  classification: StellaProviderErrorClassification,
): boolean => LIMIT_OR_AUTH_KINDS.has(classification.kind)

const TURN_ERROR_CAUSE_CODES = [
  'subscription_sharing_workplace_individual_usage_limit_exceeded',
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_unsupported_capability',
  'subscription_sharing_route_not_supported',
  'subscription_sharing_invalid_user',
  'subscription_sharing_user_unavailable',
  'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context',
  'econnreset',
  'econnrefused',
  'econnaborted',
  'enetunreach',
  'ehostunreach',
  'enotfound',
  'etimedout',
  'eai_again',
  'token_expired',
  'token_revoked',
  'no api key for provider',
  'incorrect api key',
  // Ahead of 'invalid_request_error', the type OpenAI sends with it.
  'model_not_found',
  'does not exist or you do not have access',
  'model_unavailable',
  'budget_exhausted',
  'reply_budget_spent',
  'spending budget is exhausted',
  'usage_limit',
  'request_limit',
  'rate_limited',
  'concurrency_limit',
  'tier_paused',
  'sign_in_required',
  'challenge_required',
  'dpop_invalid',
  'capability_expired',
  'capability_invalid',
  'generation_stale',
  'model_forbidden',
  'model_revision_mismatch',
  'execution_mismatch',
  'owner_suspended',
  'upstream_timeout',
  'upstream_error',
  'body_too_large',
  'insufficient_quota',
  'rate_limit_exceeded',
  'rate_limit_error',
  'overloaded_error',
  'context_length_exceeded',
  'invalid_api_key',
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'server_error',
  'api_error',
  'enametoolong',
  'e2big',
  'enoent',
  'eacces',
  'socket hang up',
  'fetch failed',
  'premature close',
  'unexpected eof',
  'certificate',
  'self signed',
  'unexpected token',
  'is not valid json',
  'cannot read properties',
  'is not a function',
  'is not defined',
  'aborted',
  'terminated',
  'timed out',
  'no response body',
  'empty response',
  'did not produce activity',
  'could not be verified',
  'is not signed in',
  'not configured',
  // Google's own Gemini limits (the Antigravity CLI's words).
  'exhausted your quota',
  'individual quota',
  'credits balance',
  'prepaid balance',
  'payment required',
  'resource_exhausted',
] as const

const causeToken = (value: string): string =>
  value.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'none'

const TURN_ERROR_SHAPES: readonly (readonly [string, string])[] = [
  ['no api key for provider', 'no_api_key'],
  ['chatgpt sign-in on this computer has ended', 'sign_in_ended'],
  ["couldn't renew this computer's chatgpt sign-in", 'sign_in_renewal_failed'],
  ['stream ended before a terminal response event', 'stream_unterminated'],
  ['stream ended without a stop reason', 'no_stop_reason'],
  ['completed with an unfinished tool call', 'unfinished_tool_call'],
  ['unhandled stop reason', 'unhandled_stop_reason'],
  ['an unknown error occurred', 'unknown_error'],
  ['connection error', 'connection_error'],
  ["chatgpt didn't answer", 'no_answer'],
  ['ran out of room while thinking', 'ran_out_thinking'],
  ['stella gateway returned a malformed', 'gateway_malformed'],
  ['stella provider cannot serve', 'stella_unservable'],
  ['model catalog names no gateway', 'no_gateway'],
  ["isn't a model stella can run", 'model_not_runnable'],
  ['it was not opened on the', 'wrong_engine'],
  ['no other model to continue with', 'no_fallback_model'],
  ['unable to prepare attachment', 'attachment_prepare_failed'],
  ["stella's runtime is restarting", 'runtime_restarting'],
  ['that chat is on another computer', 'chat_elsewhere'],
  ['sign in to stella to', 'stella_sign_in_needed'],
  ['not signed in to stella', 'stella_sign_in_needed'],
  // Bun's fetch, named shortly (the classifier reads these as network failures).
  ['is the computer able to access the url', 'unable_to_connect'],
  ['the socket connection was closed unexpectedly', 'socket_closed'],
  ['failedtoopensocket', 'failed_to_open_socket'],
  ['so this computer does not answer it', 'chat_runs_elsewhere'],
  ["couldn't hold this message behind", 'send_queue_unsaved'],
  ["stella's runtime on this computer isn't responding", 'runtime_not_responding'],
  ['stella gateway could not resolve', 'model_resolve_failed'],
  ['models not ready', 'models_not_ready'],
  ["doesn't run on this computer", 'engine_not_here'],
  ['takes messages over the device link', 'device_link_refused'],
  ['bad message id', 'device_link_refused'],
  // A reply that wasn't JSON (an error page, say), in V8's and Bun's words.
  ['is not valid json', 'bad_json'],
  ['json parse error', 'bad_json'],
  ['unexpected end of json', 'bad_json'],
  // Bun's own words for a JavaScript TypeError and RangeError.
  ['is not an object (evaluating', 'typeerror'],
  ['is not a function', 'typeerror'],
  ['maximum call stack size exceeded', 'rangeerror'],
  ['database is locked', 'sqlite_busy'],
  ['database or disk is full', 'sqlite_full'],
  ['database disk image is malformed', 'sqlite_corrupt'],
  ['unable to open database file', 'sqlite_cantopen'],
  ['disk i/o error', 'sqlite_ioerr'],
  ['attempt to write a readonly database', 'sqlite_readonly'],
  // pi-durable on a document a newer Pi wrote ("Document … has newer version 4 than 3").
  ['has newer version', 'pi_newer_version'],
]

const SYSTEM_ERROR_CODE =
  /\b(eacces|eperm|ebusy|enospc|emfile|enfile|eexist|enoent|enotdir|eisdir|erofs|eio|eagain|enotempty|enametoolong|edquot|exdev|eloop|etxtbsy|sqlite_(?:error|internal|perm|abort|busy|locked|nomem|readonly|interrupt|ioerr|corrupt|notfound|full|cantopen|protocol|empty|schema|toobig|constraint|mismatch|misuse|nolfs|auth|format|range|notadb))(?=[:_])/

const LATE_SHAPES: readonly (readonly [string, string])[] = [
  ['response incomplete', 'response_incomplete'],
  ['error code', 'stream_error_event'],
]

const CLASSIFIER_PHRASES: readonly string[] = [
  ...signInRequiredMatchers,
  ...chatGptUsageLimitCodes,
  ...chatGptPlanUnavailableCodes,
  ...modelMissingMatchers,
  ...claudeUsageLimitMatchers,
  ...providerUsageLimitMatchers,
  ...chatGptAuthMatchers,
  ...rateLimitMatchers,
  ...stellaRateLimitMatchers,
  ...authMatchers,
  ...providerCredentialMatchers,
  ...modelRestrictionMatchers,
  ...contextLimitMatchers,
  ...contentBlockedMatchers,
  ...timeoutMatchers,
  ...networkMatchers,
  ...serviceUnavailableMatchers,
  ...malformedRequestMatchers,
]

// OpenAI's error code the client appends to a statusless stream error, just
// before the ChatGPT mark ("… (token_expired) [chatgpt/plan]").
const CHATGPT_STREAM_ERROR_CODE = /\(([a-z][a-z0-9_]{2,60})\)\s*\[chatgpt\/plan\]/

const JS_ERROR_CLASS = /\b(type|reference|syntax|range|abort|dom|uri)error\b/

export type TurnErrorOrigin = 'start'

export const turnErrorCause = (
  reason: string | null | undefined,
  origin?: TurnErrorOrigin,
): string => {
  const normalized = (reason ?? '').trim().toLowerCase()
  const source = normalized.includes('[local-model/')
    ? 'local'
    : normalized.includes(CHATGPT_PLAN_ERROR_MARK)
    ? 'chatgpt'
    : normalized.includes('session capability exchange') ||
        normalized.includes(STELLA_SESSION_UNAVAILABLE_MESSAGE.toLowerCase())
    ? 'mint'
    : normalized.includes('trial capability')
      ? 'trial'
      : normalized.includes('[claude-code/')
        ? 'claude_code'
        : normalized.includes('[antigravity/')
          ? 'antigravity'
        : isCodexTransportError(normalized)
          ? 'codex'
          : normalized.includes('stella model gateway') || normalized.includes('capability')
            ? 'gateway'
            : origin ?? (normalized ? 'other' : 'empty')
  const status = statusCodeFromError(normalized)
  const mark = engineFailureMarkOf(normalized)?.reason
  if (source === 'antigravity' && mark === 'warning') return `antigravity:${status ?? 'none'}:${geminiWarningCause(normalized)}`
  const known = TURN_ERROR_CAUSE_CODES.find((candidate) => normalized.includes(candidate))
  const chatGptCode =
    source === 'chatgpt' && CHATGPT_STREAM_ERROR_CODE.test(normalized) ? 'stream_error_code' : undefined
  const shape = TURN_ERROR_SHAPES.find(([phrase]) => normalized.includes(phrase))?.[1]
  const systemCode = SYSTEM_ERROR_CODE.exec(normalized)?.[1]
  const attachmentCode =
    shape === 'attachment_prepare_failed' && systemCode ? `${shape}_${systemCode}` : undefined
  const code = !normalized
    ? 'no_text'
    : attachmentCode ??
      known ??
      chatGptCode ??
      (mark && mark !== 'failed' ? mark : undefined) ??
      shape ??
      systemCode ??
      CLASSIFIER_PHRASES.find((phrase) => normalized.includes(phrase)) ??
      LATE_SHAPES.find(([phrase]) => normalized.includes(phrase))?.[1] ??
      JS_ERROR_CLASS.exec(normalized)?.[0] ??
      'unknown'
  return `${source}:${status ?? 'none'}:${causeToken(code)}`
}

export const heldTurnCause = (
  state: 'usage-limit' | 'login-required',
  detail?: 'keychain',
): string =>
  state === 'usage-limit'
    ? 'claude_code:none:usage_limit_paused'
    : detail === 'keychain'
      ? 'claude_code:none:keychain_unreachable'
      : 'claude_code:none:login_required'
