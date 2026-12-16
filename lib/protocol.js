/** Pure identifiers and provider-failure classification. No DSH imports. */

export const PROVIDER_ID = 'model-fuse'
export const PROVIDER_NAME = 'Model Fuse'
/** Trim a user-facing selector group name and keep providerInfo non-empty. */
export function normalizeProviderName(value, fallback = PROVIDER_NAME) {
  const text = typeof value === 'string' ? value.trim().slice(0, 48) : ''
  return text || fallback
}
export const STATE_VERSION = 1
export const DEFAULT_COOLDOWN_MS = 30 * 60_000
export const DEFAULT_RATE_COOLDOWN_MS = 60_000
export const DEFAULT_RISK_COOLDOWN_MS = 60 * 60_000
export const DEFAULT_AUTH_COOLDOWN_MS = 360 * 60_000
export const DEFAULT_UNAVAILABLE_COOLDOWN_MS = 360 * 60_000
export const DEFAULT_TIMEOUT_COOLDOWN_MS = 60_000
export const DEFAULT_TRANSIENT_COOLDOWN_MS = 30_000
export const MAX_AGGREGATES = 64
export const MAX_MEMBERS = 32
export const FAILURE_KINDS = Object.freeze([
  'quota', 'billing', 'rate_limit', 'risk', 'auth', 'unavailable', 'timeout', 'transient',
])

/** Collision-free JSON-friendly key for one real route. */
export function keyOf(provider, model) {
  return JSON.stringify([String(provider), String(model)])
}

export function parseKey(key) {
  try {
    const parts = JSON.parse(key)
    if (Array.isArray(parts) && parts.length === 2 && typeof parts[0] === 'string' && typeof parts[1] === 'string') {
      return { provider: parts[0], model: parts[1] }
    }
  } catch { /* not a Model Fuse key */ }
  return null
}

