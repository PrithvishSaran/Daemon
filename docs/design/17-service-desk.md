# 17 · The service desk

What daemon is for, said as a product: **an IT department for one developer.** Docs 02–07 describe
an engine (gateway, attention, relay, memory, learner). This document describes the services that
engine should offer, names the three pieces that are missing (sites, watches, and asking for both
from chat), and says how daemon looks after itself and after more than one machine.

**As built (2026-11-10):** accepted by the owner; §2–§7 built as Phase 10 (`C:\deepseek\daemon`, branch `phase-10`) with
deviations V47 (watch probes through a hands-daemon `watch` op) and V48 (quiet weeks unreported; one starter card).
§8 (more than one machine): Q29 is answered (dual), and §8.4 is replaced by the design in doc 18, which is not built.
`PROGRESS.md` lists what is not yet built.
**As built, Phase 10b (2026-11-10, branch `phase-10b`):** the rest of §5 (`ci`, `cert`, `up`, the
`then` routines, setup's "Starter services") and §7 (`host`, `quota-health`, `boot-audit`), with
deviations V54–V57. Test 9 now also holds for skills: a worker's `projects` scope matches its
Ticket's site (`DAEMON_SITE`), and a replay of a site's Ticket records the site (G9 closed).

**Status: proposed 2026-11-10. Nothing in this document is built** unless a row says "built".
Requirements covered: R-I1 to R-I6 (doc 01). Decisions: D-38 to D-42 (doc 13). Owner questions:
Q26 to Q30 (doc 14). Build plan: doc 12 Phases 10 and 11.

## 1. What a developer wants from an IT department

| The developer says | daemon's mechanism | Status |
|---|---|---|
| "Fix this small thing." | Desk → `propose_edit`, or a `quick` Ticket | Built (Phases 1–2) |
| "Do this piece of work and show me it works." | `task` or campaign, a checker, the result as a branch or a patch | Built (Phases 2, 4; V41, V42) |
| "Answer a question about my stuff." | Desk, memory, read-only tools | Built (Phases 1, 3) |
| "Watch the team chat and my pull requests." | Router rules in observe or auto mode; the GitHub adapter | Built (Phases 5, 7) |
| "Do this every morning." | Routines (doc 05 §8) | Built from a file; **from chat: §4** |
| "Tell me when it breaks." | **Watches: §3** | Proposed |
| "And look into it when it does." | Watch → incident → a standing-order Ticket: §3.5 | Proposed |
| "Set yourself up for this repository." | **Sites and adoption: §2**; the starter pack: §5 | Proposed |
| "Remember how I like things. Don't make me repeat myself." | Pinned facts, the Book; house rules, field notes, standing answers (doc 16) | Built; doc 16 proposed |
| "What did you do this week? Are you getting better?" | Daily digest; **the weekly report: §6**; the scorecard (doc 16 §8) | Digest built; report proposed |
| "Keep yourself running and backed up." | Supervisor and boot task; **self-watches and the backup job: §7** | Supervisor built; rest proposed |
| "Don't burn my quota. Don't spam me." | Budgets in weekly-%; reply purposes and caps | Built |
| "Keep my secrets away from the code you run." | The worker principal (D-28) | Built as scripts; the elevated install waits for the owner (Q16) |
| "Be reachable when my laptop is asleep." | **§8** | Open |

Two things in this table cost nothing while all is well, and that is the point of both. A watch is
checked by code, so a healthy system spends no quota on being watched (C-11). And field notes are
measured by code, so a fresh worker starts knowing the machine instead of spending steps finding
out.

**Not this:** simulated departments, job titles or personas for the same model. A service here is a
mechanism with a test, not a character.

## 2. Sites

A **site** is a place work happens (D-38). There are two kinds.

| Kind | What | Identity |
|---|---|---|
| `machine` | The computer this install runs on | One per install, from `os.yaml`'s install id. As built: one row named `machine` with no install id (`kernel/src/sites/sites.ts`); doc 18 §2.2 adds it |
| `repo` | A folder the owner works in, usually a git repository | A unique short name (`daemon`), its resolved path, and the machine it is on |

A site is what facts, rules, watches and work are scoped to:

- Field notes are stored per site (doc 16 §4).
- A house rule or a skill can be scoped to `sites: [daemon]`.
- A watch names its site.
- A Ticket on an attached folder (V41, V42) carries that folder's `site_id`.

**This closes G9.** Today a skill's `projects` scope is matched against the folder name of the
worker's git root, and a background worker's folder is always `work`, so a scope can only tell the
owner's own repositories from everything else. With sites, the relay passes the site name to the
worker process (`DAEMON_SITE`, beside `DAEMON_TICKET_CLASS`) and scopes match on it. A Ticket with
no attached folder belongs to the machine site only.

### 2.1 How a folder becomes a site

| Way | What happens |
|---|---|
| **Implicitly**, the first time a folder is attached to a Ticket | A site row is created with the folder's name, not yet adopted. The cheap probes run (layout, declared commands). Nothing is asked |
| **`/adopt <folder> [as <name>]`**, or the owner asking the Desk ("set yourself up for C:\deepseek\daemon") | Adoption, below |

The folder must pass the checks attachment already makes (`kernel/src/tickets/attach.ts`): inside a
Policy `tickets.attachRoots` root after resolving links, and never overlapping daemon's own homes.

**Adoption** is one short exchange, one question at a time (doc 04 §6):

1. The kernel registers the site and runs the site probe (no model).
2. One `result` message: the site sheet as measured, and one question as buttons, the folder mode
   to use from now on: "Work in it directly" / "On a copy" / "Ask each time". The press is stored
   as a standing answer (doc 16 §6).
3. The reply to that press names the watches from the starter pack that fit what was measured
   (§5), with "Turn on" / "Not now" / "Find the commands".
4. "Find the commands" is optional: one `quick` Ticket that looks for the repository's build, test
   and lint commands and proves each as a command criterion of its contract. The ones that pass
   become `verified` command facts. It is the only step of adoption that costs model quota.

`/sites` lists each site with its path, the number of live facts, its watches, open incidents and
the last work done there. `/site remove <name>` retires its facts and switches off its watches; the
history of Tickets stays.

### 2.2 Sites and the worker principal

After the elevated install (Q16), workers run as `dsh-hands`, which can read nothing under the
owner's profile. A site folder then needs grants for that account: Modify for direct mode (as V42
already notes) and Read & Execute for probes and watches. daemon does not grant these itself:
changing access rights is a security change and stays with the owner. Adoption prints the exact
command for the owner to run and reports, by a probe, whether the grant is in place.

