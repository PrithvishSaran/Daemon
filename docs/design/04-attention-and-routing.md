# 04 · Attention and routing

How daemon decides what to work on and how little it tells people. This layer adapts the
superagent prototype's design (`../prior/02-deepseek-superagent-attention-architecture.html`,
read at `deepseek-ai/dsh-superagent-prototype@8c32a9d`) to a personal OS. It adds a Hermes-style
conversation lane next to the superagent's evaluation lane.

Requirements covered: R-A1 to R-A5, R-G3.

## 1. Two lanes

The superagent has one router Session for everything. That is right for a team inbox, but wrong
for a personal assistant, where the owner expects to *chat*. Hermes gives each chat its own
conversational session. daemon keeps both, split by the gate:

| Lane | Input | Session | Can start work by | Model judges authority? |
|---|---|---|---|---|
| **Conversation lane** | `explicit` Triggers: an allowed Person addressing the agent | One **Desk** session per conversation burst on a Thread (§3) | Calling `ticket_create` (Mandate `explicit`) | No. The gate already decided. The Desk only decides *what* the work is. |
| **Evaluation lane** | `inferred` Triggers: ambient group messages, listed bots, webhooks, emails not addressed to the agent | One **Router** session for the whole installation | `decide` with `accept` (Mandate `inferred`), only when the rule's mode is `auto` | Yes, but only after the gate admitted the candidate, and with quoted evidence |

Both lanes produce the same Tickets and Mandates, so everything downstream (relay, budgets,
checker, learning) is shared.

## 2. The gate

Plain code, a lookup table, no message text. It runs in the kernel (doc 02 §4). It reads the Person class (doc 03 §4),
`addressedToAgent`, whether the Thread has a live Ticket, and the Envelope source kind.

| # | Sender class | Addressed to agent | Thread has live Ticket | Result |
|---|---|---|---|---|
| 1 | `blocked` | any | any | `drop` (stored for audit only) |
| 2 | `owner`, `trusted` | yes | no | `explicit` → Desk |
| 3 | `owner`, `trusted` | yes | yes | `explicit` → Desk, always; the Desk routes any Ticket-bound note to the Ticket's durable inbox (§5) |
| 4 | `owner`, `trusted` | no | yes | `follow-up` → Ticket's durable inbox; the Desk is notified |
| 5 | `owner`, `trusted` | no | no | Policy table · default `inferred` |
| 6 | `known` | any | yes | `follow-up` (worker may hand back) |
| 7 | `known` | any | no | Policy table · default `ignore` |
| 8 | `bot-listed` | any | any | `inferred` at most; never `explicit` |
| 9 | any other bot | any | any | `drop` |
| 10 | `unknown` | yes (DM) | — | `pair` (doc 03 §4) |
| 11 | `unknown` | no | — | `ignore` |
| 12 | source `schedule` (routine) | — | — | `explicit` with the routine's standing-order Mandate. *As built (V28):* no Trigger is made; the kernel clock opens the routine's standing-order Ticket directly (doc 05 §8) |
| 13 | source `webhook:<hook>` | — | — | Policy table per hook (`gateway.gate.webhooks`) · default `inferred`; checked right after row 1, so a webhook is never `explicit` |
| 14 | *(proposed)* a watch changing state (doc 17 §3) | — | — | No Trigger, as row 12: the kernel clock opens the incident and, when the watch names a routine, that routine's standing-order Ticket. Nothing a probe reads can become `explicit` |
| 15 | *(proposed)* a reaction (doc 16 §5.5) | — | — | Never a Trigger for a model: settled in the kernel like a button press when it is the owner's reaction on one of daemon's messages; otherwise stored and ignored |

Rows 5, 7 and 13 are the only configurable cells; their defaults are the safe choice. This mirrors
the superagent's table (`src/policy.ts:168–211` there): bots can never make explicit requests, and
a sender not on the list never reaches the model unless policy says so.

The gate also applies **attention guards**: rate limit per Person, quiet hours (Outbox holds, the
gate still runs), and the kill switch (gate returns `hold` for everything except owner commands).

## 3. The Desk (conversation lane)

