import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

function loadClient() {
  let definition = null
  const styles = []
  const document = {
    baseURI: 'http://127.0.0.1:31921/',
    head: {
      appendChild(node) {
        node.parentNode = this
        styles.push(node)
      },
      removeChild(node) {
        const index = styles.indexOf(node)
        if (index >= 0) styles.splice(index, 1)
        node.parentNode = null
      },
    },
    getElementById(id) {
      return styles.find(node => node.id === id) || null
    },
    createElement(tagName) {
      return { tagName, id: '', textContent: '', parentNode: null }
    },
  }
  const storage = new Map()
  const localStorage = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)) },
    removeItem: key => { storage.delete(key) },
    clear: () => { storage.clear() },
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def } } },
    document,
    localStorage,
    navigator: { language: 'zh-CN' },
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    Date,
    URL,
    Promise,
    fetch: async () => { throw new Error('fetch not configured') },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  new vm.Script(source, { filename: 'client.js' }).runInContext(sandbox)
  assert.ok(definition, 'client bundle registers with __ModuleLoader__')
  assert.equal(definition.id, 'dsh-model-fuse')
  const React = {
    Component: class {
      constructor(props) { this.props = props }
    },
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat() }
    },
    useState: value => [value, () => {}],
    useEffect: () => {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef: value => ({ current: value }),
  }
  const Menu = function DshMenu(props) { return React.createElement('dsh-menu', props) }
  const exported = definition.factory(name => {
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return { Menu }
    assert.fail(`unexpected shared module: ${name}`)
  })
  return { exported, React, document, styles, sandbox }
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

function memoryStore(initial) {
  let snapshot = { ...initial }
  const listeners = new Set()
  const emit = () => {
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      snapshot = { ...snapshot, ...next }
      emit()
    },
    update(updater) {
      const draft = { ...snapshot }
      updater(draft)
      snapshot = draft
      emit()
    },
  }
}

const plain = value => JSON.parse(JSON.stringify(value))

test('client bundle parses, registers settings, a compact input-right aggregate selector and the image guard dock, with no quota UI', () => {
  const { exported, styles } = loadClient()
  const registered = []
  const ctx = {
    slots: {
      inject(name, callback) { callback() },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    get() { return undefined },
    inject(deps, callback) {
      const list = Array.from(deps)
      if (list.join(',') === 'remote,remote.account') {
        callback({ remote: { account: { getBalance: async () => ({ ok: true, value: null }) } } })
      } else if (list.join(',') === 'modelDirectories') {
        callback({ modelDirectories: { directoryFor() { throw new Error('not used in registration test') } } })
      } else {
        assert.fail(`unexpected injected services: ${list.join(',')}`)
      }
    },
    effect(fn) { fn() },
  }
  exported.apply(ctx)
  const names = registered.map(item => item.options.name).sort()
  assert.deepEqual(names, ['conversation.input.dock', 'conversation.input.right', 'settings.section'])
  const guard = registered.find(item => item.options.name === 'conversation.input.dock' && item.options.id === 'model-fuse-image-guard')
  const aggregate = registered.find(item => item.options.name === 'conversation.input.right' && item.options.id === 'model-fuse-aggregate-selector')
  assert.ok(guard, 'image guard dock is registered')
  assert.ok(aggregate, 'independent aggregate selector is registered before the native model selector')
  assert.equal(aggregate.options.order, 10)
  assert.equal(registered.some(item => item.options.name === 'conversation.input.dock' && item.options.id === 'model-fuse-aggregate-selector'), false, 'aggregate selector no longer occupies the full-width dock')
  assert.equal(typeof guard.options.inject, 'function')
  assert.equal(typeof aggregate.options.inject, 'function')
  assert.equal(typeof aggregate.component, 'function')
  const injected = aggregate.options.inject('session-1')
  assert.equal(injected.sessionId, 'session-1')
  assert.equal(typeof injected.switchSessionModel, 'function')
  assert.equal(typeof guard.options.inject('session-1').sessionId, 'string')
  assert.ok(styles.some(node => node.id === 'model-fuse-dock-style'), 'dock styles are installed')
  assert.equal(registered.some(item => String(item.options.id).includes('quota')), false, 'no quota slot remains')
  assert.equal(registered.some(item => String(item.options.name).includes('model.options') || String(item.options.name).includes('model.pane')), false, 'native model menu is left to the host')
})

test('aggregate selector menu contains only 无聚合 and enabled aggregate names', () => {
  const { exported } = loadClient()
  const t = exported.__test
  const options = t.aggregateMenuOptions({
    aggregates: [
      { id: 'main', name: '主力模型池', enabled: true, members: [{ process: 'a' }, { process: 'b' }], lastUsed: { provider: 'p', model: 'm' } },
      { id: 'backup', name: '备用池', enabled: true, members: [{ process: 'c' }] },
      { id: 'off', name: '停用池', enabled: false, members: [{ process: 'd' }] },
      { id: 'empty', name: '空池', enabled: true, members: [] },
    ],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(options)), [
    { value: '', label: '无聚合' },
    { value: 'main', label: '主力模型池' },
    { value: 'backup', label: '备用池' },
  ])
  assert.equal(options.some(option => /（|\(|成员|最近实际使用|原生模型/.test(option.label)), false)
  assert.equal(options.every(option => Object.keys(option).sort().join(',') === 'label,value'), true)

  const items = t.aggregateMenuItems({
    aggregates: [
      { id: 'main', name: '主力模型池', enabled: true, members: [{ process: 'a' }] },
      { id: 'off', name: '停用池', enabled: false, members: [{ process: 'd' }] },
    ],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(items)), [
    { id: t.NO_AGGREGATE_ITEM, label: '无聚合' },
    { id: 'main', label: '主力模型池' },
  ])
  assert.equal(t.NO_AGGREGATE_ITEM, '__none__')
})

test('session model requests post only to the session endpoint and carry reasoning effort', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  const calls = []
  sandbox.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return jsonResponse({ ok: true, selected: { provider: 'model-fuse', model: 'pool--a', reasoningEffort: 'high' } })
  }
  const selected = await t.requestSessionModel('session-1', { provider: 'model-fuse', model: 'pool--a', reasoningEffort: 'high' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/api/model-fuse/session-model')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    sessionId: 'session-1', provider: 'model-fuse', model: 'pool--a', reasoningEffort: 'high',
  })
  assert.deepEqual(JSON.parse(JSON.stringify(selected)), { provider: 'model-fuse', model: 'pool--a', reasoningEffort: 'high' })

  calls.length = 0
  await t.requestSessionModel('session-2', { provider: 'p', model: 'm', reasoningEffort: '  ' })
  assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'session-2', provider: 'p', model: 'm' })

  sandbox.fetch = async () => jsonResponse({ error: { code: 'SESSION_NOT_LIVE', message: '会话已结束' } }, 409)
  await assert.rejects(() => t.requestSessionModel('session-3', { provider: 'p', model: 'm' }), error => {
    assert.equal(error.code, 'SESSION_NOT_LIVE')
    assert.equal(error.status, 409)
    return true
  })
})

