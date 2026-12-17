import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { PROVIDER_ID, keyOf } from '../lib/protocol.js'
import { fakeModelId } from '../lib/fakes.js'
import * as modelFuse from '../index.js'

/**
 * Mount the real shipped Cordis, LlmRuntime, ModelController and Host adapter
 * boundary. Only the upstream member providers are fake. No network requests,
 * account credentials, personal sessions or live messages are involved.
 */
const anchor = process.env.DSH_INSTALL_DIR && path.join(process.env.DSH_INSTALL_DIR, 'package.json')
const haveDsh = Boolean(anchor && fs.existsSync(anchor))
const hostRuntime = { skip: !haveDsh && 'requires installed DSH Host modules under Electron Node' }
const req = haveDsh ? createRequire(anchor) : null
const loadHost = async name => import(pathToFileURL(req.resolve(name)).href)

async function boot(t, providers, handlers = {}, stateDir = null, config = {}) {
  const { Context, Service } = await loadHost('@deepseek-ai/cordis')
  const { LlmRuntime, LlmAdapter } = await loadHost('@deepseek-ai/dsh-llm')
  const { ModelController } = await loadHost('@deepseek-ai/dsh-api-settings-controller')
  const root = new Context()
  const temp = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fuse-host-'))
  const ownedTemp = stateDir === null
  const previousStateDir = process.env.DSH_STATE_DIR
  process.env.DSH_STATE_DIR = temp
  let mounted = null
  t.after(async () => {
    try { await root.fiber.dispose() } catch {}
    try { await mounted?.dispose() } catch {}
    if (previousStateDir === undefined) delete process.env.DSH_STATE_DIR
    else process.env.DSH_STATE_DIR = previousStateDir
    if (ownedTemp) {
      try { await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 24, retryDelay: 50 }) }
      catch (error) { if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error?.code)) throw error }
    }
  })
  const source = Object.keys(providers)[0]
  await root.plugin(LlmRuntime)
  const defaultSaves = []
  class DefaultModel extends Service {
    static inject = ['llm']
    constructor(ctx) { super(ctx, 'agentDefaultModel') }
    currentSelection() { return { provider: source, model: providers[source][0].id } }
    async saveSelection(selection) { defaultSaves.push(selection) }
  }
  await root.plugin(DefaultModel)
  await root.plugin(ModelController)
  const agents = new Map()
  await root.plugin({
    name: 'test-agents',
    apply(ctx) {
      ctx.provide('agents', { get: sessionId => agents.get(sessionId) ?? null })
    },
  })
  const pressureBySession = new Map()
  await root.plugin({
    name: 'test-session-projections',
    apply(ctx) {
      ctx.provide('sessionProjections', {
        getProjections(session, keys) {
          const values = {}
          if (keys === undefined || keys.includes('contextPressure')) {
            const pressure = pressureBySession.get(session)
            if (pressure !== undefined) values.contextPressure = pressure
          }
          return { asOfSeq: 0, values, meta: {} }
        },
      })
    },
  })
  let route = null
  await root.plugin({
    name: 'test-webserver',
    apply(ctx) {
      ctx.provide('webServer', {
        register(value) {
          assert.equal(value.path, '/api/model-fuse')
          assert.equal(value.auth, 'required')
          route = value
          return () => { if (route === value) route = null }
        },
      })
    },
  })
  const calls = []
  for (const [provider, models] of Object.entries(providers)) {
    class FakeAdapter extends LlmAdapter {
      providerInfo(id) { return { id, name: `Provider ${id}` } }
      providerRetryPolicy() { return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } }
      async listModels(id) { return models.map(model => ({ provider: id, id: model.id, name: model.name, description: model.description ?? '' })) }
      async resolveModel(id, model) {
        const found = models.find(m => m.id === model)
        return { provider: id, id: model, name: found?.name ?? model, description: found?.description ?? '',
          context: { contextWindow: found?.context ?? 131072 }, defaultMaxTokens: 8192,
          inputModalities: found?.image ? ['text', 'image'] : ['text'],
          ...(found?.reasoning ? { reasoning: found.reasoning } : {}) }
      }
      async * stream(options) {
        calls.push({ provider: options.provider, model: options.model, messages: options.messages, reasoningEffort: options.reasoningEffort })
        const scripted = handlers[options.model] ?? [
          { type: 'text-delta', text: `hello from ${options.model}` }, { type: 'finish', reason: { kind: 'stop' } },
        ]
        const chunks = typeof scripted === 'function' ? await scripted(options) : scripted
        for await (const chunk of chunks) {
          if (chunk instanceof Error) throw chunk
          yield structuredClone(chunk)
        }
      }
    }
    root.llm.registerAdapter([provider], new FakeAdapter())
  }
  const fiber = await root.plugin(modelFuse, { cooldownMinutes: 30, rateLimitCooldownSeconds: 60, ...config })
  mounted = fiber
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(route, 'Host plugin must register its authenticated webServer route')
  const call = (method, relative, body) => new Promise((resolve, reject) => {
    const hasBody = body !== undefined
    const request = Readable.from(hasBody ? [Buffer.from(JSON.stringify(body))] : [])
    request.method = method
    request.url = '/api/model-fuse' + relative
    request.headers = hasBody ? { 'content-type': 'application/json' } : {}
    let status = 200
    const chunks = []
    const response = {
      headersSent: false,
      writeHead(value) { status = value; this.headersSent = true; return this },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        try { resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }) }
        catch (error) { reject(error) }
        return this
      },
    }
    Promise.resolve(route.handler(request, response)).catch(reject)
  })
  return {
    root, fiber, call, calls, temp,
    agents, defaultSaves, pressureBySession,
    stateFile: path.join(temp, 'model-fuse', 'state.json'),
    async nativeCatalog() { return root.modelController.catalog() },
    async nativeStream(model, options = {}) {
      const chunks = []
      for await (const chunk of root.llm.stream({
        provider: PROVIDER_ID, model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        ...options,
      })) chunks.push(chunk)
      return chunks
    },
  }
}