/** Keep provider error text useful without persisting credentials or flooding the UI. */
export function sanitizeMessage(value, max = 320) {
  let text = value instanceof Error ? value.message : typeof value === 'string' ? value : String(value ?? '')
  text = text
    .replace(/\b(?:sk|rk|pk|dshm)[-_][A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted]')
    .replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length === 0) text = 'unknown provider error'
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const TRANSIENT_CODES = new Set([
  'ABORTED', 'TIMEOUT', 'TRANSPORT', 'NETWORK', 'SERVER', 'STREAM_CUT', 'EMPTY_RESPONSE',
  'OVERLOADED', 'UNAVAILABLE', 'BAD_GATEWAY',
])
const RATE_CODES = new Set([
  'RATE_LIMIT', 'RATE_LIMITED', 'RATE_LIMIT_EXCEEDED', 'TOO_MANY_REQUESTS',
  'THROTTLED', 'THROTTLING',
])
const AUTH_CODES = new Set([
  'AUTH', 'UNAUTHORIZED', 'UNAUTHENTICATED', 'AUTHENTICATION', 'INVALID_CREDENTIAL', 'INVALID_API_KEY',
  'AUTHORIZATION_REQUIRED', 'PERMISSION_DENIED', 'PERMISSION', 'FORBIDDEN', 'ACCOUNT_AUTH', 'ACCOUNT_PERMISSION',
  'ACCOUNT_SIGN_IN_REQUIRED', 'MISSING_CREDENTIAL', 'NO_CREDENTIAL', 'NO_CREDENTIAL_STORE',
  'NOT_LOGGED_IN', 'LOGIN_REQUIRED', 'LOGIN_EXPIRED', 'TOKEN_EXPIRED', 'INVALID_TOKEN', 'STAR_REQUIRED',
])
const QUOTA_CODES = new Set([
  'QUOTA', 'QUOTA_EXCEEDED', 'QUOTA_EXHAUSTED', 'ACCOUNT_QUOTA', 'QUOTA_DEPLETED',
  'INSUFFICIENT_QUOTA', 'INSUFFICIENT_QUOTA_ERROR', 'INSUFFICIENT_BALANCE',
  'INSUFFICIENT_CREDITS', 'INSUFFICIENT_CREDIT', 'CREDITS_EXHAUSTED', 'CREDIT_EXHAUSTED',
  'OUT_OF_CREDITS', 'OUT_OF_QUOTA', 'USAGE_LIMIT', 'USAGE_LIMIT_REACHED', 'USAGE_LIMIT_EXCEEDED',
  'BILLING_HARD_LIMIT', 'BILLING_LIMIT_REACHED', 'FREE_USAGE_LIMIT', 'FREEUSAGELIMITERROR',
  'RATE_LIMIT', 'RATE_LIMITED', 'RATE_LIMIT_EXCEEDED', 'TOO_MANY_REQUESTS',
  'THROTTLED', 'THROTTLING', 'RESOURCE_EXHAUSTED', 'RESOURCE_EXHAUSTED_ERROR',
  'OVERUSAGE', 'SPEND_LIMIT_REACHED', 'MODEL_QUOTA_EXCEEDED',
])
const CONTEXT_CODES = new Set([
  'CONTEXT_WINDOW_EXCEEDED', 'CONTEXT_LENGTH_EXCEEDED', 'MODEL_CONTEXT_WINDOW_EXCEEDED',
  'MAX_TOKENS_EXCEEDED', 'PROMPT_TOO_LONG', 'TOKEN_LIMIT_EXCEEDED',
])
const RISK_EXPLICIT_CODES = new Set([
  'RISK', 'RISK_CONTROL', 'ACCOUNT_RISK', 'ACCOUNT_SUSPENDED', 'ACCOUNT_DISABLED', 'ACCOUNT_BLOCKED',
  'ACCOUNT_RESTRICTED', 'ACCOUNT_FROZEN', 'SUSPENDED', 'BANNED', 'REGION_BLOCKED', 'REGION_RESTRICTED',
])
const ENVIRONMENT_CODES = new Set([
  'CONFIG_DISABLED', 'BUN_MISSING', 'MISSING_DEPENDENCY', 'MISSING_BINARY', 'PRECONDITION',
  'MODEL_UNSUPPORTED', 'UNKNOWN_MODEL', 'NO_ADAPTER', 'LANE_LOCKED', 'INVALID_CONFIG',
])
const TIMEOUT_CODES = new Set([
  'TIMEOUT', 'ETIMEDOUT', 'REQUEST_TIMEOUT', 'DEADLINE_EXCEEDED', 'GATEWAY_TIMEOUT', 'UPSTREAM_TIMEOUT',
])
const TRANSIENT_EXTRA_CODES = new Set([
  'TRANSPORT', 'NETWORK', 'SERVER', 'STREAM_CUT', 'STREAM_CLOSED', 'STREAM_INTERRUPTED',
  'EMPTY_RESPONSE', 'OVERLOADED', 'UNAVAILABLE', 'BAD_GATEWAY', 'INTERNAL_ERROR',
  'INTERNAL_SERVER_ERROR', 'GATEWAY_TIMEOUT', 'SERVICE_UNAVAILABLE', 'PI_AI_ERROR',
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
])

const CONTEXT_RE = /context[ _-]?(?:window|length)|maximum context|prompt (?:is )?too long|input (?:is )?too long|reduce the length of the messages|too many (?:input )?tokens|上下文(?:长度|窗口|超限|过长|超出)|超出.{0,8}(?:上下文|最大长度)/i
const BILLING_RE = /insufficient[_ ]?(?:quota|balance|credits?|funds)|out of (?:credits?|quota)|credit balance (?:is )?(?:too low|not enough|insufficient)|(?:no|zero) (?:credits?|quota) (?:left|remaining|available)|billing hard limit|spend(?:ing)? limit|payment required|余额不足|欠费|充值余额不足/i
const QUOTA_RE = /quota[_ ]?(?:exceeded|exhausted|depleted|limit|reached)|(?:exceeded|exhausted|exhaust|hit|reached|used up|ran out of|run out of|out of).{0,40}(?:quota|credits?|allowance|daily limit|weekly limit|monthly limit|usage limit)|(?:daily|weekly|monthly|free tier|free usage|usage|token|per[ _-]?(?:day|month|hour|week))[\s\S]{0,24}(?:limit|quota)[\s\S]{0,30}(?:reached|exceeded|exhausted|hit)|(?:limit|quota)[\s\S]{0,110}\blimit\s*[:=]\s*0\b|额度(?:已)?(?:用完|耗尽|用尽|不足|到顶)|积分(?:已)?(?:用完|耗尽|用尽|不足)|配额(?:已)?(?:用完|耗尽|用尽|不足)|余额(?:已)?(?:不足|用完)|(?:今日|本月|每日|每月).{0,15}(?:次数|用量|额度).{0,10}(?:用完|耗尽|用尽|达到上限)/i
const RATE_RE = /too many requests|rate[ _-]?limit(?:ed|ing|s)?|throttl(?:ed|ing)|request(?:s)? (?:per|too) (?:minute|fast)|resource[_ ]?exhausted|请求过于频繁|请求太过频繁|访问过于频繁|操作太频繁|限流|速率限制/i
const RISK_RE = /风控|风险控制|账号被上游.{0,12}(?:暂时)?(?:停用|禁用|暂停|封禁|限制)|账号暂时无法使用|账号.{0,10}(?:暂时)?(?:停用|禁用|暂停|封禁|冻结|限制使用)|再次出现异常使用|永久停用|异常使用|账号风险|risk[ _-]?control|account[^\n]{0,80}(?:suspended|disabled|restricted|blocked|frozen|banned|under review)|temporarily suspended|permanently suspended|unusual activity|abnormal usage|region(?:al)? (?:restriction|blocked|not supported)|not available in your (?:region|country)|地区限制|区域限制/i
const AUTH_RE = /未配置凭据|请先登录|请登录|未登录|登录已过期|登录失效|凭据(?:缺失|无效|未配置|已过期)|凭证(?:缺失|无效|未配置)|缺少凭据|invalid[ _-]?api[ _-]?key|incorrect api key|api key (?:is )?(?:missing|invalid|not (?:set|configured))|authentication (?:failed|required)|not authenticated|unauthorized|unauthor(?:ised)|permission denied|access denied|forbidden|not (?:logged|signed) in|please (?:log|sign) ?in|login required|sign[- ]?in required|no (?:api )?key|credentials? (?:missing|not configured|invalid|expired)|token (?:expired|invalid|missing)|未授权|无权限|没有权限/i
const ENVIRONMENT_RE = /需要本机\s*Bun|OUR_FREE_MODEL_BUN|OUR_FREE_MODEL_FREE_TRANSPORT|Install Bun|Bun executable|Bun\s*可执行|requires?\s+(?:local\s+|the\s+local\s+)?Bun|command not found|executable not found|未安装.{0,20}(?:Bun|依赖)|缺少.{0,12}(?:依赖|可执行)/i
const TIMEOUT_RE = /timed?\s?out|time[- ]?out|timeout|deadline exceeded|响应超时|请求超时|连接超时|读取超时|超时/i
const TRANSIENT_RE = /overloaded|service unavailable|bad gateway|internal server error|server error|stream (?:closed|cut|interrupted|reset)|connection (?:reset|refused|closed|aborted|error)|socket hang up|network (?:error|unavailable)|fetch failed|temporarily unavailable|try again later|upstream (?:error|unavailable|closed)|empty (?:response|stream)|网关错误|服务不可用|服务器(?:繁忙|错误|异常)|连接(?:重置|中断|失败)|网络(?:异常|错误|不可用)|返回为空|空响应/i

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value.length > 0) return value
  return ''
}

