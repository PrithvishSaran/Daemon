# @daemon/adapter-discord

## Summary

Discord for the kernel's gateway: the Gateway WebSocket (no public URL) with
heartbeats, zombie detection, session resume, and REST catch-up of messages missed while the laptop
slept; mention rules; buttons as message components; replies; 2,000-character splitting.

## Use this package

Create the bot in the Discord Developer Portal with the **Message Content** and **Server Members**
intents on, store its token in the credential store, and enable it in `<OS_HOME>/gateway.yaml`:

```yaml
discord:
  enabled: true
  tokenRef: DISCORD_BOT_TOKEN
  servers: []                  # trusted server (guild) ids; every other server is ignored
  freeResponseChannels: []     # server channel ids where the bot answers without a mention
```

| File | Owns |
|---|---|
| `src/map.ts` | Message/interaction → inbound event: DMs, mentions (of the bot or its own role), replies to the bot, free-response channels; replies and forwards as `quoted` |
| `src/rest.ts` | REST calls (token in a header, never in errors) |
| `src/index.ts` | The Gateway session, resume, catch-up (each channel stored with its server, since REST messages carry no `guild_id`), trusted servers (others dropped before intake), the servers the bot is in (adapter state `guilds`, which the kernel offers to the owner), sending |
| `test/fake-discord.ts` | A loopback fake Gateway + REST (`@daemon/adapter-discord/testing`) |

## Model Experience

None directly. Every send sets `allowed_mentions: { parse: [] }`, so model-written text can never
ping `@everyone` or anyone else.

## Known limitations

- Files are sent with the last text part as one upload (`payload_json` + `files[n]`).
- Received attachments of an addressed message are saved under `receivedDir`
  (`<os>/received/discord-<message id>/`, `receiveFiles` from `@daemon/core`) before the event is
  handed on, only from `cdn.discordapp.com` / `media.discordapp.net`, never through a redirect, up to
  `maxFileMb` (25) each and 10 a message; the rest are listed with why. Events stay in order (one
  promise chain). Attachments of a message nobody addressed to daemon are not fetched.
- Slash commands are not registered; `/command` typed as text in a DM (or after a mention) works.
- Catch-up covers the 100 most recent channels the bot has seen, up to 100 messages each per wake.
- Per-person Desks in shared channels are the host's job.
