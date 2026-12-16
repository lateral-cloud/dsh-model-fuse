/**
 * Model Fuse — browser half.
 * A settings.section page over the plugin's authenticated same-origin API.
 * Plain ModuleLoader bundle: only `react` is required from the Host.
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-fuse',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo } = React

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
        throw new Error((payload && payload.error && payload.error.message) || `请求失败（HTTP ${response.status}）`)
      }
      return payload
    }

    const keyOf = (provider, model) => JSON.stringify([provider, model])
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
          setState(next)
          setClock(Date.now())
          if (showErrors) setError('')
        } catch (e) { if (showErrors) setError(e.message) }
      }, [])

      const loadAll = useCallback(async () => {
        try {
          const [s, inv] = await Promise.all([api('/state', { method: 'GET', headers: {} }), api('/inventory', { method: 'GET', headers: {} })])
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
          if (result.aggregates) setState(result)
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
      const startEdit = pool => { setConfirmDelete(null); setAdding(''); setNotice(''); setError(''); setEditing({ id: pool.id, name: pool.name, description: pool.description || '', members: pool.members.map(m => ({ provider: m.provider, model: m.model })) }) }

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
            return { ...prev, members: [...prev.members, { provider, model }] }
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
        return h('section', { className: 'mf-card', 'aria-label': editing.id ? '编辑聚合模型' : '新建聚合模型' },
          h('div', { className: 'mf-card-head' },
            h('h3', { className: 'mf-card-title' }, editing.id ? `编辑「${editing.name}」` : '新建聚合模型'),
            h('span', { className: 'mf-badge mf-badge-info' }, '按顺序轮换 · 会话粘性')),
          h('div', { className: 'mf-form' },
            h('label', { className: 'mf-field' }, h('span', { className: 'mf-label' }, '显示名称'),
              h('input', { className: 'mf-input', value: editing.name, maxLength: 64, placeholder: '例如：主力模型池', disabled: busy, onChange: e => setEditing(prev => ({ ...prev, name: e.target.value })) })),
            h('label', { className: 'mf-field' }, h('span', { className: 'mf-label' }, '说明（可选）'),
              h('input', { className: 'mf-input', value: editing.description, maxLength: 280, placeholder: '显示在模型选择器中的一句说明', disabled: busy, onChange: e => setEditing(prev => ({ ...prev, description: e.target.value })) })),
            editing.members.length === 0
              ? h('div', { className: 'mf-empty', style: { padding: '16px' } }, '还没有成员。从下方添加真实的原厂模型，添加顺序就是使用顺序。')
              : h('div', { className: 'mf-list', role: 'list', 'aria-label': '聚合成员顺序' }, editing.members.map((m, index) => {
                  const label = memberLabel(inventory, m.provider, m.model)
                  const hidden = hiddenSet.has(keyOf(m.provider, m.model))
                  return h('div', { className: 'mf-row', role: 'listitem', key: keyOf(m.provider, m.model) },
                    h('span', { className: 'mf-order', 'aria-label': `第 ${index + 1} 个` }, index + 1),
                    h('div', { className: 'mf-row-main' },
                      h('span', { className: 'mf-model-name' }, label.modelName || m.model),
                      h('span', { className: 'mf-kv' }, h('span', null, label.providerName), label.modelName && label.modelName !== m.model ? h('span', { className: 'mf-mono' }, m.model) : null)),
                    hidden ? h(Badge, { tone: 'neutral' }, '已隐藏 · 仍可使用') : null,
                    h('div', { className: 'mf-row-actions' },
                      h('button', { type: 'button', className: 'mf-btn mf-btn-icon', 'aria-label': `上移 ${m.model}`, title: '上移（更优先）', disabled: busy || index === 0, onClick: () => move(index, -1) }, '↑'),
                      h('button', { type: 'button', className: 'mf-btn mf-btn-icon', 'aria-label': `下移 ${m.model}`, title: '下移（降优先级）', disabled: busy || index === editing.members.length - 1, onClick: () => move(index, 1) }, '↓'),
                      h('button', { type: 'button', className: 'mf-btn mf-btn-icon', 'aria-label': `移除 ${m.model}`, title: '移除', disabled: busy, onClick: () => remove(index) }, '×')))
                })),
            h('div', { className: 'mf-inline' },
              h('select', { className: 'mf-select mf-grow', 'aria-label': '选择要加入聚合的模型', value: adding, disabled: busy || !inventory, onChange: e => { setAdding(e.target.value); addMember(e.target.value) } },
                h('option', { value: '' }, inventory ? '添加模型…' : '正在读取模型清单…'),
                inventory ? inventory.groups.map(group => h('optgroup', { key: group.id, label: group.name },
                  group.models.filter(m => !(editing.members.some(x => x.provider === group.id && x.model === m.id))).map(m => h('option', { key: m.id, value: `${group.id}|${m.id}` }, m.name === m.id ? m.id : `${m.name}（${m.id}）`)))) : null)),
            h('p', { className: 'mf-note' }, '同一会话优先继续使用上次健康的成员（复用提示缓存、保持续写一致）；新会话优先分散到当前较少会话使用的可用成员，配置顺序用于并列时取舍。成员出现额度耗尽、限流、风控停用、凭据缺失、超时、本机依赖缺失或临时服务故障时自动冷却并切换；上下文超出某成员窗口时改选能容纳的更大成员，所有成员都放不下时交回 DSH 压缩上下文；普通参数错误不会换模型。已隐藏的模型也可以在聚合里使用。'),
            h('div', { className: 'mf-toolbar' },
              h('button', { type: 'button', className: 'mf-btn mf-btn-primary', disabled: busy || !editing.name.trim() || editing.members.length === 0, onClick: () => void saveAggregate() }, busy ? '保存中…' : editing.id ? '保存修改' : '创建聚合模型'),
              h('button', { type: 'button', className: 'mf-btn', disabled: busy, onClick: () => { setEditing(null); setAdding(''); setError('') } }, '取消'))))
      }

      const renderPools = () => {
        if (!state) return null
        const pools = state.aggregates
        return h(React.Fragment, null,
          h('div', { className: 'mf-toolbar' },
            h('span', { className: 'mf-muted mf-small' }, '一个聚合模型就是一个可选模型。选中它后，内部成员按设定顺序自动工作。'),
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
                h('span', null, '模型标识：', h('span', { className: 'mf-mono' }, `${state.providerId}/${pool.id}`)),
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
                    m.quota && (m.quota.until === null || m.quota.until > nowMs) ? h('span', { className: 'mf-small mf-muted', title: m.quota.message }, `${m.quota.code}${m.quota.status ? ` · HTTP ${m.quota.status}` : ''}：${m.quota.message}`) : null),
                  h('div', { className: 'mf-row-actions' },
                    m.pinnedSessions > 0 ? h(Badge, { tone: 'neutral' }, `${m.pinnedSessions} 个会话`) : null,
                    m.hidden ? h(Badge, { tone: 'neutral' }, '选择器中已隐藏') : null,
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
            h('p', { className: 'mf-note' }, '取消勾选“显示”即可把这个模型从聊天模型选择器中隐藏。这里只精简选择器：不删除插件、不卸载来源、不改第三方配置；隐藏的模型仍能在聚合里使用，也能被已有的会话或明确指定模型名的 API 调用。'),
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
          h('p', { className: 'mf-note' }, '说明：模型是否出现在选择器与聚合使用是两套独立的规则。隐藏全部来源也可以；聚合模型仍会出现在独立的 Model Fuse 分组中。'),
          state.hidden.length > visibleHiddenCount ? h('p', { className: 'mf-note' }, `另有 ${state.hidden.length - visibleHiddenCount} 条隐藏记录对应的模型当前不在可用清单中；它们会在模型重新上线后继续生效。`) : null
        )
      }

      return h('div', { className: 'mf-root' },
        h('style', null, CSS),
        h('div', { className: 'mf-head' },
          h('div', { className: 'mf-heading' },
            h('h2', { className: 'mf-title' }, 'Model Fuse · 模型聚合'),
            h('p', { className: 'mf-sub' }, '精简模型选择器，把一组模型打包成一个自动轮换的模型。成员额度耗尽、限流、风控停用、凭据缺失、超时或临时故障时冷却并切到下一个，并按会话粘性与上下文窗口选择成员；回答中途被中断时，插件自动续写。')),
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
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'model-fuse',
          order: 37,
          label: () => 'Model Fuse',
        }, props => h(ErrorBoundary, null, h(Page, props))))
      },
    }
  },
})
