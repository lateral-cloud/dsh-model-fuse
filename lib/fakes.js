import { createHash } from 'node:crypto'
import { keyOf } from './protocol.js'

/**
 * One advertised model id per (aggregate, real member). The hash keeps the
 * id stable across renames/reordering; changing the member's route creates a
 * new fake id, which the picker migrates inside the same aggregate.
 */
export function fakeModelId(aggregateId, member) {
  const digest = createHash('sha256').update(`${member.provider}\u0000${member.model}`).digest('hex').slice(0, 10)
  return `${aggregateId}--${digest}`
}

export function effortOf(member) {
  return typeof member?.effort === 'string' && member.effort.length > 0 ? member.effort : null
}

/** Configured multi-select thinking efforts for a member (legacy single `effort` is accepted). */
export function effortsOf(member) {
  if (!member || typeof member !== 'object') return []
  const source = Array.isArray(member.efforts)
    ? member.efforts
    : (typeof member.effort === 'string' && member.effort.length > 0 ? [member.effort] : [])
  const seen = new Set()
  const result = []
  for (const value of source) {
    if (typeof value !== 'string') continue
    const id = value.trim()
    if (!id || seen.has(id) || result.length >= 16) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

/** Resolve a fake model id (or legacy bare aggregate id) to its aggregate + first-attempt member. */
export function resolveFakeRoute(state, model) {
  if (typeof model !== 'string' || model.length === 0) return null
  const aggregates = Array.isArray(state?.aggregates) ? state.aggregates : []
  const marker = model.indexOf('--')
  if (marker > 0) {
    const aggregateId = model.slice(0, marker)
    const aggregate = aggregates.find(row => row.id === aggregateId && row.enabled !== false)
    if (!aggregate) return null
    for (let index = 0; index < aggregate.members.length; index++) {
      const member = aggregate.members[index]
      if (fakeModelId(aggregate.id, member) === model) {
        return { aggregate, member, memberIndex: index, fakeId: model, legacy: false }
      }
    }
    return null
  }
  // Legacy bare aggregate id: continue from the first member. This is what the
  // directory view migrates to the first fake id as soon as it is opened.
  const aggregate = aggregates.find(row => row.id === model && row.enabled !== false)
  if (!aggregate || aggregate.members.length === 0) return null
  const member = aggregate.members[0]
  return { aggregate, member, memberIndex: 0, fakeId: fakeModelId(aggregate.id, member), legacy: true }
}

/** Fake id prefix that identifies the aggregate a stale selection came from. */
export function aggregateIdOfFake(model) {
  if (typeof model !== 'string') return null
  const marker = model.indexOf('--')
  return marker > 0 ? model.slice(0, marker) : model
}

export { keyOf }
