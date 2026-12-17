import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PROVIDER_ID, keyOf, parseKey, classifyQuotaFailure, classifyFailure, parseRecoveryAfterMs,
  commitsAnswer, DEFAULT_COOLDOWN_MS, DEFAULT_RATE_COOLDOWN_MS, DEFAULT_RISK_COOLDOWN_MS, DEFAULT_AUTH_COOLDOWN_MS,
  DEFAULT_UNAVAILABLE_COOLDOWN_MS, DEFAULT_TIMEOUT_COOLDOWN_MS, DEFAULT_TRANSIENT_COOLDOWN_MS,
} from '../lib/protocol.js'
import { estimateRequestTokens, estimateTextTokens, fitsWindow, projectedPromptTokens } from '../lib/context.js'
import { FuseStore } from '../lib/store.js'
import { FuseLlmAdapter } from '../lib/adapter.js'
import { Continuations } from '../lib/continuation.js'
import { presentCatalog } from '../lib/catalog.js'
import { SelectionLedger } from '../lib/selection.js'
import { fakeModelId, resolveFakeRoute } from '../lib/fakes.js'

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuse-store-'))
  t.after(async () => {
    try { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 24, retryDelay: 50 }) }
    catch (error) { if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error?.code)) throw error }
  })
  return path.join(dir, 'state.json')
}

function harness(t, {
  now = () => Date.now(), members = [['fake', 'a'], ['fake', 'b']], handlers = {}, file,
  windows = {}, images = {}, defaultWindow = 256000, infos = null, storeOptions = {},
  timeouts = undefined, contextSafetyRatio = undefined, contextPressureOf = undefined,
} = {}) {
  const clock = { now }
  const store = new FuseStore({ file, now: () => clock.now(), logger: { warn() {}, info() {} }, ...storeOptions })
  store.saveAggregate({ id: 'primary', name: '主力', members: members.map(([provider, model]) => ({ provider, model })) })
  const calls = []
  const llm = {
    stream(options) {
      calls.push({ provider: options.provider, model: options.model, messages: options.messages, reasoningEffort: options.reasoningEffort })
      return (async function* () {
        let chunks = typeof handlers[options.model] === 'function' ? handlers[options.model](options) : handlers[options.model] ?? []
        if (chunks && typeof chunks.then === 'function') chunks = await chunks
        for await (const chunk of chunks) {
          if (chunk instanceof Error) throw chunk
          yield chunk
        }
      })()
    },
    imageRequestPricing: () => undefined,
    imageRequestTarget: () => { throw new Error('not used') },
  }
  const logger = { warn() {}, info() {}, error() {} }
  const resolveModelInfo = async (provider, model) => {
    const key = `${provider}/${model}`
    const window = windows[key] ?? windows[model] ?? (model === 'small' ? 128000 : defaultWindow)
    const modalities = images[key] ?? images[model] ?? (provider === 'vision' || model === 'v' ? ['text', 'image'] : ['text'])
    return {
      provider, id: model, name: model,
      context: { contextWindow: window },
      defaultMaxTokens: Math.min(4096, Math.max(64, Math.floor(window / 8))),
      inputModalities: modalities,
      ...(typeof infos === 'function' ? infos(provider, model) ?? {} : {}),
    }
  }
  const adapter = new FuseLlmAdapter({
    store, llm, logger,
    resolveModelInfo,
    ...(timeouts === undefined ? {} : { timeouts }),
    ...(contextSafetyRatio === undefined ? {} : { contextSafetyRatio }),
    ...(contextPressureOf === undefined ? {} : { contextPressureOf }),
  })
  return { store, adapter, clock, calls, logger, llm }
}

async function collect(adapter, options) {
  const chunks = []
  for await (const chunk of adapter.stream('primary', options)) chunks.push(chunk)
  return chunks
}

async function collectModel(adapter, model, options) {
  const chunks = []
  for await (const chunk of adapter.stream(model, options)) chunks.push(chunk)
  return chunks
}

test('route keys round-trip and existing persisted formats normalize', () => {
  for (const [provider, model] of [['a/b', 'm/n'], ['x\u001fy', 'z\u001d'], ['p', '']]) {
    assert.deepEqual(parseKey(keyOf(provider, model)), { provider, model })
  }
  assert.equal(parseKey('garbage'), null)
  assert.equal(parseKey(null), null)
})

test('classifies quota walls without confusing context, malformed requests, credentials or transport', () => {
  assert.equal(classifyQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: 'too many requests' }).kind, 'rate_limit')
  assert.equal(classifyQuotaFailure({ code: 'QUOTA_EXHAUSTED', status: 429, message: 'gateway closed' }).kind, 'quota')
  assert.equal(classifyQuotaFailure({ status: 402, message: 'payment required' }).kind, 'billing')
  assert.equal(classifyQuotaFailure({ status: 429, message: 'Quota exceeded for metric: free_tier_requests, limit: 0' }).kind, 'quota')
  assert.equal(classifyQuotaFailure({ status: 429, message: '今日免费额度已用完，请明天再来' }).kind, 'quota')
  assert.equal(classifyQuotaFailure({ status: 429, code: 'RATE_LIMIT', message: 'Requests per day limit reached' }).kind, 'quota')
  assert.equal(classifyQuotaFailure({ status: 400, message: 'maximum context length exceeded' }), null)
  assert.equal(classifyQuotaFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'quota limit reached' }), null)
  assert.equal(classifyQuotaFailure({ status: 401, message: 'invalid api key' }), null)
  assert.equal(classifyQuotaFailure({ status: 400, message: 'invalid request: max_tokens too large' }), null)
  assert.equal(classifyQuotaFailure({ code: 'TIMEOUT', message: 'timed out' }), null)
  assert.equal(classifyQuotaFailure({ code: 'ABORTED', message: 'cancelled' }), null)
  assert.equal(classifyQuotaFailure({ name: 'AbortError', status: 429 }), null)
  assert.equal(classifyQuotaFailure({ code: 'INVALID_CREDENTIAL', status: 429, message: 'insufficient balance' }), null)
})

test('commits only on visible answer text or a complete tool call', () => {
  assert.equal(commitsAnswer({ type: 'text-delta', text: '  ' }), false)
  assert.equal(commitsAnswer({ type: 'text-delta', text: 'Hi' }), true)
  assert.equal(commitsAnswer({ type: 'reasoning-delta', text: 'thinking' }), false)
  assert.equal(commitsAnswer({ type: 'tool-call-delta', id: '1', argumentsDelta: '{' }), false)
  assert.equal(commitsAnswer({ type: 'block-end', block: { type: 'tool-call', id: '1', name: 'x', arguments: '{}' } }), true)
})

