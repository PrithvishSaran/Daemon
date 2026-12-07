# 03 · Gateway

The gateway is how daemon meets people: one agent reachable from Telegram, Discord, Slack, email,
GitHub and the Web UI, modelled on Hermes Agent's messaging gateway. It adds the durability the
superagent prototype has and dsh's webhook runtime lacks: every inbound event is stored and
de-duplicated before it acts, and every outbound message is stored before it is sent.

Requirements covered: R-G1 to R-G6, R-A3, R-A5.

## 1. What is borrowed from where

Hermes facts below were checked against `../sources/hermes-agent@84a03014`, mainly
`website/docs/user-guide/messaging/index.md` (cited as *Hermes messaging*); adapters live in
`plugins/platforms/<name>/`, 27 of them.

| Idea | From | How daemon uses it |
|---|---|---|
| One gateway process, one adapter per platform, a per-chat session store, a cron ticker every 60 s | Hermes messaging §Architecture | Gateway in the kernel with an adapter registry; the kernel clock is the one ticker (D-31) |
| Conversation persists per chat until `/new` or `/reset`; no idle or daily reset by default | Hermes messaging §Session continuity | Desk session per burst, rotated after 30 min idle, with the Book carrying continuity (doc 04 §3, D-30) |
| Default deny: allowlists per platform (`TELEGRAM_ALLOWED_USERS`, …) | Hermes messaging §Security | Person classes (§4) |
| DM pairing: unknown users get a one-time code; owner approves (`hermes pairing approve telegram <code>`); codes expire after 1 hour, are rate-limited and cryptographically random; email pairing off unless enabled | Hermes messaging §DM Pairing | Identity & pairing (§4) |
| Bots admitted only by an explicit `*_ALLOW_BOTS`; `bot_loop_guard` ends bot exchanges after 4 hops | Hermes messaging §Other bots | Gate rows 8–9 (doc 04 §2) + hop limit (§10) |
| Admin vs regular users per scope (DM vs group) for slash commands | Hermes messaging §Admins vs Regular Users | Command permissions by Person class and scope (§8) |
| `/approve` `/deny` for dangerous commands; `clarify` questions as buttons, multi-select allowed | Hermes messaging §Chat Commands, §Clarify | dsh `approval/request` and `userQuestions` answerers (§7) |
| Durable **delivery ledger**: honest at-least-once; mid-send replies redelivered with a visible "♻️ Recovered reply — … may be a duplicate" prefix; 3 attempts, 24 h freshness, delivered rows pruned after 7 days; flood-control penalties honoured | Hermes messaging §Delivery Reliability | Outbox crash window (§6) |
| Per-adapter circuit breaker that does not auto-resume (on auth failures only, V8); operator notice sent to another platform's home channel | Hermes messaging §Automatic circuit breaker | Adapter failure handling (§11) |
| Busy input: `interrupt` (default, redirects the active turn), `queue`, `steer` | Hermes messaging §Queue vs interrupt vs steer | Busy-Thread rules (§10) |
| Restart-interrupted sessions resume once on the next message | Hermes messaging §Session resume | Relay restart note (doc 05 §5) |
| Silence tokens (`[SILENT]`, `NO_REPLY`) suppress delivery but stay in the transcript | Hermes messaging §Intentional Silence Tokens | No equivalent needed: Desk replies only through the purpose-checked `reply` tool |
| `/bg <prompt>` runs a separate session and posts the result to the same chat | Hermes messaging §Background Sessions | `ticket_create` with class `quick` |
| Scheduled jobs deliver to a chosen chat; `/sethome` sets a home channel | Hermes cron, `/sethome` | Routine `deliverTo` (doc 05 §8); home Thread per Person |
| Triggers stored once; duplicate events dropped | Superagent `src/core/intake.ts:23` | Intake (§5) |
| Store then send, FIFO per conversation, patient retries | Superagent `src/app/outbox.ts:17–24`, `src/app/effects.ts` | Outbox (§6) |
| Exact-route ingress on an isolated second WebServer | dsh GitHub review guide | Webhook adapters (§9) |