One dsh Session per **conversation burst** on a Thread, preset `os-desk` (D-30). The session is
reused while the last message is under T minutes old (Policy, default 30) and it holds fewer than N
messages (default 40); otherwise the next explicit message rotates it. Within a burst it is an
ordinary dsh session: tool results stay in context, and the Codex cache key (the dsh session id)
stays stable. Across bursts, continuity is the **Book** (§3.1) and the delivered tail, not the
transcript. Off switch: `desk.mode: burst | persistent`. In
**shared group channels** the key is Thread + Person, so each person gets their own Desk there.
This is Hermes's default on Discord (`group_sessions_per_user: true`): one person's long task
neither bloats nor interrupts another's. DMs are one Person per Thread anyway.

**Creation** follows dsh's own pattern in `createWebhookSession`
(`packages/experimental/webhook/src/session.ts:93–160`): resolve the agent preset, acquire its
scope, `ctx.agents.create({ sessionId, meta: { cwd, agentPreset }, agentOptions, setup })`, mount
the preset in `setup`, attach to a Workspace, set the permission preset and title, then
`agent.followup()`. Session ids are `desk-<threadId>-<n>` (DMs) or `desk-<threadId>~<personId>-<n>`
(shared channels), where `n` counts rotations; the binding lives in `os.db` (`session_bindings`).
**At rotation**, code renders the new session's first `followup` from the Book view (≤ 800 tokens),
the card and pinned facts, the delivered tail from `envelopes` + `outbox_items` (≤ 2,500 tokens) and
the new message; the previous session is archived. The Desk's model is whatever
the owner picks in dsh's model selector for that session (default `agent-default-model`), and the
memory subagents inherit it (doc 06 §6.1).

**What the Desk has**

| Has | Does not have |
|---|---|
| `reply` (purposes `ack`/`answer`/`result`/`question`, word-capped) | Shell, file writes, `sleep`, anything that waits > 5 s |
| `ticket_create`, `ticket_status`, `ticket_message`, `ticket_stop` | Direct platform send APIs |
| `memory_search`, `memory_ask`, `memory_remember` (owner-explicit facts only) | Tools that change Policy or identity |
| `book_note(entryId, text)`, `book_close(entryId)`, Book view | Background jobs |
| Read-only quick tools with short timeouts: web search; **owner's Desk only**: read file, session search | Read file and session search on **non-owner** Desks (W2-B) |
| **Owner's Desk only:** `propose_edit(repo, path, old, new)` (§3.2) | Writes to any checkout |
| `schedule_create`/`schedule_edit` (dsh `dsh-tool-schedule`), scoped to routines it created. *Not built, and superseded by the proposal below:* routines run on the kernel clock from owner files, so a dsh Schedule tool would bypass them | Ticket internals (baton files) |
| **Owner's Desk only, built (V43):** `daemon_status`, `config_change` | Changing a setting without the owner's Apply |
| **Owner's Desk only, proposed (doc 17 §4):** `routine_propose`, `watch_propose`, `site_adopt`: the Desk writes the file, the kernel compiles it and the owner approves the exact bytes | Creating any standing order itself |
| **Owner's Desk only, proposed (doc 16 §5.1):** `rule_propose`, for a standing instruction the owner states in conversation; it produces a lesson card | Making a rule live without the owner's Keep |

The Desk is the superagent's "router that never waits" applied per Thread: it never blocks the
Thread. Anything longer than a quick lookup becomes a Ticket. dsh's `dsh-guard-timeout-policy` and
a `tools/pre-execute` listener in `os-desk` enforce the no-wait rule (deny `sleep`, deny shell, cap
tool timeouts at 30 s), mirroring the superagent's guard (`src/app/sessions.ts:70–84` there).

**Reset.** `/new` forces a rotation. Memory and the Book carry over (doc 06); the transcript does
not. A burst session rarely reaches compaction; if it does, `dsh-compaction-basic` applies.

### 3.1 The Book

The Book holds open loops in both directions plus decisions, each with an exact quote: what the agent
owes (Tickets, promises), what the owner owes others, and what others owe the owner. Tables
`book_entries`, `book_events`, `book_inbox` (doc 08 §3). Writers: `ticket_create`, `book_note` and
`book_close`, a Level 0 verbatim regex over owner or trusted speakers, and Level 1 `commitments[]`
checked by the exact-quote validator (doc 06 §6.2); dates are parsed by code. Only owner or trusted
speakers can create entries; quoted or `known`-sender text never does. The Level 0 rules run in the
kernel at intake, as a gateway observer over each stored Envelope's own `text` (never `quoted`) for
`owner`/`trusted` senders; a request to daemon (`agent-owes`) counts only when the message was
addressed to it. That way the rule cannot see quoted or `known`-sender text by construction, needs
no session read, and is idempotent under boot replay (V10). **Offers:** at most one per
day, in the digest, from due or overdue entries, with no Mandate. `/book mute` turns them off.

