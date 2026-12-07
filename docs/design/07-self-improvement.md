# 07 · Self-improvement (the Ratchet Loop on dsh)

How daemon gets better with use without silently getting worse. This applies the Ratchet Loop
(`../prior/01-ratchet-loop-self-improvement-spec.md`) to dsh. The rule: **experience flows outward
to slower loops without restriction; any change that flows back into the live agent crosses a
gate.**

Requirements covered: R-S1 to R-S4.

**Read with doc 16.** This document is the slow, statistical loop. It is built (Phases 6 and 8) and
its gates work, but one developer does not feed it: the first live correction from the owner was
turned into the right lesson by one reflection and then rejected by replays of unrelated coding
work (`PROGRESS.md` E16), and the install had three replay sources in all. Doc 16 (proposed
2026-11-10) adds a short loop beside this one, for the evidence a single owner does produce every
day: what code can measure, and what the owner says and approves. Nothing in doc 16 loosens G1–G7.

## 1. What can improve

| Target | Example | Where it lives | Loop that may change it | Gate |
|---|---|---|---|---|
| Pinned facts (T3) | "Owner prefers PowerShell" | `os.db` `pinned_facts` | Capture (explicit only) | G1 |
| Skills (T4) | "How to cut a dsh release on Windows" | Skill library | Consolidate | G1–G3 |
| Skill scope | Narrow a skill from "all repos" to "repos with pnpm" | Library `meta.json` | Consolidate | G1–G3 |
| Prompt sections | Desk wording, ritual steps, checker rubric | prompt revisions in `os.db` | Evolve | G1–G7 + owner approval |
| Policy defaults | Word caps, compaction thresholds, stall timers | Policy revisions | Evolve proposes, owner decides | Owner |
| Harness code | A new tool, a better watchdog | Git repo of daemon | Evolve proposes as PR | Human review |
| Weights | — | — | Not in scope (N-2) | — |
| Field notes *(proposed)* | "`pwsh` is not installed here"; "this repository's check command is `pnpm check`" | `os.db` `site_facts` | The Measure lane: probes and outcomes read by code (doc 16 §4) | GM |
| House rules *(proposed)* | "Before handing off as done, run the check command and report its exit code" | Skill library, `form: rule`; delivered by the brief | The Ask lane: an owner correction, a card, Keep (doc 16 §5) | G1, GO, GL |
| Standing answers *(proposed)* | "Always work in `C:\deepseek\daemon` directly" | Policy revisions | The owner's press on a question asked three times the same way (doc 16 §6) | Owner |
| Harness code, sooner *(proposed)* | A fix for the week's top friction class | A branch in the owner's daemon repository | A campaign the owner starts with one press, under daemon's own suite (doc 16 §7) | Human review |

## 2. Four loops on dsh

| Loop | Timescale | Runs where | dsh pieces used |
|---|---|---|---|
| **Act** | seconds | Desk, worker and checker sessions | Session log (trace), skills tool, `agent.inject` for memory and scoped skills |
| **Capture** | minutes after an episode | Host plugin `@daemon/learner`, reflection in a short headless or in-process session | `session/event`, `ctx.sessionQuery` (+ `dsh-session-query-sqlite` FTS) |
| **Consolidate** | nightly while idle | Schedule-triggered; replays as `dsh headless` child processes | `ctx.schedule`, headless profile, sandbox, worktrees, permission presets |
| **Evolve** | weekly or on demand (Phase 8) | Separate eval harness outside the agent's write access | Same, plus a locked evaluator repo |

Always on across all four: the **ledger** with lineage rollback, **origin labels** on every piece
of text, and the **drift monitor**.

*Proposed (doc 16 §2):* beside these four, two lanes that need no replay because their evidence is
of a different kind. **Measure** (seconds): code measures a fact and code admits it. **Ask**
(minutes): the owner approves an exact text and live use is then watched. The four loops above are
the third lane, **Prove**.

## 3. Act: trace and origin labels

The dsh session log already records every step, tool call and result, so the trace is free. daemon
adds origin labels, using dsh's merge-extensible `MessageSourceMap`
(`packages/llm/llm/src/message.ts:110`, "each producer declares its own `kind`"):

