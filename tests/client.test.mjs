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
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def } } },
    document,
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
  const exported = definition.factory(name => {
    assert.equal(name, 'react')
    return React
  })
  return { exported, React, document, styles, sandbox }
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

test('client bundle parses, registers the settings page and model menu slots', () => {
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
  assert.deepEqual(names, ['conversation.input.dock', 'conversation.input.model.options', 'conversation.input.model.pane', 'settings.section'])
  const entry = registered.find(item => item.options.name === 'conversation.input.model.options')
  const pane = registered.find(item => item.options.name === 'conversation.input.model.pane')
  const dock = registered.find(item => item.options.name === 'conversation.input.dock')
  assert.equal(entry.options.id, 'model-fuse-quota')
  assert.equal(pane.options.key, 'model-fuse-quota')
  assert.equal(dock.options.id, 'model-fuse-image-guard')
  assert.equal(typeof dock.options.inject, 'function')
  assert.ok(styles.some(node => node.id === 'model-fuse-quota-menu-style'))

  const opened = []
  let vnode = entry.component({ openPane: target => opened.push(target) })
  while (typeof vnode.type === 'function') vnode = vnode.type(vnode.props)
  assert.equal(vnode.type, 'button')
  assert.equal(vnode.props['data-model-menu-pane'], 'model-fuse-quota')
  assert.equal(vnode.props.role, 'menuitem')
  vnode.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [{ key: 'model-fuse-quota', title: '模型与剩余额度' }])
})

test('quota helpers normalize percentage windows, credits and the current aggregate member', () => {
  const { exported } = loadClient()
  assert.ok(exported.__test, 'client exposes pure helpers for tests')
  const t = exported.__test
  const accounts = t.normalizeOfmAccounts({
    accounts: [
      {
        id: 'acc-1', provider: 'codex', label: 'work', enabled: true,
        quota: {
          status: 'ready',
          windows: [{ id: 'five_hour', name: '5h', kind: 'five_hour', remainingPercent: 64, resetsAt: '2026-12-16T20:00:00Z' }],
        },
      },
      { id: 'acc-2', provider: 'claude', enabled: false, quota: { windows: [{ id: 'weekly', remainingPercent: 20 }] } },
      { id: 'acc-3', provider: 'api', enabled: true, quota: { windows: [] } },
      { id: 'acc-4', provider: 'gemini', enabled: true, quota: { status: 'unknown', windows: [] } },
    ],
  })
  assert.equal(accounts.length, 2)
  assert.equal(accounts[0].quota.windows[0].remainingPercent, 64)
  assert.equal(accounts[1].quota.status, 'unknown')

  const credits = t.normalizeWorkBuddy({
    credits: { total: 12, expiringSoon: 2, packages: [{ packageName: '体验包', remain: 7, size: 20, monthly: true }] },
  })
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(credits), {
    total: 12, expiringSoon: 2, source: 'credits',
    packages: [{ name: '体验包', remain: 7, size: 20, monthly: true }],
  })
  const pool = t.normalizeWorkBuddy({
    pool: { accounts: [{ credits: 5, expiringSoon: 1 }, { credits: 7, expiringSoon: 0 }] },
  })
  assert.equal(pool.total, 12)
  assert.equal(pool.source, 'pool')
  assert.equal(t.normalizeWorkBuddy({ credits: {} }), null)

  const state = {
    providerId: 'model-fuse',
    aggregates: [{ id: 'fuse-1', active: { provider: 'deepseek', model: 'chat' } }],
  }
  const inventory = {
    groups: [
      { id: 'model-fuse', name: '模型聚合', models: [{ id: 'fuse-1', name: 'Fuse 快速' }] },
      { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'DeepSeek Chat' }] },
    ],
  }
  const info = t.currentModelInfo({ provider: 'model-fuse', model: 'fuse-1' }, state, inventory)
  assert.equal(info.providerName, '模型聚合')
  assert.equal(info.modelName, 'Fuse 快速')
  assert.equal(info.actual.modelName, 'DeepSeek Chat')
  assert.equal(info.actual.providerName, 'DeepSeek')
  assert.equal(t.currentModelInfo(null, state, inventory), null)
})

