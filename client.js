/**
 * Model Fuse — browser half.
 * A settings.section page over the plugin's authenticated same-origin API.
 * Plain ModuleLoader bundle: only `react` is required from the Host.
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-fuse',
  factory(require) {
    const React = require('react')
    let sharedMenu = null
    try { sharedMenu = require('@deepseek-ai/dsh-client-ui-primitives/client') } catch { sharedMenu = null }
    const Menu = sharedMenu && typeof sharedMenu.Menu === 'function' ? sharedMenu.Menu : null
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo, useRef } = React

    const ENDPOINT = (() => {
      try { return new URL('api/model-fuse', document.baseURI).pathname.replace(/\/+$/, '') }
      catch { return '/api/model-fuse' }
    })()

    async function api(path, init) {
      let response
      try {
        response = await fetch(`${ENDPOINT}${path}`, {
          credentials: 'same-origin',
          ...init,
          headers: { 'content-type': 'application/json', ...(init && init.headers) },
        })
      } catch (error) {
        throw new Error(`无法连接 DSH 服务：${error && error.message ? error.message : '网络错误'}`)
      }
      let payload = null
      try { payload = await response.json() } catch { payload = null }
      if (!response.ok || payload === null || payload.ok === false) {
        const error = new Error((payload && payload.error && payload.error.message) || `请求失败（HTTP ${response.status}）`)
        error.code = payload && payload.error && payload.error.code ? payload.error.code : 'HTTP_ERROR'
        error.status = response.status
        throw error
      }
      return payload
    }

    const keyOf = (provider, model) => JSON.stringify([provider, model])
    const aggregateIdOfFake = model => {
      if (typeof model !== 'string') return null
      const marker = model.indexOf('--')
      return marker > 0 ? model.slice(0, marker) : model
    }
    const fmtContext = n => n >= 1024 ? `${Math.round(n / 1024)}K` : String(n)
    function fmtRemaining(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '即将恢复'
      const seconds = Math.ceil(ms / 1000)
      if (seconds < 60) return `${seconds} 秒`
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return `${minutes} 分${seconds % 60 ? ` ${seconds % 60} 秒` : ''}`
      const hours = Math.floor(minutes / 60)
      return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}`
    }

    async function loadPluginSnapshot() {
      const results = await Promise.allSettled([
        api('/state', { method: 'GET', headers: {} }),
        api('/inventory', { method: 'GET', headers: {} }),
      ])
      const state = results[0].status === 'fulfilled' ? results[0].value : null
      if (state) updateDirectoryFilterState(state)
      return {
        state,
        inventory: results[1].status === 'fulfilled' ? results[1].value : null,
      }
    }

    /**
     * The ONLY way this plugin switches models. The host endpoint calls
     * agent.model.select() for the live session; it never writes the account's
     * default model, so one conversation cannot leak its choice into new ones.
     */
    async function requestSessionModel(sessionId, selection) {
      const body = {
        sessionId,
        provider: selection.provider,
        model: selection.model,
      }
      const effort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort.trim() : ''
      if (effort.length > 0) body.reasoningEffort = effort
      const payload = await api('/session-model', { method: 'POST', body: JSON.stringify(body) })
      return payload.selected || { provider: selection.provider, model: selection.model }
    }

    // ------------------------------------------------------------------
    // Session-scoped model picker view.
    // The native model directory is shared by the composer picker and /model.
    // Each directory instance belongs to one session; wrap its store so the
    // visible groups follow that session's mode ("无" or one aggregate).
    // ------------------------------------------------------------------
    const DIRECTORY_FILTER = {
      ready: false,
      providerId: 'model-fuse',
      hidden: [],
      aggregates: [],
      listeners: new Set(),
    }
    let modelDirectoriesService = null
    const catalogRefresh = {
      promise: null,
      lastKey: '',
      lastAt: 0,
      stateKey: '',
      stateAt: 0,
    }

    function updateDirectoryFilterState(state) {
      if (!state || !Array.isArray(state.aggregates)) return
      DIRECTORY_FILTER.providerId = state.providerId || 'model-fuse'
      DIRECTORY_FILTER.hidden = Array.isArray(state.hidden) ? state.hidden.slice() : []
      DIRECTORY_FILTER.aggregates = state.aggregates.map(row => ({
        id: row.id,
        name: row.name,
        enabled: row.enabled !== false,
        members: (Array.isArray(row.members) ? row.members : [])
          .filter(member => member && member.fakeId)
          .map(member => ({ provider: member.provider, model: member.model, effort: member.effort, fakeId: member.fakeId })),
      }))
      DIRECTORY_FILTER.ready = true
      for (const listener of [...DIRECTORY_FILTER.listeners]) {
        try { listener() } catch { /* keep notifying other sessions */ }
      }
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        try { window.dispatchEvent(new CustomEvent('model-fuse:state', { detail: state })) } catch { /* optional UI signal */ }
      }
      try { ensureCatalogForState(state) } catch { /* catalog refresh is best effort */ }
    }

    function findFakeAggregate(modelId) {
      const aggregateId = aggregateIdOfFake(modelId)
      return DIRECTORY_FILTER.aggregates.find(row => row.id === aggregateId) || null
    }

    /**
     * Resolve a fake-model selection back to its enabled aggregate member.
     * Raw DSH selections use provider "model-fuse"; the per-session directory
     * view exposes fake models under their real provider instead, so accept
     * either provider form when normalizing selection back to the host route.
     */
    function fakeMemberOf(selection) {
      if (!selection || typeof selection !== 'object' || typeof selection.model !== 'string') return null
      const aggregate = findFakeAggregate(selection.model)
      if (!aggregate || aggregate.enabled === false || aggregate.members.length === 0) return null
      const member = aggregate.members.find(item => item && item.fakeId === selection.model)
      if (!member) return null
      const pid = DIRECTORY_FILTER.providerId
      if (selection.provider !== pid && selection.provider !== member.provider) return null
      return { aggregate, member }
    }

    function directoryModeOf(state) {
      const selected = (state && (state.pending || state.current)) || null
      if (!selected) return { kind: 'none', aggregate: null, selected: null }
      const fake = fakeMemberOf(selected)
      if (fake) {
        return { kind: 'aggregate', aggregate: fake.aggregate, selected }
      }
      return { kind: 'none', aggregate: null, selected }
    }

    function directoryHasModel(state, selection) {
      if (!state || !Array.isArray(state.groups) || !selection) return false
      return state.groups.some(group => group && group.id === selection.provider
        && Array.isArray(group.models) && group.models.some(model => model && model.id === selection.model))
    }

    // ------------------------------------------------------------------
    // Shared model catalog freshness.
    // DSH's ModelCatalogDirectory caches a ready catalog for the whole host
    // generation and never reloads it on a session switch. If that cache was
    // populated before Model Fuse's host catalog wrapper was active (or before
    // an aggregate definition changed), the fake models can be missing even
    // though /state and /api/models/catalog are current. Refresh the shared
    // catalog whenever the live state or an aggregate switch proves it stale.
    // ------------------------------------------------------------------
    function sharedModelCatalog() {
      try {
        const directories = modelDirectoriesService
        return directories && directories.catalog ? directories.catalog : null
      } catch { return null }
    }

    function rawCatalogValue() {
      const catalog = sharedModelCatalog()
      try {
        const snapshot = catalog && catalog.store && typeof catalog.store.getSnapshot === 'function'
          ? catalog.store.getSnapshot() : null
        return snapshot && snapshot.value ? snapshot.value : null
      } catch { return null }
    }

    function catalogFakeModels() {
      const value = rawCatalogValue()
      const groups = value && Array.isArray(value.groups) ? value.groups : []
      const fuse = groups.find(group => group && group.id === DIRECTORY_FILTER.providerId)
      return fuse && Array.isArray(fuse.models) ? fuse.models : []
    }

    function catalogHasFakeModels(fakeIds) {
      const ids = Array.isArray(fakeIds) ? fakeIds.filter(id => typeof id === 'string' && id) : []
      if (ids.length === 0) return true
      const catalog = sharedModelCatalog()
      if (!catalog) return true
      const present = new Set(catalogFakeModels().map(model => model && model.id))
      return ids.every(id => present.has(id))
    }

    function refreshSharedModelCatalog(key, force) {
      const catalog = sharedModelCatalog()
      if (!catalog) return Promise.resolve(false)
      if (catalogRefresh.promise) return catalogRefresh.promise
      const now = Date.now()
      if (!force && key && key === catalogRefresh.lastKey && now - catalogRefresh.lastAt < 3000) {
        return Promise.resolve(false)
      }
      catalogRefresh.lastKey = key || ''
      catalogRefresh.lastAt = now
      let requested
      try {
        if (typeof catalog.refresh === 'function') catalog.refresh()
        requested = typeof catalog.load === 'function' ? Promise.resolve(catalog.load()) : Promise.resolve()
      } catch {
        return Promise.resolve(false)
      }
      const pending = requested
        .then(() => true, () => false)
        .finally(() => { if (catalogRefresh.promise === pending) catalogRefresh.promise = null })
      catalogRefresh.promise = pending
      return pending
    }

    function ensureCatalogForState(state) {
      if (!state || !Array.isArray(state.aggregates)) return
      const catalog = sharedModelCatalog()
      if (!catalog) return
      const ids = []
      for (const row of DIRECTORY_FILTER.aggregates) {
        if (!row || row.enabled === false) continue
        for (const member of row.members) if (member && member.fakeId) ids.push(member.fakeId)
      }
      if (ids.length === 0 || catalogHasFakeModels(ids)) return
      const key = `state:${ids.length}:${ids[0] || ''}:${ids[ids.length - 1] || ''}`
      const now = Date.now()
      if (key === catalogRefresh.stateKey && now - catalogRefresh.stateAt < 60000) return
      catalogRefresh.stateKey = key
      catalogRefresh.stateAt = now
      void refreshSharedModelCatalog(key, true)
    }

    function healSessionCatalog(sessionId, state) {
      if (!state || !DIRECTORY_FILTER.ready) return
      if (!sharedModelCatalog()) return
      const selected = state.pending || state.current
      const fake = fakeMemberOf(selected)
      if (!fake) return
      const present = new Set(catalogFakeModels().map(model => model && model.id))
      if (present.has(fake.member.fakeId)) return
      void refreshSharedModelCatalog(`session:${sessionId}:${fake.member.fakeId}`)
    }

    async function ensureAggregateCatalogForSelection(selection) {
      if (!selection || selection.provider !== DIRECTORY_FILTER.providerId) return true
      if (!sharedModelCatalog()) return true
      if (catalogHasFakeModels([selection.model])) return true
      await refreshSharedModelCatalog(`switch:${selection.model}`, true)
      return catalogHasFakeModels([selection.model])
    }

    function directoryView(sessionId, state) {
      if (!state || !DIRECTORY_FILTER.ready) return state
      if (state[DIRECTORY_VIEW_MARK]) return state
      const groups = Array.isArray(state.groups) ? state.groups : []
      const pid = DIRECTORY_FILTER.providerId
      const selected = (state.pending || state.current) || null
      const base = { ...state, failures: Array.isArray(state.failures) ? state.failures : [] }
      const activeFake = fakeMemberOf(selected)
      if (activeFake) {
        const aggregate = activeFake.aggregate
        const allowed = new Set(aggregate.members.map(member => member.fakeId))
        const fuseGroup = groups.find(group => group && group.id === pid)
        const fakeModels = fuseGroup && Array.isArray(fuseGroup.models)
          ? fuseGroup.models.filter(model => model && allowed.has(model.id)) : []
        // Fake models keep the real provider's group identity and display name.
        // A fake model's real provider is part of the aggregate definition, not
        // of its visible catalog id, so map it here instead of adding a
        // synthetic "Model Fuse" provider group to the picker.
        const providerGroups = new Map()
        const providerOrder = []
        const ensureProvider = provider => {
          if (!provider) return null
          if (providerGroups.has(provider)) return providerGroups.get(provider)
          const realGroup = groups.find(group => group && group.id === provider)
          const row = realGroup
            ? { ...realGroup, id: provider, name: realGroup.name || provider, models: [] }
            : { id: provider, name: provider, models: [] }
          providerGroups.set(provider, row)
          providerOrder.push(provider)
          return row
        }
        for (const group of groups) {
          if (group && group.id && group.id !== pid) ensureProvider(group.id)
        }
        for (const model of fakeModels) {
          const member = aggregate.members.find(item => item.fakeId === model.id)
          if (!member) continue
          const row = ensureProvider(member.provider)
          if (row) row.models.push(model)
        }
        const visibleGroups = providerOrder
          .map(provider => providerGroups.get(provider))
          .filter(group => group && group.models.length > 0)
        const mapSelection = selection => {
          if (!selection || typeof selection !== 'object') return selection
          const fake = fakeMemberOf(selection)
          return fake ? { ...selection, provider: fake.member.provider } : selection
        }
        const current = mapSelection(base.current)
        const pending = mapSelection(base.pending)
        const displayed = pending || current
        return markDirectoryView({
          ...base,
          groups: visibleGroups,
          current,
          pending,
          routable: Boolean(displayed) && directoryHasModel({ groups: visibleGroups }, displayed),
        })
      }
      const hidden = new Set(DIRECTORY_FILTER.hidden)
      const selectedReal = selected && selected.provider !== pid
        ? JSON.stringify([selected.provider, selected.model]) : null
      const realGroups = []
      for (const group of groups) {
        if (!group || group.id === pid || !Array.isArray(group.models)) continue
        const models = group.models.filter(model => {
          const key = JSON.stringify([group.id, model.id])
          // A hidden model is hidden from new picks. If it is already the
          // session's current model it must stay visible so deleting "none"
          // mode never silently changes the current model.
          return !hidden.has(key) || key === selectedReal
        })
        if (models.length > 0) realGroups.push(models.length === group.models.length ? group : { ...group, models })
      }
      const out = markDirectoryView({ ...base, groups: realGroups })
      if (selected) out.routable = directoryHasModel({ groups: realGroups }, selected)
      return out
    }

    const LAST_REAL_PREFIX = 'model-fuse:last-real:'

    function rememberRealSelection(sessionId, selection) {
      if (!sessionId || !selection || !selection.provider || !selection.model) return
      try { if (typeof localStorage !== 'undefined') localStorage.setItem(LAST_REAL_PREFIX + sessionId, JSON.stringify([selection.provider, selection.model])) } catch { /* optional */ }
    }

    function recalledRealSelection(sessionId, state) {
      try {
        if (typeof localStorage === 'undefined') return null
        const raw = localStorage.getItem(LAST_REAL_PREFIX + sessionId)
        if (!raw) return null
        const [provider, model] = JSON.parse(raw)
        const candidate = { provider, model }
        return directoryHasModel(state, candidate) ? candidate : null
      } catch { return null }
    }

    function fallbackRealSelection(sessionId, state) {
      const recalled = recalledRealSelection(sessionId, state)
      if (recalled) return recalled
      const hidden = new Set(DIRECTORY_FILTER.hidden)
      const pid = DIRECTORY_FILTER.providerId
      let firstHidden = null
      for (const group of (Array.isArray(state.groups) ? state.groups : [])) {
        if (!group || group.id === pid || !Array.isArray(group.models)) continue
        for (const model of group.models) {
          const candidate = { provider: group.id, model: model.id }
          if (!hidden.has(JSON.stringify([group.id, model.id]))) return candidate
          if (!firstHidden) firstHidden = candidate
        }
      }
      return firstHidden
    }

    const DIRECTORY_VIEW_MARK = Symbol.for('model-fuse.directory-view')
    const DIRECTORY_WRAPPER_MARK = Symbol.for('model-fuse.directory-for-original')

    const markDirectoryView = view => {
      if (view && typeof view === 'object') {
        try {
          Object.defineProperty(view, DIRECTORY_VIEW_MARK, { value: true, enumerable: false })
        } catch { /* snapshots are plain objects created here */ }
      }
      return view
    }

    const directoryPatch = {
      targets: new Set(),
      wrappers: new Map(),
      proxyToReal: new WeakMap(),
      cleanup: [],
      originalFor: new WeakMap(),
    }
    const inFlightMigrations = new Set()

    function migrateSessionDirectory(real, sessionId, source) {
      if (!DIRECTORY_FILTER.ready || !real || !source) return
      let state
      try { state = source.getSnapshot() } catch { return }
      const current = state && state.current
      if (!current) return
      const pid = DIRECTORY_FILTER.providerId
      if (current.provider !== pid) {
        if (directoryHasModel(state, current)) rememberRealSelection(sessionId, current)
        return
      }
      const aggregate = findFakeAggregate(current.model)
      if (aggregate && aggregate.enabled !== false && aggregate.members.length > 0) {
        if (aggregate.members.some(member => member.fakeId === current.model)) return
        // The aggregate still exists but the selected member was removed or
        // renamed: migrate within the same aggregate to its default fake model.
        const target = { provider: pid, model: aggregate.members[0].fakeId }
        if (inFlightMigrations.has(sessionId)) return
        inFlightMigrations.add(sessionId)
        Promise.resolve().then(() => requestSessionModel(sessionId, target))
          .catch(() => {}).finally(() => inFlightMigrations.delete(sessionId))
        return
      }
      // The aggregate was deleted or disabled: fall back to the session's last
      // real model if it still exists, otherwise the first visible real model.
      const target = fallbackRealSelection(sessionId, state)
      if (!target || inFlightMigrations.has(sessionId)) return
      inFlightMigrations.add(sessionId)
      Promise.resolve().then(() => requestSessionModel(sessionId, target))
        .catch(() => {}).finally(() => inFlightMigrations.delete(sessionId))
    }

    /**
     * Change one live session through the host endpoint. The directory's
     * store is updated with the same selecting/ready/error transitions as the
     * native ModelDirectory.select, but this path never saves a default.
     */
    async function selectDirectoryViaSession(real, sessionId, selection) {
      const store = real.store
      store.update(s => { s.status = 'selecting'; s.pending = selection; s.error = null })
      try {
        if (selection && selection.provider === DIRECTORY_FILTER.providerId) {
          const available = await ensureAggregateCatalogForSelection(selection)
          if (!available) {
            const message = '模型目录尚未刷新，请稍后重试'
            store.update(s => { s.status = 'error'; s.pending = null; s.error = message })
            return { ok: false, error: { code: 'CATALOG_STALE', message } }
          }
        }
        await requestSessionModel(sessionId, selection)
        store.update(s => { s.status = 'ready'; s.pending = null; s.error = null })
        return { ok: true, value: undefined }
      } catch (error) {
        const code = (error && error.code) || 'MODEL_SELECT_FAILED'
        const message = (error && error.message) || '切换模型失败，请重试'
        store.update(s => { s.status = 'error'; s.pending = null; s.error = `${code}: ${message}` })
        return { ok: false, error: { code, message } }
      }
    }

    function wrapDirectory(real, sessionId) {
      if (!real || !real.store) return real
      // A caller may hand back a proxy produced by an earlier wrapper chain
      // (for example after a reload or when two Cordis aliases resolve to the
      // same service). Unwrap it before consulting the cache so the view is
      // never filtered twice.
      let depth = 0
      while (directoryPatch.proxyToReal.has(real) && depth < 16) {
        real = directoryPatch.proxyToReal.get(real)
        depth += 1
      }
      const existing = directoryPatch.wrappers.get(real)
      if (existing) return existing
      let cached = null
      let dirty = true
      const listeners = new Set()
      const emit = () => {
        dirty = true
        for (const listener of [...listeners]) {
          try { listener() } catch { /* subscriber errors must not break the store */ }
        }
      }
      const source = real.store
      const viewStore = {
        getSnapshot: () => {
          if (dirty) {
            cached = directoryView(sessionId, source.getSnapshot())
            dirty = false
          }
          return cached
        },
        subscribe: listener => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        // ModelDirectory writes through its own store reference. The derived
        // view still persists those transitions in the base store so the
        // native selecting / ready / error flow keeps working.
        set: next => source.set(next),
        update: updater => source.update(updater),
      }
      const onSource = () => {
        emit()
        migrateSessionDirectory(real, sessionId, source)
        try { healSessionCatalog(sessionId, source.getSnapshot()) } catch { /* catalog check is optional */ }
      }
      const onFilter = () => {
        emit()
        migrateSessionDirectory(real, sessionId, source)
        try { healSessionCatalog(sessionId, source.getSnapshot()) } catch { /* catalog check is optional */ }
      }
      const offSource = source.subscribe(onSource)
      DIRECTORY_FILTER.listeners.add(onFilter)
      const originalStore = real.store
      const originalStoreDescriptor = Object.getOwnPropertyDescriptor(real, 'store')
      let storeReplaced = false
      try {
        Object.defineProperty(real, 'store', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: viewStore,
        })
        storeReplaced = real.store === viewStore
      } catch {
        try {
          real.store = viewStore
          storeReplaced = real.store === viewStore
        } catch { storeReplaced = false }
      }
      const cleanup = () => {
        try { offSource() } catch { /* ignore */ }
        DIRECTORY_FILTER.listeners.delete(onFilter)
        directoryPatch.wrappers.delete(real)
        directoryPatch.proxyToReal.delete(proxy)
        if (storeReplaced) {
          try {
            if (originalStoreDescriptor) Object.defineProperty(real, 'store', originalStoreDescriptor)
            else real.store = originalStore
          } catch { /* the directory is being disposed */ }
        }
      }
      directoryPatch.cleanup.push(cleanup)
      const proxy = new Proxy(real, {
        get(target, prop) {
          if (prop === 'store') return viewStore
          if (prop === 'load') {
            return async () => {
              await target.load()
              return viewStore.getSnapshot()
            }
          }
          if (prop === 'select') {
            return selection => {
              // Aggregate fake models are always switched for this session
              // only. Real models keep the host's native picker behavior
              // (including reasoning effort and subagent restrictions).
              const fake = fakeMemberOf(selection)
              if (fake || (selection && selection.provider === DIRECTORY_FILTER.providerId)) {
                const normalized = fake
                  ? { ...selection, provider: DIRECTORY_FILTER.providerId, model: fake.member.fakeId }
                  : selection
                return selectDirectoryViaSession(target, sessionId, normalized)
              }
              return target.select(selection)
            }
          }
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      directoryPatch.wrappers.set(real, proxy)
      directoryPatch.proxyToReal.set(proxy, real)
      return proxy
    }

    function patchDirectoryFor(service) {
      if (!service || typeof service.directoryFor !== 'function') return
      // Cordis wraps services in a traceable Proxy whose assignments write
      // through to the raw service. Patching both the proxy and the raw target
      // would therefore make the second pass wrap the first pass's wrapper,
      // causing every directory view to be filtered twice. Patch exactly one
      // canonical target: the raw service when exposed.
      const raw = service[Symbol.for('cordis.original')]
      const target = raw && typeof raw.directoryFor === 'function' ? raw : service
      if (directoryPatch.targets.has(target)) return
      let original = target.directoryFor
      if (typeof original !== 'function') return
      // If a previous module instance left a wrapper behind, restore the real
      // resolver instead of stacking another wrapper on top of it.
      if (original[DIRECTORY_WRAPPER_MARK]) original = original[DIRECTORY_WRAPPER_MARK]
      if (typeof original !== 'function') return
      const wrapped = function directoryFor(sessionId) {
        return wrapDirectory(original.call(target, sessionId), sessionId)
      }
      try { wrapped[DIRECTORY_WRAPPER_MARK] = original } catch { /* functions are extensible */ }
      try {
        target.directoryFor = wrapped
        directoryPatch.targets.add(target)
        directoryPatch.originalFor.set(target, original)
        directoryPatch.cleanup.push(() => {
          if (target.directoryFor === wrapped) target.directoryFor = original
        })
      } catch { /* another patch owns this target */ }
    }

    function attachModelDirectories(directories) {
      if (!directories) return null
      if (modelDirectoriesService !== directories) {
        catalogRefresh.promise = null
        catalogRefresh.lastKey = ''
        catalogRefresh.lastAt = 0
        catalogRefresh.stateKey = ''
        catalogRefresh.stateAt = 0
      }
      modelDirectoriesService = directories
      patchDirectoryFor(directories)
      return directories
    }

    function disposeDirectoryPatch() {
      for (const cleanup of directoryPatch.cleanup.splice(0)) {
        try { cleanup() } catch { /* ignore */ }
      }
      directoryPatch.targets.clear()
      directoryPatch.wrappers.clear()
      directoryPatch.proxyToReal = new WeakMap()
      modelDirectoriesService = null
    }

    const DOCK_CSS = `
      .mfig-dock { width:100%; box-sizing:border-box; margin:0 0 6px; padding:8px 10px; border:1px solid var(--dsw-alias-state-warn-primary,#b7791f); border-radius:10px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font-size:12px; line-height:1.5; display:flex; flex-direction:column; gap:6px; }
      .mfig-dock[data-tone="info"] { border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-secondary); }
      .mfig-title { font-weight:650; }
      .mfig-text { color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
      .mfig-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; }
      .mfig-select { min-width:0; max-width:100%; flex:1 1 180px; height:28px; border:1px solid var(--dsw-alias-border-l2); border-radius:6px; padding:0 6px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; }
      .mfig-btn { appearance:none; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); border-radius:6px; padding:3px 9px; font:inherit; font-size:11.5px; cursor:pointer; }
      .mfig-btn:hover { background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2)); }
      .mfig-btn:focus-visible, .mfig-select:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
      .mfig-btn:disabled { opacity:.55; cursor:default; }
      .mfig-btn-primary { border-color:transparent; background:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-on-brand,#fff); }
      .mfig-error { color:var(--dsw-alias-state-error-primary); font-size:11.5px; overflow-wrap:anywhere; }
      .mfagg-control { min-width:0; flex:0 1 auto; }
      .mfagg-chip { display:inline-flex; align-items:center; gap:4px; min-width:0; max-width:min(260px,40vw); height:28px; box-sizing:border-box; border:none; border-radius:var(--dsw-radius-sm,6px); padding:0 4px 0 8px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:13px; line-height:20px; font-weight:400; cursor:pointer; }
      .mfagg-chip:hover { background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2)); }
      .mfagg-chip:focus-visible { outline:none; box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))); }
      .mfagg-chip:disabled { color:var(--dsw-alias-label-dimmed); cursor:default; }
      .mfagg-chip[aria-invalid="true"] { color:var(--dsw-alias-state-error-primary); }
      .mfagg-chip-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .mfagg-chevron { flex:0 0 auto; color:var(--dsw-alias-label-caption); transition:transform 120ms ease; }
      .mfagg-chip[aria-expanded="true"] .mfagg-chevron { transform:rotate(180deg); }
      .mfagg-menu-error { margin:3px 4px 4px; padding:6px 8px; border-radius:var(--dsw-radius-md,8px); background:var(--dsw-alias-interactive-bg-hover-danger); color:var(--dsw-alias-state-error-primary); font-size:11px; line-height:16px; overflow-wrap:anywhere; white-space:normal; user-select:text; }
      .mfagg-native { min-width:0; max-width:180px; height:28px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm,6px); padding:0 6px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; }
      .mfagg-error { color:var(--dsw-alias-state-error-primary); font-size:12px; font-weight:650; cursor:help; }
    `

    const DOCK_STYLE_ID = 'model-fuse-dock-style'
    function installDockStyles() {
      if (typeof document === 'undefined' || !document || !document.head || typeof document.createElement !== 'function') return null
      const existing = typeof document.getElementById === 'function' ? document.getElementById(DOCK_STYLE_ID) : null
      if (existing) return existing
      const style = document.createElement('style')
      style.id = DOCK_STYLE_ID
      style.textContent = DOCK_CSS
      document.head.appendChild(style)
      return style
    }

    const CSS = `
      .mf-root { color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.55; max-width: 900px; padding: 4px 0 28px; display: flex; flex-direction: column; gap: 16px; box-sizing: border-box; }
      .mf-root *, .mf-root *::before, .mf-root *::after { box-sizing: border-box; }
      .mf-head { display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
      .mf-heading { flex: 1 1 320px; min-width: 0; }
      .mf-title { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: .01em; }
      .mf-sub { margin: 4px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }
      .mf-tabs { display: flex; align-items: center; gap: 4px; border-bottom: 1px solid var(--dsw-alias-border-l1); flex-wrap: wrap; }
      .mf-tab { appearance: none; background: transparent; border: 0; border-bottom: 2px solid transparent; margin-bottom: -1px; padding: 8px 12px; font: inherit; font-size: 13px; color: var(--dsw-alias-label-secondary); cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
      .mf-tab:hover { color: var(--dsw-alias-label-primary); }
      .mf-tab[aria-selected="true"] { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-brand-primary); font-weight: 600; }
      .mf-count { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
      .mf-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); padding: 16px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
      .mf-card-head { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
      .mf-card-title { flex: 1 1 220px; min-width: 0; margin: 0; font-size: 14px; font-weight: 600; }
      .mf-muted { color: var(--dsw-alias-label-secondary); }
      .mf-small { font-size: 11.5px; line-height: 1.65; }
      .mf-mono { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: .94em; overflow-wrap: anywhere; }
      .mf-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .mf-spacer { flex: 1 1 auto; }
      .mf-btn { appearance: none; font: inherit; font-size: 12px; line-height: 1.3; min-height: 29px; padding: 6px 11px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
      .mf-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
      .mf-btn:disabled { opacity: .48; cursor: default; }
      .mf-btn-primary { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); font-weight: 550; }
      .mf-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent); }
      .mf-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l2)); }
      .mf-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); }
      .mf-btn-icon { min-width: 29px; padding: 5px 7px; font-size: 12px; }
      .mf-root button:focus-visible, .mf-root input:focus-visible, .mf-root select:focus-visible, .mf-root textarea:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .mf-banner { padding: 9px 12px; border-radius: 9px; font-size: 12px; line-height: 1.55; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
      .mf-banner-error { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, var(--dsw-alias-border-l1)); }
      .mf-banner-ok { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 32%, var(--dsw-alias-border-l1)); }
      .mf-empty { text-align: center; padding: 25px 16px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 12px; color: var(--dsw-alias-label-secondary); display: flex; flex-direction: column; gap: 10px; align-items: center; }
      .mf-list { display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; overflow: hidden; }
      .mf-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; min-height: 40px; background: var(--dsw-alias-bg-base); }
      .mf-row + .mf-row { border-top: 1px solid var(--dsw-alias-border-l1); }
      .mf-order { flex: 0 0 23px; width: 23px; height: 23px; display: inline-flex; align-items: center; justify-content: center; border-radius: 7px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11px; font-variant-numeric: tabular-nums; }
      .mf-row-main { flex: 1 1 180px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .mf-model-name { font-weight: 550; overflow-wrap: anywhere; }
      .mf-row-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .mf-badge { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; line-height: 1.45; padding: 2px 7px; border-radius: 999px; white-space: nowrap; border: 1px solid transparent; }
      .mf-badge-neutral { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
      .mf-badge-info { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
      .mf-badge-ok { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
      .mf-badge-warn { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
      .mf-badge-error { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
      .mf-form { display: flex; flex-direction: column; gap: 12px; }
      .mf-field { display: flex; flex-direction: column; gap: 5px; font-size: 12px; }
      .mf-field > span.mf-label { font-weight: 550; }
      .mf-input, .mf-select, .mf-textarea { font: inherit; font-size: 13px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 7px 9px; min-height: 34px; width: 100%; }
      .mf-textarea { min-height: 60px; resize: vertical; }
      .mf-select { width: auto; max-width: 100%; min-width: 160px; }
      .mf-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .mf-efforts { flex: 1 1 100%; display: flex; align-items: center; gap: 6px 12px; flex-wrap: wrap; padding-left: 33px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .mf-effort-option { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; white-space: nowrap; }
      .mf-grow { flex: 1 1 180px; min-width: 0; }
      .mf-activity { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 12px; display: flex; flex-direction: column; gap: 6px; }
      .mf-activity-row { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-size: 12px; }
      .mf-check { width: 15px; height: 15px; margin: 0; accent-color: var(--dsw-alias-brand-primary); cursor: pointer; flex: 0 0 auto; }
      .mf-check-label { display: inline-flex; align-items: center; gap: 7px; cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .mf-provider { display: flex; flex-direction: column; gap: 0; }
      .mf-provider + .mf-provider { margin-top: 14px; }
      .mf-provider-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 2px; }
      .mf-provider-title { font-weight: 600; font-size: 13px; overflow-wrap: anywhere; }
      .mf-note { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.65; }
      .mf-kv { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
      @media (max-width: 600px) { .mf-card { padding: 12px; } .mf-row { align-items: flex-start; } .mf-select { min-width: 0; width: 100%; } }
    `

    function Badge({ tone = 'neutral', children }) {
      return h('span', { className: `mf-badge mf-badge-${tone}` }, children)
    }

    function ErrorBoundary(props) {
      return h(Boundary, props)
    }
    class Boundary extends React.Component {
      constructor(props) { super(props); this.state = { error: '' } }
      static getDerivedStateFromError(error) { return { error: error && error.message ? error.message : String(error) } }
      render() {
        if (this.state.error !== '') {
          return h('div', { className: 'mf-root' }, h('div', { className: 'mf-banner mf-banner-error', role: 'alert' }, `Model Fuse 界面加载失败：${this.state.error}`))
        }
        return this.props.children
      }
    }

    function memberLabel(inventory, provider, model) {
      const group = inventory && inventory.groups ? inventory.groups.find(g => g.id === provider) : null
      const info = group ? group.models.find(m => m.id === model) : null
      return { providerName: group ? group.name : provider, modelName: info ? info.name : model }
    }

    const IMAGE_BLOCK_REASON = '当前模型不支持图片输入，请切换支持图片的模型或移除图片后再发送。'

    function modelCapability(selection, state, inventory) {
      if (!selection || !selection.model || !state || !inventory) return { known: false }
      if (state.providerId && selection.provider === state.providerId) {
        const aggregateId = aggregateIdOfFake(selection.model)
        const row = Array.isArray(inventory.aggregates)
          ? inventory.aggregates.find(item => item && item.id === aggregateId) : null
        if (!row || !Array.isArray(row.members) || !row.members.some(member => member && member.fakeId === selection.model)) {
          return { known: false }
        }
        return {
          known: true,
          aggregate: true,
          available: row.available === true,
          vision: row.available === true && row.vision === true,
          contextWindow: typeof row.contextWindow === 'number' ? row.contextWindow : 0,
        }
      }
      const group = Array.isArray(inventory.groups)
        ? inventory.groups.find(item => item && item.id === selection.provider)
        : null
      const model = group && Array.isArray(group.models)
        ? group.models.find(item => item && item.id === selection.model)
        : null
      if (!model) return { known: false }
      return { known: true, aggregate: false, vision: model.vision === true }
    }

    function memberIsHeld(state, provider, model) {
      const now = state && Number.isFinite(state.now) ? state.now : Date.now()
      const holds = state && Array.isArray(state.holds) ? state.holds : []
      for (const hold of holds) {
        if (!hold || hold.provider !== provider) continue
        if (hold.providerWide !== true && hold.model !== model) continue
        const until = hold.quota ? hold.quota.until : undefined
        if (typeof until === 'number' && until <= now) continue
        return true
      }
      return false
    }

    /**
     * Concrete or aggregate models the user can switch to for an image draft.
     * Hidden and cooling members are excluded, just as the host router would
     * skip them. Same-provider choices stay closest to the current selection.
     */
    function imageSwitchCandidates(state, inventory, selection) {
      if (!state || !inventory) return []
      const hidden = new Set(Array.isArray(state.hidden) ? state.hidden : [])
      const candidates = []
      const groups = Array.isArray(inventory.groups) ? inventory.groups : []
      for (const group of groups) {
        if (!group || !Array.isArray(group.models)) continue
        for (const model of group.models) {
          if (!model || model.vision !== true || !model.id) continue
          if (hidden.has(keyOf(group.id, model.id))) continue
          if (memberIsHeld(state, group.id, model.id)) continue
          candidates.push({
            key: keyOf(group.id, model.id),
            provider: group.id, model: model.id,
            name: model.name || model.id,
            providerName: group.name || group.id,
            aggregate: false,
            contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : 0,
          })
        }
      }
      if (!selection || !selection.provider) return candidates
      const same = candidates
        .filter(item => item.provider === selection.provider)
        .sort((a, b) => (b.contextWindow || 0) - (a.contextWindow || 0))
      const rest = candidates.filter(item => item.provider !== selection.provider)
      return [...same, ...rest]
    }

    function selectionLabel(selection, state, inventory) {
      if (!selection || !selection.model) return ''
      const fake = fakeMemberOf(selection)
      const pid = state && state.providerId
      if (fake || (state && selection.provider === pid)) {
        const aggregateId = fake ? fake.aggregate.id : aggregateIdOfFake(selection.model)
        const stateRow = Array.isArray(state.aggregates)
          ? state.aggregates.find(item => item && item.id === aggregateId) : null
        const invRow = inventory && Array.isArray(inventory.aggregates)
          ? inventory.aggregates.find(item => item && item.id === aggregateId) : null
        const member = (fake && fake.member) || [
          ...((invRow && Array.isArray(invRow.members)) ? invRow.members : []),
          ...((stateRow && Array.isArray(stateRow.members)) ? stateRow.members : []),
        ].find(item => item && item.fakeId === selection.model) || null
        if (!member) return selection.model
        const group = inventory && Array.isArray(inventory.groups)
          ? inventory.groups.find(item => item && item.id === member.provider) : null
        const model = group && Array.isArray(group.models)
          ? group.models.find(item => item && item.id === member.model) : null
        return `${group ? (group.name || group.id) : member.provider} · ${model ? (model.name || model.id) : member.model}`
      }
      const group = inventory && Array.isArray(inventory.groups)
        ? inventory.groups.find(item => item && item.id === selection.provider)
        : null
      const model = group && Array.isArray(group.models)
        ? group.models.find(item => item && item.id === selection.model)
        : null
      return `${group ? (group.name || group.id) : (selection.provider || '未知来源')} · ${model ? (model.name || model.id) : selection.model}`
    }

    /**
     * The inventory puts effort metadata either at the top level (real
     * providers: `{ reasoning: true, efforts: [...] }`) or nested under
     * `reasoning` (some older snapshots/fixtures). The settings editor needs
     * the per-model list in both shapes to offer independent checkboxes for
     * each aggregate member.
     */
    function effortOptionsFor(inventory, provider, model) {
      const group = inventory && Array.isArray(inventory.groups)
        ? inventory.groups.find(item => item && item.id === provider) : null
      const info = group && Array.isArray(group.models)
        ? group.models.find(item => item && item.id === model) : null
      const efforts = info
        ? (Array.isArray(info.efforts) ? info.efforts
          : (info.reasoning && typeof info.reasoning === 'object' && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : []))
        : []
      return efforts.filter(effort => effort && typeof effort.id === 'string' && effort.id.length > 0)
    }

    function ImageGuardDock(props) {
      const input = typeof props.useInput === 'function' ? props.useInput(s => s) : null
      let selection = null
      try {
        if (typeof props.useProjection === 'function') {
          const projected = props.useProjection('modelSelection')
          selection = projected ? (projected.next ?? projected.lastUsed ?? null) : null
        }
      } catch { selection = null }

      const [snap, setSnap] = useState({ state: null, inventory: null })
      const [targetKey, setTargetKey] = useState('')
      const [busy, setBusy] = useState(false)
      const [guardError, setGuardError] = useState('')
      const alive = useRef(true)
      const selectionProvider = selection ? selection.provider : ''
      const selectionModel = selection ? selection.model : ''

      const refresh = useCallback(async () => {
        try {
          const next = await loadPluginSnapshot()
          if (!alive.current) return
          setSnap(previous => ({
            state: next.state || previous.state,
            inventory: next.inventory || previous.inventory,
          }))
        } catch { /* keep the previous snapshot; the host still enforces images */ }
      }, [])

      useEffect(() => {
        alive.current = true
        void refresh()
        const timer = setInterval(() => { void refresh() }, 30000)
        const onFocus = () => { void refresh() }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('focus', onFocus)
        return () => {
          alive.current = false
          clearInterval(timer)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('focus', onFocus)
        }
      }, [refresh, selectionProvider, selectionModel])

      const attachmentIds = input && Array.isArray(input.attachmentIds) ? input.attachmentIds : EMPTY_ARRAY
      let imageIds = []
      try {
        if (typeof props.imagesInDraft === 'function' && attachmentIds.length > 0) imageIds = props.imagesInDraft(attachmentIds)
      } catch { imageIds = [] }
      if (!Array.isArray(imageIds)) imageIds = []

      const capability = modelCapability(selection, snap.state, snap.inventory)
      const candidates = imageSwitchCandidates(snap.state, snap.inventory, selection)
      const shouldBlock = imageIds.length > 0 && capability.known && capability.vision !== true
      const showInfo = imageIds.length > 0 && capability.known && capability.aggregate && capability.vision === true
      const setBlock = props.setImageBlock

      useEffect(() => {
        if (typeof setBlock === 'function') setBlock(shouldBlock)
      }, [shouldBlock, setBlock])
      useEffect(() => () => {
        if (typeof setBlock === 'function') setBlock(false)
      }, [setBlock])

      if (!input || imageIds.length === 0) return null
      if (showInfo) {
        return h('div', { className: 'mfig-dock', 'data-tone': 'info', role: 'status' },
          '已附加图片：Model Fuse 会自动选择支持图片的成员处理，不会把图片发给纯文本成员。')
      }
      if (!shouldBlock) return null

      const chosen = candidates.find(item => item.key === targetKey) || candidates[0] || null
      const actions = props.inputActions || {}
      const removeImages = () => {
        if (typeof actions.removeAttachment !== 'function') return
        for (const id of imageIds) {
          try { actions.removeAttachment(id) } catch { /* next render retries the state; host remains guard */ }
        }
      }
      const switchModel = async () => {
        if (!chosen || typeof props.switchSessionModel !== 'function') return
        setBusy(true)
        setGuardError('')
        try {
          const result = await props.switchSessionModel({ provider: chosen.provider, model: chosen.model })
          if (result && result.ok === false) setGuardError(result.error || '切换模型失败，请重试')
          else {
            void refresh()
          }
        } catch (error) {
          setGuardError(error && error.message ? error.message : '切换模型失败，请重试')
        } finally {
          setBusy(false)
        }
      }
      const name = selectionLabel(selection, snap.state, snap.inventory) || selectionModel
      return h('section', { className: 'mfig-dock', role: 'alert', 'aria-label': '图片与当前模型不匹配' },
        h('div', { className: 'mfig-title' }, '当前模型无法处理图片'),
        h('div', { className: 'mfig-text' }, `当前模型「${name}」不支持图片输入，草稿里有 ${imageIds.length} 张图片。请先切换模型，或移除图片后再发送；插件不会把图片发给纯文本模型。`),
        candidates.length > 0
          ? h('div', { className: 'mfig-row' },
              h('select', {
                className: 'mfig-select',
                'aria-label': '选择支持图片的模型',
                value: chosen ? chosen.key : '',
                disabled: busy,
                onChange: event => { setTargetKey(event.target.value); setGuardError('') },
              }, candidates.map(item => h('option', { key: item.key, value: item.key }, `${item.providerName} · ${item.name}`))),
              h('button', {
                type: 'button', className: 'mfig-btn mfig-btn-primary', disabled: busy,
                onClick: () => void switchModel(),
              }, busy ? '切换中…' : '切换模型并保留草稿'))
          : h('div', { className: 'mfig-text' }, '没有其他可用且支持图片的模型。请恢复视觉模型，或移除图片后再发送。'),
        h('div', { className: 'mfig-row' },
          h('button', { type: 'button', className: 'mfig-btn', disabled: busy, onClick: removeImages }, `移除图片（${imageIds.length}）`),
          h('span', { className: 'mfig-text' }, '切换后不会自动发送，确认草稿后再点发送。')),
        guardError ? h('div', { className: 'mfig-error', role: 'alert' }, guardError) : null)
    }
    const EMPTY_ARRAY = []

    function enabledAggregatesOf(state) {
      return (Array.isArray(state && state.aggregates) ? state.aggregates : [])
        .filter(row => row && row.enabled !== false && Array.isArray(row.members) && row.members.length > 0)
    }

    function aggregateMenuOptions(state) {
      return [
        { value: '', label: '无聚合' },
        ...enabledAggregatesOf(state).map(row => ({ value: row.id, label: row.name || row.id })),
      ]
    }
    const NO_AGGREGATE_ITEM = '__none__'
    function aggregateMenuItems(state) {
      return aggregateMenuOptions(state).map(option => ({
        id: option.value || NO_AGGREGATE_ITEM,
        label: option.label,
      }))
    }

    /**
     * Independent, per-session aggregate mode selector. It lives in the
     * composer tool row immediately before the native model picker, so choosing
     * an aggregate never masquerades as picking a concrete model. The native
     * picker then lists that aggregate's member models (and automatically
     * routes them).
     */
    function AggregateDock(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      let selection = null
      try {
        if (typeof props.useProjection === 'function') {
          const projected = props.useProjection('modelSelection')
          selection = projected ? (projected.next ?? projected.lastUsed ?? null) : null
        }
      } catch { selection = null }

      const [snap, setSnap] = useState({ state: null, inventory: null })
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [open, setOpen] = useState(false)
      const alive = useRef(true)

      const refresh = useCallback(async () => {
        try {
          const next = await loadPluginSnapshot()
          if (!alive.current) return
          setSnap(previous => ({
            state: next.state || previous.state,
            inventory: next.inventory || previous.inventory,
          }))
        } catch { /* keep the last snapshot; the host endpoint stays authoritative */ }
      }, [])

      useEffect(() => {
        alive.current = true
        void refresh()
        const timer = setInterval(() => { void refresh() }, 15000)
        const onFocus = () => { void refresh() }
        const onState = event => {
          if (event && event.detail && Array.isArray(event.detail.aggregates)) {
            setSnap(previous => ({ ...previous, state: event.detail }))
          }
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('focus', onFocus)
          window.addEventListener('model-fuse:state', onState)
        }
        return () => {
          alive.current = false
          clearInterval(timer)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', onFocus)
            window.removeEventListener('model-fuse:state', onState)
          }
        }
      }, [refresh])

      const state = snap.state
      if (!sessionId || !state) return null
      const pid = state.providerId || 'model-fuse'
      const aggregates = enabledAggregatesOf(state)
      const selectedAggregateId = selection && selection.provider === pid && typeof selection.model === 'string'
        ? aggregateIdOfFake(selection.model) : ''
      const current = aggregates.find(row => row.id === selectedAggregateId) || null
      if (aggregates.length === 0 && !current) return null
      const menuOptions = aggregateMenuOptions(state)
      const menuItems = aggregateMenuItems(state)
      const selectedItemId = current ? current.id : NO_AGGREGATE_ITEM

      const changeTo = async nextId => {
        if (busy) return
        setError('')
        let target = null
        if (nextId === '') {
          target = fallbackRealSelection(sessionId, snap.inventory)
          if (!target) {
            setError('当前没有可用的原生模型，请先在模型设置中启用模型或稍后重试。')
            return
          }
        } else {
          const aggregate = aggregates.find(row => row.id === nextId)
          const first = aggregate && Array.isArray(aggregate.members) ? aggregate.members[0] : null
          if (!first || !first.fakeId) {
            setError('这个聚合当前没有可用成员，请先到设置页检查聚合。')
            return
          }
          target = { provider: pid, model: first.fakeId }
        }
        setBusy(true)
        try {
          const result = await props.switchSessionModel(target)
          if (result && result.ok === false) {
            setError(result.error || '切换模型失败，请重试。')
            return
          }
          if (nextId === '') rememberRealSelection(sessionId, target)
          void refresh()
        } catch (err) {
          setError(err && err.message ? err.message : '切换模型失败，请重试。')
        } finally {
          setBusy(false)
        }
      }

      const label = current ? (current.name || current.id) : '无聚合'
      const trigger = h('button', {
        type: 'button',
        className: 'mfagg-chip',
        'aria-label': '选择本次会话使用的聚合模型',
        'aria-haspopup': 'menu',
        'aria-expanded': open ? 'true' : 'false',
        'aria-invalid': error ? 'true' : undefined,
        title: error || '选择本次会话使用的聚合模型',
        disabled: busy || aggregates.length === 0,
        onClick: () => { setOpen(value => !value) },
      },
        h('span', { className: 'mfagg-chip-label' }, label),
        h('svg', {
          className: 'mfagg-chevron', 'aria-hidden': 'true', viewBox: '0 0 16 16',
          width: 12, height: 12, focusable: 'false',
        }, h('path', {
          d: 'M3.5 6l4.5 4.5L12.5 6', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        })))

      if (Menu) {
        return h(React.Fragment, null,
          h(Menu, {
            open,
            anchor: trigger,
            items: menuItems,
            selectedId: selectedItemId,
            onSelect: id => {
              setOpen(false)
              void changeTo(id === NO_AGGREGATE_ITEM ? '' : id)
            },
            onClose: () => { setOpen(false) },
            align: 'end',
            side: 'top',
            portal: true,
            className: 'mfagg-control',
            listClassName: 'mfagg-menu',
          }, error ? h('div', { className: 'mfagg-menu-error', role: 'alert' }, error) : null),
          error && !open ? h('span', {
            className: 'mfagg-error', role: 'alert', title: error,
            'aria-label': `切换模型失败：${error}`,
          }, '!') : null)
      }

      return h(React.Fragment, null,
        h('span', { className: 'mfagg-control' },
          h('select', {
            className: 'mfagg-native',
            'aria-label': '选择本次会话使用的聚合模型',
            'aria-invalid': error ? 'true' : undefined,
            title: error || '选择本次会话使用的聚合模型',
            value: current ? current.id : '',
            disabled: busy || aggregates.length === 0,
            onChange: event => { void changeTo(event.target.value) },
          }, menuOptions.map(option => h('option', { key: option.value || NO_AGGREGATE_ITEM, value: option.value }, option.label)))),
        error ? h('span', { className: 'mfagg-error', role: 'alert', title: error, 'aria-label': `切换模型失败：${error}` }, '!') : null)
    }

    function memberStatus(member, now) {
      const quota = member.quota
      const labels = {
        billing: '余额不足', rate_limit: '限速冷却', quota: '额度冷却', risk: '风控冷却',
        auth: '凭据冷却', unavailable: '不可用冷却', timeout: '超时冷却', transient: '临时故障冷却',
      }
      const label = labels[quota?.kind] || '额度冷却'
      const scope = member.holdScope === 'provider' ? '（整个来源）' : ''
      if (quota && typeof quota.until === 'number' && quota.until > now) {
        return { tone: 'warn', text: `${label}${scope} · ${fmtRemaining(quota.until - now)}后重试` }
      }
      if (quota && quota.until === null) return { tone: 'error', text: `${label}${scope} · 等待手动恢复` }
      if (member.active) return { tone: 'ok', text: '当前使用' }
      return { tone: 'neutral', text: '可用 · 待命' }
    }

    function statusLine(event) {
      if (event.action === 'continued') return { tone: 'ok', text: `已自动续写：${event.from.provider}/${event.from.model} → ${event.to.provider}/${event.to.model}` }
      if (event.action === 'cancelled') {
        const reason = { superseded: '被新的用户消息取代', 'model changed': '已切换模型', replaced: '被新任务取代', disposed: '会话已释放', stopped: '已点停止', 'stopped before delivery': '本轮已停止' }[event.reason] || event.reason
        return { tone: 'neutral', text: `未续写（${reason}）` }
      }
      if (event.action === 'skipped') return { tone: 'warn', text: `未续写（${event.reason === 'aborted' ? '本轮已中止' : event.reason === 'no free member' ? '没有其他可用成员' : event.reason}）` }
      if (event.action === 'failed') return { tone: 'error', text: `自动续写投递失败：${event.reason}` }
      return { tone: 'neutral', text: String(event.action) }
    }

    function Page() {
      const [state, setState] = useState(null)
      const [inventory, setInventory] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)
      const [tab, setTab] = useState('aggregates')
      const [editing, setEditing] = useState(null)
      const [confirmDelete, setConfirmDelete] = useState(null)
      const [query, setQuery] = useState('')
      const [providerFilter, setProviderFilter] = useState('all')
      const [onlyHidden, setOnlyHidden] = useState(false)
      const [clock, setClock] = useState(Date.now())
      const [adding, setAdding] = useState('')

      const refresh = useCallback(async (showErrors) => {
        try {
          const next = await api('/state', { method: 'GET', headers: {} })
          updateDirectoryFilterState(next)
          setState(next)
          setClock(Date.now())
          if (showErrors) setError('')
        } catch (e) { if (showErrors) setError(e.message) }
      }, [])

      const loadAll = useCallback(async () => {
        try {
          const [s, inv] = await Promise.all([api('/state', { method: 'GET', headers: {} }), api('/inventory', { method: 'GET', headers: {} })])
          updateDirectoryFilterState(s)
          setState(s); setInventory(inv); setClock(Date.now()); setError('')
        } catch (e) { setError(e.message) }
      }, [])

      useEffect(() => { void loadAll() }, [loadAll])
      useEffect(() => {
        let live = true
        const tick = async () => {
          setClock(Date.now())
          void refresh(false)
          try {
            const inv = await api('/inventory', { method: 'GET', headers: {} })
            if (live) setInventory(inv)
          } catch { /* the next tick retries; a manual refresh shows any error */ }
        }
        const t = setInterval(() => { void tick() }, 15000)
        return () => { live = false; clearInterval(t) }
      }, [refresh])

      const act = useCallback(async (path, body, okMessage) => {
        setBusy(true); setError(''); setNotice('')
        try {
          const result = await api(path, { method: 'POST', body: JSON.stringify(body || {}) })
          if (result.aggregates) { updateDirectoryFilterState(result); setState(result) }
          else await refresh(true)
          setClock(Date.now())
          if (okMessage) setNotice(okMessage)
          return result
        } catch (e) { setError(e.message); return null }
        finally { setBusy(false) }
      }, [refresh])

      const hiddenSet = useMemo(() => new Set(state ? state.hidden : []), [state])
      const providerNames = useMemo(() => {
        const names = {}
        if (inventory && inventory.groups) for (const g of inventory.groups) names[g.id] = g.name
        return names
      }, [inventory])

      const startCreate = () => { setConfirmDelete(null); setAdding(''); setNotice(''); setError(''); setEditing({ id: null, name: '', description: '', members: [] }); setTab('aggregates') }
      const startEdit = pool => { setConfirmDelete(null); setAdding(''); setNotice(''); setError(''); setEditing({ id: pool.id, name: pool.name, description: pool.description || '', members: pool.members.map(m => ({ provider: m.provider, model: m.model, efforts: Array.isArray(m.efforts) ? m.efforts.slice() : (typeof m.effort === 'string' && m.effort ? [m.effort] : []) })) }) }

      const saveAggregate = async () => {
        if (!editing || busy) return
        const aggregate = { name: editing.name.trim(), description: editing.description.trim(), members: editing.members }
        if (editing.id) aggregate.id = editing.id
        if (!aggregate.name || aggregate.members.length === 0) { setError('请先填写聚合模型名称，并至少加入一个模型。'); return }
        const result = await act('/aggregates', { aggregate }, editing.id ? '已保存聚合模型。' : '已创建聚合模型。')
        if (result) { setEditing(null); setAdding('') }
      }

      const toggleVisibility = async (provider, model, hidden) => {
        if (busy) return
        await act('/visibility', { provider, models: [model], hidden }, hidden ? `已隐藏 ${model}。` : `已在选择器中恢复 ${model}。`)
      }

      const toggleProvider = async (group, hideAll) => {
        if (busy) return
        const models = group.models.map(m => m.id)
        await act('/visibility', { provider: group.id, models, hidden: hideAll }, hideAll ? `已隐藏 ${group.name} 的全部 ${models.length} 个模型。` : `已恢复显示 ${group.name} 的全部 ${models.length} 个模型。`)
      }

      const filteredGroups = useMemo(() => {
        if (!inventory || !inventory.groups) return []
        const q = query.trim().toLowerCase()
        return inventory.groups
          .filter(g => providerFilter === 'all' || g.id === providerFilter)
          .map(g => ({ ...g, models: g.models.filter(m => {
            if (onlyHidden && !hiddenSet.has(keyOf(g.id, m.id))) return false
            if (!q) return true
            return m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || g.name.toLowerCase().includes(q) || g.id.toLowerCase().includes(q)
          }) }))
          .filter(g => g.models.length > 0)
      }, [inventory, hiddenSet, query, providerFilter, onlyHidden])

      const visibleHiddenCount = useMemo(() => {
        if (!inventory || !inventory.groups) return 0
        let n = 0
        for (const g of inventory.groups) for (const m of g.models) if (hiddenSet.has(keyOf(g.id, m.id))) n++
        return n
      }, [inventory, hiddenSet])

      const totals = useMemo(() => {
        if (!inventory || !inventory.groups) return { models: 0, providers: inventory && inventory.failures ? inventory.failures.length : 0 }
        return { models: inventory.groups.reduce((n, g) => n + g.models.length, 0), providers: inventory.groups.length }
      }, [inventory])

      const nowMs = Math.max(clock, state ? state.now : 0)

      const renderAggregateEditor = () => {
        const addMember = key => {
          if (!key) return
          const at = key.indexOf('|')
          if (at <= 0) return
          const provider = key.slice(0, at), model = key.slice(at + 1)
          setEditing(prev => {
            if (!prev) return prev
            if (prev.members.some(m => m.provider === provider && m.model === model)) return prev
            return { ...prev, members: [...prev.members, { provider, model, efforts: [] }] }
          })
          setAdding('')
        }
        const move = (index, delta) => setEditing(prev => {
          if (!prev) return prev
          const target = index + delta
          if (target < 0 || target >= prev.members.length) return prev
          const members = prev.members.slice(); const tmp = members[index]; members[index] = members[target]; members[target] = tmp
          return { ...prev, members }
        })
        const remove = index => setEditing(prev => prev ? { ...prev, members: prev.members.filter((_, i) => i !== index) } : prev)
        const effortOptionsOf = m => effortOptionsFor(inventory, m.provider, m.model)
        const toggleMemberEffort = (index, effortId, checked) => setEditing(prev => {
          if (!prev) return prev
          const members = prev.members.map((member, i) => {
            if (i !== index) return member
            const current = Array.isArray(member.efforts) ? member.efforts : []
            const efforts = checked ? [...current.filter(id => id !== effortId), effortId] : current.filter(id => id !== effortId)
            return { ...member, efforts }
          })
          return { ...prev, members }
        })
        return h('section', { className: 'mf-card', 'aria-label': editing.id ? '编辑聚合模型' : '新建聚合模型' },
          h('div', { className: 'mf-card-head' },
            h('h3', { className: 'mf-card-title' }, editing.id ? `编辑「${editing.name}」` : '新建聚合模型'),
            h('span', { className: 'mf-badge mf-badge-info' }, '按顺序轮换 · 会话粘性')),
          h('div', { className: 'mf-form' },
            h('label', { className: 'mf-field' }, h('span', { className: 'mf-label' }, '显示名称'),
              h('input', { className: 'mf-input', value: editing.name, maxLength: 64, placeholder: '例如：主力模型池', disabled: busy, onChange: e => setEditing(prev => ({ ...prev, name: e.target.value })) })),
            h('label', { className: 'mf-field' }, h('span', { className: 'mf-label' }, '说明（可选）'),
              h('input', { className: 'mf-input', value: editing.description, maxLength: 280, placeholder: '仅用于在设置页标识这个聚合的一句说明', disabled: busy, onChange: e => setEditing(prev => ({ ...prev, description: e.target.value })) })),
            editing.members.length === 0
              ? h('div', { className: 'mf-empty', style: { padding: '16px' } }, '还没有成员。从下方添加真实的原厂模型，添加顺序就是使用顺序。')
              : h('div', { className: 'mf-list', role: 'list', 'aria-label': '聚合成员顺序' }, editing.members.map((m, index) => {
                  const label = memberLabel(inventory, m.provider, m.model)
                  const hidden = hiddenSet.has(keyOf(m.provider, m.model))
                  const effortOptions = effortOptionsOf(m)
                  const selectedEfforts = Array.isArray(m.efforts) ? m.efforts : []
                  return h('div', { className: 'mf-row', role: 'listitem', key: keyOf(m.provider, m.model) },
                    h('span', { className: 'mf-order', 'aria-label': `第 ${index + 1} 个` }, index + 1),
                    h('div', { className: 'mf-row-main' },
                      h('span', { className: 'mf-model-name' }, label.modelName || m.model),
                      h('span', { className: 'mf-kv' }, h('span', null, label.providerName), label.modelName && label.modelName !== m.model ? h('span', { className: 'mf-mono' }, m.model) : null)),
                    hidden ? h(Badge, { tone: 'neutral' }, '已隐藏 · 无模式不显示') : null,
                    h('div', { className: 'mf-row-actions' },
                      h('button', { type: 'button', className: 'mf-btn mf-btn-icon', 'aria-label': `上移 ${m.model}`, title: '上移（更优先）', disabled: busy || index === 0, onClick: () => move(index, -1) }, '↑'),
                      h('button', { type: 'button', className: 'mf-btn mf-btn-icon', 'aria-label': `下移 ${m.model}`, title: '下移（降优先级）', disabled: busy || index === editing.members.length - 1, onClick: () => move(index, 1) }, '↓'),
                      h('button', { type: 'button', className: 'mf-btn mf-btn-icon', 'aria-label': `移除 ${m.model}`, title: '移除', disabled: busy, onClick: () => remove(index) }, '×')),
                    h('div', { className: 'mf-efforts', role: 'group', 'aria-label': `${m.model} 的思考强度选项` },
                      h('span', null, '可选思考强度'),
                      effortOptions.length > 0
                        ? effortOptions.map(effort => h('label', { key: effort.id, className: 'mf-effort-option' },
                          h('input', { type: 'checkbox', className: 'mf-check', checked: selectedEfforts.includes(effort.id), disabled: busy, onChange: e => toggleMemberEffort(index, effort.id, e.target.checked) }),
                          h('span', null, effort.name || effort.id)))
                        : h('span', null, '该模型未声明可调强度（使用模型默认）')),
                )})),
            h('div', { className: 'mf-inline' },
              h('select', { className: 'mf-select mf-grow', 'aria-label': '选择要加入聚合的模型', value: adding, disabled: busy || !inventory, onChange: e => { setAdding(e.target.value); addMember(e.target.value) } },
                h('option', { value: '' }, inventory ? '添加模型…' : '正在读取模型清单…'),
                inventory ? inventory.groups.map(group => h('optgroup', { key: group.id, label: group.name },
                  group.models.filter(m => !(editing.members.some(x => x.provider === group.id && x.model === m.id))).map(m => h('option', { key: m.id, value: `${group.id}|${m.id}` }, m.name === m.id ? m.id : `${m.name}（${m.id}）`)))) : null)),
            h('p', { className: 'mf-note' }, '每个成员在聚合内对应一个假模型；在原生模型选择器选哪个假模型，只决定本次请求首试哪个真实成员。失败后按原有冷却、限流、风控、额度与上下文规则回退。每个成员可勾选多个支持的思考强度，假模型只提供这些选项；回退到不支持所选强度的成员时，使用该成员自身默认。未勾选任何强度时使用模型默认。隐藏只影响「无」模式的选择器，聚合始终显示全部成员。'),
            h('div', { className: 'mf-toolbar' },
              h('button', { type: 'button', className: 'mf-btn mf-btn-primary', disabled: busy || !editing.name.trim() || editing.members.length === 0, onClick: () => void saveAggregate() }, busy ? '保存中…' : editing.id ? '保存修改' : '创建聚合模型'),
              h('button', { type: 'button', className: 'mf-btn', disabled: busy, onClick: () => { setEditing(null); setAdding(''); setError('') } }, '取消'))))
      }

      const renderPools = () => {
        if (!state) return null
        const pools = state.aggregates
        return h(React.Fragment, null,
          h('div', { className: 'mf-toolbar' },
            h('span', { className: 'mf-muted mf-small' }, '每个成员生成一个同名的假模型；在原生选择器里选择成员假模型指定首试成员，失败后按设定顺序自动切换。'),
            h('span', { className: 'mf-spacer' }),
            !editing ? h('button', { type: 'button', className: 'mf-btn mf-btn-primary', disabled: busy, onClick: startCreate }, '＋ 新建聚合模型') : null),
          editing ? renderAggregateEditor() : null,
          pools.length === 0 && !editing ? h('div', { className: 'mf-empty' },
            h('div', { className: null }, '还没有聚合模型'),
            h('div', { className: 'mf-small', style: { maxWidth: '460px' } }, '把常用的几个模型按顺序打包。比如先用手头的免费模型，额度用完再自动换下一个，不需要每次手动改选模型。'),
            h('button', { type: 'button', className: 'mf-btn mf-btn-primary', disabled: busy, onClick: startCreate }, '创建第一个聚合模型')) : null,
          pools.map(pool => {
            const active = pool.active
            const next = pool.next
            return h('section', { className: 'mf-card', key: pool.id, 'aria-label': `聚合模型 ${pool.name}` },
              h('div', { className: 'mf-card-head' },
                h('h3', { className: 'mf-card-title' }, pool.name),
                h(Badge, { tone: 'info' }, `${pool.members.length} 个成员`),
                pool.sessions > 0 ? h(Badge, { tone: 'neutral' }, `${pool.sessions} 个会话已粘住`) : null,
                h('div', { className: 'mf-toolbar' },
                  h('button', { type: 'button', className: 'mf-btn', disabled: busy, onClick: () => startEdit(pool) }, '编辑'),
                  h('button', { type: 'button', className: 'mf-btn', disabled: busy, title: '清除本聚合所有成员冷却与会话粘性，并重新从第一位开始', onClick: () => void act('/reset', { aggregateId: pool.id }, `已重置「${pool.name}」，冷却与会话粘性已清除，将从第一位重新开始。`) }, '重置轮换'),
                  h('button', { type: 'button', className: `mf-btn ${confirmDelete === pool.id ? 'mf-btn-danger' : ''}`, disabled: busy, onClick: () => { if (confirmDelete === pool.id) { setConfirmDelete(null); void act('/aggregates/delete', { id: pool.id }, `已删除聚合模型「${pool.name}」。`) } else setConfirmDelete(pool.id) } }, confirmDelete === pool.id ? '确认删除' : '删除'))),
              pool.description ? h('p', { className: 'mf-note' }, pool.description) : null,
              h('p', { className: 'mf-note' }, state.config && state.config.spreadSessions === false
                ? '当前为顺序优先模式：新会话沿用当前可用成员，同一会话仍优先粘住上次健康的成员。'
                : '当前为会话均衡模式：同一会话粘住上次健康的成员；新会话优先分散到最近较少会话使用的可用成员，避免所有会话同时撞上同一账号的风控、限流或额度。'),
              h('div', { className: 'mf-kv' },
                h('span', null, '假模型标识：', h('span', { className: 'mf-mono' }, pool.members.map(m => m.fakeId || `${pool.id}`).join(' / '))),
                active ? h('span', null, '最近使用：', h('span', { className: 'mf-mono' }, `${active.provider} / ${active.model}`)) : null,
                !active && next ? h('span', null, '下一位：', h('span', { className: 'mf-mono' }, `${next.provider} / ${next.model}`)) : null),
              h('div', { className: 'mf-list', role: 'list', 'aria-label': `${pool.name} 的成员顺序` }, pool.members.map((m, index) => {
                const label = memberLabel(inventory, m.provider, m.model)
                const status = memberStatus(m, nowMs)
                return h('div', { className: 'mf-row', role: 'listitem', key: keyOf(m.provider, m.model) },
                  h('span', { className: 'mf-order', 'aria-label': `第 ${index + 1} 位` }, index + 1),
                  h('div', { className: 'mf-row-main' },
                    h('span', { className: 'mf-model-name' }, label.modelName || m.model),
                    h('span', { className: 'mf-kv' }, h('span', null, label.providerName), label.modelName && label.modelName !== m.model ? h('span', { className: 'mf-mono' }, m.model) : null),
                    h('span', { className: 'mf-kv mf-small' }, '假模型：', h('span', { className: 'mf-mono' }, m.fakeId || '—'), ' · 思考强度：', h('span', null, Array.isArray(m.efforts) && m.efforts.length > 0 ? m.efforts.join(' / ') : '模型默认')),
                    m.quota && (m.quota.until === null || m.quota.until > nowMs) ? h('span', { className: 'mf-small mf-muted', title: m.quota.message }, `${m.quota.code}${m.quota.status ? ` · HTTP ${m.quota.status}` : ''}：${m.quota.message}`) : null),
                  h('div', { className: 'mf-row-actions' },
                    m.pinnedSessions > 0 ? h(Badge, { tone: 'neutral' }, `${m.pinnedSessions} 个会话`) : null,
                    m.hidden ? h(Badge, { tone: 'neutral' }, '已隐藏 · 无模式不显示') : null,
                    h(Badge, { tone: status.tone }, status.text),
                    (!m.available || (m.quota && (m.quota.until === null || m.quota.until > nowMs))) ? h('button', { type: 'button', className: 'mf-btn', disabled: busy, title: '立即恢复此成员（清除成员或整个来源的冷却）并设为当前使用', onClick: () => void act('/reset', { provider: m.provider, model: m.model }, `已恢复 ${m.model}，并设为使用当前成员。`) }, '恢复此成员') : null))
              })))
          }),
          state.continuations && state.continuations.length > 0 ? h('div', { className: 'mf-activity' },
            h('div', { className: 'mf-muted mf-small', style: { fontWeight: 600 } }, '最近的自动续写'),
            state.continuations.slice(-5).reverse().map((event, index) => {
              const line = statusLine(event)
              return h('div', { className: 'mf-activity-row', key: `${event.at}-${index}` }, h(Badge, { tone: line.tone }, line.text), h('span', { className: 'mf-muted mf-small' }, new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })))
            }),
            h('p', { className: 'mf-note' }, '回答中途因额度、限流、风控、凭据、本机依赖、超时或临时服务异常中断时，已生成的内容会原样保留；随后插件自动续写一条消息，让下一个可用成员接着完成。不想自动续写时请点停止、切换模型，或直接发送自己的新消息。没有其他可用成员时，回答会停下并附上提示，不会在后台反复重试。')) : null)
      }

      const renderVisibility = () => {
        if (!state || !inventory) return null
        const hasHidden = state.hidden.length > 0
        return h(React.Fragment, null,
          h('section', { className: 'mf-card' },
            h('div', { className: 'mf-card-head' },
              h('h3', { className: 'mf-card-title' }, '模型选择器里显示哪些模型'),
              h(Badge, { tone: visibleHiddenCount > 0 ? 'info' : 'neutral' }, `已隐藏 ${visibleHiddenCount} 个`)),
            h('p', { className: 'mf-note' }, '取消勾选“显示”即可把这个模型从“无聚合”模式的聊天模型选择器中隐藏。这里只精简选择器：不删除插件、不卸载来源、不改第三方配置；隐藏的模型仍能在聚合里使用，也能被已有的会话或明确指定模型名的 API 调用。'),
            h('div', { className: 'mf-inline' },
              h('input', { className: 'mf-input mf-grow', type: 'search', 'aria-label': '搜索模型或来源', placeholder: '搜索模型名或来源…', value: query, onChange: e => setQuery(e.target.value) }),
              h('select', { className: 'mf-select', 'aria-label': '按来源筛选', value: providerFilter, onChange: e => setProviderFilter(e.target.value) },
                h('option', { value: 'all' }, `全部来源（${totals.providers}）`),
                inventory.groups.map(g => h('option', { key: g.id, value: g.id }, `${g.name}（${g.models.length}）`))),
              h('label', { className: 'mf-check-label' }, h('input', { type: 'checkbox', className: 'mf-check', checked: onlyHidden, onChange: e => setOnlyHidden(e.target.checked) }), '只看已隐藏'),
              h('span', { className: 'mf-spacer' }),
              h('button', { type: 'button', className: 'mf-btn', disabled: busy || !hasHidden, onClick: () => void act('/visibility/clear', {}, '已恢复显示所有模型。') }, '全部恢复显示'))),
            inventory.failures && inventory.failures.length > 0 ? h('div', { className: 'mf-banner', role: 'status' }, `有 ${inventory.failures.length} 个来源的模型清单暂时读取失败，稍后会自动重新读取：${inventory.failures.map(f => f.name).join('、')}`) : null,
            query || providerFilter !== 'all' || onlyHidden ? h('div', { className: 'mf-kv' }, h('span', null, `筛选结果：${filteredGroups.reduce((n, g) => n + g.models.length, 0)} 个模型，来自 ${filteredGroups.length} 个来源`)) : null,
            filteredGroups.length === 0 ? h('div', { className: 'mf-empty' }, query || onlyHidden || providerFilter !== 'all' ? '没有符合筛选条件的模型。' : '当前没有可显示的模型。') : null,
            filteredGroups.map(group => {
              const hiddenInGroup = group.models.filter(m => hiddenSet.has(keyOf(group.id, m.id))).length
              const allHidden = group.models.every(m => hiddenSet.has(keyOf(group.id, m.id)))
              return h('div', { className: 'mf-provider', key: group.id },
                h('div', { className: 'mf-provider-head' },
                  h('span', { className: 'mf-provider-title' }, group.name),
                  h('span', { className: 'mf-count' }, query ? `匹配 ${group.models.length} 个` : `${group.models.length - hiddenInGroup} / ${group.models.length} 显示`),
                  h('span', { className: 'mf-spacer' }),
                  allHidden
                    ? h('button', { type: 'button', className: 'mf-btn', disabled: busy, onClick: () => void toggleProvider(group, false) }, '全部显示')
                    : h('button', { type: 'button', className: 'mf-btn', disabled: busy, onClick: () => void toggleProvider(group, true) }, '全部隐藏')),
                h('div', { className: 'mf-list', role: 'list', 'aria-label': `${group.name} 的模型` }, group.models.map(model => {
                  const visible = !hiddenSet.has(keyOf(group.id, model.id))
                  return h('label', { className: 'mf-row', role: 'listitem', key: model.id, style: { cursor: 'pointer' } },
                    h('input', { type: 'checkbox', className: 'mf-check', checked: visible, disabled: busy, 'aria-label': `在选择器中显示 ${group.name} 的 ${model.id}`, onChange: e => void toggleVisibility(group.id, model.id, !e.target.checked) }),
                    h('div', { className: 'mf-row-main' },
                      h('span', { className: 'mf-model-name' }, model.name || model.id),
                      model.name && model.name !== model.id ? h('span', { className: 'mf-muted mf-small mf-mono' }, model.id) : null),
                    h('div', { className: 'mf-row-actions' },
                      model.contextWindow ? h(Badge, { tone: 'neutral' }, fmtContext(model.contextWindow)) : null,
                      model.vision ? h(Badge, { tone: 'neutral' }, '支持图片') : null,
                      visible ? null : h(Badge, { tone: 'neutral' }, '已隐藏')))
                })))
            }),
          h('p', { className: 'mf-note' }, '说明：隐藏只影响“无聚合”模式；聊天输入框底部工具栏的聚合选择器独立决定本次会话使用哪个聚合，聚合成员不受隐藏影响。'),
          state.hidden.length > visibleHiddenCount ? h('p', { className: 'mf-note' }, `另有 ${state.hidden.length - visibleHiddenCount} 条隐藏记录对应的模型当前不在可用清单中；它们会在模型重新上线后继续生效。`) : null
        )
      }

      return h('div', { className: 'mf-root' },
        h('style', null, CSS),
        h('div', { className: 'mf-head' },
          h('div', { className: 'mf-heading' },
            h('h2', { className: 'mf-title' }, 'Model Fuse · 模型聚合'),
            h('p', { className: 'mf-sub' }, '精简模型选择器，把一组模型打包成一个自动轮换的模型。成员额度耗尽、限流、风控停用、凭据缺失、超时或临时故障时冷却并切到下一个，并按会话粘性与上下文窗口选择成员；回答中途被中断时，插件自动续写。聚合选择按会话隔离，不会修改全局默认模型。')),
          h('button', { type: 'button', className: 'mf-btn', disabled: busy, onClick: () => { setError(''); setNotice(''); void loadAll() } }, busy ? '处理中…' : '刷新清单')),
        h('div', { className: 'mf-tabs', role: 'tablist', 'aria-label': 'Model Fuse 页面' },
          h('button', { type: 'button', role: 'tab', className: 'mf-tab', 'aria-selected': tab === 'aggregates', onClick: () => setTab('aggregates') }, '聚合模型', h('span', { className: 'mf-count' }, state ? state.aggregates.length : '…')),
          h('button', { type: 'button', role: 'tab', className: 'mf-tab', 'aria-selected': tab === 'visibility', onClick: () => setTab('visibility') }, '隐藏模型', h('span', { className: 'mf-count' }, state ? visibleHiddenCount : '…'))),
        error ? h('div', { className: 'mf-banner mf-banner-error', role: 'alert' }, error) : null,
        notice && !error ? h('div', { className: 'mf-banner mf-banner-ok', role: 'status' }, notice) : null,
        !state && !error ? h('div', { className: 'mf-empty', role: 'status' }, '正在读取 Model Fuse 配置…') : null,
        state && tab === 'aggregates' ? renderPools() : null,
        state && tab === 'visibility' ? renderVisibility() : null)
    }

    return {
      inject: ['slots'],
      __test: {
        aggregateIdOfFake, fmtRemaining, requestSessionModel, loadPluginSnapshot,
        rememberRealSelection, recalledRealSelection, fallbackRealSelection,
        migrateSessionDirectory, wrapDirectory, selectDirectoryViaSession, patchDirectoryFor, disposeDirectoryPatch,
        attachModelDirectories, ensureCatalogForState, refreshSharedModelCatalog, catalogHasFakeModels,
        ensureAggregateCatalogForSelection, healSessionCatalog,
        enabledAggregatesOf, aggregateMenuOptions, aggregateMenuItems, NO_AGGREGATE_ITEM,
        modelCapability, memberIsHeld, imageSwitchCandidates, selectionLabel, effortOptionsFor,
        directoryView, updateDirectoryFilterState,
      },
      apply(ctx) {
        const services = { remote: null, version: '', modelDirectories: null }
        modelDirectoriesService = null
        try {
          const boot = typeof window !== 'undefined' && window.__DSH_BOOT__
          if (boot && typeof boot.version === 'string') services.version = boot.version
        } catch {}
        try {
          const remote = typeof ctx.get === 'function' ? ctx.get('remote') : ctx.remote
          if (remote) services.remote = remote
        } catch {}
        try {
          if (!services.remote && typeof ctx.inject === 'function') {
            ctx.inject(['remote', 'remote.account'], scope => {
              services.remote = scope && scope.remote ? scope.remote : null
            })
          }
        } catch {}
        try {
          const directories = typeof ctx.get === 'function' ? ctx.get('modelDirectories') : ctx.modelDirectories
          if (directories) services.modelDirectories = attachModelDirectories(directories)
        } catch {}
        try {
          if (!services.modelDirectories && typeof ctx.inject === 'function') {
            ctx.inject(['modelDirectories'], scope => {
              const directories = scope && scope.modelDirectories ? scope.modelDirectories : null
              services.modelDirectories = attachModelDirectories(directories)
            })
          }
        } catch {}
        try {
          void loadPluginSnapshot().catch(() => {})
          if (typeof ctx.effect === 'function') ctx.effect(() => () => disposeDirectoryPatch(), 'model-fuse: session model picker')
        } catch {}
        try {
          const style = installDockStyles()
          if (style && typeof ctx.effect === 'function') {
            ctx.effect(() => () => {
              try { if (style.parentNode) style.parentNode.removeChild(style) } catch { /* already removed */ }
            }, 'model-fuse: dock styles')
          }
        } catch { /* unstyled fallback still works */ }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'model-fuse',
          order: 37,
          label: () => 'Model Fuse',
        }, props => h(ErrorBoundary, null, h(Page, props))))
        try {
          const getConversation = sessionId => {
            try {
              const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
              const scope = sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : null
              if (!scope) return null
              return typeof scope.get === 'function' ? scope.get('conversation') : scope.conversation
              } catch { return null }
            }
          const switchModel = async (sessionId, target) => {
            try {
              const selection = { provider: target.provider, model: target.model }
              if (selection.provider === DIRECTORY_FILTER.providerId) {
                const available = await ensureAggregateCatalogForSelection(selection)
                if (!available) return { ok: false, error: '模型目录尚未刷新，请稍后重试' }
              }
              const selected = await requestSessionModel(sessionId, selection)
              if (selected && selected.provider !== DIRECTORY_FILTER.providerId) rememberRealSelection(sessionId, selected)
              return { ok: true, selected }
            } catch (error) {
              return { ok: false, error: error && error.message ? error.message : '切换模型失败，请重试' }
            }
          }
          services.switchModel = switchModel
          const injectDock = sessionId => ({
            sessionId,
            imagesInDraft(ids) {
              if (!Array.isArray(ids) || ids.length === 0) return []
              try {
                const conversation = getConversation(sessionId)
                if (!conversation || typeof conversation.resolveDraftAttachments !== 'function') return []
                const values = conversation.resolveDraftAttachments(ids)
                if (!Array.isArray(values)) return []
                return values.filter(value => value && value.kind === 'image' && typeof value.id === 'string').map(value => value.id)
              } catch { return [] }
            },
            setImageBlock(active) {
              try {
                const conversation = getConversation(sessionId)
                const blocks = conversation && conversation.blocks ? conversation.blocks : null
                if (!blocks || typeof blocks.set !== 'function' || typeof blocks.storeFor !== 'function') return
                const store = blocks.storeFor(sessionId)
                const current = store && typeof store.getSnapshot === 'function' ? store.getSnapshot() : undefined
                const own = !!current && current.reason === IMAGE_BLOCK_REASON
                if (active) {
                  if (current === undefined || current === null || own) blocks.set(sessionId, { reason: IMAGE_BLOCK_REASON })
                } else if (own) {
                  blocks.set(sessionId, undefined)
                }
              } catch { /* the host adapter remains the hard guard */ }
            },
            async switchSessionModel(target) {
              return switchModel(sessionId, target)
            },
          })
          ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
            name: 'conversation.input.dock',
            id: 'model-fuse-image-guard',
            inject: injectDock,
          }, props => h(ErrorBoundary, null, h(ImageGuardDock, props))))
          ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
            name: 'conversation.input.right',
            id: 'model-fuse-aggregate-selector',
            order: 10,
            inject: sessionId => ({
              sessionId,
              switchSessionModel: target => switchModel(sessionId, target),
            }),
          }, props => h(ErrorBoundary, null, h(AggregateDock, props))))
        } catch (error) {
          if (typeof console !== 'undefined' && console.warn) console.warn('[model-fuse] image guard unavailable:', error)
        }
      },
    }
  },
})