test('real DSH: each aggregate member is a native fake model; real groups stay complete; fake selection picks the first attempt', hostRuntime, async t => {
  const fuse = await boot(t, {
    'our-free-model': [
      { id: 'free-a', name: 'Free A', context: 131072 },
      { id: 'free-b', name: 'Free B', context: 131072 },
      { id: 'free-c', name: 'Free C', context: 131072 },
    ],
    premium: [{ id: 'pro', name: 'Premium Pro', context: 200000, image: true }],
  })
  const initial = await fuse.nativeCatalog()
  assert.deepEqual(initial.groups.map(g => g.id), ['our-free-model', 'premium'])
  assert.equal(initial.routableProviders.includes(PROVIDER_ID), false)
  const state = await fuse.call('GET', '/state')
  assert.equal(state.status, 200)
  assert.equal(state.body.ok, true, JSON.stringify(state.body))
  assert.deepEqual(state.body.aggregates, [])
  const inventory = await fuse.call('GET', '/inventory')
  assert.equal(inventory.status, 200, JSON.stringify(inventory.body))
  assert.deepEqual(inventory.body.groups.flatMap(g => g.models.map(m => m.id)), ['free-a', 'free-b', 'free-c', 'pro'])

  const hidden = await fuse.call('POST', '/visibility', { provider: 'our-free-model', models: ['free-a', 'free-c'], hidden: true })
  assert.equal(hidden.status, 200)
  assert.equal(hidden.body.hidden.length, 2)
  let picker = await fuse.nativeCatalog()
  // Hiding is now applied by the browser's per-session directory view, not in
  // the host catalog: an "无" session may need to keep a hidden current model.
  assert.deepEqual(picker.groups.find(g => g.id === 'our-free-model').models.map(m => m.id), ['free-a', 'free-b', 'free-c'])
  // Hiding is presentation-only: the underlying LLM catalog and explicit routing are unchanged.
  assert.equal((await fuse.root.llm.listModels('our-free-model')).length, 3)
  let direct = []
  for await (const chunk of fuse.root.llm.stream({ provider: 'our-free-model', model: 'free-a', messages: [{ role: 'user', content: [{ type: 'text', text: 'direct hidden route' }] }] })) direct.push(chunk)
  assert.equal(direct.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'hello from free-a')
  assert.equal(fuse.calls.at(-1).provider, 'our-free-model')

  const created = await fuse.call('POST', '/aggregates', { aggregate: {
    name: 'Main Pool', description: 'native integration',
    members: [{ provider: 'our-free-model', model: 'free-a' }, { provider: 'our-free-model', model: 'free-b' }, { provider: 'premium', model: 'pro' }],
  } })
  assert.equal(created.status, 200)
  const id = created.body.aggregate.id
  assert.match(id, /^[a-z0-9][a-z0-9-]*$/)
  assert.deepEqual(created.body.aggregate.members.map(m => m.provider + '/' + m.model), ['our-free-model/free-a', 'our-free-model/free-b', 'premium/pro'])
  picker = await fuse.nativeCatalog()
  const fusedGroup = picker.groups.find(g => g.id === PROVIDER_ID)
  assert.ok(fusedGroup)
  const fakeA = fakeModelId(id, { provider: 'our-free-model', model: 'free-a' })
  const fakeB = fakeModelId(id, { provider: 'our-free-model', model: 'free-b' })
  const fakePro = fakeModelId(id, { provider: 'premium', model: 'pro' })
  assert.deepEqual(fusedGroup.models.map(m => m.id), [fakeA, fakeB, fakePro])
  assert.equal(fusedGroup.models[0].name, 'Free A')
  assert.equal(fusedGroup.models[2].name, 'Premium Pro')
  assert.equal('badge' in fusedGroup.models[0], false)
  assert.equal(fusedGroup.models[0].name.includes('Main Pool'), false)
  // Hidden real members are still members of the aggregate; hiding is only a
  // "none" mode concern and must not remove fake models from the picker.
  assert.equal(fusedGroup.models.some(m => m.name.includes('Free B')), true)
  const withPool = await fuse.call('GET', '/inventory')
  assert.equal(withPool.status, 200, JSON.stringify(withPool.body))
  const capabilities = withPool.body.aggregates.find(row => row.id === id)
  assert.equal(capabilities.available, true)
  assert.equal(capabilities.vision, true)
  assert.equal(capabilities.contextWindow, 200000)
  // Every fake model advertises its own member's real window/modalities.
  const resolvedA = await fuse.root.llm.resolveModelInfo(PROVIDER_ID, fakeA)
  assert.equal(resolvedA.context.contextWindow, 131072)
  assert.deepEqual(resolvedA.inputModalities, ['text'])
  const resolvedPro = await fuse.root.llm.resolveModelInfo(PROVIDER_ID, fakePro)
  assert.equal(resolvedPro.context.contextWindow, 200000)
  assert.deepEqual(resolvedPro.inputModalities, ['text', 'image'])
  assert.equal(fuse.root.llm.providerRetryPolicy(PROVIDER_ID).maxRetries, 0)
  const prepared = await fuse.root.llm.prepareCall({ provider: PROVIDER_ID, model: fakeA })
  assert.equal(typeof prepared.stream, 'function')

  const first = await fuse.nativeStream(fakeA, { sessionId: 'native-session-1' })
  assert.equal(first.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'hello from free-a')
  assert.equal(first.at(-1).reason.kind, 'stop')
  assert.equal(fuse.calls.at(-1).provider, 'our-free-model')
  assert.equal(fuse.calls.at(-1).model, 'free-a')
  // Choosing another fake model for the same session sets a different first
  // attempt instead of pinning the session to the previous member.
  await fuse.nativeStream(fakePro, { sessionId: 'native-session-1' })
  assert.equal(fuse.calls.at(-1).provider, 'premium')
  assert.equal(fuse.calls.at(-1).model, 'pro')
  const active = await fuse.call('GET', '/state')
  const usedInventory = await fuse.call('GET', '/inventory')
  assert.deepEqual(usedInventory.body.aggregates[0].lastUsed, {
    provider: 'premium', model: 'pro', efforts: [], at: usedInventory.body.aggregates[0].lastUsed.at,
  })
  assert.equal(active.body.aggregates[0].members[0].hidden, true)

  await fuse.call('POST', '/visibility', { provider: 'our-free-model', models: ['free-a', 'free-c'], hidden: false })
  picker = await fuse.nativeCatalog()
  assert.deepEqual(picker.groups.find(g => g.id === 'our-free-model').models.map(m => m.id), ['free-a', 'free-b', 'free-c'])
  assert.deepEqual((await fuse.call('POST', '/visibility', { provider: PROVIDER_ID, models: [fakeA], hidden: true })).body.error.code, 'RESERVED_PROVIDER')
})

