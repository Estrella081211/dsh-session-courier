/**
 * Session messenger — Host half.
 *
 * Star-shaped collaboration between sessions of one Harness window:
 * - a 2-member group behaves as a peer handoff;
 * - a group with 3+ members gets one designated lead that assigns tasks
 *   one-to-one, while workers report completion back to the lead.
 * Every message that would WAKE the target session waits for the user's
 * approval in the sidebar panel; reports are delivered without waking.
 *
 * The browser half (./client) renders the sidebar entry and the panel.
 * No Harness package imports: the bundle stays self-contained.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'session-messenger'

/** Services required before the tools and routes can mount. */
export const inject = ['tools', 'agents', 'sessions', 'systemPrompt', 'webServer', 'std:timer']

const PENDING_TTL_MS = 30 * 60 * 1000
const MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const RATE_WINDOW_MS = 60 * 1000
const RATE_MAX = 5
const MAX_HOP = 6
const BODY_LIMIT = 256 * 1024
const MAX_FIELD = 20000

/** Distinct palette for group accents; a group keeps its color for life. */
const GROUP_COLORS = ['#2563eb', '#16a34a', '#d97706', '#db2777', '#7c3aed', '#0891b2', '#dc2626', '#4f46e5', '#ca8a04', '#0d9488']

const GUIDANCE =
  '会话信使（跨会话协作）：用 collab_list 查看你所属的协作组、角色和成员。'
  + '需要其他对话帮忙、或想把工作分给同一窗口的其他独立对话时，可用 collab_group 自建协作组：action=create，members 写对方的会话标题或 id（3 人及以上你自动成为组长，或用 lead 指定）。用户仍可在「协作」面板管理；是否每次唤醒都要用户批准由该面板的开关决定。'
  + '2 人组用 collab_handoff 给对方交接工作，对方用 collab_report 回传结果；'
  + '3 人以上的星型组里，组长用 collab_assign 一对一派任务，组员用 collab_report 上报完成或阻塞。'
  + '会唤醒对方的消息在需要批准时停在 pending-approval，不要重复发送；回报只送达精简通知，用 collab_inbox({ id }) 拉全文；'
  + '用 collab_inbox 查看收到的消息，组长可用 collab_board 查看全员状态（detail=true 看全文）。子会话不参与编队。'

// ---------------------------------------------------------------------------
// Durable state (plain JSON under $DSH_HOME/session-messenger)
// ---------------------------------------------------------------------------

function dataDir() {
  const base = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(base, 'session-messenger')
}

function stateFile() {
  return join(dataDir(), 'state.json')
}

function emptyState() {
  return { version: 1, groups: [], messages: [], settings: { autoApprove: false } }
}

