import fs from 'node:fs'
import path from 'node:path'
import {
  STATE_VERSION, MAX_MEMBERS, MAX_AGGREGATES, FAILURE_KINDS,
  DEFAULT_COOLDOWN_MS, DEFAULT_RATE_COOLDOWN_MS, DEFAULT_RISK_COOLDOWN_MS,
  DEFAULT_AUTH_COOLDOWN_MS, DEFAULT_UNAVAILABLE_COOLDOWN_MS, DEFAULT_TIMEOUT_COOLDOWN_MS,
  DEFAULT_TRANSIENT_COOLDOWN_MS, keyOf, parseKey, sanitizeMessage,
} from './protocol.js'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clean = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const normalizeEfforts = raw => {
  const source = Array.isArray(raw?.efforts) ? raw.efforts : (typeof raw?.effort === 'string' ? [raw.effort] : [])
  const out = []
  for (const value of source) {
    const id = clean(value, 64)
    if (id && !out.includes(id) && out.length < 16) out.push(id)
  }
  return out
}

const SESSION_PIN_LIMIT = 256
const MAX_EFFORTS_PER_SESSION = 32
const MAX_HOLD_MS = 30 * 24 * 3600_000

function pinKey(pin) {
  return typeof pin === 'string' ? pin : isObject(pin) && typeof pin.key === 'string' ? pin.key : null
}

function pinAt(pin, fallback) {
  return isObject(pin) && Number.isFinite(pin.at) ? pin.at : fallback
}

/**
 * Persistent, provider-agnostic presentation and rotation state.
 *
 * Mutations update the in-memory state synchronously (so concurrent streams
 * cannot select a member that has just failed) and enqueue atomic snapshots in
 * order. `flush()` waits until the latest snapshot reached the disk.
 */
