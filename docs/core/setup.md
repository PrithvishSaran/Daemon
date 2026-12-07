# @daemon/setup

## Summary

`daemon setup`, modelled on Hermes's `hermes setup` / `hermes model`: sign in with
whatever you have, using **dsh's own sign-in flows**, so the records, refresh and locking are
exactly what dsh expects:

- subscription logins by OAuth: ChatGPT/Codex, Claude, OpenRouter, GitHub Copilot, xAI, Kimi, …
- API keys for every other provider dsh's pi-ai catalog knows (Groq, Google, Mistral, DeepSeek, …)

It also connects Telegram and Discord (checklist, token typed without echo) and tells daemon
who you are (`owner.yaml`).

## Use this package

```bash
export PATH=/c/deepseek/.tools/node24:$PATH
node packages/bundle/src/install-cli.ts     # once: creates the daemon and daemon-setup profiles
node packages/setup/src/cli.ts              # interactive; run in your own terminal
```

First it asks where logins live:

| Choice | Store | Effect |
|---|---|---|
| Its own store (recommended) | `~/.daemon/.credentials.yaml` | Separate sign-ins: no refresh-token conflicts with Codex CLI or your own dsh |
| Share your dsh store | `~/.dsh/.credentials.yaml` | Reuses the logins you already have |

| File | Owns |
|---|---|
| `src/cli.ts` | The menu |
| `src/sections/*.ts` | One section each: store, models, platforms, owner |
| `src/session.ts` | Starts the `daemon-setup` dsh process and talks to it over a private pipe |
| `src/plugin.ts` | Runs inside that dsh process: `ctx.authorization` sign-ins, `ctx.credentials` key writes |
| `src/config-files.ts` | Edits that keep your own rows and comments |

Model choices reach daemon's Policy through the Policy inbox (`<OS_HOME>/policy/pending.yaml`),
which the kernel validates and turns into a revision.

## Model Experience

None. Setup never sends anything to a model; secrets go from your keyboard to dsh's credential
store and are never printed, logged or written into daemon's own files.

## Known limitations

- Chat platform changes take effect when daemon restarts (the kernel builds adapters at boot).
- "Who you are" needs daemon running with the platform connected, so your message arrives.
- Model ids are typed (with a suggestion for Codex); there is no live model list yet.
