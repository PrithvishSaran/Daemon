# @daemon/console

## Summary

daemon inside its own dsh app (the host on :3090). Two halves:

| Part | File | What it does |
|---|---|---|
| Host row `daemon-console` | `src/plugin.ts`, `src/api.ts` | `/api/daemon/{platforms,settings,board,learning,runs,files,machines,owner-account,…}` on dsh's `/api` route, through its `connection/request` waterfall: dsh has already checked the session cookie, Host and Origin |
| Browser half | `client/*.js` → `lib/client.js` | Settings > Daemon (`settings.js`): chat platforms (bot tokens in password fields, never sent back; a change reconnects that platform), the main switches, any other setting as JSON. Settings also lists, per platform, who wrote to the bot ("This is me" claims an account for the owner) and the Discord servers to trust. Settings also has Machines and folders (`console.machines`: this server, each linked machine, the folders it offers and how to offer another). Sidebar pages: Overview (`overview.js`: the app's chats working now, their `/goal`s, what waits on the owner, daemon's quota per day by role, tokens per chat, the latest ledger lines), Inbox and Automations from `console.board`, Runs from `console.runs` (live work, worker progress, Download files as a zip, a feed of what daemon did), Activity (`console.board` plus a chat-by-tokens table) and Learning from `console.learning`. The app's chats come from dsh's own session list (`ctx.sessions.list`: running, `goal`, `tokenUsage`, `agentPreset`, `modelSelection`, `userQuestions`), not from daemon; pressing one opens it (`uiWorkspace.openSession`). Card buttons are pressed as the owner's web chat |
| Media preview | `client/media.js` | A video/audio renderer in dsh's document preview (`ctx.documentPreviews`), so a chat's side panel plays media files beside its own Markdown, HTML, PDF and image renderers. Reads the whole file (the host's 32 MB cap) |
| Agent tools `@daemon/console/tools` | `src/tools-plugin.ts`, `src/tools.ts` | In the `daemon` preset (the app's default): `daemon_status`, `daemon_settings_change`, `daemon_platform_change`; the two changes return `ask` from `tools/pre-execute`, so dsh's approval card shows the change (secrets by length and last four) |

Writes go through the kernel: `gateway.platformApply` (actor `owner:app` or `owner:console`) and
`policy.changeApply` (same checks as the chat Apply button; `models` and `quota` stay file-only).

## Use this package

The bundle mounts it (`packages/bundle/cordis.patch.yml`); nothing to install. The browser half is
written as small plain-JS files in `client/` (one per page, plus `base.js`, `charts.js`, `chats.js`
and `register.js`) that share one scope in the order `scripts/build-client.ts` lists them. That
script wraps them into `lib/client.js` in dsh's client bundle format (`window.__ModuleLoader__.load`
with an injected `require`; `react` and `@deepseek-ai/dsh-client-ui-primitives` come from dsh's
platform module table). After editing a client file:

```
node packages/console/scripts/build-client.ts
```

`test/client.test.ts` fails when `lib/client.js` is not the build of `client/`, and loads the
bundle against stand-ins to catch a name one file uses but no file defines. dsh hot-reloads
`lib/client.js` when it changes. The stacked chart's six series colours are a palette validated
for both themes (dataviz's six checks against dsh's surfaces); everything else uses dsh's tokens.

## Known limitations

- Anyone the app lets in is treated as the owner, as with the app's own shell and files.
- The `daemon` preset is a copy of dsh-web-app's `standard` preset (a patched row's whole config
  is replaced); re-copy it when dsh's changes.
- Sessions created before the preset existed keep the preset they were made with.
