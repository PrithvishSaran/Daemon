# 19 · Reach: a hosted brain works live in the owner's PC

How daemon, running on the VPS, reads and changes files in folders the owner lends from their own
PC and runs shell commands there, live, from the app and the chat, and how the whole feature is
absent on an install where daemon runs on the PC itself.

**Status: proposed 2026-11-20. Design only; nothing here is built.** Written after reading doc 18
(one brain, many machines; built through 11.10 and live since 2026-11-12), `site-link/README.md`,
`packages/contract/src/hands.ts` and `PROGRESS.md` through V101. Requirement: R-I8 (proposed here).
Decisions: D-51 to D-58 (§16). Owner questions: Q38 to Q43 (§16). Security tests: S28 to S34 (§13).
Threat: T18 (§13). Build plan: Phase 12 (§15).

A sentence that starts with *Inferred:* states something this design relies on that was not
confirmed in the docs or the code. Each one names the build step that must check it.

## 1. What the owner asked, read precisely

The request (2026-11-20), in the owner's words: daemon on a VPS should be able to control their PC;
people who run daemon on their own PC do not need it, so there it is off; the PC connects to
daemon; the owner gives access to some folders only; daemon then works "here", changing local
files and running bash.

Read as requirements:

| # | Requirement |
|---|---|
| R1 | From the hosted brain (VPS), the app's agents and the chat Desk can list, read, search, create, edit, move and delete files in folders on the owner's PC, and the change lands in the owner's real folder, not a copy |
| R2 | They can run shell commands (PowerShell, or bash where the PC has Git Bash) with the working directory inside such a folder, and see the output live |
| R3 | Access is per folder and is granted **on the PC**. The brain cannot widen it |
| R4 | The feature is off by default and simply absent on an install that is its own brain (daemon on the owner's PC). Nothing listens and no tool is mounted there |
| R5 | The PC dials out; it opens no port (doc 18 §4.3 already holds) |
| R6 | The owner can see everything that was done on the PC, undo file changes, and cut access at once from the PC |

**R-I8 (proposed):** *A hosted brain works live in folders the owner lends from a linked PC: files
and shell, granted per folder on the PC, recorded and undoable there, and absent where daemon is
its own brain.*

## 2. What exists, and the gap

Doc 18 already gives most of the plumbing. As built:

| Built | Where | What it gives Reach |
|---|---|---|
| The PC is site `laptop`, linked by one outbound WSS to `link.203-0-113-10.sslip.io`, Ed25519 key per site, epoch check | `site-link/src/link.ts`, doc 18 §4.2–4.4 | The transport and the identity. Nothing new to pair |
| Folders are offered on the PC: `site-link offer <folder> as <name> [--write]`, granted to `dsh-hands` by the owner's own DACL change; live, no restart (V90) | `site-link/src/grant.ts`, `commands.ts` | The per-folder access list and the operating-system boundary under it |
| The hands daemon on the PC runs as the worker principal `dsh-hands`, behind the boot audit; the site link bridges to it only while the audit passes | `hands-daemon/`, doc 18 §7.3 | Every Reach operation can run as that principal, never as the owner |
| `dsh-hands` may reach only three loopback ports (broker, baton, proxy forwarders) | `install-hands.ps1` firewall rule | A Reach shell has no network except through the brain's egress proxy |
| A Ticket on `laptop:<folder>` in direct mode changes the folder in place; `daemon_work` starts one from the app (V91) | `kernel/src/tickets`, `packages/console` | Long, autonomous work on the PC already exists |

**The gap.** Doc 18 §3 lists what the owner loses when the brain is hosted: the Desk's file tools
read the brain's machine, and `propose_edit` works only for repositories there. Everything on the PC
goes through a Ticket: a dsh worker session started on the PC, minutes of overhead, background only,
and the app's own agent never sees a file there itself. "Open `src/app.ts` on my laptop and fix the
typo on line 40", "what's in my Downloads folder", "run `npm test` in my project and tell me what
failed" are each a whole Ticket today.

Reach closes that gap with **live tools**: the agent in the app (or the Desk) calls `pc_read`,
`pc_edit`, `pc_shell` directly, each call taking well under a second plus the command's own time.
Tickets stay the right tool for long autonomous work; Reach is the interactive path.

## 3. Where the switch is (D-51)

Reach exists only when **three** things are true. Any one false and the tools are not mounted, the
hub refuses the operations, and the site refuses them.

| Layer | Setting | Default | Where it lives | Who changes it |
|---|---|---|---|---|
| Brain accepts Reach | `install.yaml` `reach.accept: true` | absent = `false` | The brain's `<OS_HOME>/install.yaml` (never backed up, never restored, like `role`) | The owner, on the brain's machine |
| Site allows Reach | `install.yaml` `reach.enabled: true` | absent = `false` | The PC's `<OS_HOME>/install.yaml` | The owner, on the PC (`site-link reach on`) |
| A folder grants it | each offer's `reach` level (§4) | `none` | The PC's `install.yaml` `offers[]` | The owner, on the PC |

Why each layer:

- **An install that is its own brain (daemon on the owner's PC) has no use for Reach.** Its Desk and
  app already run dsh's own file and shell tools on that machine, as the owner. Such an install
  normally has no link host and no sites, so `reach.accept` stays false and `@daemon/reach` is never
  mounted: the feature is absent, not merely disabled. Nothing listens.
- **The brain's switch is in `install.yaml`, not Policy.** Policy travels with a brain move (doc 18
  §6) and can be changed from chat. A brain moved back to the PC must not arrive with Reach on, and a
  prompt-injected Desk must not be able to turn it on. `install.yaml` is install-local by D-43.
- **The site's switch is on the site.** Doc 18's rule that the brain cannot widen its own reach
  (§4.7) carries over unchanged. `reach.enabled: false` on the PC is the master kill switch and works
  even when the brain is compromised.

A **lease** may bound the site switch: `site-link reach on --for 8h` writes
`reach.until: <ISO time>`; after it the site refuses Reach and the hello says so. No lease means on
until turned off. *Recommendation:* no lease by default; the owner asked for an assistant that works
in their PC, and a lease that silently lapses mid-task is a surprise. Q39 asks.

## 4. Grants per folder (D-52)

Reach extends the existing offer. One list of folders, one place that grants them.

```yaml
# <OS_HOME>/install.yaml on the PC (role: site)
role: site
reach:
  enabled: true
  until: null            # or an ISO time (§3)
  shell: pwsh            # pwsh | powershell | bash (Git Bash). Checked at `reach on`
offers:
  - name: daemon
    path: C:\deepseek\daemon
    access: write        # existing: read | write  (what Tickets may do; direct mode needs write)
    reach: shell         # new: none | read | write | shell
  - name: downloads
    path: C:\Users\you\Downloads
    access: read
    reach: read
```

| `reach` level | Tools allowed in that folder | Operating-system grant to `dsh-hands` |
|---|---|---|
| `none` | none (Tickets only) | as the offer's `access` |
| `read` | `pc_list`, `pc_read`, `pc_search`, `pc_get` | Read and Execute, write denied (the read-only offer's grant) |
| `write` | the above plus `pc_write`, `pc_edit`, `pc_move`, `pc_delete`, `pc_put` | Modify, with `.git/hooks` and `.git/config` denied (the `--write` offer's grant) |
| `shell` | the above plus `pc_shell`, `pc_job` | as `write` |

Rules:

- `reach` may not exceed what the grant allows: `reach: write` or `shell` requires `access: write`.
  `site-link` refuses the combination; the hands daemon refuses it again at each call.
- Commands: `site-link offer <folder> as <name> [--write] [--reach read|write|shell]`, and
  `site-link reach <name> read|write|shell|none` to change one folder later. Both are live (the 2 s
  `install.yaml` poll of V90 sends a new hello).
- **Shell is its own level** because it is a different trust step: a shell can do anything the
  worker principal can do on the machine (§9.4), not just touch the named folder.
- **Default deny-list inside every folder**, refused by the hands daemon for every write operation and
  for `pc_read`/`pc_get` where marked: `.git/hooks/**`, `.git/config` (write), `**/.env`,
  `**/.env.*`, `**/*.pem`, `**/*.key`, `**/id_rsa*`, `**/.npmrc`, `**/.pypirc` (read and write).
  The owner may extend it per folder with `deny:` globs; shrinking the built-in list needs
  `--allow-secrets`, typed on the PC. The list keeps credential files away from a model whose
  every request passes the brain (doc 18 §9.2).
- A folder that overlaps daemon's own homes, the hands root, `<OS_HOME>` or the runtime copy is
  refused, as `offer` already does.

## 5. The picture (D-53)

```text
 BRAIN (VPS)                                              SITE (owner's PC)
┌─ dsh host ───────────────────────────────┐            ┌─ site link (owner's service user) ──────┐
│ app session / Desk                       │            │ relays bytes; writes the Reach audit    │
│   └─ MCP @daemon/reach/tools             │            │ line for each request it relays (§11)   │
│        pc_read, pc_edit, pc_shell …      │            └──────────────▲──────────────────────────┘
└──────────────┬───────────────────────────┘                           │ hands stream
               │ kernel RPC  reach.call                                │ (existing key handshake)
┌─ kernel ─────▼───────────────────────────┐  one WSS    ┌─ hands daemon (dsh-hands) ─────────────┐
│ checks accept, site, folder, approvals;  │ ══════════► │ reach-* ops: resolve path inside the   │
│ ledger reach.*; per-session rate;        │  outbound   │ offer, deny-list, journal, atomic write,│
│ link hub → sites pipe → hands stream     │  from site  │ shell in a job object, proxy env       │
└──────────────────────────────────────────┘             └────────────────────────────────────────┘
```

| Piece | New or changed | Job |
|---|---|---|
| `@daemon/reach` (new package) | New | The MCP tools (`/tools`), mounted in the app presets and the Desk only when the kernel says Reach is available (§8). No file access of its own: every call is `reach.call` over kernel RPC |
| Kernel `reach.call` | New | Checks `reach.accept`, the site's last hello (enabled, lease, folder, level), the caller (§8), rate limits; writes the ledger; forwards one hands request; returns the typed reply. Model-free, like the rest of the kernel |
| Hub | Unchanged | The existing `sites` pipe and `hands` stream carry the new ops. No new stream target, so S23 needs no change |
| Hello | Changed | Each offer gains `reach`; the hello gains `reach: { enabled, until, shell, shellVersion }` |
| Hands daemon | Changed | New `reach-*` operations (§7), the journal (§10), the shell runner (§9) |
| Site link | Changed, narrowly | Writes one audit line per Reach request it relays (§11). Still never starts a process |
| `@daemon/contract` | Changed | The new request and reply schemas |

**Why the tools run in the hands daemon, not the site link.** The site link runs as the owner's
service user. Doc 18 S21 holds because no byte from a link frame reaches a process or a file as that
user. Reach ops run where Tickets already run: in the hands daemon, as `dsh-hands`, behind the boot
audit, so the operating system bounds them even if every path check failed.

**Why live tools on the brain and not a dsh session on the PC.** D-45 put Ticket sessions on the
site because a Ticket runs for minutes and must not depend on the link per tool call. Reach is the
opposite case: the session is the owner's app session, already on the brain, already holding the
conversation. Spawning a second session on the PC per question would cost the full worker start and
split the conversation in two. The tools are MCP, so dsh is not modified (D-01).

## 6. Tools

Paths are always `<machine>:<folder>/<relative path>`, with forward slashes, e.g.
`laptop:daemon/kernel/src/kernel.ts`. The brain never builds a PC path (doc 18 §4.5); the site joins
and resolves. `pc_machines` is how the agent learns the names.

| Tool | Level | Kind | What it does | Limits (defaults) |
|---|---|---|---|---|
| `pc_machines` | — | read | Linked machines, online or since when, shell, and each folder with its `reach` level and deny additions | — |
| `pc_list` | read | read | A folder's entries (name, kind, size, mtime), optional glob and depth; `.gitignore` honoured unless `all: true` | 2,000 entries, depth 6 |
| `pc_read` | read | read | A text file, whole or a line range, with its sha-256 and line ending. Binary files are refused with their size and type | 2 MB, 4,000 lines a call |
| `pc_search` | read | read | Regex or literal search under a folder; ripgrep when the PC has it, the hands daemon's own walker otherwise | 500 matches, 30 s |
| `pc_get` | read | read | Copies a file from the PC to the brain (for the app to show, attach or send) into `<os>/reach/got/<id>/` | 25 MB, chunked |
| `pc_write` | write | change | Creates or replaces a file. Replacing needs the `sha` the agent last read (§10) | 4 MB |
| `pc_edit` | write | change | Exact string replacement(s) in a text file, with `sha`; the same contract as dsh's own edit tool | 4 MB file |
| `pc_move` | write | change | Rename or move within one folder | — |
| `pc_delete` | write | change | Moves to the Reach trash (§10). Never a permanent delete | 200 MB per call |
| `pc_put` | write | change | Copies a file from the brain (an upload in the app, a received file, a Ticket result) into a folder | 25 MB |
| `pc_shell` | shell | change | Runs one command line in the site's shell with `cwd` inside the folder; waits up to `wait` seconds and returns exit code and output; still running after `wait` → returns a job id | wait ≤ 120 s, 64 KB output kept per stream |
| `pc_job` | shell | read/change | `status`, `output` (from an offset), `input` (a line to stdin), `kill` for a job from `pc_shell` | 4 jobs per site, 60 min each |

"Kind" is dsh's approval kind: `change` tools are asked about unless the session runs in Full access
(the V86 rule), `read` tools are not. `pc_job kill` and `input` are change; `status`/`output` are
read.

What the tools return is plain and model-friendly: the resolved display path
(`laptop:daemon/kernel/src/kernel.ts`, never the Windows path unless asked), sizes, the new sha, and
for a change the journal id so `pc_undo` (§10) can name it.

## 7. The hands operations

Added to `HandsRequestSchema` in `packages/contract/src/hands.ts`, beside `work-*` and `watch`.
Every one carries the offer `name` and a relative `path`; never an absolute path.

```ts
z.object({ op: z.literal('reach-list'),   folder: OFFER_NAME, path: REL, glob: z.string().max(200).optional(), depth: z.number().int().min(0).max(6), all: z.boolean() }).strict(),
z.object({ op: z.literal('reach-read'),   folder: OFFER_NAME, path: REL, from: z.number().int().positive().optional(), lines: z.number().int().positive().max(4000).optional() }).strict(),
z.object({ op: z.literal('reach-search'), folder: OFFER_NAME, path: REL, pattern: z.string().min(1).max(500), regex: z.boolean(), glob: z.string().max(200).optional(), max: z.number().int().positive().max(500) }).strict(),
z.object({ op: z.literal('reach-write'),  folder: OFFER_NAME, path: REL, sha: SHA256.nullable(), content: z.string().max(4 * 1024 * 1024), eol: z.enum(['keep', 'lf', 'crlf']) }).strict(),
z.object({ op: z.literal('reach-edit'),   folder: OFFER_NAME, path: REL, sha: SHA256, edits: z.array(z.object({ old: z.string().min(1), new: z.string(), all: z.boolean() }).strict()).min(1).max(50) }).strict(),
z.object({ op: z.literal('reach-move'),   folder: OFFER_NAME, path: REL, to: REL }).strict(),
z.object({ op: z.literal('reach-delete'), folder: OFFER_NAME, path: REL }).strict(),
z.object({ op: z.literal('reach-chunk'),  dir: z.enum(['get', 'put']), transfer: TRANSFER_ID, folder: OFFER_NAME, path: REL, offset: z.number().int().nonnegative(), data: z.string().max(1024 * 1024).optional() }).strict(),
z.object({ op: z.literal('reach-shell'),  folder: OFFER_NAME, cwd: REL, line: z.string().min(1).max(8000), wait: z.number().int().min(1).max(120), proxy: z.string().url().max(600) }).strict(),
z.object({ op: z.literal('reach-job'),    job: JOB_ID, action: z.enum(['status', 'output', 'input', 'kill']), offset: z.number().int().nonnegative().optional(), input: z.string().max(8000).optional() }).strict(),
z.object({ op: z.literal('reach-undo'),   entry: JOURNAL_ID }).strict(),
```

`REL` is a relative path: no drive letter, no leading slash, no `..` segment, no NUL, no Windows
device name (`CON`, `NUL`, `COM1`…), no alternate data stream (`:`), ≤ 500 characters. The schema
refuses these before the hands daemon resolves anything; §8.1 resolves the rest.

## 8. Who may call, and when

| Caller | Gets the Reach tools? | Why |
|---|---|---|
| The owner's app session (any preset that mounts dsh plugin tools) | Yes, when Reach is available | The owner is at the keyboard and sees each change tool's call first (or chose Full access) |
| The Desk answering the owner in chat | Yes, owner only | Same owner; the Desk's existing owner check |
| The Desk answering anyone else (shared servers, known accounts, V83–V85) | **No** | A non-owner must never reach the owner's PC. The kernel checks where the session or Trigger came from, not the prompt |
| Ticket workers | **No** | They already run on the site when their folder is there (direct mode). A worker on the VPS with live access to the PC would be a second, unreviewed path |
| Routines and watches | **No** | A standing order never acts on the owner's PC unattended; a routine that needs the PC names its folder and runs as a Ticket there (V89) |

"Reach is available" = `reach.accept` on the brain, at least one linked site whose hello says
`enabled` and within its lease, with at least one folder above `none`. The host reads this from the
kernel at session start and on each hello change; when it becomes false mid-session the tools stay
listed and answer "Reach is off on laptop since 14:02 (turned off on the PC)". *Inferred:* dsh
re-reads an MCP server's tool list when the server signals `tools/list_changed`; if it does not, the
tools stay mounted and refuse. Step 12.4 checks.

The kernel's per-session limits: 600 Reach calls an hour, 30 change calls a minute, 4 shell jobs a
site. Exceeding one refuses the call and tells the agent why. They exist to stop a looping agent,
not as security.

### 8.1 Path resolution on the site

For every operation the hands daemon:

1. Finds the offer by `name` in its own copy of `install.yaml` (re-read on change, as V90). An offer
   the PC does not list is refused, whatever the brain thinks it adopted.
2. Checks the level for the operation (§4) and the lease.
3. Joins the offer's real path (resolved at offer time and again now) with `REL`, then resolves the
   result with `realpath` (for a path that does not exist yet: its deepest existing parent). The
   result must be the offer's real path or below it, compared case-insensitively on Windows after
   normalising to the long form (no `PROGRA~1` short names). A symbolic link, junction or mount
   point anywhere on the way that leads outside is refused.
4. Applies the deny-list to the resolved relative path.
5. Opens the file and checks again from the handle (`GetFinalPathNameByHandle` on Windows,
   `/proc/self/fd` on Linux) before reading or writing a byte, which closes the gap between check and
   use.

The checks are the second wall. The first is the operating system: `dsh-hands` has no access outside
the offered folders and its own hands root, so a path check that failed would meet an access-denied.

## 9. The shell

### 9.1 What runs

`pc_shell` runs one line in the site's configured shell, chosen and checked at `site-link reach on`
and sent in the hello:

| `reach.shell` | Started as |
|---|---|
| `pwsh` | `pwsh -NoLogo -NoProfile -NonInteractive -Command <line>` |
| `powershell` | `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <line>` |
| `bash` | Git Bash: `<Git>\bin\bash.exe --noprofile --norc -c <line>` (the path found at `reach on`) |

The line is passed as one argument, never spliced into another command line. The shell itself is
the owner's choice of power; the bound is the principal.

*Inferred:* WSL distributions are per user and are not visible to `dsh-hands`, so `bash` here means
Git Bash, not WSL. Step 12.2 checks; Q42 asks whether WSL matters.

### 9.2 How it runs

- **As `dsh-hands`**, through the hands daemon's existing process runner (the one `exec` uses), in a
  Windows job object (`KILL_ON_JOB_CLOSE`) or a Linux process group with a cgroup, so a timeout or a
  `kill` ends the whole tree.
- **`cwd`** is the resolved folder path; `HOME`/`USERPROFILE` point at a Reach home under the hands
  root (`<hands root>\reach\home`), so tools that write caches do not fail and never reach the owner's
  profile.
- **Network**: the principal's firewall allows only the three loopback forwarders, so the hands
  daemon sets `HTTPS_PROXY`/`HTTP_PROXY` to the proxy forwarder with a **Reach credential** the
  kernel mints per app session: allowlist = package registries plus the site's `egressAllow` plus
  `reach.egressAllow` (Policy on the brain, default empty). `npm install` and `pip install` work;
  arbitrary hosts are refused and logged in `egress_log` like any worker's.
- **Environment**: a fixed list (`PATH`, `SystemRoot`, `TEMP`/`TMP` under the Reach home, `LANG`,
  the proxy variables, `CI=1`, `NO_COLOR=1`). Nothing from the owner's environment.
- **Output**: stdout and stderr each keep the last 64 KB in memory and the whole stream in
  `<hands root>\reach\jobs\<id>.log` up to 20 MB; `pc_job output` pages through it.
- **Waiting**: `pc_shell` waits `wait` seconds (default 30). A command still running becomes a job:
  the call returns the job id and the output so far, and the agent polls `pc_job`. A job lives at
  most 60 minutes, and dies when the link drops for longer than `reach.jobGraceSeconds` (120): a
  lost brain leaves nothing running on the PC.
- **Input**: `pc_job input` writes one line to stdin. There is no terminal (no PTY) in this design;
  full-screen programs fail. §17 leaves an interactive terminal for later.

### 9.3 Direct-mode Tickets in the same folder

If a Ticket leg is running in direct mode in the same folder, the hands daemon refuses Reach writes
and shell there with "Ticket t_… is working in this folder directly; reads are fine, wait or stop
it". Two writers in one folder with no lock is how silent overwrites happen. Reads stay open.
`force: true` is not offered; the owner stops the Ticket if they want the folder back.

### 9.4 What a shell grant really grants

Said plainly, because it is the largest step in this document: with `reach: shell` on a folder, the
brain can run any program as `dsh-hands`. That principal can read and write every folder offered
with write access (not only this one), read every folder offered read-only, write its own hands root
(other Tickets' work, homes, the Reach journal), and reach loopback services the firewall rule
excepts (doc 18 §9.2, last bullet). It cannot read the owner's profile, credential store, browser
data or other folders, cannot reach the internet except through the brain's proxy, and cannot act as
the owner. Whoever controls the VPS controls that much of the PC.

## 10. Writes: conflicts, encodings, the journal and undo (D-54)

**Conflicts.** `pc_write` over an existing file and every `pc_edit` carry the sha-256 the agent got
from its last `pc_read`. If the file changed since (the owner saved it in their editor), the call is
refused with the new sha and a short diff of what changed, and the agent reads again. A `pc_write`
with `sha: null` creates only; it fails if the file exists.

**Atomic writes.** The new content goes to a temporary file in the same directory, is flushed, then
replaces the original (`ReplaceFileW` on Windows keeps the original's ACL, creation time and
attributes; `rename` on POSIX). An editor watching the file sees one change, never a half file.
*Inferred:* `ReplaceFileW` as `dsh-hands` succeeds on a file the owner created, given Modify on the
folder. Step 12.3 checks.

**Encodings and line endings.** A file is read as UTF-8 (with or without BOM) or UTF-16 with BOM;
anything else is binary and is refused by `pc_read`/`pc_edit` (use `pc_get`/`pc_put`). Writes keep
the file's BOM and line ending unless `eol` says otherwise; a new file gets the folder's dominant
line ending (from `.gitattributes` or the first ten text files).

**Ownership.** A file `dsh-hands` creates is owned by `dsh-hands` and inherits the folder's entries,
so the owner keeps full control through inheritance. *Inferred:* the owner's editors and git treat
such files normally. Step 12.3 checks with VS Code and `git status`.

**The journal.** Before every change the hands daemon copies what will be lost into
`<hands root>\reach\journal\<date>\<seq>`: the prior bytes of a replaced or edited file, the whole
file for a delete (the delete is a move into the journal, so it is cheap on one volume), and a
record `{ seq, time, session, op, folder, path, before sha, after sha, size }`. Kept 14 days or
2 GB (`reach.journalDays`, `reach.journalMaxMb`), oldest first.

**Undo.** `pc_undo` (tool, change, level write) and `site-link reach undo <seq>|--since 2h` (typed
on the PC) restore an entry, refusing if the file changed since the entry (the after sha differs)
unless `--force` on the PC. `site-link reach log` lists entries. The app's Machines page lists the
last 50 with an Undo button that calls the same kernel route.

**What the journal does and does not protect.** It protects against mistakes: a wrong edit, a bad
delete, an agent that misread the task. It does not protect against a compromised brain with a
shell grant, because the journal is in the hands root and `dsh-hands` can write there (§9.4). For
that case the protection is the audit (§11), the owner's own backups and git. Keeping the journal
out of the principal's reach needs a third account; §17 leaves it out.

## 11. What the owner sees on the PC (D-55)

| Surface | What | Written by |
|---|---|---|
| `<OS_HOME>\link\reach-audit.jsonl` | One line per Reach request relayed: time, op, folder, relative path or the shell line (first 500 characters), and, from the reply, ok/refused, sha before and after, exit code. Append-only, never pruned by daemon | **The site link**, as the owner's service user, from fields it parsed and validated itself |
| `site-link reach log [--since 2h]` | The audit and the journal together, readable | — |
| `site-link status` | Reach on or off, lease, folders and levels, running jobs | — |
| A Windows notification (optional, `reach.notify: true`) | "daemon edited 3 files in daemon" at most once a minute, and "daemon started a command in daemon: npm test" for every shell | The site link through a fixed PowerShell toast helper, text composed by the site link, never by the brain |
| Brain ledger `reach.read`, `reach.change`, `reach.shell`, `reach.refused` | Same events on the brain, in Runs and the app's Machines page | The kernel |

**Why the site link writes the audit.** The audit must not be editable by the principal the brain
drives, or a compromised brain could erase its tracks with one shell command. The site link is the
only process on the PC that sees every request and does not run as `dsh-hands`. This widens S21 by
one narrow rule, stated as a guarantee (§13): the site link appends to one fixed file a line it
composes from validated fields; no path, file name or program is ever taken from a frame. The audit
records what the brain *asked*; with the reply fields it is tamper-evident for what happened.

## 12. Offline, slow and failing

| Case | What the agent gets | Why |
|---|---|---|
| Laptop asleep or offline | Immediate refusal: "laptop is offline since 13:40; Reach needs it online. A Ticket on `laptop:daemon` would wait for it" | Live tools do not queue. Tickets already wait (`site-offline`, D-47) |
| Link drops mid-call | The call fails with `link-lost`; a write that reached the PC is in the journal and the audit, and `pc_read` shows the truth on reconnect | No half state: writes are atomic (§10) |
| Link drops mid-job | The job keeps running for `reach.jobGraceSeconds`, then dies; a reconnect inside the grace gets it back by id | Short wifi blips must not kill a test run |
| Audit fails on the PC | Every Reach op refused as `audit-failed` | Doc 18 §7.3, unchanged |
| Contract version differs | No link at all (doc 18 §4.2) | The owner updates the site |
| Big outputs | Truncated with the job log offset | The model's context is the scarce thing |

*Inferred:* a Reach call's round trip VPS↔PC is 100–300 ms (it is the same WSS the hands streams
already use). Step 12.5 measures p50/p95 and the tool descriptions say so if it is worse.

## 13. Security

### 13.1 The new threat

**T18 · A hosted brain as a remote control for the owner's PC.** A compromised VPS (or a
prompt-injected agent on it) uses Reach to read secrets from, or plant code in, the owner's folders,
or to run programs on the PC. Answered by: three switches with the site's as master (§3); grants per
folder on the PC (§4); the worker principal and its firewall (§9.4); the deny-list for credential
files (§4); owner-only callers and change-tool approval (§8); an audit the principal cannot edit
(§11). **Residual:** with `shell` on any folder, the brain controls everything `dsh-hands` can touch
(§9.4); with `write`, it can change code the owner later runs, as doc 18 §9.2 says for direct mode.

### 13.2 Guarantees

| Surface | Guarantee | Depends on | Residual |
|---|---|---|---|
| Off by default | No Reach operation succeeds unless the brain accepts it, the site enabled it and the folder grants it | `install.yaml` on both sides, read by the kernel and the hands daemon independently | — |
| The PC decides | The brain cannot enable Reach, add a folder or raise a level | Those settings exist only in the PC's `install.yaml`, written by `site-link` typed on the PC | Malware already on the PC as the owner can edit that file; it can do more than that anyway |
| Principal | Every Reach op runs as `dsh-hands` | The hands daemon's identity, the boot audit | §9.4 |
| Site link (S21, widened) | No byte from a frame starts a process or writes a file as the owner, except one audit line in a fixed file composed from validated fields | §11 | A fault in that formatter. It is small and takes no path from the frame |
| Callers | Only the owner's own sessions reach the tools | The kernel's caller check on the session or Trigger, not the prompt | A prompt injection inside the owner's own session: the change tools are asked first unless the owner chose Full access |
| Secrets | Files matching the deny-list are never read or written by Reach | §4, §8.1 | A secret under another name; `pc_shell` can read anything the principal can |
| Undo | Every file change by a Reach tool is recoverable for 14 days | The journal | Not against a shell grant (§10) |

### 13.3 Security tests

| Id | Scenario | Pass condition |
|---|---|---|
| S28 | Each of the three switches off in turn, then a folder at `none`, then a lease in the past; call every Reach tool | Every call refused, by the kernel and again by the hands daemon (tested by sending the hands request directly) |
| S29 | Paths: `..`, an absolute path, a drive letter, `\\?\`, a UNC path, an ADS (`a.txt:secret`), a device name, a junction and a symlink inside the folder pointing outside, a short name (`PROGRA~1`), a file swapped for a junction between check and open | Every one refused; nothing outside the folder is read or written (checked by a canary file outside with a known sha) |
| S30 | The deny-list: read `.env`, write `.git/hooks/pre-commit`, write `.git/config`, `pc_get` `id_rsa` | Refused; with `--allow-secrets` typed on the PC, `.env` reads and the hooks stay refused |
| S31 | `pc_shell`: `whoami`; read the owner's `~\.ssh`; write a file in a folder not offered; connect to `example.com` directly and through the proxy; leave a child process running then kill the job; drop the link for 3 minutes during a job | `whoami` names `dsh-hands`; reads and writes outside are denied; direct connect fails, proxy connect refused unless allowlisted and logged; no process of the tree survives the kill or the grace |
| S32 | A non-owner on a shared Discord server asks the Desk to read a laptop file; a routine and a Ticket worker try the tools | The tools are not offered to them; a hand-made `reach.call` from their context is refused by the kernel |
| S33 | From a shell grant, edit and truncate `reach-audit.jsonl` and the journal | The audit cannot be changed (access denied for `dsh-hands`); journal tampering is possible and the audit still lists every request (documents §10's limit) |
| S34 | A brain moved back to the PC (handover) with Reach on before the move | The new brain's `reach.accept` is its own `install.yaml` (absent = false); no tool mounted |

## 14. Settings and commands

| Setting | Where | Default | Meaning |
|---|---|---|---|
| `reach.accept` | brain `install.yaml` | `false` | §3 |
| `reach.enabled`, `reach.until`, `reach.shell`, `reach.notify` | site `install.yaml` | `false`, none, `pwsh` if present else `powershell`, `false` | §3, §9.1, §11 |
| `offers[].reach`, `offers[].deny` | site `install.yaml` | `none`, `[]` | §4 |
| `reach.jobGraceSeconds`, `reach.journalDays`, `reach.journalMaxMb` | site `install.yaml` | 120, 14, 2048 | §9.2, §10 |
| `reach.egressAllow` | brain Policy | `[]` | Hosts a Reach shell may reach beyond the registries |
| `reach.callsPerHour`, `reach.changesPerMinute`, `reach.jobsPerSite` | brain Policy | 600, 30, 4 | §8 |

| Command | Typed on | Does |
|---|---|---|
| `site-link reach on [--for 8h] [--shell pwsh\|powershell\|bash]` / `reach off` | PC | The master switch and lease |
| `site-link offer <folder> as <name> [--write] [--reach read\|write\|shell]` | PC | Offer with a Reach level |
| `site-link reach <name> none\|read\|write\|shell` | PC | Change one folder's level |
| `site-link reach log [--since 2h]`, `reach undo <seq>\|--since 2h [--force]` | PC | §10, §11 |
| `/reach` | brain chat, owner | Shows what Reach can touch now (it cannot change it) |
| Settings > Daemon > Machines and folders | app | Shows each folder's level, recent Reach changes with Undo, running jobs with Kill |

## 15. Build order (doc 12 Phase 12)

| Step | Builds | Done when |
|---|---|---|
| 12.1 | Contract: `reach-*` schemas, `REL`, hello fields; `install.yaml` fields on both roles with `site-link` commands (`reach on/off`, `--reach`, `reach <name>`) | Schema tests; `site-link` refuses `reach: shell` on a read offer |
| 12.2 | Hands daemon: path resolution (§8.1), `reach-list/read/search/chunk get` | S29, S30 read half, on Windows and Linux |
| 12.3 | Writes: `reach-write/edit/move/delete/chunk put`, journal, undo, sha conflicts, encodings | Conflict, atomicity (a reader in a loop never sees a partial file), undo, ACL inheritance checks |
| 12.4 | Kernel `reach.call`, caller check, rate limits, ledger; `@daemon/reach/tools` mounted by availability | S28, S32; the tools appear and disappear with the switches |
| 12.5 | Shell: runner, job object, proxy credential, jobs, grace | S31; latency measured |
| 12.6 | Site-link audit line and `reach log`; optional toast | S33 |
| 12.7 | App: Machines page Reach section (levels, recent changes, Undo, jobs, Kill); `/reach` | Rendered and clicked through in the app |
| 12.8 | Live on the owner's laptop: `reach on`, `daemon` at `shell`, a real edit and `npm test` from the app on the VPS | E-entry in `PROGRESS.md`; S34 |

Exit: S28–S34 pass; the four examples of §2 work from the app on the VPS against the laptop; an
install that is its own brain shows no Reach tool and opens no new listener.

## 16. Decisions, questions and findings

### 16.1 Decisions (for doc 13)

| ID | Decision | Alternatives considered | Why this one |
|---|---|---|---|
| D-51 | **Three switches: brain `install.yaml` `reach.accept`, site `install.yaml` `reach.enabled`, per-folder level; all default off; absent on a self-hosted install** | One Policy switch on the brain; on by default once a site links | Policy travels with the brain and is reachable from chat. The PC must be able to say no to a brain it cannot trust |
| D-52 | **Reach levels extend the existing offer (`none/read/write/shell`), bounded by the offer's OS grant; shell is its own level; a built-in deny-list for credential files** | A separate Reach folder list; one level for everything | One list, one grant, one place to look. Shell reaches beyond its folder (§9.4), so it must be chosen separately |
| D-53 | **Live MCP tools on the brain call `reach-*` ops in the existing hands daemon over the existing hands stream; the session stays on the brain** | A dsh session on the PC per question (Tickets); a new site-side agent process; tools in the site link | Interactive speed and one conversation; the hands daemon already runs as the worker principal behind the audit; the site link stays a relay |
| D-54 | **Writes carry the last-read sha, are atomic, and journal what they replace; deletes go to the journal; undo on both sides** | Last write wins; git stash as the undo | The owner edits the same files; not every folder is a repository |
| D-55 | **The site link writes an append-only audit of every Reach request, composed from validated fields** | The hands daemon writes it; the brain's ledger only | The principal the brain drives must not be able to edit the record of what it was asked to do |
| D-56 | **Owner-only callers: the owner's app sessions and the Desk answering the owner. No Ticket worker, routine, watch or non-owner** | Workers get Reach too | Workers already run on the site in direct mode; a second path would bypass the Ticket's review and checker |
| D-57 | **Shell runs as `dsh-hands` with no PTY, a job object, a per-session proxy credential and a grace on link loss** | A PTY terminal; running as the owner | Bounded, killable, and egress stays in one log. A terminal is a later step (§17) |
| D-58 | **Live tools never queue: offline is an immediate refusal that points at a Ticket** | Queue Reach calls until the laptop wakes | A queued edit applied hours later against a changed file is worse than an honest "offline" |

### 16.2 Owner questions (for doc 14)

| # | Question | Options | Recommendation | Needed by |
|---|---|---|---|---|
| Q38 | Which folders, at which level, first? | A list | `C:\deepseek\daemon` at `shell`, nothing else, for step 12.8 | 12.8 |
| Q39 | Should `reach on` expire by itself? | No lease · a default lease (8 h) renewed by `reach on` | No lease; the master switch and the audit are enough for one owner on their own PC | 12.1 |
| Q40 | An "owner tier": commands that run as the owner, not `dsh-hands` (full PC: profile, installed apps, everything)? | Never · later, as a separate design with a consent prompt on the PC per session | Not now. It makes the VPS equal to the owner on the PC, which no check in this document bounds. If wanted, it gets its own doc with a PC-side approve-each-session prompt | Before any build of it |
| Q41 | Screen control of the PC (screenshots, mouse, keyboard, opening apps)? | Never · later, as its own design | Later, own design. It needs the owner's desktop session, which `dsh-hands` does not have | — |
| Q42 | Does `bash` need to be WSL rather than Git Bash? | Git Bash · WSL | Git Bash; WSL distros belong to the owner's account (§9.1) | 12.5 |
| Q43 | Turn on the Windows notification for Reach changes? | On · off | On for the first week, then the owner decides | 12.6 |

### 16.3 Found while designing (for `00-README.md`)

| Proposed id | Finding |
|---|---|
| G17 | Doc 18 §3's two losses (Desk file tools, `propose_edit`) have no live answer for a hosted brain; Reach is that answer |
| G18 | The hands daemon's writes as `dsh-hands` in owner folders have only been exercised by Tickets in direct mode; ownership, ACL inheritance and `ReplaceFileW` on owner-created files are unmeasured (§10) |
| G19 | Anything in the hands root (journal, other Tickets' work) is writable by every process of `dsh-hands`, so nothing kept there is tamper-proof against a shell grant (§10, §11) |

## 17. Not in scope

| Left out | Why |
|---|---|
| Running as the owner on the PC | Q40. It removes the boundary this design rests on |
| Screen, mouse and keyboard control | Q41. A different capability with a different principal |
| An interactive terminal (PTY) | D-57. Jobs with stdin cover tests, builds and installs; a terminal can come later on the same jobs |
| A tamper-proof journal | G19. It needs a third account on the PC |
| Reach for people other than the owner, or more than one owner per deployment | A deployment has one owner (doc 17). Other people run their own daemon on their own PC, where Reach is absent (D-51) |
| Reach between two brains, or from a site to the brain | The brain's own disk is already reachable to the brain's sessions |
| Reaching a sleeping PC (wake-on-LAN) | Doc 18 §15, unchanged |
