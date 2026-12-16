import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { PROVIDER_ID } from '../lib/protocol.js'
import * as modelFuse from '../index.js'

/**
 * Full native AgentLoop integration: real Cordis, real shipped session store,
 * projections, system prompt, tools registry, AgentRegistry, AgentLoop and
 * LlmRuntime. No browser, account, network, or personal Session is involved.
 * Only the upstream LLM provider is scripted locally.
 */
const anchor = process.env.DSH_INSTALL_DIR && path.join(process.env.DSH_INSTALL_DIR, 'package.json')
const haveDsh = Boolean(anchor && fs.existsSync(anchor))
const hostRuntime = { skip: !haveDsh && 'requires installed DSH Host modules under Electron Node' }
const req = haveDsh ? createRequire(anchor) : null
const loadHost = async name => import(pathToFileURL(req.resolve(name)).href)

async function boot(t, handlers) {
  const { Context, Service } = await loadHost('@deepseek-ai/cordis')
  const { LlmRuntime, LlmAdapter } = await loadHost('@deepseek-ai/dsh-llm')
  const { SessionProjectionRegistry } = await loadHost('@deepseek-ai/dsh-session-projection')
  const { default: SessionDataService } = await loadHost('@deepseek-ai/dsh-session-data-persisted')
  const { SessionStore } = await loadHost('@deepseek-ai/dsh-session-store')
  const { default: SystemPrompt } = await loadHost('@deepseek-ai/dsh-system-prompt')
  const { default: ToolsService } = await loadHost('@deepseek-ai/dsh-tools')
  const { apply: nativeToolRegistry } = await loadHost('@deepseek-ai/dsh-tool-registry-native')
  const { default: AgentRegistry } = await loadHost('@deepseek-ai/dsh-agent')
  const { default: AgentLoop } = await loadHost('@deepseek-ai/dsh-agent-loop')

  const root = new Context()
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fuse-agent-'))
  const prev = process.env.DSH_STATE_DIR
  process.env.DSH_STATE_DIR = temp
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { await dispose() } catch { /* teardown best effort */ }
    }
    try { await root.fiber.dispose() } catch { /* already disposed */ }
    if (prev === undefined) delete process.env.DSH_STATE_DIR
    else process.env.DSH_STATE_DIR = prev
    try { await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 24, retryDelay: 50 }) }
    catch (error) { if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error?.code)) throw error }
  })

  const calls = []
  const events = []
  // Native services share a sessionData service; default no persistence means
  // everything stays in this process's memory, and is discarded on teardown.
  root.on('session/event', (session, event) => {
    events.push({ sessionId: session.id, type: event.type, data: event.data })
  })
  await root.plugin(LlmRuntime)
  await root.plugin(SessionDataService)
  await root.plugin(SessionProjectionRegistry)
  await root.plugin(SessionStore)
  await root.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: 'You are a test agent.' })
  await root.plugin(ToolsService)
  await root.plugin({ name: 'native-tool-registry', inject: ['tools'], apply: nativeToolRegistry })
  await root.plugin(AgentRegistry)
  await root.plugin(AgentLoop)
  class FakeAdapter extends LlmAdapter {
    providerInfo(id) { return { id, name: 'Scripted provider' } }
    providerRetryPolicy() { return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } }
    async listModels(id) { return [{ provider: id, id: 'free1', name: 'free1' }, { provider: id, id: 'free2', name: 'free2' }] }
    async resolveModel(id, model) { return { provider: id, id: model, name: model, context: { contextWindow: 131072 }, inputModalities: ['text'] } }
    async * stream(options) {
      calls.push({ provider: options.provider, model: options.model, messages: options.messages })
      const scripted = handlers[options.model]
      const chunks = typeof scripted === 'function' ? await scripted(options, calls.filter(c => c.model === options.model).length) : scripted
      for (const chunk of chunks) yield structuredClone(chunk)
    }
  }
  root.llm.registerAdapter(['fake'], new FakeAdapter())
  const mounted = await root.plugin(modelFuse, { cooldownMinutes: 30, rateLimitCooldownSeconds: 60 })
  disposers.push(() => mounted.dispose())
  let route
  root.webServer = { register(value) { route = value; return () => { route = undefined } } }
  // The real webServer is not part of this headless test; register the API
  // through the same service shape the actual Desktop host provides.
  const registered = await root.plugin({ name: 'test-web', apply(ctx) { ctx.provide('webServer', { register(value) { route = value; return () => { route = undefined } } }) } })
  disposers.push(() => registered.dispose())
  async function api(method, rel, body) {
    const chunks = []
    const request = {
      method, url: '/api/model-fuse' + rel, headers: body === undefined ? {} : { 'content-type': 'application/json' },
      async * [Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) },
    }
    let status
    let resolve
    const finished = new Promise(r => { resolve = r })
    await route.handler(request, { headersSent: false, writeHead(s) { status = s; this.headersSent = true }, end(chunk) { chunks.push(chunk); resolve() } })
    await finished
    return { status, body: JSON.parse(chunks.map(c => Buffer.isBuffer(c) ? c.toString('utf8') : String(c)).join('')) }
  }
  const pool = (await api('POST', '/aggregates', { aggregate: { name: '自动续写测试', members: [{ provider: 'fake', model: 'free1' }, { provider: 'fake', model: 'free2' }] } })).body.aggregate
  async function createAgent(id = 'session-fuse-native-' + Date.now()) {
    const handle = await root.agents.create({
      sessionId: id,
      meta: { cwd: temp },
      agentOptions: { provider: PROVIDER_ID, model: pool.id },
    })
    disposers.push(() => handle.dispose())
    return handle
  }
  return { root, temp, calls, events, api, pool, createAgent }
}

