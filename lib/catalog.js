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
export async function presentCatalog(catalog, state, memberInfo, providerName, resolveCapabilities) {
  if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.groups)) return catalog
  const hidden = new Set(state.hidden)
  const groups = catalog.groups
    .filter(group => group.id !== PROVIDER_ID)
    .map(group => hideFromGroup(group, hidden))
    .filter(group => group.models.length > 0)
  const aggregateModels = await Promise.all(state.aggregates.filter(row => row.enabled !== false).map(async row => {
    let vision = false
    let windows = []
    let resolved = null
    if (typeof resolveCapabilities === 'function') {
      try { resolved = await resolveCapabilities(row) } catch { resolved = null }
    }
    if (resolved !== null && typeof resolved === 'object') {
      // The adapter is the source of truth: it considers only currently
      // usable members and advertises image input when any usable member can
      // accept images. The catalog must say the same thing the router does.
      vision = Array.isArray(resolved.inputModalities) && resolved.inputModalities.includes('image')
      const window = resolved.context?.contextWindow
      if (Number.isFinite(window) && window > 0) windows = [window]
    } else if (typeof memberInfo === 'function') {
      // Legacy callers/tests without an adapter capability resolver use the
      // union of known member capabilities, matching the router's contract.
      const infos = row.members.map(member => memberInfo(member.provider, member.model)).filter(Boolean)
      vision = infos.some(info => Array.isArray(info.inputModalities) && info.inputModalities.includes('image'))
      windows = infos.map(info => info.context?.contextWindow).filter(n => Number.isFinite(n) && n > 0)
    }
    return {
      id: row.id, name: row.name,
      description: row.description || `fallback chain · maximum context ${windows.length > 0 ? Math.max(...windows) : 'provider default'}`,
      badge: { text: { en: 'Auto failover', zh: '自动轮换' }, tone: 'info' },
      reasoning: undefined,
      ...(vision ? { inputModalities: ['text', 'image'] } : {}),
    }
  }))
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