export class FuseStore {
  constructor(options = {}) {
    this.file = options.file ?? null
    this.ownerProviders = new Set(['model-fuse', ...(options.reservedProviders ?? [])])
    this.cooldownMs = positive(options.cooldownMs, DEFAULT_COOLDOWN_MS, MAX_HOLD_MS)
    this.rateLimitCooldownMs = positive(options.rateLimitCooldownMs, DEFAULT_RATE_COOLDOWN_MS, MAX_HOLD_MS)
    this.riskCooldownMs = positive(options.riskCooldownMs, DEFAULT_RISK_COOLDOWN_MS, MAX_HOLD_MS)
    this.authCooldownMs = positive(options.authCooldownMs, DEFAULT_AUTH_COOLDOWN_MS, MAX_HOLD_MS)
    this.unavailableCooldownMs = positive(options.unavailableCooldownMs, DEFAULT_UNAVAILABLE_COOLDOWN_MS, MAX_HOLD_MS)
    this.timeoutCooldownMs = positive(options.timeoutCooldownMs, DEFAULT_TIMEOUT_COOLDOWN_MS, MAX_HOLD_MS)
    this.transientCooldownMs = positive(options.transientCooldownMs, DEFAULT_TRANSIENT_COOLDOWN_MS, MAX_HOLD_MS)
    this.spreadSessions = options.spreadSessions !== false
    this.sessionBalanceWindowMs = positive(options.sessionBalanceWindowMs, 120 * 60_000, 30 * 24 * 3600_000)
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger ?? console
    this.state = emptyState()
    this.writeChain = Promise.resolve()
    this.writeError = null
    this.writeCounter = 0
    this.load()
    this.pruneExpired(this.now())
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.state = normalizeState(parsed, this.ownerProviders, this.now())
    } catch (error) {
      this.logger.warn?.(`model-fuse: state file is unreadable, starting from an empty state (${sanitizeMessage(error)})`)
      this.state = emptyState()
      // Keep the unreadable file for recovery instead of silently overwriting it on first save.
      try {
        const aside = `${this.file}.unreadable-${this.now()}`
        fs.mkdirSync(path.dirname(this.file), { recursive: true })
        fs.copyFileSync(this.file, aside)
      } catch { /* best-effort diagnostic copy */ }
    }
  }

  markDirty() {
    this.state.revision = (Number(this.state.revision) || 0) + 1
    if (!this.file) return
    const snapshot = JSON.stringify(this.state, null, 2)
    const file = this.file
    const temp = `${file}.${process.pid}.${++this.writeCounter}.tmp`
    this.writeChain = this.writeChain.then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true })
        await fs.promises.writeFile(temp, snapshot, { encoding: 'utf8', mode: 0o600 })
        await fs.promises.rename(temp, file)
        this.writeError = null
      } catch (error) {
        this.writeError = error
        await fs.promises.rm(temp, { force: true }).catch(() => {})
        this.logger.warn?.(`model-fuse: could not persist state: ${sanitizeMessage(error)}`)
      }
    })
  }

  async flush() {
    await this.writeChain
    if (this.writeError) throw this.writeError
  }

  revision() { return this.state.revision }

  /** Drop holds whose recovery time has already passed. Open-ended holds remain until manually cleared. */
  pruneExpired(now = this.now()) {
    let changed = false
    for (const [key, hold] of Object.entries(this.state.quotas)) {
      if (isExpiredHold(hold, now)) { delete this.state.quotas[key]; changed = true }
    }
    for (const [provider, hold] of Object.entries(this.state.providerHolds)) {
      if (isExpiredHold(hold, now)) { delete this.state.providerHolds[provider]; changed = true }
    }
    if (changed) this.markDirty()
    return changed
  }

  hiddenSet() { return new Set(this.state.hidden) }

  isHidden(provider, model) { return this.state.hidden.includes(keyOf(provider, model)) }

  setHiddenMany(provider, models, hidden) {
    if (this.ownerProviders.has(provider)) throw fuseError('RESERVED_PROVIDER', '该内置聚合提供者不能隐藏。')
    if (typeof provider !== 'string' || provider.trim() === '') throw fuseError('INVALID_PROVIDER', '缺少提供者。')
    if (!Array.isArray(models)) throw fuseError('INVALID_MODELS', 'models 必须是数组。')
    const next = new Set(this.state.hidden)
    let changed = false
    for (const raw of models) {
      const model = typeof raw === 'string' ? raw.trim() : ''
      if (!model) continue
      const key = keyOf(provider, model)
      if (hidden && !next.has(key)) { next.add(key); changed = true }
      if (!hidden && next.delete(key)) changed = true
    }
    if (!changed) return false
    this.state.hidden = [...next]
    this.markDirty()
    return true
  }

  clearHidden() {
    if (this.state.hidden.length === 0) return false
    this.state.hidden = []
    this.markDirty()
    return true
  }

  clearProviderHidden(provider) {
    if (this.ownerProviders.has(provider)) return false
    const next = this.state.hidden.filter(key => parseKey(key)?.provider !== provider)
    if (next.length === this.state.hidden.length) return false
    this.state.hidden = next
    this.markDirty()
    return true
  }

  getAggregate(id) {
    return this.state.aggregates.find(row => row.id === id) ?? null
  }

  /**
   * Create or update a ring of real provider/model routes. The returned object
   * is detached so callers cannot mutate the store by accident.
   */
  saveAggregate(input) {
    if (!isObject(input)) throw fuseError('INVALID_AGGREGATE', '聚合配置无效。')
    const name = clean(input.name, 64)
    if (!name) throw fuseError('NAME_REQUIRED', '请填写聚合模型名称。')
    const description = clean(input.description, 280)
    const rawMembers = Array.isArray(input.members) ? input.members : []
    if (rawMembers.length === 0) throw fuseError('MEMBERS_REQUIRED', '至少加入一个模型。')
    if (rawMembers.length > MAX_MEMBERS) throw fuseError('TOO_MANY_MEMBERS', `一个聚合模型最多包含 ${MAX_MEMBERS} 个模型。`)
    if (!Array.isArray(input.members)) throw fuseError('INVALID_MEMBERS', '成员列表无效。')
    const seen = new Set()
    const members = []
    for (const raw of rawMembers) {
      if (!isObject(raw)) throw fuseError('INVALID_MEMBER', '成员格式无效。')
      const provider = clean(raw.provider, 160)
      const model = clean(raw.model, 300)
      if (!provider || !model) throw fuseError('INVALID_MEMBER', '成员缺少提供者或模型 ID。')
      if (this.ownerProviders.has(provider)) throw fuseError('NESTED_AGGREGATE', '聚合模型不能把聚合模型作为成员。')
      const dedupe = keyOf(provider, model) + '\u001e' + JSON.stringify([provider, model])
      if (seen.has(dedupe)) continue // same member repeated: a pool uses it once, not twice
      seen.add(dedupe)
      members.push({ provider, model, efforts: normalizeEfforts(raw) })
    }
    if (members.length === 0) throw fuseError('MEMBERS_REQUIRED', '至少加入一个模型。')
    const now = this.now()
    let existing = null
    if (input.id !== undefined && input.id !== null && input.id !== '') {
      if (typeof input.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(input.id)) throw fuseError('INVALID_ID', '聚合模型 ID 无效。')
      existing = this.getAggregate(input.id)
    }
    if (existing) {
      existing.name = name
      existing.description = description
      const previousOrder = existing.members.map(member => keyOf(member.provider, member.model))
      existing.members = members
      if (typeof input.enabled === 'boolean') existing.enabled = input.enabled
      existing.updatedAt = now
      // Editing the priority order is an explicit instruction: apply the new
      // order from its head on the next turn, instead of silently staying on
      // a member the user moved down the list. Session pins refer to old
      // ordering intent, so they reset with the cursor.
      const newOrder = members.map(member => keyOf(member.provider, member.model))
      if (previousOrder.length !== newOrder.length || previousOrder.some((key, index) => key !== newOrder[index])) {
        this.state.rotation[existing.id] = { active: null, updatedAt: now, bySession: {} }
      } else if (!this.state.rotation[existing.id]) {
        this.state.rotation[existing.id] = { active: null, updatedAt: now, bySession: {} }
      }
      this._pruneOrphanEfforts()
      this.markDirty()
      return structuredClone(existing)
    }
    if (this.state.aggregates.length >= MAX_AGGREGATES) throw fuseError('TOO_MANY_AGGREGATES', `最多创建 ${MAX_AGGREGATES} 个聚合模型。`)
    const taken = new Set(this.state.aggregates.map(row => row.id))
    // An explicit valid id acts as an idempotent upsert key; otherwise derive one
    // from the display name. UI creation never sends an id.
    const id = typeof input.id === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(input.id) ? input.id : uniqueAggregateId(name, taken)
    const aggregate = {
      id, name, description, members, enabled: input.enabled !== false,
      createdAt: now, updatedAt: now,
    }
    this.state.aggregates.push(aggregate)
    this.state.rotation[id] = { active: null, updatedAt: now, bySession: {} }
    this.markDirty()
    return structuredClone(aggregate)
  }

  deleteAggregate(id) {
    const at = this.state.aggregates.findIndex(row => row.id === id)
    if (at < 0) throw fuseError('NOT_FOUND', '找不到要删除的聚合模型。')
    this.state.aggregates.splice(at, 1)
    delete this.state.rotation[id]
    delete this.state.lastUsed?.[id]
    this._pruneOrphanEfforts()
    this.markDirty()
    return true
  }

  /** Whether any aggregate currently contains this real member. */
  hasMember(provider, model) {
    return this.state.aggregates.some(row => row.members.some(member => member.provider === provider && member.model === model))
  }

  /** Session-scoped reasoning effort for one member, or null to use that member's own default. */
  memberEffort(sessionId, provider, model) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    const key = keyOf(provider, model)
    return this.state.memberEfforts.find(item => item.sessionId === sessionId && item.key === key)?.effort ?? null
  }

  /**
   * Remember a thinking effort for one member in one session. It belongs to the
   * member key (not the aggregate), so it stays attached across failover,
   * continuation and aggregate edits. Passing null/empty clears the override.
   */
  setMemberEffort(sessionId, member, effort, now = this.now()) {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || sessionId.length > 256) {
      throw fuseError('INVALID_SESSION', '会话标识无效。')
    }
    if (!isObject(member) || typeof member.provider !== 'string' || typeof member.model !== 'string'
      || !this.hasMember(member.provider, member.model)) {
      throw fuseError('MEMBER_NOT_FOUND', '这个模型不在任何聚合中。')
    }
    let value = null
    if (effort !== null && effort !== undefined && effort !== '') {
      if (typeof effort !== 'string') throw fuseError('INVALID_EFFORT', '思考强度必须是字符串。')
      value = effort.trim()
      if (!value || value.length > 64) throw fuseError('INVALID_EFFORT', '思考强度标识无效。')
    }
    const key = keyOf(member.provider, member.model)
    const before = this.state.memberEfforts.length
    this.state.memberEfforts = this.state.memberEfforts
      .filter(item => !(item.sessionId === sessionId && item.key === key))
    const removed = this.state.memberEfforts.length !== before
    if (value === null) {
      if (removed) this.markDirty()
      return null
    }
    // Keep room for the new override even when several writes share one timestamp.
    const mine = this.state.memberEfforts
      .filter(item => item.sessionId === sessionId)
      .sort((a, b) => a.at - b.at)
    while (mine.length >= MAX_EFFORTS_PER_SESSION) {
      const victim = mine.shift()
      const index = this.state.memberEfforts.indexOf(victim)
      if (index >= 0) this.state.memberEfforts.splice(index, 1)
    }
    this.state.memberEfforts.push({ sessionId, key, effort: value, at: now })
    // LRU-bound session records; the oldest sessions lose their overrides first.
    const latest = new Map()
    for (const item of this.state.memberEfforts) {
      latest.set(item.sessionId, Math.max(latest.get(item.sessionId) ?? -Infinity, item.at))
    }
    if (latest.size > SESSION_PIN_LIMIT) {
      const evict = new Set([...latest.entries()]
        .sort((a, b) => a[1] - b[1])
        .slice(0, latest.size - SESSION_PIN_LIMIT)
        .map(([sid]) => sid))
      this.state.memberEfforts = this.state.memberEfforts.filter(item => !evict.has(item.sessionId))
    }
    this.markDirty()
    return value
  }

  /** Remove overrides that no longer point at any member of any aggregate. */
  _pruneOrphanEfforts() {
    const known = new Set(this.state.aggregates.flatMap(row => row.members.map(member => keyOf(member.provider, member.model))))
    const next = this.state.memberEfforts.filter(item => known.has(item.key))
    if (next.length === this.state.memberEfforts.length) return false
    this.state.memberEfforts = next
    return true
  }

  /** True when a hold is absent, expired, or explicitly open-ended at `until: null`. */
  quotaAvailable(quota, now) {
    return quota === undefined || quota === null || (typeof quota.until === 'number' && quota.until <= now)
  }

  providerAvailable(provider, now = this.now()) {
    return this.quotaAvailable(this.state.providerHolds[provider], now)
  }

  memberAvailable(provider, model, now = this.now()) {
    return this.providerAvailable(provider, now) && this.quotaAvailable(this.state.quotas[keyOf(provider, model)], now)
  }

  /** The effective hold displayed for a member: its own first, else the provider/account hold. */
  memberHold(provider, model) {
    return this.state.quotas[keyOf(provider, model)] ?? this.state.providerHolds[provider] ?? null
  }

  providerHoldOf(provider) {
    const hold = this.state.providerHolds[provider]
    return hold ? structuredClone(hold) : null
  }

  keyAvailable(key, now) {
    const route = parseKey(key)
    if (route === null) return false
    return this.memberAvailable(route.provider, route.model, now)
  }

  _eligible(aggregate, key, now, exclude, fit, member) {
    if (exclude !== undefined && exclude !== null && exclude.has(key)) return false
    if (!this.keyAvailable(key, now)) return false
    if (typeof fit === 'function' && fit(member) === false) return false
    return true
  }

  /**
   * Side-effect-free next candidate for a fresh selection: keep a usable active
   * member, otherwise walk the ring from it. Optional `exclude` (Set of keys)
   * and `fit(member)` filter candidates without changing any cooldown.
   */
  peekCandidate(aggregate, now = this.now(), exclude = null, fit = null) {
    if (!aggregate || aggregate.enabled === false) return null
    const keys = aggregate.members.map(member => keyOf(member.provider, member.model))
    const active = this.state.rotation[aggregate.id]?.active
    const activeIndex = typeof active === 'string' ? keys.indexOf(active) : -1
    if (activeIndex >= 0 && this._eligible(aggregate, keys[activeIndex], now, exclude, fit, aggregate.members[activeIndex])) {
      return aggregate.members[activeIndex]
    }
    const start = activeIndex >= 0 ? activeIndex + 1 : 0
    for (let offset = 0; offset < keys.length; offset++) {
      const index = (start + offset) % keys.length
      if (this._eligible(aggregate, keys[index], now, exclude, fit, aggregate.members[index])) return aggregate.members[index]
    }
    return null
  }

  /**
   * Session-affine candidate selection (side-effect free).
   *
   * Hybrid strategy: one session prefers the same healthy member it last used
   * (prompt-cache reuse and answer continuity), while new sessions are spread
   * across healthy members by least-recently-active pins so a single account's
   * rate limit/quota/risk-control does not hit every conversation at once.
   * A pinned member that is cooling or does not fit the request is skipped and
   * the least-pinned eligible member is chosen instead.
   *
   * @param {object} options { exclude?: Set<string>, fit?: (member) => boolean, spread?: boolean }
   */
  peekCandidateForSession(aggregate, sessionId, now = this.now(), options = {}) {
    if (!aggregate || aggregate.enabled === false) return null
    const keys = aggregate.members.map(member => keyOf(member.provider, member.model))
    if (keys.length === 0) return null
    const exclude = options.exclude instanceof Set ? options.exclude
      : Array.isArray(options.exclude) ? new Set(options.exclude) : null
    const fit = typeof options.fit === 'function' ? options.fit : null
    const spread = options.spread === undefined ? this.spreadSessions : options.spread !== false
    const rotation = this.state.rotation[aggregate.id]
    const bySession = isObject(rotation?.bySession) ? rotation.bySession : {}
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const pinned = pinKey(bySession[sessionId])
      if (typeof pinned === 'string') {
        const index = keys.indexOf(pinned)
        if (index >= 0 && this._eligible(aggregate, pinned, now, exclude, fit, aggregate.members[index])) {
          return aggregate.members[index]
        }
      }
    }
    if (!spread) return this.peekCandidate(aggregate, now, exclude, fit)
    // Pinned member unavailable or the session is new: pick the eligible
    // member with the fewest recent session pins; configured order breaks ties.
    const counts = new Map(keys.map(key => [key, 0]))
    for (const [sid, pin] of Object.entries(bySession)) {
      if (sid === sessionId) continue
      const key = pinKey(pin)
      if (typeof key !== 'string' || !counts.has(key)) continue
      const at = pinAt(pin, 0)
      if (now - at <= this.sessionBalanceWindowMs) counts.set(key, counts.get(key) + 1)
    }
    let best = null
    let bestCount = Infinity
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]
      if (!this._eligible(aggregate, key, now, exclude, fit, aggregate.members[index])) continue
      const count = counts.get(key) ?? 0
      if (count < bestCount) { best = aggregate.members[index]; bestCount = count }
    }
    return best
  }

  /** Persist the session pin (LRU-bounded) and keep the aggregate's recent active member in sync. */
  pinSession(aggregateId, sessionId, member, now = this.now()) {
    const aggregate = this.getAggregate(aggregateId)
    if (aggregate === null || typeof sessionId !== 'string' || sessionId.length === 0 || member == null) return false
    const key = keyOf(member.provider, member.model)
    if (!aggregate.members.some(row => keyOf(row.provider, row.model) === key)) return false
    const rotation = this.state.rotation[aggregateId] ?? { active: null, updatedAt: now, bySession: {} }
    const bySession = { ...(isObject(rotation.bySession) ? rotation.bySession : {}) }
    delete bySession[sessionId]
    bySession[sessionId] = { key, at: now }
    if (Object.keys(bySession).length > SESSION_PIN_LIMIT) {
      const kept = Object.entries(bySession)
        .sort((a, b) => pinAt(b[1], 0) - pinAt(a[1], 0))
        .slice(0, SESSION_PIN_LIMIT)
      for (const keyName of Object.keys(bySession)) delete bySession[keyName]
      for (const [sid, pin] of kept.reverse()) bySession[sid] = pin
    }
    this.state.rotation[aggregateId] = {
      ...rotation, active: key, updatedAt: now, bySession,
    }
    // Even re-pinning the same key updates its recency (LRU order and the
    // balance window), so it is always a state change.
    this.markDirty()
    return true
  }

  /** Set the sticky member explicitly (used after a race or manual restore); session pins survive. */
  activate(aggregateId, member, now = this.now()) {
    const aggregate = this.getAggregate(aggregateId)
    if (aggregate === null || member === null) return false
    const key = keyOf(member.provider, member.model)
    if (!aggregate.members.some(row => keyOf(row.provider, row.model) === key)) return false
    const rotation = this.state.rotation[aggregateId] ?? { active: null, updatedAt: now, bySession: {} }
    if (rotation.active === key) return false
    this.state.rotation[aggregateId] = {
      ...rotation, active: key, updatedAt: now,
      bySession: isObject(rotation.bySession) ? rotation.bySession : {},
    }
    this.markDirty()
    return true
  }

  /** Sticky active member; an exhausted active member advances once through the ring. */
  pickCandidate(aggregate, now = this.now(), exclude = null, fit = null) {
    if (!aggregate || typeof aggregate.id !== 'string') return null
    const chosen = this.peekCandidate(aggregate, now, exclude, fit)
    if (chosen === null) return null
    const key = keyOf(chosen.provider, chosen.model)
    const rotation = this.state.rotation[aggregate.id] ?? { active: null, updatedAt: now, bySession: {} }
    if (rotation.active !== key) {
      this.state.rotation[aggregate.id] = {
        ...rotation, active: key, updatedAt: now,
        bySession: isObject(rotation.bySession) ? rotation.bySession : {},
      }
      this.markDirty()
    }
    return chosen
  }

  /**
   * Pick a session-affine candidate and, for conversation calls (default
   * `pin !== false`), record the pin before the attempt starts. If the attempt
   * fails pre-output, the next selection routes this session past the cooling
   * member and moves the pin.
   */
  pickCandidateForSession(aggregate, sessionId, now = this.now(), options = {}) {
    if (!aggregate || typeof aggregate.id !== 'string') return null
    const chosen = this.peekCandidateForSession(aggregate, sessionId, now, options)
    if (chosen === null) return null
    if (options.pin !== false) {
      if (typeof sessionId === 'string' && sessionId.length > 0) this.pinSession(aggregate.id, sessionId, chosen, now)
      else this.activate(aggregate.id, chosen, now)
    }
    return chosen
  }

  delayForKind(kind, askedMs) {
    const defaults = {
      quota: this.cooldownMs, billing: this.cooldownMs,
      rate_limit: Math.min(this.cooldownMs, this.rateLimitCooldownMs),
      risk: this.riskCooldownMs, auth: this.authCooldownMs, unavailable: this.unavailableCooldownMs,
      timeout: this.timeoutCooldownMs, transient: this.transientCooldownMs,
    }
    let delay = defaults[kind] ?? this.cooldownMs
    const asked = Number(askedMs)
    if (Number.isFinite(asked) && asked > 0) {
      // An upstream hint can lengthen a hold, never shorten the configured
      // safety floor. A terse "retry in 1s" on a quota wall must not turn a
      // 30-minute quota hold into a tight retry loop.
      delay = Math.max(delay, Math.min(Math.max(1_000, Math.ceil(asked)), MAX_HOLD_MS))
    }
    return Math.min(delay, MAX_HOLD_MS)
  }

  /**
   * Record a confirmed switching failure and advance aggregates that contain
   * this member/provider. risk/auth are provider-scoped holds (the whole
   * account is considered unavailable); other kinds hold only this member.
   * A repeated refusal extends the window; never shortens an explicit longer
   * hold or clears an open-ended manual hold.
   */
  recordFailure(provider, model, failure, info = {}) {
    const now = this.now()
    const key = keyOf(provider, model)
    const classification = info.classification ?? { kind: info.kind ?? 'quota' }
    const rawKind = classification.kind ?? info.kind ?? 'quota'
    const kind = FAILURE_KINDS.includes(rawKind) ? rawKind : 'quota'
    let delay = this.delayForKind(kind, classification.retryAfterMs)
    const asked = Number(info.providerRetryAfterMs ?? failure?.providerRetryAfterMs ?? failure?.retryAfterMs)
    if (Number.isFinite(asked) && asked > 0) {
      delay = Math.max(delay, Math.min(Math.max(1_000, Math.ceil(asked)), MAX_HOLD_MS))
    }
    delay = Math.min(delay, MAX_HOLD_MS)
    if (info.persist === false) delay = null // explicit manual hold; not exposed by the HTTP API
    // Risk-control and credential failures concern the whole upstream account,
    // even when a caller supplied only the kind without a scope.
    const scope = classification.scope === 'provider' || info.scope === 'provider' || kind === 'risk' || kind === 'auth'
      ? 'provider' : 'member'
    const norm = normalizeForStore(failure, kind)
    const target = scope === 'provider' ? this.state.providerHolds : this.state.quotas
    const targetKey = scope === 'provider' ? provider : key
    const existing = target[targetKey]
    const proposedUntil = delay === null ? null : now + delay
    let nextUntil = proposedUntil
    let keepExisting = false
    if (existing !== undefined) {
      if (existing.until === null) { nextUntil = null; keepExisting = true }
      else if (proposedUntil !== null && existing.until > proposedUntil) { nextUntil = existing.until; keepExisting = true }
    }
    if (keepExisting) {
      // Keep the longer (or open-ended) hold's metadata; a shorter duplicate
      // report must not hide why the account was held longest.
      if (existing.scope !== undefined) existing.scope = scope
      this.advanceAfter(provider, model, now)
      this.markDirty()
      return structuredClone(existing)
    }
    const entry = {
      kind,
      since: now, until: nextUntil,
      code: norm.code, ...(norm.status === undefined ? {} : { status: norm.status }),
      message: sanitizeMessage(norm.message ?? (kind === 'quota' ? 'quota exhausted' : 'provider failure')),
      scope,
    }
    target[targetKey] = entry
    this.advanceAfter(provider, model, now)
    this.markDirty()
    return structuredClone(entry)
  }

  /**
   * Move any aggregate whose active member is affected by the new hold to its
   * next usable member. An aggregate may not even contain the failed member
   * (provider-wide holds affect sibling models), so scan members by provider.
   */
  advanceAfter(provider, model, now = this.now()) {
    const failedKey = keyOf(provider, model)
    for (const aggregate of this.state.aggregates) {
      const keys = aggregate.members.map(member => keyOf(member.provider, member.model))
      const affected = keys.includes(failedKey) || aggregate.members.some(member => member.provider === provider)
      if (!affected) continue
      const rotation = this.state.rotation[aggregate.id] ?? { active: null, updatedAt: now, bySession: {} }
      const active = rotation.active
      const activeIndex = typeof active === 'string' ? keys.indexOf(active) : -1
      // Another in-flight call may already have moved to a usable member. Keep that newer choice.
      if (activeIndex >= 0 && active !== failedKey && this.keyAvailable(active, now)) continue
      let next = null
      if (activeIndex >= 0) {
        for (let offset = 1; offset <= keys.length; offset++) {
          const index = (activeIndex + offset) % keys.length
          if (this.keyAvailable(keys[index], now)) { next = keys[index]; break }
        }
      } else {
        for (const key of keys) {
          if (this.keyAvailable(key, now)) { next = key; break }
        }
      }
      this.state.rotation[aggregate.id] = {
        ...rotation, active: next, updatedAt: now,
        bySession: isObject(rotation.bySession) ? rotation.bySession : {},
      }
    }
  }

  /** Clear an expired/confirmed hold only when this successful attempt began after it was recorded. */
  recordSuccess(provider, model, startedAt) {
    const key = keyOf(provider, model)
    let changed = false
    const quota = this.state.quotas[key]
    if (quota && !(quota.since > startedAt)) { delete this.state.quotas[key]; changed = true }
    const providerHold = this.state.providerHolds[provider]
    if (providerHold && !(providerHold.since > startedAt)) { delete this.state.providerHolds[provider]; changed = true }
    if (changed) this.markDirty()
    return changed
  }

  /** Remember the real member that most recently produced output for this aggregate. */
  recordUsed(aggregateId, member, now = this.now()) {
    if (typeof aggregateId !== 'string' || !isObject(member)) return false
    if (typeof member.provider !== 'string' || typeof member.model !== 'string') return false
    if (!this.state.lastUsed || typeof this.state.lastUsed !== 'object') this.state.lastUsed = {}
    this.state.lastUsed[aggregateId] = {
      provider: member.provider, model: member.model,
      efforts: normalizeEfforts(member),
      at: now,
    }
    this.markDirty()
    return true
  }

  lastUsedOf(aggregateId) {
    const value = this.state.lastUsed?.[aggregateId]
    return isObject(value) ? structuredClone(value) : null
  }

  /** Manually restore a member. Selecting the aggregate under repair makes it active there. */
  resetMember(provider, model, aggregateId = null) {
    const key = keyOf(provider, model)
    const now = this.now()
    let changed = false
    if (Object.hasOwn(this.state.quotas, key)) { delete this.state.quotas[key]; changed = true }
    // A manual restore is also an operator override of an account/provider hold.
    if (Object.hasOwn(this.state.providerHolds, provider)) { delete this.state.providerHolds[provider]; changed = true }
    for (const aggregate of this.state.aggregates) {
      const contains = aggregate.members.some(member => keyOf(member.provider, member.model) === key)
      if (!contains || (aggregateId !== null && aggregate.id !== aggregateId)) continue
      const rotation = this.state.rotation[aggregate.id] ?? { active: null, updatedAt: now, bySession: {} }
      if (rotation.active !== key) {
        this.state.rotation[aggregate.id] = {
          ...rotation, active: key, updatedAt: now,
          bySession: isObject(rotation.bySession) ? rotation.bySession : {},
        }
        changed = true
      }
    }
    if (changed) this.markDirty()
    return changed
  }

  /** Explicit "start from scratch": clear this pool's cursor, its member/provider holds and session pins. */
  resetAggregate(id) {
    const aggregate = this.getAggregate(id)
    if (!aggregate) throw fuseError('NOT_FOUND', '找不到这个聚合模型。')
    const now = this.now()
    for (const member of aggregate.members) {
      delete this.state.quotas[keyOf(member.provider, member.model)]
      delete this.state.providerHolds[member.provider]
    }
    this.state.rotation[id] = { active: null, updatedAt: now, bySession: {} }
    if (this.state.lastUsed) delete this.state.lastUsed[id]
    this.markDirty()
    return true
  }

  quotaOf(provider, model) {
    const quota = this.state.quotas[keyOf(provider, model)]
    return quota ? structuredClone(quota) : null
  }

  snapshot() { return structuredClone(this.state) }
}