test('real DSH: quota wall rotates before output, cooling persists on disk, sticky member stays selected', hostRuntime, async t => {
  const fuse = await boot(t, { p1: [
    { id: 'free1', name: 'free1' }, { id: 'free2', name: 'free2' }, { id: 'bad', name: 'bad' },
  ] }, {
    free1: [{ type: 'reasoning-delta', text: 'secret reasoning of exhausted member' }, { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'usage limit reached' } } }],
    free2: [{ type: 'text-delta', text: 'served by free2' }, { type: 'usage', usage: { inputTokens: 11, outputTokens: 3 } }, { type: 'finish', reason: { kind: 'stop' } }],
    bad: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'request is too long' } } }],
  })
  const main = (await fuse.call('POST', '/aggregates', { aggregate: { name: 'Quota Pool', members: [{ provider: 'p1', model: 'free1' }, { provider: 'p1', model: 'free2' }] } })).body.aggregate
  const result = await fuse.nativeStream(main.id, { sessionId: 'native-session-quota' })
  assert.deepEqual(fuse.calls.map(c => c.model), ['free1', 'free2'])
  assert.equal(result.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'served by free2')
  assert.equal(result.filter(c => c.type === 'block-start').length, 0) // fake emits deltas only; no held reasoning leaked
  assert.equal(result.some(c => c.type === 'reasoning-delta'), false)
  assert.equal(result.some(c => c.text === 'secret reasoning of exhausted member'), false)
  assert.equal(result.filter(c => c.type === 'usage').length, 1)
  assert.equal(result.find(c => c.type === 'usage').usage.outputTokens, 3)
  assert.equal(result.at(-1).reason.kind, 'stop')

  const state = await fuse.call('GET', '/state')
  assert.deepEqual(state.body.aggregates[0].active, { provider: 'p1', model: 'free2' })
  assert.deepEqual(state.body.aggregates[0].members.map(m => m.available), [false, true])
  assert.equal(state.body.holds.length, 1)
  assert.equal(state.body.holds[0].provider, 'p1')
  assert.equal(state.body.holds[0].model, 'free1')
  assert.equal(state.body.holds[0].quota.kind, 'quota')
  assert.ok(state.body.holds[0].quota.until > state.body.holds[0].quota.since)
  // Real disk snapshot survives JSON parse and contains the hold. Persistence is
  // intentionally off the response path, so let the background flush settle.
  let raw
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      raw = JSON.parse(fs.readFileSync(fuse.stateFile, 'utf8'))
      if (raw.quotas?.[keyOf('p1', 'free1')]) break
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(raw.version, 1)
  assert.ok(raw.quotas[keyOf('p1', 'free1')])
  assert.equal(raw.quotas[keyOf('p1', 'free2')], undefined)
  assert.equal(raw.rotation[main.id].active, keyOf('p1', 'free2'))

  // Next logical turn starts at the sticky member.
  const second = await fuse.nativeStream(main.id, { sessionId: 'native-session-quota-2' })
  assert.deepEqual(fuse.calls.map(c => c.model), ['free1', 'free2', 'free2'])
  assert.equal(second.at(-1).reason.kind, 'stop')

  // Another aggregate with only the held member sees typed exhaustion; no blind retry loop.
  const onlyHeld = (await fuse.call('POST', '/aggregates', { aggregate: { name: 'Only Held', members: [{ provider: 'p1', model: 'free1' }] } })).body.aggregate
  const beforeCalls = fuse.calls.length
  const exhausted = await fuse.nativeStream(onlyHeld.id)
  assert.equal(fuse.calls.length, beforeCalls)
  assert.equal(exhausted.at(-1).reason.kind, 'error')
  assert.equal(exhausted.at(-1).reason.failure.code, 'MODEL_FUSE_EXHAUSTED')

  // Non-quota failures remain the provider's real error and never cool the member.
  const badPool = (await fuse.call('POST', '/aggregates', { aggregate: { name: 'Bad Pool', members: [{ provider: 'p1', model: 'bad' }] } })).body.aggregate
  const badResult = await fuse.nativeStream(badPool.id)
  assert.equal(badResult.at(-1).reason.kind, 'error')
  assert.equal(badResult.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  const afterBad = await fuse.call('GET', '/state')
  assert.equal(afterBad.body.holds.some(h => h.provider === 'p1' && h.model === 'bad'), false)
  assert.equal(afterBad.body.aggregates.find(a => a.id === badPool.id).active.model, 'bad')

  // A second Host instance on the same state directory uses the same cooling and sticky cursor.
  const restarted = await boot(t, { p1: [{ id: 'free1', name: 'free1' }, { id: 'free2', name: 'free2' }] }, {
    free2: [{ type: 'text-delta', text: 'after restart' }, { type: 'finish', reason: { kind: 'stop' } }],
  }, fuse.temp)
  const afterRestart = await restarted.nativeStream(main.id)
  assert.deepEqual(restarted.calls.map(c => c.model), ['free2'])
  assert.equal(afterRestart.find(c => c.type === 'text-delta').text, 'after restart')
  assert.equal(restarted.root.modelController.catalog ? true : false, true)
})

