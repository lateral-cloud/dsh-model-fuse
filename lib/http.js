/** HTTP JSON API for the Model Fuse settings page. Auth is owned by DSH's webServer route. */
import { PROVIDER_ID, keyOf, sanitizeMessage } from './protocol.js'
import { fakeModelId, resolveFakeRoute, effortsOf } from './fakes.js'

const MAX_BODY = 256 * 1024
const VALIDATION = new Set([
  'RESERVED_PROVIDER', 'INVALID_PROVIDER', 'INVALID_MODELS', 'INVALID_HIDDEN',
  'INVALID_AGGREGATE', 'NAME_REQUIRED', 'MEMBERS_REQUIRED', 'INVALID_MEMBERS', 'INVALID_MEMBER',
  'TOO_MANY_MEMBERS', 'TOO_MANY_AGGREGATES', 'NESTED_AGGREGATE', 'INVALID_ID', 'NOT_FOUND',
  'MEMBER_NOT_FOUND', 'RESET_TARGET_REQUIRED',
  'INVALID_SESSION', 'INVALID_EFFORT', 'UNSUPPORTED_EFFORT',
  'INVALID_SESSION_TARGET', 'SESSION_NOT_LIVE',
  'SESSION_SELECT_UNAVAILABLE',
])
const NOT_FOUND = new Set(['NOT_FOUND', 'MEMBER_NOT_FOUND'])

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJson(req) {
  const type = String(req.headers?.['content-type'] ?? '').toLowerCase()
  if (!type.startsWith('application/json')) throw apiError(415, 'UNSUPPORTED_MEDIA_TYPE', '仅支持 application/json。')
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw apiError(413, 'PAYLOAD_TOO_LARGE', '请求体过大。')
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch {
    throw apiError(400, 'INVALID_JSON', '请求体不是有效的 JSON 对象。')
  }
}