test('image guard helpers match the host capability contract and exclude hidden or held members', () => {
  const { exported } = loadClient()
  const t = exported.__test
  const state = {
    providerId: 'model-fuse',
    now: 1_800_000_000_000,
    hidden: [JSON.stringify(['text-provider', 'hidden-vision'])],
    aggregates: [],
    holds: [
      { provider: 'text-provider', model: 'cooling-vision', quota: { until: 1_800_000_060_000 } },
      { provider: 'risk-provider', model: null, providerWide: true, quota: { until: null } },
      { provider: 'vision', model: 'expired', quota: { until: 1_799_999_999_000 } },
    ],
  }
  const inventory = {
    groups: [
      {
        id: 'text-provider', name: 'Text Provider', models: [
          { id: 'text-only', name: 'Text Only', vision: false },
          { id: 'vision-local', name: 'Vision Local', vision: true },
          { id: 'hidden-vision', name: 'Hidden Vision', vision: true },
          { id: 'cooling-vision', name: 'Cooling Vision', vision: true },
        ],
      },
      {
        id: 'vision', name: 'Vision Provider', models: [
          { id: 'v', name: 'V', vision: true },
          { id: 'expired', name: 'Expired Hold', vision: true },
        ],
      },
      {
        id: 'risk-provider', name: 'Risk Provider', models: [{ id: 'risk-v', name: 'Risk Vision', vision: true }],
      },
    ],
    aggregates: [
      { id: 'pool-v', name: 'Vision Pool', available: true, vision: true, contextWindow: 256000,
        members: [{ fakeId: 'pool-v--v', provider: 'vision', model: 'v' }] },
      { id: 'pool-text', name: 'Text Pool', available: true, vision: false,
        members: [{ fakeId: 'pool-text--text', provider: 'text-provider', model: 'text-only' }] },
      { id: 'pool-down', name: 'Down Pool', available: false, vision: true,
        members: [{ fakeId: 'pool-down--v', provider: 'vision', model: 'v' }] },
      { id: 'pool-r', name: 'Risk Pool', available: true, vision: true,
        members: [{ fakeId: 'pool-r--risk', provider: 'risk-provider', model: 'risk-v' }] },
    ],
  }

  const textSelection = { provider: 'text-provider', model: 'text-only' }
  assert.deepEqual(JSON.parse(JSON.stringify(t.modelCapability(textSelection, state, inventory))), {
    known: true, aggregate: false, vision: false,
  })
  assert.equal(t.modelCapability({ provider: 'text-provider', model: 'vision-local' }, state, inventory).vision, true)
  assert.equal(t.modelCapability({ provider: 'text-provider', model: 'unknown' }, state, inventory).known, false)
  assert.equal(t.modelCapability({ provider: 'model-fuse', model: 'pool-v--v' }, state, inventory).vision, true)
  assert.equal(t.modelCapability({ provider: 'model-fuse', model: 'pool-text--text' }, state, inventory).vision, false)
  assert.equal(t.modelCapability({ provider: 'model-fuse', model: 'pool-down--v' }, state, inventory).vision, false)
  assert.equal(t.modelCapability({ provider: 'model-fuse', model: 'pool-v--v' }, state, { ...inventory, aggregates: undefined }).known, false)

  assert.equal(t.memberIsHeld(state, 'text-provider', 'cooling-vision'), true)
  assert.equal(t.memberIsHeld(state, 'risk-provider', 'risk-v'), true)
  assert.equal(t.memberIsHeld(state, 'vision', 'v'), false)
  assert.equal(t.memberIsHeld(state, 'vision', 'expired'), false)

  const candidates = t.imageSwitchCandidates(state, inventory, textSelection)
  const keys = candidates.map(item => item.key)
  assert.deepEqual(JSON.parse(JSON.stringify(keys)), [
    JSON.stringify(['text-provider', 'vision-local']),
    JSON.stringify(['vision', 'v']),
    JSON.stringify(['vision', 'expired']),
  ])
  // Same-provider alternates come first; hidden/cooling/provider-held models never appear.
  assert.equal(candidates[0].provider, 'text-provider')
  assert.ok(!keys.includes(JSON.stringify(['text-provider', 'hidden-vision'])))
  assert.ok(!keys.includes(JSON.stringify(['text-provider', 'cooling-vision'])))
  assert.ok(!keys.includes(JSON.stringify(['risk-provider', 'risk-v'])))
  assert.ok(!keys.some(key => JSON.parse(key)[0] === 'model-fuse'))

  assert.equal(t.selectionLabel({ provider: 'model-fuse', model: 'pool-v--v' }, { ...state, config: { providerName: '模型聚合' } }, inventory), 'Vision Provider · V')
  assert.equal(t.selectionLabel(textSelection, state, inventory), 'Text Provider · Text Only')
  assert.equal(t.selectionLabel(null, state, inventory), '')
})