test('real DSH: after-output quota preserves text as a durable member result and uses the next member on the follow-up', hostRuntime, async t => {
  const quota = { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'out of credits' } } }
  const fuse = await boot(t, { p1: [{ id: 'free1', name: 'free1' }, { id: 'free2', name: 'free2' }] }, {
    free1: [{ type: 'reasoning-delta', text: 'plan' }, { type: 'text-delta', text: 'First half. ' }, { type: 'usage', usage: { outputTokens: 4 } }, quota],
    free2: [{ type: 'text-delta', text: 'Second half.' }, { type: 'finish', reason: { kind: 'stop' } }],
  })
  const pool = (await fuse.call('POST', '/aggregates', { aggregate: { name: 'Continue Pool', members: [{ provider: 'p1', model: 'free1' }, { provider: 'p1', model: 'free2' }] } })).body.aggregate
  const signal = new AbortController().signal
  // The native agent passes the same per-turn signal to stream() and later to
  // its turn boundary. The file-backed state holds the candidate, so an unrelated
  // idle call never carries an old in-memory marker across sessions.
  const first = await fuse.nativeStream(pool.id, { sessionId: 'native-continue', signal })
  assert.equal(first.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'First half. ')
  assert.equal(first.at(-1).reason.kind, 'stop')
  assert.equal(fuse.calls.length, 1)
  const afterFirst = await fuse.call('GET', '/state')
  assert.deepEqual(afterFirst.body.aggregates[0].active, { provider: 'p1', model: 'free2' })
  // The outer runtime has not dispatched a Session turn/end for this direct
  // llm.stream probe, so the next call models a new turn on the successor.
  const second = await fuse.nativeStream(pool.id, { sessionId: 'native-continue' })
  assert.equal(second.find(c => c.type === 'text-delta').text, 'Second half.')
  assert.deepEqual(fuse.calls.map(c => c.model), ['free1', 'free2'])
})