test('store persists sticky selection, holds and manual reset', async t => {
  const file = tempFile(t)
  let now = 1_800_000_000_000
  const store = new FuseStore({ file, now: () => now, logger: { warn() {} } })
  const saved = store.saveAggregate({ name: '主力', members: [{ provider: 'fake', model: 'a' }, { provider: 'fake', model: 'b' }, { provider: 'fake', model: 'a' }] })
  assert.match(saved.id, /^[a-z0-9][a-z0-9-]*$/)
  assert.equal(saved.members.length, 2)
  assert.equal(store.pickCandidate(saved).model, 'a')
  assert.equal(store.pickCandidate(saved).model, 'a')
  assert.equal(store.recordFailure('fake', 'a', { code: 'QUOTA_EXHAUSTED', message: 'credits used' }, { classification: { kind: 'quota' } }).until, now + DEFAULT_COOLDOWN_MS)
  assert.equal(store.pickCandidate(saved).model, 'b')
  assert.equal(store.peekCandidate(saved).model, 'b')
  await store.flush()
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(raw.quotas[keyOf('fake', 'a')].kind, 'quota')
  const reloaded = new FuseStore({ file, now: () => now + 1000, logger: { warn() {} } })
  assert.equal(reloaded.pickCandidate(reloaded.getAggregate(saved.id)).model, 'b')
  now += DEFAULT_COOLDOWN_MS + 1
  assert.equal(reloaded.peekCandidate(reloaded.getAggregate(saved.id)).model, 'b')
  assert.equal(reloaded.memberAvailable('fake', 'a', now), true)
  reloaded.recordFailure('fake', 'b', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  assert.equal(reloaded.peekCandidate(reloaded.getAggregate(saved.id)).model, 'a')
  reloaded.resetAggregate(saved.id)
  assert.deepEqual(reloaded.snapshot().quotas, {})
  assert.equal(reloaded.peekCandidate(reloaded.getAggregate(saved.id)).model, 'a')
  assert.equal(reloaded.isHidden('fake', 'a'), true === false)
})

test('store validates input, isolates reserved providers, and handles corrupt files', t => {
  const file = tempFile(t)
  let warnings = 0
  const store = new FuseStore({ file, logger: { warn() { warnings++ } } })
  assert.throws(() => store.saveAggregate({ name: '', members: [] }), { code: 'NAME_REQUIRED' })
  assert.throws(() => store.saveAggregate({ name: 'x', members: [] }), { code: 'MEMBERS_REQUIRED' })
  assert.throws(() => store.saveAggregate({ name: 'x', members: [{ provider: PROVIDER_ID, model: 'p' }] }), { code: 'NESTED_AGGREGATE' })
  assert.throws(() => store.saveAggregate({ name: 'x', members: [{ provider: 'a', model: '' }] }), { code: 'INVALID_MEMBER' })
  assert.throws(() => store.setHiddenMany(PROVIDER_ID, ['p'], true), { code: 'RESERVED_PROVIDER' })
  assert.equal(store.setHiddenMany('our-free-model', ['m1', 'm2'], true), true)
  assert.equal(store.setHiddenMany('our-free-model', ['m1', 'm2'], true), false)
  assert.equal(store.isHidden('our-free-model', 'm1'), true)
  store.saveAggregate({ name: 'A', members: [{ provider: 'our-free-model', model: 'm1' }] })
  assert.throws(() => store.resetAggregate('missing'), { code: 'NOT_FOUND' })
  fs.writeFileSync(file, '{broken')
  new FuseStore({ file, logger: { warn() { warnings++ } } })
  assert.equal(warnings, 1)
})

test('classifies risk control, credentials, local prerequisites, timeouts and transient failures', () => {
  const now = Date.UTC(2026, 11, 16, 0, 0, 0)
  const riskText = 'lobsterai: 账号被上游风控暂时停用，预计 2026/12/17 12:18:28 恢复；请避免连续重试。账号暂时无法使用相关服务，预计于 2026-12-17 12:18:28 (UTC+08:00) 恢复。请通过有道龙虾官方客户端或官网使用服务，勿通过第三方反向代理或插件转接、共享本账号的服务额度。再次出现异常使用可能导致永久停用。'
  const expectedDelay = Date.UTC(2026, 11, 17, 4, 18, 28) - now
  assert.equal(parseRecoveryAfterMs(riskText, now), expectedDelay)
  const risk = classifyFailure({ code: 'PERMISSION', message: riskText }, now)
  assert.equal(risk.kind, 'risk')
  assert.equal(risk.scope, 'provider')
  assert.equal(risk.retryAfterMs, expectedDelay)

  const auth = classifyFailure({ code: 'UNKNOWN', message: '未配置凭据，请先登录' }, now)
  assert.equal(auth.kind, 'auth')
  assert.equal(auth.scope, 'provider')
  assert.equal(classifyFailure({ status: 401, message: 'invalid api key' }, now).kind, 'auth')
  assert.equal(classifyFailure({ code: 'PERMISSION_DENIED', message: 'permission denied' }, now).kind, 'auth')
  // A quota wall delivered as HTTP 403 stays member-scoped; a plain 403 is auth.
  const forbiddenQuota = classifyFailure({ status: 403, message: 'quota exceeded for this model' }, now)
  assert.equal(forbiddenQuota.kind, 'quota')
  assert.equal(forbiddenQuota.scope, 'member')
  assert.equal(classifyFailure({ status: 403, message: 'forbidden: permission denied' }, now).kind, 'auth')

  const bunText = 'OpenCode 免费车道推理需要本机 Bun：请安装 Bun（https://bun.sh 或 npm i -g bun）后重试，或把 Bun 可执行文件路径写入 OUR_FREE_MODEL_BUN 环境变量。安装 Bun 后上游仍可能以 403 地区限制或 429 免费额度拒绝；这属于另一层状态。 / Install Bun or set OUR_FREE_MODEL_BUN to its executable path (OUR_FREE_MODEL_FREE_TRANSPORT=node restores the legacy transport). Installing Bun may not be sufficient: the upstream can still return a 403 region refusal or a 429 free-quota refusal.'
  const bun = classifyFailure({ code: 'TRANSPORT', message: bunText }, now)
  assert.equal(bun.kind, 'unavailable')
  assert.equal(bun.scope, 'member')

  assert.equal(classifyFailure({ code: 'TIMEOUT', message: 'timed out' }, now).kind, 'timeout')
  assert.equal(classifyFailure({ code: 'ETIMEDOUT', message: 'socket timed out' }, now).kind, 'timeout')
  assert.equal(classifyFailure({ code: 'ABORTED', message: 'upstream watchdog cancelled' }, now), null)
  assert.equal(classifyFailure({ code: 'TRANSPORT', message: 'connection reset by peer' }, now).kind, 'transient')
  assert.equal(classifyFailure({ code: 'EMPTY_RESPONSE', message: 'empty stream' }, now).kind, 'transient')
  assert.equal(classifyFailure({ status: 503, message: 'Service Unavailable' }, now).kind, 'transient')
  assert.equal(classifyFailure({ code: 'MODEL_FUSE_UPSTREAM_ERROR', message: 'upstream connection reset' }, now).kind, 'transient')

  const context = classifyFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context too long' }, now)
  assert.equal(context.kind, 'context')
  assert.equal(context.scope, 'none')
  assert.equal(classifyFailure({ code: 'INVALID_REQUEST', status: 400, message: 'invalid request: max_tokens too large' }, now), null)
  assert.equal(classifyFailure({ status: 429, message: '今日免费额度已用完' }, now).kind, 'quota')
  assert.equal(classifyFailure({ status: 429, message: '今日免费额度已用完' }, now).scope, 'member')
})

test('store applies per-kind cooldowns, provider-wide holds and explicit recovery windows', () => {
  let now = 1_800_000_000_000
  const store = new FuseStore({ now: () => now, logger: { warn() {}, info() {} } })
  store.saveAggregate({ id: 'primary', name: '主力', members: [{ provider: 'p', model: 'a' }, { provider: 'p', model: 'c' }, { provider: 'q', model: 'b' }] })

  const risk = store.recordFailure('p', 'a', { code: 'PERMISSION', message: '风控' }, { classification: { kind: 'risk', scope: 'provider', retryAfterMs: 2 * 3600_000 } })
  assert.equal(risk.kind, 'risk')
  assert.equal(risk.scope, 'provider')
  assert.equal(risk.until, now + 2 * 3600_000)
  assert.equal(store.memberAvailable('p', 'a', now), false)
  assert.equal(store.memberAvailable('p', 'c', now), false)
  assert.equal(store.memberAvailable('q', 'b', now), true)
  assert.equal(store.providerHoldOf('p').kind, 'risk')
  assert.equal(store.quotaOf('p', 'c'), null)
  now += 2 * 3600_000 + 1
  assert.equal(store.memberAvailable('p', 'a', now), true)
  assert.equal(store.memberAvailable('p', 'c', now), true)

  const timed = store.recordFailure('q', 'b', { code: 'TIMEOUT', message: 'timed out' }, { classification: { kind: 'timeout' } })
  assert.equal(timed.kind, 'timeout')
  assert.equal(timed.scope, 'member')
  assert.equal(timed.until, now + DEFAULT_TIMEOUT_COOLDOWN_MS)
  assert.equal(store.memberAvailable('q', 'b', now), false)
  assert.equal(store.memberAvailable('q', 'b', now + DEFAULT_TIMEOUT_COOLDOWN_MS + 1), true)
  // A success only clears a hold that was recorded after the attempt started.
  assert.equal(store.recordSuccess('q', 'b', timed.since - 10), false)
  assert.equal(store.memberAvailable('q', 'b', now), false)
  assert.equal(store.recordSuccess('q', 'b', timed.since), true)
  assert.equal(store.quotaOf('q', 'b'), null)

  // Defaults per kind, used when the provider gave no explicit window.
  store.recordFailure('q', 'b', { code: 'TRANSIENT' }, { classification: { kind: 'transient' } })
  assert.equal(store.quotaOf('q', 'b').until, now + DEFAULT_TRANSIENT_COOLDOWN_MS)
  store.recordFailure('q', 'b', { code: 'EMPTY_RESPONSE' }, { classification: { kind: 'unavailable' } })
  assert.equal(store.quotaOf('q', 'b').kind, 'unavailable')
  assert.equal(store.quotaOf('q', 'b').until, now + DEFAULT_UNAVAILABLE_COOLDOWN_MS)

  // Provider hold cleared by a success on a sibling model only when the attempt began after the hold.
  const hold = store.recordFailure('p', 'a', { code: 'PERMISSION' }, { classification: { kind: 'risk' } })
  assert.equal(hold.until, now + DEFAULT_RISK_COOLDOWN_MS)
  assert.equal(store.recordSuccess('p', 'c', hold.since - 10), false)
  assert.ok(store.providerHoldOf('p'))
  assert.equal(store.recordSuccess('p', 'c', hold.since), true)
  assert.equal(store.providerHoldOf('p'), null)

  // Manual member reset overrides an account-wide hold and selects that member.
  store.recordFailure('p', 'a', { code: 'PERMISSION' }, { classification: { kind: 'risk' } })
  assert.equal(store.memberAvailable('p', 'c', now), false)
  assert.equal(store.resetMember('p', 'c', 'primary'), true)
  assert.equal(store.providerHoldOf('p'), null)
  assert.equal(store.memberAvailable('p', 'c', now), true)
  assert.equal(store.pickCandidate(store.getAggregate('primary'), now).model, 'c')

  // Credentials hold the whole provider for the longer default.
  const auth = store.recordFailure('q', 'b', { code: 'UNKNOWN', message: '未配置凭据，请先登录' }, { classification: { kind: 'auth', scope: 'provider' } })
  assert.equal(auth.until, now + DEFAULT_AUTH_COOLDOWN_MS)
  assert.equal(store.providerHoldOf('q').kind, 'auth')
})

test('session affinity sticks one conversation to one healthy member while new sessions spread', () => {
  let now = 1_800_000_000_000
  const store = new FuseStore({ now: () => now, logger: { warn() {}, info() {} } })
  const aggregate = store.saveAggregate({ id: 'primary', name: '主力', members: [{ provider: 'fake', model: 'a' }, { provider: 'fake', model: 'b' }, { provider: 'fake', model: 'c' }] })
  const pick = sid => store.pickCandidateForSession(aggregate, sid, now).model
  assert.equal(pick('s1'), 'a')
  assert.equal(pick('s1'), 'a')
  assert.equal(pick('s2'), 'b')
  assert.equal(pick('s3'), 'c')
  assert.equal(pick('s4'), 'a')
  assert.equal(pick('s5'), 'b')
  assert.equal(pick('s6'), 'c')
  assert.equal(store.pickCandidate(aggregate, now).model, 'c') // recent active pointer follows the latest pin

  // Once a session's pinned member is ineligible for the request, the pin moves
  // to the least-pinned other member rather than retrying the failed one.
  assert.equal(pick('s1'), 'a')
  store.recordFailure('fake', 'a', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  const moved = store.pickCandidateForSession(aggregate, 's1', now, { exclude: new Set([keyOf('fake', 'a')]) })
  assert.equal(moved.model, 'b')
  assert.equal(store.snapshot().rotation.primary.bySession.s1.key, keyOf('fake', 'b'))
  assert.equal(store.snapshot().rotation.primary.bySession.s2.key, keyOf('fake', 'b'))

  // Old idle pins leave the balance window: after the window a new session
  // starts from configured order again instead of forever chasing old pins.
  now += 121 * 60_000
  // Excluding a isolates the spread choice: stale pins pick b (configured
  // order), while fresh pins would pick c (fewer active pins than b).
  const afterWindow = store.pickCandidateForSession(aggregate, 'fresh', now, { exclude: new Set([keyOf('fake', 'a')]) })
  assert.equal(afterWindow.model, 'b')
  assert.equal(store.pickCandidateForSession(aggregate, 'fresh2', now).model, 'a')

  // The pure order-based mode keeps the old single sticky cursor for every session.
  const ordered = new FuseStore({ spreadSessions: false, logger: { warn() {}, info() {} } })
  const agg2 = ordered.saveAggregate({ id: 'primary', name: '主力', members: [{ provider: 'fake', model: 'a' }, { provider: 'fake', model: 'b' }] })
  assert.equal(ordered.pickCandidateForSession(agg2, 'one').model, 'a')
  assert.equal(ordered.pickCandidateForSession(agg2, 'two').model, 'a')
  ordered.recordFailure('fake', 'a', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  assert.equal(ordered.pickCandidateForSession(agg2, 'three').model, 'b')

  // Reordering the pool is an explicit reset of session affinity.
  store.saveAggregate({ id: 'primary', name: '主力', members: [{ provider: 'fake', model: 'c' }, { provider: 'fake', model: 'a' }, { provider: 'fake', model: 'b' }] })
  assert.deepEqual(store.snapshot().rotation.primary.bySession, {})
  assert.equal(store.pickCandidateForSession(store.getAggregate('primary'), 'any', now).model, 'c')
})

test('transparent failover holds reasoning, records only the answering member, and sticks on next turn', async t => {
  const { store, adapter, calls } = harness(t, {
    handlers: {
      a: [{ type: 'reasoning-delta', text: 'secret first attempt' }, { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'rate limit' } } }],
      b: [{ type: 'text-delta', text: 'hello' }, { type: 'block-end', block: { type: 'text', text: 'hello' } }, { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const chunks = await collect(adapter, { messages: [], sessionId: 's1' })
  assert.deepEqual(calls.map(c => c.model), ['a', 'b'])
  assert.equal(chunks.some(c => c.type === 'reasoning-delta'), false)
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'hello')
  assert.equal(chunks.filter(c => c.type === 'usage').length, 1)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(store.memberAvailable('fake', 'a'), false)
  assert.equal(store.snapshot().rotation.primary.active, keyOf('fake', 'b'))
  const next = await collect(adapter, { messages: [], sessionId: 's2' })
  assert.deepEqual(calls.map(c => c.model), ['a', 'b', 'b'])
  assert.equal(next.at(-1).reason.kind, 'stop')
})

test('all exhausted returns a typed visible error and never loops', async t => {
  const { adapter, calls } = harness(t, {
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'credits used' } } }],
      b: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'credits used' } } }],
    },
  })
  const chunks = await collect(adapter, { messages: [] })
  assert.deepEqual(calls.map(c => c.model), ['a', 'b'])
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].reason.kind, 'error')
  assert.equal(chunks[0].reason.failure.code, 'MODEL_FUSE_EXHAUSTED')
  const again = await collect(adapter, { messages: [] })
  assert.equal(calls.length, 2)
  assert.equal(again[0].reason.failure.code, 'MODEL_FUSE_EXHAUSTED')
})

