import { PROVIDER_ID, keyOf, sanitizeMessage } from './protocol.js'
import { resolveFakeRoute } from './fakes.js'
import { fitsWindow } from './context.js'

/** Re-check a continuation candidate against the same window snapshot used to pick the original successor. */
function fitsContinuation(record, member) {
  const fit = record?.continuationFit
  if (fit === null || typeof fit !== 'object' || fit.members === null || typeof fit.members !== 'object') return true
  const entry = fit.members[keyOf(member.provider, member.model)]
  if (entry === undefined || entry === null || typeof entry !== 'object') return true
  if (fit.requiresImage === true && entry.image !== true) return false
  // Under a token-meter-derived preflight the upstream is the final authority:
  // if preflight excluded every member, the largest-window trial still runs.
  if (fit.allowOverflowTrial === true) return true
  const ratio = Number.isFinite(fit.ratio) ? fit.ratio : 0.9
  return fitsWindow(entry.window ?? null, (Number(fit.need) || 0) + (Number(entry.reserve) || 0), ratio)
}

/**
 * The model-visible bridge between two real member turns.
 *
 * The interrupted member's already-written text is committed as a real
 * assistant message. This bridge is an ordinary durable user-role message
 * from a named producer (the same shape the built-in auto-resume plugin uses),
 * never a forged human prompt and never a private event type. The explicit
 * notice form lets the Chat view render it as an automatic notice.
 */
export function continuationPrompt({ aggregateName, from, to, reason }) {
  const previous = `${from.provider}/${from.model}`
  return [
    `[Model Fuse 自动续写] 本回答由聚合模型「${aggregateName}」处理，上面已保存的部分来自 ${previous}。`,
    `${previous} 在输出过程中${reasonPhrase(reason)}，回答在该处中断。`,
    `现在由 ${to.provider}/${to.model} 接着完成用户尚未完成的任务。`,
    '请从中断处自然衔接，不要重复已经给出的内容，也不要重新执行已经成功的工具调用。',
    '若中断发生在工具调用参数或未说完的句子中间，请依据真实上下文补齐；不要向用户索要“继续”，直接继续工作。',
  ].join('\n')
}

function reasonPhrase(kind) {
  switch (kind) {
    case 'rate_limit': return '触及速率限制'
    case 'risk': return '被上游风控暂时停用'
    case 'auth': return '凭据未配置或不可用'
    case 'unavailable': return '当前不可用'
    case 'timeout': return '响应超时'
    case 'transient': return '遇到临时服务异常'
    case 'context': return '上下文窗口不足'
    case 'billing': return '余额不足'
    case 'quota': return '触及额度上限'
    default: return '触及额度或速率上限'
  }
}

