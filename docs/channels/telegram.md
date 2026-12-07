# @daemon/adapter-telegram

## Summary

Telegram for the kernel's gateway: Bot API long polling (no public URL), inline
keyboards for buttons, reply chains, forum topics, and message splitting at 4,096 characters.

## Use this package

Enable it in `<OS_HOME>/gateway.yaml` and store the bot token in the credential store under the
named key (never in a file daemon owns):

```yaml
telegram:
  enabled: true
  tokenRef: TELEGRAM_BOT_TOKEN   # a `refs` key in ~/.dsh/.credentials.yaml, or an environment variable
```

| File | Owns |
|---|---|
| `src/map.ts` | Update → inbound event: who addressed the agent (private chat, mention, reply to the bot, command), quotes and forwards as `quoted`, buttons as the `button` command |
| `src/api.ts` | Bot API calls; errors never contain the token |
| `src/index.ts` | The polling loop, persisted offset, sending |
| `test/fake-telegram.ts` | A loopback fake of the Bot API (`@daemon/adapter-telegram/testing`) |

## Model Experience

None directly: models see Telegram messages only as stored Triggers, with forwarded and quoted
text kept apart from what the person wrote.

## Known limitations

- Privacy mode is assumed on: in groups the bot sees commands and replies to itself only.
- Sending files works (`sendDocument`; one file with a short text is one message, the text as its
  caption). Receiving files and voice notes is not handled yet.
- Network errors never stop the adapter (it retries with backoff up to 60 s); only an auth failure
  stops it, and the kernel then alerts the owner.