test('context overflow tries the remaining fitting members without cooling them', async t => {
  const { adapter, store, calls } = harness(t, {
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'context too long' } } }],
      b: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'context too long' } } }],
    },
  })
  const chunks = await collect(adapter, { messages: [] })
  assert.deepEqual(calls.map(c => c.model), ['a', 'b'])
  assert.equal(chunks.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(chunks.at(-1).reason.failure.message, /上下文/)
  assert.deepEqual(store.snapshot().quotas, {})
  assert.equal(store.memberAvailable('fake', 'a'), true)
  assert.equal(store.memberAvailable('fake', 'b'), true)
})

test('a member-internal abort with a live caller is surfaced as failure, not successful stop or caller cancellation', async t => {
  const { adapter, store } = harness(t, {
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'upstream watchdog cancelled' } } }],
      b: [{ type: 'text-delta', text: 'must not be called' }],
    },
  })
  const chunks = await collect(adapter, { messages: [] })
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'ABORTED')
  assert.equal(store.memberAvailable('fake', 'a'), true)
})

test('mid-answer quota keeps genuine partial answer and queues next member without user input', async t => {
  const { store, adapter, calls } = harness(t, {
    handlers: {
      a: [
        { type: 'reasoning-delta', text: 'plan' }, { type: 'text-delta', text: 'First half. ' },
        { type: 'text-delta', text: 'More...' }, { type: 'usage', usage: { inputTokens: 20, outputTokens: 5 } },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'out of credits' } } },
      ],
      b: [{ type: 'text-delta', text: 'Second half.' }, { type: 'block-end', block: { type: 'text', text: 'Second half.' } }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const options = { messages: [], sessionId: 'sess-1', signal: new AbortController().signal }
  const first = await collect(adapter, options)
  assert.equal(first.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'First half. More...')
  assert.equal(first.find(c => c.type === 'usage').usage.outputTokens, 5)
  assert.equal(first.at(-1).reason.kind, 'stop')
  assert.equal(first.at(-1).reason.kind === 'error', false)
  assert.deepEqual(adapter.partial.get('sess-1').member, { provider: 'fake', model: 'a' })
  assert.equal(store.pickCandidate(store.getAggregate('primary')).model, 'b')

  const handlers = new Map()
  const dispose = []
  const ctx = {
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
    agents: { get: id => id === 'sess-1' ? agent : undefined },
  }
  const followups = []
  const session = { id: 'sess-1' }
  let selected = { provider: PROVIDER_ID, model: 'primary' }
  const agent = { id: 'sess-1', session, status: 'idle', model: { current: () => selected }, followup: m => followups.push(m) }
  const cont = new Continuations({ ctx, store, adapter, logger: { info() {}, warn() {} } })
  t.after(() => cont.dispose())
  cont.attach()
  // Completed partial attempt becomes an ordinary turn/end; no human message needed.
  // Delivery is scheduled on the next macrotask, so awaiting setImmediate is enough.
  handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(followups.length, 1)
  assert.equal(followups[0].role, 'user')
  assert.equal(followups[0].source.kind, 'model-fuse-continuation')
  assert.equal(followups[0].source.form, 'notice')
  assert.match(followups[0].content[0].text, /fake\/a/)
  assert.match(followups[0].content[0].text, /fake\/b/)
  assert.match(followups[0].content[0].text, /不要重复/)
  // Second turn on next member produces its answer with no duplicate first partial.
  const second = await collect(adapter, { messages: [], sessionId: 'sess-1', signal: new AbortController().signal })
  assert.equal(second.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Second half.')
  assert.deepEqual(calls.map(c => c.model), ['a', 'b'])
})

test('abort, user supersession, model switch and no free member all suppress continuation', async t => {
  const { store, adapter } = harness(t, { handlers: { a: [], b: [] } })
  const session = { id: 's' }
  let selected = { provider: PROVIDER_ID, model: 'primary' }
  const followups = []
  const inboxItems = []
  const agent = { id: 's', session, status: 'idle', model: { current: () => selected }, inbox: { remove: id => { const i = inboxItems.findIndex(m => m.id === id); if (i >= 0) { inboxItems.splice(i, 1); return true } return false } }, followup: m => { followups.push(m); inboxItems.push(m) } }
  const handlers = new Map()
  const ctx = { on: (n, fn) => { handlers.set(n, fn); return () => handlers.delete(n) }, agents: { get: () => agent } }
  let scheduled = []
  const cont = new Continuations({ ctx, store, adapter, logger: { info() {}, warn() {} }, schedule: fn => scheduled.push(fn) })
  t.after(() => cont.dispose())
  cont.attach()
  const emit = (event) => handlers.get('session/event')(session, event)
  const setPartial = () => adapter.partial.set('s', { aggregateId: 'primary', member: { provider: 'fake', model: 'a' } })
  const flush = async () => { for (const fn of scheduled.splice(0)) fn(); await Promise.resolve() }
  // aborted turn: no schedule at all
  setPartial(); emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await flush(); assert.equal(followups.length, 0)
  // real human message (source directly on event.data) supersedes before delivery
  setPartial(); emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [] } })
  await flush(); assert.equal(followups.length, 0)
  // synthetic runtime-context message does NOT count as human supersession
  setPartial(); emit({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  emit({ type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [] } })
  await flush(); assert.equal(followups.length, 1)
  // Native Stop on the continuation turn removes the automatic message from the inbox.
  const autoMessage = followups[0]
  assert.equal(inboxItems.includes(autoMessage), true)
  emit({ type: 'turn/end', data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.equal(inboxItems.includes(autoMessage), false)
  await flush(); assert.equal(followups.length, 1)
  // model changed before firing
  setPartial(); emit({ type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
  selected = { provider: 'other', model: 'other' }
  await flush(); assert.equal(followups.length, 1)
  // no free member remains
  selected = { provider: PROVIDER_ID, model: 'primary' }
  store.recordFailure('fake', 'a', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  store.recordFailure('fake', 'b', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  setPartial(); emit({ type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } })
  await flush(); assert.equal(followups.length, 1)
})

test('complete tool call after partial text with quota wall becomes a normal stop so tools run', async t => {
  const { adapter, store } = harness(t, {
    handlers: {
      a: [
        { type: 'text-delta', text: 'Let me check.' },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        { type: 'tool-call-delta', id: 'c1', name: 'read', argumentsDelta: '{"path":"x"}' },
        { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"x"}' } },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } },
      ],
      b: [],
    },
  })
  const chunks = await collect(adapter, { messages: [], sessionId: 'x' })
  assert.equal(chunks.some(c => c.type === 'block-end' && c.block.type === 'tool-call'), true)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(adapter.takePartial('x'), null)
  assert.equal(store.memberAvailable('fake', 'a'), false)
})

test('member usage from discarded pre-answer attempts is retained and summed without leaking their text', async t => {
  const { adapter } = harness(t, {
    handlers: {
      a: [
        { type: 'reasoning-delta', text: 'secret pre-answer reasoning' },
        { type: 'usage', usage: { inputTokens: 100, outputTokens: 12, cacheReadTokens: 30 } },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } },
      ],
      b: [
        { type: 'text-delta', text: 'actual answer' }, { type: 'usage', usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 5 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    },
  })
  const chunks = await collect(adapter, { messages: [], sessionId: 'usage' })
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'actual answer')
  const usages = chunks.filter(c => c.type === 'usage')
  assert.equal(usages.length, 1)
  assert.deepEqual(usages[0].usage, { inputTokens: 120, outputTokens: 20, cacheReadTokens: 35 })
})

test('a member stream ending normally with an unclosed tool call never leaks its partial arguments', async t => {
  const { adapter, store } = harness(t, {
    handlers: {
      a: [
        { type: 'text-delta', text: 'Checking files.' },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 1, id: 'c1', name: 'read', argumentsDelta: '{"path":' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
      b: [],
    },
  })
  const chunks = await collect(adapter, { messages: [], sessionId: 'unclosed' })
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Checking files.')
  assert.equal(chunks.some(c => c.type === 'tool-call-delta' || c.type === 'block-start' && c.blockType === 'tool-call' || c.type === 'block-end' && c.block.type === 'tool-call'), false)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(store.memberAvailable('fake', 'a'), true)
})

test('saving a new member order makes the next call start at the new head while manual reset clears holds', async t => {
  const store = new FuseStore({ logger: { warn() {} } })
  const saved = store.saveAggregate({ name: 'Order', members: [{ provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }, { provider: 'p', model: 'c' }] })
  assert.equal(store.pickCandidate(saved).model, 'a')
  store.recordFailure('p', 'a', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  store.recordFailure('p', 'b', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  assert.equal(store.pickCandidate(saved).model, 'c')
  const reordered = store.saveAggregate({ id: saved.id, name: saved.name, members: [{ provider: 'p', model: 'c' }, { provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }] })
  assert.equal(store.pickCandidate(reordered).model, 'c')
  const added = store.saveAggregate({ id: saved.id, name: saved.name, members: [{ provider: 'p', model: 'new' }, ...reordered.members] })
  assert.equal(store.pickCandidate(added).model, 'new')
  assert.equal(store.isHidden('p', 'new'), false)
  assert.equal(store.memberAvailable('p', 'a'), false)
})

test('continuation message is native-shaped (data.source/form) and late runtime-context does not cancel it', async t => {
  const { store, adapter } = harness(t, { handlers: { a: [], b: [] } })
  const session = { id: 's' }
  const agent = { id: 's', session, model: { current: () => ({ provider: PROVIDER_ID, model: 'primary' }) }, followup() {} }
  const handlers = new Map()
  const ctx = { on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name) }, agents: { get: () => agent } }
  let scheduled = []
  const cont = new Continuations({ ctx, store, adapter, logger: { info() {}, warn() {} }, schedule: fn => scheduled.push(fn) })
  t.after(() => cont.dispose())
  cont.attach()
  adapter.partial.set('s', { aggregateId: 'primary', member: { provider: 'fake', model: 'a' } })
  handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } })
  // Inject a durable runtime-context message before the microtask runs: it must not supersede.
  handlers.get('session/event')(session, { type: 'user/message', data: { id: 'm', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ctx' }] } })
  for (const fn of scheduled.splice(0)) fn()
  assert.equal(cont.history.at(-1).action, 'continued')
  const pending = [...cont.pending.values()][0]
  assert.equal(pending.message.source.form, 'notice')
  assert.equal(pending.message.source.kind, 'model-fuse-continuation')
})

test('truncated tool call is dropped on mid-answer quota and next member is used after continuation', async t => {
  const { adapter, store } = harness(t, {
    handlers: {
      a: [
        { type: 'text-delta', text: 'Checking.' },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        { type: 'tool-call-delta', id: 'c1', name: 'read', argumentsDelta: '{"path":' },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } },
      ],
      b: [],
    },
  })
  const chunks = await collect(adapter, { messages: [], sessionId: 'x' })
  assert.equal(chunks.some(c => c.type === 'tool-call-delta' || c.type === 'block-start' && c.blockType === 'tool-call' || c.type === 'block-end' && c.block.type === 'tool-call'), false)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.ok(adapter.takePartial('x'))
  assert.equal(store.memberAvailable('fake', 'a'), false)
})

test('an interrupted partial answer is still kept when no other member is available, without scheduling a continuation', async t => {
  const { adapter, store } = harness(t, {
    handlers: {
      a: [{ type: 'text-delta', text: 'Partial text worth keeping.' }, { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } }],
      b: [],
    },
  })
  store.recordFailure('fake', 'b', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  const chunks = await collect(adapter, { messages: [], sessionId: 'last-member' })
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(text, /^Partial text worth keeping\./)
  assert.match(text, /没有其他可用成员/)
  assert.match(text, /回答在此中断/)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(store.memberAvailable('fake', 'a'), false)
  assert.equal(adapter.partial.has('last-member'), false)
})

test('a thrown quota wall before first visible answer discards the failed member and uses the next', async t => {
  const { adapter, store, calls } = harness(t, {
    handlers: {
      a: (async function* () {
        yield { type: 'reasoning-delta', text: 'private thought' }
        throw Object.assign(new Error('quota exceeded: credits used'), { code: 'QUOTA_EXHAUSTED', status: 429 })
      }),
      b: [{ type: 'text-delta', text: 'good answer' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const chunks = await collect(adapter, { messages: [], sessionId: 'x' })
  assert.deepEqual(calls.map(c => c.model), ['a', 'b'])
  assert.equal(chunks.some(c => c.type === 'reasoning-delta'), false)
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'good answer')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(store.memberAvailable('fake', 'a'), false)
  assert.equal(store.pickCandidate(store.getAggregate('primary')).model, 'b')
})

test('risk-control wall rotates the whole provider and honors the stated recovery time', async t => {
  const now = Date.UTC(2026, 11, 16, 0, 0, 0)
  const riskText = 'lobsterai: 账号被上游风控暂时停用，预计 2026/12/17 12:18:28 恢复；请避免连续重试，并改用有道龙虾官方客户端或官网访问（账号暂时无法使用相关服务，预计于 2026-12-17 12:18:28 (UTC+08:00) 恢复。请通过有道龙虾官方客户端或官网使用服务，勿通过第三方反向代理或插件转接、共享本账号的服务额度。再次出现异常使用可能导致永久停用。）'
  const expectedUntil = Date.UTC(2026, 11, 17, 4, 18, 28)
  const { adapter, store, calls } = harness(t, {
    now: () => now,
    members: [['p', 'a'], ['p', 'c'], ['q', 'b']],
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'PERMISSION', message: riskText } } }],
      c: [{ type: 'text-delta', text: 'must not be used while p is held' }, { type: 'finish', reason: { kind: 'stop' } }],
      b: [{ type: 'text-delta', text: 'served by q/b' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const chunks = await collect(adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'risk-session' })
  assert.deepEqual(calls.map(c => `${c.provider}/${c.model}`), ['p/a', 'q/b'])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'served by q/b')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  const hold = store.providerHoldOf('p')
  assert.equal(hold.kind, 'risk')
  assert.equal(hold.until, expectedUntil)
  assert.equal(store.quotaOf('p', 'a'), null)
  assert.equal(store.memberAvailable('p', 'a', now), false)
  assert.equal(store.memberAvailable('p', 'c', now), false)
  assert.equal(store.memberAvailable('p', 'a', expectedUntil + 1), true)

  // While p is held, a brand-new conversation goes straight to the held-free
  // provider without touching any p/* sibling.
  const before = calls.length
  const again = await collect(adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'another-session' })
  assert.deepEqual(calls.slice(before).map(c => `${c.provider}/${c.model}`), ['q/b'])
  assert.equal(again.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'served by q/b')
})

test('missing credentials hold the provider while a local Bun prerequisite only cools that member', async t => {
  const now = 1_800_000_000_000
  const auth = harness(t, {
    now: () => now,
    members: [['lobster', 'a'], ['q', 'b']],
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: '未配置凭据，请先登录' } } }],
      b: [{ type: 'text-delta', text: 'served by q/b' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  await collect(auth.adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'auth-session' })
  assert.deepEqual(auth.calls.map(c => `${c.provider}/${c.model}`), ['lobster/a', 'q/b'])
  assert.equal(auth.store.providerHoldOf('lobster').kind, 'auth')
  assert.equal(auth.store.providerHoldOf('lobster').until, now + DEFAULT_AUTH_COOLDOWN_MS)
  assert.equal(auth.store.quotaOf('lobster', 'a'), null)
  assert.equal(auth.store.memberAvailable('lobster', 'a', now), false)

  const bunText = 'OpenCode 免费车道推理需要本机 Bun：请安装 Bun（https://bun.sh 或 npm i -g bun）后重试，或把 Bun 可执行文件路径写入 OUR_FREE_MODEL_BUN 环境变量。安装 Bun 后上游仍可能以 403 地区限制或 429 免费额度拒绝；这属于另一层状态。 / Install Bun or set OUR_FREE_MODEL_BUN to its executable path (OUR_FREE_MODEL_FREE_TRANSPORT=node restores the legacy transport). Installing Bun may not be sufficient: the upstream can still return a 403 region refusal or a 429 free-quota refusal.'
  const bun = harness(t, {
    now: () => now,
    members: [['open', 'a'], ['q', 'b']],
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: bunText } } }],
      b: [{ type: 'text-delta', text: 'served by q/b' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  await collect(bun.adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'bun-session' })
  assert.deepEqual(bun.calls.map(c => `${c.provider}/${c.model}`), ['open/a', 'q/b'])
  assert.equal(bun.store.providerHoldOf('open'), null)
  assert.equal(bun.store.quotaOf('open', 'a').kind, 'unavailable')
  assert.equal(bun.store.quotaOf('open', 'a').until, now + DEFAULT_UNAVAILABLE_COOLDOWN_MS)
  assert.equal(bun.store.memberAvailable('open', 'a', now), false)
})

test('timeout watchdog bounds a hung member and transient transport failures switch without leaking reasoning', async t => {
  const now = 1_800_000_000_000
  const timedOut = harness(t, {
    now: () => now,
    timeouts: { idleMs: 30, totalMs: 500 },
    handlers: {
      a: () => new Promise(() => {}),
      b: [{ type: 'text-delta', text: 'after timeout' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const chunks = await collect(timedOut.adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'timeout-session' })
  assert.deepEqual(timedOut.calls.map(c => c.model), ['a', 'b'])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'after timeout')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(timedOut.store.quotaOf('fake', 'a').kind, 'timeout')
  assert.equal(timedOut.store.quotaOf('fake', 'a').until, now + DEFAULT_TIMEOUT_COOLDOWN_MS)
  assert.equal(timedOut.store.memberAvailable('fake', 'a', now), false)
  assert.equal(timedOut.store.memberAvailable('fake', 'b', now), true)

  const transient = harness(t, {
    now: () => now,
    handlers: {
      a: (async function* () {
        yield { type: 'reasoning-delta', text: 'private network thought' }
        throw Object.assign(new Error('connection reset by peer'), { code: 'TRANSPORT' })
      }),
      b: [{ type: 'text-delta', text: 'recovered' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const second = await collect(transient.adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'transient-session' })
  assert.deepEqual(transient.calls.map(c => c.model), ['a', 'b'])
  assert.equal(second.some(c => c.type === 'reasoning-delta'), false)
  assert.equal(second.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'recovered')
  assert.equal(transient.store.quotaOf('fake', 'a').kind, 'transient')
  assert.equal(transient.store.quotaOf('fake', 'a').until, now + DEFAULT_TRANSIENT_COOLDOWN_MS)
})

test('caller abort stays a caller abort: no retry, no cooldown and no borrowed timeout label', async t => {
  const now = 1_800_000_000_000
  const handle = new AbortController()
  const { adapter, store, calls } = harness(t, {
    now: () => now,
    timeouts: { idleMs: 500, totalMs: 2000 },
    handlers: {
      a: () => new Promise(() => {}),
      b: [{ type: 'text-delta', text: 'must not replace a user-stopped answer' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  setTimeout(() => handle.abort(), 15)
  const started = Date.now()
  const chunks = await collect(adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'abort-session', signal: handle.signal })
  const elapsed = Date.now() - started
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.at(-1).reason.kind, 'aborted')
  assert.deepEqual(calls.map(c => c.model), ['a'])
  assert.ok(elapsed < 450, `caller abort should reject promptly, took ${elapsed}ms`)
  assert.equal(store.memberAvailable('fake', 'a', now), true)
  assert.deepEqual(store.snapshot().quotas, {})
})

test('per-request context admission skips a too-small pinned member without cooling it', async t => {
  const now = 1_800_000_000_000
  const { adapter, store, calls } = harness(t, {
    now: () => now,
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 2000, b: 20000 },
    handlers: {
      a: [{ type: 'text-delta', text: 'small-member' }, { type: 'finish', reason: { kind: 'stop' } }],
      b: [{ type: 'text-delta', text: 'large-member' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const small = await collect(adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 's1' })
  assert.equal(small.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'small-member')
  assert.equal(store.snapshot().rotation.primary.bySession.s1.key, keyOf('fake', 'a'))

  const big = await collect(adapter, { messages: [{ role: 'user', content: 'x'.repeat(9000) }], sessionId: 's1' })
  assert.deepEqual(calls.map(c => c.model), ['a', 'b'])
  assert.equal(big.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'large-member')
  assert.equal(big.at(-1).reason.kind, 'stop')
  assert.equal(store.memberAvailable('fake', 'a', now), true)
  assert.equal(store.quotaOf('fake', 'a'), null)
  assert.equal(store.snapshot().rotation.primary.bySession.s1.key, keyOf('fake', 'b'))
})

test('compaction picks the largest usable window without moving conversation pins', async t => {
  const now = 1_800_000_000_000
  const { adapter, store, calls } = harness(t, {
    now: () => now,
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 2000, b: 20000 },
    handlers: {
      a: [{ type: 'text-delta', text: 'small-member' }, { type: 'finish', reason: { kind: 'stop' } }],
      b: [{ type: 'text-delta', text: 'large-member' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  await collect(adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'c1' })
  assert.equal(store.snapshot().rotation.primary.bySession.c1.key, keyOf('fake', 'a'))
  const before = store.snapshot().rotation.primary
  const compacted = await collect(adapter, { purpose: 'compaction', messages: [{ role: 'user', content: 'x'.repeat(9000) }] })
  assert.equal(calls.at(-1).model, 'b')
  assert.equal(compacted.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'large-member')
  assert.deepEqual(store.snapshot().rotation.primary, before)
  assert.equal(store.memberAvailable('fake', 'a', now), true)
})

test('runtime context overflow switches members and a request too large for every member fails before any upstream call', async t => {
  const now = 1_800_000_000_000
  const runtime = harness(t, {
    now: () => now,
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 1000, b: 20000 },
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context too long' } } }],
      b: [{ type: 'text-delta', text: 'recovered from b' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const chunks = await collect(runtime.adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'ctx-session' })
  assert.deepEqual(runtime.calls.map(c => c.model), ['a', 'b'])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'recovered from b')
  assert.equal(runtime.store.memberAvailable('fake', 'a', now), true)
  assert.equal(runtime.store.quotaOf('fake', 'a'), null)
  assert.equal(runtime.store.snapshot().rotation.primary.bySession['ctx-session'].key, keyOf('fake', 'b'))

  const tooLarge = harness(t, {
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 500, b: 600 },
    handlers: {
      a: [{ type: 'text-delta', text: 'must not be called' }, { type: 'finish', reason: { kind: 'stop' } }],
      b: [{ type: 'text-delta', text: 'must not be called' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const blocked = await collect(tooLarge.adapter, { messages: [{ role: 'user', content: 'x'.repeat(4000) }], sessionId: 'too-big' })
  assert.equal(tooLarge.calls.length, 0)
  assert.equal(blocked.at(-1).type, 'finish')
  assert.equal(blocked.at(-1).reason.kind, 'error')
  assert.equal(blocked.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(blocked.at(-1).reason.failure.message, /上下文/)
})

test('token-meter projected prompt tokens replace the local estimate only when projectedTokens is available', async t => {
  const big = [{ role: 'user', content: 'x'.repeat(4_000_000) }]
  assert.equal(projectedPromptTokens({ pressureTokens: 100 }), null)
  assert.equal(projectedPromptTokens({ projectedTokens: 1234.2 }), 1235)

  const metered = harness(t, {
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 200000, b: 500000 },
    contextPressureOf: async () => ({ projectedTokens: 350000, pressureTokens: 300000, contextWindow: 1000000 }),
    handlers: {
      a: [{ type: 'text-delta', text: 'a' }, { type: 'finish', reason: { kind: 'stop' } }],
      b: [{ type: 'text-delta', text: 'b' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const meteredChunks = await collect(metered.adapter, { messages: big, sessionId: 'metered' })
  assert.deepEqual(metered.calls.map(c => c.model), ['b'])
  assert.equal(meteredChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'b')
  assert.equal(metered.store.memberAvailable('fake', 'a'), true)
  assert.equal(metered.store.quotaOf('fake', 'a'), null)

  const noProjection = harness(t, {
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 500000, b: 500000 },
    contextPressureOf: async () => ({ pressureTokens: 350000, contextWindow: 1000000 }),
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'stop' } }],
      b: [{ type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const blocked = await collect(noProjection.adapter, { messages: big, sessionId: 'no-projection' })
  assert.equal(noProjection.calls.length, 0)
  assert.equal(blocked.at(-1).reason.kind, 'error')
  assert.equal(blocked.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(blocked.at(-1).reason.failure.message, /当前可用成员中没有能容纳/)
})

test('token-meter preflight that excludes every member tries the largest window upstream before reporting failure', async t => {
  const now = 1_800_000_000_000
  const pressure = async () => ({ projectedTokens: 100000, pressureTokens: 90000, contextWindow: 1000000 })

  const failover = harness(t, {
    now: () => now,
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 1000, b: 2000 },
    contextPressureOf: pressure,
    handlers: {
      b: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'context too long' } } }],
      a: [{ type: 'text-delta', text: 'recovered from a' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const chunks = await collect(failover.adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'trial-session' })
  assert.deepEqual(failover.calls.map(c => c.model), ['b', 'a'])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'recovered from a')
  assert.equal(failover.store.memberAvailable('fake', 'b', now), true)
  assert.equal(failover.store.quotaOf('fake', 'b'), null)
  assert.equal(failover.store.snapshot().rotation.primary.bySession['trial-session'].key, keyOf('fake', 'a'))

  const allFail = harness(t, {
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 1000, b: 2000 },
    contextPressureOf: pressure,
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'context too long' } } }],
      b: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'context too long' } } }],
    },
  })
  const failed = await collect(allFail.adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'trial-fail' })
  assert.deepEqual(allFail.calls.map(c => c.model), ['b', 'a'])
  assert.equal(failed.at(-1).reason.kind, 'error')
  assert.equal(failed.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(failed.at(-1).reason.failure.message, /token-meter 预估约 100000 tokens/)
  assert.match(failed.at(-1).reason.failure.message, /上游报告上下文超限/)
})

test('compaction requests do not consult token-meter', async t => {
  let pressureCalls = 0
  const h = harness(t, {
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 2000, b: 20000 },
    contextPressureOf: async () => { pressureCalls++; return { projectedTokens: 1 } },
    handlers: {
      a: [{ type: 'text-delta', text: 'a' }, { type: 'finish', reason: { kind: 'stop' } }],
      b: [{ type: 'text-delta', text: 'b' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const chunks = await collect(h.adapter, { purpose: 'compaction', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(pressureCalls, 0)
  assert.equal(h.calls.at(-1).model, 'b')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
})

test('image requests skip text-only members while text-only conversations keep them', async t => {
  const { adapter, store, calls } = harness(t, {
    members: [['fake', 'textonly'], ['vision', 'v']],
    handlers: {
      textonly: [{ type: 'text-delta', text: 'text-answer' }, { type: 'finish', reason: { kind: 'stop' } }],
      v: [{ type: 'text-delta', text: 'vision-answer' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const textOnly = await collect(adapter, { messages: [{ role: 'user', content: 'hello' }], sessionId: 'text-session' })
  assert.deepEqual(calls.map(c => c.model), ['textonly'])
  assert.equal(textOnly.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'text-answer')

  const withImage = await collect(adapter, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'what is in this image?' }, { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } }] }],
    sessionId: 'image-session',
  })
  assert.deepEqual(calls.map(c => c.model), ['textonly', 'v'])
  assert.equal(withImage.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'vision-answer')
  assert.equal(store.memberAvailable('fake', 'textonly'), true)
  assert.equal(store.quotaOf('fake', 'textonly'), null)
})

test('mid-answer timeout keeps partial output and queues a native continuation that pins the successor', async t => {
  const now = 1_800_000_000_000
  const { store, adapter, calls } = harness(t, {
    now: () => now,
    handlers: {
      a: [{ type: 'text-delta', text: 'Partial. ' }, { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'timed out' } } }],
      b: [{ type: 'text-delta', text: 'Rest.' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  const chunks = await collect(adapter, { messages: [{ role: 'user', content: 'hi' }], sessionId: 'cont', signal: new AbortController().signal })
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Partial. ')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  const partial = adapter.partial.get('cont')
  assert.ok(partial)
  assert.equal(partial.member.model, 'a')
  assert.equal(partial.classification, 'timeout')
  assert.equal(partial.successor.model, 'b')
  assert.equal(store.memberAvailable('fake', 'a', now), false)
  assert.equal(store.quotaOf('fake', 'a').kind, 'timeout')

  const handlers = new Map()
  const followups = []
  const session = { id: 'cont' }
  const selected = { provider: PROVIDER_ID, model: 'primary' }
  const agent = { id: 'cont', session, status: 'idle', model: { current: () => selected }, followup: m => followups.push(m) }
  const ctx = { on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name) }, agents: { get: () => agent } }
  const cont = new Continuations({ ctx, store, adapter, logger: { info() {}, warn() {} }, schedule: fn => fn() })
  t.after(() => cont.dispose())
  cont.attach()
  handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(followups.length, 1)
  assert.equal(followups[0].source.kind, 'model-fuse-continuation')
  assert.equal(followups[0].source.form, 'notice')
  assert.match(followups[0].content[0].text, /fake\/a/)
  assert.match(followups[0].content[0].text, /fake\/b/)
  assert.match(followups[0].content[0].text, /响应超时/)
  assert.equal(store.snapshot().rotation.primary.bySession.cont.key, keyOf('fake', 'b'))

  const before = calls.length
  const second = await collect(adapter, { messages: [{ role: 'user', content: 'continue' }], sessionId: 'cont', signal: new AbortController().signal })
  assert.equal(second.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Rest.')
  assert.deepEqual(calls.slice(before).map(c => c.model), ['b'])
})

test('presentation catalog keeps real groups complete and advertises one fake model per enabled aggregate member', async () => {
  const catalog = { default: {}, groups: [
    { id: 'our-free-model', name: 'Our Free Model', models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] },
    { id: 'hidden-all', name: 'Hidden all', models: [{ id: 'x', name: 'X' }] },
  ], failures: [], routableProviders: ['our-free-model', 'hidden-all'] }
  const state = { hidden: [keyOf('our-free-model', 'a'), keyOf('hidden-all', 'x')], aggregates: [
    { id: 'pool', name: '主力', description: '', enabled: true, members: [
      { provider: 'our-free-model', model: 'a' }, { provider: 'our-free-model', model: 'b' },
    ] },
    { id: 'off', name: 'Off', enabled: false, members: [] },
  ] }
  const got = await presentCatalog(catalog, state, (provider, model) => ({
    name: `${provider}:${model}`,
    reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
  }))
  assert.deepEqual(got.groups.map(g => g.id), ['our-free-model', 'hidden-all', PROVIDER_ID])
  // Hidden is a session-level view concern in the browser; the host catalog
  // stays complete so "无" sessions can retain a currently hidden model.
  assert.deepEqual(got.groups[0].models.map(m => m.id), ['a', 'b'])
  assert.deepEqual(got.groups[1].models.map(m => m.id), ['x'])
  const fakeIds = [fakeModelId('pool', state.aggregates[0].members[0]), fakeModelId('pool', state.aggregates[0].members[1])]
  assert.deepEqual(got.groups[2].models.map(m => m.id), fakeIds)
  assert.notEqual(fakeIds[0], fakeIds[1])
  const [first] = got.groups[2].models
  // Fake models carry the real model's own name, never the aggregate name or
  // an aggregate-member badge.
  assert.equal(first.name, 'our-free-model:a')
  assert.equal(first.description, undefined)
  assert.equal('badge' in first, false)
  // The fake model has no aggregate-level thinking setting until configured.
  assert.equal(first.reasoning, undefined)
  assert.equal(catalog.groups[0].models.length, 2)
  assert.equal(got.hiddenCount, 2)
  assert.deepEqual(got.routableProviders, ['our-free-model', 'hidden-all', PROVIDER_ID])
})

test('each fake model advertises its member capabilities independently of transient cooldown', async t => {
  const { adapter, store } = harness(t, {
    members: [['vision', 'v'], ['fake', 'text']],
    windows: { v: 200000, text: 600000 },
    images: { v: ['text', 'image'], text: ['text'] },
  })
  const aggregate = store.getAggregate('primary')
  const [visionMember, textMember] = aggregate.members
  const fakeVision = fakeModelId('primary', visionMember)
  const fakeText = fakeModelId('primary', textMember)
  const read = async () => {
    const catalog = await presentCatalog({ groups: [], failures: [] }, store.snapshot(),
      (provider, model) => adapter.memberInfo({ provider, model }), 'Fuse')
    const listed = new Map(catalog.groups.find(group => group.id === PROVIDER_ID).models.map(model => [model.id, model]))
    const visionCaps = await adapter.capabilitiesOf(aggregate, fakeVision, visionMember)
    const textCaps = await adapter.capabilitiesOf(aggregate, fakeText, textMember)
    return { listed, visionCaps, textCaps }
  }

  let { listed, visionCaps, textCaps } = await read()
  assert.equal(visionCaps.context.contextWindow, 200000)
  assert.deepEqual(visionCaps.inputModalities, ['text', 'image'])
  assert.equal(textCaps.context.contextWindow, 600000)
  assert.deepEqual(textCaps.inputModalities, ['text'])
  assert.deepEqual(listed.get(fakeVision).inputModalities, ['text', 'image'])
  assert.equal(listed.get(fakeText).inputModalities, undefined)
  assert.deepEqual(resolveFakeRoute(store.snapshot(), fakeVision), {
    aggregate, member: visionMember, memberIndex: 0, fakeId: fakeVision, legacy: false,
  })

  store.recordFailure('vision', 'v', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  ;({ listed, visionCaps, textCaps } = await read())
  assert.deepEqual(listed.get(fakeVision).inputModalities, ['text', 'image'])
  assert.equal(visionCaps.context.contextWindow, 200000)
  assert.equal(textCaps.context.contextWindow, 600000)
})

test('selection ledger bounds both LRU levels and reports ambiguous usage signatures as unknown', () => {
  const ledger = new SelectionLedger({ capacity: 16 })
  const usage = { inputTokens: 11, outputTokens: 7 }
  const signature = SelectionLedger.signature(usage)
  const member = { provider: 'p', model: 'm' }
  for (let i = 0; i < 16; i++) ledger.record(`agg-${i}`, signature, member)
  assert.equal(ledger.entries.size, 16)
  // Touch agg-0 so agg-1, not agg-0, becomes the oldest aggregate.
  ledger.record('agg-0', signature, member)
  ledger.record('agg-16', signature, member)
  assert.equal(ledger.entries.size, 16)
  assert.equal(ledger.entries.has('agg-0'), true)
  assert.equal(ledger.entries.has('agg-1'), false)
  assert.equal(ledger.lookup('agg-0', usage).model, 'm')

  // Two different routes sharing the same token counters cannot be attributed safely.
  ledger.record('agg-0', signature, { provider: 'p', model: 'other' })
  assert.equal(ledger.lookup('agg-0', usage), null)
  ledger.record('agg-0', signature, member)
  assert.equal(ledger.lookup('agg-0', usage), null)

  for (let i = 0; i < 70; i++) {
    const unique = SelectionLedger.signature({ inputTokens: 100 + i, outputTokens: 1 })
    ledger.record('agg-0', unique, member)
  }
  assert.equal(ledger.entries.get('agg-0').size, 64)
  assert.equal(ledger.lookup('agg-0', { inputTokens: 0, outputTokens: 0 }), null)
})

test('HTTP-date retry hints become relative milliseconds when failures are classified', () => {
  const now = Date.UTC(2026, 11, 16, 0, 0, 0)
  const retryAfter = new Date(now + 5 * 60_000).toUTCString()
  const quota = classifyQuotaFailure({ status: 429, code: 'QUOTA_EXHAUSTED', message: 'quota exceeded', retryAfter }, now)
  assert.equal(quota.kind, 'quota')
  assert.equal(quota.retryAfterMs, 5 * 60_000)
  const failure = classifyFailure({ status: 429, message: 'quota exceeded for this model', retryAfter }, now)
  assert.equal(failure.kind, 'quota')
  assert.equal(failure.retryAfterMs, 5 * 60_000)
  const forbiddenQuota = classifyFailure({ status: 403, code: 'PERMISSION', message: 'quota exceeded for this model', retryAfter }, now)
  assert.equal(forbiddenQuota.kind, 'quota')
  assert.equal(forbiddenQuota.retryAfterMs, 5 * 60_000)
  const past = classifyQuotaFailure({ status: 429, message: 'quota exceeded', retryAfter: new Date(now - 60_000).toUTCString() }, now)
  assert.equal(past.retryAfterMs, 1000)
})

test('short retry hints never undercut configured cooldown floors while longer hints extend them', () => {
  const now = 1_800_000_000_000
  const store = new FuseStore({ now: () => now, logger: { warn() {} } })
  const rate = store.recordFailure('p', 'rl', { message: 'rate limited' }, { classification: { kind: 'rate_limit', retryAfterMs: 1000 } })
  assert.equal(rate.until, now + DEFAULT_RATE_COOLDOWN_MS)
  const quotaFromFailure = store.recordFailure('p', 'q1', { providerRetryAfterMs: 1000, message: 'used up' }, { classification: { kind: 'quota' } })
  assert.equal(quotaFromFailure.until, now + DEFAULT_COOLDOWN_MS)
  const longer = store.recordFailure('p', 'q2', { message: 'used up' }, { classification: { kind: 'quota', retryAfterMs: 2 * 3600_000 } })
  assert.equal(longer.until, now + 2 * 3600_000)
  const duplicate = store.recordFailure('p', 'q2', { message: 'used up' }, { classification: { kind: 'quota', retryAfterMs: 1000 } })
  assert.equal(duplicate.until, longer.until)
})

test('expired holds are pruned on load and at runtime while open-ended manual holds survive', async t => {
  const file = tempFile(t)
  let now = 1_800_000_000_000
  const store = new FuseStore({ file, now: () => now, logger: { warn() {} } })
  store.recordFailure('p', 'a', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  store.recordFailure('r', 'x', { code: 'PERMISSION' }, { classification: { kind: 'risk', scope: 'provider' } })
  store.recordFailure('m', 'manual', { code: 'MANUAL' }, { classification: { kind: 'quota' }, persist: false })
  await store.flush()

  now += DEFAULT_COOLDOWN_MS + 1
  const reloaded = new FuseStore({ file, now: () => now, logger: { warn() {} } })
  let snap = reloaded.snapshot()
  assert.equal(Object.hasOwn(snap.quotas, keyOf('p', 'a')), false)
  assert.equal(snap.quotas[keyOf('m', 'manual')].until, null)
  assert.equal(snap.providerHolds.r.kind, 'risk')

  now += DEFAULT_RISK_COOLDOWN_MS
  assert.equal(reloaded.pruneExpired(now), true)
  snap = reloaded.snapshot()
  assert.deepEqual(snap.providerHolds, {})
  assert.equal(snap.quotas[keyOf('m', 'manual')].until, null)
  assert.equal(reloaded.pruneExpired(now), false)
  await reloaded.flush()
  const third = new FuseStore({ file, now: () => now + 1, logger: { warn() {} } })
  assert.deepEqual(third.snapshot().providerHolds, {})
  assert.equal(third.snapshot().quotas[keyOf('m', 'manual')].until, null)
})

test('slow or failing persistence never blocks failover or partial-output handling', { timeout: 2000 }, async t => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const first = harness(t, {
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } }],
      b: [{ type: 'text-delta', text: 'fast failover' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  first.store.flush = () => pending
  const firstChunks = await collect(first.adapter, { messages: [], sessionId: 'slow-failover' })
  assert.deepEqual(first.calls.map(call => call.model), ['a', 'b'])
  assert.equal(firstChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'fast failover')

  const second = harness(t, {
    handlers: {
      a: [
        { type: 'text-delta', text: 'Partial answer. ' },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } },
      ],
      b: [],
    },
  })
  second.store.flush = () => pending
  const secondChunks = await collect(second.adapter, { messages: [], sessionId: 'slow-partial' })
  assert.equal(secondChunks.at(-1).reason.kind, 'stop')
  assert.ok(second.adapter.partial.get('slow-partial'))
  release()
  await pending

  const warnings = []
  const third = harness(t, {
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } }],
      b: [{ type: 'text-delta', text: 'still served' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  third.store.flush = async () => { throw new Error('disk full') }
  third.logger.warn = message => warnings.push(String(message))
  const thirdChunks = await collect(third.adapter, { messages: [], sessionId: 'disk-failure' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(thirdChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'still served')
  assert.match(warnings.join('\n'), /could not persist state: disk full/)
})

test('continuation fallback still checks context fitness after the preferred successor becomes unavailable', async t => {
  const now = 1_800_000_000_000
  const messages = [{ role: 'user', content: 'x'.repeat(12000) }]
  const partialHandler = {
    a: [
      { type: 'text-delta', text: 'Partial.' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } },
    ],
    b: [], c: [], d: [],
  }
  const wire = (h, sessionId) => {
    const handlers = new Map()
    const followups = []
    const session = { id: sessionId }
    const agent = { id: sessionId, session, model: { current: () => ({ provider: PROVIDER_ID, model: 'primary' }) }, followup: message => followups.push(message) }
    const ctx = { on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name) }, agents: { get: () => agent } }
    const cont = new Continuations({ ctx, store: h.store, adapter: h.adapter, logger: { info() {}, warn() {} }, schedule: fn => fn() })
    t.after(() => cont.dispose())
    cont.attach()
    return { handlers, followups, session, cont }
  }

  const hasLargeFallback = harness(t, {
    now: () => now,
    members: [['fake', 'a'], ['fake', 'b'], ['fake', 'c'], ['fake', 'd']],
    windows: { c: 1000 },
    handlers: partialHandler,
  })
  await collect(hasLargeFallback.adapter, { messages, sessionId: 'fit-fallback' })
  const partial = hasLargeFallback.adapter.partial.get('fit-fallback')
  assert.equal(partial.successor.model, 'b')
  assert.ok(partial.continuationFit.members[keyOf('fake', 'c')])
  hasLargeFallback.store.recordFailure('fake', 'b', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  const first = wire(hasLargeFallback, 'fit-fallback')
  first.handlers.get('session/event')(first.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(first.followups.length, 1)
  assert.match(first.followups[0].content[0].text, /fake\/d/)
  assert.equal(hasLargeFallback.store.snapshot().rotation.primary.bySession['fit-fallback'].key, keyOf('fake', 'd'))

  const noFittingFallback = harness(t, {
    now: () => now,
    members: [['fake', 'a'], ['fake', 'b'], ['fake', 'c']],
    windows: { c: 1000 },
    handlers: partialHandler,
  })
  await collect(noFittingFallback.adapter, { messages, sessionId: 'no-fit-fallback' })
  assert.equal(noFittingFallback.adapter.partial.get('no-fit-fallback').successor.model, 'b')
  noFittingFallback.store.recordFailure('fake', 'b', { code: 'QUOTA_EXHAUSTED' }, { classification: { kind: 'quota' } })
  const second = wire(noFittingFallback, 'no-fit-fallback')
  second.handlers.get('session/event')(second.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(second.followups.length, 0)
  assert.equal(second.cont.history.at(-1).reason, 'no free member')
})

test('token-meter trial continuation accepts a successor whose window fails the local preflight', async t => {
  const h = harness(t, {
    members: [['fake', 'a'], ['fake', 'b']],
    windows: { a: 1000, b: 2000 },
  })
  const handlers = new Map()
  const ctx = { on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name) }, agents: { get: () => null } }
  const cont = new Continuations({ ctx, store: h.store, adapter: h.adapter, logger: { info() {}, warn() {} }, schedule: fn => fn() })
  const aggregate = h.store.getAggregate('primary')
  const continuationFit = (trial) => ({
    need: 100000, ratio: 0.9, requiresImage: false, ...(trial ? { allowOverflowTrial: true } : {}),
    members: {
      [keyOf('fake', 'a')]: { window: 1000, reserve: 4096, image: false },
      [keyOf('fake', 'b')]: { window: 2000, reserve: 4096, image: false },
    },
  })
  assert.deepEqual(
    cont.pickSuccessor(aggregate, 'cont-trial', { successor: { provider: 'fake', model: 'b' }, continuationFit: continuationFit(true) }),
    { provider: 'fake', model: 'b' },
  )
  assert.equal(
    cont.pickSuccessor(aggregate, 'cont-strict', { successor: { provider: 'fake', model: 'b' }, continuationFit: continuationFit(false) }),
    null,
  )
})

test('aggregate members declare fixed multi-effort options; fake selection picks the first attempt and failover keeps each member honest', async t => {
  const reasoningA = {
    defaultEffort: 'medium',
    efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
  }
  const reasoningB = {
    defaultEffort: 'low',
    efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
  }
  const infos = (_provider, model) => model === 'a'
    ? { name: 'Alpha', description: 'Real A description', reasoning: reasoningA }
    : { name: 'Beta', reasoning: reasoningB }
  const file = tempFile(t)
  const h = harness(t, {
    file, infos,
    handlers: {
      a: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } }],
      b: [{ type: 'text-delta', text: 'from b' }, { type: 'finish', reason: { kind: 'stop' } }],
    },
  })
  h.store.saveAggregate({
    id: 'primary', name: '主力',
    members: [
      { provider: 'fake', model: 'a', efforts: ['high', 'low', 'high', ' '] },
      { provider: 'fake', model: 'b', efforts: ['high'] },
    ],
  })
  const aggregate = h.store.getAggregate('primary')
  assert.deepEqual(aggregate.members[0].efforts, ['high', 'low'])
  assert.deepEqual(aggregate.members[1].efforts, ['high'])
  await h.store.flush()
  const reloaded = new FuseStore({ file, logger: { warn() {}, info() {} } })
  assert.deepEqual(reloaded.getAggregate('primary').members.map(member => member.efforts), [['high', 'low'], ['high']])

  const fakeA = fakeModelId('primary', aggregate.members[0])
  const fakeB = fakeModelId('primary', aggregate.members[1])
  const catalog = await presentCatalog({ groups: [], failures: [] }, h.store.snapshot(),
    (provider, model) => h.adapter.memberInfo({ provider, model }), 'Fuse')
  const models = new Map(catalog.groups.find(group => group.id === PROVIDER_ID).models.map(model => [model.id, model]))
  assert.equal(models.get(fakeA).name, 'Alpha')
  assert.equal(models.get(fakeA).description, 'Real A description')
  assert.equal('badge' in models.get(fakeA), false)
  assert.equal(models.get(fakeB).name, 'Beta')
  assert.equal(models.get(fakeB).description, undefined)
  assert.equal('badge' in models.get(fakeB), false)
  assert.equal(models.get(fakeA).name.includes('主力'), false)
  assert.equal(models.get(fakeA).name.includes('思考'), false)
  // a's real default is medium, which it did not allow: the advertised default
  // falls back to the first allowed effort in the real model's order (low).
  assert.deepEqual(models.get(fakeA).reasoning.efforts.map(effort => effort.id), ['low', 'high'])
  assert.equal(models.get(fakeA).reasoning.defaultEffort, 'low')
  assert.deepEqual(models.get(fakeB).reasoning.efforts.map(effort => effort.id), ['high'])
  assert.equal(models.get(fakeB).reasoning.defaultEffort, 'high')
  const listed = await h.adapter.listModels(PROVIDER_ID)
  const listedA = listed.find(model => model.id === fakeA)
  const listedB = listed.find(model => model.id === fakeB)
  assert.deepEqual([listedA.name, listedA.description, 'badge' in listedA], ['Alpha', 'Real A description', false])
  assert.deepEqual([listedB.name, listedB.description, 'badge' in listedB], ['Beta', undefined, false])

  // Choosing concrete fake A sets the first attempt. The requested effort is
  // honoured by a and, when a fails, by fallback b too because b supports it.
  await collectModel(h.adapter, fakeA, { messages: [{ role: 'user', content: 'go' }], sessionId: 's1', reasoningEffort: 'high' })
  assert.deepEqual(h.calls.map(call => [call.model, call.reasoningEffort]), [['a', 'high'], ['b', 'high']])
  const lastUsed = h.store.lastUsedOf('primary')
  assert.equal(lastUsed.provider, 'fake')
  assert.equal(lastUsed.model, 'b')

  // A supported effort from the fake B choice reaches b; EFFORT is never
  // applied to a member that doesn't support it (falls back to b's own default).
  h.calls.length = 0
  await collectModel(h.adapter, fakeB, { messages: [{ role: 'user', content: 'unsupported' }], sessionId: 's2', reasoningEffort: 'medium' })
  assert.deepEqual(h.calls.map(call => [call.model, call.reasoningEffort]), [['b', 'low']])

  // Thinking strength is fixed by the aggregate definition: there is no
  // session-level override consulted by the adapter.
  await collectModel(h.adapter, fakeB, { messages: [{ role: 'user', content: 'ignored override' }], sessionId: 's3', reasoningEffort: 'low' })
  assert.deepEqual(h.calls.map(call => [call.model, call.reasoningEffort]), [['b', 'low'], ['b', 'low']])
})