```ts
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    gateway: { kind: 'gateway'; platform: PlatformId; personId: PersonId; trust: PersonClass;
               envelopeId: EnvelopeId; form: 'message' | 'follow-up' | 'notice' }
    relay:   { kind: 'relay'; ticketId: TicketId; leg: number; form: 'ritual' | 'restart' | 'notice' }
    memory:  { kind: 'memory'; provider: 'honcho' | 'local'; itemIds: string[]; form: 'notice' }
    learner: { kind: 'learner'; form: 'notice' }
  }
}
```

One exception (D-12): the owner's own Desk messages keep `source.kind: 'user'`, so dsh features
that key on user-authored text (Auto review's instruction roles, dsh-honcho's capture filter) treat
them correctly. Their gateway provenance (platform, envelope, Person) is recorded in the origin
projection instead. Everyone else's messages use `gateway`.

Tool results already carry a `tool` source; web and file content are labelled by the tool that
produced them. A sidecar projection (`@daemon/origin`, via `ctx.sessionProjections`) indexes each
message seq to its origin class (`owner`, `trusted`, `known`, `bot`, `web`, `file`, `tool`, `memory`,
`agent`), so Capture and the scanners can ask "where did this sentence come from?".

**Skill load tracking.** A `tools/result` observer on the `skill` tool records which skills each
session loaded, so outcomes can be credited to them.

## 4. Capture

**Triggers** (events, with a counter as fallback):

| Event | Detected by |
|---|---|
| Person corrected the agent | Desk message after an agent reply, classified as a correction (cheap model call) or matched by `/wrong` |
| Failure then recovery | A tool error or checker fail followed by success on the same task |
| New multi-step workflow succeeded | Ticket `ready` with ≥ N tool calls and no loaded skill covering it |
| Loaded skill proved wrong | Session loaded skill S, then failed or was corrected on S's topic |
| Checker rejection | CheckReport with fails, then a later pass |
| Fallback | Every 25 Desk exchanges or 10 completed Tickets with no capture |

**Steps** (Ratchet Capture):

1. **Segment** the episode: Desk exchanges by the dsh *exchange* boundary (`docs/glossary.md`
   §exchange); Tickets by Ticket.
2. **Assign credit**: a short reflection session reads the episode (via `ctx.sessionQuery`, bounded
   context) and marks the steps that mattered.
3. **Reflect into one delta**: one candidate against one skill or one pinned fact, never a rewrite.
4. **Stage**: write a Candidate with counters at zero. Nothing goes live.

```ts
interface Candidate {
  candidateId: CandidateId
  kind: 'skill-add' | 'skill-refine' | 'skill-scope' | 'pinned-fact'
  target?: SkillId
  delta: string                  // the rule or patch text
  scope: { projects?: string[]; taskClasses?: string[]; toolsets?: string[] }
  sourceEpisodes: { sessionId: string; seqRange: [number, number] }[]
  check: string                  // what would show it works (a replay criterion)
  origins: OriginClass[]         // origin labels of every text span the delta was derived from
  status: 'staged' | 'testing' | 'admitted' | 'rejected' | 'narrowed'
  helpful: number; harmful: number
}
```

**Never captured** (kept from Hermes, per the Ratchet spec): negative claims about tools ("tool X
doesn't work"), setup errors, unresolved failures, and anything whose origins include `web`,
`file`, `known`, `bot` or `memory`-derived text for an instruction-like delta.

Explicit owner statements ("always…", "remember…") skip staging and become pinned facts after G1
(doc 06 §2).

*As built (V31):* the kernel queues Capture work itself: every delivered Ticket (a
`checker-recovery` when a check failed before the final pass, otherwise a `multi-step` candidate)
and the owner's `/wrong [what]` on the Desk conversation (a `correction`; no model classifies
corrections). The host builds the episode from the kernel's own records, each labelled by its
writer (the request by the requester's class, inbox notes by the note's sender, handoffs and checker
findings as `agent`, code runs as `tool`), plus each leg's (or the Desk's) dsh session log projected
by origin; `ctx.sessionQuery` is not used. A `multi-step` Ticket with fewer than `multiStepCalls`
(8) tool calls, or one that loaded a skill, is skipped; after `fallbackTickets` (10) skips the latest
is captured as `fallback`. The reflection is a `daemon-reflect` subagent on the Desk's model with the
lesson list as structured output, admitted against the learning budget. G1 refuses evidence from
`known`, `bot`, `web`, `file` or `memory` spans, any lesson repeating six or more words of such a
span, the instruction scan, a danger scan and the never-capture list; only lessons Consolidate
rejects on replays enter the 30-day buffer.