/** Collect human-readable text across Error.cause chains and nested `error` fields. */
function failureMessage(source, max = 4000) {
  if (typeof source === 'string') return sanitizeMessage(source, max)
  const parts = []
  const seen = new Set()
  const visit = (value, depth) => {
    if (value === null || value === undefined || depth > 4 || seen.has(value)) return
    if (typeof value === 'string') { parts.push(value); return }
    if (typeof value !== 'object') return
    seen.add(value)
    if (typeof value.message === 'string' && value.message.length > 0) parts.push(value.message)
    else if (typeof value.detail === 'string' && value.detail.length > 0) parts.push(value.detail)
    if (value.error !== value) visit(value.error, depth + 1)
    if (value.cause !== value) visit(value.cause, depth + 1)
  }
  visit(source, 0)
  if (parts.length === 0 && typeof source?.name === 'string') parts.push(source.name)
  return sanitizeMessage(parts.join(' ') || '', max)
}

function failureCode(source) {
  if (source === null || typeof source !== 'object') return ''
  return firstString(source.code, source.errorCode, source.error?.code, source.cause?.code, source.cause?.error?.code)
    .toUpperCase()
}

function failureStatus(source) {
  if (source === null || typeof source !== 'object') return undefined
  for (const value of [source.status, source.statusCode, source.httpStatus, source.error?.status, source.cause?.status, source.cause?.statusCode]) {
    if (value === undefined || value === null || value === '') continue
    const n = Number(value)
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n
  }
  return undefined
}

