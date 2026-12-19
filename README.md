# Session courier · 会话信使

Cross-session collaboration for DeepSeek Harness: a **lead** conversation assigns tasks to other
conversations in the same window, **workers** report results back, and every wake-up can wait for
your approval. The plugin ships seven `collab_*` tools, a sidebar panel, and a bundled usage skill.

> Tested with DSH 0.2.2-rc.5 and 0.3.0-rc.4 (desktop profile, Windows). No runtime dependencies
> beyond Node built-ins.

## What it does

- **Collaboration groups** — 2 members are a peer pair; 3+ members form a star with one lead.
  The user creates groups in the panel, and any session can create/manage one itself with
  `collab_group` (the creator becomes lead of a 3+ group).
- **Lead → worker**: `collab_assign` (one-to-one task) and `collab_handoff` (peer pair).
- **Worker → lead**: `collab_report` (done / blocked / question).
- **Approvals**: wake-up messages wait in the panel's "待批准" queue until you approve them.
  There is an opt-in "无需批准直接传达" switch that delivers immediately instead.
- **Panel**: sidebar-footer 「协作」 button opens a drawer with pending approvals, group management
  (add/remove members, set lead, delete), direct task assignment, recent messages, and context
  usage (`ctx NN%`) for open conversations.
- **Sidebar marks**: sessions in a group show ★ (lead) or ● (member) after their row; the hover
  card names the group and role.
- **Context saving**: report bodies stay in the plugin store — the target context receives only a
  compact notice (≤80-char preview + message id) and pulls the full text with
  `collab_inbox({ id })`. `collab_board` is compact by default (`detail: true` for full text).
- **Usage skill**: a `session-messenger` runtime skill tells models when (and when not) to use the
  plugin and walks through the workflow. It is registered when the plugin loads.

## Install

From a GitHub checkout of this repository:

```sh
dsh plugin add github:Estrella081211/dsh-session-courier
```

or, once published to npm, `dsh plugin add dsh-session-courier`.

After installing, reload the window (Ctrl+R) to load the browser half.

## Tools

| tool | who | purpose |
|---|---|---|
| `collab_list` | anyone | groups you belong to, role, members, unread counts |
| `collab_group` | anyone | create / add / remove / leave / setLead / rename / delete groups |
| `collab_assign` | lead | one-to-one task assignment |
| `collab_handoff` | peer pair | hand work to the other member |
| `collab_report` | worker | report done / blocked / question to the lead |
| `collab_inbox` | anyone | preview list, or full message by `id` |
| `collab_board` | lead | compact status board; `detail: true` for full text |

## Safety & limits

- Same host, same profile, same DSH process only; only **open** sessions can receive deliveries.
- Subagent child sessions are not eligible members; the member picker lists all non-archived
  conversations (closed ones are marked "未打开").
- Same request chain ≤ 6 hops; same pair ≤ 5 messages per 60 s; pending approvals expire after
  30 minutes; messages expire after 7 days.
- Host restart re-delivers messages that were approved but not yet delivered.
- Extension point usage: host tools/webserver/systemPrompt/skills; client slots
  `sidebar.footer.action`, `shell.overlay`, `sidebar.session.row.trailing`,
  `sidebar.session.row.hover`.
- State lives at `$DSH_HOME/session-messenger/state.json`.

## Development

`index.js` is the Host half (tools, `/api/collab/*` routes, state); `client.js` is the browser half
(module-loader factory, React via the page's shared table). `docs/DETAIL.md` is the plugin-page
detail document; `docs/SKILL.md` is the bundled skill body.

## License

MIT — see [LICENSE](LICENSE).