test('quota snapshot combines balances, percentage windows and WorkBuddy credits independently', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  sandbox.fetch = async url => {
    const target = String(url)
    if (target === '/api/model-fuse/state') return jsonResponse({ ok: true, providerId: 'model-fuse', aggregates: [] })
    if (target === '/api/model-fuse/inventory') return jsonResponse({ ok: true, groups: [] })
    if (target === '/api/our-free-model/subscriptions') {
      return jsonResponse({
        accounts: [{ id: 'acc', provider: 'codex', label: 'work', enabled: true, quota: { status: 'ready', windows: [{ id: 'five_hour', remainingPercent: 55 }] } }],
      })
    }
    if (target.startsWith('/plugins/dsh-connect-workbuddy/usage')) {
      return jsonResponse({ credits: { total: 9, expiringSoon: 0, packages: [] } })
    }
    throw new Error(`unexpected fetch: ${target}`)
  }
  const services = {
    remote: {
      account: {
        getBalance: async info => {
          assert.equal(info.version, '1.0')
          assert.equal(typeof info.timezoneOffsetSeconds, 'number')
          return {
            ok: true,
            value: {
              status: 'ready',
              value: [{ currency: 'CNY', balance: '12.30' }],
              bonusWallets: [{ currency: 'CNY', balance: '2' }],
            },
          }
        },
      },
    },
    version: '1.0',
  }
  const snapshot = await t.loadQuotaSnapshot(services)
  assert.equal(snapshot.deepseek.ok, true)
  assert.equal(snapshot.deepseek.value.wallets[0].balance, '12.30')
  assert.equal(snapshot.deepseek.value.bonus[0].balance, '2')
  assert.equal(snapshot.ofm.ok, true)
  assert.equal(snapshot.ofm.value[0].quota.windows[0].remainingPercent, 55)
  assert.equal(snapshot.workbuddy.ok, true)
  assert.equal(snapshot.workbuddy.value.total, 9)
  assert.equal(snapshot.state.providerId, 'model-fuse')
})

test('missing optional quota plugins only degrade their own section', async () => {
  const { exported, sandbox } = loadClient()
  const t = exported.__test
  sandbox.fetch = async url => {
    const target = String(url)
    if (target === '/api/model-fuse/state') return jsonResponse({ ok: true, providerId: 'model-fuse', aggregates: [] })
    if (target === '/api/model-fuse/inventory') return jsonResponse({ ok: true, groups: [] })
    if (target === '/api/our-free-model/subscriptions') return jsonResponse({ error: { message: 'not found' } }, 404)
    if (target.startsWith('/plugins/dsh-connect-workbuddy/usage')) return jsonResponse({ credits: { total: 4 } })
    throw new Error(`unexpected fetch: ${target}`)
  }
  const services = {
    remote: { account: { getBalance: async () => ({ ok: true, value: null }) } },
    version: '1.0',
  }
  const snapshot = await t.loadQuotaSnapshot(services)
  assert.equal(snapshot.deepseek.ok, true)
  assert.equal(snapshot.deepseek.value.unauthenticated, true)
  assert.equal(snapshot.ofm.ok, false)
  assert.match(snapshot.ofm.message, /未安装|不可用/)
  assert.equal(snapshot.workbuddy.ok, true)
  assert.equal(snapshot.workbuddy.value.total, 4)
  assert.equal(snapshot.deepseek.ok && snapshot.workbuddy.ok, true)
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

  assert.equal(t.selectionLabel({ provider: 'model-fuse', model: 'pool-v--v' }, { ...state, config: { providerName: '模型聚合' } }, inventory), '模型聚合 · Vision Pool / V')
  assert.equal(t.selectionLabel(textSelection, state, inventory), 'Text Provider · Text Only')
  assert.equal(t.selectionLabel(null, state, inventory), '')
})