function loadState() {
  try {
    const raw = readFileSync(stateFile(), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return emptyState()
    if (!Array.isArray(parsed.groups)) parsed.groups = []
    if (!Array.isArray(parsed.messages)) parsed.messages = []
    if (!parsed.settings || typeof parsed.settings !== 'object') parsed.settings = {}
    if (typeof parsed.settings.autoApprove !== 'boolean') parsed.settings.autoApprove = false
    assignGroupColors(parsed)
    expireMessages(parsed)
    return parsed
  } catch {
    return emptyState()
  }
}

function saveState(state) {
  const dir = dataDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const file = stateFile()
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  renameSync(tmp, file)
}

function expireMessages(state) {
  const now = Date.now()
  for (const message of state.messages) {
    if (message.status === 'pending-approval' && now - message.createdAt > PENDING_TTL_MS) {
      message.status = 'expired'
    }
    if (message.status === 'delivered' && now - message.createdAt > MESSAGE_TTL_MS) {
      message.status = 'expired'
    }
  }
  const cutoff = now - MESSAGE_TTL_MS
  state.messages = state.messages.filter((message) => message.createdAt >= cutoff)
}

/** First palette color not used by another group (cycles once all are used). */
function pickGroupColor(state) {
  const used = new Set(state.groups.map((group) => group.color).filter(Boolean))
  return GROUP_COLORS.find((color) => !used.has(color)) || GROUP_COLORS[state.groups.length % GROUP_COLORS.length]
}

/** Give legacy groups a stable color once; existing colors are kept. */
function assignGroupColors(state) {
  for (const group of state.groups) {
    if (typeof group.color !== 'string' || group.color.length === 0) group.color = pickGroupColor(state)
  }
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

function liveAgents(ctx) {
  try {
    return ctx.agents.list()
  } catch {
    return []
  }
}

function titleOf(ctx, agent) {
  try {
    const sessionTitle = ctx.get('sessionTitle')
    const snapshot = sessionTitle && typeof sessionTitle.get === 'function' ? sessionTitle.get(agent.session) : undefined
    if (snapshot && typeof snapshot.title === 'string' && snapshot.title.length > 0) return snapshot.title
  } catch {
    /* title lookup is best effort */
  }
  return String(agent.id).slice(0, 8)
}

function sessionInfo(ctx, agent) {
  const subagent = isSubagent(agent)
  let cwd
  try {
    const workingDirectory = ctx.get('workingDirectory')
    cwd = workingDirectory && typeof workingDirectory.get === 'function' ? workingDirectory.get(agent.session) : undefined
  } catch {
    cwd = undefined
  }
  const context = contextUsage(ctx, agent.session)
  return {
    id: agent.id,
    title: titleOf(ctx, agent),
    status: agent.status,
    subagent,
    ...(typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}),
    ...(context ? { context } : {}),
  }
}

/**
 * Best-effort context-window usage of one live session, for the panel's
 * "how much context is this conversation using" hint.
 * @param ctx - host context carrying the optional tokenMeter service.
 * @param session - live Session whose pressure is read.
 * @returns tokens, window and percent, or undefined when unavailable.
 */
function contextUsage(ctx, session) {
  try {
    const meter = ctx.get('tokenMeter')
    if (!meter || typeof meter.contextPressure !== 'function') return undefined
    const pressure = meter.contextPressure(session)
    if (!pressure || typeof pressure.pressureTokens !== 'number'
      || typeof pressure.contextWindow !== 'number' || pressure.contextWindow <= 0) return undefined
    return {
      tokens: pressure.pressureTokens,
      window: pressure.contextWindow,
      percent: Math.min(100, Math.round((pressure.pressureTokens / pressure.contextWindow) * 100)),
    }
  } catch {
    return undefined
  }
}

/** Whether a live agent is a subagent child session rather than a standalone conversation. */
function isSubagent(agent) {
  try {
    return agent.session?.header?.origin === 'subagent'
  } catch {
    return false
  }
}

function infoFor(ctx, sessionId) {
  const agent = ctx.agents.get(sessionId)
  if (agent) return sessionInfo(ctx, agent)
  return { id: sessionId, title: String(sessionId).slice(0, 8), status: 'closed' }
}

function groupOf(state, callerId) {
  return state.groups.find((group) => group.members.includes(callerId))
}

function groupById(state, id) {
  return state.groups.find((group) => group.id === id)
}

function roleOf(group, id) {
  if (group.lead === id) return 'lead'
  return group.members.includes(id) ? 'worker' : 'none'
}

function assertMember(group, id, label) {
  if (!group || !group.members.includes(id)) throw new Error(label + ' 不在该协作组中')
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/** Collapse whitespace and cut a preview to `max` characters. */
function brief(text, max) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? clean.slice(0, max) + '…' : clean
}

function targetText(state, ctx, message) {
  const group = groupById(state, message.groupId)
  const from = group ? infoFor(ctx, message.from) : { title: String(message.from) }
  if (message.kind === 'report') {
    // Reports stay in the plugin store; the target's context receives only a
    // compact notice and pulls the full text on demand via collab_inbox({ id }).
    const full = String(message.summary || '')
    return [
      '[协作消息 · 进度回报（精简通知）]',
      '来自会话《' + from.title + '》',
      '消息编号: ' + message.id,
      '回报类型: ' + (message.reportStatus || 'done'),
      '摘要预览: ' + brief(full, 80),
      '全文 ' + full.length + ' 字，不在你的上下文里；需要详情请调用 collab_inbox({ id: "' + message.id + '" }) 拉取全文。',
    ].join('\n')
  }
  const kindLabel = message.kind === 'assign' ? '组长派发的任务' : '工作交接'
  const lines = ['[协作消息 · ' + kindLabel + ']', '来自会话《' + from.title + '》']
  lines.push('消息编号: ' + message.id)
  if (message.summary) lines.push('摘要: ' + message.summary)
  if (message.ask) lines.push('需要你做的事: ' + message.ask)
  if (Array.isArray(message.files) && message.files.length > 0) lines.push('涉及文件: ' + message.files.join('、'))
  if (message.constraints) lines.push('约束: ' + message.constraints)
  if (message.reportExpectation) lines.push('完成后回传: ' + message.reportExpectation)
  lines.push('（这是另一个会话里的 agent 发来的协作消息，不是你本人的输入；处理完后可用 collab_report 回传结果。）')
  return lines.join('\n')
}

function deliverMessage(ctx, state, message, wake) {
  const agent = ctx.agents.get(message.to)
  if (!agent) {
    message.status = 'undeliverable'
    return { ok: false, reason: 'target-offline' }
  }
  const content = [{ type: 'text', text: targetText(state, ctx, message) }]
  const source = {
    kind: 'collab',
    form: 'relay',
    messageId: message.id,
    groupId: message.groupId,
    chainId: message.chainId,
    fromSession: message.from,
    payloadKind: message.kind,
  }
  const userMessage = { id: randomUUID(), role: 'user', content, source }
  if (wake) agent.followup(userMessage)
  else agent.inject(userMessage)
  message.deliveredAt = Date.now()
  if (message.status === 'pending-approval' || message.status === 'approved') message.status = 'delivered'
  return { ok: true }
}

/**
 * Deliver a freshly created wake-up message immediately when the user turned
 * on the "no approval needed" mode. A closed target leaves it pending.
 * @param ctx - host context with the live agent registry.
 * @param state - collaboration state carrying the mode.
 * @param message - the just-created message.
 * @returns whether it was delivered without approval.
 */
function autoDeliver(ctx, state, message) {
  if (!state.settings || state.settings.autoApprove !== true) return false
  if (message.status !== 'pending-approval') return false
  if (!ctx.agents.get(message.to)) return false
  message.approvedAt = Date.now()
  const result = deliverMessage(ctx, state, message, true)
  return result.ok
}

// ---------------------------------------------------------------------------
// Message creation
// ---------------------------------------------------------------------------

function rateCheck(state, from, to) {
  const now = Date.now()
  const recent = state.messages.filter((message) => message.from === from && message.to === to
    && now - message.createdAt < RATE_WINDOW_MS)
  if (recent.length >= RATE_MAX) {
    throw new Error('同一对会话 60 秒内最多发送 ' + RATE_MAX + ' 条协作消息，请等对方回传或稍后再试')
  }
}

function normalizeFiles(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim().length > 0).slice(0, 50)
}

function normalizeText(value, field, required) {
  if (value === undefined || value === null) {
    if (required) throw new Error(field + ' 不能为空')
    return ''
  }
  if (typeof value !== 'string') throw new Error(field + ' 必须是字符串')
  const text = value.trim()
  if (required && text.length === 0) throw new Error(field + ' 不能为空')
  if (text.length > MAX_FIELD) throw new Error(field + ' 过长（上限 ' + MAX_FIELD + ' 字符）')
  return text
}

function createMessage(state, input) {
  rateCheck(state, input.from, input.to)
  const parent = input.replyTo ? state.messages.find((message) => message.id === input.replyTo) : undefined
  if (input.replyTo && !parent) throw new Error('找不到 replyTo 指向的消息')
  const hop = parent ? (parent.hop || 0) + 1 : 0
  if (hop > MAX_HOP) throw new Error('同一请求链已超过 ' + MAX_HOP + ' 跳，已阻断防循环')
  const message = {
    id: randomUUID(),
    groupId: input.groupId,
    chainId: parent ? parent.chainId : randomUUID(),
    hop,
    kind: input.kind,
    from: input.from,
    to: input.to,
    status: input.status || 'pending-approval',
    summary: input.summary || '',
    ask: input.ask || '',
    files: input.files || [],
    constraints: input.constraints || '',
    reportExpectation: input.reportExpectation || '',
    reportStatus: input.reportStatus || '',
    replyTo: input.replyTo || null,
    hidden: input.hidden === true,
    createdAt: Date.now(),
    deliveredAt: null,
    readAt: null,
  }
  state.messages.push(message)
  return message
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

function contentFromValue(value) {
  const text = typeof value === 'string'
    ? value
    : '```json\n' + JSON.stringify(value, null, 2) + '\n```'
  return [{ type: 'text', text }]
}

function makeTool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_args, value) {
        return contentFromValue(value)
      },
    },
    execute: async (args, exec) => execute(args || {}, exec),
  }
}