export function apiError(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

/**
 * @param {object} deps
 * @param {import('./store.js').FuseStore} deps.store
 * @param {object} deps.adapter
 * @param {Function} deps.about
 * @param {Function} deps.refreshCatalog  Notify connected selectors after a change.
 * @param {object} deps.logger
 * @param {Function} [deps.selectSessionModel] Session-only selection callback.
 */
export function createApi({ store, adapter, about, refreshCatalog, logger, selectSessionModel }) {
  return async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://model-fuse.invalid')
      const path = url.pathname.replace(/\/+$/, '') || '/'
      const method = String(req.method ?? 'GET').toUpperCase()
      if (method === 'GET' && path.endsWith('/state')) {
        return send(res, 200, { ok: true, ...about() })
      }
      if (method === 'GET' && path.endsWith('/inventory')) {
        const inventory = await catalogInventory(adapter.deps.llm)
        return send(res, 200, { ok: true, ...inventory, aggregates: await catalogAggregates(adapter) })
      }
      if (method === 'POST' && path.endsWith('/session-model')) {
        if (typeof selectSessionModel !== 'function') {
          throw apiError(503, 'SESSION_SELECT_UNAVAILABLE', '会话级模型切换尚未就绪，请稍后再试。')
        }
        const body = await readJson(req)
        const sessionId = text(body.sessionId, 256)
        const provider = text(body.provider, 160)
        const model = text(body.model, 300)
        const reasoningEffort = text(body.reasoningEffort, 128)
        if (!sessionId || !provider || !model) {
          throw apiError(400, 'INVALID_SESSION', 'sessionId、provider 和 model 均为必填。')
        }
        const selected = await selectSessionModel({
          sessionId, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}),
        })
        return send(res, 200, { ok: true, selected })
      }
      if (method === 'GET' && path.endsWith('/preview')) {
        const sessionId = text(url.searchParams.get('sessionId'), 256)
        const model = text(url.searchParams.get('model'), 300)
        return send(res, 200, { ok: true, ...await sessionPreview(adapter, sessionId, model || null) })
      }
      if (method === 'POST' && path.endsWith('/effort')) {
        return send(res, 403, { ok: false, error: { code: 'EFFORT_FIXED', message: '聚合成员的思考强度固定在聚合定义中，不能在会话中单独修改。' } })
      }
      if (method === 'POST' && path.endsWith('/visibility')) {
        const body = await readJson(req)
        const provider = text(body.provider, 160)
        if (!provider) throw apiError(400, 'INVALID_PROVIDER', '缺少提供者。')
        if (typeof body.hidden !== 'boolean') throw apiError(400, 'INVALID_HIDDEN', 'hidden 必须是布尔值。')
        const models = Array.isArray(body.models) ? body.models : typeof body.model === 'string' ? [body.model] : []
        if (models.length === 0 || models.length > 2000 || models.some(model => typeof model !== 'string' || model.length === 0 || model.length > 300)) {
          throw apiError(400, 'INVALID_MODELS', 'models 必须是非空模型名数组。')
        }
        store.setHiddenMany(provider, models, body.hidden)
        await store.flush()
        refreshCatalog()
        return send(res, 200, { ok: true, ...about() })
      }
      if (method === 'POST' && path.endsWith('/visibility/clear')) {
        await readJson(req)
        store.clearHidden()
        await store.flush()
        refreshCatalog()
        return send(res, 200, { ok: true, ...about() })
      }
      if (method === 'POST' && path.endsWith('/aggregates')) {
        const body = await readJson(req)
        const saved = store.saveAggregate(body.aggregate ?? body)
        await store.flush()
        refreshCatalog()
        return send(res, 200, { ok: true, aggregate: saved, ...about() })
      }
      if (method === 'POST' && path.endsWith('/aggregates/delete')) {
        const body = await readJson(req)
        store.deleteAggregate(text(body.id, 48))
        await store.flush()
        refreshCatalog()
        return send(res, 200, { ok: true, ...about() })
      }
      if (method === 'POST' && path.endsWith('/reset')) {
        const body = await readJson(req)
        const id = text(body.aggregateId, 48)
        const provider = text(body.provider, 160)
        const model = text(body.model, 300)
        if (id) store.resetAggregate(id)
        else if (provider && model) {
          if (!store.snapshot().aggregates.some(row => row.members.some(member => member.provider === provider && member.model === model))) {
            throw apiError(404, 'MEMBER_NOT_FOUND', '这个模型不在任何聚合中。')
          }
          store.resetMember(provider, model)
        } else if (body.resetAll === true) {
          for (const row of store.snapshot().aggregates) store.resetAggregate(row.id)
        } else throw apiError(400, 'RESET_TARGET_REQUIRED', '缺少要恢复的聚合或成员。')
        await store.flush()
        return send(res, 200, { ok: true, ...about() })
      }
      return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知操作。' } })
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status
        : VALIDATION.has(error?.code) ? (NOT_FOUND.has(error.code) ? 404 : 400) : 500
      if (status >= 500) logger.warn?.(`model-fuse: management request failed: ${String(error?.message ?? error).slice(0, 300)}`)
      if (res.headersSent) { try { res.end() } catch { /* already closed */ } return }
      return send(res, status, { ok: false, error: { code: VALIDATION.has(error?.code) ? error.code : status >= 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST', message: status >= 500 ? '操作失败，详情见运行日志。' : String(error?.message ?? '请求无效。').slice(0, 300) } })
    }
  }
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

/** Live refreshable inventory from all actual providers, with no secrets. */
export async function catalogInventory(llm) {
  const groups = []
  const failures = []
  for (const provider of llm.listProviders()) {
    if (provider.id === PROVIDER_ID) continue
    try {
      const models = await llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async model => {
        try {
          const resolved = await llm.resolveModelInfo(provider.id, model.id)
          return {
            id: model.id, name: model.name || model.id,
            ...(model.description ? { description: model.description } : {}),
          ...(resolved?.context?.contextWindow ? { contextWindow: resolved.context.contextWindow } : {}),
            ...(resolved?.inputModalities?.includes('image') ? { vision: true } : {}),
            ...(resolved?.reasoning?.efforts?.length ? {
              reasoning: true, defaultEffort: resolved.reasoning.defaultEffort,
              efforts: resolved.reasoning.efforts.map(effort => ({
                id: effort.id,
                name: effort.name || effort.label || effort.id,
                label: effort.label || effort.name || effort.id,
              })),
            } : {}),
          }
        } catch { return { id: model.id, name: model.name || model.id } }
      }))
      if (entries.length > 0) groups.push({ id: provider.id, name: provider.name || provider.id, models: entries })
    } catch (error) {
      failures.push({ id: provider.id, name: provider.name || provider.id, message: sanitizeMessage(error?.message ?? error, 220) })
    }
  }
  return { groups, failures }
}

