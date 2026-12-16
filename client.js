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

    const OFM_SUBSCRIPTIONS_URL = '/api/our-free-model/subscriptions'
    const WORKBUDDY_USAGE_URL = '/plugins/dsh-connect-workbuddy/usage?region=cn'
    const QUOTA_PANE_KEY = 'model-fuse-quota'
    const MENU_STYLE_ID = 'model-fuse-quota-menu-style'

    async function fetchQuotaJson(url, timeoutMs = 8000) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
      let response
      try {
        response = await fetch(url, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          ...(controller ? { signal: controller.signal } : {}),
        })
      } catch (error) {
        if (error && error.name === 'AbortError') throw new Error('读取额度超时')
        throw new Error('无法连接本地额度接口')
      } finally {
        if (timer) clearTimeout(timer)
      }
      let payload = null
      try { payload = await response.json() } catch { payload = null }
      if (!response.ok) {
        if (response.status === 404) throw new Error('所需插件未安装或额度接口不可用')
        const detail = payload && payload.error
        throw new Error((detail && (detail.message || (typeof detail === 'string' ? detail : ''))) || `请求失败（HTTP ${response.status}）`)
      }
      if (payload === null) throw new Error('额度接口返回了无法解析的内容')
      if (payload.ok === false) {
        const detail = payload.error
        throw new Error((detail && (detail.message || (typeof detail === 'string' ? detail : ''))) || '额度接口返回失败')
      }
      return payload
    }

    function providerTitle(provider, label) {
      const names = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini', deepseek: 'DeepSeek', workbuddy: 'WorkBuddy' }
      const base = names[provider] || provider
      return label && label !== provider ? `${base} · ${label}` : base
    }

    function normalizeOfmAccounts(payload) {
      const accounts = payload && Array.isArray(payload.accounts) ? payload.accounts : []
      return accounts
        .filter(account => account && account.enabled !== false && account.provider !== 'api')
        .map(account => {
          const quota = account.quota && typeof account.quota === 'object' ? account.quota : {}
          const windows = Array.isArray(quota.windows) ? quota.windows : []
          return {
            id: account.id,
            provider: account.provider,
            label: account.label || account.id,
            quota: {
              status: quota.status || 'unknown',
              checkedAt: quota.checkedAt || null,
              windows: windows
                .filter(window => window && typeof window === 'object')
                .map(window => ({
                  id: window.id,
                  name: window.name,
                  kind: window.kind,
                  windowSeconds: window.windowSeconds,
                  remainingPercent: typeof window.remainingPercent === 'number' ? window.remainingPercent : null,
                  usedPercent: typeof window.usedPercent === 'number' ? window.usedPercent : null,
                  resetsAt: window.resetsAt || null,
                })),
              error: typeof quota.error === 'string' ? quota.error : (quota.error && quota.error.message ? quota.error.message : ''),
            },
          }
        })
    }

    function normalizeWorkBuddy(payload) {
      const body = payload && payload.data && typeof payload.data === 'object' ? payload.data : payload
      let credits = body && body.credits
      let source = 'credits'
      if (!credits || typeof credits.total !== 'number') {
        const rows = body && body.pool && Array.isArray(body.pool.accounts)
          ? body.pool.accounts.filter(account => account && typeof account.credits === 'number')
          : []
        if (rows.length === 0) return null
        credits = {
          total: rows.reduce((sum, account) => sum + account.credits, 0),
          packages: [],
          expiringSoon: rows.reduce((sum, account) => sum + (Number(account.expiringSoon) || 0), 0),
        }
        source = 'pool'
      }
      const packages = Array.isArray(credits.packages)
        ? credits.packages
          .filter(pkg => pkg && typeof pkg === 'object')
          .map(pkg => ({
            name: pkg.packageName || pkg.name || '积分包',
            remain: typeof pkg.remain === 'number' ? pkg.remain : null,
            size: typeof pkg.size === 'number' ? pkg.size : null,
            monthly: !!pkg.monthly,
          }))
        : []
      return {
        total: Number(credits.total) || 0,
        packages,
        expiringSoon: Number(credits.expiringSoon) || 0,
        source,
      }
    }

    function walletText(wallet) {
      const currency = String(wallet.currency || 'CNY')
      const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `
      const amount = Number(wallet.balance)
      return Number.isFinite(amount) ? `${symbol}${amount.toFixed(2)}` : `${wallet.balance || '0'} ${currency}`
    }

    function windowLabel(window) {
      const key = `${window.id || ''} ${window.kind || ''}`.toLowerCase()
      if (key.includes('week')) return '每周窗口'
      if (key.includes('five') || key.includes('5h') || key.includes('5_hour') || key.includes('5-hour')) return '5 小时窗口'
      return window.name || window.id || '额度窗口'
    }

    function resetSuffix(resetsAt) {
      if (!resetsAt) return ''
      const at = Date.parse(resetsAt)
      if (!Number.isFinite(at)) return ''
      return at > Date.now() ? ` · ${fmtRemaining(at - Date.now())}后重置` : ' · 即将重置'
    }

    function quotaStatusMessage(quota) {
      if (quota.status === 'error') return `额度查询失败${quota.error ? `：${quota.error}` : ''}`
      if (quota.status === 'unknown') return '额度尚未刷新；请先到官方客户端刷新额度过一次'
      if (quota.error) return `额度查询失败：${quota.error}`
      return '此次查询没有返回百分比额度窗口'
    }

    async function loadDeepSeek(services) {
      const remote = services && services.remote
      if (!remote || !remote.account || typeof remote.account.getBalance !== 'function') {
        return { ok: false, message: 'DSH 账号服务不可用，无法读取 DeepSeek 余额' }
      }
      try {
        const info = {
          version: typeof services.version === 'string' ? services.version : '',
          locale: (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        }
        const result = await remote.account.getBalance(info)
        if (!result || !result.ok) {
          return { ok: false, message: (result && result.error && result.error.message) || '无法读取 DeepSeek 余额' }
        }
        const value = result.value
        if (!value) return { ok: true, value: { unauthenticated: true, wallets: [], bonus: [] } }
        if (value.status !== 'ready') return { ok: false, message: 'DeepSeek 余额查询失败' }
        const mapWallet = wallet => ({
          currency: String(wallet.currency || 'CNY'),
          balance: String(wallet.balance === null || wallet.balance === undefined ? '0' : wallet.balance),
        })
        const wallets = Array.isArray(value.value) ? value.value.filter(wallet => wallet && typeof wallet === 'object').map(mapWallet) : []
        const bonus = Array.isArray(value.bonusWallets) ? value.bonusWallets.filter(wallet => wallet && typeof wallet === 'object').map(mapWallet) : []
        return { ok: true, value: { unauthenticated: false, wallets, bonus } }
      } catch (error) {
        return { ok: false, message: `读取 DeepSeek 余额失败：${error && error.message ? error.message : '未知错误'}` }
      }
    }

    async function loadOfm() {
      try {
        return { ok: true, value: normalizeOfmAccounts(await fetchQuotaJson(OFM_SUBSCRIPTIONS_URL)) }
      } catch (error) {
        return { ok: false, message: error && error.message ? error.message : '无法读取订阅额度' }
      }
    }

    async function loadWorkBuddy() {
      try {
        const value = normalizeWorkBuddy(await fetchQuotaJson(WORKBUDDY_USAGE_URL))
        if (!value) return { ok: false, message: 'WorkBuddy 连接器未返回积分余额' }
        return { ok: true, value }
      } catch (error) {
        return { ok: false, message: error && error.message ? error.message : '无法读取 WorkBuddy 积分' }
      }
    }

    async function loadPluginSnapshot() {
      const results = await Promise.allSettled([
        api('/state', { method: 'GET', headers: {} }),
        api('/inventory', { method: 'GET', headers: {} }),
      ])
      return {
        state: results[0].status === 'fulfilled' ? results[0].value : null,
        inventory: results[1].status === 'fulfilled' ? results[1].value : null,
      }
    }

    async function loadQuotaSnapshot(services) {
      const results = await Promise.allSettled([
        loadDeepSeek(services), loadOfm(), loadWorkBuddy(), loadPluginSnapshot(),
      ])
      const pick = (index, fallback) => results[index].status === 'fulfilled'
        ? results[index].value
        : (fallback || { ok: false, message: '读取额度失败' })
      const plugin = pick(3, { state: null, inventory: null })
      return {
        deepseek: pick(0), ofm: pick(1), workbuddy: pick(2),
        state: plugin.state, inventory: plugin.inventory, fetchedAt: Date.now(),
      }
    }

    function currentModelInfo(selection, state, inventory) {
      if (!selection || !selection.model) return null
      const group = inventory && Array.isArray(inventory.groups)
        ? inventory.groups.find(item => item && item.id === selection.provider)
        : null
      const model = group && Array.isArray(group.models)
        ? group.models.find(item => item && item.id === selection.model)
        : null
      let aggregate = null
      let actual = null
      if (state && state.providerId === selection.provider && Array.isArray(state.aggregates)) {
        aggregate = state.aggregates.find(item => item && item.id === selection.model) || null
        if (aggregate && aggregate.active) {
          const activeGroup = inventory && Array.isArray(inventory.groups)
            ? inventory.groups.find(item => item && item.id === aggregate.active.provider)
            : null
          const activeModel = activeGroup && Array.isArray(activeGroup.models)
            ? activeGroup.models.find(item => item && item.id === aggregate.active.model)
            : null
          actual = {
            provider: aggregate.active.provider,
            model: aggregate.active.model,
            providerName: activeGroup ? activeGroup.name : aggregate.active.provider,
            modelName: activeModel ? activeModel.name : aggregate.active.model,
          }
        }
      }
      return {
        provider: selection.provider || '',
        model: selection.model,
        providerName: group ? group.name : (selection.provider || '未知来源'),
        modelName: model ? model.name : selection.model,
        aggregate,
        actual,
      }
    }

    function effortName(reasoning, id) {
      if (!reasoning || !Array.isArray(reasoning.efforts) || typeof id !== 'string') return null
      const row = reasoning.efforts.find(item => item && item.id === id)
      return row ? (row.name || row.id) : null
    }

    function effortSummary(reasoning, selectedEffort) {
      if (!reasoning || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) return ''
      const selectedLabel = selectedEffort ? effortName(reasoning, selectedEffort) : null
      if (selectedLabel) return `思考强度：${selectedLabel}（本会话）`
      const defaultLabel = reasoning.defaultEffort ? effortName(reasoning, reasoning.defaultEffort) : null
      return defaultLabel ? `思考强度：${defaultLabel}（模型默认）` : '思考强度：模型默认'
    }

    function previewNextOf(preview, selection) {
      if (!preview || !selection || selection.provider !== 'model-fuse' || !Array.isArray(preview.aggregates)) return null
      const row = preview.aggregates.find(item => item && item.id === selection.model)
      return row && row.next ? row.next : null
    }

    const MENU_CSS = `
      .mfq-entry { appearance:none; width:100%; display:flex; align-items:center; justify-content:space-between; gap:8px; border:0; border-top:1px solid var(--dsw-alias-border-l1); background:transparent; color:var(--dsw-alias-label-primary); cursor:pointer; font:inherit; font-size:13px; line-height:1.4; padding:10px 12px; text-align:left; }
      .mfq-entry:hover { background:var(--dsw-alias-bg-layer-2); }
      .mfq-entry:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-2px; }
      .mfq-entry:disabled { opacity:.5; cursor:default; }
      .mfq-entry-main { display:flex; flex-direction:column; gap:1px; min-width:0; }
      .mfq-entry-hint { color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.35; max-width:190px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .mfq-chevron { color:var(--dsw-alias-label-secondary); font-size:16px; line-height:1; }
      .mfq-pane { display:flex; flex-direction:column; gap:12px; padding:12px; box-sizing:border-box; color:var(--dsw-alias-label-primary); font-size:12.5px; line-height:1.5; min-width:0; }
      .mfq-pane *, .mfq-pane *::before, .mfq-pane *::after { box-sizing:border-box; }
      .mfq-head { display:flex; align-items:flex-start; justify-content:space-between; gap:8px; }
      .mfq-title { font-size:14px; font-weight:650; }
      .mfq-sub { color:var(--dsw-alias-label-secondary); font-size:11.5px; margin-top:2px; }
      .mfq-refresh { flex:none; appearance:none; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border-radius:6px; padding:3px 8px; font:inherit; font-size:11px; cursor:pointer; }
      .mfq-refresh:hover { background:var(--dsw-alias-bg-layer-2); }
      .mfq-refresh:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
      .mfq-refresh:disabled { opacity:.6; cursor:default; }
      .mfq-section { display:flex; flex-direction:column; gap:7px; min-width:0; }
      .mfq-section + .mfq-section { border-top:1px solid var(--dsw-alias-border-l1); padding-top:11px; }
      .mfq-current { padding:9px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); gap:2px; }
      .mfq-kicker { color:var(--dsw-alias-label-secondary); font-size:11px; letter-spacing:.02em; }
      .mfq-current-name { font-size:13.5px; font-weight:650; overflow-wrap:anywhere; }
      .mfq-current-meta { color:var(--dsw-alias-label-secondary); font-size:11.5px; overflow-wrap:anywhere; }
      .mfq-current-actual { font-size:11.5px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
      .mfq-section-head { display:flex; align-items:center; justify-content:space-between; gap:6px; }
      .mfq-section-title { font-size:12.5px; font-weight:650; }
      .mfq-badge { flex:none; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); font-size:10.5px; border-radius:999px; padding:1px 6px; }
      .mfq-rows { display:flex; flex-direction:column; gap:5px; min-width:0; }
      .mfq-row { display:flex; align-items:baseline; justify-content:space-between; gap:8px; min-width:0; }
      .mfq-row-label { min-width:0; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
      .mfq-row-value { flex:none; font-variant-numeric:tabular-nums; font-weight:600; white-space:nowrap; }
      .mfq-account { display:flex; flex-direction:column; gap:4px; min-width:0; }
      .mfq-account + .mfq-account { margin-top:7px; padding-top:7px; border-top:1px dashed var(--dsw-alias-border-l1); }
      .mfq-account-name { font-weight:600; font-size:12px; overflow-wrap:anywhere; }
      .mfq-muted { color:var(--dsw-alias-label-secondary); font-size:11.5px; overflow-wrap:anywhere; }
      .mfq-note { color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.55; background:var(--dsw-alias-bg-layer-1); border-radius:6px; padding:6px 8px; overflow-wrap:anywhere; }
      .mfq-error { color:var(--dsw-alias-state-error-primary); font-size:11.5px; overflow-wrap:anywhere; }
      .mfq-effort { display:flex; flex-direction:column; gap:6px; }
      .mfq-effort-buttons { display:flex; flex-wrap:wrap; gap:5px; }
      .mfq-effort-btn { appearance:none; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border-radius:999px; padding:3px 9px; font:inherit; font-size:11.5px; cursor:pointer; }
      .mfq-effort-btn:hover { background:var(--dsw-alias-bg-layer-2); }
      .mfq-effort-btn:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
      .mfq-effort-btn.is-active { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); font-weight:650; }
      .mfq-effort-btn:disabled { opacity:.55; cursor:default; }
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
    `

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

    function installMenuStyles() {
      if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') {
        return () => {}
      }
      if (typeof document.getElementById === 'function' && document.getElementById(MENU_STYLE_ID)) {
        return () => {}
      }
      const node = document.createElement('style')
      node.id = MENU_STYLE_ID
      node.textContent = MENU_CSS
      document.head.appendChild(node)
      return () => {
        if (node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node)
      }
    }

    function ModelQuotaEntry(props) {
      const open = typeof props.openPane === 'function' ? props.openPane : null
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const [preview, setPreview] = useState(null)
      const alive = useRef(true)
      let selection = null
      try {
        if (typeof props.useProjection === 'function') {
          const projected = props.useProjection('modelSelection')
          selection = projected ? (projected.next ?? projected.lastUsed ?? null) : null
        }
      } catch { selection = null }
      const modelId = selection && typeof selection.model === 'string' ? selection.model : ''
      const loadPreview = useCallback(async () => {
        if (!sessionId) return
        try {
          const next = await api(`/preview?sessionId=${encodeURIComponent(sessionId)}`)
          if (alive.current) setPreview(next)
        } catch { /* the quota pane remains usable when prediction is unavailable */ }
      }, [sessionId, modelId])
      useEffect(() => {
        alive.current = true
        void loadPreview()
        return () => { alive.current = false }
      }, [loadPreview])
      const next = previewNextOf(preview, selection)
      const summary = next ? effortSummary(next.reasoning, next.selectedEffort) : ''
      return h('button', {
        type: 'button',
        className: 'mfq-entry',
        role: 'menuitem',
        'data-model-menu-pane': QUOTA_PANE_KEY,
        'aria-haspopup': 'dialog',
        'aria-label': '模型与剩余额度',
        disabled: !open,
        onClick: () => {
          void loadPreview()
          if (open) open({ key: QUOTA_PANE_KEY, title: '模型与剩余额度' })
        },
      },
      h('span', { className: 'mfq-entry-main' },
        h('span', null, '模型与剩余额度'),
        next
          ? h('span', { className: 'mfq-entry-hint' }, `预计 ${next.name}${summary ? ` · ${summary}` : ''}`)
          : null),
      h('span', { className: 'mfq-chevron', 'aria-hidden': 'true' }, '›'))
    }

    function ModelQuotaPane(props) {
      const services = props.services || {}
      const [snapshot, setSnapshot] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [preview, setPreview] = useState(null)
      const [previewLoading, setPreviewLoading] = useState(true)
      const [previewError, setPreviewError] = useState('')
      const [effortBusy, setEffortBusy] = useState(false)
      const [effortError, setEffortError] = useState('')
      const alive = useRef(true)
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''

      const load = useCallback(async () => {
        setLoading(true)
        try {
          const next = await loadQuotaSnapshot(services)
          if (alive.current) {
            setSnapshot(next)
            setError('')
          }
        } catch (loadError) {
          if (alive.current) setError(loadError && loadError.message ? loadError.message : '读取额度失败')
        } finally {
          if (alive.current) setLoading(false)
        }
      }, [services])

      const loadPreview = useCallback(async () => {
        if (!sessionId) {
          setPreview(null)
          setPreviewError('')
          setPreviewLoading(false)
          return
        }
        setPreviewLoading(true)
        try {
          const next = await api(`/preview?sessionId=${encodeURIComponent(sessionId)}`)
          if (alive.current) {
            setPreview(next)
            setPreviewError('')
          }
        } catch (loadError) {
          if (alive.current) setPreviewError(loadError && loadError.message ? loadError.message : '读取预计成员失败')
        } finally {
          if (alive.current) setPreviewLoading(false)
        }
      }, [sessionId])

      useEffect(() => {
        alive.current = true
        void load()
        void loadPreview()
        return () => { alive.current = false }
      }, [load, loadPreview])

      let selection = null
      try {
        if (typeof props.useProjection === 'function') {
          const projected = props.useProjection('modelSelection')
          selection = projected ? (projected.next ?? projected.lastUsed ?? null) : null
        }
      } catch { selection = null }

      const predicted = previewNextOf(preview, selection)
      const predictedSummary = predicted ? effortSummary(predicted.reasoning, predicted.selectedEffort) : ''
      const applyEffort = async (provider, model, effort) => {
        if (!sessionId || effortBusy) return
        setEffortBusy(true)
        setEffortError('')
        try {
          const next = await api('/effort', {
            method: 'POST',
            body: JSON.stringify({ sessionId, provider, model, effort }),
          })
          if (alive.current) {
            setPreview({ sessionId: next.sessionId, now: next.now, aggregates: next.aggregates })
            setPreviewError('')
          }
        } catch (saveError) {
          if (alive.current) setEffortError(saveError && saveError.message ? saveError.message : '保存思考强度失败')
        } finally {
          if (alive.current) setEffortBusy(false)
        }
      }

      const info = currentModelInfo(selection, snapshot && snapshot.state, snapshot && snapshot.inventory)
      const ds = snapshot ? snapshot.deepseek : null
      const ofm = snapshot ? snapshot.ofm : null
      const wb = snapshot ? snapshot.workbuddy : null

      const renderDeepSeek = () => {
        if (!ds) return h('div', { className: 'mfq-muted' }, '正在读取 DeepSeek 余额…')
        if (!ds.ok) return h('div', { className: 'mfq-muted' }, ds.message)
        if (ds.value.unauthenticated) return h('div', { className: 'mfq-muted' }, '未登录 DeepSeek 账号，暂无余额可显示。')
        const rows = []
        ds.value.wallets.forEach((wallet, index) => rows.push(h('div', { className: 'mfq-row', key: `wallet-${index}` },
          h('span', { className: 'mfq-row-label' }, '充值余额'),
          h('span', { className: 'mfq-row-value' }, walletText(wallet)))))
        ds.value.bonus.forEach((wallet, index) => rows.push(h('div', { className: 'mfq-row', key: `bonus-${index}` },
          h('span', { className: 'mfq-row-label' }, '赠金'),
          h('span', { className: 'mfq-row-value' }, walletText(wallet)))))
        if (rows.length === 0) return h('div', { className: 'mfq-muted' }, '账号未返回余额钱包。')
        return h('div', { className: 'mfq-rows' }, rows)
      }

      const renderOfm = () => {
        if (!ofm) return h('div', { className: 'mfq-muted' }, '正在读取订阅额度…')
        if (!ofm.ok) return h('div', { className: 'mfq-muted' }, ofm.message)
        if (ofm.value.length === 0) return h('div', { className: 'mfq-muted' }, '未配置 Codex / Claude / Gemini 订阅账号。')
        return ofm.value.map(account => {
          const rows = account.quota.windows.map((window, index) => {
            const pct = typeof window.remainingPercent === 'number'
              ? window.remainingPercent
              : (typeof window.usedPercent === 'number' ? Math.max(0, 100 - window.usedPercent) : null)
            return h('div', { className: 'mfq-row', key: `${account.id}-${window.id || index}` },
              h('span', { className: 'mfq-row-label' }, `${windowLabel(window)}${resetSuffix(window.resetsAt)}`),
              h('span', { className: 'mfq-row-value' }, pct === null ? '—' : `${Math.round(pct)}%`))
          })
          return h('div', { className: 'mfq-account', key: account.id },
            h('div', { className: 'mfq-account-name' }, providerTitle(account.provider, account.label)),
            rows.length > 0
              ? h('div', { className: 'mfq-rows' }, rows)
              : h('div', { className: 'mfq-muted' }, quotaStatusMessage(account.quota)))
        })
      }

      const renderWorkBuddy = () => {
        if (!wb) return h('div', { className: 'mfq-muted' }, '正在读取 WorkBuddy 积分…')
        if (!wb.ok) return h('div', { className: 'mfq-muted' }, wb.message)
        const rows = [
          h('div', { className: 'mfq-row', key: 'total' },
            h('span', { className: 'mfq-row-label' }, '可用积分'),
            h('span', { className: 'mfq-row-value' }, String(wb.value.total))),
        ]
        if (wb.value.expiringSoon > 0) {
          rows.push(h('div', { className: 'mfq-row', key: 'expiring' },
            h('span', { className: 'mfq-row-label' }, '即将过期积分'),
            h('span', { className: 'mfq-row-value' }, String(wb.value.expiringSoon))))
        }
        wb.value.packages.slice(0, 4).forEach((pkg, index) => {
          const amount = pkg.remain !== null ? (pkg.size !== null ? `${pkg.remain} / ${pkg.size}` : String(pkg.remain)) : '—'
          rows.push(h('div', { className: 'mfq-row', key: `pkg-${index}` },
            h('span', { className: 'mfq-row-label' }, `积分包 · ${pkg.name}${pkg.monthly ? '（月度）' : ''}`),
            h('span', { className: 'mfq-row-value' }, amount)))
        })
        if (wb.value.packages.length > 4) {
          rows.push(h('div', { className: 'mfq-muted', key: 'more' }, `另有 ${wb.value.packages.length - 4} 个积分包未列出。`))
        }
        if (wb.value.source === 'pool') {
          rows.push(h('div', { className: 'mfq-muted', key: 'pool' }, '积分来自账号池余额汇总。'))
        }
        return h('div', { className: 'mfq-rows' }, rows)
      }

      const renderEffortControls = () => {
        if (!sessionId) return h('div', { className: 'mfq-muted' }, '会话建立后可设置本会话的思考强度。')
        if (!preview) {
          return h('div', { className: 'mfq-muted' }, previewLoading ? '正在读取预计成员…' : (previewError || '暂未读取到预计成员。'))
        }
        if (!selection || selection.provider !== 'model-fuse') {
          return h('div', { className: 'mfq-muted' }, '当前对话未选择聚合模型。')
        }
        const row = Array.isArray(preview.aggregates) ? preview.aggregates.find(item => item && item.id === selection.model) : null
        if (!row) return h('div', { className: 'mfq-muted' }, '当前聚合不可用或已停用。')
        const next = row.next
        if (!next) return h('div', { className: 'mfq-muted' }, '当前聚合暂无可用成员。')
        if (!next.reasoning || !Array.isArray(next.reasoning.efforts) || next.reasoning.efforts.length === 0) {
          return h('div', { className: 'mfq-note' }, `预计成员「${next.name}」没有可配置的思考强度，将使用模型默认行为。`)
        }
        const effective = next.selectedEffort || next.reasoning.defaultEffort || null
        return h('div', { className: 'mfq-effort' },
          h('div', { className: 'mfq-account-name' }, `预计成员：${next.name} · ${next.providerName}`),
          h('div', { className: 'mfq-effort-buttons', role: 'radiogroup', 'aria-label': '思考强度' },
            next.reasoning.efforts.map(item => h('button', {
              key: item.id,
              type: 'button',
              role: 'radio',
              'aria-checked': effective === item.id,
              className: `mfq-effort-btn${effective === item.id ? ' is-active' : ''}`,
              disabled: effortBusy,
              title: item.description || '',
              onClick: () => { void applyEffort(next.provider, next.model, item.id) },
            }, item.name)),
            next.selectedEffort
              ? h('button', {
                key: 'default',
                type: 'button',
                className: 'mfq-effort-btn',
                disabled: effortBusy,
                onClick: () => { void applyEffort(next.provider, next.model, null) },
              }, '恢复模型默认')
              : null),
          effortError ? h('div', { className: 'mfq-error', role: 'alert' }, effortError) : null,
          h('div', { className: 'mfq-note' }, '只修改当前会话中这一个成员；切换到其他成员或自动续写到其他成员时，各成员分别使用自己的设置。'))
      }

      return h('div', { className: 'mfq-pane', role: 'group', 'aria-label': '模型与剩余额度' },
        h('div', { className: 'mfq-head' },
          h('div', null,
            h('div', { className: 'mfq-title' }, '模型与剩余额度'),
            h('div', { className: 'mfq-sub' }, '当前会话模型与各账号额度概览')),
          h('button', {
            type: 'button',
            className: 'mfq-refresh',
            autoFocus: true,
            disabled: loading || previewLoading,
            'aria-label': '刷新额度',
            onClick: () => { void load(); void loadPreview() },
          }, loading || previewLoading ? '读取中…' : '刷新')),
        error ? h('div', { className: 'mfq-error', role: 'alert' }, error) : null,
        previewError ? h('div', { className: 'mfq-error', role: 'alert' }, previewError) : null,
        h('div', { className: 'mfq-section mfq-current' },
          h('div', { className: 'mfq-kicker' }, '当前会话模型'),
          info
            ? h(React.Fragment, null,
              h('div', { className: 'mfq-current-name' }, info.modelName),
              h('div', { className: 'mfq-current-meta' }, info.providerName),
              info.actual
                ? h('div', { className: 'mfq-current-actual' }, `实际成员：${info.actual.modelName} · ${info.actual.providerName}`)
                : null,
              predicted
                ? h('div', { className: 'mfq-current-actual' }, `预计下一成员：${predicted.name} · ${predicted.providerName}${predictedSummary ? ` · ${predictedSummary}` : ''}`)
                : null)
            : h('div', { className: 'mfq-muted' }, '暂未读取到当前会话模型。')),
        sessionId && selection && selection.provider === 'model-fuse'
          ? h('div', { className: 'mfq-section' },
            h('div', { className: 'mfq-section-head' },
              h('span', { className: 'mfq-section-title' }, '本会话思考强度'),
              h('span', { className: 'mfq-badge' }, '逐成员')),
            renderEffortControls())
          : null,
        h('div', { className: 'mfq-section' },
          h('div', { className: 'mfq-section-head' },
            h('span', { className: 'mfq-section-title' }, 'DeepSeek 账号'),
            h('span', { className: 'mfq-badge' }, '余额')),
          renderDeepSeek()),
        h('div', { className: 'mfq-section' },
          h('div', { className: 'mfq-section-head' },
            h('span', { className: 'mfq-section-title' }, '订阅账号'),
            h('span', { className: 'mfq-badge' }, '窗口百分比')),
          renderOfm()),
        h('div', { className: 'mfq-section' },
          h('div', { className: 'mfq-section-head' },
            h('span', { className: 'mfq-section-title' }, 'WorkBuddy'),
            h('span', { className: 'mfq-badge' }, '积分')),
          renderWorkBuddy(),
          h('div', { className: 'mfq-note' }, 'hy4-flash-free 的 24 小时免费额度由 WorkBuddy 官方客户端管理；本机连接器目前只返回积分，不返回该额度的剩余百分比。')))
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
        const row = Array.isArray(inventory.aggregates)
          ? inventory.aggregates.find(item => item && item.id === selection.model)
          : null
        if (!row) return { known: false }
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
      const aggregates = Array.isArray(inventory.aggregates) ? inventory.aggregates : []
      for (const row of aggregates) {
        if (!row || row.available !== true || row.vision !== true || !row.id || !state.providerId) continue
        if (selection && selection.provider === state.providerId && selection.model === row.id) continue
        candidates.push({
          key: keyOf(state.providerId, row.id),
          provider: state.providerId, model: row.id,
          name: row.name || row.id,
          providerName: (state.config && state.config.providerName) || PROVIDER_FALLBACK_NAME,
          aggregate: true,
          contextWindow: typeof row.contextWindow === 'number' ? row.contextWindow : 0,
        })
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
      if (state && selection.provider === state.providerId) {
        const rows = [
          ...(state.aggregates && Array.isArray(state.aggregates) ? state.aggregates : []),
          ...(inventory && inventory.aggregates && Array.isArray(inventory.aggregates) ? inventory.aggregates : []),
        ]
        const row = rows.find(item => item && item.id === selection.model)
        const providerName = (state.config && state.config.providerName) || PROVIDER_FALLBACK_NAME
        return `${providerName} · ${row ? (row.name || row.id) : selection.model}`
      }
      const group = inventory && Array.isArray(inventory.groups)
        ? inventory.groups.find(item => item && item.id === selection.provider)
        : null
      const model = group && Array.isArray(group.models)
        ? group.models.find(item => item && item.id === selection.model)
        : null
      return `${group ? (group.name || group.id) : (selection.provider || '未知来源')} · ${model ? (model.name || model.id) : selection.model}`
    }

    const PROVIDER_FALLBACK_NAME = 'Model Fuse'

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
      __test: {
        normalizeOfmAccounts, normalizeWorkBuddy, currentModelInfo, loadQuotaSnapshot, loadDeepSeek,
        windowLabel, quotaStatusMessage, providerTitle, walletText,
        modelCapability, memberIsHeld, imageSwitchCandidates, selectionLabel,
        effortName, effortSummary, previewNextOf,
      },
      apply(ctx) {
        const services = { remote: null, version: '', modelDirectories: null }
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
          if (directories) services.modelDirectories = directories
        } catch {}
        try {
          if (!services.modelDirectories && typeof ctx.inject === 'function') {
            ctx.inject(['modelDirectories'], scope => {
              services.modelDirectories = scope && scope.modelDirectories ? scope.modelDirectories : null
            })
          }
        } catch {}
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => installMenuStyles(), 'model-fuse: quota menu styles')
          else installMenuStyles()
        } catch { installMenuStyles() }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'model-fuse',
          order: 37,
          label: () => 'Model Fuse',
        }, props => h(ErrorBoundary, null, h(Page, props))))
        try {
          ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
            name: 'conversation.input.model.options',
            id: 'model-fuse-quota',
          }, props => h(ModelQuotaEntry, props)))
          ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
            name: 'conversation.input.model.pane',
            key: QUOTA_PANE_KEY,
          }, props => h(ErrorBoundary, null, h(ModelQuotaPane, { ...props, services }))))
        } catch (error) {
          if (typeof console !== 'undefined' && console.warn) console.warn('[model-fuse] quota menu unavailable:', error)
        }
        try {
          const getConversation = sessionId => {
            try {
              const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
              const scope = sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : null
              if (!scope) return null
              return typeof scope.get === 'function' ? scope.get('conversation') : scope.conversation
            } catch { return null }
          }
          const injectDock = sessionId => ({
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
              try {
                const directories = services.modelDirectories
                if (directories && typeof directories.directoryFor === 'function') {
                  const directory = directories.directoryFor(sessionId)
                  const result = await directory.select({ provider: target.provider, model: target.model })
                  if (result && result.ok === false) return { ok: false, error: (result.error && result.error.message) || '切换模型失败，请重试' }
                  return { ok: true }
                }
                const remote = services.remote
                if (remote && remote.session && typeof remote.session.selectModel === 'function') {
                  const result = await remote.session.selectModel({ sessionId, provider: target.provider, model: target.model })
                  if (result && result.ok === false) return { ok: false, error: (result.error && result.error.message) || '切换模型失败，请重试' }
                  return { ok: true }
                }
                return { ok: false, error: '模型切换服务不可用，请用模型选择器手动切换' }
              } catch (error) {
                return { ok: false, error: error && error.message ? error.message : '切换模型失败，请重试' }
              }
            },
          })
          ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
            name: 'conversation.input.dock',
            id: 'model-fuse-image-guard',
            inject: injectDock,
          }, props => h(ErrorBoundary, null, h(ImageGuardDock, props))))
        } catch (error) {
          if (typeof console !== 'undefined' && console.warn) console.warn('[model-fuse] image guard unavailable:', error)
        }
      },
    }
  },
})
