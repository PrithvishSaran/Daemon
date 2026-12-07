# 08 · Data model

Entities, identifiers, storage, events and on-disk layout. Components in docs 03–07 refer
to the names defined here.

## 1. Identifiers

| Id | Format | Example |
|---|---|---|
| `PersonId` | `p_` + 10 base32 | `p_7k2m9qx4ta` |
| `AccountId` | `${platform}:${platformUserId}` | `telegram:123456789` |
| `ThreadId` | `${platform}:${chatId}[:${threadId}]` | `telegram:-100123:45` |
| `EnvelopeId`, `TriggerId`, `TicketId`, `CandidateId`, … | uuid v7 (time-ordered) | `0193…` |
| dsh `SessionId` | Role-prefixed | `desk-telegram:42`, `desk-discord:9001:77~p_7k2m9qx4ta` (shared channel, per Person), `router`, `leg-<ticketId>-3`, `check-<ticketId>-1`; memory subagents use dsh's own child ids |
| `PolicyRevision` | Positive integer, monotonic | `8` |
| `SiteId` *(proposed)* | `s_` + 10 base32; a site also has a unique short name | `s_4f8k2m9qxa`, `daemon` |
| `WatchId`, `RoutineId` | The file's `id`: `^[a-z0-9][a-z0-9-]{0,62}$` | `daemon-suite` |

## 2. Entities

```text
Person 1──* Account
Person *──* Thread            (participants)
Thread 1──* Envelope 1──1 Trigger 1──0..1 Decision
Decision(accept) 1──1 Ticket 1──1 Mandate
Ticket *──* Thread            (subscriptions)
Ticket 1──1 BookEntry 1──* BookEvent, 1──* InboxNote
Person 1──* BookEntry         (owed by / owed to)
Ticket 1──* Leg 1──0..1 LegReport
Ticket 1──* CheckReport
Ticket 1──1 Baton (directory)
Ticket 1──1 Budget 1──* SpendRecord
Thread 1──* OutboxItem 1──0..1 DeliveryReceipt
Session(dsh) *──1 Ticket | Thread | Router
Candidate *──* Episode(session seq ranges)
Candidate 1──* Replay
Skill 1──* SkillRevision ──* LedgerEntry (lineage)
Policy 1──* PolicyRevision 1──* Rule
Routine 1──* RoutineRevision 1──1 kernel clock entry

Proposed (docs 16 and 17):
Site 1──* SiteFact
Site 1──* Ticket               (a Ticket on an attached folder; else the machine site)
Session(leg | desk burst) 1──1 Brief *──* SiteFact | Skill(form rule)
Skill(form rule) 1──* RuleMark (good | harm, with the Ticket or burst)
Candidate 1──0..1 LessonCard 1──1 OutboxItem
Watch 1──* WatchRevision 1──* WatchRun
Watch 1──* Incident 1──0..1 Ticket (through the routine the watch names)
```

## 3. Storage

**One SQLite database, `<OS_HOME>/os.db`, opened with Node's built-in `node:sqlite`** (WAL mode,
**one writer: the kernel**, D-31). The kernel is a model-free process; the dsh host opens `os.db`
`readOnly` (verified across processes for the same user, with `-shm` pre-created) and changes state
only by kernel RPC; hands-world workers open no handle at all. This follows the superagent prototype, which keeps its domain
aggregates, key-value state, settings history and channel outbox in one SQLite file through
`node:sqlite` `DatabaseSync` (`dsh-superagent-prototype/src/app/store.ts:1–2`), with explicit
schema versions and migrations (`src/app/migration.ts` there).