function positive(value, fallback, max) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), max) : fallback
}

function fuseError(code, message) {
  return Object.assign(new Error(message), { code })
}

function normalizeForStore(failure, kind = 'quota') {
  const fallbackCode = kind === 'quota' ? 'QUOTA' : String(kind).toUpperCase()
  if (!isObject(failure)) return { message: String(failure ?? 'provider failure'), code: fallbackCode }
  const n = Number(failure.status ?? failure.statusCode)
  return {
    message: sanitizeMessage(failure.message ?? failure.error?.message ?? 'provider failure'),
    code: typeof failure.code === 'string' && failure.code ? failure.code.slice(0, 80) : fallbackCode,
    ...(Number.isInteger(n) ? { status: n } : {}),
  }
}

function uniqueAggregateId(name, taken) {
  let slug = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30)
  if (!slug) slug = 'pool'
  let candidate = slug
  for (let n = 2; taken.has(candidate); n++) candidate = `${slug}-${n}`
  return candidate
}

function emptyState() {
  return {
    version: STATE_VERSION, revision: 0, hidden: [], aggregates: [],
    rotation: {}, quotas: {}, providerHolds: {}, memberEfforts: [], lastUsed: {},
  }
}

function isExpiredHold(hold, now) {
  return hold !== null && typeof hold === 'object' && typeof hold.until === 'number' && hold.until <= now
}