The Book's value is not yet proven. If extraction precision (test 8) or offers (test 10) fail, the
Book shrinks to Ticket entries plus explicit entries.

### 3.2 Edits from chat (owner's Desk)

`propose_edit(repo, path, old, new)` has str_replace semantics (`old` must match exactly once). The
host checks that `repo` is in Policy `editableRepos` and builds the patch from the owner's file; the
**kernel** checks it (`git apply --check`), stores it and sends **one `result` item** with
`<ticket>.patch` attached and **Apply / Discard** buttons. On Apply the kernel runs `git apply` on the
stored bytes after a sha256 check (with `core.autocrlf=false`), as the owner. Apply or Discard is
answered with a second message rather than editing the first, so the exchange stays within two
messages (V16): the host runs models and must not write durable state, only the kernel can attach
files, and editing messages would need a new capability on every adapter. An edit that needs
execution becomes a `quick` Ticket in the hands world, seeded with the burst's delivered tail and the
files the Desk read in this burst (path and hash); it returns the same patch and buttons. Workers
never write the owner's checkout.

## 4. The Router (evaluation lane)

One long-lived dsh Session, preset `os-router`, that receives *candidate cards*, never raw
messages. A card is built by code from the Trigger: sender class, platform, thread title, the
message text inside a quoted data block, matched-rule hints, and the Thread's recent decision
history.

**One call decides several candidates**: `decide([{ triggerId, outcome, ruleJudgements, scope,
evidence }])`, each item succeeding or failing on its own (superagent `src/app/tools/main.ts:127`).

**Validation by code**, before a decision is stored:

- Every enabled rule is judged exactly once per candidate, matched or not; missing or repeated
  rules are rejected (superagent `src/policy.ts:40–46`).
- An `accept` needs at least one matched rule and quoted evidence for three facts: it targets this
  installation's scope, someone wants it done, and nothing is left to design (`src/policy.ts:50–53`).
- The rule's accept mode is applied *after* the model's judgement: `off` → not considered,
  `observe` → stored as `would-accept`, `auto` → Ticket created.

