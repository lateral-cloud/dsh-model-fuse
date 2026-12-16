import {
  PROVIDER_ID, PROVIDER_NAME, classifyFailure, commitsAnswer,
  errorFinish, normalizeFailure, sanitizeMessage, keyOf as routeKey,
} from './protocol.js'
import {
  estimateRequestTokens, estimateTextTokens, outputReserve, requestHasImage,
  memberWindow, fitsWindow,
} from './context.js'
import { AGGREGATE_DESCRIPTION_PREFIX } from './catalog.js'

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
const INFO_CACHE_MS = 60_000
const CONTINUATION_PROMPT_TOKENS = 512

const KIND_REASON = {
  quota: '额度已用尽',
  billing: '余额不足',
  rate_limit: '触发速率限制',
  risk: '被上游风控暂停',
  auth: '凭据未配置或不可用',
  unavailable: '当前不可用',
  timeout: '响应超时',
  transient: '遇到临时服务异常',
  context: '上下文窗口不足',
}

function reasonLabel(kind) {
  return KIND_REASON[kind] ?? '无法继续输出'
}

function hasUsage(usage) {
  return usage !== null && typeof usage === 'object'
    && USAGE_FIELDS.some(field => Number.isFinite(usage[field]))
}

/** Sum authoritative usage snapshots from every attempted member (including discarded failures). */
function addUsage(total, snapshot) {
  if (!hasUsage(snapshot)) return total
  const next = { ...(total ?? {}) }
  for (const field of USAGE_FIELDS) {
    const value = Number(snapshot[field])
    if (Number.isFinite(value) && value > 0) next[field] = (Number(total?.[field]) || 0) + value
  }
  return next
}

function supportsImage(info) {
  return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
}

/** Normalize the real model's reasoning metadata; malformed or absent metadata means "no effort choices". */
export function reasoningOfInfo(info) {
  const raw = info?.reasoning
  if (!raw || !Array.isArray(raw.efforts)) return null
  const efforts = []
  const seen = new Set()
  for (const row of raw.efforts) {
    if (!row || typeof row.id !== 'string' || row.id.length === 0 || row.id.length > 64) continue
    if (typeof row.name !== 'string' || row.name.trim().length === 0 || seen.has(row.id)) continue
    seen.add(row.id)
    efforts.push({
      id: row.id, name: row.name.trim(),
      ...(typeof row.description === 'string' && row.description.trim() ? { description: row.description.trim() } : {}),
    })
  }
  if (efforts.length === 0) return null
  const defaultEffort = typeof raw.defaultEffort === 'string' && seen.has(raw.defaultEffort) ? raw.defaultEffort : undefined
  return { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) }
}

function memberKey(member) {
  return routeKey(member.provider, member.model)
}

/**
 * The aggregate's provider adapter.
 *
 * Each member is dialled through the real LLM runtime (`ctx.llm.stream`), so
 * provider adapters, credentials, image projection and token accounting remain
 * the real ones. This adapter owns only member choice, failure holds, context
 * fitness, buffering before the first visible answer, timeouts and continuation
 * after a partial answer.
 */
export class FuseLlmAdapter {
  constructor(deps) {
    this.deps = deps
    this.partial = new Map()
    this.infoCache = new Map()
  }

  providerInfo(provider) {
    return { id: provider, name: this.deps.providerName || PROVIDER_NAME }
  }