function normalizeHold(raw, scope, fallbackNow = Date.now()) {
  if (!isObject(raw)) return null
  const kind = FAILURE_KINDS.includes(raw.kind) ? raw.kind : 'quota'
  const since = Number.isFinite(raw.since) ? raw.since : fallbackNow
  const until = raw.until === null ? null : Number.isFinite(raw.until) ? raw.until : since
  return {
    kind, since, until,
    code: clean(raw.code, 80) || (kind === 'quota' ? 'QUOTA' : kind.toUpperCase()),
    ...(Number.isInteger(raw.status) ? { status: raw.status } : {}),
    message: sanitizeMessage(raw.message ?? (kind === 'quota' ? 'quota exhausted' : 'provider failure')),
    scope,
  }
}

/** Treat disk and HTTP request data as untrusted. Unknown versions fail closed to a clean state. */
function normalizeState(raw, ownerProviders, fallbackNow) {
  if (!isObject(raw) || raw.version !== STATE_VERSION) return emptyState()
  const state = emptyState()
  state.revision = Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0
  state.hidden = Array.isArray(raw.hidden)
    ? [...new Set(raw.hidden.filter(key => typeof key === 'string' && parseKey(key) !== null && !ownerProviders.has(parseKey(key).provider)))]
    : []
  const ids = new Set()
  for (const row of Array.isArray(raw.aggregates) ? raw.aggregates : []) {
    if (!isObject(row) || typeof row.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(row.id) || ids.has(row.id)) continue
    if (state.aggregates.length >= MAX_AGGREGATES) break
    const name = clean(row.name, 64)
    if (!name || !Array.isArray(row.members)) continue
    const seen = new Set()
    const members = []
    for (const item of row.members) {
      if (!isObject(item) || typeof item.provider !== 'string' || typeof item.model !== 'string') continue
      const provider = clean(item.provider, 160)
      const model = clean(item.model, 300)
      const key = keyOf(provider, model)
      if (!provider || !model || ownerProviders.has(provider) || seen.has(key) || members.length >= MAX_MEMBERS) continue
      seen.add(key)
      members.push({ provider, model, efforts: normalizeEfforts(item) })
    }
    if (members.length === 0) continue
    ids.add(row.id)
    const createdAt = Number.isFinite(row.createdAt) ? row.createdAt : fallbackNow
    state.aggregates.push({
      id: row.id, name, description: clean(row.description, 280), members, enabled: row.enabled !== false,
      createdAt, updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt,
    })
    const valid = key => members.some(member => keyOf(member.provider, member.model) === key)
    const rawRot = isObject(raw.rotation?.[row.id]) ? raw.rotation[row.id] : {}
    const rawBySession = isObject(rawRot.bySession) ? rawRot.bySession : {}
    const pins = []
    for (const [sid, pin] of Object.entries(rawBySession)) {
      const key = pinKey(pin)
      if (typeof key !== 'string' || !valid(key) || sid.length === 0) continue
      pins.push([sid, { key, at: pinAt(pin, Number.isFinite(rawRot.updatedAt) ? rawRot.updatedAt : createdAt) }])
    }
    pins.sort((a, b) => b[1].at - a[1].at)
    const bySession = {}
    for (const [sid, pin] of pins.slice(0, SESSION_PIN_LIMIT)) bySession[sid] = pin
    state.rotation[row.id] = {
      active: typeof rawRot.active === 'string' && valid(rawRot.active) ? rawRot.active : null,
      updatedAt: Number.isFinite(rawRot.updatedAt) ? rawRot.updatedAt : createdAt,
      bySession,
    }
  }
  for (const [key, quota] of Object.entries(isObject(raw.quotas) ? raw.quotas : {})) {
    if (!parseKey(key) || !isObject(quota)) continue
    const entry = normalizeHold(quota, 'member', fallbackNow)
    if (entry !== null && !isExpiredHold(entry, fallbackNow)) state.quotas[key] = entry
  }
  for (const [provider, hold] of Object.entries(isObject(raw.providerHolds) ? raw.providerHolds : {})) {
    if (typeof provider !== 'string' || provider.length === 0 || provider.length > 160) continue
    const entry = normalizeHold(hold, 'provider', fallbackNow)
    if (entry !== null && !isExpiredHold(entry, fallbackNow)) state.providerHolds[provider] = entry
  }
  for (const [id, used] of Object.entries(isObject(raw.lastUsed) ? raw.lastUsed : {})) {
    if (!state.aggregates.some(row => row.id === id) || !isObject(used)) continue
    if (typeof used.provider !== 'string' || typeof used.model !== 'string') continue
    state.lastUsed[id] = {
      provider: clean(used.provider, 160), model: clean(used.model, 300),
      effort: clean(used.effort, 64) || null,
      efforts: normalizeEfforts(used),
      at: Number.isFinite(used.at) ? used.at : fallbackNow,
    }
  }
  const known = new Set(state.aggregates.flatMap(row => row.members.map(member => keyOf(member.provider, member.model))))
  const effortRows = []
  for (const item of Array.isArray(raw.memberEfforts) ? raw.memberEfforts : []) {
    if (!isObject(item)) continue
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
    const key = typeof item.key === 'string' ? item.key : ''
    const effort = clean(item.effort, 64)
    const at = Number.isFinite(item.at) ? item.at : fallbackNow
    if (!sessionId || sessionId.length > 256 || sessionId.trim().length === 0 || !known.has(key) || !effort) continue
    effortRows.push({ sessionId, key, effort, at })
  }
  effortRows.sort((a, b) => b.at - a.at)
  const seenEfforts = new Set()
  const sessions = new Map()
  const allowed = new Set()
  for (const item of effortRows) {
    if (!allowed.has(item.sessionId)) {
      if (allowed.size >= SESSION_PIN_LIMIT) continue
      allowed.add(item.sessionId)
    }
    const dedupe = `${item.sessionId}\u001e${item.key}`
    if (seenEfforts.has(dedupe)) continue
    const count = sessions.get(item.sessionId) ?? 0
    if (count >= MAX_EFFORTS_PER_SESSION) continue
    seenEfforts.add(dedupe)
    sessions.set(item.sessionId, count + 1)
    state.memberEfforts.push(item)
  }
  return state
}

export { fuseError, uniqueAggregateId }