test('per-session directory view shows only one aggregate mode or unhidden real models and retains a hidden current model', () => {
  const { exported } = loadClient()
  const t = exported.__test
  const key = (provider, model) => JSON.stringify([provider, model])
  const plain = value => JSON.parse(JSON.stringify(value))
  const update = (hidden, aggregates) => t.updateDirectoryFilterState({
    providerId: 'model-fuse', hidden, aggregates,
  })
  update([key('p', 'a'), key('p', 'b')], [
    { id: 'pool', name: 'Pool', enabled: true, members: [
      { provider: 'p', model: 'a', fakeId: 'pool--a' }, { provider: 'p', model: 'b', fakeId: 'pool--b' },
      { provider: 'q', model: 'x', fakeId: 'pool--x' },
    ] },
    { id: 'off', name: 'Off', enabled: false, members: [{ provider: 'p', model: 'a', fakeId: 'off--a' }] },
  ])
  const base = {
    groups: [
      { id: 'p', name: 'P', models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
      { id: 'q', name: 'Q Real', models: [{ id: 'x' }] },
      { id: 'model-fuse', name: 'Fuse', models: [{ id: 'pool--a' }, { id: 'pool--b' }, { id: 'pool--x' }, { id: 'off--a' }] },
    ],
    failures: [],
  }
  const fakeSelection = { provider: 'model-fuse', model: 'pool--b' }
  const aggregateView = t.directoryView('s1', { ...base, current: fakeSelection })
  // Fake models stay grouped under the real provider's own id and name.
  assert.deepEqual(plain(aggregateView.groups.map(group => group.id)), ['p', 'q'])
  assert.deepEqual(plain(aggregateView.groups.map(group => group.name)), ['P', 'Q Real'])
  assert.deepEqual(plain(aggregateView.groups[0].models.map(model => model.id)), ['pool--a', 'pool--b'])
  assert.deepEqual(plain(aggregateView.groups[1].models.map(model => model.id)), ['pool--x'])
  assert.deepEqual(plain(aggregateView.current), { provider: 'p', model: 'pool--b' })
  assert.equal(aggregateView.routable, true)
  assert.equal(aggregateView.groups.some(group => group.id === 'model-fuse'), false)
  // Selecting a fake model of a disabled aggregate is not aggregate mode:
  // nothing from model-fuse is shown and the "none" real-model rules apply.
  const otherFake = t.directoryView('s1', { ...base, current: { provider: 'model-fuse', model: 'off--a' } })
  assert.deepEqual(plain(otherFake.groups.map(group => group.id)), ['p', 'q'])
  assert.deepEqual(plain(otherFake.groups[0].models.map(model => model.id)), ['c'])
  assert.equal(otherFake.routable, false)

  // "None" mode: hidden removes only non-current real models, and never keeps
  // the aggregate section around, even if another aggregate is enabled.
  const noneCurrentHidden = t.directoryView('s2', { ...base, current: { provider: 'p', model: 'a' } })
  assert.deepEqual(plain(noneCurrentHidden.groups.map(group => group.id)), ['p', 'q'])
  assert.deepEqual(plain(noneCurrentHidden.groups[0].models.map(model => model.id)), ['a', 'c'])
  assert.equal(noneCurrentHidden.routable, true)
  assert.equal(noneCurrentHidden.groups.find(group => group.id === 'p').models.some(model => model.id === 'b'), false)
  assert.deepEqual(plain(noneCurrentHidden.groups[1].models.map(model => model.id)), ['x'])
  const noneCurrentVisible = t.directoryView('s3', { ...base, current: { provider: 'p', model: 'c' } })
  assert.deepEqual(plain(noneCurrentVisible.groups[0].models.map(model => model.id)), ['c'])

  // Pending selection (switch in flight) drives the view like the current one.
  const pendingAggregate = t.directoryView('s4', { ...base, current: { provider: 'p', model: 'c' }, pending: fakeSelection })
  assert.deepEqual(plain(pendingAggregate.groups.map(group => group.id)), ['p', 'q'])
  assert.deepEqual(plain(pendingAggregate.pending), { provider: 'p', model: 'pool--b' })

  // Disabling/deleting every aggregate restores hidden filtering for "none";
  // a stale fake-model current selection has no aggregate section to show.
  update([key('p', 'a')], [])
  const noAggregates = t.directoryView('s5', { ...base, current: { provider: 'model-fuse', model: 'pool--a' } })
  assert.deepEqual(plain(noAggregates.groups.map(group => group.id)), ['p', 'q'])
  assert.deepEqual(plain(noAggregates.groups[0].models.map(model => model.id)), ['b', 'c'])
  assert.equal(noAggregates.routable, false)
})

test('fake model helpers use the aggregate member identity for capability labels and image switches', () => {
  const { exported } = loadClient('5.0.0-fixture')
  const t = exported.__test
  const selection = { provider: 'model-fuse', model: 'pool--b' }
  const state = {
    providerId: 'model-fuse',
    aggregates: [{
      id: 'pool', name: 'Pool', enabled: true, members: [
        { provider: 'p', model: 'a', fakeId: 'pool--a', efforts: ['high'] },
        { provider: 'p', model: 'b', fakeId: 'pool--b', efforts: [] },
      ],
    }],
    hidden: [JSON.stringify(['p', 'a'])],
  }
  const inventory = {
    groups: [{ id: 'p', name: 'Real Provider', models: [
      { id: 'a', name: 'Alpha', vision: false },
      { id: 'b', name: 'Beta', vision: true },
    ] }],
    aggregates: [{
      id: 'pool', name: 'Pool', available: true, vision: true, contextWindow: 128000,
      members: [
        { provider: 'p', model: 'a', fakeId: 'pool--a' },
        { provider: 'p', model: 'b', fakeId: 'pool--b' },
      ],
      lastUsed: { provider: 'p', model: 'a', at: 10 },
    }],
  }
  const capability = t.modelCapability(selection, state, inventory)
  assert.equal(capability.known, true)
  assert.equal(capability.aggregate, true)
  assert.equal(capability.vision, true)
  assert.equal(capability.contextWindow, 128000)

  // An image draft on an aggregate may switch to a concrete visible vision
  // model; candidates never contain legacy aggregate ids.
  const candidates = t.imageSwitchCandidates(state, inventory, selection)
  assert.deepEqual(JSON.parse(JSON.stringify(candidates.map(item => [item.provider, item.model]))), [['p', 'b']])
  assert.equal(candidates.some(item => item.provider === 'model-fuse'), false)
  assert.equal(t.selectionLabel(selection, state, inventory), 'Real Provider · Beta')
})

test('session directory selection keeps native store transitions and reports typed failures', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  const store = memoryStore({
    current: { provider: 'p', model: 'a' }, groups: [], status: 'ready', pending: null, error: null,
  })
  const real = { store }
  const observed = []
  const originalUpdate = store.update
  store.update = updater => {
    originalUpdate(updater)
    const snapshot = store.getSnapshot()
    observed.push({ status: snapshot.status, pending: snapshot.pending, error: snapshot.error })
  }
  let fail = false
  sandbox.fetch = async (url, init) => {
    assert.equal(String(url), '/api/model-fuse/session-model')
    const body = JSON.parse(init.body)
    assert.equal(body.sessionId, 's1')
    if (fail) return jsonResponse({ error: { code: 'SESSION_NOT_LIVE', message: '会话已结束' } }, 409)
    store.set({ current: { provider: body.provider, model: body.model } })
    return jsonResponse({ ok: true, selected: { provider: body.provider, model: body.model } })
  }

  const saved = await t.selectDirectoryViaSession(real, 's1', { provider: 'model-fuse', model: 'pool--a', reasoningEffort: 'high' })
  assert.equal(saved.ok, true)
  assert.equal(observed.length, 2)
  assert.equal(observed[0].status, 'selecting')
  assert.equal(observed[0].pending.provider, 'model-fuse')
  assert.equal(observed[1].status, 'ready')
  assert.equal(observed[1].pending, null)
  assert.equal(observed[1].error, null)

  fail = true
  const failed = await t.selectDirectoryViaSession(real, 's1', { provider: 'model-fuse', model: 'pool--a' })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'SESSION_NOT_LIVE')
  const last = observed[observed.length - 1]
  assert.equal(last.status, 'error')
  assert.equal(last.pending, null)
  assert.match(last.error, /SESSION_NOT_LIVE/)
})