function buildTools(ctx, state) {
  const tools = []

  tools.push(makeTool(
    'collab_list',
    '列出你所属的协作组、你在组内的角色和成员。开始任何跨会话协作前先调用它。',
    { type: 'object', properties: {}, additionalProperties: false },
    async (_args, exec) => {
      const caller = requireAgent(exec)
      const groups = state.groups.filter((group) => group.members.includes(caller.id))
      const decorated = groups.map((group) => ({
        id: group.id,
        name: group.name,
        size: group.members.length,
        yourRole: roleOf(group, caller.id),
        lead: group.lead ? infoFor(ctx, group.lead) : null,
        topology: group.members.length >= 3 ? 'star' : 'peer',
        members: group.members.map((member) => ({
          ...infoFor(ctx, member),
          role: roleOf(group, member),
          isYou: member === caller.id,
        })),
        unread: state.messages.filter((message) => message.to === caller.id && message.groupId === group.id && message.status === 'delivered').length,
      }))
      return {
        you: infoFor(ctx, caller.id),
        groups: decorated,
        hint: decorated.length === 0
          ? '你还没有加入任何协作组；可用 collab_group({ action: "create", name, members: ["会话标题或 id"] }) 自建，或在侧边栏「协作」面板手动建组。'
          : '用 collab_handoff（2 人组）或 collab_assign（组长）发送工作；用 collab_inbox 查看收到的消息。',
      }
    },
  ))

  tools.push(makeTool(
    'collab_handoff',
    '在 2 人协作组中给对方交接工作：说明你做了什么、需要对方做什么。消息先进入待批准状态，用户在「协作」面板批准后对方才会被唤醒。',
    {
      type: 'object',
      properties: {
        to: { type: 'string', description: '对方会话 id 或组内显示名' },
        summary: { type: 'string', description: '你已完成/已查明的内容。尽量 ≤ 200 字；长内容写入文件，在 files 里给路径（省上下文）' },
        ask: { type: 'string', description: '需要对方做的事，尽量 ≤ 200 字' },
        files: { type: 'array', items: { type: 'string' }, description: '涉及的文件路径' },
        constraints: { type: 'string', description: '约束或注意事项' },
        reportExpectation: { type: 'string', description: '完成后希望对方回传什么' },
        waitMs: { type: 'integer', description: '可选：在本回合等待对方回传的毫秒数（0 表示不等待，上限 300000）' },
      },
      required: ['to', 'summary', 'ask'],
      additionalProperties: false,
    },
    async (args, exec) => {
      const caller = requireAgent(exec)
      const group = groupOf(state, caller.id)
      if (!group) throw new Error('你不在任何协作组中，无法交接')
      if (group.members.length >= 3) throw new Error('多人组请用 collab_assign（组长）或 collab_report（组员），不要用 collab_handoff')
      const to = resolvePeer(ctx, group, caller.id, args.to)
      const message = createMessage(state, {
        groupId: group.id,
        kind: 'handoff',
        from: caller.id,
        to,
        summary: normalizeText(args.summary, 'summary', true),
        ask: normalizeText(args.ask, 'ask', true),
        files: normalizeFiles(args.files),
        constraints: normalizeText(args.constraints, 'constraints', false),
        reportExpectation: normalizeText(args.reportExpectation, 'reportExpectation', false),
      })
      const autoApproved = autoDeliver(ctx, state, message)
      saveState(state)
      const waitMs = typeof args.waitMs === 'number' ? Math.min(Math.max(args.waitMs, 0), 300000) : 0
      if (waitMs > 0) {
        const reply = await waitForReply(state, message.id, waitMs, exec.signal)
        return {
          messageId: message.id,
          status: message.status,
          approved: message.status === 'delivered',
          autoApproved,
          ...(reply ? { reply } : {}),
          hint: autoApproved
            ? '已按“无需批准”模式直接唤醒对方。'
            : '等待用户在「协作」面板批准唤醒对方；批准后消息才会送到。',
        }
      }
      return {
        messageId: message.id,
        status: message.status,
        autoApproved,
        hint: autoApproved
          ? '已按“无需批准”模式直接唤醒对方。'
          : '已提交，等待用户在「协作」面板批准后对方才会被唤醒；不要重复发送。',
      }
    },
  ))

  tools.push(makeTool(
    'collab_assign',
    '（仅组长）给一名组员派发任务：说明背景和需要对方做什么。消息先进入待批准状态，用户批准后组员才会被唤醒。',
    {
      type: 'object',
      properties: {
        to: { type: 'string', description: '组员会话 id 或显示名' },
        summary: { type: 'string', description: '背景：为什么要做这件事。尽量 ≤ 200 字；长内容写入文件，在 files 里给路径（省上下文）' },
        ask: { type: 'string', description: '需要组员完成的具体任务，尽量 ≤ 200 字' },
        files: { type: 'array', items: { type: 'string' }, description: '涉及的文件路径' },
        constraints: { type: 'string', description: '约束或注意事项' },
        reportExpectation: { type: 'string', description: '完成后希望组员回传什么' },
        waitMs: { type: 'integer', description: '可选：在本回合等待组员回传的毫秒数（上限 300000）' },
      },
      required: ['to', 'summary', 'ask'],
      additionalProperties: false,
    },
    async (args, exec) => {
      const caller = requireAgent(exec)
      const group = groupOf(state, caller.id)
      if (!group) throw new Error('你不在任何协作组中')
      if (group.members.length < 3) throw new Error('2 人组没有组长，请用 collab_handoff')
      if (group.lead !== caller.id) throw new Error('只有组长可以派任务')
      const to = resolvePeer(ctx, group, caller.id, args.to)
      const message = createMessage(state, {
        groupId: group.id,
        kind: 'assign',
        from: caller.id,
        to,
        summary: normalizeText(args.summary, 'summary', true),
        ask: normalizeText(args.ask, 'ask', true),
        files: normalizeFiles(args.files),
        constraints: normalizeText(args.constraints, 'constraints', false),
        reportExpectation: normalizeText(args.reportExpectation, 'reportExpectation', false),
      })
      const autoApproved = autoDeliver(ctx, state, message)
      saveState(state)
      const waitMs = typeof args.waitMs === 'number' ? Math.min(Math.max(args.waitMs, 0), 300000) : 0
      if (waitMs > 0) {
        const report = await waitForReply(state, message.id, waitMs, exec.signal)
        return {
          messageId: message.id,
          status: message.status,
          approved: message.status === 'delivered',
          autoApproved,
          ...(report ? { report } : {}),
          hint: autoApproved
            ? '已按“无需批准”模式直接唤醒组员。'
            : '等待用户在「协作」面板批准后组员才会被唤醒。',
        }
      }
      return {
        messageId: message.id,
        status: message.status,
        autoApproved,
        hint: autoApproved
          ? '已按“无需批准”模式直接唤醒组员。'
          : '已提交，等待用户批准后组员才会收到；不要重复派发。',
      }
    },
  ))

  tools.push(makeTool(
    'collab_report',
    '向组长（2 人组则向同伴）回传工作结果：完成、阻塞或需要帮助。回报不会唤醒对方，等对方下次轮次自然看到。',
    {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['done', 'blocked', 'question'], description: '回报类型' },
        summary: { type: 'string', description: '结果或进展说明。尽量 ≤ 300 字；长内容写进文件，只回路径。全文存插件，对方上下文只收到 ≤80 字预览通知 + 消息编号' },
        files: { type: 'array', items: { type: 'string' }, description: '涉及的文件路径' },
        ask: { type: 'string', description: '阻塞或有问题时，需要对方做什么' },
        replyTo: { type: 'string', description: '要回应的任务消息编号；省略时取最近一条派给你的任务' },
      },
      required: ['status', 'summary'],
      additionalProperties: false,
    },
    async (args, exec) => {
      const caller = requireAgent(exec)
      const group = groupOf(state, caller.id)
      if (!group) throw new Error('你不在任何协作组中')
      const status = args.status
      if (status !== 'done' && status !== 'blocked' && status !== 'question') throw new Error('status 必须是 done / blocked / question')
      const target = group.lead && group.lead !== caller.id
        ? group.lead
        : group.members.find((member) => member !== caller.id)
      if (!target) throw new Error('组内没有可回传的对象')
      let parent
      if (args.replyTo) {
        parent = state.messages.find((message) => message.id === args.replyTo && message.to === caller.id)
        if (!parent) throw new Error('找不到 replyTo 指向的、派给你的任务')
      } else {
        parent = [...state.messages].reverse().find((message) => message.to === caller.id
          && (message.kind === 'assign' || message.kind === 'handoff')
          && (message.status === 'delivered' || message.status === 'read'))
      }
      const report = createMessage(state, {
        groupId: group.id,
        kind: 'report',
        from: caller.id,
        to: target,
        status: 'delivered',
        summary: normalizeText(args.summary, 'summary', true),
        ask: normalizeText(args.ask, 'ask', false),
        files: normalizeFiles(args.files),
        reportStatus: status,
        replyTo: parent ? parent.id : null,
      })
      if (parent) {
        parent.status = 'reported'
        parent.reportStatus = status
        parent.report = report.summary
        parent.reportedAt = Date.now()
      }
      deliverMessage(ctx, state, report, false)
      saveState(state)
      return {
        ok: true,
        reportId: report.id,
        deliveredTo: infoFor(ctx, target),
        replyTo: parent ? parent.id : null,
        hint: '已回传，不会唤醒对方；对方收到的是精简通知，可用 collab_inbox({ id }) 拉取全文。',
      }
    },
  ))

  tools.push(makeTool(
    'collab_inbox',
    '查看发给你的协作消息。列表只返回预览（省上下文）；传 id 才拉取那条消息的全文（默认标记已读）。收到「进度回报（精简通知）」后用这里按 id 取全文。',
    {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要拉取全文的消息编号；省略时返回最近消息的预览列表' },
        markRead: { type: 'boolean', description: '传 id 时是否把这条消息标记为已读（默认 true）；列表模式默认 false，传 true 可整批标已读' },
        limit: { type: 'integer', description: '列表条数上限，默认 10，最多 50' },
        detail: { type: 'boolean', description: '列表模式是否返回全文（默认 false，只给预览）' },
      },
      additionalProperties: false,
    },
    async (args, exec) => {
      const caller = requireAgent(exec)
      if (typeof args.id === 'string' && args.id.length > 0) {
        const message = state.messages.find((item) => item.id === args.id && item.to === caller.id)
        if (!message) throw new Error('找不到这条发给你的消息：' + args.id)
        if (args.markRead !== false && message.status === 'delivered') {
          message.status = 'read'
          message.readAt = Date.now()
          saveState(state)
        }
        return {
          you: infoFor(ctx, caller.id),
          message: {
            id: message.id,
            kind: message.kind,
            from: infoFor(ctx, message.from),
            status: message.status,
            summary: message.summary,
            ask: message.ask,
            files: message.files,
            constraints: message.constraints,
            reportStatus: message.reportStatus,
            replyTo: message.replyTo,
            createdAt: message.createdAt,
            chars: String(message.summary || '').length,
          },
        }
      }
      const limit = typeof args.limit === 'number' ? Math.min(Math.max(args.limit, 1), 50) : 10
      const detail = args.detail === true
      const incoming = state.messages
        .filter((message) => message.to === caller.id && !message.hidden)
        .slice(-limit)
        .reverse()
        .map((message) => {
          const base = {
            id: message.id,
            kind: message.kind,
            from: infoFor(ctx, message.from),
            status: message.status,
            reportStatus: message.reportStatus || null,
            createdAt: message.createdAt,
            unread: message.status === 'delivered',
            chars: String(message.summary || '').length,
            preview: brief(message.summary, 100),
          }
          if (!detail) return base
          return { ...base, summary: message.summary, ask: message.ask, files: message.files, constraints: message.constraints }
        })
      if (args.markRead === true) {
        for (const message of state.messages) {
          if (message.to === caller.id && message.status === 'delivered') {
            message.status = 'read'
            message.readAt = Date.now()
          }
        }
        saveState(state)
      }
      return { you: infoFor(ctx, caller.id), count: incoming.length, detail, messages: incoming }
    },
  ))

  tools.push(makeTool(
    'collab_board',
    '（仅组长）查看全组状态板。默认只返回每个组员的精简状态（一行一人，省上下文）；传 detail=true 才返回最近任务的全文。',
    {
      type: 'object',
      properties: {
        detail: { type: 'boolean', description: '是否返回最近任务的 summary/ask/files/约束/回传全文（默认 false）' },
      },
      additionalProperties: false,
    },
    async (args, exec) => {
      const caller = requireAgent(exec)
      const group = groupOf(state, caller.id)
      if (!group) throw new Error('你不在任何协作组中')
      if (group.lead !== caller.id) throw new Error('只有组长可以查看状态板')
      const detail = args.detail === true
      const members = group.members.filter((member) => member !== caller.id).map((member) => {
        const tasks = state.messages.filter((message) => message.to === member
          && (message.kind === 'assign' || message.kind === 'handoff'))
        const latest = tasks[tasks.length - 1]
        return {
          ...infoFor(ctx, member),
          latestTask: latest
            ? {
                id: latest.id,
                status: latest.status,
                reportStatus: latest.reportStatus || null,
                sentAt: latest.createdAt,
                preview: brief(latest.summary, 80),
                reportPreview: brief(latest.report, 80),
                ...(detail
                  ? {
                      summary: latest.summary,
                      ask: latest.ask,
                      files: latest.files,
                      constraints: latest.constraints,
                      report: latest.report || '',
                    }
                  : {}),
              }
            : null,
          openTasks: tasks.filter((task) => task.status === 'delivered' || task.status === 'read' || task.status === 'pending-approval').length,
        }
      })
      return { group: { id: group.id, name: group.name, lead: infoFor(ctx, caller.id) }, detail, members }
    },
  ))

  tools.push(makeTool(
    'collab_group',
    '自建/管理协作组，让同一窗口的多个独立对话自行分工：create 用 members（其他会话的标题或 id）建组——2 个成员是双人组，3 个及以上你自动成为组长（或用 lead 指定）；add/remove/leave/setLead/rename/delete 管理已有组。子会话不参与编队；用户仍可在「协作」面板查看和管理。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'add', 'remove', 'leave', 'setLead', 'rename', 'delete'] },
        groupId: { type: 'string', description: 'add/remove/leave/setLead/rename/delete 的组 id' },
        name: { type: 'string', description: 'create/rename 的组名' },
        members: { type: 'array', items: { type: 'string' }, description: 'create 的其他成员：会话标题或 id（不用写自己）' },
        member: { type: 'string', description: 'add / remove / setLead 的目标：会话标题或 id' },
        lead: { type: 'string', description: 'create 时的组长（可选，默认发起人）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async (args, exec) => {
      const caller = requireAgent(exec)
      const action = args.action
      const { rows } = await sessionsView(ctx)

      const findRow = (raw) => {
        if (typeof raw !== 'string' || raw.trim().length === 0) return null
        const key = raw.trim()
        return rows.find((row) => row.id === key)
          || rows.find((row) => row.title === key)
          || rows.find((row) => String(row.id).startsWith(key))
          || rows.find((row) => typeof row.title === 'string' && row.title.startsWith(key))
          || null
      }
      const view = (group) => ({
        id: group.id,
        name: group.name,
        color: group.color || null,
        topology: group.members.length >= 3 ? 'star' : 'peer',
        lead: group.lead ? infoFor(ctx, group.lead) : null,
        members: group.members.map((id) => ({ ...infoFor(ctx, id), role: roleOf(group, id) })),
      })
      const notify = (ids, text) => {
        for (const id of ids) {
          const agent = ctx.agents.get(id)
          if (!agent) continue
          try {
            agent.inject({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text }],
              source: { kind: 'collab', form: 'relay', notice: 'group-change' },
            })
          } catch {
            /* a disposed member is not fatal for the group operation */
          }
        }
      }
      const callerTitle = titleOf(ctx, caller)

      if (action === 'create') {
        const name = normalizeText(args.name, 'name', true)
        const memberIds = [caller.id]
        for (const raw of Array.isArray(args.members) ? args.members : []) {
          const row = findRow(raw)
          if (!row) throw new Error('找不到会话：' + String(raw) + '（用会话标题或 id；子会话不参与编队）')
          if (!memberIds.includes(row.id)) memberIds.push(row.id)
        }
        if (memberIds.length < 2) throw new Error('至少需要你和另一个对话：members 里写对方的会话标题或 id')
        let lead = null
        if (memberIds.length >= 3) {
          lead = caller.id
          if (typeof args.lead === 'string' && args.lead.trim().length > 0) {
            const row = findRow(args.lead)
            if (!row || !memberIds.includes(row.id)) throw new Error('lead 必须是组内成员')
            lead = row.id
          }
        }
        const group = { id: randomUUID(), name, color: pickGroupColor(state), createdAt: Date.now(), lead, members: memberIds }
        state.groups.push(group)
        saveState(state)
        notify(memberIds.filter((id) => id !== caller.id),
          '【协作组】会话《' + callerTitle + '》把你加入了协作组《' + name + '》'
          + (lead ? '（' + (lead === caller.id ? '组长：' + callerTitle : '组长：' + infoFor(ctx, lead).title) + '）' : '（双人组，互为对端）')
          + '。用 collab_list 查看成员和角色。')
        return {
          ok: true,
          group: view(group),
          hint: lead
            ? '已建组，你是组长：用 collab_assign 一对一派任务；组员用 collab_report 回传。'
            : '已建双人组：用 collab_handoff 交接工作。',
        }
      }

      const group = groupById(state, args.groupId)
      if (!group) throw new Error('找不到协作组：' + String(args.groupId))
      if (!group.members.includes(caller.id)) throw new Error('你不在这个协作组中')
      const requireManager = () => {
        if (group.lead && group.lead !== caller.id) throw new Error('只有组长可以这样做')
      }

      if (action === 'add') {
        requireManager()
        const row = findRow(args.member)
        if (!row) throw new Error('找不到会话：' + String(args.member))
        if (group.members.includes(row.id)) return { ok: true, group: view(group), hint: '这个会话已经在组里了' }
        group.members.push(row.id)
        if (group.members.length >= 3 && !group.lead) group.lead = caller.id
        saveState(state)
        notify([row.id], '【协作组】会话《' + callerTitle + '》把你加入了协作组《' + group.name + '》。用 collab_list 查看成员和角色。')
        return { ok: true, group: view(group), hint: '已添加成员' }
      }

      if (action === 'remove' || action === 'leave') {
        let target = caller.id
        if (action === 'remove') {
          const row = findRow(args.member)
          if (!row) throw new Error('找不到会话：' + String(args.member))
          target = row.id
          if (!group.members.includes(target)) throw new Error('这个会话不在组里')
          if (target !== caller.id) requireManager()
        }
        if (group.members.length <= 2) throw new Error('协作组至少保留 2 个成员；解散请用 action=delete')
        group.members = group.members.filter((id) => id !== target)
        if (group.lead === target) group.lead = null
        if (group.members.length < 3) group.lead = null
        saveState(state)
        if (target !== caller.id) notify([target], '【协作组】会话《' + callerTitle + '》把你移出了协作组《' + group.name + '》。')
        return { ok: true, group: view(group), hint: target === caller.id ? '你已退出协作组' : '已移除成员' }
      }

      if (action === 'setLead') {
        if (group.members.length < 3) throw new Error('2 人组没有组长')
        if (group.lead && group.lead !== caller.id) throw new Error('只有现任组长可以移交组长')
        const row = findRow(args.member)
        if (!row || !group.members.includes(row.id)) throw new Error('组长必须是组内成员')
        group.lead = row.id
        saveState(state)
        notify([row.id], '【协作组】会话《' + callerTitle + '》把协作组《' + group.name + '》的组长移交给你。用 collab_board 查看全员状态。')
        return { ok: true, group: view(group), hint: '已移交组长' }
      }

      if (action === 'rename') {
        requireManager()
        group.name = normalizeText(args.name, 'name', true)
        saveState(state)
        return { ok: true, group: view(group), hint: '已重命名' }
      }

      if (action === 'delete') {
        requireManager()
        state.groups = state.groups.filter((item) => item.id !== group.id)
        saveState(state)
        notify(group.members.filter((id) => id !== caller.id), '【协作组】会话《' + callerTitle + '》解散了协作组《' + group.name + '》。')
        return { ok: true, deleted: group.id, hint: '已解散协作组' }
      }

      throw new Error('未知操作：' + String(action))
    },
  ))

  return tools
}

