/**
 * Model Fuse — model-visibility curation and quota-aware aggregate models.
 *
 * Host half runs inside DSH. It registers one LLM provider route (the fused
 * models), observes the real provider inventory, and filters what the browser
 * selector advertises. It never edits third-party plugin code or credentials.
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { PROVIDER_ID, PROVIDER_NAME, normalizeProviderName, parseKey, sanitizeMessage } from './lib/protocol.js'
import { FuseStore } from './lib/store.js'
import { FuseLlmAdapter } from './lib/adapter.js'
import { presentCatalog } from './lib/catalog.js'
import { Continuations } from './lib/continuation.js'
import { createApi } from './lib/http.js'
import { fakeModelId, resolveFakeRoute } from './lib/fakes.js'

export const name = 'model-fuse'
export const inject = ['llm']

const BASE = '/api/model-fuse'

function positiveNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function nonNegativeNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function statePath() {
  // Same DSH category layout as the shipped home-path helper, without a
  // runtime package dependency so this bundle loads from the workspace link.
  const configured = process.env.DSH_STATE_DIR?.trim()
  if (configured) return path.join(path.resolve(configured), 'model-fuse', 'state.json')
  const home = process.env.DSH_HOME?.trim()
  const root = home ? path.resolve(home) : path.join(os.homedir(), '.dsh')
  return path.join(root, 'state', 'model-fuse', 'state.json')
}

/**
 * DSH has no plugin hook on the browser model catalog. The only surface that
 * decides what the selector offers is `ctx.modelController.catalog()`.
 * Installing a filtering wrapper on this live service affects the picker and
 * any other catalog consumer, while leaving `ctx.llm` untouched for routing
 * (hidden models must still be callable inside aggregates and by explicit API).
 */