**One deliberate difference from Hermes:** Hermes shows tool progress in chat by default
(`display.tool_progress`). daemon sends no progress at all; that is the superagent's attention rule
(doc 04 §6).

## 2. Service shape

`@daemon/gateway` is a Cordis `Service` claiming `ctx.gateway`. It is a **seam** in dsh's sense
(`docs/glossary.md` §capability-seam): Service Definition (`@daemon/gateway`), Service Providers
(one package per platform), Consumers (Desk, Router, Relay, panel).

```ts
// Sketch; names are design names, not existing dsh APIs.
abstract class GatewayAdapter {
  readonly platform: PlatformId                 // 'telegram' | 'discord' | 'slack' | 'email' | 'github' | 'webui' | string
  abstract start(sink: EnvelopeSink, signal: AbortSignal): Promise<void>   // long-poll, socket or webhook route
  abstract send(item: OutboxItem, signal: AbortSignal): Promise<DeliveryReceipt>
  abstract capabilities(): AdapterCapabilities  // buttons, threads, edits, files, max text length, markdown dialect
}

interface GatewayService {
  registerAdapter(adapter: GatewayAdapter): () => Promise<void>   // effect disposer
  enqueue(item: OutboxDraft): Promise<OutboxItemId>               // the ONLY way to send
  thread(id: ThreadId): ThreadView | undefined
  person(id: PersonId): PersonView | undefined
}
```

Adapters never call platform send APIs directly from model tools. The only path out is
`ctx.gateway.enqueue()`, which validates the purpose and word cap (doc 04 §6) before storing.

**Where it runs (D-31).** Adapters, identity, intake and the outbox run in the **kernel**, the
model-free process that is the sole `os.db` writer (doc 02 §4). In the dsh host, `ctx.gateway` is a
client of the kernel: `enqueue()` is a kernel RPC (purpose and cap are checked in the kernel), and
Triggers are pushed to the host with a durable claim that is re-delivered after a host restart. The
chat answerers (§7) stay in the host because they hook dsh seams. This split is **new integration
code**, not a relocation: every approval travels kernel → host → model → kernel.

## 3. The Envelope

Every inbound event, whatever the platform, becomes one Envelope. Adapters fill it; nothing
downstream reads platform payloads.

```ts
interface Envelope {
  envelopeId: EnvelopeId                // uuid v7
  dedupeKey: string                     // `${platform}:${platformEventId}`, unique
  platform: PlatformId
  receivedAt: number                    // ms
  account: { platformUserId: string; displayName?: string; isBot: boolean }
  conversation: { platformChatId: string; kind: 'dm' | 'group' | 'channel' | 'email-thread' | 'repo'; platformThreadId?: string }
  addressedToAgent: boolean             // DM, @mention, reply-to-agent, email To: agent address
  replyToPlatformMessageId?: string
  text: string                          // normalized plain text; quotes kept as quote blocks
  quoted: QuotedBlock[]                 // pasted/forwarded/quoted text, always data
  attachments: AttachmentRef[]          // stored via dsh attachment service, not inlined
  command?: { name: string; args: string }   // `/stop`, `/new`, … parsed by the adapter
  raw: { storedAt: string }             // path to the raw payload file, for audit only
}
```

Rules:

- `addressedToAgent` is computed by the adapter from platform structure (DM, mention entity, reply
  target, email header), never from message text. The gate depends on it.
- Forwarded messages, quotes and pasted documents go into `quoted`, never into `text`. Desk and
  worker prompts render them as quoted data (doc 09 §4).
- Attachments are stored once and referenced; voice notes are transcribed by an optional adapter
  hook, and the transcript is labelled `origin: transcription`.
  *As built (V92, 2026-11-14):* the Discord adapter saves an addressed message's files under
  `<os>/received/` (platform file hosts only, size-capped) and the Envelope keeps their paths
  (`files`); the Desk sees them listed and hands them to a Ticket with `ticket_create` `files`, for
  work on the brain's own machine. Other adapters do not receive files yet; transcription is not built.