function retryAfterCandidateMs(candidate, now = Date.now()) {
  if (candidate === undefined || candidate === null || candidate === '') return undefined
  const n = Number(candidate)
  if (Number.isFinite(n) && n > 0) return Math.ceil(n)
  const at = Date.parse(String(candidate))
  if (Number.isFinite(at) && at > 0) return Math.max(1000, at - now)
  return undefined
}

function retryAfterOf(source, now = Date.now()) {
  if (source === null || typeof source !== 'object') return undefined
  for (const candidate of [source.providerRetryAfterMs, source.retryAfterMs, source.retryAfter, source.error?.retryAfter]) {
    const ms = retryAfterCandidateMs(candidate, now)
    if (ms !== undefined) return ms
  }
  return undefined
}

const RECOVERY_RE = /(\d{4})[\/\-年](\d{1,2})[\/\-月](\d{1,2})日?[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(?:\(?\s*(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\s*\)?|(Z)|([+-]\d{2}:?\d{2}))?/gi
const DURATION_RE = /(?:\bin|\bafter|retry in|try again in)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b|(\d+(?:\.\d+)?)\s*(秒|秒钟|分钟|小时|天)\s*(?:后|再试)/i

/**
 * Parse an explicit recovery timestamp from an upstream notice (for example
 * "预计于 2026-12-17 12:18:28 (UTC+08:00) 恢复"). An explicit timezone wins
 * over an earlier local-time mention. Returns a positive delay in ms.
 */
export function parseRecoveryAfterMs(text, now = Date.now()) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  const explicit = []
  const local = []
  RECOVERY_RE.lastIndex = 0
  let match
  while ((match = RECOVERY_RE.exec(text)) !== null) {
    const [, y, mo, d, h, mi, s = '0', sign, tzH, tzM = '0', zulu, offset] = match
    const year = Number(y); const month = Number(mo); const day = Number(d)
    const hour = Number(h); const minute = Number(mi); const second = Number(s)
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) continue
    let ts
    if (sign !== undefined) {
      const offsetMs = (sign === '-' ? -1 : 1) * (Number(tzH) * 60 + Number(tzM)) * 60_000
      ts = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs
      explicit.push(ts)
    } else if (zulu !== undefined) {
      ts = Date.UTC(year, month - 1, day, hour, minute, second)
      explicit.push(ts)
    } else if (offset !== undefined) {
      const cleanOffset = offset.replace(':', '')
      const signN = cleanOffset[0] === '-' ? -1 : 1
      const offsetMs = signN * (Number(cleanOffset.slice(1, 3)) * 60 + Number(cleanOffset.slice(3, 5))) * 60_000
      ts = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs
      explicit.push(ts)
    } else {
      ts = new Date(year, month - 1, day, hour, minute, second).getTime()
      local.push(ts)
    }
  }
  const MAX_AHEAD = 31 * 24 * 3600_000
  const pick = list => {
    let best
    for (const ts of list) {
      const delta = ts - now
      if (delta > -60_000 && delta <= MAX_AHEAD && (best === undefined || ts < best)) best = ts
    }
    return best === undefined ? undefined : Math.max(1000, best - now)
  }
  const fromExplicit = pick(explicit)
  if (fromExplicit !== undefined) return fromExplicit
  return pick(local)
}