function installCatalogFilter(controller, adapter) {
  // Cordis registers documented service symbols in the process-global symbol
  // registry. Resolve it by key so the plugin has no runtime package imports
  // and works both from a workspace link and the installed profile copy.
  const originalSymbol = Symbol.for('cordis.original')
  const target = controller?.[originalSymbol] ?? controller
  if (!target || typeof target.catalog !== 'function') return () => {}
  const original = target.catalog
  const hadOwn = Object.hasOwn(target, 'catalog')
  const wrapped = async function catalogFused(...args) {
    const full = await original.apply(target, args)
    if (full === null || typeof full !== 'object' || !Array.isArray(full.groups)) return full
    return await presentCatalog(
      full, adapter.deps.store.snapshot(), (provider, model) => adapter.memberInfo({ provider, model }), adapter.deps.providerName,
    )
  }
  // Cordis returns a traced per-reader proxy. Assigning to the proxy would
  // shadow the method only for this reader; write the service's actual target
  // so Gateway Remote calls and every session selector see the filter.
  target.catalog = wrapped
  // Restore the controller's own method on plugin unload. If another layer
  // replaced ours in the meantime, leave that newer owner in place.
  return () => {
    if (target.catalog !== wrapped) return
    if (hadOwn) target.catalog = original
    else delete target.catalog
  }
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const idleTimeoutSeconds = nonNegativeNumber(config.idleTimeoutSeconds, 120)
  const attemptTimeoutSeconds = nonNegativeNumber(config.attemptTimeoutSeconds, 900)
  const timeouts = {
    idleMs: idleTimeoutSeconds === 0 ? 0 : idleTimeoutSeconds * 1000,
    totalMs: attemptTimeoutSeconds === 0 ? 0 : attemptTimeoutSeconds * 1000,
  }
  const store = new FuseStore({
    file: statePath(),
    reservedProviders: [PROVIDER_ID],
    cooldownMs: positiveNumber(config.cooldownMinutes, 30) * 60_000,
    rateLimitCooldownMs: positiveNumber(config.rateLimitCooldownSeconds, 60) * 1000,
    riskCooldownMs: positiveNumber(config.riskCooldownMinutes, 60) * 60_000,
    authCooldownMs: positiveNumber(config.authCooldownMinutes, 360) * 60_000,
    unavailableCooldownMs: positiveNumber(config.unavailableCooldownMinutes, 360) * 60_000,
    timeoutCooldownMs: positiveNumber(config.timeoutCooldownSeconds, 60) * 1000,
    transientCooldownMs: positiveNumber(config.transientCooldownSeconds, 30) * 1000,
    spreadSessions: config.spreadSessions !== false,
    sessionBalanceWindowMs: positiveNumber(config.sessionBalanceWindowMinutes, 120) * 60_000,
    logger,
  })
  let agentsService = null
  let sessionProjectionsService = null
  try {
    ctx.inject(['agents'], scope => {
      agentsService = scope.agents ?? scope.get?.('agents') ?? null
    })
  } catch { /* the agents service is preferred, not required for routing */ }
  try {
    ctx.inject(['sessionProjections'], scope => {
      sessionProjectionsService = scope.sessionProjections ?? scope.get?.('sessionProjections') ?? null
    })
  } catch { /* token-meter preflight is optional; the local estimate remains the fallback */ }
  const agentsOf = () => {
    try {
      if (agentsService && typeof agentsService.get === 'function') return agentsService
      const fromScope = typeof ctx.get === 'function' ? ctx.get('agents') : null
      if (fromScope && typeof fromScope.get === 'function') return fromScope
      return ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents : null
    } catch { return null }
  }
  const contextPressureOf = sessionId => {
    try {
      const agents = agentsOf()
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
      const session = agent?.session
      if (!session) return null
      const projections = sessionProjectionsService
        ?? (typeof ctx.get === 'function' ? ctx.get('sessionProjections') : null)
      if (!projections || typeof projections.getProjections !== 'function') return null
      const snapshot = projections.getProjections(session, ['contextPressure'])
      const value = snapshot?.values?.contextPressure
      return value && typeof value === 'object' ? value : null
    } catch { return null }
  }
  const adapter = new FuseLlmAdapter({
    store, logger,
    timeouts,
    providerName: normalizeProviderName(config.providerName, PROVIDER_NAME),
    contextSafetyRatio: positiveNumber(config.contextSafetyRatio, 0.9),
    contextPressureOf,
    llm: {
      stream: options => ctx.llm.stream(options),
      listProviders: () => ctx.llm.listProviders(),
      listModels: provider => ctx.llm.listModels(provider),
      resolveModelInfo: (provider, model) => ctx.llm.resolveModelInfo(provider, model),
      imageRequestPricing: (provider, model) => ctx.llm.imageRequestPricing?.(provider, model),
      imageRequestTarget: (provider, model, image) => ctx.llm.imageRequestTarget(provider, model, image),
    },
    resolveModelInfo: async (provider, model) => {
      try { return await ctx.llm.resolveModelInfo(provider, model) } catch { return null }
    },
  })
  const continuations = new Continuations({
    ctx, store, adapter, logger,
  })
  /**
   * Session-scoped model switch used by the Settings selector and the native
   * picker for aggregate member models. Unlike remote.session.selectModel it
   * only records `model/selection` on the live Agent; it deliberately never
   * calls agentDefaultModel.saveSelection, so one conversation cannot change
   * the default model used by future conversations.
   */
  const selectSessionModel = async ({ sessionId, provider, model, reasoningEffort }) => {
    const effort = typeof reasoningEffort === 'string' && reasoningEffort.trim().length > 0
      ? reasoningEffort.trim().slice(0, 128) : undefined
    let selection
    if (provider === PROVIDER_ID) {
      const route = resolveFakeRoute(store.snapshot(), model)
      if (!route) {
        const error = new Error('这个聚合模型不存在、已停用或成员已被移除。')
        error.status = 400
        error.code = 'INVALID_SESSION_TARGET'
        throw error
      }
      selection = { provider: PROVIDER_ID, model: route.fakeId, ...(effort ? { reasoningEffort: effort } : {}) }
    } else {
      let models = null
      try { models = await ctx.llm.listModels(provider) } catch { models = null }
      if (!Array.isArray(models) || !models.some(row => row && row.id === model)) {
        const error = new Error('目标真实模型当前不可用。')
        error.status = 400
        error.code = 'INVALID_SESSION_TARGET'
        throw error
      }
      selection = { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
    }
    const agents = agentsOf()
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    if (!agent) {
      const error = new Error('当前会话尚未加载，请先刷新页面或发送一条消息后再切换模型。')
      error.status = 409
      error.code = 'SESSION_NOT_LIVE'
      throw error
    }
    if (!agent.model || typeof agent.model.select !== 'function') {
      const error = new Error('当前会话暂时无法切换模型。')
      error.status = 409
      error.code = 'SESSION_NOT_LIVE'
      throw error
    }
    agent.model.select(selection)
    return selection
  }
  let registration = null
  try {
    registration = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
  } catch (error) {
    logger.error?.(`model-fuse: could not register ${PROVIDER_NAME}: ${sanitizeMessage(error)}`)
    throw error
  }
  ctx.effect(() => () => { registration?.(); registration = null }, 'model-fuse: llm route')

  const refreshCatalog = () => {
    // The selector's catalog cache refreshes on the LLM runtime's own topology
    // notification. Calling ctx.emit on this plugin fiber does not reach it.
    try { ctx.llm?.emitAdaptersUpdated?.() } catch { /* private method changed in a different Host */ }
    try { ctx.root?.emit?.('llm/adapters-updated') } catch { /* optional bus surface */ }
  }
  ctx.inject(['modelController'], scope => {
    const controller = scope.modelController ?? scope.get?.('modelController')
    if (!controller) {
      logger.warn?.('model-fuse: modelController catalog service unavailable; hiding applies only to the Model Fuse panel until the Host provides it')
      return
    }
    scope.effect(() => installCatalogFilter(controller, adapter), 'model-fuse: model catalog visibility')
  })

  const about = () => {
    const now = store.now()
    store.pruneExpired(now)
    const state = store.snapshot()
    const modelRows = []
    for (const aggregate of state.aggregates) {
      const rotation = state.rotation[aggregate.id] ?? { active: null, bySession: {} }
      const active = rotation.active ?? null
      const pins = rotation.bySession !== null && typeof rotation.bySession === 'object' ? rotation.bySession : {}
      const pinCounts = new Map()
      for (const pin of Object.values(pins)) {
        const key = typeof pin === 'string' ? pin : pin?.key
        if (typeof key === 'string') pinCounts.set(key, (pinCounts.get(key) ?? 0) + 1)
      }
      modelRows.push({
        id: aggregate.id, name: aggregate.name, description: aggregate.description,
        enabled: aggregate.enabled !== false, createdAt: aggregate.createdAt, updatedAt: aggregate.updatedAt,
        active: active === null ? null : parseKey(active),
        next: store.peekCandidateForSession(aggregate, null, now),
        sessions: Object.keys(pins).length,
        members: aggregate.members.map(member => {
          const key = JSON.stringify([member.provider, member.model])
          const ownQuota = state.quotas[key] ?? null
          const providerHold = state.providerHolds[member.provider] ?? null
          const quota = ownQuota ?? providerHold
          return {
            ...member,
            fakeId: fakeModelId(aggregate.id, member),
            active: key === active,
            available: store.memberAvailable(member.provider, member.model, now),
            quota,
            holdScope: ownQuota ? 'member' : providerHold ? 'provider' : null,
            pinnedSessions: pinCounts.get(key) ?? 0,
            hidden: state.hidden.includes(key),
          }
        }),
      })
    }
    const held = Object.entries(state.quotas).map(([key, quota]) => ({ ...parseKey(key), quota }))
    for (const [provider, quota] of Object.entries(state.providerHolds)) {
      held.push({ provider, model: null, providerWide: true, quota })
    }
    return {
      revision: state.revision, hidden: [...state.hidden], aggregates: modelRows, holds: held,
      config: {
        providerName: adapter.deps.providerName,
        cooldownMs: store.cooldownMs, rateLimitCooldownMs: store.rateLimitCooldownMs,
        riskCooldownMs: store.riskCooldownMs, authCooldownMs: store.authCooldownMs,
        unavailableCooldownMs: store.unavailableCooldownMs, timeoutCooldownMs: store.timeoutCooldownMs,
        transientCooldownMs: store.transientCooldownMs, idleTimeoutMs: timeouts.idleMs,
        attemptTimeoutMs: timeouts.totalMs, contextSafetyRatio: adapter.deps.contextSafetyRatio,
        spreadSessions: store.spreadSessions, sessionBalanceWindowMs: store.sessionBalanceWindowMs,
      },
      continuations: continuations.history.slice(-16),
      now,
      providerId: PROVIDER_ID,
    }
  }

  continuations.attach()
  ctx.effect(() => () => continuations.dispose(), 'model-fuse: automatic continuation')

  const api = createApi({ store, adapter, about, refreshCatalog, logger, selectSessionModel })
  ctx.inject(['webServer'], scoped => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'prefix', path: BASE, auth: 'required',
      handler: api,
    }), 'model-fuse: settings API')
  })

  logger.info?.(`model-fuse: ${PROVIDER_NAME} ready with ${store.snapshot().aggregates.length} aggregate(s), ${store.snapshot().hidden.length} hidden model(s)`)
}