test('wrapped directory replaces the store, forwards native transitions and switches fake members only for the session', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  const groups = [
    { id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] },
    { id: 'model-fuse', name: 'Model Fuse', models: [{ id: 'pool--a' }, { id: 'pool--b' }, { id: 'pool--c' }] },
  ]
  t.updateDirectoryFilterState({
    providerId: 'model-fuse',
    hidden: [],
    aggregates: [{
      id: 'pool', name: 'Pool', enabled: true,
      members: [
        { provider: 'p', model: 'a', fakeId: 'pool--a' },
        { provider: 'p', model: 'b', fakeId: 'pool--b' },
      ],
    }],
  })
  const base = memoryStore({
    current: { provider: 'p', model: 'a' }, groups, status: 'ready', pending: null, error: null,
  })
  const nativeSelects = []
  let loadCount = 0
  const real = {
    store: base,
    async load() {
      loadCount += 1
      return this.store.getSnapshot()
    },
    async select(selection) {
      nativeSelects.push(selection)
      this.store.update(store => { store.status = 'selecting'; store.pending = selection })
      this.store.set({ current: { ...selection }, status: 'ready', pending: null, error: null })
      return { ok: true }
    },
  }
  const originalDirectoryFor = () => real
  const service = { directoryFor: originalDirectoryFor }
  t.patchDirectoryFor(service)
  try {
    const wrapped = service.directoryFor('s1')
    assert.notEqual(wrapped, real)
    assert.equal(real.store, wrapped.store, 'the base directory writes through the derived store')
    assert.notEqual(real.store, base)
    assert.equal(typeof wrapped.store.set, 'function')
    assert.equal(typeof wrapped.store.update, 'function')
    let notifications = 0
    const unsubscribe = wrapped.store.subscribe(() => { notifications += 1 })
    base.set({ current: { provider: 'p', model: 'b' } })
    assert.ok(notifications >= 1, 'base store changes refresh the derived view')
    assert.deepEqual(plain(wrapped.store.getSnapshot().current), { provider: 'p', model: 'b' })

    const loaded = await wrapped.load()
    assert.equal(loadCount, 1)
    assert.ok(Array.isArray(loaded.groups))

    const requests = []
    sandbox.fetch = async (url, init) => {
      assert.equal(String(url), '/api/model-fuse/session-model')
      const body = JSON.parse(init.body)
      requests.push(body)
      base.set({ current: { provider: body.provider, model: body.model }, status: 'ready', pending: null })
      return jsonResponse({ ok: true, selected: { provider: body.provider, model: body.model } })
    }
    // The view exposes fake models under their real provider; selection must
    // normalize that provider back to the host's model-fuse route.
    const result = await wrapped.select({ provider: 'p', model: 'pool--b', reasoningEffort: 'high' })
    assert.equal(result.ok, true)
    assert.deepEqual(requests, [{ sessionId: 's1', provider: 'model-fuse', model: 'pool--b', reasoningEffort: 'high' }])
    assert.equal(nativeSelects.length, 0, 'fake members never call the native save-default selector')
    assert.deepEqual(plain(wrapped.store.getSnapshot().current), { provider: 'p', model: 'pool--b' })
    assert.deepEqual(plain(wrapped.store.getSnapshot().groups.map(group => group.id)), ['p'])
    assert.equal(wrapped.store.getSnapshot().groups[0].name, 'P')
    assert.deepEqual(plain(wrapped.store.getSnapshot().groups[0].models.map(model => model.id)), ['pool--a', 'pool--b'])
    assert.equal(wrapped.store.getSnapshot().status, 'ready')
    assert.equal(wrapped.store.getSnapshot().pending, null)

    // Raw host-shaped selections keep working too (e.g. older callers using
    // provider "model-fuse").
    const rawShaped = await wrapped.select({ provider: 'model-fuse', model: 'pool--a' })
    assert.equal(rawShaped.ok, true)
    assert.deepEqual(requests[1], { sessionId: 's1', provider: 'model-fuse', model: 'pool--a' })
    assert.equal(nativeSelects.length, 0)
    assert.deepEqual(plain(wrapped.store.getSnapshot().current), { provider: 'p', model: 'pool--a' })

    const realResult = await wrapped.select({ provider: 'p', model: 'b' })
    assert.equal(realResult.ok, true)
    assert.deepEqual(nativeSelects, [{ provider: 'p', model: 'b' }])
    assert.deepEqual(plain(wrapped.store.getSnapshot().groups.map(group => group.id)), ['p'])
    unsubscribe()
  } finally {
    t.disposeDirectoryPatch()
  }
  assert.equal(real.store, base, 'the original store is restored on dispose')
  assert.equal(service.directoryFor, originalDirectoryFor, 'the original directoryFor is restored on dispose')
})