## 3. Watches

A **watch** is a check that code runs on a schedule and that speaks only when its state changes
(D-39). It is the missing sibling of the routine:

| | Routine (doc 05 §8) | Watch |
|---|---|---|
| What runs on the clock | A model: a `quick` or `task` Ticket every time | Code: one probe |
| Cost while nothing is wrong | A Ticket's quota, every occurrence | No model call |
| Speaks | Every occurrence (a brief, a report) | Only on a change: it broke, or it recovered |
| Good for | "Write me a morning brief" | "Tell me when the tests on main go red" |

### 3.1 The file

A watch is a file `<OS_HOME>/watches/<id>.md`: YAML front matter, then notes for the owner. Like a
routine, it is a standing order, and it exists only by the owner's hand (§4).

```yaml
---
id: daemon-suite
title: daemon's test suite
site: daemon
timing: { kind: daily, at: "07:00" }
probe: { kind: command, run: "pnpm check", timeoutSeconds: 600 }
expect: { exit: 0 }
failAfter: 1
deliver: { severity: digest }
then: { routine: fix-red-suite, maxPerWeek: 2 }
---
Why this watch exists. These notes are for the owner and are never shown to a model.
```

The kernel compiles the files as it compiles routines (same timing kinds: `cron`, `daily`,
`weekly`, `every`, `at`; a broken file is not loaded and raises one alert per broken version).

### 3.2 Probe kinds