test('real DSH: thrown quota before visible output is transparently retried on the next member through native LLM middleware', hostRuntime, async t => {
  const fuse = await boot(t, { p1: [{ id: 'free1', name: 'free1' }, { id: 'free2', name: 'free2' }] }, {
    free1: async () => {
      const iterator = (async function* () {
        yield { type: 'reasoning-delta', text: 'private reasoning' }
        throw Object.assign(new Error('quota exceeded: credits used'), { code: 'QUOTA_EXHAUSTED', status: 429 })
      })()
      return iterator
    },
    free2: [{ type: 'text-delta', text: 'native failover worked' }, { type: 'finish', reason: { kind: 'stop' } }],
  })
  const pool = (await fuse.call('POST', '/aggregates', { aggregate: { name: 'Transparent', members: [{ provider: 'p1', model: 'free1' }, { provider: 'p1', model: 'free2' }] } })).body.aggregate
  const result = await fuse.nativeStream(pool.id)
  assert.deepEqual(fuse.calls.map(c => c.model), ['free1', 'free2'])
  assert.equal(result.some(c => c.type === 'reasoning-delta'), false)
  assert.equal(result.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'native failover worked')
  assert.equal(result.at(-1).reason.kind, 'stop')
})

test('real DSH: unloading the plugin removes the aggregate and restores native controller projection', hostRuntime, async t => {
  const fuse = await boot(t, { p1: [{ id: 'a', name: 'A' }] })
  await fuse.call('POST', '/aggregates', { aggregate: { name: 'Transient', members: [{ provider: 'p1', model: 'a' }] } })
  assert.equal((await fuse.nativeCatalog()).groups.some(g => g.id === PROVIDER_ID), true)
  await fuse.call('POST', '/visibility', { provider: 'p1', models: ['a'], hidden: true })
  const base = await fuse.nativeCatalog()
  // The host catalog keeps real groups complete; hiding is per-session in the browser.
  assert.deepEqual(base.groups.find(g => g.id === 'p1').models.map(m => m.id), ['a'])
  const cleared = await fuse.call('POST', '/visibility/clear', {})
  assert.equal(cleared.body.hidden.length, 0)
  // Unloading removes LLM adapter route and no further model-fuse provider remains.
  await fuse.fiber.dispose()
  assert.equal(fuse.root.llm.listProviders().some(p => p.id === PROVIDER_ID), false)
  const after = await fuse.nativeCatalog()
  assert.equal(after.groups.some(g => g.id === PROVIDER_ID), false)
  assert.deepEqual(after.groups.find(g => g.id === 'p1').models.map(m => m.id), ['a'])
})