test('effort helpers describe aggregate-defined thinking options and fake-model previews', () => {
  const { exported } = loadClient()
  const t = exported.__test
  const reasoning = {
    defaultEffort: 'medium',
    efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
  }
  assert.equal(t.effortName(reasoning, 'high'), 'High')
  assert.equal(t.effortName(reasoning, 'missing'), null)
  assert.equal(t.effortName(null, 'high'), null)
  assert.equal(t.effortSummary(reasoning, null), '可选思考强度：Low / Medium / High（聚合定义）')
  assert.equal(t.effortSummary(reasoning, 'high'), '可选思考强度：Low / Medium / High（聚合定义）')
  assert.equal(t.effortSummary(reasoning, 'missing'), '可选思考强度：Low / Medium / High（聚合定义）')
  assert.equal(t.effortSummary({ efforts: [{ id: 'low', name: 'Low' }] }, null), '可选思考强度：Low（聚合定义）')
  assert.equal(t.effortSummary(null, null), '')

  const next = { provider: 'p1', model: 'a', name: 'A', providerName: 'Provider 1', reasoning, selectedEffort: 'high' }
  const preview = { aggregates: [{ id: 'pool', next }] }
  assert.equal(t.previewNextOf(preview, { provider: 'model-fuse', model: 'pool' }), next)
  assert.equal(t.previewNextOf(preview, { provider: 'model-fuse', model: 'pool--1-a' }), next)
  assert.equal(t.previewNextOf(preview, { provider: 'other', model: 'pool' }), null)
  assert.equal(t.previewNextOf(preview, { provider: 'model-fuse', model: 'missing' }), null)
  assert.equal(t.previewNextOf({ aggregates: [{ id: 'down', next: null }] }, { provider: 'model-fuse', model: 'down' }), null)
  assert.equal(t.previewNextOf(null, { provider: 'model-fuse', model: 'pool' }), null)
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
    ] },
    { id: 'off', name: 'Off', enabled: false, members: [{ provider: 'p', model: 'a', fakeId: 'off--a' }] },
  ])
  const base = {
    groups: [
      { id: 'p', name: 'P', models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
      { id: 'model-fuse', name: 'Fuse', models: [{ id: 'pool--a' }, { id: 'pool--b' }, { id: 'off--a' }] },
    ],
    failures: [],
  }
  const fakeSelection = { provider: 'model-fuse', model: 'pool--b' }
  const aggregateView = t.directoryView('s1', { ...base, current: fakeSelection })
  assert.deepEqual(plain(aggregateView.groups.map(group => group.id)), ['model-fuse'])
  assert.deepEqual(plain(aggregateView.groups[0].models.map(model => model.id)), ['pool--a', 'pool--b'])
  assert.equal(aggregateView.routable, true)
  assert.equal(aggregateView.groups.some(group => group.id === 'p'), false)
  // Selecting a fake model of a disabled aggregate is not aggregate mode:
  // nothing from model-fuse is shown and the "none" real-model rules apply.
  const otherFake = t.directoryView('s1', { ...base, current: { provider: 'model-fuse', model: 'off--a' } })
  assert.deepEqual(plain(otherFake.groups.map(group => group.id)), ['p'])
  assert.deepEqual(plain(otherFake.groups[0].models.map(model => model.id)), ['c'])
  assert.equal(otherFake.routable, false)

  // "None" mode: hidden removes only non-current real models, and never keeps
  // the aggregate section around, even if another aggregate is enabled.
  const noneCurrentHidden = t.directoryView('s2', { ...base, current: { provider: 'p', model: 'a' } })
  assert.deepEqual(plain(noneCurrentHidden.groups.map(group => group.id)), ['p'])
  assert.deepEqual(plain(noneCurrentHidden.groups[0].models.map(model => model.id)), ['a', 'c'])
  assert.equal(noneCurrentHidden.routable, true)
  assert.equal(noneCurrentHidden.groups.find(group => group.id === 'p').models.some(model => model.id === 'b'), false)
  const noneCurrentVisible = t.directoryView('s3', { ...base, current: { provider: 'p', model: 'c' } })
  assert.deepEqual(plain(noneCurrentVisible.groups[0].models.map(model => model.id)), ['c'])

  // Pending selection (switch in flight) drives the view like the current one.
  const pendingAggregate = t.directoryView('s4', { ...base, current: { provider: 'p', model: 'c' }, pending: fakeSelection })
  assert.deepEqual(plain(pendingAggregate.groups.map(group => group.id)), ['model-fuse'])

  // Disabling/deleting every aggregate restores hidden filtering for "none";
  // a stale fake-model current selection has no aggregate section to show.
  update([key('p', 'a')], [])
  const noAggregates = t.directoryView('s5', { ...base, current: { provider: 'model-fuse', model: 'pool--a' } })
  assert.deepEqual(plain(noAggregates.groups.map(group => group.id)), ['p'])
  assert.deepEqual(plain(noAggregates.groups[0].models.map(model => model.id)), ['b', 'c'])
  assert.equal(noAggregates.routable, false)
})

test('fake model helpers use the aggregate member identity instead of legacy aggregate ids', () => {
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
  assert.equal(t.selectionLabel(selection, state, inventory), 'Model Fuse · Pool / Beta')

  const info = t.currentModelInfo(selection, state, inventory)
  assert.equal(info.aggregate.id, 'pool')
  assert.deepEqual(JSON.parse(JSON.stringify(info.actual)), { provider: 'p', model: 'a', providerName: 'Real Provider', modelName: 'Alpha' })
})