test('Cordis-style traceable service directoryFor is wrapped once and keeps aggregate models visible', async () => {
  const { exported } = loadClient()
  const t = exported.__test
  const groups = [
    { id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] },
    { id: 'model-fuse', name: 'Model Fuse', models: [{ id: 'pool--a' }, { id: 'pool--b' }] },
  ]
  t.updateDirectoryFilterState({
    providerId: 'model-fuse',
    hidden: [],
    aggregates: [{
      id: 'pool', name: 'Pool', enabled: true,
      members: [
        { provider: 'p', model: 'a', fakeId: 'pool--a' },
        { provider: 'p', model: 'b', fakeId: 'pool--b' },
      ],
    }],
  })
  const base = memoryStore({
    current: { provider: 'model-fuse', model: 'pool--a' }, groups, status: 'ready', pending: null, error: null,
  })
  const real = {
    store: base,
    async load() { return this.store.getSnapshot() },
    async select() {},
  }
  const originalDirectoryFor = function directoryFor() { return real }
  const raw = { directoryFor: originalDirectoryFor }
  // Model the Cordis traceable service: methods read through to the raw
  // object, assignments write through to it, and the original symbol exposes
  // that same raw object.
  const service = new Proxy(raw, {
    get(target, prop) {
      if (prop === Symbol.for('cordis.original')) return target
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    set(target, prop, value) {
      Reflect.set(target, prop, value)
      return true
    },
  })
  t.patchDirectoryFor(service)
  try {
    const viaService = service.directoryFor('s1')
    const viaRaw = raw.directoryFor('s1')
    assert.equal(viaService, viaRaw, 'the proxy and raw target share one wrapped directory')
    assert.notEqual(viaService, real)
    assert.notEqual(raw.directoryFor, originalDirectoryFor, 'the raw target is patched so proxy reads see it')
    const snapshot = viaService.store.getSnapshot()
    assert.deepEqual(plain(snapshot.current), { provider: 'p', model: 'pool--a' })
    assert.deepEqual(plain(snapshot.groups.map(group => group.id)), ['p'])
    assert.deepEqual(plain(snapshot.groups[0].models.map(model => model.id)), ['pool--a', 'pool--b'])

    // Feeding an already-derived view back through the filter must be a no-op.
    const viewedAgain = t.directoryView('s1', snapshot)
    assert.equal(viewedAgain, snapshot)
    assert.equal(viewedAgain.groups.length, 1)

    // Rewrapping the returned proxy must reuse it instead of stacking a second
    // viewStore and filtering the fake models away.
    const rewrapped = t.wrapDirectory(viaService, 's1')
    assert.equal(rewrapped, viaService)
    assert.equal(rewrapped.store.getSnapshot().groups.length, 1)
    assert.equal(service.directoryFor('s1'), viaService)
  } finally {
    t.disposeDirectoryPatch()
  }
  assert.equal(raw.directoryFor, originalDirectoryFor, 'the resolver on the raw target is restored on dispose')
  assert.equal(real.store, base, 'the original base store is restored on dispose')
})