  /** No replay by the outer provider retry loop: this adapter owns failover and partial-output continuation. */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze([]),
      initialDelayMs: 500, maxDelayMs: 1000, jitterRatio: 0,
    })
  }

  /** Disk durability must not sit on the failover hot path. Writes are already ordered in memory. */
  persistInBackground() {
    this.deps.store.flush().catch(error => this.deps.logger.warn?.(`model-fuse: could not persist state: ${sanitizeMessage(error)}`))
  }

  async memberInfo(member) {
    const key = memberKey(member)
    const now = this.deps.store.now()
    const cached = this.infoCache.get(key)
    if (cached !== undefined && now >= cached.at && now - cached.at < INFO_CACHE_MS) return cached.info
    let info = null
    try { info = await this.deps.resolveModelInfo(member.provider, member.model) ?? null } catch { info = null }
    this.infoCache.set(key, { at: now, info })
    if (this.infoCache.size > 256) {
      const oldest = this.infoCache.keys().next().value
      if (oldest !== undefined) this.infoCache.delete(oldest)
    }
    return info
  }

  /** The member's own supported thinking efforts (from the real LLM runtime). */
  async memberReasoning(member) {
    return reasoningOfInfo(await this.memberInfo(member))
  }

  firstAvailableMember(model, now = this.deps.store.now()) {
    const aggregate = this.deps.store.getAggregate(model)
    if (!aggregate) return null
    return this.deps.store.peekCandidate(aggregate, now) ?? aggregate.members[0]
  }

  imageRequestPricing(provider, model) {
    if (provider !== PROVIDER_ID) return undefined
    const member = this.firstAvailableMember(model)
    return member === null ? undefined : this.deps.llm.imageRequestPricing(member.provider, member.model)
  }

  imageRequestTarget(provider, model, image) {
    if (provider !== PROVIDER_ID) throw fuseRouteError(provider)
    const member = this.firstAvailableMember(model)
    if (member === null) throw fuseRouteError(provider)
    return this.deps.llm.imageRequestTarget(member.provider, member.model, image)
  }

  async listModels(provider) {
    if (provider !== PROVIDER_ID) return []
    return this.deps.store.snapshot().aggregates.filter(row => row.enabled !== false).map(aggregate => ({
      provider: PROVIDER_ID, id: aggregate.id, name: aggregate.name,
      description: aggregate.description || `${AGGREGATE_DESCRIPTION_PREFIX}: ${aggregate.members.map(member => member.model).join(' → ')}`,
    }))
  }

  async resolveModel(provider, model) {
    if (provider !== PROVIDER_ID) throw fuseRouteError(provider)
    const aggregate = this.deps.store.getAggregate(model)
    if (aggregate === null || aggregate.enabled === false) throw fuseRouteError(provider)
    return this.capabilitiesOf(aggregate, model)
  }

  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal)
    signal?.throwIfAborted()
    return { model: resolved, stream: options => this.stream(model, options) }
  }

  takePartial(sessionId) {
    const record = this.partial.get(sessionId) ?? null
    this.partial.delete(sessionId)
    return record
  }

  /**
   * Capabilities advertised for the aggregate. The largest window among
   * currently usable members is used (not the smallest) so DSH does not
   * compact the conversation down to the weakest member while a larger member
   * is healthy. Per-request fitness still routes to a member that can fit.
   * Image input is advertised when at least one candidate supports it.
   */
  async capabilitiesOf(aggregate, model) {
    const members = aggregate.members
    const now = this.deps.store.now()
    const available = members.filter(member => this.deps.store.memberAvailable(member.provider, member.model, now))
    // Advertise only what can actually serve right now. Falling back to held
    // members here would make the picker promise image input while the router
    // correctly refuses to send an image to any of them.
    const candidates = available
    let maxWindow = null
    let image = false
    for (const member of candidates) {
      const info = await this.memberInfo(member)
      if (info === null) continue
      const window = memberWindow(info)
      if (window !== null) maxWindow = maxWindow === null ? window : Math.max(maxWindow, window)
      if (supportsImage(info)) image = true
    }
    return {
      provider: PROVIDER_ID, id: model, name: aggregate.name,
      description: aggregate.description || `${AGGREGATE_DESCRIPTION_PREFIX}: ${members.map(member => member.model).join(' → ')}`,
      ...(maxWindow === null ? {} : { context: { contextWindow: maxWindow } }),
      inputModalities: image ? ['text', 'image'] : ['text'],
    }
  }

  /** One aggregate call: pick a fitting usable member, switch before visible output, continue after it. */
  async * stream(aggregateId, options) {
    const aggregate = this.deps.store.getAggregate(aggregateId)
    if (aggregate === null || aggregate.enabled === false) {
      yield errorFinish({ message: '这个聚合模型已被删除或停用。', code: 'MODEL_FUSE_MISSING' })
      return
    }
    const store = this.deps.store
    const signal = options.signal
    const startedAt = store.now()
    const usageBag = { value: null }
    const tried = []
    const sessionId = typeof options.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : null
    const isConversation = options.purpose === undefined
    const isCompaction = options.purpose === 'compaction'
    const inputTokens = estimateRequestTokens(options)
    const requiresImage = requestHasImage(options)
    const ratio = Number.isFinite(this.deps.contextSafetyRatio)
      ? Math.min(1, Math.max(0.5, Number(this.deps.contextSafetyRatio))) : 0.9
    // Resolve every member's window once per call so selection below is
    // synchronous and consistent even while members cool down.
    const fitByKey = new Map()
    await Promise.all(aggregate.members.map(async member => {
      const key = memberKey(member)
      const info = await this.memberInfo(member)
      const window = memberWindow(info)
      const reserve = outputReserve(options, info)
      const need = inputTokens + reserve
      fitByKey.set(key, { window, reserve, need, fits: fitsWindow(window, need, ratio), image: supportsImage(info) })
    }))
    const exclude = new Set()
    const choose = () => {
      const now = store.now()
      const eligible = member => {
        const key = memberKey(member)
        if (exclude.has(key)) return false
        if (!store.memberAvailable(member.provider, member.model, now)) return false
        const entry = fitByKey.get(key)
        if (requiresImage && !entry?.image) return false
        return true
      }
      if (isCompaction) {
        // Summarisation benefits most from the largest usable window; it does
        // not move conversation pins.
        let best = null
        let bestWindow = -1
        for (const member of aggregate.members) {
          if (!eligible(member)) continue
          const window = fitByKey.get(memberKey(member))?.window ?? -1
          if (window > bestWindow) { best = member; bestWindow = window }
        }
        return best
      }
      const fit = member => {
        const entry = fitByKey.get(memberKey(member))
        if (entry === undefined) return true
        if (requiresImage && !entry.image) return false
        return entry.fits
      }
      const selection = { exclude, fit }
      if (isConversation) {
        return store.pickCandidateForSession(aggregate, sessionId, now, selection)
      }
      return store.peekCandidateForSession(aggregate, sessionId, now, selection)
    }
    let member = choose()
    let attempted = 0
    let lastContextFailure = null
    const attemptContext = { inputTokens, requiresImage, ratio, fitByKey }
    while (member !== null && attempted < aggregate.members.length && signal?.aborted !== true) {
      attempted += 1
      const memberKeyValue = memberKey(member)
      const outcome = yield* this.attempt(aggregate, member, options, startedAt, usageBag, attemptContext)
      if (outcome.kind === 'answered' || outcome.kind === 'partial' || outcome.kind === 'tool-continue') {
        yield* this.usageChunk(usageBag.value)
        if (outcome.notice) yield { type: 'text-delta', index: outcome.noticeIndex, text: outcome.notice }
        yield { type: 'finish', reason: outcome.finishReason }
        return
      }
      if (outcome.kind === 'terminal') {
        yield* this.usageChunk(usageBag.value)
        yield errorFinish(outcome.failure)
        return
      }
      if (outcome.kind === 'aborted') {
        yield* this.usageChunk(usageBag.value)
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
        return
      }
      if (outcome.kind === 'context') {
        // Upstream reported a context overflow: do not cool the member; it may
        // still be the best choice for a shorter prompt. Try another candidate
        // large enough (or believed to fit); if none, DSH compacts and retries.
        exclude.add(memberKeyValue)
        lastContextFailure = outcome.failure
        this.deps.logger.warn?.(`model-fuse: "${aggregate.name}" member ${member.provider}/${member.model} reported context overflow; trying another member`)
        const next = choose()
        if (next === null) break
        member = next
        continue
      }
      if (outcome.kind !== 'advance') {
        yield* this.usageChunk(usageBag.value)
        yield errorFinish(normalizeFailure(outcome.failure, `aggregate "${aggregate.name}" member failed`))
        return
      }
      const kind = outcome.classification?.kind ?? 'failure'
      tried.push(`${member.provider}/${member.model} (${kind})`)
      store.recordFailure(member.provider, member.model, outcome.failure, { classification: outcome.classification })
      this.persistInBackground()
      this.deps.logger.warn?.(`model-fuse: "${aggregate.name}" advanced past ${member.provider}/${member.model} — ${kind} (${sanitizeMessage(outcome.failure?.message ?? '')})`)
      // Exclude the failed route for this request even if a concurrent request's
      // success already cleared its hold; never immediately re-hit the same wall.
      exclude.add(memberKeyValue)
      const next = choose()
      if (next === null) break
      member = next
    }
    yield* this.usageChunk(usageBag.value)
    if (signal?.aborted === true) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      return
    }
    const now = store.now()
    const usable = aggregate.members.filter(member => store.memberAvailable(member.provider, member.model, now))
    const notTried = usable.filter(member => !exclude.has(memberKey(member)))
    const contextBlocked = notTried.some(member => {
      const entry = fitByKey.get(memberKey(member))
      return entry !== undefined && entry.fits === false && (!requiresImage || entry.image)
    })
    const imageBlocked = requiresImage && notTried.length > 0 && !notTried.some(member => fitByKey.get(memberKey(member))?.image)
    if (lastContextFailure !== null || contextBlocked) {
      const windows = usable.map(member => {
        const window = fitByKey.get(memberKey(member))?.window
        return `${member.provider}/${member.model} ${window ? `${Math.round(window / 1000)}K` : '窗口未知'}`
      }).join('、')
      yield errorFinish({
        message: `聚合模型「${aggregate.name}」当前可用成员中没有能容纳约 ${inputTokens} tokens 上下文（另需输出预留）的模型。请在 DSH 中压缩上下文或减少附件后重试。可用成员：${windows || '无'}。`,
        code: 'CONTEXT_WINDOW_EXCEEDED',
      })
      return
    }
    if (imageBlocked) {
      const hadUsableImage = usable.some(member => fitByKey.get(memberKey(member))?.image)
      yield errorFinish({
        message: hadUsableImage
          ? `聚合模型「${aggregate.name}」本次处理图片的可用成员已失败或正在冷却，暂无其他可用成员能继续处理图片。请切换模型、恢复支持图片的成员或移除图片后重试。`
          : `聚合模型「${aggregate.name}」当前可用成员都不支持图片输入。请恢复支持图片的成员、切换模型或移除图片后重试。`,
        code: 'UNSUPPORTED_CONTENT',
      })
      return
    }
    const detail = tried.length === 0 ? '没有可用成员' : tried.join('; ')
    const holds = aggregate.members.map(member => {
      if (store.memberAvailable(member.provider, member.model, now)) return null
      const hold = store.memberHold(member.provider, member.model)
      return `${member.provider}/${member.model}（${hold?.kind ?? 'held'}）`
    }).filter(Boolean)
    let earliest = null
    for (const member of aggregate.members) {
      const hold = store.memberHold(member.provider, member.model)
      if (hold && typeof hold.until === 'number' && !store.memberAvailable(member.provider, member.model, now)) {
        if (earliest === null || hold.until < earliest) earliest = hold.until
      }
    }
    const recovery = earliest !== null
      ? `最早约 ${new Date(earliest).toLocaleTimeString('zh-CN', { hour12: false })} 自动恢复，`
      : '需要手动恢复，'
    yield errorFinish({
      message: `聚合模型「${aggregate.name}」的成员都已用尽或正在冷却：${detail}${holds.length > 0 ? `；当前冷却：${holds.join('、')}` : ''}。${recovery}可在「设置 → Model Fuse」里查看或手动恢复。`,
      code: 'MODEL_FUSE_EXHAUSTED',
    })
  }

  async * usageChunk(usage) {
    if (usage !== null) yield { type: 'usage', usage }
  }

  /**
   * One member attempt. Reasoning and tool-call arguments stay private until
   * answer text or a complete tool call is delivered. Usage from every attempt
   * is added to the shared bag, including refused attempts whose text is dropped.
   * `attempt` never emits a terminal finish/usage itself; `stream` does.
   *
   * An idle/total watchdog aborts the member iterator with a typed TIMEOUT; a
   * caller abort is never converted into a member failure.
   */
  async * attempt(aggregate, member, options, startedAt, usageBag, attemptContext) {
    const callerSignal = options.signal
    const controller = new AbortController()
    const timeouts = this.deps.timeouts ?? {}
    const idleMs = Number.isFinite(timeouts.idleMs) && timeouts.idleMs > 0 ? timeouts.idleMs : 0
    const totalMs = Number.isFinite(timeouts.totalMs) && timeouts.totalMs > 0 ? timeouts.totalMs : 0
    let timedOut = false
    let timeoutMessage = ''
    const onCallerAbort = () => { try { controller.abort(callerSignal.reason) } catch { controller.abort() } }
    if (callerSignal) {
      if (callerSignal.aborted) return { kind: 'aborted' }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
    const nested = { ...options, provider: member.provider, model: member.model, signal: controller.signal }
    // An aggregate carries no reasoning metadata of its own. Drop any effort
    // inherited from a previous selection, then apply only this session's
    // verified override for this exact member; otherwise the member uses its
    // own default. This keeps thinking effort out of failover eligibility:
    // every usable member remains a candidate even if it lacks that effort.
    const sessionId = typeof options.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : null
    delete nested.reasoningEffort
    if (sessionId !== null) {
      const override = this.deps.store.memberEffort(sessionId, member.provider, member.model)
      if (override !== null) {
        const reasoning = await this.memberReasoning(member)
        if (reasoning?.efforts.some(effort => effort.id === override)) nested.reasoningEffort = override
      }
    }
    let lastUsage
    let committed = false
    let emittedToolCall = false
    let pendingTool = null
    let ending
    let maxBlockIndex = -1
    let emittedTokens = 0
    const held = []
    let iterator
    const attemptStarted = Date.now()
    const timeoutBudget = () => {
      const list = []
      if (idleMs > 0) list.push(idleMs)
      if (totalMs > 0) list.push(Math.max(1, totalMs - (Date.now() - attemptStarted)))
      return list.length === 0 ? 0 : Math.min(...list)
    }
    const abortError = () => Object.assign(new Error('request aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
    const nextRow = async () => {
      if (callerSignal?.aborted === true) throw abortError()
      const ms = timeoutBudget()
      if (ms <= 0) return await iterator.next()
      return await new Promise((resolve, reject) => {
        let settled = false
        const cleanup = () => {
          clearTimeout(timer)
          callerSignal?.removeEventListener?.('abort', onCallerCancelled)
        }
        const fail = error => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        }
        const finish = value => {
          if (settled) return
          settled = true
          cleanup()
          resolve(value)
        }
        const onCallerCancelled = () => {
          const error = abortError()
          try { controller.abort(error) } catch { /* already settled */ }
          fail(error)
        }
        const timer = setTimeout(() => {
          if (settled) return
          timedOut = true
          timeoutMessage = `model-fuse member ${member.provider}/${member.model} timed out after ${ms}ms without activity`
          const error = Object.assign(new Error(timeoutMessage), { code: 'TIMEOUT' })
          try { controller.abort(error) } catch { /* already settled */ }
          fail(error)
        }, ms)
        if (typeof timer.unref === 'function') timer.unref()
        if (callerSignal?.aborted === true) { onCallerCancelled(); return }
        callerSignal?.addEventListener?.('abort', onCallerCancelled, { once: true })
        iterator.next().then(finish, fail)
      })
    }
    const trackEmitted = chunk => {
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
        if (typeof chunk.text === 'string') emittedTokens += estimateTextTokens(chunk.text)
      } else if (chunk.type === 'tool-call-delta' && typeof chunk.argumentsDelta === 'string') {
        emittedTokens += estimateTextTokens(chunk.argumentsDelta)
      }
    }
    const abandonIterator = () => timedOut || callerSignal?.aborted === true
    try {
      iterator = this.deps.llm.stream(nested)[Symbol.asyncIterator]()
      while (true) {
        const row = await nextRow()
        if (row.done === true) break
        const chunk = row.value
        if (chunk === null || typeof chunk !== 'object') continue
        if (chunk.type === 'usage') { if (hasUsage(chunk.usage)) lastUsage = chunk.usage; continue }
        if (chunk.type === 'finish') { ending = chunk; continue }
        if (committed) {
          if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') { pendingTool = [chunk]; continue }
          if (pendingTool !== null) {
            pendingTool.push(chunk)
            if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
              emittedToolCall = true
              for (const toolChunk of pendingTool) { trackEmitted(toolChunk); yield toolChunk }
              pendingTool = null
            }
            continue
          }
          if (Number.isInteger(chunk.index)) maxBlockIndex = Math.max(maxBlockIndex, chunk.index)
          trackEmitted(chunk)
          yield chunk
          continue
        }
        held.push(chunk)
        if (commitsAnswer(chunk)) {
          committed = true
          if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') emittedToolCall = true
          for (const buffered of held) if (Number.isInteger(buffered.index)) maxBlockIndex = Math.max(maxBlockIndex, buffered.index)
          for (const buffered of held) { trackEmitted(buffered); yield buffered }
          held.length = 0
        }
      }
    } catch (error) {
      if (callerSignal?.aborted === true) return { kind: 'aborted' }
      let failure
      let classification
      if (timedOut) {
        failure = normalizeFailure({ code: 'TIMEOUT', message: timeoutMessage || `model-fuse member ${member.provider}/${member.model} timed out` }, 'request timed out')
        classification = { kind: 'timeout', rule: 'watchdog', scope: 'member' }
      } else {
        failure = normalizeFailure(error, `model-fuse member ${member.model} failed`)
        classification = classifyFailure(error, this.deps.store.now()) ?? classifyFailure(failure, this.deps.store.now())
      }
      pendingTool = null
      if (!committed) {
        held.length = 0
        if (classification === null) return { kind: 'terminal', failure }
        if (classification.kind === 'context') return { kind: 'context', failure, classification }
        return { kind: 'advance', failure, classification }
      }
      if (classification !== null) {
        return this.afterOutputFailure(aggregate, member, options, failure, classification, emittedToolCall, maxBlockIndex, { ...attemptContext, emittedTokens })
      }
      return { kind: 'terminal', failure }
    } finally {
      callerSignal?.removeEventListener?.('abort', onCallerAbort)
      if (abandonIterator()) {
        // Do not wait on a member that ignored the abort signal; close it in the background.
        Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
      } else {
        try { await iterator?.return?.() } catch { /* member already settled */ }
      }
      usageBag.value = addUsage(usageBag.value, lastUsage)
    }
    pendingTool = null
    if (callerSignal?.aborted === true) { held.length = 0; return { kind: 'aborted' } }
    if (ending !== undefined && (ending.reason?.kind === 'error' || ending.reason?.kind === 'aborted')) {
      const failure = normalizeFailure(ending.reason.failure, `model-fuse member ${member.model} failed`)
      const classification = classifyFailure(ending.reason.failure ?? failure, this.deps.store.now()) ?? classifyFailure(failure, this.deps.store.now())
      if (!committed) {
        held.length = 0
        if (classification === null) return { kind: 'terminal', failure }
        if (classification.kind === 'context') return { kind: 'context', failure, classification }
        return { kind: 'advance', failure, classification }
      }
      if (classification !== null) {
        return this.afterOutputFailure(aggregate, member, options, failure, classification, emittedToolCall, maxBlockIndex, { ...attemptContext, emittedTokens })
      }
      return { kind: 'terminal', failure }
    }
    const finishReason = ending?.reason ?? { kind: 'stop' }
    if (!committed && held.length === 0 && (finishReason.kind === 'stop' || finishReason.kind === undefined)) {
      // A clean stop with no visible text/tool call at all is an empty upstream
      // answer; treat it as a transient member failure and switch.
      const failure = normalizeFailure({
        code: 'EMPTY_RESPONSE',
        message: `model-fuse member ${member.provider}/${member.model} returned an empty response`,
      }, 'empty response')
      return { kind: 'advance', failure, classification: { kind: 'transient', rule: 'empty stream', scope: 'member' } }
    }
    for (const buffered of held) { trackEmitted(buffered); yield buffered }
    held.length = 0
    this.deps.store.recordSuccess(member.provider, member.model, startedAt)
    // A member's replay envelope is private to its adapter; never forward it.
    return { kind: 'answered', finishReason: finishReason.kind === 'aborted' ? { kind: 'stop' } : finishReason }
  }

  /**
   * After answer bytes were handed over, never splice another member's tokens
   * into this message. Keep the genuine partial answer as a normal message.
   * When a fitting successor exists, leave a one-shot marker for
   * `Continuations` to queue a fresh native follow-up turn. Otherwise surface
   * a clear notice in the answer and do not send an automatic request.
   */
  async afterOutputFailure(aggregate, member, options, failure, classification, emittedToolCall, maxBlockIndex, context) {
    const store = this.deps.store
    if (classification.kind !== 'context') {
      store.recordFailure(member.provider, member.model, failure, { classification })
      this.persistInBackground()
    }
    if (emittedToolCall) return { kind: 'tool-continue', finishReason: { kind: 'stop' } }
    const sessionId = typeof options.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : null
    let successor = null
    const continuationNeed = context.inputTokens + (context.emittedTokens || 0) + CONTINUATION_PROMPT_TOKENS
    const continuationFit = {
      need: continuationNeed,
      ratio: context.ratio,
      requiresImage: context.requiresImage === true,
      members: Object.fromEntries([...(context.fitByKey ?? new Map())].map(([key, entry]) => [key, {
        window: entry.window ?? null, reserve: entry.reserve, image: entry.image === true,
      }])),
    }
    if (sessionId !== null) {
      const fit = candidate => {
        const entry = context.fitByKey?.get(memberKey(candidate))
        if (entry === undefined) return true
        if (context.requiresImage && !entry.image) return false
        return fitsWindow(entry.window, continuationNeed + entry.reserve, context.ratio)
      }
      successor = store.peekCandidateForSession(aggregate, sessionId, store.now(), {
        exclude: new Set([memberKey(member)]), fit,
      })
    }
    if (successor !== null) {
      this.partial.set(sessionId, {
        aggregateId: aggregate.id, member: { provider: member.provider, model: member.model },
        classification: classification.kind, at: store.now(), successor: { provider: successor.provider, model: successor.model },
        continuationFit,
      })
      return { kind: 'partial', finishReason: { kind: 'stop' } }
    }
    return {
      kind: 'partial', finishReason: { kind: 'stop' }, noticeIndex: maxBlockIndex + 1,
      notice: `\n\n> **Model Fuse：** 成员 \`${member.provider}/${member.model}\` ${reasonLabel(classification.kind)}，当前没有其他可用成员，回答在此中断。请在「设置 → Model Fuse」查看冷却，或恢复成员后继续。`,
    }
  }
}

function fuseRouteError(provider) {
  return Object.assign(new Error(`model-fuse: "${provider}" is not an advertised aggregate route`), { code: 'NO_ADAPTER' })
}

export { hasUsage, addUsage, supportsImage }