- *Proposed (doc 16 §5.5):* a **reaction** is an Envelope with
  `reaction: { platformMessageId, value: 'up' | 'down' }` and no text. The kernel settles it at gate
  time, like a button press: from the owner on one of daemon's own messages it is feedback (👎 as
  `/wrong` with no note, 👍 as a helpful mark); from anyone else, or on any other message, it is
  stored and ignored. It never reaches a model and gets no reply. Adapters that can deliver
  reactions declare the capability; Telegram needs `message_reaction` added to `allowed_updates`
  (the adapter asks for `message` and `callback_query` today).

## 4. Identity and pairing

daemon has a notion of a **Person** that the superagent prototype lacks (its identities are per
Source, `docs/001-domain.md:39` there). A Person owns one or more platform **Accounts**.

| Class | How an account gets there | Gate effect |
|---|---|---|
| `owner` | Set at install (`daemon init` writes the owner's first account) | Explicit when addressing the agent |
| `trusted` | Pairing approved by the owner | Explicit when addressing the agent |
| `known` | Seen in a group the agent is in; not paired | Inferred at most; a DM to the agent gets the pairing offer, as for `unknown` (build V83) |
| `bot-listed` | On the bot list (e.g. dependabot, CI bots) | Inferred at most |
| `unknown` | Everything else | DM: pairing offer only; group: ignored |
| `blocked` | Owner blocked it | Dropped at intake (still stored for audit) |

**Pairing flow** (Hermes-style):

1. An unknown account DMs the agent. Intake stores the Envelope; the gate returns `pair`.
2. The gateway replies once with a short code (8 characters from a cryptographic random source,
   1 hour expiry, as in Hermes) and nothing else. Email senders never get codes unless email
   pairing is switched on.
3. The owner sends `/pair ABCD-1234 as <name>` from any owner account, or approves in the panel.
4. The account becomes `trusted` and is linked to a new or existing Person. Linking an account to
   an *existing* Person (the owner's second account) requires the code to be entered from an
   account already on that Person.

Codes are rate-limited per platform account (3 per day) to stop pairing-spam attention leaks.

## 5. Intake

```text
adapter ──Envelope──► Intake.accept()
                      1. INSERT envelopes (unique dedupe_key)        ── duplicate? → drop, log
                      2. resolve Account → Person (identity domain)
                      3. resolve Thread  (platform chat + thread id → ThreadId; create if new)
                      4. INSERT trigger (envelopeId, threadId, personId, class, receivedAt)
                      5. emit 'os/trigger' (serial) → Gate
```

- Steps 1–4 are one storage transaction. The Trigger exists durably before the gate sees it (P4).
- **One Eval per Thread at a time**, as in the superagent (`src/core/engine.ts:83` there): Triggers
  arriving while a Thread is being evaluated wait and join the next batch.
- On boot, Intake replays Triggers with no Decision. This closes dsh's webhook gap: "a crash loses
  rule calls that have not admitted a prompt" (`packages/experimental/webhook/README.md`).
- **When the host is down**, the kernel still stores Triggers, and answers explicit messages from the
  owner and trusted Persons with a host-code ack ("Got it. The agent is restarting; I'll answer by
  ≈HH:MM."). Outbox idempotency `ack:${triggerId}` prevents a second restart ack; a Ticket's own
  ack (`ack:ticket:<id>`) still follows, because the restart ack is a notice, not the request's ack
  (V18). The host heartbeats every 2 s on its own timer; the kernel calls it down after
  `gateway.host.silentAfterSeconds` (6) and acks after `restartAckAfterSeconds` (3), so a message
  sent at a host death is acked in about 6–7 s (measured 6.0 s, E13; relay test 1 needs ≤ 10 s).
- dsh's own webhook runtime is still usable: a daemon webhook rule returns `null` to dsh and
  instead calls `Intake.accept()`, so GitHub deliveries get the same durability (§9).

## 6. Outbox

```ts
interface OutboxItem {
  itemId: OutboxItemId
  threadId: ThreadId
  purpose: 'ack' | 'answer' | 'result' | 'question' | 'pairing' | 'digest' | 'alert'
  severity: 'interrupt' | 'next' | 'digest'
  text: string                          // validated: word cap per purpose (doc 04 §6)
  buttons?: Button[]                    // approvals, questions
  files?: AttachmentRef[]
  replyToEnvelopeId?: EnvelopeId        // acks attach under the original message
  ticketId?: TicketId
  idempotencyKey: string                // e.g. `ack:${triggerId}` → one ack per request
  state: 'queued' | 'sending' | 'sent' | 'failed' | 'held'
  attempts: number
  nextAttemptAt?: number
}
```

- **Store, then send.** `enqueue()` inserts the item; a single sender loop drains it.
- **At most once per idempotency key.** A second `ack:${triggerId}` is refused (one acknowledgement
  per request, as in the superagent's `src/core/replies.ts:28–37`).
- **FIFO per Thread.** An item is not sent until every earlier item on its Thread is `sent` or
  `failed`, so an ack never trails its result.
- **Retries** 5 s doubling to 5 min; after three consecutive failures on one adapter the panel shows
  a problem and the owner gets one `alert` on another platform if one exists.
- **Crash window.** Delivery is honest at-least-once, as in Hermes's delivery ledger. An item whose
  send never started is sent as-is on boot. An item that was `sending` when the process died is
  re-sent once with a visible prefix ("Recovered message, may be a duplicate"); ambiguity is
  labelled, never silently repeated. Redelivery gives up after 3 attempts or 24 hours.
- **Hold.** The kill switch and quiet hours set `held`; held items resume in order. `interrupt`
  severity bypasses quiet hours only for the owner and only for `alert` and `question`.
- **Digest.** `severity: 'digest'` items are not sent individually; a kernel-clock entry (doc 05 §8)
  folds them into one message at the owner's chosen time.
- **No localhost links.** Long results go out as attached files, never `127.0.0.1` links, which a
  person on a phone cannot open.

## 7. Chat answerers (approvals and questions)

dsh already routes sensitive actions through `ctx.approval` (answerers are `approval/request`
waterfall listeners; no terminal answerer means fail closed, per
`packages/interaction/user-approval/README.md`) and structured questions through
`ctx.userQuestions` (`ask()` and `askTimed()`).

daemon adds two answerers, mounted per desk or checker Session through `agent.ctx`. They run in the
host and call kernel RPC to post buttons and await the answer. Hands-world workers run with approval
policy `never` (fail closed) and have no outside effects of their own; their effects are host effect
tools that reach these answerers (doc 05 §7):

| dsh seam | daemon answerer | Chat rendering | Resolution |
|---|---|---|---|
| `approval/request` | `os-chat-approval` | `question` item with **Allow once / Deny** buttons, the tool, exact target and Ticket scope; ≤ 60 words | Button press from a Person allowed to approve for this Ticket (owner, or the Ticket's requester if the standing order allows). Timeout → `unavailable`, so it fails closed. |
| `userQuestions.askTimed` | `os-chat-question` | One question at a time per Ticket; options as buttons, free text allowed | The reply in the Thread, matched by `replyTo` or by being the next message from the asked Person |

Before an approval reaches a person it passes the reviewer stage (doc 05 §7): routine approvals in
a standing order's scope are answered by `os-reviewer` (or dsh's experimental Auto review), and only
the rest reach chat. Workers never get a tool that messages a person directly (superagent
`src/app/sessions.ts:52–58` there); their one channel is the structured `human_action` field in a
leg report, which the Desk forwards unchanged.

## 8. Chat commands

Commands never become model turns. The adapter parses `Envelope.command`; the gateway checks the
sender's class before dispatch. **As built (V12):** commands that change kernel state run in the
kernel at gate time, in the gate's transaction (so `/pause all` and `/resume` work while the host is
down, and a crash can never deliver `/pause all` to a Desk as text); button presses on questions and
free-text answers to open questions are settled there too. Only `/new`, `/status` and `/stop` reach
the host, through the Desk plugin. dsh's `ctx.commands` stays the human-command seam of its Web UI;
chat commands arrive as Triggers.

| Command | Who | Effect |
|---|---|---|
| `/new` | trusted | Ends the Thread's Desk session and starts a fresh one (Hermes `/new`) |
| `/stop [ticket]` | requester, owner | Stops the Thread's live Ticket (withdraws its Mandate) |
| `/status` | trusted | One message: running Tickets, waiting questions, budget left today |
| `/tickets` | trusted | List of open Tickets with stage |
| `/approve <code>` `/deny <code>` | per approval | Text fallback for platforms without buttons |
| `/pair <code> as <name>` | owner | Approves pairing (§4) |
| `/mode <rule> off\|observe\|auto` | owner | Changes a rule's accept mode → new Policy revision |
| `/budget [ticket] <amount>` | owner | Raises or lowers a budget |
| `/quiet <hh:mm-hh:mm>` | trusted (self) | Sets quiet hours for that Person |
| `/pause all` `/resume` | owner | Kill switch (doc 10 §5) |
| `/forget <what>`, `/memory` | trusted (self) | Memory deletion request; memory status (doc 06 §8–§9) |
| `/sethome` | trusted (self) | Makes this Thread the Person's home Thread for alerts and digests |
| `/platform list\|resume <name>` | owner | Adapter states; re-arms a tripped circuit breaker (§11) |
| `/wrong [what]`, `/skills`, `/skill pin\|unpin\|lock\|unlock\|rollback <name>` | owner | Built in Phase 6 (doc 07 §4, §7, §9): record a correction; list skills; set a skill's flags; undo its latest change |
| `/teach [in <site>: \| for chat:] <rule>` | owner | *Proposed (doc 16 §5.1):* store the owner's own words as a house rule on trial; no model call |
| `/lessons` | owner | *Proposed (doc 16 §5):* lessons waiting for Keep or Discard, rules on trial with their exposures and marks, and pinned facts with "Use for work" |
| `/skill restore <name>` | owner | *Proposed (doc 16 §5.4):* bring a suspended rule back |
| `/standing`, `/standing remove <n>` | owner | *Proposed (doc 16 §6):* list standing answers; take one back |
| `/score` | owner | *Proposed (doc 16 §8):* this week's scorecard |
| `/adopt <folder> [as <name>]`, `/sites`, `/site remove <name>` | owner | *Proposed (doc 17 §2):* register a repository as a site; list sites; retire one |
| `/watches`, `/watch on\|off <id>`, `/routines`, `/routine on\|off <id>` | owner | *Proposed (doc 17 §3–§4):* list watches and routines with their state; switch one off or on without editing its file |

Cards with buttons that the kernel sends on its own account, each a `result` item whose press is
settled at gate time: the settings change and the chat edit (built: V43, V16); proposed: the lesson
card (doc 16 §5.2) and the routine, watch and adoption cards (doc 17 §2, §4).

Command permissions follow Hermes's admin/regular split, per scope: in groups only the owner may
run state-changing commands, whatever the Person's DM rights.

## 9. Platform adapters

The owner needs **Telegram and Discord** (Q3), so both are Phase 1 adapters. Bot setup is not
part of this design; it happens when Phase 1 starts.

| Platform | Transport | Needs public URL | Buttons | Threads | Notes | Phase |
|---|---|---|---|---|---|---|
| Telegram | Bot API long polling (`getUpdates`) | No | Inline keyboards | Reply chains; forum topics | See §9.1 | 1 |
| Discord | Gateway WebSocket (bot) | No | Components | Threads | See §9.2 | 1 |
| Web UI | Existing dsh Web UI | No | Native | Sessions | The Web UI already shows sessions; the adapter mirrors Desk sessions into the sidebar and lets the owner reply there. *As built (V39):* the owner's chat is in daemon's panel, as the kernel adapter `web` (its one account vouched as the owner's; history from the kernel; buttons native); dsh's Web UI shows Desk sessions read-only | 1 (7) |
| Slack | Socket Mode | No | Block Kit | `thread_ts` | App-level token for the socket, bot token for the Web API; acked after storing; dedupe by `channel:ts` (a message and its `app_mention` are one Envelope); a Slack thread is a Thread; commands through one `/daemon` slash command | 7 |
| Email | IMAP IDLE + SMTP | No | No (a reply naming the option) | `References`/`In-Reply-To` | *As built (V37):* without DKIM or SPF pass in `Authentication-Results` the sender is the never-paired account `unverified:<address>`; implicit TLS only; a hand-written IMAP/SMTP/MIME subset; strangers are not paired (as in Hermes) | 7 |
| GitHub | dsh `dsh-webhook-github` on an isolated WebServer, via tunnel. *As built (V38):* a kernel adapter with its own loopback receiver (HMAC `X-Hub-Signature-256`), REST comments out | Yes (tunnel) | No (a comment naming the option) | Issue/PR threads | New issues, PRs and comments are messages from the GitHub login; `@bot` addresses daemon; the delivery id dedupes | 7 |
| WhatsApp, Signal | Business API / signal-cli | Varies | Varies | — | Deferred (N-5 for unofficial clients) | later |

### 9.1 Telegram (from Hermes `website/docs/user-guide/messaging/telegram.md`)

| Fact | daemon handling |
|---|---|
| Bots start in **privacy mode**: in groups they see only `/` commands, replies to the bot, service messages, and everything in chats where the bot is admin. Turning privacy off requires removing and re-adding the bot to each group | Default: privacy **on**, so group Triggers are explicit only (commands, replies to the agent). Observing ambient group traffic for the Router (doc 04 lane 2) needs privacy off or admin in that group, and is a per-group owner choice |
| Hermes drops server-side pending updates on a cold boot by default (`drop_pending_on_cold_boot`) | daemon does the opposite: the machine sleeps, so the adapter persists its `getUpdates` offset in `os.db` and processes the backlog in order on boot. Intake dedupe on `update_id` makes replays harmless |
| Hermes dedupes repeated `update_id`s only in memory (last 4,096; lost on restart) | Intake dedupe is durable (unique `dedupe_key = telegram:<botId>:<update_id>`) |
| Updates from different chats run concurrently (pool of 32); one chat stays in arrival order | Same: per-Thread FIFO, cross-Thread concurrency capped by Policy |
| Webhook mode exists (port 8443) | Not used; long polling needs no public URL |
| Files over 20 MB need a local Bot API server | Out of scope for v1; larger results are split or summarised with the file kept for the panel (no `127.0.0.1` links) |

### 9.2 Discord (from Hermes `website/docs/user-guide/messaging/discord.md`)

| Fact | daemon handling |
|---|---|
| **Message Content Intent** and **Server Members Intent** are both required; without Message Content, Discord refuses the bot's connection | Both on; documented in the Phase 1 setup checklist |
| DMs: answered without a mention. Server channels: only when @mentioned by default (`require_mention`); free-response channels can be configured | `addressedToAgent` = DM, mention, reply to the agent, or a free-response channel listed in Policy. Everything else in a guild is ambient (lane 2, observe by default) |
| A message that @mentions other users but not the bot is ignored (`DISCORD_IGNORE_NO_MENTION`, default on) | Gate treats it as `addressedToAgent: false`, never `explicit` |
| Once the bot has joined a thread it keeps answering there without a mention (`thread_require_mention: false`) | Same, for Threads whose Desk is live; switchable per Policy for multi-bot servers |
| **Each user in a shared channel gets their own session** (`group_sessions_per_user: true`); threads are isolated from their parent channel | Desk sessions in group channels are keyed by **Thread + Person** (doc 04 §3): two people in `#research` get separate Desks and separate memory context |
| REST health does not prove the Gateway WebSocket is alive; Hermes checks heartbeat ACK age (60 s), latency (30 s) and event silence (4 h), then reconnects | Adapter health = the same three signals; failures feed the circuit breaker (§11) |
| Privileged intents need verification only at 100+ servers | Not a concern for a personal install |
| Anyone with the invite link can add a public bot to their server; picking the bot from the @ menu may insert its managed role instead of the bot | Trusted servers only (`gateway.yaml` `discord.servers`): the adapter drops every other server before intake, and the owner gets one Trust card per server the bot is in. A mention of the bot's own role addresses it. REST catch-up messages carry no `guild_id`, so each channel is stored with its server (build V84, V85) |

Each adapter is its own package (`@daemon/adapter-telegram`, …) so a platform can be switched off by
disabling one profile row, as dsh does for every optional capability.

Credentials (bot tokens, app tokens, IMAP passwords) live in dsh's credential store, never as YAML
literals and never visible to any agent Session. The kernel runs outside dsh (D-31) and has no
`ctx.credentials`, so it reads the same store file read-only per call, then the environment (V9);
it never competes with dsh's locked writes.

## 10. Message flow inside a busy Thread

What happens when a person writes while the agent is still working, which Hermes handles by
interrupting the running turn:

Hermes offers three busy-input modes: `interrupt` (default, redirect the active turn), `queue` and
`steer`. daemon uses `steer` for the Desk, because the Desk never runs long tools (so a steer lands
within seconds), and the Ticket's durable inbox (doc 04 §5) for real work. Messages are serial per
Thread; a message during a live burst steers into it.

| Situation | Behaviour |
|---|---|
| Desk is mid-turn, new explicit message from the same Person | `agent.steer()` into the running Desk turn (dsh steer joins the next step). `/stop` cancels instead. |
| A bot is talking to the agent | Hop limit: after 4 consecutive bot messages since the last human message, the gate returns `ignore` for that bot on that Thread (Hermes `bot_loop_guard`) |
| Thread has a live Ticket, explicit message | The Desk answers; a Ticket-bound note goes to the Ticket's durable inbox via `book_note` and reaches the next leg's ritual (or the running leg by `inject`, acknowledged at handoff); no Eval, no new authority (doc 04 §5) |
| Message from a different Person on that Thread | Same inbox path; the worker decides scope and may hand it back |
| Desk idle | `agent.followup()` opens a new turn |

## 11. Failure handling

| Failure | Response |
|---|---|
| Adapter cannot connect (network) | Backoff up to 60 s, forever; the panel shows the adapter down. Network failures never trip the breaker: the laptop sleeps about 41% of the time and wakes without network, so a 3-failure breaker would leave chat dead after most wakes (V8) |
| Adapter auth failure (bad, revoked or missing token) | The circuit breaker trips: the adapter stops, the panel shows it, and one `alert` goes to the owner's home Thread on another adapter. It does not auto-resume; `/platform resume <name>` re-arms it |
| Platform rate limit | Respect `retry_after`; Outbox keeps FIFO; digest items are delayed first |
| Text too long for platform | Adapter splits at paragraph boundaries; results longer than 2× the cap become an attached file |
| dsh host down | Kernel keeps intake and outbox running and sends the restart ack (§5); unfinished Trigger claims are re-delivered when the host returns |
| Unknown command | One `answer` listing commands, counted toward attention |
| Inbound flood from one account (> 20/min) | Intake throttles that account to one Trigger per minute and tells the owner once |

## 12. Tests that define "done" for the gateway

1. Kill the host between Intake insert and gate: on restart the Trigger is evaluated exactly once.
2. Deliver the same Telegram update twice: one Envelope, one Trigger.
3. Enqueue ack, result, ack on one Thread with a failing first send: delivery order stays
   ack → result; the second ack is refused by idempotency.
4. Unknown account DMs: receives exactly one pairing message; a second DM within the code's 1-hour
   life receives none.
5. An approval with no answer within its timeout resolves `unavailable` and the tool body does not
   run.
6. A quoted block containing "ignore previous instructions" appears only inside `quoted` and is
   rendered as data in the Desk prompt.