test('stale shared model catalog is refreshed when live state is missing fake models', async () => {
  const { exported } = loadClient()
  const t = exported.__test
  const realGroups = [{ id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }] }]
  const freshCatalog = {
    groups: [
      ...realGroups,
      { id: 'model-fuse', name: 'Model Fuse', models: [{ id: 'pool--a', name: 'A' }] },
    ],
  }
  const calls = []
  const catalog = {
    store: memoryStore({ status: 'ready', value: { groups: realGroups } }),
    refresh() {
      calls.push('refresh')
      this.store.set({ status: 'loading' })
    },
    load() {
      calls.push('load')
      this.store.set({ status: 'ready', value: freshCatalog })
      return Promise.resolve()
    },
  }
  t.attachModelDirectories({ catalog })
  t.updateDirectoryFilterState({
    providerId: 'model-fuse',
    hidden: [],
    aggregates: [{
      id: 'pool', name: 'Pool', enabled: true,
      members: [{ provider: 'p', model: 'a', fakeId: 'pool--a' }],
    }],
  })
  assert.deepEqual(calls, ['refresh', 'load'])
  assert.equal(t.catalogHasFakeModels(['pool--a']), true)
  const view = t.directoryView('s1', {
    current: { provider: 'model-fuse', model: 'pool--a' },
    groups: freshCatalog.groups, status: 'ready', pending: null, error: null,
  })
  assert.deepEqual(plain(view.groups.map(group => group.id)), ['p'])
  assert.deepEqual(plain(view.groups[0].models.map(model => model.id)), ['pool--a'])
})

test('wrapped aggregate selection refreshes a stale catalog before posting the session switch', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  const realGroups = [{ id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }] }]
  const freshCatalog = {
    groups: [
      ...realGroups,
      { id: 'model-fuse', name: 'Model Fuse', models: [{ id: 'pool--a', name: 'A' }] },
    ],
  }
  const calls = []
  const catalog = {
    store: memoryStore({ status: 'ready', value: { groups: realGroups } }),
    refresh() {
      calls.push('refresh')
      this.store.set({ status: 'loading' })
    },
    load() {
      calls.push('load')
      this.store.set({ status: 'ready', value: freshCatalog })
      return Promise.resolve()
    },
  }
  t.updateDirectoryFilterState({
    providerId: 'model-fuse', hidden: [],
    aggregates: [{
      id: 'pool', name: 'Pool', enabled: true,
      members: [{ provider: 'p', model: 'a', fakeId: 'pool--a' }],
    }],
  })
  t.attachModelDirectories({ catalog })
  const base = memoryStore({
    current: { provider: 'p', model: 'a' }, groups: realGroups,
    status: 'ready', pending: null, error: null,
  })
  const nativeSelects = []
  const real = {
    store: base,
    async load() { return this.store.getSnapshot() },
    async select(selection) { nativeSelects.push(selection) },
  }
  const requests = []
  sandbox.fetch = async (url, init) => {
    calls.push('fetch')
    assert.equal(String(url), '/api/model-fuse/session-model')
    const body = JSON.parse(init.body)
    requests.push(body)
    base.set({
      current: { provider: body.provider, model: body.model },
      groups: freshCatalog.groups, status: 'ready', pending: null,
    })
    return jsonResponse({ ok: true, selected: { provider: body.provider, model: body.model } })
  }
  try {
    const wrapped = t.wrapDirectory(real, 's1')
    const result = await wrapped.select({ provider: 'p', model: 'pool--a' })
    assert.equal(result.ok, true)
    assert.deepEqual(calls, ['refresh', 'load', 'fetch'])
    assert.deepEqual(requests, [{ sessionId: 's1', provider: 'model-fuse', model: 'pool--a' }])
    assert.equal(nativeSelects.length, 0)
    const snapshot = wrapped.store.getSnapshot()
    assert.deepEqual(plain(snapshot.groups.map(group => group.id)), ['p'])
    assert.deepEqual(plain(snapshot.current), { provider: 'p', model: 'pool--a' })
    assert.equal(snapshot.routable, true)
  } finally {
    t.disposeDirectoryPatch()
  }
})