Why not dsh `storageDomain`: its domains are schema-validated key-value stores whose reads come
from validated in-memory state (`packages/storage/storage-domain/README.md`). That suits settings,
but intake, outbox and tickets need multi-row transactions ("store the Envelope and its Trigger
together"), ordered queries ("next unsent item on this Thread") and unbounded history. dsh
`storageDomain` is still used for small, settings-like state that dsh UI pieces may want to read
(`os-config`: paths, routes, quiet hours).

| Table group | Tables | Contents | Retention |
|---|---|---|---|
| Identity | `persons`, `accounts`, `pairing_codes`, `person_lists` | Person class, accounts, pairing codes, allow/block lists | Forever (pairing codes 1 h) |
| Intake | `envelopes` (unique `dedupe_key`), `triggers`, `threads`, `thread_participants` | Envelope metadata (raw payload on disk), Trigger class and status | Envelopes 30 days, then archived to JSONL |
| Outbox | `outbox_items`, `delivery_receipts` | Items, state, attempts, idempotency keys (unique) | Sent items 7 days, then archived |
| Policy | `policy_revisions`, `rules` | Compiled rules, caps, routes, prices, quiet hours | Forever (immutable revisions) |
| Work | `evals`, `decisions`, `tickets`, `mandates`, `ticket_criteria`, `ticket_events`, `ticket_threads`, `legs`, `leg_reports`, `leg_bearers`, `checks`, `questions`, `session_bindings` | Work records; session ↔ Ticket/Thread bindings (including Desk rotation number); per-leg bearers with their role (`worker`/`checker`); each check's kind (`signoff`/`verdict`), contract revision and hash, head commit, code runs, verdict, judgement and audit flag | Closed Tickets 90 days, then archived |
| Baton (V23) | `baton_contracts`, `baton_tasks`, `baton_progress`, `baton_handoffs`, `baton_flushes`, `baton_compactions` | Contract revisions (frozen and hashed by trigger once signed), task ledger (`passes` settable only with `checked_by = 'check:<id>'`, by trigger), progress log, handoffs, memory flush, compactions per leg (doc 05 §2) | With the Ticket |
| Book | `book_entries`, `book_events`, `book_inbox` | Open commitments both ways and decisions, each with exact quote, source message id and code-parsed due date; per-entry durable inbox with `seenAt` (doc 04 §3.1, §5) | Closed entries 90 days, then archived |
| Budget | `spend`, `budgets`, `quota_scale`, `quota_readings` | Spend records and caps in weekly-% per Ticket, day, role and tier; learned scale `s` per day and model; `used_percent` readings (doc 05 §10) | 400 days |
| Egress | `egress_log` | Every hands-world proxy request: Ticket, host, path hash, bytes, allowed or refused | 90 days |
| Memory | `mem_messages`, `mem_facts`, `mem_episodes`, `mem_cards` (+ FTS5 indexes), `suppressions`, `capture_cursors` | Captured text, facts of every kind incl. pinned, episodes, cards, forget suppressions, per-session cursors (schema in doc 06 §4) | Until forgotten |
| Learner | `candidates`, `replays`, `replay_runs`, `rejected`, `skill_meta` | Learner state | Candidates 90 days after decision |
| Ledger | `ledger` (append-only, insert-only trigger) | Ledger entries (doc 07 §8) | Forever; mirrored to `ledger.jsonl` |

Proposed tables (docs 16 and 17; none exists). As built, the learner group also holds
`learn_episodes`, `capture_queue`, `skills`, `skill_loads`, `learn_entries`, `consolidate_runs` and
the `evolve_*` tables (migrations 0017, 0018, 0021).

| Table group | Tables | Contents | Retention |
|---|---|---|---|
| Sites | `sites`, `site_facts` | Each machine and repository with its name, path and settings; typed facts with kind, key, value, source (`probe`, `declared`, `observed`, `verified`), times seen, `verified_at`, `expires_at`, status (`active`, `retired`); unique on site, kind and key (doc 16 §4) | Retired facts 400 days |
| Briefs | `leg_briefs` | Per session: the Ticket, the ids of every fact and rule shown, token count, hash of the rendered text (doc 16 §3) | With the Ticket |
| Rules | `skills` gains `form` (`procedure`, `rule`), `surface` (`work`, `chat`) and the statuses `trial` and `suspended`; `SkillScope` gains `sites`; `rule_marks`; `lesson_cards` | A rule's good exposures and harm marks with their Ticket or burst; each card with its candidate, outbox item and state (`offered`, `kept`, `discarded`, `expired`) (doc 16 §5) | Marks with the rule; cards 90 days |
| Feedback | `feedback` | The owner's 👍 and 👎: outbox item, Ticket or burst, value, source (`reaction`, `command`, `button`) | 400 days |
| Standing | `decision_log`; standing answers themselves are Policy | Each answered question of a keyed class: class, key, answer (doc 16 §6) | 400 days |
| Scorecard | `scorecards` | One row a week: the numbers of doc 16 §8 and the friction counts of §7, as computed | Forever |
| Watches | `watches`, `watch_runs`, `incidents` | Compiled watch files with revision, state, streak and mute; every run with result and value; incidents with the value at open and close and the Ticket opened (doc 17 §3) | Runs 30 days; incidents forever |
| Proposals | `file_proposals` | A routine or watch file proposed from chat: the stored bytes, sha256, the outbox item, state (`proposed`, `applied`, `discarded`) (doc 17 §4) | 90 days |
| Backups | `backups` | Each backup: time, path, bytes, manifest hash, verification result (doc 17 §7) | With the copies kept |

Writes that must be atomic share one transaction, and each is one kernel RPC: Envelope + Trigger;
Decision + Ticket + Mandate + Book entry; LegReport + next Leg; Outbox send-state transitions;
capture insert + cursor advance. Workers cannot read or write the database: `dsh-hands` is absent
from the protected profile DACL (D-28).

## 4. Ticket stage derivation

Stage is computed, never stored (doc 04 §5):

```text
stopped          if a Stop record exists
failed           if the latest LegReport is 'crashed' and restarts ≥ maxRestarts, or budget-exhausted without park
parked           if a Park record (budget, blocker, repeated check failure) is newer than the latest Resume
waiting-person   if an open Question or Approval exists for the Ticket
checking         if a Check is running
ready            if the latest CheckReport passes every contract criterion
running          if a Leg is running
queued           otherwise
```

## 5. Outbox item lifecycle

```text
queued ──send──► sending ──ack──► sent
   ▲               │ error
   └── backoff ────┘ (attempts < max) ──► failed (attempts == max) ──► alert
queued ──kill switch / quiet hours──► held ──resume──► queued
```

## 6. Mandate lifecycle

```text
(grant) ──► live ──work ends──► ended-valid ──person writes & revalidation passes──► live
              │                     │
              │ stop                └─ revalidation fails ──► revoked (message goes to the gate)
              ▼
          withdrawn
policy change while live ──► notice only (no state change)
```

## 7. daemon events (Cordis)

Declared by daemon packages through declaration merging, each with an `@mode` tag as dsh requires
(`docs/cordis-primer.md` §Dispatch Modes).

| Event | Mode | Payload | Producers → consumers |
|---|---|---|---|
| `os/trigger` | serial | Trigger | Intake → Gate |
| `os/gate` | waterfall | `{ trigger, decision }` | Gate → policy extensions (can only narrow) |
| `os/decision` | emit | Decision | Router, Desk → Tickets, panel |
| `os/ticket` | emit | `{ ticketId, change }` | Tickets → Relay, panel, learner |
| `os/leg` | emit | `{ ticketId, leg, phase }` | Relay → watchdog, panel |
| `os/check` | emit | CheckReport | Relay → Tickets, learner |
| `os/outbox` | emit | `{ itemId, state }` | Outbox → panel |
| `os/budget` | bail | `{ scope, next }` | Budget meter → Relay (bail = stop) |
| `os/memory-recall` | waterfall | `{ request, items }` | Memory → trust filter, suppressions |
| `os/policy` | emit | `{ revision }` | Policy → Router (discard and re-queue), Tickets (notices) |
| `os/ledger` | emit | LedgerEntry | Ledger → panel, drift monitor |

Model-visible effects of these events always go through dsh session events (`agent.inject`,
`agent.followup`), never only through `os/*` events, so the log stays the source of truth (P7).

## 8. On-disk layout

```text
~/.dsh/                         # the owner's own dsh (unchanged); holds .credentials.yaml
~/.daemon/                      # DSH_HOME of the daemon host (separate from ~/.dsh, W10)
├─ profiles/daemon/             # dsh profile: package.json (bundles), cordis.patch.yml (owner patches)
├─ sessions/…                   # daemon host session logs
├─ storages/…                   # dsh storage backends (daemon uses them only for os-config)
└─ os/                          # <OS_HOME>
   ├─ os.db                     # daemon state (node:sqlite, WAL) ── the kernel is the only writer
   ├─ os.yaml                   # install id, owner Person, paths, routes (non-secret)
   ├─ policy/rules.yaml         # owner-edited; compiled to policy revisions in os.db on save
   ├─ routines/*.md             # standing orders (doc 05 §8)
   ├─ watches/*.md              # (proposed) watches: checks run by code (doc 17 §3)
   ├─ backups/<yyyy-mm-dd>/     # (proposed) nightly snapshot of os.db, policy, routines, watches, library (doc 17 §7)
   ├─ kernel/rpc.key            # per-boot key for the kernel pipe handshake (V1)
   ├─ panel/token               # panel access token (URL fragment)
   ├─ local/{inbox,outbox}/     # local file adapter (testing and the owner's terminal chat)
   ├─ library/                  # admitted skills (git repo)  ── learner writes
   ├─ learn/
   │  ├─ replays/<id>/          # frozen replay inputs
   │  ├─ eval/                  # holdouts, canaries ── NOT readable by agent sessions
   │  └─ runs/<date>/           # replay outputs, JSON reports
   ├─ raw/<platform>/<yyyy-mm>/ # raw inbound payloads (audit)
   ├─ archive/*.jsonl           # archived domain history, ledger.jsonl
   └─ supervisor/               # stop file, health state, rotated kernel and host logs
C:\Program Files\daemon\runtime\  # pinned prebuilt dsh + bundles (admin write, Users RX); host,
                                  #   kernel and supervisor run from here (protected DACL)
C:\ProgramData\dsh-hands\        # protected DACL: dsh-hands Modify on homes\ and tickets\, owner read
├─ homes\<ticketId>\              # DSH_HOME of each hands-world child (profiles\ junctioned read-only)
├─ tickets\<ticketId>\work\       # the worktree (git); the baton itself is kernel rows (V23)
└─ sessions\<date>-<title>-<id>   # junction to that Ticket's work\, plus <name>.patch results (V41)
                                  # until the Q16 install: ~/.daemon/hands/{homes,tickets} (V17)
```

Sandboxing: worker sessions run as `dsh-hands`, which has no read or write access to `~/.dsh`,
`~/.daemon`, `~/.codex` or `os.db` (absent from the protected profile DACL), and dsh's ACL sandbox
gives each leg `workspace-write` on its own worktree only. `learn/eval/` is therefore unreadable to
every worker (doc 09 §6).