function defaultCreateMessage(input) {
  return {
    id: `model-fuse-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    ...input,
  }
}

/**
 * Hands an interrupted turn to the next usable member without a user prompt.
 *
 * The adapter finalized the partial answer as an ordinary message and left a
 * one-shot partial record for this session. On `turn/end`, the plugin checks
 * that the session still selects this enabled aggregate with an available
 * successor, then queues exactly one durable follow-up via `agent.followup`
 * on the next microtask. Enqueueing immediately (not on an idle timer) means
 * the native Stop button cancels the continuation as part of the real next
 * turn. A one-shot record cannot create a retry loop. A new human prompt
 * cancels an unfired hand-off; switching model or plugin unload also stops it.
 */
export class Continuations {
  constructor({ ctx, store, adapter, logger, createMessage = defaultCreateMessage, schedule = setImmediate }) {
    this.ctx = ctx
    this.store = store
    this.adapter = adapter
    this.logger = logger
    this.createMessage = createMessage
    this.schedule = schedule
    this.pending = new Map()
    this.disposed = false
    this.disposers = []
    /** For the settings page: the last few scheduled hand-offs. */
    this.history = []
  }

  attach() {
    this.disposers = [
      this.ctx.on('session/event', (session, event) => this.observe(session, event)),
      this.ctx.on('agent/disposed', ({ agent }) => this.cancel(agent.session, 'disposed')),
    ]
  }

  dispose() {
    this.disposed = true
    for (const pending of this.pending.values()) pending.fired = true
    this.pending.clear()
    for (const dispose of this.disposers.splice(0).reverse()) {
      try { dispose?.() } catch { /* the owning fiber is already unwinding */ }
    }
  }

  cancel(session, reason = '') {
    const pending = this.pending.get(session)
    if (pending === undefined) return
    // Once enqueued, the message belongs to the native inbox and a new user
    // prompt must not erase our tracking (Stop still needs to revoke it).
    if (pending.message !== undefined) return
    pending.fired = true
    this.pending.delete(session)
    if (reason !== '') this.note(session, { action: 'cancelled', reason })
  }

  note(session, item) {
    this.history.push({ sessionId: session?.id, at: Date.now(), ...item })
    if (this.history.length > 64) this.history.shift()
  }

  observe(session, event) {
    if (event.type === 'user/message') {
      // Real durable user/message carries source directly. Only a real human
      // prompt supersedes our automatic hand-off; runtime context, model
      // selection metadata, notices and our own source do not.
      if (event.data?.source?.kind === 'user') this.cancel(session, 'superseded')
      return
    }
    if (event.type === 'turn/end') {
      const pending = this.pending.get(session)
      if (pending?.message !== undefined) {
        const stoppedLaterTurn = typeof event.data?.turn === 'number' && event.data.turn > pending.failedTurn
          && event.data?.reason?.kind === 'aborted'
          && event.data.reason.reason?.kind === 'user'
        if (stoppedLaterTurn) {
          // Native Stop preserves queued input. Our own automatic hand-off is
          // the one thing Stop must revoke: remove it from the real inbox (it
          // may have been returned there when the next turn was aborted) and
          // never send it again. Other queued human prompts stay untouched.
          const agent = this.agentOf(session)
          const removed = agent?.inbox?.remove?.(pending.message.id) === true
          pending.fired = true
          this.pending.delete(session)
          this.note(session, { action: 'cancelled', reason: removed ? 'stopped' : 'stopped before delivery' })
          this.adapter.takePartial?.(session.id)
          return
        }
        if (event.data?.turn !== undefined && event.data?.turn > pending.failedTurn) {
          // A later turn that is not a user Stop has started on this message;
          // whether it completed or errored, never deliver it a second time.
          pending.fired = true
          this.pending.delete(session)
        } else {
          // The automatic message is already queued; a turn/end from an older
          // turn is unrelated to it. Keep tracking the queued message.
          this.handleClosedTurn(session, event)
          return
        }
      }
      if (pending !== undefined) { pending.fired = true; this.pending.delete(session) }
      this.handleClosedTurn(session, event)
      return
    }
  }

  handleClosedTurn(session, event) {
    const partial = this.adapter.takePartial(session.id)
    if (partial === null) return
    // If the user stopped/aborted this turn, do not continue on their behalf.
    if (event.data?.reason?.kind === 'aborted') { this.note(session, { action: 'skipped', reason: 'aborted' }); return }
    if (event.data?.reason?.kind !== 'completed') { this.note(session, { action: 'skipped', reason: `turn ended ${event.data?.reason?.kind}` }); return }
    const aggregate = this.store.getAggregate(partial.aggregateId)
    if (aggregate === null || aggregate.enabled === false) return
    if (this.pickSuccessor(aggregate, session.id, partial) === null) {
      this.logger.warn?.(`model-fuse: no usable member left for "${aggregate.name}"; the interrupted answer stays as shown`)
      this.note(session, { action: 'skipped', reason: 'no free member' })
      return
    }
    const old = this.pending.get(session)
    if (old !== undefined) { old.fired = true; this.pending.delete(session) }
    // Failed turn is closed, but the driver settles its phase in a microtask
    // after this boundary. Wait for the next macrotask, by which point the
    // native driver is idle; `followup()` then wakes it for a fresh turn. A
    // microtask here would run while the phase is still `running` and the
    // native wake path intentionally ignores wakes for a non-aborted active
    // turn, leaving the message queued without a driver.
    const pending = { record: partial, fired: false, failedTurn: event.data?.turn, message: undefined }
    this.pending.set(session, pending)
    this.schedule(() => {
      if (this.disposed || pending.fired || this.pending.get(session) !== pending) return
      const agent = this.agentOf(session)
      if (agent !== null) this.fire(agent, session, pending.record)
    })
  }

  /**
   * Prefer the fitting successor chosen when the partial answer was committed;
   * fall back to the session-affine candidate if that record predates the
   * richer selection (or was modified by a concurrent restore).
   */
  pickSuccessor(aggregate, sessionId, record) {
    const now = this.store.now()
    const memberFits = member => fitsContinuation(record, member)
    const preferred = record?.successor
    if (preferred !== null && typeof preferred === 'object'
        && typeof preferred.provider === 'string' && typeof preferred.model === 'string'
        && aggregate.members.some(member => member.provider === preferred.provider && member.model === preferred.model && memberFits(member))
        && this.store.memberAvailable(preferred.provider, preferred.model, now)) {
      return { provider: preferred.provider, model: preferred.model }
    }
    // The preferred successor can cool down or be removed before the
    // scheduled hand-off. The fallback must still be able to hold the original
    // context with its actual member-specific output reserve.
    return this.store.peekCandidateForSession(aggregate, sessionId, now, { fit: memberFits })
  }

  agentOf(session) {
    try {
      // `agents` is an optional service for this plugin: on a real Cordis
      // context only injected services are readable as properties, so read it
      // through `ctx.get()` when available. The fallback serves simple hosts
      // and unit-test contexts without that accessor.
      const registry = typeof this.ctx.get === 'function' ? this.ctx.get('agents') : undefined
      const agent = (registry ?? this.ctx.agents)?.get?.(session.id)
      return agent?.session === session ? agent : null
    } catch {
      return null
    }
  }

  fire(agent, session, record) {
    if (this.disposed) return
    const selected = agent.model?.current?.() ?? null
    // The user may have switched to another model or a new turn before delivery.
    const selectedRoute = selected === null ? null : resolveFakeRoute(this.store.snapshot(), selected.model)
    if (selected === null || selected.provider !== PROVIDER_ID || selectedRoute === null || selectedRoute.aggregate.id !== record.aggregateId) {
      this.pending.delete(session)
      this.note(session, { action: 'cancelled', reason: 'model changed' })
      return
    }
    const aggregate = this.store.getAggregate(record.aggregateId)
    if (aggregate === null || aggregate.enabled === false) { this.pending.delete(session); return }
    const to = this.pickSuccessor(aggregate, session.id, record)
    if (to === null) { this.pending.delete(session); return }
    // Pin the successor now so the next conversation call selects the same
    // model the continuation prompt just named for this session.
    this.store.pinSession(aggregate.id, session.id, to, this.store.now())
    const message = this.createMessage({
      role: 'user',
      content: [{ type: 'text', text: continuationPrompt({ aggregateName: aggregate.name, from: record.member, to, reason: record.classification }) }],
      source: { kind: 'model-fuse-continuation', form: 'notice' },
    })
    const pending = this.pending.get(session)
    if (pending !== undefined) pending.message = message
    try {
      agent.followup(message)
      if (pending !== undefined) pending.fired = true
      this.note(session, { action: 'continued', aggregateId: aggregate.id, from: record.member, to })
      this.logger.info?.(`model-fuse: continuing "${aggregate.name}" with ${to.provider}/${to.model} automatically`)
    } catch (error) {
      this.pending.delete(session)
      this.adapter.takePartial?.(session.id)
      this.note(session, { action: 'failed', reason: sanitizeMessage(error) })
      this.logger.warn?.(`model-fuse: the automatic continuation was rejected: ${sanitizeMessage(error)}`)
    }
  }
}