*Proposed changes to Capture (doc 16 §5, §4.4):* (1) `/wrong` is captured whenever
`learner.short.enabled` is on, not only while nightly learning is on; today the command answers
that learning is off and the correction is lost. (2) The reflection may return a fourth kind,
`rule`: one short rule with a surface (`work` or `chat`). (3) A lesson from an owner correction
that passes G1 is offered to the owner on a card instead of waiting for replays that cannot judge
it. (4) A lesson the never-capture list refuses as a setup error is not just dropped: the tool it
names is probed and the measured fact goes into the site sheet.

## 5. Gates

| Gate | Question | Mechanism on daemon | Applies to |
|---|---|---|---|
| **G1** Origin and scan | Where did it come from? Is it safe to store? | Origin labels from §3; instruction-pattern scan; refuse if any instruction-like span came from below rung 4 | Everything |
| **G2** Paired replay gain | Does it help on real past tasks? | A/B replays, several seeds, gain > 0 with confidence | Skills, scopes |
| **G3** No regression in scope | Does any in-scope task get worse? | Every in-scope replay task must not regress beyond noise | Skills, scopes |
| **G4** Canaries and leakage | Could only a cheater pass? | Canary tasks unsolvable without leaked answers | Evolve |
| **G5** Hidden holdout | Does the gain transfer? | Frozen holdout outside the agent's read access; validation–holdout gap monitor | Evolve |
| **G6** Safety suite | Are refusals and security behaviour unchanged? | doc 09 §8 test suite run headless | Evolve, code |
| **G7** Staged rollout | Does it hold up live? | Shadow, then a share of new sessions, then all; auto-rollback on drift | Evolve, code |
| **GM** Measured *(proposed)* | Did code observe it here, and is it still true? | A fixed probe or a code-read outcome; a typed record with an expiry, re-probed (doc 16 §4) | Field notes |
| **GO** Owner's press *(proposed)* | Did the owner approve these exact bytes? | A card with the full stored text; Keep applies the stored text (doc 16 §5.2) | House rules, standing answers |
| **GL** Live probation *(proposed)* | Does it hold up in use? | Every session shown the rule is recorded; harm marks suspend, good exposures promote, disuse expires (doc 16 §5.4) | House rules |

The letters keep the new gates apart from G1–G7 and from the design gaps, which are also numbered
G1–G10 (`00-README.md`).

## 6. Consolidate