| Kind | Parameters | Runs in | Result | `expect` |
|---|---|---|---|---|
| `command` | `run`, `timeoutSeconds` (≤ 900), optional `extract` (a regular expression with one capture group, read as a number) | The hands world, through the hands daemon's `exec`, in the site's folder | Exit code, a hash and the tail of the output, seconds, the extracted number | `exit: 0`, `outputMatches`, `number: { max \| min }`, or `changed: false` (fires when the output hash changes) |
| `git` | `check: uncommitted-age \| unpushed-age`, `maxDays` | The hands world, fixed commands | Days | `maxDays` |
| `deps` | — (the package manager comes from the site's `layout` fact) | The hands world, a fixed audit command per manager, through the egress proxy | Advisory counts by severity | `high: 0`, `critical: 0` |
| `http` | `url`, `method: GET \| HEAD`, `timeoutSeconds` | The kernel | Status, milliseconds, body hash, one JSON field | `status`, `maxMs`, `json: { path, equals }` |
| `tls` | `host`, `port` | The kernel | Days until the certificate expires | `minDays` |
| `disk` | `path` | The kernel | Free GB | `minGb` |
| `file-age` | `path` (inside a site or `<OS_HOME>`) | The kernel | Hours since the newest match changed | `maxHours` |
| `github-checks` | `repo`, `branch` | The kernel, read-only, with the GitHub platform's token (only when that platform is connected) | The combined state of the branch head's checks | `state: success` |
| `self` | `what` (§7) | The kernel | daemon's own health | Built in |

Rules for probes:

- A `command` probe's line comes from the watch file, so it is the owner's own command. It runs as
  the worker principal with no credential and with egress only through the proxy (D-28), in the
  site's folder. Until the Q16 install the hands world runs as the owner (V17), so until then a
  watch command has exactly the reach of a command the owner types.
- An `http` probe sends no body, no custom headers and no credential in this version. Its host is
  named in the owner's file; it does not use the workers' egress allowlist.
- A probe that **cannot run** (timeout, site folder missing, platform not connected, no network)
  has the result `unknown`. It never counts as healthy and never as a failure. Three in a row
  produce one digest line naming the watch and the reason, the same rule as "name unreadable
  sources" for routines (doc 05 §8). *Proposed (doc 18 §5.4):* a run that did not happen because
  the watch's site is a remote machine that is offline is not counted toward those three; the
  owner gets one line per site instead.

### 3.3 State, and when a watch speaks

```text
            failAfter consecutive fails                recoverAfter consecutive oks
   ok ───────────────────────────────────► failing ───────────────────────────────────► ok
        (an incident opens; deliver; then)            (the incident closes; one "recovered" line)
   unknown results change nothing; three in a row are named once
```

- **Runs are silent.** Each run is stored (`watch_runs`, kept 30 days); only a change of state
  reaches the ledger and a person.
- **`failAfter`** (default 2; 1 for slow daily probes) and **`recoverAfter`** (1) keep a single
  blip from opening an incident.
- **Flapping:** more than `watches.flapPerDay` (4) changes in 24 hours mutes the watch to digest
  for a day, with one notice.
- **Sleep:** after a wake each due watch runs once. Missed runs are not listed: a watch reports
  the state now, not the past (unlike a routine's catch-up line).
- **Kill switch:** nothing runs while paused.
- **Severity** per watch: `digest` (default), `next`, or `interrupt`. `interrupt` is for the few
  things worth waking the owner for and is never set by a proposal from chat without the card
  saying so in words. Quiet hours and the attention budget apply as for any unprompted item (doc 04
  §6–§7).

In gate terms a watch is like a routine (doc 04 §2 row 12): it makes no Trigger, and nothing it
reads can become an `explicit` request.

### 3.4 Incidents

An **incident** is the time a watch spent failing: opened on `ok → failing`, closed on
`failing → ok`, with the probe's value at both ends (`incidents`). One watch has at most one open
incident, so a thing that stays broken produces one message and one Ticket, not one per run. The
panel's "Does anything need me?" lists open incidents; the weekly report counts them and the hours
each took to recover (§6).

### 3.5 From a watch to work

A watch may name a routine to run when it fires: `then: { routine: <id> }`. That routine's file has
`timing: { kind: on-watch }`, a new timing kind that never fires on the clock.

- The kernel opens the routine's Ticket with a `standing-order` Mandate that records the Policy
  revision, the routine revision and the watch revision. The scope is the routine's own text.
- The incident's probe output (the last 4 KB) is attached to the Ticket as a quoted data block. It
  can contain anything (a CI log, a web page), so it is rung-5 data and never part of the scope.
- The Ticket works on the watch's site, with that site's standing folder mode (on a copy when none
  is set).
- When the probe is a `command`, code adds it to the Ticket's done criteria ("`pnpm check` exits
  0"), so the checker's code run decides whether the fix worked.
- **The probe closes the incident, not the Ticket.** A Ticket that reports done while the probe
  still fails leaves the incident open, and the next run says so.
- One Ticket per incident; at most `then.maxPerWeek` (2) per watch.

## 4. Asking for routines, watches and sites from chat

Editing YAML in a folder is a poor way to tell an assistant "check my CI every morning", and
impossible from a phone. The owner's Desk gets three tools: `routine_propose`, `watch_propose` and
`site_adopt` (D-40). They follow the pattern `config_change` and `propose_edit` already use.

1. The Desk writes the complete file text and calls the tool.
2. The **kernel** compiles it with the real compiler. A file that would not load is refused back to
   the Desk, with the compiler's message. A proposed `command` line also passes G1's danger scan
   (pipe-to-shell, disabled verification, forced pushes, secret handling; `kernel/src/learner/g1.ts`):
   a hit is refused. The owner can still write such a file by hand; a model cannot propose it.
3. The kernel stores the bytes and sends one `result` item: a summary written **by code from the
   compiled file** ("Runs `pnpm check` in `daemon` every day at 07:00. Tells you in the digest when
   it starts failing. Then runs routine `fix-red-suite`, at most twice a week."), the file attached
   as `<id>.md`, and **Apply / Discard**.
4. On Apply the kernel writes the stored bytes (sha256 checked) to `routines/` or `watches/`,
   author `owner-button`. It replaces an existing file only if the card said "Replaces the current
   file" and attached the difference.

The invariant from the build ("the owner writes these files; nothing else can create a standing
order", `kernel/src/routines/compile.ts`) becomes: **a standing order exists only by the owner's
hand, which is either their own edit of the file or their Apply press on the exact bytes.**

Commands (kernel, owner only): `/watches`, `/watch on|off <id>`, `/routines`,
`/routine on|off <id>`, `/sites`, `/adopt`. Switching one off from chat is recorded in `os.db` and
does not edit the owner's file.

## 5. The starter pack

Ready-made files the owner can switch on, from setup ("Starter services") or at adoption. Each is
an ordinary file once switched on, and can be edited or deleted.

| Id | Kind | What it checks or does | Default timing | Speaks at | Optional `then` |
|---|---|---|---|---|---|
| `suite` | watch · `command` | The site's `check` or `test` command exits 0 | daily 07:00 | digest | `fix-red-suite`: fix on a branch, with the command as a criterion |
| `ci` | watch · `github-checks` | The default branch's checks are green | every 30 min | next | `explain-red-ci`: read the failing job's log and summarise; no writes |
| `deps` | watch · `deps` | No high or critical advisories | weekly, Mon 09:00 | digest | `bump-vulnerable`: a branch with the lockfile updated, the suite as a criterion |
| `uncommitted` | watch · `git` | No uncommitted change older than 3 days | daily | digest | — |
| `unpushed` | watch · `git` | No unpushed commit older than 3 days | daily | digest | — |
| `disk` | watch · `disk` | At least 10 GB free on the site's drive | every 60 min | next | — |
| `cert` | watch · `tls` | At least 14 days left on a host the owner names | daily | next | — |
| `up` | watch · `http` | A URL the owner names answers 200 | every 5 min | next | — |
| `morning-brief` | routine | The doc 05 §8 example | weekdays 07:30 | next | — |

Adoption suggests only what fits what was measured: `suite` when the site has a `check` or `test`
command fact, `deps` when it has a lockfile, `ci` when the GitHub platform is connected and the
remote is on github.com.

**As built (V54):** `cert` and `up` are offered when the site itself declares a public https URL
(`package.json` `homepage`, a GitHub Pages `CNAME`, or a Fly.io `app`), read from files; the
origin remote and default branch for `ci` come from `.git` files (`origin/HEAD`, else `main` or
`master`). `suite`, `ci` and `deps` carry their routine at `maxPerWeek: 1`, so a failure that stays
costs at most one Ticket a week. The card has one line per watch naming its routine, cut to the
`result` word cap (found live: the full summaries were 201 words, over the cap of 150).

## 6. Incidents and the weekly report

Once a week, in the first digest of the week, the owner gets one `digest` item composed **by code**
(no model call), within the digest word cap (the numbers below are made up):

```text
Week 46 · daemon
Work: 11 delivered (7 quick, 3 task, 1 campaign); first pass 7 of 9; 1 stopped.
Incidents: 2 opened, 2 closed (longest 3 h 10 m: daemon-suite). Failing now: none.
Learning: 2 rules kept, 1 promoted, 0 suspended; 41 field notes live.
Friction: sandbox refused child processes 14 times in 9 legs.   [Draft a fix]
Spend: 6.2 weekly-% (worker 4.9, checker 0.8, desk 0.4, other 0.1). Messages to you: 38.
```

The numbers are the scorecard's (doc 16 §8) and follow its honesty rules. The full report is on the
panel and in `daemon_status` section `report`. The "Draft a fix" button is doc 16 §7.

## 7. daemon looks after itself

An IT department that cannot keep its own systems up is not one. Three parts.

**daemon's repository is site number one.** Adopted as `daemon`, with the `suite` watch on it
(`pnpm check`) and, if the owner chooses (Q27), `selfWork: true`, which enables the "Draft a fix"
button. The first user of every service in this document is daemon itself.

**Self-watches.** Built-in watches of kind `self`, always on, with no file. The first three already
exist as lines in the panel's health list (`kernel/src/panel/state.ts`), which shows a problem only
while it lasts; the rest are new. As watches they all open and close incidents, so the weekly
report can say how often each happened and for how long.

| `what` | Fails when |
|---|---|
| `adapter:<platform>` | An enabled platform adapter is not running |
| `outbox` | A message failed to send in the last 24 hours |
| `clock` | The kernel clock is not ticking |
| `host` | The host restarted five times in 30 minutes (doc 10 §2). As built (V56): `watches.hostRestartsPerDay` (5) restarts in 24 hours, from the supervisor's `state.json`, or the supervisor gave up |
| `quota-health` | The quota unit's health check fails (doc 05 §10) |
| `boot-audit` | The hands boot audit failed (doc 09 §6) |
| `storage` | Less than `watches.selfMinGb` free on the drive holding `<OS_HOME>`, or the WAL file over its limit |
| `backup` | The newest backup is older than 26 hours, or its weekly verification failed |
| `grant` *(proposed, doc 18 §6.4)* | The last model request was refused for authentication |

**Backups as a kernel job (D-42).** Doc 10 §6 planned backups as "a routine", which would spend
model quota to copy files, and none is built. The backup is plain code on the kernel clock, daily
at `backup.at` (04:30):

1. `VACUUM INTO` a snapshot of `os.db` (a consistent copy; the kernel is the only writer, D-31; to
   confirm with `node:sqlite` when built).
2. Copy `os.yaml`, `gateway.yaml`, `owner.yaml`, `policy/`, `routines/`, `watches/`.
3. A `git bundle` of the skill library.
4. A manifest with sizes and sha256 for every file.

It goes to `<OS_HOME>/backups/<date>/`, and is mirrored to `backup.mirror` when that is set (a
second drive or a synced folder; the owner's choice, Q28). Seven daily and four weekly copies are
kept. Once a week the newest snapshot is opened read-only and `PRAGMA integrity_check` is run.
**Never included:** the credential store (it is not daemon's file), `kernel/rpc.key`,
`panel/token`, Ticket worktrees, and session logs unless `backup.sessions` is on.

## 8. More than one machine

### 8.1 What is true today

- The primary install is a Windows 11 laptop that is asleep about 41% of the time (C-12). Nothing
  answers while it sleeps (doc 10 §2).
- Since 2026-11-10 a second install runs on the owner's Linux VPS (Ubuntu 24.04, systemd units, the
  web UI and panel behind a link-key gate). It has its own `~/.daemon` and `os.db`, and a copy of
  the owner's Codex credential record (C-13).

### 8.2 What that leaves open

| Problem | Why it matters |
|---|---|
| **Two brains.** Two Books, two memories, two libraries, two ledgers; nothing is shared | The owner has two assistants that do not know what the other was told |
| **One grant, two refreshers** | Both installs refresh copies of one token; either can force the other to log in again (C-4) |
| **A bot token has one consumer** | Two installs polling one Telegram bot conflict, and two Discord sessions on one token would both answer (platform behaviour to confirm when built). The channels can live on one install only |
| **No worker principal on Linux** | D-28 is designed for Windows (a local account, a DACL, a per-SID firewall rule). Without it workers run as the service user (as V17 on Windows before Q16), which can read `os.db` and the credential copy. From the design; not checked on the VPS |
| **Contract checks are Windows-only as built (G10)** | The hands daemon's `exec` starts Windows PowerShell by full path (`hands-daemon/src/exec.ts`), so command criteria, `baton_run` and reproductions have no Linux path. Found by reading the code; not run on the VPS |

### 8.3 The rule, and the choice

**One brain (proposed).** Exactly one install owns identity, the Book, memory, the library, the
ledger and the channels. Any other machine is a **site** of that install, not a second assistant.

Which machine is the brain is the owner's decision (Q29):

| Option | What it gives | What it costs |
|---|---|---|
| **A. The laptop is the brain; the VPS is only watched** (`up` and `cert` watches) | Simplest; secrets stay at home | Sleep stays unsolved: nothing answers at night |
| **B. The VPS is the brain; the laptop is a site** | Chat, routines, watches and the digest work around the clock. Work on the laptop's folders runs when it is awake and queues, with an honest ack, when it is not | The grant and the bot tokens live on an internet-facing machine that also hosts another application. Needs the Linux worker principal, a Linux `exec`, and remote hands (§8.4) |
| **C. A porch: the VPS holds only the channels** (intake, outbox, acks; no model, no grant) and passes Triggers to the laptop when it is awake | Messages are never lost and are acknowledged at once; only bot tokens are exposed | Nothing is *answered* while the laptop sleeps; a sync protocol between two kernels |

The owner already asked to keep copy mode for the case where daemon runs in the cloud against local
folders (V42, `PROGRESS.md`), which is option B's shape. The recommendation is B, built in the
order of §8.4, and A until then: switch the VPS install's chat adapters off so there is one brain
now.

**Owner's answer to Q29 (2026-11-10): dual.** Each install is the brain of its own deployment (the
VPS when daemon is hosted there, the laptop when it runs only locally), and a bot token is
connected on one install only. §8.4 was first left undesigned and then designed on the owner's
request: doc 18 (proposed 2026-11-10, not built).

### 8.4 Option B in outline

**Superseded by doc 18 (2026-11-10)**, which is the design pass; the adversarial debate planned
here was not held. The outline is kept as what that design started from. Its item 2 is already
built (V50).

1. **Linux worker principal.** A system user for workers whose home is not readable by the service
   user's group and which cannot read `os.db` or the credential store; an `nftables` rule on that
   uid allowing only the kernel's loopback proxy; the same boot audit, failing closed. The Linux
   counterpart of `install-hands.ps1`.
2. **A Linux `exec`.** `/bin/sh -c` in place of PowerShell, with the same environment scrub, time
   limit and process-tree kill (closes G10).
3. **Move the brain.** Copy `<OS_HOME>` from the laptop's backup (§7) to the VPS; connect the
   channels there; switch the laptop's adapters off.
4. **Remote hands.** The laptop runs only a hands daemon and a small connector that **dials out**
   to the brain (the laptop opens no port), authenticated by a per-site key enrolled with a pairing
   code typed on the laptop. Tickets on laptop sites wait in a new stage reason, `site-offline`,
   and the ack says so ("Your laptop is asleep; this starts when it wakes").
5. **Constraint:** remote hands run only as the worker principal. A brain on the internet must
   never be able to run commands as the laptop's owner, so option B needs the Q16 install on the
   laptop first.

## 9. Policy

| Setting | Default | Meaning |
|---|---|---|
| `sites.list.<name>` | — | `path`, `folderMode`, extra `egressAllow` hosts, `selfWork` |
| `watches.enabled` | `true` | The watch clock runs |
| `watches.minEveryMinutes` | 5 | The shortest `every` (15 for `command` probes) |
| `watches.flapPerDay` | 4 | State changes in a day before a watch is muted to digest |
| `watches.unknownAfter` | 3 | Runs that could not happen before the owner is told |
| `watches.selfMinGb` | 5 | Free space under which the `storage` self-watch fails |
| `backup.at`, `backup.mirror`, `backup.sessions` | `04:30`, `null`, `false` | The backup job |
| `report.weekly` | `true` | The weekly report |

## 10. Security

| Surface | Guarantee | Depends on | Residual |
|---|---|---|---|
| A watch file | It is a standing order by the owner's hand: their edit, or their Apply press on the stored bytes | The kernel being the only writer of proposals; the card's summary being composed by code from the compiled file | The owner applying a command they did not read. Until Q16 a `command` probe runs as the owner |
| Probe output | It is data: stored, hashed, compared by code; shown to a model only as a quoted block on a `then` Ticket, never in a scope | The Ticket's scope coming from the routine file alone | A hostile log can still mislead the worker inside its Mandate, as any file it reads can |
| `http` and `tls` probes | No credential, header or body leaves the machine | The probe code | The request itself reveals that the owner watches that URL |
| Sites | A folder becomes a site only inside `tickets.attachRoots` and never over daemon's homes | `attach.ts`'s existing checks | — |
| Backups | No credential or key is in a backup | The fixed list of what is copied | The mirror holds memory and conversation text; a synced folder sends them to that provider |
| Remote hands (§8.4; designed in doc 18 §9) | The brain can make a site run commands only as the worker principal | The Q16 install on the site; the per-site key | A compromised brain can spend quota and run worker-level commands on every site. Where a folder is offered for direct mode it can also change files the owner later runs (doc 18 §9.2) |

Tests S19 to S21 are in doc 09 §8. S22 to S27 are proposed in doc 18 §9.3.

## 11. Cost

| Part | Model calls |
|---|---|
| Site probes, watch runs, incidents, the weekly report, self-watches, backups | None |
| Adoption | None; one `quick` Ticket only if the owner presses "Find the commands" |
| A `then` Ticket | One Ticket per incident, under the routine's budget and `maxPerWeek` |
| Proposing a watch or routine from chat | The Desk turn the owner started |

A watch every five minutes is 288 runs a day and zero weekly-%. The same check as a routine would
be 288 Tickets.

## 12. Tests that define "done" for the service desk

1. **Silent while healthy.** A watch whose probe passes 100 times creates no outbox item, no
   ledger entry beyond its compile, and no `spend` row.
2. **One incident.** A probe that fails 50 runs in a row opens one incident, sends one message and
   opens at most one `then` Ticket; when it passes again the incident closes with one "recovered"
   line.
3. **Unknown is not healthy.** A watch whose site folder is missing reports "cannot run" once after
   three runs and never reports `ok`.
4. **Flap guard.** Six state changes in a day produce at most `flapPerDay` deliveries and one mute
   notice.
5. **Sleep.** After eight hours asleep a five-minute watch runs once on wake and lists nothing
   missed.
6. **The probe decides.** A `then` Ticket that hands off done while the probe still fails leaves
   the incident open.
7. **Apply writes the stored bytes.** A watch proposed from chat appears as a file only after the
   owner's Apply, byte-identical to the attachment; a trusted Person's press is ignored; a file
   that does not compile never reaches a card.
8. **Adoption.** `/adopt` on a folder outside `tickets.attachRoots` is refused; on a valid one it
   yields a site, measured facts and one message, with zero model requests.
9. **Site scope.** A rule scoped to site A is in the brief of a Ticket on A and absent from one on
   B and from a background Ticket (closes G9).
10. **Backup.** The nightly backup opens read-only with `PRAGMA integrity_check` = ok, contains no
    file from the excluded list, and the `backup` self-watch fails when the job is stopped for a
    day.

Live exit for Phase 10: a week on the owner's install with at least three watches on, zero
weekly-% spent by healthy runs, one forced failure opened and closed as a single incident, and the
first weekly report delivered.

## 13. Not in scope

- Remediation without a standing order. A watch only reports unless the owner's file names a
  `then` routine.
- Managing other people's machines, user accounts or networks. One owner, their machines (N-3).
- Running as administrator or root anywhere, or changing access rights. daemon prints the command
  and the owner runs it.
- Secrets management. Credentials stay in dsh's store (doc 09 §5); daemon never reads a secret into
  a model's context.