/**
 * Aggregate-level, non-secret capabilities for the browser's pre-send image
 * guard. `available` means at least one member can currently serve, and
 * `vision` is true only when an available member can accept images — the same
 * condition the adapter applies to image requests.
 */
export async function catalogAggregates(adapter) {
  const store = adapter.deps.store
  const now = store.now()
  const rows = store.snapshot().aggregates.filter(row => row.enabled !== false)
  return Promise.all(rows.map(async row => {
    const members = await Promise.all(row.members.map(async (member, index) => {
      const info = await adapter.memberInfo(member)
      return {
        available: store.memberAvailable(member.provider, member.model, now),
        vision: Array.isArray(info?.inputModalities) && info.inputModalities.includes('image'),
        provider: member.provider, model: member.model, efforts: effortsOf(member),
        fakeId: fakeModelId(row.id, member), order: index,
      }
    }))
    const availableCount = members.filter(member => member.available).length
    let contextWindow = null
    try {
      const caps = await adapter.capabilitiesOf(row, row.id)
      if (Number.isFinite(caps.context?.contextWindow) && caps.context.contextWindow > 0) contextWindow = caps.context.contextWindow
    } catch { /* capabilities are advisory; availability facts above are authoritative */ }
    return {
      id: row.id, name: row.name, description: row.description || '',
      available: availableCount > 0,
      vision: members.some(member => member.available && member.vision),
      ...(contextWindow === null ? {} : { contextWindow }),
      usableMembers: availableCount, totalMembers: members.length,
      members, lastUsed: store.lastUsedOf?.(row.id) ?? null,
    }
  }))
}

/**
 * Read-only prediction of the member each enabled aggregate would use for a
 * session. Selection uses the same peek routine as routing but never pins or
 * activates a member; the browser only previews it. Reasoning metadata comes
 * from the real member, and selectedEffort is non-null only when the caller's
 * remembered override is still offered by that member.
 */
export async function sessionPreview(adapter, sessionId, selectedModel = null) {
  const store = adapter.deps.store
  const now = store.now()
  const safeSessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
  const providerNames = new Map()
  try {
    for (const provider of adapter.deps.llm.listProviders?.() ?? []) {
      if (provider && typeof provider.id === 'string' && typeof provider.name === 'string') providerNames.set(provider.id, provider.name)
    }
  } catch { /* provider display names are optional */ }
  const aggregates = []
  for (const row of store.snapshot().aggregates) {
    if (row.enabled === false) continue
    const selectedRoute = selectedModel ? resolveFakeRoute(store.snapshot(), selectedModel) : null
    const preferred = selectedRoute && selectedRoute.aggregate.id === row.id && selectedModel ? selectedRoute.member : null
    const next = preferred ?? store.peekCandidateForSession(row, safeSessionId, now)
    if (next === null) {
      aggregates.push({ id: row.id, name: row.name, next: null })
      continue
    }
    const info = await adapter.memberInfo(next)
    const realReasoning = await adapter.memberReasoning(next)
    const configuredEfforts = effortsOf(next)
    const allowed = new Set(configuredEfforts)
    const offered = Array.isArray(realReasoning?.efforts) && configuredEfforts.length > 0
      ? realReasoning.efforts.filter(effort => allowed.has(effort.id)) : []
    const realDefault = realReasoning?.defaultEffort
    const defaultEffort = offered.some(effort => effort.id === realDefault) ? realDefault : offered[0]?.id
    const reasoning = offered.length > 0
      ? { ...(defaultEffort ? { defaultEffort } : {}), efforts: offered } : null
    aggregates.push({
      id: row.id, name: row.name,
      next: {
        provider: next.provider, model: next.model, key: keyOf(next.provider, next.model),
        name: info?.name || next.model,
        providerName: providerNames.get(next.provider) || next.provider,
        ...(reasoning === null ? {} : { reasoning }),
        efforts: configuredEfforts,
      },
    })
  }
  return { sessionId: safeSessionId, now, aggregates }
}
