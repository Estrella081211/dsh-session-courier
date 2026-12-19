# Submitting to the awesome-dsh-plugin list (dsh-market)

Source of rules: https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md

## Status

- [x] Publish-ready package: `package.json` declares `dsh.bundle.patch` and a `cordis.patch.yml` sits beside it.
- [x] `README.md`, `LICENSE` (MIT), icon, docs, bundled skill (`docs/SKILL.md`).
- [x] Market entry draft: `MARKET_ENTRY.yml` (replace `Estrella081211`).
- [ ] Create a public GitHub repository (e.g. `dsh-session-courier`) and push this folder's contents.
- [ ] Add the `dsh-plugin` topic to the repository.
- [ ] Wait until the repository is at least 1 day old (CI requirement).
- [ ] Open a PR against `awesome-dsh-plugin/awesome-dsh-plugin` adding ONE file:
      `data/plugins/Estrella081211__dsh-session-courier.yml` with the content of `MARKET_ENTRY.yml`
      (`Estrella081211` replaced by the GitHub user name).
- [ ] (optional) publish to npm: `npm publish --access public` (name `dsh-session-courier` is available;
      add `"repository"` to package.json first). npm installs are recommended by the guide but not required.

## Why rename from dsh-session-messenger to dsh-session-courier?

The npm package name `dsh-session-messenger` is already taken (XcodeFish/dsh-session-messenger,
a different cross-session coordination plugin), so this package uses the free name
`dsh-session-courier`. The installed local copy under
`~/.dsh/profiles/desktop/node_modules/dsh-session-messenger` is independent and unaffected.

## Repo checklist from the guide

- `url` must be `https://github.com/Estrella081211/dsh-session-courier`, `name` → `Estrella081211/dsh-session-courier`.
- filename must be the slug the URL produces: `Estrella081211__dsh-session-courier.yml`.
- `category`: `session` (other adjacent categories: `workflow`, `tools`).
- `description.en` single line ending with a period; `description.zh` optional.
- description must be accurate (it names "seven collab_* tools" — collab_list, collab_handoff,
  collab_assign, collab_report, collab_inbox, collab_board, collab_group).
- no comments in the data file; quote strings containing `: `.
- the PR should touch only the new entry file.

## Similar existing entries (checked 2026-12-19)

The list already has cross-session messaging plugins (e.g. BigBugy/dsh-tool-session-message,
BJ1919810/dsh-session-mail) and a lead/worker skill (Chan-I/dsh-formation-skill). This plugin's
distinct parts: explicit collaboration groups with enforced lead/worker roles, a user-facing
approval gate for every wake-up (opt-in no-approval mode), a sidebar panel, pull-based compact
reports for context saving, and self-service group creation by any session.

## Suggested PR title

`Add Estrella081211/dsh-session-courier (session: cross-conversation lead/worker collaboration)`