/** Parse "retry in 30 seconds" / "30 秒后再试" style relative hints. */
export function parseDurationHint(text) {
  if (typeof text !== 'string') return undefined
  const match = DURATION_RE.exec(text)
  if (!match) return undefined
  let amount; let unit
  if (match[1] !== undefined) {
    amount = Number(match[1]); unit = match[2].toLowerCase()
  } else {
    amount = Number(match[3]); unit = match[4]
  }
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  let ms
  if (/^秒/.test(unit) || /^s/.test(unit)) ms = amount * 1000
  else if (/^分/.test(unit) || /^m/.test(unit)) ms = amount * 60_000
  else if (/^小/.test(unit) || /^h/.test(unit)) ms = amount * 3600_000
  else ms = amount * 24 * 3600_000
  return Math.min(31 * 24 * 3600_000, Math.max(1000, Math.ceil(ms)))
}

/**
 * Whether a provider refusal means this member has hit a quota/rate wall and
 * the pool should advance. Invalid requests, context overflows, cancellation,
 * transport timeouts and credentials are deliberately not quota signals.
 * @returns {{kind:'quota'|'billing'|'rate_limit', rule:string, retryAfterMs?:number}|null}
 */
export function classifyQuotaFailure(failure, now = Date.now()) {
  if (failure == null) return null
  const source = typeof failure === 'object' ? failure : { message: String(failure) }
  const rawCode = source.code ?? source.errorCode ?? source.type ?? source.reason ?? ''
  const code = String(rawCode).toUpperCase()
  const rawStatus = source.status ?? source.statusCode ?? source.httpStatus
  const status = Number.isFinite(Number(rawStatus)) ? Number(rawStatus) : undefined
  const message = sanitizeMessage([source.message, source.error?.message, source.detail].filter(Boolean).join(' ') || source.name || '', 2000)
  if (source.name === 'AbortError' || code === 'ABORTED' || code === 'TIMEOUT' || code === 'TRANSPORT') return null
  if (code === 'ABORT_ERR' || code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT') return null
  if (TRANSIENT_CODES.has(code) || AUTH_CODES.has(code) || CONTEXT_CODES.has(code)) return null
  if (status === 401 || status === 403 || status === 408) return null
  if (CONTEXT_RE.test(message)) return null
  // Explicit provider/domain codes are useful even when the upstream prose is terse.
  const strongQuotaText = BILLING_RE.test(message) || QUOTA_RE.test(message)
  const explicitQuotaCode = (QUOTA_CODES.has(code) && !RATE_CODES.has(code))
    || /(?:^|[_-])(?:QUOTA|CREDITS?)(?:$|[_-])/.test(code)
  const quotaHint = explicitQuotaCode || strongQuotaText
  let kind = null
  let rule = ''
  if (BILLING_RE.test(message) || status === 402 || code === 'BILLING' || code === 'PAYMENT_REQUIRED') {
    kind = 'billing'; rule = 'billing/credits'
  } else if (quotaHint || status === 429) {
    kind = 'quota'; rule = explicitQuotaCode ? `code:${code}` : status === 429 ? 'status:429' : 'quota text'
  } else if (RATE_RE.test(message)) {
    kind = 'rate_limit'; rule = 'rate text'
  } else if (RATE_CODES.has(code)) {
    // Some gateways use a bare RATE_LIMIT code for a daily/monthly wall without
    // a reset hint. Keep the shorter ceiling; the member becomes usable again
    // after the configured cooling interval instead of staying held forever.
    kind = 'rate_limit'; rule = `code:${code}`
  }
  if (kind === null) return null
  // Retry-After is always stored as a relative delay. HTTP-date hints are
  // converted against the same clock used for classification, never persisted
  // as an absolute epoch that would later be clamped to the 30-day ceiling.
  const retryAfterMs = retryAfterOfFailure(source, now)
  // A generic RATE_LIMIT code with no quota wording is a short per-minute wall.
  if (kind === 'quota' && RATE_CODES.has(code) && !strongQuotaText && !explicitQuotaCode) {
    kind = 'rate_limit'
  }
  return { kind, rule, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
}

/**
 * Full failure taxonomy used by Model Fuse:
 * - quota / billing / rate_limit: member-scoped cooldown, advance.
 * - risk: upstream account risk-control notice, provider-scoped hold until the
 *   stated recovery time (or riskCooldownMinutes), advance.
 * - auth: missing/invalid credentials/login, provider-scoped cooldown, advance.
 * - unavailable: local prerequisite (Bun), unsupported model/config, member-scoped
 *   cooldown, advance.
 * - timeout: explicit timeout or our watchdog, member-scoped short cooldown, advance.
 * - transient: transport/network/server/empty stream/overload, member-scoped
 *   short cooldown, advance.
 * - context: not a hold; the router tries another fitting member / lets DSH compact.
 * - null: invalid request, content refusal, caller abort or member-internal abort;
 *   surface truthfully without switching.
 * @returns {{kind:string, rule:string, scope:'member'|'provider'|'none', retryAfterMs?:number}|null}
 */
export function classifyFailure(failure, now = Date.now()) {
  if (failure == null) return null
  const source = typeof failure === 'object' ? failure : { message: String(failure) }
  const code = failureCode(source)
  const status = failureStatus(source)
  const message = failureMessage(source)
  const name = firstString(source.name, source.error?.name)
  if (code === 'IMAGE_OFFLOAD_REQUIRED') return null
  // Abort-like codes with timeout wording are timeouts; plain aborts are terminal.
  if (code === 'ABORT_ERR' || code === 'ABORTED' || name === 'AbortError') {
    if (TIMEOUT_RE.test(message) || /timeout/i.test(message)) return { kind: 'timeout', rule: 'abort timeout', scope: 'member' }
    return null
  }
  if (CONTEXT_CODES.has(code) || CONTEXT_RE.test(message)) {
    return { kind: 'context', rule: CONTEXT_CODES.has(code) ? `code:${code}` : 'context text', scope: 'none' }
  }
  // Environment/prerequisite failures must win before their prose mentions
  // prospective 403/429 walls (the Bun notice does).
  if (ENVIRONMENT_CODES.has(code) || ENVIRONMENT_RE.test(message)) {
    return { kind: 'unavailable', rule: ENVIRONMENT_CODES.has(code) ? `code:${code}` : 'local prerequisite', scope: 'member' }
  }
  if (RISK_EXPLICIT_CODES.has(code) || RISK_RE.test(message)) {
    const hinted = parseRecoveryAfterMs(message, now) ?? parseDurationHint(message)
    return { kind: 'risk', rule: RISK_EXPLICIT_CODES.has(code) ? `code:${code}` : 'risk text', scope: 'provider', ...(hinted !== undefined ? { retryAfterMs: hinted } : {}) }
  }
  // Some providers answer a quota/rate wall with HTTP 403 instead of 429.
  // An explicit wall in the error text is more specific than the bare status,
  // so keep it member-scoped rather than holding the whole account as auth.
  if (status === 403 || code === 'FORBIDDEN' || code === 'PERMISSION' || code === 'PERMISSION_DENIED') {
    const wall = classifyQuotaFailure({
      message,
      ...(source.providerRetryAfterMs !== undefined ? { providerRetryAfterMs: source.providerRetryAfterMs } : {}),
      ...(source.retryAfterMs !== undefined ? { retryAfterMs: source.retryAfterMs } : {}),
      ...(source.retryAfter !== undefined ? { retryAfter: source.retryAfter } : {}),
    }, now)
    if (wall !== null) return { ...wall, scope: 'member' }
  }
  if (AUTH_CODES.has(code) || status === 401 || status === 403 || AUTH_RE.test(message)) {
    return { kind: 'auth', rule: AUTH_CODES.has(code) ? `code:${code}` : status === 401 || status === 403 ? `status:${status}` : 'auth text', scope: 'provider' }
  }
  if (TIMEOUT_CODES.has(code) || status === 408 || status === 504 || TIMEOUT_RE.test(message)) {
    return { kind: 'timeout', rule: TIMEOUT_CODES.has(code) ? `code:${code}` : status === 408 || status === 504 ? `status:${status}` : 'timeout text', scope: 'member' }
  }
  const quota = classifyQuotaFailure(source, now)
  if (quota !== null) {
    return { ...quota, ...(quota.kind === 'risk' ? { scope: 'provider' } : { scope: 'member' }) }
  }
  if (TRANSIENT_EXTRA_CODES.has(code) || (status !== undefined && status >= 500 && status <= 599) || TRANSIENT_RE.test(message)) {
    return { kind: 'transient', rule: TRANSIENT_EXTRA_CODES.has(code) ? `code:${code}` : status !== undefined && status >= 500 ? `status:${status}` : 'transport text', scope: 'member' }
  }
  return null
}

/** Extract an upstream retry-after hint in ms from failure-like objects. */
export function retryAfterOfFailure(failure, now = Date.now()) {
  if (failure === null || typeof failure !== 'object') return undefined
  const direct = [failure.providerRetryAfterMs, failure.retryAfterMs, failure.retryAfter]
  for (const candidate of direct) {
    const ms = retryAfterCandidateMs(candidate, now)
    if (ms !== undefined) return ms
  }
  return retryAfterOf(failure, now)
}

/** Parse Retry-After from headers used by adapters that expose HTTP response metadata. */
export function retryAfterFromHeaders(headers, now = Date.now()) {
  const raw = typeof headers?.get === 'function' ? headers.get('retry-after') : headers?.['retry-after']
  if (raw === undefined || raw === null || raw === '') return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1, Math.ceil(seconds * 1000))
  const at = Date.parse(String(raw))
  return Number.isFinite(at) ? Math.max(1000, at - now) : undefined
}

/** A reasoning-only prefix is not a delivered answer: it can be discarded on a transparent retry. */
export function commitsAnswer(chunk) {
  if (chunk === null || typeof chunk !== 'object') return false
  // Tool-call argument deltas are not a usable answer on their own: hold them
  // until their complete block arrives, otherwise a wall mid-arguments
  // would leak a truncated tool call. Text begins the user-visible answer.
  if (chunk.type === 'text-delta') return typeof chunk.text === 'string' && chunk.text.trim().length > 0
  if (chunk.type === 'block-end') {
    const block = chunk.block
    if (block?.type === 'text') return typeof block.text === 'string' && block.text.trim().length > 0
    return block?.type === 'tool-call'
  }
  return false
}

export function errorFinish(failure) {
  return { type: 'finish', reason: { kind: 'error', failure } }
}

export function normalizeFailure(failure, fallback = 'model request failed') {
  const source = failure !== null && typeof failure === 'object' ? failure : { message: String(failure ?? fallback) }
  const message = sanitizeMessage(source.message ?? source.error?.message ?? fallback)
  const code = typeof source.code === 'string' && source.code.length > 0
    ? source.code
    : typeof source.code === 'number' ? String(source.code) : 'MODEL_FUSE_UPSTREAM_ERROR'
  const status = failureStatus(source)
  const retryAfter = retryAfterOfFailure(source)
  return {
    message, code,
    ...(status === undefined ? {} : { status }),
    ...(retryAfter !== undefined ? { providerRetryAfterMs: Math.trunc(retryAfter) } : {}),
  }
}