test('real DSH: management API rejects invalid aggregate input with structured errors', hostRuntime, async t => {
  const fuse = await boot(t, { p1: [{ id: 'a', name: 'A' }] })
  const invalid = await fuse.call('POST', '/aggregates', { aggregate: { name: '', members: [] } })
  assert.equal(invalid.status, 400, JSON.stringify(invalid.body))
  assert.equal((await fuse.call('POST', '/aggregates', { aggregate: { name: 'Nested', members: [{ provider: PROVIDER_ID, model: 'x' }] } })).body.error.code, 'NESTED_AGGREGATE')
  assert.equal((await fuse.call('POST', '/aggregates/delete', { id: 'missing' })).status, 404)
  assert.equal((await fuse.call('GET', '/unknown')).status, 404)
  assert.equal(fuse.stateFile.startsWith(fuse.temp), true)
})

test('real DSH: configured providerName is used by the native model catalog', hostRuntime, async t => {
  const fuse = await boot(t, {
    'our-free-model': [{ id: 'free-a', name: 'Free A', context: 131072 }],
  }, {}, null, { providerName: '  模型聚合  ' })
  const created = await fuse.call('POST', '/aggregates', { aggregate: {
    name: 'Main Pool',
    members: [{ provider: 'our-free-model', model: 'free-a' }],
  } })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const catalog = await fuse.nativeCatalog()
  const group = catalog.groups.find(item => item.id === PROVIDER_ID)
  assert.ok(group)
  assert.equal(group.name, '模型聚合')
  const state = await fuse.call('GET', '/state')
  assert.equal(state.status, 200)
  assert.equal(state.body.config.providerName, '模型聚合')
})