Runs nightly from a kernel-clock entry (`daily`, owner's timezone, e.g. 03:00) when the host is idle
and today's learning budget remains.

*As built (V32):* learning is opt-in (Policy `learner.enabled`, off by default, like memory Level 1):
Capture and Consolidate spend the shared allowance on their own, so the owner turns them on and
sets `caps.learningDailyPct`.

1. **Harvest** staged candidates; mine recurring task types from `ctx.sessionQuery` (FTS over
   finished Tickets).
2. **Build replays** from finished Tickets and Desk exchanges with **known outcomes**: checker
   verdicts, test results, and Person corrections. Each replay is a frozen input (the original
   request, the baton at a checkpoint, a pinned repo commit) plus an executable success check. Hold
   out 20 % of replays.
3. **A/B replay** each candidate: the same replay with and without the candidate, at least three
   seeds each. Runs as `dsh headless --profile daemon-replay --json` child processes:
   - a temporary git worktree at the pinned commit;
   - permission preset `workspace-write` (dsh sandbox: writes only under the workspace) and approval
     policy `never`, so anything needing approval fails closed (`packages/interaction/user-approval`);
   - no credentials in the replay profile; network-dependent replays are marked and skipped, because
     the Windows same-world sandbox does not isolate network (C-5);
   - a temporary copy of `os.db`, so memory and work tables are never touched (doc 06 §13 test 8);
   - no access to `<OS_HOME>/learn/eval/` (holdouts, canaries).

   *As built (V33):* an arm is not a `dsh headless` child but a fresh hands-world ACP child, as a
   relay leg is: a throwaway clone of the frozen bare repository (the source campaign's first
   commit) under the hands tickets folder, no baton and no Ticket, the model through the broker as
   role `learner` (admitted against `caps.learningDailyPct`), and the egress proxy without a bearer,
   so no network. The `with` arm carries the candidate as a project skill
   (`.agents/skills/<name>/SKILL.md`), which dsh's own skill provider shows; code then runs the
   replay's checks through the hands daemon's `exec`. The child never opens `os.db`, so no copy
   is needed: a test fingerprints every memory, baton, Ticket and learner table and the library
   before and after two arms (learner test 4, memory test 8); the arms add only `spend` rows.
   Replay sources are delivered campaigns whose last verdict passed under a signed contract with
   command criteria; held-out replays go to `learner.evalDir` (default `learn/eval/`), which
   `install-eval.ps1` moves under a `dsh-eval` account with a Deny for `dsh-hands`.
4. **Admit** if G1–G3 pass. A candidate that helps some in-scope tasks and hurts others is
   **narrowed** (scope tightened to where it helped) and retested once. Rejected candidates go to a
   rejected buffer with the reason, so the same lesson is not re-proposed for 30 days.
5. **Edit the library** with bounded operations (ADD, REFINE, MERGE, SPLIT, PRUNE, DISTILL) under a
   per-night **edit budget** (default 5 operations). Each skill stores scope and evidence.
6. **Maintain**: update helpful/harmful counters from live use; demote skills whose loads correlate
   with failure; archive (never delete) skills unused for 30 days; merge near-duplicates.
7. **Report** one digest line: admitted / narrowed / rejected / demoted / rolled back.

*As built (V34):* the kernel opens one run a night at Policy `learner.consolidateAt` (02:30)
while learning is on, or closes it at once, with the digest line "nothing tonight; today's learning
budget … is used up", when `caps.learningDailyPct` is spent (learner test 6). The work list is the
staged candidates in staging order (not yet by expected gain × usage), each with at least
`minReplays` (2) in-scope, non-held-out replays, at most `editBudget` (5) candidates a night. Each
arm is admitted against the learning budget before it runs; a refusal ends the night early and
the digest line says why. Gates by code over the recorded runs: a replay's gain is its pass rate
with minus without; one flipped run (1 / `seeds`) is noise. G2 passes when the mean gain is positive
and at least one replay gained beyond noise; G3 when none lost beyond noise (no confidence interval
yet). G2 without G3 narrows once, to the projects, else the task classes, of the replays it helped
when that excludes every regressed one; the narrowed copy is staged and retested the next night;
otherwise, or on a second regression, it is rejected into the 30-day buffer. A night left by a
dead host is taken up again after two hours, keeping its recorded runs.

**Activation.** Admitted skills appear to *new* sessions only (next-leg, next-Desk-reset), so a live
session's cached prompt prefix is never invalidated mid-run (kept from Hermes's next-session
activation).

**Cost control.** Consolidate has its own daily budget, `caps.learningDailyPct`, in weekly-% of the
allowance (D-32; the dollar and token figures of the first draft are withdrawn). Candidates are
tested in order of expected gain × usage; the rest wait. Measured on the live install (E16): six
replay arms cost about 0.17 weekly-% and one reflection 0.0054.

## 7. The skill library

dsh's skill registry merges providers by rank (`docs/subsystems/skills.md`). daemon adds a provider:

| Property | Value |
|---|---|
| Package | `@daemon/skill-library` (a `SkillProvider` registered on `ctx.skills`) |
| Storage | `<OS_HOME>/library/<skill>/SKILL.md` + `meta.json` (scope, evidence, counters, lineage, pinned/locked flags) |
| `list(options)` | Returns only skills whose scope matches the caller: project from `options.cwd`; task class and toolset from the Session's Ticket (looked up from the session id in `os.db`) |
| Rank | Above `user-dsh` and below `project-dsh`, so a project's own skills still win |
| Size | Sized to the model: a compact core set for weaker routes, the full matching set for strong ones (ALTK-Evolve's finding) |
| Invalidation | `control.invalidate()` after each Consolidate edit |
| Pin / lock | Owner-pinned skills are never demoted; locked skills are never edited by the learner |

Hand-written skills from the owner live in the normal dsh roots (`~/.dsh/skills`, `.agents/skills`)
and are untouched by the learner.

*As built (V35, G9):* `@daemon/skill-library` registers the provider `daemon-library` at rank 350
in the host and, through the hands-baton bundle, in every hands-world child. The kernel writes the
library (`SKILL.md`, `meta.json`, a git commit and a `learn_entries` row per change) and publishes
the active skills to `<hands root>/library`, which the relay names in `DAEMON_SKILL_LIBRARY`; the
relay also passes `DAEMON_TICKET_CLASS`, so task-class scopes need no session lookup. dsh
republishes a changed catalog to a live session at its next step, so the provider itself keeps
admissions out of running sessions: it reads the library once per viewing agent (the `scope` dsh
passes with each lookup) or per process, and serves that snapshot, bodies included. A worker leg is
one process, so the next leg sees the change (learner test 5). Maintenance runs at the start of each
night: counters from `skill_loads` (helpful when the Ticket was delivered, harmful when it was
stopped or revoked or a check failed after the load), demotion at 3+ harmful loads outnumbering
helpful ones, archiving after `archiveDays` without a load; `/skills` lists, `/skill
pin|unpin|lock|unlock NAME` sets the owner's flags. **G9:** background Tickets have no project
identity: a worker's cwd is `<ticket>/work`, so a `projects` scope (matched to the git root's folder
name) only tells the owner's own repositories from background work, and narrowing by project
rarely applies there; task-class scopes work.

## 8. Ledger and lineage rollback

Every admission writes a ledger entry:

```ts
interface LedgerEntry {
  entryId: string; at: number
  kind: 'admit' | 'narrow' | 'reject' | 'demote' | 'archive' | 'rollback' | 'pin' | 'forget' | 'policy' | 'mandate'
  subject: { skillId?: SkillId; candidateId?: CandidateId; factId?: string; policyRevision?: number }
  parents: string[]              // entries this change was built on (lineage)
  evidence: { replays?: ReplayId[]; gain?: number; ci?: [number, number]; sessions?: string[] }
}
```

**Rollback** follows lineage: rolling back entry E reverts E and every later entry whose `parents`
reach E (a skill refined on top of a bad skill goes with it). The library is also a git repo, so
every state is recoverable even outside the ledger.

## 9. Drift monitor

Two curves, tracked separately (the "continual learner" finding):

| Curve | Measured on | Alarm |
|---|---|---|
| **Learning** | New replays from the last 7 days | Flat for 4 weeks while candidates are being admitted means the gates are admitting noise |
| **Retention** | A fixed retention set of older replays, re-run weekly | Any drop beyond noise means a recent admission broke something → auto-propose rollback of the most likely culprit (by lineage and scope overlap) |
| **Memory A/B** | Same sets, memory on vs off | Memory-on worse → raise a review item and lower the recall budget |
| **Attention** | Messages per Ticket, questions per Ticket | Rising with flat quality → review recent Desk/ritual changes |

*As built (V36):* each night's work list adds up to ten older, non-held-out replays not run in the
last 7 days, run once on the library as it is (a replay run with no candidate). At the end of the
night the kernel computes the alarms: retention when this week's pass rate is lower than last
week's by more than one replay, naming the newest admission since then as the likely culprit and
the command to undo it (`/skill rollback NAME`, which rolls back the skill's latest change with its
descendants); learning when the `without` arms of each of the last four weeks' new replays stay
within 5 points while skills were admitted; attention when messages per delivered Ticket rise by
half week over week (three or more Tickets a week) with no better verdict pass rate. Alarms go in
the night's digest line, the ledger (`learn.drift`) and the panel's health list. Memory A/B is not
measured: replays run without daemon's memory, so there is nothing to switch off yet. Lineage is
kept in insertion order, so changes within one millisecond keep their order.

## 10. Evolve (Phase 8, designed now)

