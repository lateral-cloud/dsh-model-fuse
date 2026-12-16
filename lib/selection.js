/**
 * In-process record of which member a fused request actually used.
 *
 * The session log records one assistant message per step under the aggregate's
 * identity, because the aggregate is the route the agent selected. That durable
 * log is left untouched; this record is only a derived hint used to name the
 * member in a continuation prompt and the settings page. It is keyed by the
 * aggregate and the token usage the durable message carries, which is stable
 * across a restart and requires no extra Session event type.
 */

export class SelectionLedger {
  constructor({ capacity = 256 } = {}) {
    this.capacity = Math.max(16, Math.min(4096, capacity))
    this.entries = new Map()
  }

  static signature(usage) {
    if (usage === undefined || usage === null || typeof usage !== 'object') return null
    const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
    if (!fields.some(field => Number.isFinite(usage[field]))) return null
    return JSON.stringify(fields.map(field => Number.isFinite(usage[field]) ? usage[field] : null))
  }

  record(aggregateId, signature, member) {
    if (signature === null) return
    // Refresh this aggregate's LRU position, then bound both levels.
    const bucket = this.entries.has(aggregateId) ? this.entries.get(aggregateId) : new Map()
    this.entries.delete(aggregateId)
    this.entries.set(aggregateId, bucket)
    const existing = bucket.get(signature)
    bucket.delete(signature)
    if (existing?.ambiguous === true || (existing !== undefined && (existing.provider !== member.provider || existing.model !== member.model))) {
      // Two different routes produced the same usage counters. A later lookup
      // by usage alone cannot tell which message this was, so answer unknown
      // instead of overwriting and confidently naming the wrong member.
      bucket.set(signature, { ambiguous: true, at: Date.now() })
    } else {
      bucket.set(signature, { provider: member.provider, model: member.model, at: Date.now() })
    }
    while (bucket.size > 64) {
      const oldest = bucket.keys().next().value
      if (oldest === undefined) break
      bucket.delete(oldest)
    }
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  /** `usage` is the durable message's usage; absent usage answers unknown (never a wrong member). */
  lookup(aggregateId, usage) {
    const signature = SelectionLedger.signature(usage)
    if (signature === null) return null
    const entry = this.entries.get(aggregateId)?.get(signature)
    if (entry === undefined || entry.ambiguous === true) return null
    return entry
  }

  clear() { this.entries.clear() }
}