test('real DSH: fake models expose only aggregate-configured efforts and the effort of a call stays with its selected member', hostRuntime, async t => {
  const effortsA = {
    defaultEffort: 'medium',
    efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
  }
  const effortsB = {
    defaultEffort: 'low',
    efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
  }
  const fuse = await boot(t, {
    p1: [
      { id: 'a', name: 'A', reasoning: effortsA },
      { id: 'b', name: 'B', reasoning: effortsB },
    ],
  })
  const created = await fuse.call('POST', '/aggregates', { aggregate: {
    name: 'Main Pool',
    members: [
      { provider: 'p1', model: 'a', efforts: ['low', 'high'] },
      { provider: 'p1', model: 'b', efforts: ['high'] },
    ],
  } })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const id = created.body.aggregate.id
  const fakeA = fakeModelId(id, { provider: 'p1', model: 'a' })
  const fakeB = fakeModelId(id, { provider: 'p1', model: 'b' })

  const catalog = await fuse.nativeCatalog()
  const fakeModels = new Map(catalog.groups.find(group => group.id === PROVIDER_ID).models.map(model => [model.id, model]))
  // Fake models are named exactly like their real member and never carry an
  // aggregate prefix, an effort suffix or an aggregate-member badge.
  assert.equal(fakeModels.get(fakeA).name, 'A')
  assert.equal(fakeModels.get(fakeB).name, 'B')
  assert.equal(fakeModels.get(fakeA).description, undefined)
  assert.equal('badge' in fakeModels.get(fakeA), false)
  assert.equal('badge' in fakeModels.get(fakeB), false)
  // a allows low/high (its real default medium is not allowed, so the first
  // allowed effort in real order is advertised); b allows only high.
  assert.deepEqual(fakeModels.get(fakeA).reasoning.efforts.map(item => item.id), ['low', 'high'])
  assert.deepEqual(fakeModels.get(fakeA).reasoning.efforts.map(item => item.name), ['Low', 'High'])
  assert.equal(fakeModels.get(fakeA).reasoning.defaultEffort, 'low')
  assert.deepEqual(fakeModels.get(fakeB).reasoning.efforts.map(item => item.id), ['high'])
  assert.equal(fakeModels.get(fakeB).reasoning.defaultEffort, 'high')

  // The settings page reads effort names from the plugin inventory too, not
  // just ids, so each member's independent effort checkboxes are readable.
  const inventory = await fuse.call('GET', '/inventory')
  assert.equal(inventory.status, 200)
  const inventoryA = inventory.body.groups.find(group => group.id === 'p1').models.find(model => model.id === 'a')
  assert.deepEqual(inventoryA.efforts.map(item => [item.id, item.name, item.label]), [
    ['low', 'Low', 'Low'], ['medium', 'Medium', 'Medium'], ['high', 'High', 'High'],
  ])

  const before = await fuse.call('GET', `/preview?sessionId=session-effort&model=${encodeURIComponent(fakeB)}`)
  assert.equal(before.status, 200, JSON.stringify(before.body))
  const first = before.body.aggregates.find(row => row.id === id)
  assert.equal(first.next.provider, 'p1')
  assert.equal(first.next.model, 'b')
  assert.deepEqual(JSON.parse(JSON.stringify(first.next.efforts)), ['high'])
  assert.deepEqual(JSON.parse(JSON.stringify(first.next.reasoning.efforts.map(item => item.id))), ['high'])
  const stateAfterPreview = await fuse.call('GET', '/state')
  assert.equal(stateAfterPreview.body.aggregates.find(row => row.id === id).sessions, 0, 'preview must not pin or activate a model')

  // Session-level effort overrides are rejected: the allowed set lives in the
  // aggregate definition, and the choice is part of selecting a fake model.
  const fixed = await fuse.call('POST', '/effort', { sessionId: 'session-effort', provider: 'p1', model: 'a', effort: 'high' })
  assert.equal(fixed.status, 403, JSON.stringify(fixed.body))
  assert.equal(fixed.body.error.code, 'EFFORT_FIXED')

  await fuse.nativeStream(fakeA, { sessionId: 'session-effort', reasoningEffort: 'high' })
  assert.deepEqual([fuse.calls.at(-1).model, fuse.calls.at(-1).reasoningEffort], ['a', 'high'])
  // Switching the same session to fake B changes the first attempt to b; the
  // prior fake A choice does not pin the session to a.
  await fuse.nativeStream(fakeB, { sessionId: 'session-effort', reasoningEffort: 'high' })
  assert.deepEqual([fuse.calls.at(-1).model, fuse.calls.at(-1).reasoningEffort], ['b', 'high'])
  // DSH's native validation resolves an effort the selected fake model does
  // not advertise to that fake model's advertised default; b advertises high.
  await fuse.nativeStream(fakeB, { sessionId: 'session-effort', reasoningEffort: 'medium' })
  assert.deepEqual([fuse.calls.at(-1).model, fuse.calls.at(-1).reasoningEffort], ['b', 'high'])
})