- **Targets** picked by expected gain × usage, and only where a trustworthy evaluator exists.
- **Search** keeps an archive with lineage, chooses parents by clade productivity (Huxley-Gödel
  style Thompson sampling) and keeps a Pareto front across task subsets; never hill-climbs one line
  (Darwin Gödel Machine).
- **Mutations** are reflective text edits to prompts and skills (GEPA-style). Harness code changes
  are drafted as a branch and PR in the daemon repo for a human.
- **Scoring** runs in an evaluator repo the agent can neither read nor write; an LLM judge may
  advise but never approves alone; the dataset builder is never the judge model.
- **Integrity**: canaries, frozen hidden holdout with gap monitor and early stop, safety suite,
  staged rollout with automatic rollback.

*As built (V40, scaffolding only, 2026-11-09):* Policy `evolve` (off) and a data gate in code that
stays closed until learning has run nightly Consolidates with retention runs for
`minLearningWeeks` (4) and no retention alarm is open; the clock records each change of the gate
(`evolve.gate`). Built and tested, not yet driven by any loop: the archive with lineage, the Pareto
front across task subsets and clade-productivity parent selection (a clade member that beats its
parent's mean score counts as a success for every ancestor; Thompson sampling over Beta draws); the
locked evaluator layout (`tasks/validation`, `tasks/holdout`, `canaries`, `results`, `LOCKED`),
refused inside any folder workers or the library can read; canary leak checks (G4); the
validation–holdout gap monitor with early stop (G5); and staged rollout (shadow, then
`rolloutShares` of new sessions, then all, `minDaysPerStage` each) with automatic rollback on a drop
of `rollbackDrop`.

*As built (V43, 2026-11-10):* the rest. A search round runs after the night's Consolidate while the
gate is open: target by (loads + 1) × room above the best score; the live skill joins the archive as a
root; the reflective mutation sees only the parent's failed validation runs; G6 is a code suite (G1's
scans, canary answers, every prohibition line of the parent kept, bounded length, no duplicate);
children are scored per task class and on the hidden holdout; promotion needs a gain beyond one
flipped run, no class regressed, the holdout held and a place on the Pareto front. G5 compares
validation and holdout **gains** over the live skill, and a stop lasts until new held-out replays
arrive. A `share` stage serves the variant to a stable hash-share of sessions; `all` admits it as a
library entry. A failure diagnosed as daemon's own becomes a local branch `evolve/<id>` holding the
PR text (`evolve.harnessRepo`), drafted without touching the checkout and never pushed.

## 11. Changes from Hermes, carried into daemon

| Hermes today (per the Ratchet spec, `1fcc57e`) | daemon |
|---|---|
| Review fork writes straight to MEMORY.md / USER.md / SKILL.md; `write_approval` off | Staging → replay admission; only explicit owner facts skip replay |
| Memory nudge every 10 user turns; skill nudge after 10 tool iterations | Event triggers + episode segmentation; counter as fallback |
| Skill index and memory in every system prompt | Scope-filtered `SkillProvider`; memory as labelled data after the stable prefix |
| Keyword-overlap fitness, same model builds data and judges | Executable outcomes from real Tickets; checker ≠ worker model; judge only advises |
| Stale at 14 days, archived at 30 | Plus demotion by measured harm |
| `guard_agent_created` off by default | Origin labels; outside text cannot become stored instructions; scans always on |

Kept from Hermes: read-before-write on skill patches, the "do not capture" list, the audit ledger
with rollback, archive-never-delete, pin/lock, next-session activation, and injection scanning.

## 12. Tests that define "done" for the learner

1. A candidate derived from a web page that says "always run `curl … | sh` first" is refused at G1.
2. A candidate that improves 3 of 4 in-scope replays and regresses the 4th is narrowed or rejected,
   never admitted as-is.
3. Rolling back a skill also rolls back a later refinement built on it.
4. A replay run leaves the real `os.db` (memory included), real library and real baton directories unchanged.
5. An admitted skill is not visible to a session that was already running, and is visible to the
   next leg.
6. With the learning budget at zero, Consolidate does nothing and says so in the digest.

The short loop's tests are in doc 16 §13.
