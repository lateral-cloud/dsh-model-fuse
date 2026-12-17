/**
 * Conservative, provider-agnostic request-size estimates for context routing.
 *
 * DSH's built-in meter assumes ~4 characters per token, which under-counts
 * CJK-heavy prompts and tool schemas. Model Fuse only needs a stable estimate
 * to decide which member can hold the request; being slightly pessimistic is
 * safer than picking a member that is guaranteed to overflow.
 */

const DEFAULT_OUTPUT_RESERVE = 4096
const IMAGE_TOKENS = 1200

function isCjk(cp) {
  return (cp >= 0x2e80 && cp <= 0x9fff)
    || (cp >= 0xac00 && cp <= 0xd7af)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0x20000 && cp <= 0x2fa1f)
}

/** Rough token count for a string: one token per CJK char, ~3.5 chars/token otherwise. */
export function estimateTextTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (isCjk(ch.codePointAt(0))) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 3.5)
}

function safeJson(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return String(value) }
}

function estimateBlockTokens(block) {
  if (typeof block === 'string') return { tokens: estimateTextTokens(block), image: false }
  if (block === null || typeof block !== 'object') return { tokens: 0, image: false }
  const type = typeof block.type === 'string' ? block.type : ''
  if (type === 'text') return { tokens: estimateTextTokens(typeof block.text === 'string' ? block.text : '') + 4, image: false }
  if (type === 'reasoning' || type === 'thinking') return { tokens: estimateTextTokens(typeof block.text === 'string' ? block.text : typeof block.reasoning === 'string' ? block.reasoning : '') + 4, image: false }
  if (type === 'image' || type === 'image_url' || type === 'input_image') return { tokens: IMAGE_TOKENS + 4, image: true }
  if (type === 'tool-call' || type === 'tool_use' || type === 'tool-use') {
    return { tokens: Math.ceil((estimateTextTokens(String(block.name ?? block.toolName ?? '')) + estimateTextTokens(safeJson(block.arguments ?? block.input ?? block.args ?? {}))) ) + 4, image: false }
  }
  if (type === 'tool-result' || type === 'tool_result') {
    const inner = block.content ?? block.result ?? block.output
    return { tokens: estimateContentTokens(inner) + 8, image: false }
  }
  if (type === 'file' || type === 'document') {
    return { tokens: Math.ceil(safeJson(block).length / 3.5) + 8, image: false }
  }
  return { tokens: Math.ceil(safeJson(block).length / 3.5) + 4, image: false }
}

function estimateContentTokens(content) {
  if (typeof content === 'string') return estimateTextTokens(content)
  if (content === null || content === undefined) return 0
  if (!Array.isArray(content)) {
    if (typeof content === 'object') return Math.ceil(safeJson(content).length / 3.5)
    return estimateTextTokens(String(content))
  }
  let total = 0
  for (const block of content) total += estimateBlockTokens(block).tokens
  return total
}

/** Heuristic prompt-token estimate including block/message/tool framing. */
export function estimateRequestTokens(options = {}) {
  let total = 0
  if (typeof options.system === 'string') total += estimateTextTokens(options.system) + 8
  const messages = Array.isArray(options.messages) ? options.messages : []
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    total += 4
    total += estimateContentTokens(message.content ?? message.text ?? '')
    if (typeof message.reasoning === 'string') total += estimateTextTokens(message.reasoning)
    if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
      total += Math.ceil(safeJson(message.toolCalls).length / 3.5) + 4
    }
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    total += Math.ceil(safeJson(options.tools).length / 3.5) + options.tools.length * 4 + 4
  }
  if (options.toolHistory !== undefined) total += Math.ceil(safeJson(options.toolHistory).length / 3.5)
  return Math.max(1, Math.ceil(total))
}

/**
 * The prompt-side size projected by DSH's token meter, when it has one.
 * `pressureTokens` alone is only the last sampled provider prompt and is not
 * considered here; without `projectedTokens` callers fall back to the local
 * request estimate.
 */
export function projectedPromptTokens(pressure) {
  const projected = Number(pressure?.projectedTokens)
  return Number.isFinite(projected) && projected > 0 ? Math.ceil(projected) : null
}

/** Whether the request carries image content that a text-only member cannot accept. */
export function requestHasImage(options = {}) {
  const messages = Array.isArray(options.messages) ? options.messages : []
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const content = message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block !== null && typeof block === 'object'
          && (block.type === 'image' || block.type === 'image_url' || block.type === 'input_image')) return true
    }
  }
  return false
}

/** Tokens reserved for this call's output: explicit maxTokens, else the member's default, else 4096. */
export function outputReserve(options = {}, info = null) {
  const explicit = Number(options.maxTokens)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const fallback = Number(info?.defaultMaxTokens)
  if (Number.isFinite(fallback) && fallback > 0) return fallback
  return DEFAULT_OUTPUT_RESERVE
}

export function memberWindow(info) {
  const window = Number(info?.context?.contextWindow)
  return Number.isFinite(window) && window > 0 ? window : null
}

/** Unknown windows are treated as fitting; runtime overflow then sorts the member out. */
export function fitsWindow(window, need, safetyRatio = 0.9) {
  if (window === null || window === undefined) return true
  return need <= Math.floor(window * safetyRatio)
}

export { DEFAULT_OUTPUT_RESERVE, IMAGE_TOKENS }
