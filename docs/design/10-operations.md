# 10 · Operations

How daemon is installed, kept running, observed and recovered on the owner's Windows 11 machine.

## 1. Install shape

```text
C:\deepseek\
├─ deepseek-harness\      # dsh checkout, pinned commit, NOT modified
├─ .tools\node24\          # portable Node 24.22.2 (dsh needs ≥ 24.9)
├─ daemon\                 # daemon monorepo, local git (owner, Q4): kernel, supervisor, hands-daemon,
                           #   packages; built through Phase 8 (PROGRESS.md; how to build, test
                           #   and run it live: daemon\.claude\skills\verify\SKILL.md)
└─ research\               # this design
```

Profile creation as first planned (as built, `node packages/bundle/src/install-cli.ts` in the
daemon repository does this, writes only `~/.daemon`, and can be run again safely):

```bash
# from C:\deepseek\deepseek-harness, with Node 24 on PATH
pnpm dsh plugin --profile daemon add file:C:/deepseek/daemon/packages/bundle
pnpm dsh --profile daemon --dump-config        # inspect the composed tree
pnpm dsh --profile daemon web --no-open         # host with Web UI on 127.0.0.1:3080
```

The `daemon` profile stacks `dsh-base`, `dsh-web-app` and `@daemon/bundle`. The daemon host runs with
its own `DSH_HOME` (`~/.daemon`), so it shares no sessions, storage or Schedule with the owner's own
dsh in `~/.dsh`; its Web UI uses a port other than 3080, or is off. Both point credentials-local at
the one `~/.dsh/.credentials.yaml`, so a token refresh runs under the store's cross-process lock.
Owner patches go in `~/.daemon/profiles/daemon/cordis.patch.yml`, like today's `web` profile patch
(which sets the `openai-codex` route and `gpt-6.1-sol`).

**One elevated install (one UAC prompt; doc 14 Q16).** A single transaction:
1. creates the standard local account `dsh-hands`, with a random password held only by Task
   Scheduler;
2. adds an outbound-block firewall rule for that account's SID, so the kernel's loopback proxy is
   its only egress;
