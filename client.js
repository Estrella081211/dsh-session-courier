/**
 * Session messenger — browser half.
 *
 * Adds a compact button beside Settings in the sidebar foot and a drawer
 * (rendered in `shell.overlay`) that lists collaboration groups, pending
 * wake-up approvals, recent handoffs and reports, and lets the user create
 * groups or assign a task directly.
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-courier',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    // ---------------------------------------------------------------------
    // Shared open state between the sidebar button and the overlay drawer
    // ---------------------------------------------------------------------
    const bus = {
      open: false,
      listeners: new Set(),
      set(next) {
        bus.open = next
        for (const listener of [...bus.listeners]) listener()
      },
      subscribe(listener) {
        bus.listeners.add(listener)
        return () => bus.listeners.delete(listener)
      },
    }

    function useOpen() {
      const [, force] = useState(0)
      useEffect(() => { const off = bus.subscribe(() => force((value) => value + 1)); return off }, [])
      return bus.open
    }

    // ---------------------------------------------------------------------
    // HTTP helpers
    // ---------------------------------------------------------------------
    async function apiState() {
      const response = await fetch('/api/collab/state', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error('读取协作状态失败：HTTP ' + response.status)
      return await response.json()
    }

    async function apiPost(path, body) {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      })
      let payload = null
      try { payload = await response.json() } catch { payload = null }
      if (!response.ok) throw new Error(payload && payload.error ? payload.error : 'HTTP ' + response.status)
      return payload
    }

    // ---------------------------------------------------------------------
    // Shared snapshot for the session-row markers and hover card
    // ---------------------------------------------------------------------
    const collabStore = { state: { groups: [], settings: {} }, listeners: new Set(), timer: 0 }

    function startCollabStore() {
      if (collabStore.timer) return
      const tick = () => {
        apiState().then((view) => {
          collabStore.state = view
          for (const listener of [...collabStore.listeners]) listener()
        }).catch(() => {})
      }
      tick()
      collabStore.timer = setInterval(tick, 5000)
    }

    function stopCollabStore() {
      if (!collabStore.timer) return
      clearInterval(collabStore.timer)
      collabStore.timer = 0
    }

    function useCollabState() {
      const [, force] = useState(0)
      useEffect(() => {
        const listener = () => force((value) => value + 1)
        collabStore.listeners.add(listener)
        return () => { collabStore.listeners.delete(listener) }
      }, [])
      return collabStore.state
    }

    /** Every group membership of one session, lead groups first. */
    function membershipsOf(view, sessionId) {
      const found = []
      for (const group of (view && view.groups) || []) {
        if (!(group.members || []).some((member) => member.id === sessionId)) continue
        const isLead = Boolean(group.lead && group.lead.id === sessionId)
        found.push({ group, role: isLead ? 'lead' : 'member' })
      }
      found.sort((a, b) => (a.role === 'lead' ? 0 : 1) - (b.role === 'lead' ? 0 : 1))
      return found
    }

    /** The collaboration membership of one session, if it belongs to any group. */
    function membershipOf(view, sessionId) {
      return membershipsOf(view, sessionId)[0] || null
    }

    // ---------------------------------------------------------------------
    // Panel palette
    //
    // The drawer is a light surface with near-black text by request: it stays
    // readable regardless of the app theme, while the sidebar button keeps
    // inheriting the host theme colors.
    // ---------------------------------------------------------------------
    const C = {
      text: '#111827',
      dim: '#4b5563',
      border: '#d1d5db',
      surface: '#ffffff',
      surfaceAlt: '#f3f4f6',
      accent: '#2563eb',
      danger: '#dc2626',
      ok: '#16a34a',
      warn: '#d97706',
    }

    const STATUS_DOT = (status) => (status === 'running' ? C.ok : status === 'closed' ? 'rgba(127,127,127,0.5)' : C.dim)

    function textStyle(extra) {
      return { color: C.text, font: 'inherit', ...extra }
    }

    function smallButton(extra) {
      return {
        appearance: 'none',
        border: '1px solid ' + C.border,
        background: 'transparent',
        color: C.text,
        borderRadius: 8,
        padding: '4px 10px',
        fontSize: 12,
        lineHeight: '18px',
        cursor: 'pointer',
        font: 'inherit',
        ...extra,
      }
    }

    function primaryButton(extra) {
      return {
        ...smallButton(extra),
        background: C.accent,
        borderColor: C.accent,
        color: '#fff',
      }
    }

    function inputStyle() {
      return {
        width: '100%',
        boxSizing: 'border-box',
        background: C.surfaceAlt,
        color: C.text,
        border: '1px solid ' + C.border,
        borderRadius: 8,
        padding: '6px 8px',
        fontSize: 12,
        font: 'inherit',
      }
    }

    function icon(size) {
      const s = size || 16
      return h('svg', { viewBox: '0 0 24 24', width: s, height: s, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 6.5, r: 2.6 }),
        h('circle', { cx: 5.5, cy: 17, r: 2.2 }),
        h('circle', { cx: 18.5, cy: 17, r: 2.2 }),
        h('path', { d: 'M12 9.4 6.4 14.9 M12 9.4 17.6 14.9' }),
      )
    }

    // ---------------------------------------------------------------------
    // Sidebar button
    // ---------------------------------------------------------------------
    function Launcher() {
      const open = useOpen()
      const [count, setCount] = useState(0)

      useEffect(() => {
        let alive = true
        const tick = () => {
          apiState()
            .then((view) => {
              if (!alive) return
              setCount((view.pendingCount || 0) + (view.unreadCount || 0))
            })
            .catch(() => {})
        }
        tick()
        const timer = setInterval(tick, 5000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      const label = '协作' + (count > 0 ? '（' + count + '）' : '')
      return h('button', {
        type: 'button',
        title: label,
        'aria-label': label,
        onClick: () => bus.set(!open),
        style: {
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          appearance: 'none',
          border: 'none',
          background: open ? 'rgba(127,127,127,0.18)' : 'transparent',
          color: 'inherit',
          borderRadius: 8,
          padding: '6px 8px',
          cursor: 'pointer',
          font: 'inherit',
          fontSize: 13,
        },
      },
      icon(16),
      h('span', { style: { fontSize: 13 } }, '协作'),
      count > 0 ? h('span', {
        style: {
          minWidth: 16, height: 16, padding: '0 4px', borderRadius: 8, background: C.accent, color: '#fff',
          fontSize: 10, lineHeight: '16px', textAlign: 'center',
        },
      }, String(count)) : null)
    }

    // ---------------------------------------------------------------------
    // Drawer
    // ---------------------------------------------------------------------
    const KIND_LABEL = { assign: '派任务', handoff: '交接', report: '回报' }
    const STATUS_LABEL = {
      'pending-approval': '待批准',
      delivered: '已投递',
      read: '已读',
      reported: '已回传',
      rejected: '已拒绝',
      expired: '已过期',
      undeliverable: '投递失败',
    }

    function Dot(status) {
      return h('span', {
        style: { display: 'inline-block', width: 7, height: 7, borderRadius: 4, background: STATUS_DOT(status), marginRight: 6 },
      })
    }

    // ---------------------------------------------------------------------
    // Session-row markers: ★ for a group lead, ● for a member
    // ---------------------------------------------------------------------
    function SessionRowMark(props) {
      const view = useCollabState()
      const found = membershipsOf(view, props && props.sessionId)
      if (found.length === 0) return null
      const label = found.map(({ group, role }) => '协作组《' + group.name + '》· ' + (role === 'lead' ? '组长' : '组员')).join('；')
      return h('span', {
        title: label,
        'aria-label': label,
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 1,
          height: 14, fontSize: 12, lineHeight: '14px',
        },
      }, ...found.slice(0, 3).map(({ group, role }) => h('span', {
        key: group.id,
        style: { color: group.color || '#2563eb' },
      }, role === 'lead' ? '★' : '●')))
    }

    function SessionRowHover(props) {
      const view = useCollabState()
      const found = membershipsOf(view, props && props.sessionId)
      if (found.length === 0) return null
      return h('div', { style: { marginTop: 2 } }, ...found.map(({ group, role }) => h('div', {
        key: group.id,
        style: { fontSize: 11, opacity: 0.85, marginTop: 2, display: 'flex', alignItems: 'center', gap: 6 },
      },
      h('span', { style: { display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: group.color || '#2563eb' } }),
      '协作组《' + group.name + '》· ' + (role === 'lead' ? '组长' : '组员'))))
    }

    function Section(props) {
      return h('section', { style: { marginBottom: 18 } },
        h('div', { style: { fontSize: 12, fontWeight: 600, color: C.dim, letterSpacing: 0.3, marginBottom: 8, textTransform: 'uppercase' } }, props.title),
        props.children)
    }

    function MessageRow(props) {
      const item = props.item
      const [expanded, setExpanded] = useState(false)
      const fromTitle = item.from && item.from.title ? item.from.title : '会话'
      const toTitle = item.to && item.to.title ? item.to.title : '会话'
      return h('div', {
        style: {
          border: '1px solid ' + C.border, borderLeft: '4px solid ' + (props.color || C.accent),
          borderRadius: 10, padding: '8px 10px', marginBottom: 8,
          background: item.status === 'pending-approval' ? 'rgba(37,99,235,0.06)' : 'transparent',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 } },
        h('span', { style: { color: C.dim } }, (KIND_LABEL[item.kind] || item.kind) + ' · ' + fromTitle + ' → ' + toTitle),
        h('span', { style: { marginLeft: 'auto', color: C.dim, fontSize: 11 } }, STATUS_LABEL[item.status] || item.status),
      ),
      h('div', { style: { marginTop: 4, fontSize: 12, color: C.text, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
        (item.summary || '').slice(0, expanded ? 4000 : 120) + ((item.summary || '').length > 120 && !expanded ? '…' : '')),
      (item.summary || '').length > 120
        ? h('button', { type: 'button', onClick: () => setExpanded(!expanded), style: { ...smallButton(), marginTop: 4, padding: '2px 6px', fontSize: 11, border: 'none', color: C.accent } }, expanded ? '收起' : '展开')
        : null,
      item.ask ? h('div', { style: { marginTop: 4, fontSize: 12, color: C.dim, whiteSpace: 'pre-wrap' } }, '需要：' + item.ask) : null,
      item.status === 'pending-approval' && props.onApprove
        ? h('div', { style: { display: 'flex', gap: 6, marginTop: 8 } },
            h('button', { type: 'button', onClick: () => props.onApprove(item.id), style: primaryButton() }, '批准并唤醒'),
            h('button', { type: 'button', onClick: () => props.onReject(item.id), style: smallButton() }, '拒绝'),
          )
        : null)
    }

    function useApi() {
      const [view, setView] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)

      const refresh = useCallback(() => {
        apiState().then((next) => { setView(next); setError('') }).catch((err) => setError(err.message || String(err)))
      }, [])

      useEffect(() => {
        refresh()
        const timer = setInterval(refresh, 3000)
        return () => clearInterval(timer)
      }, [refresh])

      const call = useCallback(async (path, body) => {
        setBusy(true)
        try {
          const payload = await apiPost(path, body)
          if (payload && payload.view) setView(payload.view)
          else refresh()
          setError('')
          return true
        } catch (err) {
          setError(err.message || String(err))
          return false
        } finally {
          setBusy(false)
        }
      }, [refresh])

      return { view, error, busy, refresh, call }
    }

    /** Names of the groups that already contain one session. */
    function groupsOf(allGroups, id) {
      return (allGroups || [])
        .filter((group) => (group.members || []).some((member) => member.id === id))
        .map((group) => group.name)
    }

    function tinyTag(text, color) {
      return h('span', {
        style: {
          fontSize: 10, lineHeight: '16px', padding: '0 6px', borderRadius: 8,
          border: '1px solid ' + (color || C.border), color: color || C.dim, whiteSpace: 'nowrap',
        },
      }, text)
    }

    function GroupCard(props) {
      const { group, sessions, groups, busy, onAssign, onDelete, onSetLead, onAddMember, onRemoveMember } = props
      const [form, setForm] = useState({ open: false, to: '', summary: '', ask: '' })
      const [addOpen, setAddOpen] = useState(false)
      const leadId = group.lead ? group.lead.id : ''
      const memberOptions = group.members.filter((member) => member.id !== leadId || group.topology !== 'star')
      const candidates = (sessions || []).filter((session) => !group.members.some((member) => member.id === session.id))

      return h('div', { style: { border: '1px solid ' + C.border, borderLeft: '4px solid ' + (group.color || C.accent), borderRadius: 10, padding: '10px 12px', marginBottom: 10 } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8 } },
          h('div', { style: { fontWeight: 600, fontSize: 13, color: group.color || C.text } }, group.name),
          h('span', { style: { fontSize: 11, color: C.dim } }, group.topology === 'star' ? '星型组' : '双人组'),
          h('button', {
            type: 'button', title: '删除协作组',
            onClick: () => { if (window.confirm('删除协作组「' + group.name + '」？')) onDelete(group.id) },
            style: { ...smallButton(), marginLeft: 'auto', border: 'none', color: C.danger, padding: '2px 6px', fontSize: 11 },
          }, '删除'),
        ),
        group.topology === 'star'
          ? h('div', { style: { marginTop: 6, fontSize: 12, color: C.dim, display: 'flex', alignItems: 'center', gap: 8 } },
              '组长：',
              h('select', {
                value: leadId,
                disabled: busy,
                onChange: (event) => onSetLead(group.id, event.target.value),
                style: { ...inputStyle(), width: 'auto', padding: '2px 6px' },
              }, group.members.map((member) => h('option', { key: member.id, value: member.id }, member.title))),
            )
          : null,
        h('div', { style: { marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 } },
          group.members.map((member) => h('span', {
            key: member.id,
            style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, background: C.surfaceAlt, borderRadius: 12, padding: '2px 4px 2px 8px' },
          },
          Dot(member.status),
          member.title,
          member.role === 'lead' ? h('span', { style: { fontSize: 10, color: C.accent } }, '组长') : null,
          member.context ? h('span', {
            title: '上下文 ' + member.context.tokens + ' / ' + member.context.window + ' tokens',
            style: { fontSize: 10, color: member.context.percent >= 80 ? C.danger : C.dim, whiteSpace: 'nowrap' },
          }, 'ctx ' + member.context.percent + '%') : null,
          member.status === 'closed' ? tinyTag('未打开') : null,
          h('button', {
            type: 'button',
            title: '移出协作组',
            disabled: busy,
            onClick: () => { if (window.confirm('把「' + member.title + '」移出协作组？')) onRemoveMember(group.id, member.id) },
            style: { ...smallButton(), border: 'none', padding: '0 4px', fontSize: 13, lineHeight: '16px', color: C.dim },
          }, '×'),
          )),
        ),
        h('div', { style: { marginTop: 6 } },
          h('button', {
            type: 'button',
            onClick: () => setAddOpen(!addOpen),
            style: { ...smallButton(), padding: '2px 8px', fontSize: 11 },
          }, addOpen ? '收起添加成员' : '添加成员'),
          addOpen
            ? h('div', { style: { marginTop: 6, border: '1px solid ' + C.border, borderRadius: 8, padding: 6 } },
                candidates.length === 0
                  ? h('div', { style: { fontSize: 11, color: C.dim } }, '没有可添加的对话')
                  : h('div', { style: { maxHeight: 200, overflowY: 'auto', display: 'grid', gap: 2, paddingRight: 4 } },
                      candidates.map((session) => {
                        const names = groupsOf(groups, session.id)
                        return h('button', {
                          key: session.id,
                          type: 'button',
                          disabled: busy,
                          onClick: () => onAddMember(group.id, session.id),
                          style: {
                            display: 'flex', alignItems: 'center', gap: 6, width: '100%', textAlign: 'left',
                            border: 'none', background: 'transparent', padding: '3px 4px', borderRadius: 6,
                            font: 'inherit', fontSize: 12, color: C.text, cursor: 'pointer',
                          },
                        },
                        Dot(session.status),
                        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, session.title),
                        session.open ? null : tinyTag('未打开'),
                        session.context ? h('span', {
                          title: '上下文 ' + session.context.tokens + ' / ' + session.context.window + ' tokens',
                          style: { fontSize: 10, color: session.context.percent >= 80 ? C.danger : C.dim, whiteSpace: 'nowrap' },
                        }, 'ctx ' + session.context.percent + '%') : null,
                        names.length > 0 ? tinyTag('已在《' + names.join('》《') + '》组内', C.warn) : null,
                        )
                      }),
                    ),
              )
            : null,
        ),
        h('div', { style: { marginTop: 10 } },
          form.open
            ? h('div', { style: { display: 'grid', gap: 6 } },
                h('select', {
                  value: form.to,
                  onChange: (event) => setForm({ ...form, to: event.target.value }),
                  style: inputStyle(),
                },
                [h('option', { key: '', value: '' }, '选择接收任务的成员'),
                  ...memberOptions.map((member) => h('option', { key: member.id, value: member.id }, member.title))]),
                h('input', {
                  placeholder: '背景 / 摘要（必填）',
                  value: form.summary,
                  onChange: (event) => setForm({ ...form, summary: event.target.value }),
                  style: inputStyle(),
                }),
                h('textarea', {
                  placeholder: '需要对方做的事（必填）',
                  rows: 3,
                  value: form.ask,
                  onChange: (event) => setForm({ ...form, ask: event.target.value }),
                  style: { ...inputStyle(), resize: 'vertical' },
                }),
                h('div', { style: { display: 'flex', gap: 6 } },
                  h('button', {
                    type: 'button',
                    disabled: busy || !form.to || !form.summary.trim() || !form.ask.trim(),
                    onClick: async () => {
                      const ok = await onAssign({ groupId: group.id, from: leadId, to: form.to, summary: form.summary.trim(), ask: form.ask.trim() })
                      if (ok) setForm({ open: false, to: '', summary: '', ask: '' })
                    },
                    style: primaryButton({ opacity: busy || !form.to || !form.summary.trim() || !form.ask.trim() ? 0.5 : 1 }),
                  }, '发送并唤醒'),
                  h('button', { type: 'button', onClick: () => setForm({ ...form, open: false }), style: smallButton() }, '取消'),
                ),
              )
            : h('button', {
                type: 'button',
                onClick: () => setForm({ ...form, open: true }),
                style: smallButton(),
              }, '直接派任务'),
        ),
      )
    }

    function CreateGroup(props) {
      const { sessions, groups, busy, onCreate } = props
      const [name, setName] = useState('')
      const [members, setMembers] = useState([])
      const [lead, setLead] = useState('')

      const toggle = (id) => {
        setMembers((current) => {
          const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
          if (next.length < 3) setLead('')
          else if (!next.includes(lead)) setLead(next[0])
          return next
        })
      }

      const disabled = busy || members.length < 2 || !name.trim() || (members.length >= 3 && !lead)
      return h('div', { style: { border: '1px dashed ' + C.border, borderRadius: 10, padding: '10px 12px' } },
        h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 6 } }, '新建协作组'),
        h('div', { style: { fontSize: 11, color: C.dim, marginBottom: 8, lineHeight: '16px' } },
          '列出所有未归档对话（可滚动）；未打开的对话也可以先加入，派任务前需要先打开。子会话不参与编队。'),
        h('input', { placeholder: '组名，例如「发布准备」', value: name, onChange: (event) => setName(event.target.value), style: inputStyle() }),
        h('div', { style: { maxHeight: 280, overflowY: 'auto', margin: '8px 0', display: 'grid', gap: 4, paddingRight: 4 } },
          sessions.length === 0
            ? h('div', { style: { fontSize: 12, color: C.dim } }, '没有可用的对话')
            : sessions.map((session) => {
                const names = groupsOf(groups, session.id)
                return h('label', {
                  key: session.id,
                  style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' },
                },
                h('input', { type: 'checkbox', checked: members.includes(session.id), onChange: () => toggle(session.id) }),
                Dot(session.status),
                h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, session.title),
                session.open ? null : tinyTag('未打开'),
                session.context ? h('span', {
                  title: '上下文 ' + session.context.tokens + ' / ' + session.context.window + ' tokens',
                  style: { fontSize: 10, color: session.context.percent >= 80 ? C.danger : C.dim, whiteSpace: 'nowrap' },
                }, 'ctx ' + session.context.percent + '%') : null,
                names.length > 0 ? tinyTag('已在《' + names.join('》《') + '》组内', C.warn) : null,
                )
              }),
        ),
        members.length >= 3
          ? h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 8 } },
              '组长：',
              h('select', { value: lead, onChange: (event) => setLead(event.target.value), style: { ...inputStyle(), width: 'auto', padding: '2px 6px' } },
                members.map((id) => {
                  const session = sessions.find((item) => item.id === id)
                  return h('option', { key: id, value: id }, session ? session.title : id)
                }),
              ),
            )
          : h('div', { style: { fontSize: 11, color: C.dim, marginBottom: 8 } }, '2 个会话为双人组，互为对端；3 个及以上必须指定组长。'),
        h('button', {
          type: 'button',
          disabled,
          onClick: async () => {
            const ok = await onCreate({ name: name.trim(), members, lead: lead || undefined })
            if (ok) { setName(''); setMembers([]); setLead('') }
          },
          style: primaryButton({ opacity: disabled ? 0.5 : 1 }),
        }, '创建'),
      )
    }

    function Drawer() {
      const open = useOpen()
      const { view, error, busy, call } = useApi()
      const [tab, setTab] = useState('pending')

      useEffect(() => {
        if (!open) return
        const onKey = (event) => { if (event.key === 'Escape') bus.set(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      const pending = useMemo(() => (view ? (view.messages || []).filter((item) => item.status === 'pending-approval') : []), [view])
      const recent = useMemo(() => (view ? (view.messages || []).slice(0, 40) : []), [view])
      const sessions = view ? view.sessions || [] : []
      const groupColorOf = (groupId) => {
        const group = ((view && view.groups) || []).find((item) => item.id === groupId)
        return group && group.color ? group.color : undefined
      }

      if (!open) return null

      const approve = (id) => call('/api/collab/message', { action: 'approve', id })
      const reject = (id) => call('/api/collab/message', { action: 'reject', id })
      const assign = (body) => call('/api/collab/message', { action: 'assign', ...body })
      const createGroup = (body) => call('/api/collab/group', { action: 'create', ...body })
      const deleteGroup = (groupId) => call('/api/collab/group', { action: 'delete', groupId })
      const setLead = (groupId, lead) => call('/api/collab/group', { action: 'setLead', groupId, lead })
      const addMember = (groupId, member) => call('/api/collab/group', { action: 'addMember', groupId, member })
      const removeMember = (groupId, member) => call('/api/collab/group', { action: 'removeMember', groupId, member })

      const tabButton = (key, label, count) => h('button', {
        type: 'button',
        onClick: () => setTab(key),
        style: {
          ...smallButton(),
          border: 'none',
          borderBottom: '2px solid ' + (tab === key ? C.accent : 'transparent'),
          borderRadius: 0,
          padding: '6px 10px',
          color: tab === key ? C.text : C.dim,
          fontWeight: tab === key ? 600 : 400,
        },
      }, label + (count > 0 ? '（' + count + '）' : ''))

      return h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: 60, display: 'flex', justifyContent: 'flex-end',
          background: 'rgba(0,0,0,0.32)',
        },
        onClick: (event) => { if (event.target === event.currentTarget) bus.set(false) },
        onKeyDown: (event) => { if (event.key === 'Escape') bus.set(false) },
        role: 'dialog', 'aria-modal': 'true', 'aria-label': '会话信使',
      },
      h('div', {
        style: {
          width: 420, maxWidth: '92vw', height: '100%', display: 'flex', flexDirection: 'column',
          background: C.surface, color: C.text, boxShadow: '-12px 0 32px rgba(0,0,0,0.18)',
          borderLeft: '1px solid ' + C.border,
        },
      },
      h('div', { style: { padding: '14px 16px 8px', borderBottom: '1px solid ' + C.border } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          icon(18),
          h('div', { style: { fontSize: 14, fontWeight: 600 } }, '会话信使'),
          h('button', { type: 'button', onClick: () => bus.set(false), style: { ...smallButton(), marginLeft: 'auto', border: 'none', fontSize: 16, lineHeight: '16px' }, title: '关闭' }, '×'),
        ),
        h('div', { style: { display: 'flex', marginTop: 8 } },
          tabButton('pending', '待批准', pending.length),
          tabButton('groups', '协作组', view ? (view.groups || []).length : 0),
          tabButton('messages', '消息', 0),
        ),
      ),
      error ? h('div', { style: { padding: '8px 16px', background: 'rgba(220,38,38,0.1)', color: C.danger, fontSize: 12 } }, error) : null,
      h('div', { style: { flex: 1, overflowY: 'auto', padding: 16 } },
        tab === 'pending'
          ? h(Section, { title: '等待你批准' },
              h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 6 } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(view && view.settings && view.settings.autoApprove),
                  disabled: busy,
                  onChange: (event) => call('/api/collab/settings', { autoApprove: event.target.checked }),
                }),
                h('span', null, '无需批准直接传达'),
              ),
              h('div', { style: { fontSize: 11, color: C.dim, marginBottom: 10, lineHeight: '16px' } },
                view && view.settings && view.settings.autoApprove
                  ? '当前模式：新派发的任务会直接投递并唤醒对方，不再进入待批准。'
                  : '当前模式：每次唤醒都要你批准；勾选后改为直接传达。'),
              pending.length === 0
                ? h('div', { style: { fontSize: 12, color: C.dim } }, '没有待批准的唤醒。Agent 发起的交接或派任务会出现在这里。')
                : pending.map((item) => h(MessageRow, { key: item.id, item, color: groupColorOf(item.groupId), onApprove: approve, onReject: reject })),
            )
          : null,
        tab === 'groups'
          ? h('div', null,
              h(Section, { title: '协作组' },
                view && (view.groups || []).length === 0
                  ? h('div', { style: { fontSize: 12, color: C.dim, marginBottom: 10 } }, '还没有协作组。先创建组，再让会话互相交接或派任务。')
                  : null,
                (view ? view.groups || [] : []).map((group) => h(GroupCard, {
                  key: group.id, group, sessions, groups: view ? view.groups || [] : [], busy: busy,
                  onAssign: assign, onDelete: deleteGroup, onSetLead: setLead,
                  onAddMember: addMember, onRemoveMember: removeMember,
                })),
              ),
              h(Section, { title: '新建' }, h(CreateGroup, { sessions, groups: view ? view.groups || [] : [], busy, onCreate: createGroup })),
            )
          : null,
        tab === 'messages'
          ? h(Section, { title: '最近消息' },
              recent.length === 0
                ? h('div', { style: { fontSize: 12, color: C.dim } }, '还没有消息。')
                : recent.map((item) => h(MessageRow, { key: item.id, item, color: groupColorOf(item.groupId) })),
            )
          : null,
      ),
      h('div', { style: { padding: '8px 16px', borderTop: '1px solid ' + C.border, fontSize: 11, color: C.dim } },
        '仅本机同一 profile；每次唤醒都需要你批准；同一请求链最多 6 跳，同对会话 60 秒最多 5 条。'),
      ),
      )
    }

    // ---------------------------------------------------------------------
    // Client plugin
    // ---------------------------------------------------------------------
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          startCollabStore()
          return () => stopCollabStore()
        }, 'session-messenger: row state')

        ctx.effect(() => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'session-messenger',
          order: 20,
          label: () => '协作',
        }, Launcher)), 'session-messenger: sidebar button')

        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-messenger.drawer',
          order: 40,
        }, Drawer)), 'session-messenger: drawer')

        ctx.effect(() => ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
          name: 'sidebar.session.row.trailing',
          id: 'session-messenger.mark',
          order: 30,
        }, SessionRowMark)), 'session-messenger: row mark')

        ctx.effect(() => ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
          name: 'sidebar.session.row.hover',
          id: 'session-messenger.hover',
          order: 30,
        }, SessionRowHover)), 'session-messenger: row hover')
      },
    }
  },
})
