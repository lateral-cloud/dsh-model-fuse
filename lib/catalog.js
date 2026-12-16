import { keyOf, PROVIDER_ID, PROVIDER_NAME, normalizeProviderName } from './protocol.js'

export const AGGREGATE_DESCRIPTION_PREFIX = 'Model Fuse aggregate'

/**
 * Filter one provider group for the settings inventory. Returned objects are
 * detached copies, so this never mutates the Host catalog.
 */
export function hideFromGroup(group, hidden) {
  if (group === null || typeof group !== 'object' || !Array.isArray(group.models)) return group
  if (hidden.size === 0) return group
  const models = group.models.filter(model => !hidden.has(keyOf(group.id, model.id)))
  return models.length === group.models.length ? group : { ...group, models }
}

/**
 * The actual presentation catalog: real providers lose hidden entries, and
 * Model Fuse appears as one group with its enabled aggregate models. A real
 * provider that loses every model also loses its group (as the picker would do).
 */
export function presentCatalog(catalog, state, memberInfo, providerName) {
  if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.groups)) return catalog
  const hidden = new Set(state.hidden)
  const groups = catalog.groups
    .filter(group => group.id !== PROVIDER_ID)
    .map(group => hideFromGroup(group, hidden))
    .filter(group => group.models.length > 0)
  const aggregateModels = state.aggregates.filter(row => row.enabled !== false).map(row => {
    const members = row.members.map(member => ({ ...member, info: memberInfo(member.provider, member.model) }))
    const usable = members.filter(member => member.info !== null)
    const inputs = usable.length === members.length ? usable : []
    const vision = inputs.length > 0 && inputs.every(member => member.info.inputModalities?.includes('image'))
    const windows = usable.map(member => member.info?.context?.contextWindow).filter(n => Number.isFinite(n) && n > 0)
    return {
      id: row.id, name: row.name,
      description: row.description || `${row.members.length} models in order · maximum context ${windows.length > 0 ? Math.min(...windows) : 'provider default'}`,
      badge: { text: { en: 'Auto failover', zh: '自动轮换' }, tone: 'info' },
      reasoning: undefined,
      ...(vision ? { inputModalities: ['text', 'image'] } : {}),
    }
  })
  if (aggregateModels.length > 0) groups.push({
    id: PROVIDER_ID,
    name: normalizeProviderName(providerName, PROVIDER_NAME),
    models: aggregateModels,
  })
  let hiddenCount = 0
  for (const group of catalog.groups) {
    if (!Array.isArray(group.models)) continue
    hiddenCount += group.models.reduce((n, model) => n + (hidden.has(keyOf(group.id, model.id)) ? 1 : 0), 0)
  }
  return {
    ...catalog,
    groups,
    routableProviders: groups.map(group => group.id),
    hiddenCount,
  }
}
