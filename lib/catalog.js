import { PROVIDER_ID, PROVIDER_NAME, normalizeProviderName, keyOf } from './protocol.js'
import { fakeModelId, effortsOf } from './fakes.js'

export const AGGREGATE_DESCRIPTION_PREFIX = 'Model Fuse aggregate'

/** Used by the settings inventory; kept for API compatibility. */
export function hideFromGroup(group, hidden) {
  if (group === null || typeof group !== 'object' || !Array.isArray(group.models)) return group
  if (hidden.size === 0) return group
  const models = group.models.filter(model => !hidden.has(keyOf(group.id, model.id)))
  return models.length === group.models.length ? group : { ...group, models }
}

function fakeModel(aggregate, member, info) {
  const id = fakeModelId(aggregate.id, member)
  const realName = info?.name || member.model
  const configured = effortsOf(member)
  const label = configured.length > 0 ? ` · ${configured.join(' / ')}` : ''
  const window = info?.context?.contextWindow
  const vision = Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
  const allowed = new Set(configured)
  const offered = Array.isArray(info?.reasoning?.efforts) && configured.length > 0
    ? info.reasoning.efforts.filter(effort => effort && allowed.has(effort.id))
    : []
  const realDefault = info?.reasoning?.defaultEffort
  const defaultEffort = offered.some(effort => effort.id === realDefault)
    ? realDefault : (offered[0] ? offered[0].id : undefined)
  const reasoning = offered.length > 0
    ? { ...(defaultEffort ? { defaultEffort } : {}), efforts: offered }
    : undefined
  return {
    id, name: `${aggregate.name} · ${realName}${label}`,
    description: `${AGGREGATE_DESCRIPTION_PREFIX}: ${aggregate.name} → ${member.provider}/${member.model}${label}. 故障时自动回退到同聚合的其他成员。`,
    badge: { text: { en: 'Fuse member', zh: '聚合成员' }, tone: 'info' },
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(vision ? { inputModalities: ['text', 'image'] } : {}),
    ...(Number.isFinite(window) && window > 0 ? { context: { contextWindow: window } } : {}),
  }
}

/**
 * Actual catalog presentation: every real group stays complete (the browser's
 * per-session directory view applies hiding). Model Fuse advertises one fixed
 * model per real aggregate member, so choosing a concrete first attempt and
 * its fixed thinking effort is a native DSH model selection.
 */
export async function presentCatalog(catalog, state, memberInfo, providerName) {
  if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.groups)) return catalog
  const groups = catalog.groups.filter(group => group.id !== PROVIDER_ID)
  const fakeModels = []
  for (const row of state.aggregates.filter(item => item.enabled !== false)) {
    for (const member of row.members) {
      let info = null
      try { info = typeof memberInfo === 'function' ? await memberInfo(member.provider, member.model) : null } catch { info = null }
      fakeModels.push(fakeModel(row, member, info))
    }
  }
  if (fakeModels.length > 0) {
    groups.push({ id: PROVIDER_ID, name: normalizeProviderName(providerName, PROVIDER_NAME), models: fakeModels })
  }
  const hidden = new Set(state.hidden)
  let hiddenCount = 0
  for (const group of catalog.groups) {
    if (!Array.isArray(group.models)) continue
    hiddenCount += group.models.reduce((n, model) => n + (hidden.has(keyOf(group.id, model.id)) ? 1 : 0), 0)
  }
  return { ...catalog, groups, routableProviders: groups.map(group => group.id), hiddenCount }
}