test('real AgentLoop: quota mid-answer auto-continues on the next member with no user input; durable log keeps attribution', hostRuntime, async t => {
  let secondFinished = false
  const fuse = await boot(t, {
    free1: [
      { type: 'reasoning-delta', index: 0, text: '内部思考' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: '内部思考' } },
      { type: 'text-delta', index: 1, text: '第一段回答，' },
      { type: 'usage', usage: { inputTokens: 31, outputTokens: 4 } },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'out of credits' } } },
    ],
    free2: async options => {
      // The second real turn must have received the previous partial answer as
      // an actual assistant message plus our durable continuation instruction.
      const history = options.messages
      const partial = history.find(m => m.role === 'assistant' && m.source?.provider === PROVIDER_ID && m.source?.model === fuse.pool.id)
      assert.ok(partial, 'second turn must see first partial assistant message in history')
      assert.match(partial.content.filter(b => b.type === 'text').map(b => b.text).join(''), /第一段回答/)
      const continuation = history.filter(m => m.role === 'user' && m.source?.kind === 'model-fuse-continuation').at(-1)
      assert.ok(continuation, 'native history must carry the durable automatic continuation message')
      assert.equal(continuation.source.form, 'notice')
      assert.match(continuation.content[0].text, /free1/)
      assert.match(continuation.content[0].text, /free2/)
      assert.match(continuation.content[0].text, /不要重复/)
      secondFinished = true
      return [
        { type: 'text-delta', index: 0, text: '第二段由下一个模型接着写完。' },
        { type: 'usage', usage: { inputTokens: 52, outputTokens: 9 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ]
    },
  })
  const handle = await fuse.createAgent()
  const agent = handle.agent
  agent.followup({ role: 'user', content: [{ type: 'text', text: '请分两段解释这个问题。' }], source: { kind: 'user' } })
  await agent.whenIdle()
  // The automatic wake is scheduled on the next macrotask after the first
  // native turn closes; wait for that second turn to settle.
  for (let i = 0; i < 100 && !secondFinished; i++) await new Promise(r => setTimeout(r, 10))
  await agent.whenIdle()
  assert.equal(secondFinished, true, 'the next member must be invoked by the native driver automatically')
  assert.deepEqual(fuse.calls.map(c => c.model), ['free1', 'free2'], 'only the original human prompt was sent; no manual continue')
  // Durable event log: one genuine human prompt, a partial assistant message
  // attributed to the aggregate, the named automatic continuation, and a
  // second assistant message from the same aggregate on the next native turn.
  const users = fuse.events.filter(e => e.type === 'user/message' && e.sessionId === agent.id)
  const assistants = fuse.events.filter(e => e.type === 'assistant/message' && e.sessionId === agent.id)
  const starts = fuse.events.filter(e => e.type === 'turn/start' && e.sessionId === agent.id)
  assert.equal(users.filter(e => e.data.source.kind === 'user').length, 1)
  assert.equal(users.filter(e => e.data.source.kind === 'model-fuse-continuation').length, 1)
  assert.equal(starts.length, 2)
  assert.equal(assistants.length, 2)
  assert.equal(assistants[0].data.message.source.provider, PROVIDER_ID)
  assert.equal(assistants[0].data.message.source.model, fuse.pool.id)
  assert.match(assistants[0].data.message.content.filter(b => b.type === 'text').map(b => b.text).join(''), /第一段回答/)
  assert.match(assistants[1].data.message.content.filter(b => b.type === 'text').map(b => b.text).join(''), /第二段/)
  assert.equal(fuse.events.some(e => e.sessionId === agent.id && e.type === 'assistant/attempt'), false)
  const state = await fuse.api('GET', '/state')
  assert.deepEqual(state.body.aggregates[0].active, { provider: 'fake', model: 'free2' })
  assert.equal(state.body.continuations.at(-1).action, 'continued')
})