*As built (V29):* each `inferred` Trigger becomes an **Eval** in the kernel (`evals`, one per
offer, under one Policy revision). It is judged only against the rules not `off` whose `sources`
cover its Thread (`<platform>:<chat>` with `*`, matched to the chat id or title; `webhook:<hook>`);
with none, code closes it as `no-rule` and the Router never sees it, so ambient traffic outside every
rule costs no model call. The Router claims cards under a lease (`router.claim`); an Eval offered
`maxAttempts` (3) times without a valid decision closes as `failed`. Evidence quotes are exact parts
of the message, case and whitespace aside. An `auto` accept opens a Ticket whose requester is the
first matched `auto` rule (Mandate `inferred`, `matched_rules` = every matched `auto` rule, the
rule's scope and budget), with **no ack**, since nobody asked; its result goes to the owner as a
`digest` item (`deliverTo: owner`, the default) or to the source Thread (`deliverTo: thread`), and
follow-ups on the source Thread reach its inbox (gate rows 4 and 6).

**Rules** are owner-authored entries in the Policy:

```yaml
# <OS_HOME>/policy/rules.yaml — compiled into an immutable Policy revision on save
- id: ops-incidents
  description: A teammate reports a production outage or failing deploy in #ops.
  sources: [slack:#ops, telegram:group-ops]
  mode: observe              # off | observe | auto
  ticketClass: task
  scope: Investigate and summarise; no writes outside the ops repo.
  budget: { weeklyPct: 1.5 }       # weekly-% of the allowance (doc 05 §10)
  deliverTo: thread
- id: dependabot-patch
  description: Dependabot opens a patch-level bump in a repo listed here.
  sources: [github:deepseek/*]
  mode: auto
  ticketClass: task
  scope: Run tests; comment results; never merge.
```

**The router never waits.** It has no shell, no file tools and no memory tools, only `decide`,
`ignore`, `stop_ticket` and read-only lookups of Ticket and Thread state. Reports and finished jobs
arrive as messages, so it ends its turn when idle.

## 5. Tickets and Mandates

```ts
interface Ticket {
  ticketId: TicketId
  class: 'quick' | 'task' | 'campaign'
  title: string
  requester: PersonId | { routine: RoutineId } | { rule: RuleId }
  threads: ThreadId[]                   // threads this Ticket subscribes to (durable inbox)
  mandate: Mandate                      // immutable
  budget: Budget
  createdAt: number
  // stage is DERIVED from reports, never stored as the source of truth
}

interface Mandate {
  strength: 'explicit' | 'inferred' | 'standing-order'
  policyRevision: number
  scope: string                         // natural-language scope, shown to the worker as a matched rule
  sender: PersonId | null
  matchedRules: RuleId[]
  grantedAt: number
}

type Stage = 'queued' | 'running' | 'waiting-person' | 'checking' | 'parked' | 'ready' | 'failed' | 'stopped'
```

- **Immutable Mandate.** A scope change needs a new Ticket (or an explicit `scope-extend` request
  answered by the requester, which creates a child Ticket with its own Mandate).
- **Derived stage.** Stage is computed from stored reports (leg reports, checker verdicts,
  approvals) as in the superagent (`src/core/stage.ts:9–20`), so a restart never loses where a
  Ticket was.
- **Three ways to end authority:** the work ends (Mandate stays valid and resumable), the requester
  or owner stops it (withdrawn), or revalidation fails on resume (revoked).
- **Policy change mid-flight:** Evals running under the old revision are discarded and their
  Triggers re-queued; live Tickets accepted under a changed rule get a notice, not a cancellation
  (half-finished work is worse); ended Tickets revalidate before they resume
  (`src/core/tickets.ts:200–208, 257, 311` there).
  *As built (V30):* only a revision that changes `router.rules` discards Evals (other revisions,
  such as caps or routes, leave them); every pending Eval is then re-queued under the new
  revision, and the Router's late answer to a discarded card is refused. Each live Ticket a
  changed rule opened gets one `notice`; a rule Ticket resumes only while each matched rule is
  still `auto` and unchanged since its grant, else it is revoked.

**Durable inbox (replaces fan-out).** A Ticket-bound note, whether routed by the Desk with
`book_note` or by gate row 4, is written to the Ticket's entry inbox in `os.db`, with no Eval and no
new authority. The next leg's ritual `followup` carries every unseen note, and `followup` wakes the
session. `inject` is used only into a *running* leg, and the note stays unseen until the leg's
handoff acknowledges it through a host tool, so nothing is injected into a disposed session. A
requester's note resumes a parked or `waiting-person` Ticket. **Hand-back.** The worker can return a
message it judges out of scope with a one-sentence reason; once no Ticket owns it, it takes a fresh
gate pass as an ordinary message.

**Contract revisions.** Done criteria are `{text, quote?}`; each `quote` is substring-checked
against the requester's own messages, and an unquoted criterion is shown as "(assumed)". A reply that
changes them bumps `contractRev`; the checker enforces the latest revision, and a change after a pass
reopens the Ticket. Revisions per Ticket are capped in Policy, so a requester cannot reopen finished
work indefinitely.

## 6. Reply discipline

Every outbound message passes `ctx.gateway.enqueue()`, which enforces:

| Purpose | When | Word cap | Max per Ticket |
|---|---|---|---|
| `ack` | A request was accepted; names what will be done and renders the done criteria (quoted, or marked "(assumed)") | 60; 90 for `task`/`campaign` | 1 (idempotency key) |
| `answer` | A direct question was answered (Desk) | 150 (chat), configurable | — |
| `result` | Work finished: outcome, where artifacts are, what was not done | 150 + links/files | 1 per Ticket end |
| `question` | A person must decide something; one concrete question | 80 | 1 open at a time |
| `alert` | Owner-only: budget hit, repeated failure, adapter down | 60 | rate-limited |
| `digest` | Folded summary at a scheduled time | 250 | 1 per digest slot |

Progress updates are refused by code: there is no purpose for them. The superagent uses 100 words
for chat replies and 30 for routing notes (`src/infra/text.ts:3–4` there); daemon uses slightly
larger caps for the Desk because chat answers are the product. All caps live in Policy, so tuning
them is a revision, not a code change.

**Severity** decides *when* something reaches a person:

| Severity | Delivery | Used for |
|---|---|---|
| `interrupt` | Now, even in quiet hours (owner only) | Kill-switch confirmations, security alerts, blocking questions on `interrupt`-class standing orders |
| `next` | Now, unless quiet hours; then held. A reply to the Person's own message (`replyToEnvelopeId` set) goes even in their quiet hours; only unprompted items wait (V11) | Acks, answers, results of explicit requests, ordinary questions |
| `digest` | Folded into the next digest | Results of inferred and routine work, would-accept summaries, learning reports |

## 7. Attention budget and metering

The panel's first number is **attention spent**: messages that reached a person per day, split by
purpose and severity, with a target per Person (default: owner ≤ 15/day outside answers to their
own questions). When a Person's budget is exhausted, `next` items from inferred and routine work
drop to `digest`. Explicit answers are never throttled.

Each Ticket records its own attention cost (messages sent, questions asked, approvals requested).
That number feeds the learner (doc 07): a lesson that cuts questions without cutting quality is a
gain.

*Proposed (doc 16):* the short loop spends attention only where the owner started it. A correction
costs two messages (the "Noted" reply and one lesson card), at most `learner.short.cardsPerDay` (3)
cards a day; lessons the agent proposed itself wait in a list and one digest line. A standing answer
adds a button to a question that was being asked anyway and removes that question from then on. The
weekly scorecard reports questions and messages per delivered Ticket with their counts, so the
targets in this section become numbers the owner sees (doc 16 §8).

## 8. Prompts (shape, not final text)

| Preset | Prompt structure (stable prefix first, for cache) |
|---|---|
| `os-desk` | Persona and attention rules → reply purposes and caps → how to open Tickets (classes, scope, quoted done criteria) → trust ladder → card and pinned facts (labelled data) → at rotation: Book view and delivered tail → the burst |
| `os-router` | Routing-only role → the rule list with modes → evidence requirements → candidate cards (quoted data) |
| `os-worker` | Ticket scope as a matched rule → leg ritual (doc 05 §4) → baton paths → reporting schema with `human_action` → trust ladder |
| `os-checker` | Skeptical evaluator role → the Ticket's contract → hard thresholds → "test like a user" → verdict schema |

Personas are dsh `dsh-persona` rows mounted inside each preset (`packages/preset/persona`), so each
role has its own identity without changing the global prompt.

*Proposed (doc 16 §3):* a worker's start prompt gains the **brief** before the ritual: the site
sheet and the house rules in scope, rendered once by code and recorded.
The owner's Desk gets the house rules whose surface is `chat` in its context slot, beside the
memory block. The checker gets the site sheet's commands and limits only; the Router gets nothing.

## 9. Tests that define "done" for this layer

1. A listed bot message never produces an `explicit` Trigger, whatever its text says.
2. A rule in `observe` mode with a yes judgement produces a `would-accept` record and zero outbox
   items.
3. Changing a rule from v7 to v8 while an Eval runs discards that Eval and re-queues its Triggers;
   a live Ticket gets one notice; an ended Ticket from that rule fails revalidation on resume.
4. The Desk's `reply` refuses a progress update (no matching purpose) and a 200-word ack.
5. A follow-up on a Thread with a live Ticket reaches the Ticket's inbox, and the next leg's ritual,
   without creating an Eval.
6. A Desk tool call to `sleep 60` is denied; a shell call is absent from the tool list.
7. **Routing (W5).** 20 scripted DMs during a live campaign with no leg running: 20 Desk replies
   within 10 s, every note in the next leg's ritual, 0 losses.
8. **Book extraction.** 60 fixture messages: precision ≥ 0.85 and 0 entries from quoted or
   `known`-sender text.
9. **Follow-ups.** 30 scripted follow-ups referring to *undelivered* tool results (file lines, search
   hits): within a burst, correct within 2 points of a long-lived Desk; across a forced rotation,
   reported, and if more than 30 points worse the default T rises to 120 min. 30 cross-day references
   graded by cited entry id or quote: at least the long-lived baseline minus 10 points, else rotation
   is dropped and the Book kept.
10. **Offers.** Over 4 weeks, if more than 50% of offers are dismissed or ignored, offers go off.
11. **Cost.** A scripted 80-message day reports uncached and cached tokens separately and the
    weekly-% spent. Burst must cost no more than a long-lived Desk under both 100% and 10% cache
    weights, else `desk.mode` defaults to `persistent`.
12. **Edit path.** A chat edit uses at most 2 outbound messages; the applied patch equals the
    attached `.patch`; no outbound item contains a `127.0.0.1` link.