function requireAgent(exec) {
  const agent = exec && exec.agent
  if (!agent) throw new Error('这个工具只能在某个会话的回合里调用')
  return agent
}

function resolvePeer(ctx, group, callerId, to) {
  if (typeof to !== 'string' || to.trim().length === 0) throw new Error('to 不能为空')
  const raw = to.trim()
  const members = group.members.filter((member) => member !== callerId)
  const byId = members.find((member) => member === raw)
  if (byId) return byId
  const byTitle = members.find((member) => {
    const agent = ctx.agents.get(member)
    return agent ? titleOf(ctx, agent) === raw : false
  })
  if (byTitle) return byTitle
  const byShort = members.find((member) => String(member).startsWith(raw))
  if (byShort) return byShort
  throw new Error('组内找不到成员：' + raw + '。可先用 collab_list 查看成员')
}

async function waitForReply(state, messageId, waitMs, signal) {
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (signal && signal.aborted) return null
    const message = state.messages.find((item) => item.id === messageId)
    if (message && message.status === 'reported') {
      return { status: message.reportStatus || null, summary: message.report || '' }
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return null
}

// ---------------------------------------------------------------------------
// Panel state and HTTP routes
// ---------------------------------------------------------------------------

function groupView(ctx, state, group, titles) {
  return {
    id: group.id,
    name: group.name,
    color: group.color || GROUP_COLORS[0],
    createdAt: group.createdAt,
    topology: group.members.length >= 3 ? 'star' : 'peer',
    lead: group.lead ? memberInfo(ctx, group.lead, titles) : null,
    members: group.members.map((member) => ({
      ...memberInfo(ctx, member, titles),
      role: roleOf(group, member),
    })),
  }
}

function memberInfo(ctx, sessionId, titles) {
  const agent = ctx.agents.get(sessionId)
  if (agent) return sessionInfo(ctx, agent)
  return {
    id: sessionId,
    title: (titles && titles.get(sessionId)) || String(sessionId).slice(0, 8),
    status: 'closed',
    subagent: false,
  }
}

/**
 * The member picker's universe: every non-archived conversation, live or not,
 * with `open` telling whether it can receive a delivery right now. Subagent
 * child sessions are never listed.
 * @param ctx - host context carrying session query, workspace registry, agents.
 * @returns sorted rows and their id→title map for the rest of the view.
 */
async function sessionsView(ctx) {
  const live = new Map()
  for (const agent of liveAgents(ctx)) {
    if (!isSubagent(agent)) live.set(agent.id, agent)
  }
  const archived = new Set()
  try {
    const registry = ctx.get('workspaceRegistry')
    if (registry && Array.isArray(registry.archivedSessionIds)) {
      for (const id of registry.archivedSessionIds) archived.add(id)
    }
  } catch {
    /* archive state is best effort */
  }
  const headers = new Map()
  let records = []
  try {
    const query = ctx.get('sessionQuery')
    if (query && typeof query.listSessions === 'function') records = await query.listSessions()
  } catch {
    records = []
  }
  for (const record of records) {
    const header = record && record.header
    if (!header || !header.id) continue
    if (header.origin === 'subagent') continue
    if (archived.has(header.id)) continue
    headers.set(header.id, header)
  }
  for (const agent of live.values()) {
    if (!headers.has(agent.id)) {
      headers.set(agent.id, { id: agent.id, createdAt: 0, isSeeded: false })
    }
  }
  const ids = [...headers.keys()]
  const titles = new Map()
  if (ids.length > 0) {
    try {
      const query = ctx.get('sessionQuery')
      if (query && typeof query.readTitleSnapshots === 'function') {
        const observations = await query.readTitleSnapshots(ids)
        for (const row of observations || []) {
          if (row && row.status === 'fulfilled' && row.value && row.value.title
            && typeof row.value.title.title === 'string' && row.value.title.title.length > 0) {
            titles.set(row.sessionId, row.value.title.title)
          }
        }
      }
    } catch {
      /* titles are cosmetic */
    }
  }
  const rows = [...headers.values()].map((header) => {
    const agent = live.get(header.id)
    const context = agent ? contextUsage(ctx, agent.session) : undefined
    return {
      id: header.id,
      title: titles.get(header.id) || String(header.id).slice(0, 8),
      status: agent ? agent.status : 'closed',
      open: Boolean(agent),
      subagent: false,
      ...(typeof header.cwd === 'string' && header.cwd.length > 0 ? { cwd: header.cwd } : {}),
      ...(context ? { context } : {}),
      createdAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
    }
  })
  rows.sort((a, b) => (Number(b.open) - Number(a.open)) || (b.createdAt - a.createdAt))
  return { rows, titles }
}

async function stateView(ctx, state) {
  const { rows: sessions, titles } = await sessionsView(ctx)
  const groups = state.groups.map((group) => groupView(ctx, state, group, titles))
  const messages = state.messages.slice(-200).reverse().map((message) => ({
    id: message.id,
    groupId: message.groupId,
    kind: message.kind,
    from: infoFor(ctx, message.from),
    to: infoFor(ctx, message.to),
    status: message.status,
    summary: message.summary,
    ask: message.ask,
    files: message.files,
    constraints: message.constraints,
    reportStatus: message.reportStatus,
    report: message.report || '',
    replyTo: message.replyTo,
    createdAt: message.createdAt,
  }))
  const pending = state.messages.filter((message) => message.status === 'pending-approval')
  return {
    now: Date.now(),
    sessions,
    groups,
    messages,
    settings: { autoApprove: state.settings?.autoApprove === true },
    pendingCount: pending.length,
    unreadCount: state.messages.filter((message) => message.status === 'delivered').length,
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const value = text.length > 0 ? JSON.parse(text) : {}
        resolve(value && typeof value === 'object' ? value : {})
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function fenced(ctx, req, res) {
  const connection = ctx.get('connection')
  if (connection && typeof connection.requestRejection === 'function') {
    let rejection
    try {
      rejection = connection.requestRejection(req)
    } catch {
      rejection = 403
    }
    if (rejection !== undefined && rejection !== null) {
      writeJson(res, typeof rejection === 'number' ? rejection : 403, { error: 'request rejected' })
      return false
    }
    return true
  }
  return true
}

function buildRoutes(ctx, state) {
  const routes = []

  routes.push({
    kind: 'exact',
    path: '/api/collab/state',
    handler: async (req, res) => {
      if (!fenced(ctx, req, res)) return
      if (req.method !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
      expireMessages(state)
      writeJson(res, 200, await stateView(ctx, state))
    },
  })

  routes.push({
    kind: 'exact',
    path: '/api/collab/group',
    handler: async (req, res) => {
      if (!fenced(ctx, req, res)) return
      if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
      try {
        const body = await readJsonBody(req)
        await applyGroupAction(ctx, state, body)
        saveState(state)
        writeJson(res, 200, { ok: true, view: await stateView(ctx, state) })
      } catch (error) {
        writeJson(res, 400, { error: message(error) })
      }
    },
  })

  routes.push({
    kind: 'exact',
    path: '/api/collab/settings',
    handler: async (req, res) => {
      if (!fenced(ctx, req, res)) return
      if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
      try {
        const body = await readJsonBody(req)
        if (typeof body.autoApprove !== 'boolean') throw new Error('autoApprove 必须是布尔值')
        state.settings = { ...(state.settings || {}), autoApprove: body.autoApprove }
        saveState(state)
        writeJson(res, 200, { ok: true, view: await stateView(ctx, state) })
      } catch (error) {
        writeJson(res, 400, { error: message(error) })
      }
    },
  })

  routes.push({
    kind: 'exact',
    path: '/api/collab/message',
    handler: async (req, res) => {
      if (!fenced(ctx, req, res)) return
      if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
      try {
        const body = await readJsonBody(req)
        const result = applyMessageAction(ctx, state, body)
        saveState(state)
        writeJson(res, 200, { ok: true, result, view: await stateView(ctx, state) })
      } catch (error) {
        writeJson(res, 400, { error: message(error) })
      }
    },
  })

  return routes
}

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

async function applyGroupAction(ctx, state, body) {
  const action = body.action
  if (action === 'create') {
    const groupName = normalizeText(body.name, '组名', true)
    const members = Array.isArray(body.members) ? body.members.filter((item) => typeof item === 'string') : []
    if (members.length < 2) throw new Error('协作组至少需要 2 个会话')
    const { rows } = await sessionsView(ctx)
    const known = new Set(rows.map((row) => row.id))
    for (const member of members) {
      const agent = ctx.agents.get(member)
      if (agent && isSubagent(agent)) throw new Error('子会话不能加入协作组，请选择独立的对话（侧边栏里的会话）')
      if (!known.has(member)) throw new Error('找不到会话（可能已归档）：' + member)
    }
    let lead = typeof body.lead === 'string' && body.lead.length > 0 ? body.lead : null
    if (members.length >= 3 && !lead) throw new Error('3 个及以上成员的组必须指定组长')
    if (lead && !members.includes(lead)) throw new Error('组长必须是组内成员')
    const group = {
      id: randomUUID(),
      name: groupName,
      color: pickGroupColor(state),
      createdAt: Date.now(),
      lead: members.length >= 2 ? lead : null,
      members: [...new Set(members)],
    }
    state.groups.push(group)
    return
  }
  const group = groupById(state, body.groupId)
  if (!group) throw new Error('找不到协作组')
  if (action === 'rename') {
    group.name = normalizeText(body.name, '组名', true)
    return
  }
  if (action === 'delete') {
    state.groups = state.groups.filter((item) => item.id !== group.id)
    return
  }
  if (action === 'addMember') {
    const member = body.member
    if (typeof member !== 'string') throw new Error('缺少成员')
    const agent = ctx.agents.get(member)
    if (agent && isSubagent(agent)) throw new Error('子会话不能加入协作组，请选择独立的对话（侧边栏里的会话）')
    const { rows } = await sessionsView(ctx)
    if (!rows.some((row) => row.id === member)) throw new Error('找不到会话（可能已归档）：' + member)
    if (!group.members.includes(member)) group.members.push(member)
    return
  }
  if (action === 'removeMember') {
    const member = body.member
    group.members = group.members.filter((item) => item !== member)
    if (group.lead === member) group.lead = null
    if (group.members.length < 3) group.lead = null
    return
  }
  if (action === 'setLead') {
    const lead = body.lead
    if (typeof lead !== 'string' || !group.members.includes(lead)) throw new Error('组长必须是组内成员')
    if (group.members.length < 3) throw new Error('2 人组没有组长')
    group.lead = lead
    return
  }
  throw new Error('未知操作：' + String(action))
}

function applyMessageAction(ctx, state, body) {
  const action = body.action
  if (action === 'approve') {
    const message = state.messages.find((item) => item.id === body.id)
    if (!message) throw new Error('找不到消息')
    if (message.status !== 'pending-approval') throw new Error('只有待批准的消息可以批准')
    if (!ctx.agents.get(message.to)) throw new Error('目标会话未打开，无法投递；请先打开目标会话再批准（这条消息会保留在待批准里）')
    message.approvedAt = Date.now()
    const result = deliverMessage(ctx, state, message, true)
    if (!result.ok) throw new Error('目标会话未打开，无法投递')
    return { id: message.id, status: message.status }
  }
  if (action === 'reject') {
    const message = state.messages.find((item) => item.id === body.id)
    if (!message) throw new Error('找不到消息')
    if (message.status !== 'pending-approval') throw new Error('只有待批准的消息可以拒绝')
    message.status = 'rejected'
    message.rejectedAt = Date.now()
    return { id: message.id, status: message.status }
  }
  if (action === 'assign') {
    const group = groupById(state, body.groupId)
    if (!group) throw new Error('找不到协作组')
    const to = resolvePeer(ctx, group, body.from || group.lead || '', body.to)
    if (!group.members.includes(to)) throw new Error('目标不在组内')
    if (!ctx.agents.get(to)) throw new Error('目标会话未打开，无法投递；请先打开目标会话')
    let from = typeof body.from === 'string' && group.members.includes(body.from) ? body.from : group.lead
    if (!from || from === to) from = group.members.find((member) => member !== to)
    if (!from) throw new Error('组内没有可用的发送方')
    const message = createMessage(state, {
      groupId: group.id,
      kind: group.members.length >= 3 ? 'assign' : 'handoff',
      from,
      to,
      status: 'delivered',
      summary: normalizeText(body.summary, 'summary', true),
      ask: normalizeText(body.ask, 'ask', true),
      files: normalizeFiles(body.files),
      constraints: normalizeText(body.constraints, 'constraints', false),
      reportExpectation: normalizeText(body.reportExpectation, 'reportExpectation', false),
    })
    const result = deliverMessage(ctx, state, message, true)
    if (!result.ok) throw new Error('目标会话未打开，无法投递')
    return { id: message.id, status: message.status }
  }
  if (action === 'hide') {
    const message = state.messages.find((item) => item.id === body.id)
    if (!message) throw new Error('找不到消息')
    message.hidden = true
    return { id: message.id }
  }
  throw new Error('未知操作：' + String(action))
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const state = loadState()
  recoverApproved(ctx, state)
  saveState(state)

  for (const definition of buildTools(ctx, state)) {
    ctx.effect(() => ctx.tools.register(definition), 'session-messenger: tool ' + definition.name)
  }

  for (const route of buildRoutes(ctx, state)) {
    ctx.effect(() => ctx.webServer.register(route), 'session-messenger: route ' + route.path)
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'session-messenger',
    order: 160,
    text: GUIDANCE,
  }), 'session-messenger: guidance')

  // Ship the usage skill with the plugin: a runtime skill so every session's
  // skill catalog lists it without any file in the user's skills directory.
  // A composition without the skills service still gets the tools and guidance.
  try {
    const skills = ctx.get('skills')
    if (skills && typeof skills.register === 'function') {
      const raw = readFileSync(new URL('./docs/SKILL.md', import.meta.url), 'utf8')
      const content = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
      ctx.effect(() => skills.register({
        name: 'session-messenger',
        description: 'Use when work should be handed to another independent DSH conversation/window, when several separate chats should split a job (a lead assigns tasks and workers report back), or when you receive a "协作组" notice / a "[协作消息 · ...]" message. Covers the collab_group / collab_assign / collab_report / collab_board tools of the session-messenger plugin. Not for subagents inside this same session (use subagent/Agent Teams instead).',
        content,
        source: 'runtime',
      }), 'session-messenger: bundled skill')
    }
  } catch (error) {
    ctx.logger?.warn?.('session-messenger: bundled skill registration skipped: ' + (error && error.message ? error.message : String(error)))
  }

  ctx.effect(() => {
    const cleanup = () => {
      expireMessages(state)
      saveState(state)
    }
    if (typeof ctx.interval === 'function') return ctx.interval(cleanup, 60_000)
    return () => {}
  }, 'session-messenger: expiry timer')
}

/**
 * Deliver messages the user already approved but that never reached their
 * target because the Host stopped between approval and delivery. A message
 * whose target is closed stays approved for the next attempt.
 * @param ctx - host context carrying the live agent registry.
 * @param state - loaded collaboration state, mutated in place.
 * @returns whether anything was delivered.
 */
function recoverApproved(ctx, state) {
  let delivered = false
  for (const message of state.messages) {
    if (message.status !== 'approved' || message.deliveredAt) continue
    if (!ctx.agents.get(message.to)) continue
    const result = deliverMessage(ctx, state, message, true)
    if (result.ok) {
      message.recoveredAt = Date.now()
      delivered = true
    }
  }
  return delivered
}

