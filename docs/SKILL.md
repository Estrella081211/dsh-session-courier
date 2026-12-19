---
name: session-messenger
description: Use when work should be handed to another independent DSH conversation/window, when several separate chats should split a job (a lead assigns tasks and workers report back), or when you receive a "协作组" notice / a "[协作消息 · ...]" message. Covers the collab_group / collab_assign / collab_report / collab_board tools of the session-messenger plugin. Not for subagents inside this same session (use subagent/Agent Teams instead).
---

# 会话信使（跨会话协作）

同一窗口里多个**独立对话**之间的星型协作：一个组长派任务，组员做完回报。插件已在所有会话里注册了 `collab_*` 工具；本 skill 讲什么时候、怎么用。

## 先分清场合

| 情况 | 用什么 |
|---|---|
| 当前会话里能拆的并行子任务、调研、写代码 | `subagent` / `subagent_fork` / Agent Teams —— **不要**用本插件 |
| 工作对象是**另一个独立的对话/窗口**（另一个项目、另一个长期会话、用户说「交给 XX 对话」） | 本插件 |
| 收到 `[协作消息 · 组长派发的任务]`、`[协作消息 · 进度回报（精简通知）]` 或「会话 X 把你加入了协作组《...》」 | 你就在组里了，按下面做 |

**不要**邀请子会话（subagent）——它们不属于编队范围。不要为了「显得在协作」而建组；有具体的事要交给别的对话时才建。

## 第一步：看自己在不在组里

调用 `collab_list`（无参数）。返回 `groups` + `yourRole`（`lead` / `worker`）+ 成员 `id`、`title`、`status`、`unread`。
成员标题就是左侧会话列表里显示的名字，可直接当 `to` / `members` 的地址；session id 也行。

## 第二步：不在组里 → 自建一个（`collab_group`）

```
collab_group({ action: "create", name: "发布准备", members: ["目标会话的标题或 id", ...] })
```

- 自动包含你自己。**2 个成员**（你 + 1 个其他对话）= 双人组，无组长。
- **3 个及以上** → 你自动成为组长；想换人可用 `lead` 指定。
- 被加入的会话会收到一条「协作组」通知（不唤醒）。
- 管理已有组（需要 `groupId`）：`add` / `remove` / `leave` / `setLead` / `rename` / `delete`。
  - 组长可以加/移成员、移交组长、重命名、解散；组员只能 `leave` 自己。
  - 少于 2 人的组不能留；解散用 `delete`。

## 第三步：派活 / 交接

- **组长**：`collab_assign({ to, summary, ask, files?, constraints?, reportExpectation?, waitMs? })` — 一对一。
- **双人组**：`collab_handoff({ to, summary, ask, ... })` — 互为对端。
- 字段就写「背景 + 要做什么」，**尽量 ≤200 字**；长资料写进文件，用 `files` 给路径。不要贴大段代码和日志。
- 发完看返回的 `status`：
  - `pending-approval` → 等用户在左下角「协作」面板批准，**不要重复发**。
  - `delivered` → 已直接唤醒对方（用户开了「无需批准直接传达」）。
- 可选 `waitMs`（≤300000）在这个回合里等回传；也可以不等，之后用 `collab_inbox` / `collab_board` 看。

## 第四步：组员回传

```
collab_report({ status: "done" | "blocked" | "question", summary: "结论，尽量 ≤300 字", files: [...], ask?, replyTo? })
```

- 自动回给组长（双人组回给同伴）；**不会唤醒**对方。
- `replyTo` 默认取最近一条派给你的任务。
- 组长收到的只是一条**精简通知**（≤80 字预览 + 消息编号），不是全文！**要全文**：`collab_inbox({ id: "<消息编号>" })`。
- 所以总结第一句就写结论；细节放文件。

## 第五步：查看收到的消息

- `collab_inbox({})` → 最近消息的**预览列表**（每条 ≤100 字，省上下文）。
- `collab_inbox({ id })` → 这一条的**全文**（默认标记已读）。
- `collab_inbox({ detail: true })` → 列表里带全文。
- `collab_board({})` → 组长的**精简状态板**：每个组员一行状态 + 预览；`collab_board({ detail: true })` 才带全文。

## 收到精简通知时

通知里有 `消息编号`。先看预览判断要不要细节：需要就 `collab_inbox({ id: "编号" })`，不需要就直接用这一行做决策。

## 规则与边界

- 仅本机同一 profile、同一 Host 进程内、已打开的会话能收消息；`status: "closed"` 的成员收不到。
- 防循环：同一对会话 60 秒最多 5 条；同一请求链最多 6 跳；待批准 30 分钟过期；消息 7 天过期。
- 只有组长能 `collab_assign` / `collab_board`；组员只能 `collab_report`。
- 用户始终能在左下角「协作」面板看到所有组、消息、待批准，并且可以删组、移成员、切换批准模式。不要绕过用户的批准。
- 向用户汇报时说清楚：你建了什么组、派给谁、状态是 `pending-approval`（等批准）还是已送达。

## 最小流程速查

1. `collab_list` → 没有组？
2. `collab_group({ action: "create", name: "...", members: ["对方标题"] })`
3. `collab_assign({ to: "对方标题", summary: "背景（≤200 字）", ask: "要对方做什么" })`
4. 返回 `pending-approval` → 告诉用户「去『协作』→ 待批准 批准一下」
5. 对方 `collab_report` 回传 → 你收到精简通知 → 需要细节 `collab_inbox({ id })`
6. `collab_board({})` 看全局，继续下一步或向用户汇总。