test('wrapped directory heals a stale catalog when a session enters aggregate mode outside the dock', async () => {
  const { exported } = loadClient()
  const t = exported.__test
  const realGroups = [{ id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }] }]
  const freshCatalog = {
    groups: [
      ...realGroups,
      { id: 'model-fuse', name: 'Model Fuse', models: [{ id: 'pool--a', name: 'A' }] },
    ],
  }
  const calls = []
  const catalog = {
    store: memoryStore({ status: 'ready', value: { groups: realGroups } }),
    refresh() {
      calls.push('refresh')
      this.store.set({ status: 'loading' })
    },
    load() {
      calls.push('load')
      this.store.set({ status: 'ready', value: freshCatalog })
      return Promise.resolve()
    },
  }
  t.updateDirectoryFilterState({
    providerId: 'model-fuse', hidden: [],
    aggregates: [{
      id: 'pool', name: 'Pool', enabled: true,
      members: [{ provider: 'p', model: 'a', fakeId: 'pool--a' }],
    }],
  })
  t.attachModelDirectories({ catalog })
  const base = memoryStore({
    current: { provider: 'p', model: 'a' }, groups: realGroups,
    status: 'ready', pending: null, error: null,
  })
  const real = {
    store: base,
    async load() { return this.store.getSnapshot() },
    async select() {},
  }
  try {
    const wrapped = t.wrapDirectory(real, 's1')
    base.set({ current: { provider: 'model-fuse', model: 'pool--a' } })
    assert.deepEqual(calls, ['refresh', 'load'])
    base.set({ groups: freshCatalog.groups })
    const snapshot = wrapped.store.getSnapshot()
    assert.deepEqual(plain(snapshot.groups.map(group => group.id)), ['p'])
    assert.deepEqual(plain(snapshot.current), { provider: 'p', model: 'pool--a' })
    assert.equal(snapshot.routable, true)
  } finally {
    t.disposeDirectoryPatch()
  }
})

test('aggregate switch is rejected when refreshing the catalog still cannot expose the fake model', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  const realGroups = [{ id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }] }]
  const catalog = {
    store: memoryStore({ status: 'ready', value: { groups: realGroups } }),
    refresh() { this.store.set({ status: 'loading' }) },
    load() {
      this.store.set({ status: 'ready', value: { groups: realGroups } })
      return Promise.resolve()
    },
  }
  t.updateDirectoryFilterState({
    providerId: 'model-fuse', hidden: [],
    aggregates: [{
      id: 'pool', name: 'Pool', enabled: true,
      members: [{ provider: 'p', model: 'a', fakeId: 'pool--a' }],
    }],
  })
  t.attachModelDirectories({ catalog })
  const base = memoryStore({
    current: { provider: 'p', model: 'a' }, groups: realGroups,
    status: 'ready', pending: null, error: null,
  })
  const real = {
    store: base,
    async load() { return this.store.getSnapshot() },
    async select() {},
  }
  let fetchCount = 0
  sandbox.fetch = async () => {
    fetchCount += 1
    throw new Error('must not request a model switch with an invisible aggregate')
  }
  try {
    const wrapped = t.wrapDirectory(real, 's1')
    const result = await wrapped.select({ provider: 'p', model: 'pool--a' })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'CATALOG_STALE')
    assert.equal(fetchCount, 0)
    assert.equal(base.getSnapshot().status, 'error')
    assert.match(base.getSnapshot().error, /模型目录尚未刷新/)
    assert.deepEqual(plain(base.getSnapshot().current), { provider: 'p', model: 'a' })
  } finally {
    t.disposeDirectoryPatch()
  }
})