test('real AgentLoop: native Stop aborts the automatic continuation turn and never retries or re-sends it', hostRuntime, async t => {
  const fuse = await boot(t, {
    free1: async options => {
      const seen = options.messages.filter(m => m.role === 'user').length
      if (seen === 1) return [
        { type: 'text-delta', index: 0, text: '中途部分。' },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', status: 429, message: 'used up' } } },
      ]
      return [{ type: 'text-delta', index: 0, text: 'second turn after stop must not run on free1' }, { type: 'finish', reason: { kind: 'stop' } }]
    },
    free2: async () => {
      // This is the continuation turn. Keep it in flight long enough to Stop.
      await new Promise(resolve => setTimeout(resolve, 80))
      return [{ type: 'text-delta', index: 0, text: 'continuation output should be aborted' }, { type: 'finish', reason: { kind: 'stop' } }]
    },
  })
  const handle = await fuse.createAgent()
  const agent = handle.agent
  agent.followup({ role: 'user', content: [{ type: 'text', text: 'original human request' }], source: { kind: 'user' } })
  // Wait until the native driver has actually entered the automatic turn.
  for (let i = 0; i < 100 && fuse.calls.length < 2; i++) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual(fuse.calls.map(c => c.model), ['free1', 'free2'])
  agent.cancel({ kind: 'user' }, { keepInbox: true })
  await agent.whenIdle()
  // Stopping an in-flight continuation aborts that turn. No further automatic
  // turn or retry may start, and nothing remains queued in the real inbox.
  await new Promise(r => setTimeout(r, 40))
  assert.deepEqual(fuse.calls.map(c => c.model), ['free1', 'free2'])
  const starts = fuse.events.filter(e => e.type === 'turn/start' && e.sessionId === agent.id)
  assert.equal(starts.length, 2, 'first native turn plus the continuation turn that was cancelled; no later automatic retry')
  const ends = fuse.events.filter(e => e.type === 'turn/end' && e.sessionId === agent.id)
  assert.equal(ends.length, 2)
  assert.equal(ends[0].data.reason.kind, 'completed')
  assert.equal(ends[1].data.reason.kind, 'aborted')
  assert.equal(ends[1].data.reason.reason.kind, 'user')
  assert.equal(agent.inbox.nextTurn.length, 0, 'no automatic message is left queued after Stop')
  const users = fuse.events.filter(e => e.type === 'user/message' && e.sessionId === agent.id)
  assert.equal(users.filter(e => e.data.source.kind === 'user').length, 1, 'only the original human prompt')
  assert.equal(users.filter(e => e.data.source.kind === 'model-fuse-continuation').length, 1, 'the automatic continuation was sent exactly once')
  const attempts = fuse.events.filter(e => e.type === 'assistant/attempt' && e.sessionId === agent.id)
  assert.equal(attempts.length, 1, 'aborted continuation produced a failed attempt, not a normal assistant answer')
  const state = await fuse.api('GET', '/state')
  assert.equal(state.body.continuations.at(-1).action, 'cancelled')
  assert.match(state.body.continuations.at(-1).reason, /^stopped/)
  assert.deepEqual(state.body.aggregates[0].active, { provider: 'fake', model: 'free2' })
})