3. installs the pinned, prebuilt runtime to `C:\Program Files\daemon\runtime\` (admin write,
   Users read and execute); supervisor, kernel and host run from there, which also shortens boot;
4. creates `C:\ProgramData\dsh-hands\` with a protected DACL (`dsh-hands` Modify on `homes\` and
   `tickets\`, the owner read);
5. registers the startup tasks (§2). Running from source keeps the existing gotcha: dsh must
start with cwd = repo root, or tsx/esm resolution of `@deepseek-ai/cordis` breaks.

## 2. Supervisor

A small plain-Node program (`daemon/supervisor/`), not a Cordis plugin and not reachable from any
agent tool.

| Duty | How |
|---|---|
| Start the kernel and host | Spawns the kernel first, then the dsh host (`--profile daemon`, `DSH_HOME=~/.daemon`) from the prebuilt runtime with the portable Node 24 |
| Health | Polls kernel and host health every 30 s (kernel: storage writable, adapters connected, clock ticking; host: process liveness, V4). The kernel separately calls the host down after 6 s without its 2 s heartbeat (doc 03 §5) |
| Restart | On exit or 3 failed health checks: restart the failed process with backoff 5 s → 5 min. A host restart does not touch the kernel, so intake and outbox keep running. After 5 restarts in 30 min, stay down and alert through the kernel outbox (or a minimal direct Telegram call if the kernel itself is down) |
| Boot audit | Before workers start: the group-level read-grant check on secret paths, protected runtime and source folders, PATH unchanged (doc 09 §6). Any failure → workers do not start, one alert |
| Stop file | `~/.daemon/os/supervisor/STOP` present → the supervisor stops the host (`taskkill /T /F`) at its next tick and holds it down, keeping the kernel up (V5: no paused-boot mode). Also the way to force a host kill under the S4U task, where `taskkill` from the desktop is denied |
| Logs | Captures kernel and host stdout/stderr into rotated files (10 × 20 MB) |
| Run as | Windows Task Scheduler tasks **at boot, "run whether the user is logged on or not" (S4U)** + "restart on failure": the supervisor as the owner's user, the hands daemon as `dsh-hands`. The **supervisor itself** is the task's long-lived process; see the note below. If the S4U environment cannot run the stack (Phase 0 boot test), the fallback is a stored-password task, a secret at rest covered in doc 09 §5 |

**Stopping (V7).** `supervisor.stop()` stops the children cleanly (the kernel writes `kernel.stop`).
If the supervisor itself is killed, Windows kills the kernel and host with it (Node spawns children
in a kill-on-close job object): no orphans, but no clean kernel stop either. `os.db` is WAL and
crash-safe, so a hard stop loses no committed data.

**Windows Task Scheduler note (from Hermes).** Hermes starts its gateway from a scheduled task
through a hidden `wscript.exe` `.vbs` launcher, so no console window exists to receive a close
event at logon. It documents the catch: *RestartOnFailure covers the launcher, not the gateway*.
Task Scheduler sees only the launcher's exit, so a gateway killed later stays down
(`hermes-agent/website/docs/user-guide/messaging/index.md` §Windows). daemon avoids this by making
the supervisor the process Task Scheduler watches. The supervisor never exits while healthy, and it
restarts the dsh host itself. A hidden-window launcher is still worth copying so the supervisor and
host get no console.

The first-boot time matters: starting from source took about 1.5–2 minutes to print the Web UI
address in this session. The prebuilt runtime shortens this, and the kernel accepts Telegram updates
within seconds while the host is still starting (it answers with the restart ack). Health checks on
the host start after a 3-minute grace period.

**Sleep.** The machine is a laptop, asleep about 41% of the time. Nothing answers while it sleeps.
`/status` and the bot description state the measured P(awake) by hour; after wake the kernel replays
the backlog in order and emits one catch-up line per missed routine occurrence. Wake on AC is
opt-in. An always-on chat lane needs a second host (doc 14 Q18).

**A second machine (2026-11-10).** A second install now runs on the owner's always-on Linux VPS
(systemd units in place of the boot task; the web UI and panel behind a link-key gate). It shares
nothing with the laptop's install, so today the owner has two assistants. Doc 17 §8 lists what
that leaves open (one brain, the Linux worker principal, a Linux `exec`) and the owner's choice
(Q29).

## 3. Observability

| Signal | Source | Where it shows |
|---|---|---|
| Session transcripts | dsh session logs | Web UI (every Desk, router, leg and checker session is a normal dsh session) |
| Traces and metrics | dsh `product-telemetry-otel` / OTel subsystem (`docs/subsystems/otel.md`) | Local collector if configured |
| OS events | `os/*` events → `os.db` ledger + JSONL archive | Panel |
| Spend | `os.db` budget tables | Panel, `/status`, digest |
| Health | Supervisor `/os/health` | Panel header, alert on failure |

## 4. The panel

v0 is a loopback page (`@daemon/panel`, `http://127.0.0.1:3091`, a supervisor child) with no build:
inline HTML/JS under a strict CSP, data from kernel RPC `panel.state`, `panel.trace` and
`panel.pause`, auth by a token file in `<OS_HOME>/panel/` passed in the URL fragment (V21). A dsh
Web Client plugin can wrap the same kernel RPC later. It answers only the superagent's three
questions (`docs/005-panel.md` there). Healthy states take no space.

| Question | Shows |
|---|---|
| **Does anything need me?** | Open questions and approvals, parked Tickets with the reason, would-accept records waiting for review, pairing requests, learner review items |
| **Is the system healthy?** | Only problems: adapters down, Outbox failures, budget near cap, memory degraded, watchdog halts, drift alarms |
| **What happened to this one item?** | Search by Ticket (id or 8+ character prefix), Thread, Person, routine, question or message: Trigger → gate row → Decision/Mandate → legs and reports → contract revisions and sign-off → tasks and passes → checks (result, head, code runs, audit, failed criteria) → compactions and flush → outbox items → ledger entries, each naming its dsh session |

Plus four numbers in the header: attention spent today, spend today vs cap, running Tickets, items
held.

*Proposed additions (docs 16 and 17), each under the question it answers:*

| Question | Adds |
|---|---|
| Does anything need me? | Open incidents; lessons waiting for Keep or Discard; routine and watch proposals waiting for Apply |
| Is the system healthy? | Failing watches and watches that cannot run; self-watches as incidents with how long each has lasted |
| What happened to this one item? | For a Ticket: the brief its legs were shown (facts and rules by id). For a rule: its card, exposures and marks. For a watch: its runs and incidents |
| (new) Is it getting better? | The scorecard and the week's friction classes (doc 16 §7–§8) |

## 5. Kill switch

| Action | Effect | Undo |
|---|---|---|
| `/pause all` (owner) or panel **Pause** | Clock stops; legs cancelled at the next safe point; Outbox held; gate returns `hold` | `/resume` |
| `supervisor/STOP` file | Host stopped or booted paused | Delete file |
| Quarantine (skill, routine, rule, Person) | Removed from all reads now | Unquarantine in panel |
| Budget `0` | Everything parks with reason `budget` | Raise budget |

## 6. Backups and recovery

| What | How | Frequency |
|---|---|---|
| `~/.daemon/os/` (`os.db`, policy, routines, library, archive) and `C:\ProgramData\dsh-hands\tickets\` (batons) | Copy to a backup folder or OneDrive, excluding `raw/` older than 30 days | Daily (a routine) |
| dsh storages (SQLite) | SQLite online backup of `os-*` domains | Daily |
| Library | Is a git repo; push to a private remote if the owner wants | On each admission |
| Memory | Included in the `os.db` backup (memory tables live there) | Daily |

Restore order: stop host → restore storages and `os/` → start host paused → check panel → resume.

*Not built (found 2026-11-10):* nothing in this section exists; the repository has no backup code.
*Proposed (D-42, doc 17 §7):* the daily backup is a kernel job, not a routine (a routine would
spend model quota to copy files): `VACUUM INTO` a snapshot of `os.db`, copy the policy, routine and
watch files, bundle the library, write a manifest, keep seven daily and four weekly copies,
optionally mirror them, verify one a week, and fail a self-watch when the newest is over 26 hours
old. Credentials and keys are never in a backup.

## 7. Upgrades

- **dsh** is pinned to a commit (C-1). Upgrading means: pull to a new commit in a scratch checkout,
  run the daemon test suite (unit, integration and the security suite with fake adapters) against
  it, then switch.
- **daemon** upgrades go through the same tests; Policy and prompt changes are revisions, not code.
- **Session format**: dsh migrates session logs forward on write-open and never rewrites old
  generations (`docs/architecture.md` §Session log), so rollback to an older dsh may not read new
  sessions; back up before an upgrade.

## 8. Runbooks

| Symptom | Check | Fix |
|---|---|---|
| No replies in Telegram | Panel health: adapter state; supervisor log | Token revoked → update credential; network → wait for backoff |
| "Provider is not configured: openai-codex" | Credentials plugin enabled in the `daemon` profile? | The `headless` profile disables credentials by design; replay profile must re-enable it with a patch (`- id: credentials` / `disabled: false`), as already noted in the dsh setup memory |
| Codex auth errors after using Codex CLI | Refresh-token rotation conflict (C-4) | Re-import the grant; consider a separate grant for daemon |
| Campaign not progressing | Ticket view: last leg report, watchdog events | Parked for budget/blocker → answer or raise budget; repeated crashes → read leg session |
| Too many messages | Attention panel by purpose | Lower caps, move rules to digest, check for a loop |
| Learner admitted something bad | Ledger | Roll back the entry (lineage rollback) |
| Workers do not start; "boot audit failed" alert | Supervisor log: which secret path or folder failed | An installer added a group read grant or re-created a folder with an unprotected DACL → remove the grant or re-run the elevated install's ACL step |
| Legs stall with model errors while the host restarts | Hands daemon reports the leg alive | Expected: model calls resume when the host's model broker returns |
| A leg's fetch is refused | `egress_log` in the panel | Add the host to the Ticket's Mandate allowlist, or deliver the file another way |
| *(proposed)* A rule made work worse | `/lessons`: the rule's exposures and marks | It is suspended by code after harm marks; `/skill rollback <name>` removes it for good |
| *(proposed)* A worker keeps tripping over the same thing | The site sheet in the Ticket's trace; the week's friction classes | A missing tool: install it, the next probe picks it up. A wrong command fact: it retires when the lockfile changes, or `/site remove` and adopt again. daemon's own fault: "Draft a fix" |
| *(proposed)* A watch keeps flapping | `/watches`: state changes in the last day | Raise `failAfter`, or fix the probe; it is muted to digest after `watches.flapPerDay` |
| *(proposed)* A watch says "cannot run" | The reason in `/watches` | A missing site folder, a disconnected platform or, after Q16, a missing read grant for the worker principal on the site folder |

## 9. Cost envelope (in weekly-% of the allowance, to be measured)

Every figure is weekly-% of the Plus allowance, computed from the published credit table (doc 05
§10, D-32). A token budget alone means different things per model: on the owner's logs a token on
Astra costs about 5× the quota of one on Sol.

| Activity | Driver | Measured anchor |
|---|---|---|
| Desk chat | Bursts × (one rotation request of ~11k uncached + ~1.9k mean uncached per step); ~90% of input is cached within a burst | A scripted 80-message day is doc 04 test 11 |
| Router | Only inferred candidates; batched | — |
| Campaigns | Dominant cost; bounded by per-Ticket budgets | Agentic coding: 6.6–8.2M input tokens per active 30 min; a 6-hour campaign ≈ 35% of a week (debate estimate) |
| Checker (same Codex route) | One check per `done` claim, at high effort; counts against the same limits as workers | — |
| Consolidate replays | Bounded by the learning budget (doc 14 Q7) | — |
| Memory Level 1 (deriver, ask, dream) | Same route as the Desk; its own daily budget (doc 14 Q7); Level 0 costs nothing | — |

The owner's own Codex CLI shares the same allowance and has already reached 100% of a 5-hour window
on its own, before daemon exists. The weekly window is 0.156 of the 5-hour window. The choice of
default model (Terra costs half of Sol per token; Astra 5×) moves every number in this table.