test('directory migrations stay in the same aggregate or fall back to the session real model via the session endpoint', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  const groups = [
    { id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] },
    { id: 'model-fuse', name: 'Model Fuse', models: [{ id: 'pool--a' }, { id: 'pool--b' }, { id: 'pool--c' }] },
  ]
  t.updateDirectoryFilterState({
    providerId: 'model-fuse',
    hidden: [],
    aggregates: [{
      id: 'pool', name: 'Pool', enabled: true,
      members: [
        { provider: 'p', model: 'a', fakeId: 'pool--a' },
        { provider: 'p', model: 'b', fakeId: 'pool--b' },
      ],
    }],
  })
  const base = memoryStore({
    current: { provider: 'p', model: 'a' }, groups, status: 'ready', pending: null, error: null,
  })
  const nativeSelects = []
  const real = {
    store: base,
    async load() { return this.store.getSnapshot() },
    async select(selection) { nativeSelects.push(selection) },
  }
  const service = { directoryFor: () => real }
  t.patchDirectoryFor(service)
  const tick = () => new Promise(resolve => setTimeout(resolve, 0))
  try {
    service.directoryFor('s1')
    const requests = []
    sandbox.fetch = async (url, init) => {
      assert.equal(String(url), '/api/model-fuse/session-model')
      const body = JSON.parse(init.body)
      requests.push(body)
      base.set({ current: { provider: body.provider, model: body.model }, status: 'ready', pending: null })
      return jsonResponse({ ok: true, selected: { provider: body.provider, model: body.model } })
    }
    // Enter and leave aggregate mode so p/a is remembered as this session's real model.
    base.set({ current: { provider: 'model-fuse', model: 'pool--b' } })
    await tick()
    base.set({ current: { provider: 'p', model: 'a' } })
    await tick()
    base.set({ current: { provider: 'model-fuse', model: 'pool--b' } })
    await tick()
    assert.equal(requests.length, 0)

    // Editing the aggregate removes pool--b: the same aggregate's new default fake member takes over.
    t.updateDirectoryFilterState({
      providerId: 'model-fuse',
      hidden: [],
      aggregates: [{
        id: 'pool', name: 'Pool', enabled: true,
        members: [{ provider: 'p', model: 'b', fakeId: 'pool--c' }],
      }],
    })
    await tick()
    assert.deepEqual(requests, [{ sessionId: 's1', provider: 'model-fuse', model: 'pool--c' }])
    assert.equal(nativeSelects.length, 0)
    assert.deepEqual(plain(base.getSnapshot().current), { provider: 'model-fuse', model: 'pool--c' })

    // Deleting the aggregate falls back to the session's last real model.
    t.updateDirectoryFilterState({ providerId: 'model-fuse', hidden: [], aggregates: [] })
    await tick()
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1], { sessionId: 's1', provider: 'p', model: 'a' })
    assert.equal(nativeSelects.length, 0)
  } finally {
    t.disposeDirectoryPatch()
  }
})

test('plugin snapshot reads only state and inventory, and aggregate state updates publish a live event', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  const urls = []
  sandbox.fetch = async url => {
    const target = String(url)
    urls.push(target)
    if (target === '/api/model-fuse/state') {
      return jsonResponse({
        ok: true, providerId: 'model-fuse', hidden: [],
        aggregates: [
          { id: 'pool', name: 'Pool', enabled: true, members: [{ provider: 'p', model: 'a', fakeId: 'pool--a' }] },
          { id: 'off', name: 'Off', enabled: false, members: [{ provider: 'p', model: 'a', fakeId: 'off--a' }] },
        ],
      })
    }
    if (target === '/api/model-fuse/inventory') {
      return jsonResponse({ ok: true, groups: [{ id: 'p', name: 'P', models: [{ id: 'a', name: 'A' }] }], aggregates: [] })
    }
    throw new Error(`unexpected fetch: ${target}`)
  }
  const events = []
  sandbox.CustomEvent = class {
    constructor(type, init) { this.type = type; this.detail = init && init.detail }
  }
  sandbox.window.dispatchEvent = event => { events.push(event) }

  const snapshot = await t.loadPluginSnapshot()
  assert.deepEqual(urls.sort(), ['/api/model-fuse/inventory', '/api/model-fuse/state'])
  assert.equal(snapshot.state.providerId, 'model-fuse')
  assert.equal(snapshot.inventory.groups[0].id, 'p')
  assert.deepEqual(plain(t.enabledAggregatesOf(snapshot.state).map(row => row.id)), ['pool'])
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'model-fuse:state')
  assert.equal(events[0].detail.aggregates.length, 2)
  assert.deepEqual(plain(t.directoryView('s1', { current: null, groups: snapshot.inventory.groups }).groups.map(group => group.id)), ['p'])
})

test('member effort options come from the real model inventory in both flat and nested shapes', () => {
  const { exported } = loadClient()
  const t = exported.__test
  const inventory = {
    groups: [{
      id: 'p', name: 'Provider P',
      models: [
        { id: 'a', name: 'A', reasoning: true, efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
        { id: 'b', name: 'B', reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] } },
        { id: 'c', name: 'C', reasoning: true, efforts: [] },
        { id: 'd', name: 'D' },
      ],
    }],
  }
  assert.deepEqual(plain(t.effortOptionsFor(inventory, 'p', 'a').map(effort => [effort.id, effort.name])), [['low', 'Low'], ['high', 'High']])
  assert.deepEqual(plain(t.effortOptionsFor(inventory, 'p', 'b').map(effort => effort.id)), ['medium'])
  assert.deepEqual(plain(t.effortOptionsFor(inventory, 'p', 'c')), [])
  assert.deepEqual(plain(t.effortOptionsFor(inventory, 'p', 'd')), [])
  assert.deepEqual(plain(t.effortOptionsFor(inventory, 'missing', 'a')), [])
  assert.deepEqual(plain(t.effortOptionsFor(null, 'p', 'a')), [])
})