test('real DSH: session-model switches one live conversation, validates targets and never saves the default', hostRuntime, async t => {
  const fuse = await boot(t, {
    p1: [
      { id: 'a', name: 'A', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] } },
      { id: 'b', name: 'B' },
    ],
  })
  const created = await fuse.call('POST', '/aggregates', { aggregate: {
    name: 'Live Pool',
    members: [{ provider: 'p1', model: 'a', efforts: ['low', 'high'] }, { provider: 'p1', model: 'b' }],
  } })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const id = created.body.aggregate.id
  const fakeA = fakeModelId(id, { provider: 'p1', model: 'a' })
  const fakeB = fakeModelId(id, { provider: 'p1', model: 'b' })
  const selections = []
  fuse.agents.set('live-1', {
    model: {
      select(selection) { selections.push(JSON.parse(JSON.stringify(selection))) },
    },
  })

  const missing = await fuse.call('POST', '/session-model', { sessionId: 'live-1', provider: PROVIDER_ID })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'INVALID_SESSION')
  const invalidFake = await fuse.call('POST', '/session-model', { sessionId: 'live-1', provider: PROVIDER_ID, model: 'missing' })
  assert.equal(invalidFake.status, 400)
  assert.equal(invalidFake.body.error.code, 'INVALID_SESSION_TARGET')
  const invalidReal = await fuse.call('POST', '/session-model', { sessionId: 'live-1', provider: 'p1', model: 'missing' })
  assert.equal(invalidReal.status, 400)
  assert.equal(invalidReal.body.error.code, 'INVALID_SESSION_TARGET')
  const offline = await fuse.call('POST', '/session-model', { sessionId: 'not-loaded', provider: PROVIDER_ID, model: fakeA })
  assert.equal(offline.status, 409)
  assert.equal(offline.body.error.code, 'SESSION_NOT_LIVE')
  const unselectable = new Map([['frozen', { model: {} }]])
  fuse.agents.set('frozen', unselectable.get('frozen'))
  const frozen = await fuse.call('POST', '/session-model', { sessionId: 'frozen', provider: PROVIDER_ID, model: fakeA })
  assert.equal(frozen.status, 409)
  assert.equal(frozen.body.error.code, 'SESSION_NOT_LIVE')
  assert.equal(selections.length, 0)

  const pickedFake = await fuse.call('POST', '/session-model', {
    sessionId: 'live-1', provider: PROVIDER_ID, model: fakeA, reasoningEffort: '  high  ',
  })
  assert.equal(pickedFake.status, 200, JSON.stringify(pickedFake.body))
  assert.equal(pickedFake.body.ok, true)
  assert.deepEqual(pickedFake.body.selected, { provider: PROVIDER_ID, model: fakeA, reasoningEffort: 'high' })
  assert.deepEqual(selections, [{ provider: PROVIDER_ID, model: fakeA, reasoningEffort: 'high' }])

  const pickedFakeNoEffort = await fuse.call('POST', '/session-model', { sessionId: 'live-1', provider: PROVIDER_ID, model: fakeB })
  assert.equal(pickedFakeNoEffort.status, 200, JSON.stringify(pickedFakeNoEffort.body))
  assert.deepEqual(pickedFakeNoEffort.body.selected, { provider: PROVIDER_ID, model: fakeB })

  const pickedReal = await fuse.call('POST', '/session-model', { sessionId: 'live-1', provider: 'p1', model: 'b' })
  assert.equal(pickedReal.status, 200, JSON.stringify(pickedReal.body))
  assert.deepEqual(pickedReal.body.selected, { provider: 'p1', model: 'b' })
  assert.deepEqual(selections, [
    { provider: PROVIDER_ID, model: fakeA, reasoningEffort: 'high' },
    { provider: PROVIDER_ID, model: fakeB },
    { provider: 'p1', model: 'b' },
  ])
  // A model switch is metadata only: it sends no upstream call and, most
  // importantly, never writes the global default selection.
  assert.equal(fuse.calls.length, 0)
  assert.deepEqual(fuse.defaultSaves, [])

  // The conversation's selected fake model still picks its configured first
  // member on the next turn.
  const answer = await fuse.nativeStream(fakeA, { sessionId: 'live-1', reasoningEffort: 'high' })
  assert.equal(answer.at(-1).reason.kind, 'stop', JSON.stringify(answer))
  assert.deepEqual([fuse.calls.at(-1).provider, fuse.calls.at(-1).model, fuse.calls.at(-1).reasoningEffort], ['p1', 'a', 'high'])
  assert.deepEqual(fuse.defaultSaves, [])
})

test('real DSH: token-meter projected prompt tokens drive context admission through sessionProjections', hostRuntime, async t => {
  const fuse = await boot(t, {
    'our-free-model': [
      { id: 'free-a', name: 'Free A', context: 200000 },
      { id: 'free-b', name: 'Free B', context: 500000 },
    ],
  })
  const created = await fuse.call('POST', '/aggregates', { aggregate: {
    name: 'Metered', members: [
      { provider: 'our-free-model', model: 'free-a' },
      { provider: 'our-free-model', model: 'free-b' },
    ],
  } })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const id = created.body.aggregate.id
  const fakeA = fakeModelId(id, { provider: 'our-free-model', model: 'free-a' })
  const session = { id: 'metered-session' }
  fuse.agents.set('metered-session', { id: 'metered-session', session, model: { current: () => ({ provider: PROVIDER_ID, model: fakeA }) } })
  fuse.pressureBySession.set(session, { projectedTokens: 350000, pressureTokens: 300000, contextWindow: 200000 })

  const chunks = await fuse.nativeStream(fakeA, {
    sessionId: 'metered-session',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(4_000_000) }] }],
  })
  assert.equal(chunks.at(-1).reason.kind, 'stop', JSON.stringify(chunks))
  assert.equal(fuse.calls.at(-1).model, 'free-b')
})
