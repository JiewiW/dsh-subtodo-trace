// dsh-subtodo-trace 客户端半边：右侧栏「步骤轨迹」标签页。
// 展示 subtodo_mark 打点总结 + Step 范围占位 + next 当前承诺；只读，不改状态。
//
// 格式说明：DSH web client 模块必须手写 window.__ModuleLoader__.load({id,factory}) 壳，
// 打包器把 client.js 原样拼进 /plugins/?? combo，顶层直接 return 会 SyntaxError。
window.__ModuleLoader__.load({
  id: 'dsh-subtodo-trace',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var THEME = {
      surface: 'var(--dsw-alias-bg-layer-1, #23262e)',
      surfaceRaised: 'var(--dsw-alias-bg-layer-2, #2b2f38)',
      border: 'var(--dsw-alias-border-l1, #3a3f4b)',
      borderStrong: 'var(--dsw-alias-border-l2, #4a5160)',
      text: 'var(--dsw-alias-label-primary, #e6e8ee)',
      textSecondary: 'var(--dsw-alias-label-secondary, #a8adba)',
      textTertiary: 'var(--dsw-alias-label-tertiary, #7d8391)',
      accent: 'var(--dsw-alias-brand-primary, #4a9eff)',
      success: 'var(--dsw-alias-state-success-primary, #3f9d5a)',
      danger: 'var(--dsw-alias-state-error-primary, #e0524a)',
      warning: 'var(--dsw-alias-state-warn-primary, #d89614)'
    }

    var TAB_KIND = 'subtodo-trace'
    var TAB_ID = 'dsh-subtodo-trace'
    var SESSIONS_API = '/plugins/subtodo-trace/sessions'
    var TRACE_API = '/plugins/subtodo-trace/trace'
    var SETTINGS_API = '/plugins/subtodo-trace/settings'
    var SOURCE_LABEL = { mark: '打点', mechanical: '未打点' }

    var sessionsRef = null

    function getCurrentSessionId() {
      if (!sessionsRef || !sessionsRef.list || typeof sessionsRef.list.getSnapshot !== 'function') return null
      var snap = sessionsRef.list.getSnapshot()
      if (!snap) return null
      if (snap.current) return snap.current
      var byId = snap.byId
      if (!byId) return null
      var ids = Object.keys(byId)
      for (var i = 0; i < ids.length; i += 1) {
        var row = byId[ids[i]]
        if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) return row.id || ids[i]
      }
      return null
    }

    function fetchJson(url) {
      return fetch(url).then(function (res) {
        return res.json().catch(function () { return null }).then(function (body) {
          return { status: res.status, body: body }
        })
      })
    }

    function formatTime(ts) {
      if (!ts) return ''
      var d = new Date(ts)
      if (isNaN(d.getTime())) return ''
      return d.toLocaleTimeString()
    }

    // v0.2.0：一段 = 一张总结卡。中间步骤折叠成 Step m-n 占位，不再逐条列明细。
    function GroupCard(props) {
      var group = props.group
      var isMark = group.source === 'mark'
      var meta = []
      if (group.stepText && group.stepText !== group.label) meta.push(group.stepText)
      if (group.tools) meta.push(group.tools + ' 工具')
      if (group.failed) meta.push(group.failed + ' 失败')
      if (group.startedAt) meta.push(formatTime(group.startedAt))

      var turnText = group.turnFrom == null ? ''
        : (group.turnTo == null || group.turnTo === group.turnFrom
          ? 'turn ' + group.turnFrom
          : 'turn ' + group.turnFrom + '-' + group.turnTo)

      return h('div', {
        style: {
          padding: '8px 10px', marginBottom: 8,
          borderLeft: '3px solid ' + (isMark ? THEME.accent : THEME.borderStrong),
          background: THEME.surfaceRaised, borderRadius: 6,
          display: 'flex', flexDirection: 'column', gap: 5,
          position: 'relative', overflow: 'hidden'
        }
      }, [
        // 左侧顶部覆盖一块小高亮区，显示本卡覆盖的 turn 区间。
        turnText ? h('span', {
          style: {
            position: 'absolute', top: 0, left: 0,
            padding: '1px 6px', fontSize: 10, fontWeight: 600,
            color: isMark ? '#fff' : THEME.textSecondary,
            background: isMark ? THEME.accent : THEME.borderStrong,
            borderTopLeftRadius: 4, borderBottomRightRadius: 6,
            lineHeight: 1.5
          }
        }, turnText) : null,
        h('div', {
          style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
            paddingTop: turnText ? 12 : 0 }
        }, [
          h('span', {
            style: { color: THEME.text, fontSize: 13, fontWeight: 500, flex: 1, wordBreak: 'break-word' }
          }, group.label || '(未命名)'),
          h('span', {
            style: {
              flex: '0 0 auto', fontSize: 10, padding: '1px 6px', borderRadius: 8,
              color: isMark ? THEME.accent : THEME.textTertiary,
              background: 'color-mix(in srgb, ' + (isMark ? THEME.accent : THEME.textTertiary) + ' 14%, transparent)'
            }
          }, SOURCE_LABEL[group.source] || group.source)
        ]),
        group.next ? h('div', {
          style: { color: THEME.warning, fontSize: 12 }
        }, '下一步：' + group.next) : null,
        meta.length ? h('div', {
          style: { color: THEME.textTertiary, fontSize: 10 }
        }, meta.join(' · ')) : null
      ])
    }

    function TracePanel() {
      var sessionsState = React.useState([])
      var sessions = sessionsState[0]
      var setSessions = sessionsState[1]
      var selectedState = React.useState(null)
      var selected = selectedState[0]
      var setSelected = selectedState[1]
      var dataState = React.useState(null)
      var data = dataState[0]
      var setData = dataState[1]
      var loadingState = React.useState(true)
      var loading = loadingState[0]
      var setLoading = loadingState[1]
      var errorState = React.useState('')
      var error = errorState[0]
      var setError = errorState[1]
      var refreshState = React.useState(0)
      var refreshTick = refreshState[0]
      var setRefreshTick = refreshState[1]

      function loadTrace(sid, silent) {
        if (!sid) return
        if (!silent) setLoading(true)
        fetchJson(TRACE_API + '?sessionId=' + encodeURIComponent(sid)).then(function (r) {
          if (!r.body || r.body.ok !== true) {
            setError((r.body && r.body.error) || '读取轨迹失败')
            setLoading(false)
            return
          }
          setError('')
          setData(r.body)
          setLoading(false)
        }).catch(function (e) {
          setError('请求失败：' + (e && e.message ? e.message : String(e)))
          setLoading(false)
        })
      }

      React.useEffect(function () {
        fetchJson(SESSIONS_API).then(function (r) {
          if (!r.body || r.body.ok !== true) {
            setError('会话列表接口不可用（插件未加载？）')
            setLoading(false)
            return
          }
          var list = r.body.sessions || []
          setSessions(list)
          var current = getCurrentSessionId()
          var target = null
          for (var i = 0; i < list.length; i += 1) {
            if (list[i].sessionId === current) { target = current; break }
          }
          if (!target && list.length) target = list[0].sessionId
          if (target && target !== selected) setSelected(target)
          else if (target) loadTrace(target, true)
          else setLoading(false)
        }).catch(function (e) {
          setError('会话列表请求失败：' + (e && e.message ? e.message : String(e)))
          setLoading(false)
        })
      }, [refreshTick])

      React.useEffect(function () {
        if (selected) loadTrace(selected, false)
      }, [selected])

      // 自动刷新：定时推进 refreshTick → 重拉会话列表与当前 trace，
      // 无需用户点手动按钮；新打点/新事实落账后侧栏会自动更新。
      React.useEffect(function () {
        var timer = setInterval(function () {
          setRefreshTick(function (n) { return n + 1 })
        }, 2500)
        return function () { clearInterval(timer) }
      }, [])

      var groups = data && Array.isArray(data.groups) ? data.groups : []
      var stats = data && data.stats ? data.stats : null
      var promise = data && data.currentPromise ? data.currentPromise : ''

      return h('div', {
        style: {
          color: THEME.text, fontSize: 13, padding: '10px 12px',
          display: 'flex', flexDirection: 'column', gap: 10,
          overflowY: 'auto', height: '100%', boxSizing: 'border-box'
        }
      }, [
        h('div', {
          style: { display: 'flex', gap: 8, alignItems: 'center' }
        }, [
          h('select', {
            value: selected || '',
            onChange: function (e) { setSelected(e.target.value) },
            style: {
              flex: 1, padding: '4px 6px', background: THEME.surfaceRaised,
              color: THEME.text, border: '1px solid ' + THEME.borderStrong, borderRadius: 4
            }
          }, sessions.map(function (s) {
            return h('option', { key: s.sessionId, value: s.sessionId },
              s.sessionId.slice(0, 12) + (s.markCount ? ' · ' + s.markCount + ' 标记' : ''))
          }))
        ]),
        promise ? h('div', {
          style: {
            padding: '8px 10px', borderRadius: 6,
            background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d89614) 12%, transparent)',
            border: '1px solid ' + THEME.warning, color: THEME.warning, fontSize: 12
          }
        }, '当前承诺：' + promise) : null,
        stats ? h('div', {
          style: { color: THEME.textTertiary, fontSize: 11 }
        }, stats.markCount + ' 个 subtodo · ' + stats.factCount + ' 步事实') : null,
        error ? h('div', { style: { color: THEME.danger, fontSize: 12 } }, error) : null,
        loading ? h('div', { style: { color: THEME.textTertiary } }, '加载中…') : null,
        !loading && groups.length === 0 ? h('div', {
          style: { color: THEME.textTertiary, fontSize: 12, lineHeight: 1.6 }
        }, '暂无轨迹。模型在子任务收尾时调用 subtodo_mark 即可打点；未打点的段落只显示 Step 范围占位。') : null,
        // 倒序显示：最新一条在最上面。反转出只读视图，不改 data 本体。
        h('div', null, groups.slice().reverse().reduce(function (acc, group, i, arr) {
          // 相邻两张卡 turn 变化时，插入一条两侧渐隐的高亮分隔线。
          // 基于倒序后的相邻关系判断，分隔线仍落在正确的 turn 边界上。
          var prev = i > 0 ? arr[i - 1] : null
          var prevTurn = prev ? (prev.turnFrom != null ? prev.turnFrom : prev.turnTo) : null
          var curTurn = group.turnTo != null ? group.turnTo : group.turnFrom
          if (prev && prevTurn != null && curTurn != null && prevTurn !== curTurn) {
            acc.push(h('div', {
              key: 'sep' + i,
              style: {
                height: 2, margin: '4px 0 8px', borderRadius: 2,
                background: 'linear-gradient(to right, transparent 0%, ' + THEME.accent + ' 50%, transparent 100%)',
                opacity: 0.75
              }
            }))
          }
          acc.push(h(GroupCard, { key: 'g' + i, group: group }))
          return acc
        }, []))
      ])
    }

    // ── 设置页选项卡 ────────────────────────────────────────────────
    var TYPE_LABEL = { boolean: '开关', number: '数字' }

    function SettingRow(props) {
      var field = props.field
      var value = props.value
      var schema = props.schema
      var onChange = props.onChange
      if (!schema) return null
      if (schema.type === 'boolean') {
        return h('label', {
          style: {
            display: 'flex', alignItems: 'flex-start', gap: 10, padding: '8px 0',
            borderBottom: '1px solid ' + THEME.border, cursor: 'pointer'
          }
        }, [
          h('input', {
            type: 'checkbox', checked: value === true,
            onChange: function (e) { onChange(e.target.checked) },
            style: { marginTop: 3, accentColor: THEME.accent }
          }),
          h('div', null, [
            h('div', { style: { color: THEME.text, fontSize: 13 } }, schema.label || field),
            schema.hint ? h('div', {
              style: { color: THEME.textTertiary, fontSize: 11, lineHeight: 1.5, marginTop: 2 }
            }, schema.hint) : null
          ])
        ])
      }
      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0', borderBottom: '1px solid ' + THEME.border }
      }, [
        h('div', { style: { color: THEME.text, fontSize: 13 } }, schema.label || field),
        h('input', {
          type: 'number', value: value == null ? '' : value,
          min: schema.min, max: schema.max,
          onChange: function (e) { onChange(e.target.value) },
          style: {
            width: 120, padding: '4px 6px', background: THEME.surfaceRaised,
            color: THEME.text, border: '1px solid ' + THEME.borderStrong, borderRadius: 4
          }
        }),
        schema.hint ? h('div', {
          style: { color: THEME.textTertiary, fontSize: 11, lineHeight: 1.5 }
        }, schema.hint) : null
      ])
    }

    function SettingsPanel() {
      var state = React.useState(null)
      var payload = state[0], setPayload = state[1]
      var draftState = React.useState({})
      var draft = draftState[0], setDraft = draftState[1]
      var loadingState = React.useState(true)
      var loading = loadingState[0], setLoading = loadingState[1]
      var savingState = React.useState(false)
      var saving = savingState[0], setSaving = savingState[1]
      var noticeState = React.useState('')
      var notice = noticeState[0], setNotice = noticeState[1]
      var errorState = React.useState('')
      var error = errorState[0], setError = errorState[1]

      function load() {
        fetchJson(SETTINGS_API).then(function (r) {
          var body = r.body
          if (!body || body.ok !== true) {
            setError('读取设置失败：' + ((body && body.error) || 'HTTP ' + r.status))
            setLoading(false)
            return
          }
          setPayload(body)
          setDraft(Object.assign({}, body.settings))
          setError('')
          setLoading(false)
        }).catch(function (e) {
          setError('读取设置失败：' + (e && e.message ? e.message : String(e)))
          setLoading(false)
        })
      }

      React.useEffect(load, [])

      function persist() {
        setSaving(true)
        setNotice('')
        fetch(SETTINGS_API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: draft })
        }).then(function (res) { return res.json() }).then(function (body) {
          if (!body || body.ok !== true) {
            setError('保存失败：' + ((body && body.error) || '未知错误'))
            return
          }
          setError('')
          setDraft(Object.assign({}, body.settings))
          setPayload(function (prev) { return Object.assign({}, prev, { settings: body.settings }) })
          setNotice(body.saved === false ? '已生效，但写盘失败（重启后可能回退）' : '已保存并即时生效')
        }).catch(function (e) {
          setError('保存失败：' + (e && e.message ? e.message : String(e)))
        }).then(function () { setSaving(false) })
      }

      function reset() {
        if (!payload) return
        setDraft(Object.assign({}, payload.defaults))
        setNotice('已载入默认值，点保存后生效')
      }

      var schema = payload && payload.schema ? payload.schema : {}
      var fields = Object.keys(schema)

      return h('div', {
        style: {
          color: THEME.text, fontSize: 13, padding: '12px 16px',
          overflowY: 'auto', height: '100%', boxSizing: 'border-box'
        }
      }, [
        h('div', {
          style: { fontSize: 15, fontWeight: 600, marginBottom: 4 }
        }, '步骤轨迹 · 设置'),
        h('div', {
          style: { color: THEME.textTertiary, fontSize: 11, lineHeight: 1.6, marginBottom: 12 }
        }, '控制 subtodo_mark 的提示注入、机械事实记录与账本保留。改动保存后立即生效，无需重启。'),
        loading ? h('div', { style: { color: THEME.textTertiary } }, '加载中…') : null,
        error ? h('div', { style: { color: THEME.danger, fontSize: 12, marginBottom: 8 } }, error) : null,
        !loading && !error ? h('div', null, fields.map(function (field) {
          return h(SettingRow, {
            key: field, field: field, schema: schema[field], value: draft[field],
            onChange: function (v) { setDraft(Object.assign({}, draft, { [field]: v })) }
          })
        })) : null,
        notice ? h('div', { style: { color: THEME.success, fontSize: 12, marginTop: 10 } }, notice) : null,
        h('div', {
          style: { display: 'flex', gap: 8, marginTop: 14 }
        }, [
          h('button', {
            onClick: persist, disabled: saving || loading || !!error,
            style: {
              padding: '6px 16px', background: THEME.accent, color: '#fff',
              border: 'none', borderRadius: 4, cursor: saving ? 'default' : 'pointer',
              opacity: saving || loading || !!error ? 0.5 : 1
            }
          }, saving ? '保存中…' : '保存'),
          h('button', {
            onClick: reset, disabled: loading || !!error,
            style: {
              padding: '6px 16px', background: THEME.surfaceRaised, color: THEME.text,
              border: '1px solid ' + THEME.borderStrong, borderRadius: 4, cursor: 'pointer'
            }
          }, '恢复默认')
        ]),
        payload && payload.file ? h('div', {
          style: { color: THEME.textTertiary, fontSize: 10, marginTop: 14, wordBreak: 'break-all', fontFamily: 'monospace' }
        }, '设置文件：' + payload.file) : null
      ])
    }

    function apply(ctx) {
      var slots = ctx.slots
      if (!slots) return
      sessionsRef = ctx.sessions || null
      var tabs = ctx.sidebarRightTabs
      if (tabs && typeof tabs.register === 'function' && typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            title: function () { return '步骤轨迹' },
            guide: [{
              order: 27,
              title: function () { return '步骤轨迹' },
              description: function () { return 'subtodo 打点总结时间线：打点段显示一句话总结，未打点段只显示 Step 范围占位' }
            }]
          })
        }, 'subtodo-trace tab type')
        ctx.effect(function () {
          return slots.inject('sidebar.right.pane.tab', function () {
            return slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, TracePanel)
          })
        }, 'subtodo-trace tab body')
        ctx.effect(function () {
          return slots.inject('sidebar.right.pane.tab.title', function () {
            return slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, function () {
              return h('span', null, '步骤轨迹')
            })
          })
        }, 'subtodo-trace tab title')
      }

      // 设置页独立选项卡：与 cot-anchor 同款 settings.section slot 范式。
      ctx.effect(function () {
        return slots.inject('settings.section', function () {
          return slots.register(
            { name: 'settings.section', id: 'subtodo-trace', label: '步骤轨迹', order: 997 },
            SettingsPanel
          )
        })
      }, 'subtodo-trace settings section')
    }

    exports.inject = ['slots', 'sessions', 'sidebarRight', 'sidebarRightTabs']
    exports.apply = apply
    return module.exports
  }
})
