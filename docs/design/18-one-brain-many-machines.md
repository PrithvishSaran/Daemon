# 18 · One brain, many machines

How daemon runs across the owner's laptop and the VPS as one assistant. The owner's answer to Q29
is "dual": the VPS is the brain when daemon is hosted there, and the laptop is the brain when
daemon runs only locally. This document says what "brain" means in code, what the other machine
may and may not do, how a machine lends its hands to a brain it dials out to, how a Ticket waits
for a sleeping laptop, and how the brain moves from one install to the other.

**Status: accepted; steps 11.1–11.10 built on 2026-11-11 (branch `phase-11`, 102 test files, 599
tests; deviations V58–V63 in `PROGRESS.md`). 11.11–11.12 wait for the owner.** It was written after reading
the build (`C:\deepseek\daemon`, branch `phase-10b`, commit `b42d2b3`, 91 test files, 543 tests)
and the VPS deployment notes in `PROGRESS.md`. It replaces the outline in doc 17 §8.4. Doc 12
planned an adversarial debate for this phase; this is the design pass only. Requirement: R-I7
(proposed here: one assistant across the owner's machines that answers while the laptop sleeps).
Decisions: D-43 to D-50 (§14). Owner questions: Q31 to Q37 (§14). Build plan: §13, for doc 12
Phase 11.

A sentence that starts with *Inferred:* states something this design relies on that was not
confirmed in the docs or the code. Each one names the build step that must check it. A fact
marked "(deployment notes)" comes from the notes of the VPS deployment of 2026-11-10 and is in
neither `PROGRESS.md` nor these docs; step 11.11 checks each on the machine.

## 1. What the build gives, and what it assumes

| Fact | Where it is | What it means here |
|---|---|---|
| The hands daemon speaks a small protocol after a key handshake: `spawn`, `exec`, `watch`, `probe`, `attach`, `kill`, `list`. An attached connection becomes the child's raw stdio (ACP) | `packages/contract/src/hands.ts`, `hands-daemon/src/server.ts` | Remote hands can carry this protocol unchanged over a network stream |
| A child lives only while its bridge is attached; closing the bridge kills it | `hands-daemon/src/children.ts` | A lost link leaves no worker running unsupervised |
| A child reaches three loopback endpoints: the model broker in the host, and the baton RPC and the egress proxy in the kernel | `packages/relay/src/acp.ts`, `kernel/src/kernel.ts` (`hands.endpoints`) | Three connections must travel back from a site to the brain |
| The kernel and the host open a site's files directly in eight places: `prepareWork` and `deliver` (`packages/relay/src/workspace.ts`), the leg log (`packages/relay/src/leg.ts` `observe`), the site probe (`kernel/src/sites/sites.ts` `measure`), the starter endpoints (`kernel/src/sites/endpoints.ts`), the `disk` and `file-age` probes (`kernel/src/watches/probes.ts`), the attach check (`kernel/src/tickets/attach.ts`), the self-work diff (`kernel/src/selfwork.ts`), and the learner's reading of leg session logs (V31; taken from `PROGRESS.md`, the code was not read for this document) | as listed | Each needs a form that runs on the machine that has the files |
| The shell of a hands command is chosen from the platform of the process that composes it | `HANDS_SHELL` in `packages/contract/src/hands.ts`, `packages/relay/src/check.ts`, `gitLine` in `kernel/src/watches/probes.ts` | Wrong as soon as a Linux brain composes a line for a Windows site |
| The machine site is one row, `kind = 'machine'`, named `machine`. Doc 17 §2 says its identity comes from `os.yaml`'s install id | `kernel/src/sites/sites.ts` `machine()` | **The docs and the code disagree; the code is followed.** A second machine needs the install id on the row (§2.2) |
| The backup copies `os.yaml` and `gateway.yaml` whole. `os.yaml` holds the install id; `gateway.yaml` holds the path of the credential store and which platforms are on | `kernel/src/backup.ts` (`FILES`), `kernel/src/os-yaml.ts`, `kernel/src/gateway/config.ts` | A restore onto another install must not take those two files as they are (§6.3) |
| Nothing reads a backup back. The restore in E22 was done by hand | `kernel/src/backup.ts`, `PROGRESS.md` E22 | Moving the brain needs restore code |
| Schedules use the process's local time (`backup.at`, the digest, `localDay`) | `kernel/src/backup.ts`, doc 05 §8 | A brain moved to a machine in another time zone shifts every schedule (§6.3) |
| A Ticket's stage is derived from records, never stored; the relay takes Tickets whose stage is `queued` | `kernel/src/tickets/stage.ts`, `kernel/src/tickets/legs.ts` `runnable` | `site-offline` can be derived the same way (§5.1) |
| An outbox item for a platform with no adapter fails after its attempts | `kernel/src/gateway/sender.ts` | A moved brain must start paused (§6.4) |
| Quota scales are rows in `os.db`, learned from the owner's Codex CLI logs. A Ticket with a cap and no scale parks as `budget-no-scale` | `kernel/src/budget/learner.ts`, `kernel/src/budget/meter.ts` | The VPS has no such logs (§11) |
| `ws` 8.21.3 is in the lockfile as a development dependency: the Discord and Slack adapters' test fakes use its server, and the adapters themselves use Node's built-in WebSocket client | `packages/adapter-discord/package.json` | A WebSocket server in the kernel needs no network install, only `ws` as a runtime dependency of the kernel. The site link can use the built-in client |
| The boot audit exists for Windows only; elsewhere `audit-cli.ts --json` answers `{"designed":false}`, which the `boot-audit` self-watch reports as healthy | `hands-daemon/src/audit-cli.ts`, V56 | §7 designs the Linux half |

## 2. The deployment model

### 2.1 Terms

| Term | Meaning | Identity |
|---|---|---|
| **Install** | daemon on one machine: its code, its `<OS_HOME>`, its credential store | `installId` in `os.yaml` (built) |
| **Deployment** | One brain and the sites that work for it | `deploymentId` and `epoch`, in `os.db` (new, §6.1) |
| **Brain** | The one install of a deployment that runs the kernel and the host | An install whose role is `brain` and whose `os.db` is not sealed |
| **Site install** | An install that lends its hands to a brain elsewhere | An install whose role is `site` |

There is never more than one brain in a deployment. Two deployments side by side, each with its
own brain, its own state and its own bot tokens, is what exists today (the laptop and the VPS) and
stays legal: it is two assistants that share nothing, with the costs doc 17 §8.2 lists. A laptop
that joins the VPS as a site ends its own deployment.

### 2.2 Where the role lives (D-43)

The role is a setting of the install, in a new file `<OS_HOME>/install.yaml`. It is not in Policy
and not in `os.yaml`.

| Candidate | Why not |
|---|---|
| Policy | Policy is rows in `os.db`, and `os.db` is what moves when the brain moves. The destination would inherit the source's role |
| `os.yaml` | It is copied by the backup (`FILES` in `backup.ts`), so a restore would carry it too |

`install.yaml` is never part of a backup and is never written by a restore. When the file is
absent the role is `brain`, so a local-only install needs nothing new and behaves exactly as
today.

```yaml
# <OS_HOME>/install.yaml on a site. Written by `daemon site join` and `daemon site offer`.
role: site
site:
  name: laptop
  brain: https://link.203-0-113-10.sslip.io    # an example name (§4.3)
  deployment: 0193a1c2-...        # learned at pairing
  epochSeen: 3                    # the highest brain epoch this site has accepted
  folders:
    daemon: { path: 'C:\deepseek\daemon', access: read }   # read: copy mode only; write: direct mode allowed
```

On a brain that accepts sites the file holds the loopback address of the link listener and the
fixed loopback ports of §7.1. The numbers are proposals. A brain without this entry opens no
listener.

```yaml
# <OS_HOME>/install.yaml on a brain that accepts sites.
role: brain
brain:
  link: 127.0.0.1:3094
  ports: { proxy: 3095, baton: 3096, broker: 3097 }
```

**Machine sites get their install id.** Migration 0028 adds `install_id` to `sites` and fills the
one existing machine row from `os.yaml`. A repo site gets `machine_id`, the machine site it is on.
A Ticket gets `exec_site_id`, the machine its legs run on. When an `os.db` arrives on another
install, the kernel finds no machine row with its own install id and creates one; the old row
stays and is now a remote machine that is offline until that install joins. Field notes, watches
and Tickets of the old machine keep their site. How house rules scoped to the name `machine`
follow their row (the `scope` column is JSON; whether it holds names or ids was not checked) is
settled in step 11.2, with test 6.

### 2.3 What each role runs

| Process | `brain` | `site` |
|---|---|---|
| Supervisor | yes | yes |
| Kernel (adapters, gate, outbox, clock, Tickets, baton, proxy, backup) | yes | **no** |
| dsh host (Desk, Router, memory, learner, relay, model broker) | yes | **no** |
| Panel and app | yes | no |
| Hands daemon | yes | yes, as the worker principal only (§7.3) |
| Site link (new, §4) | no | yes |
| Link hub (new, inside the kernel) | only when `install.yaml` names a listener | no |

**Recommendation:** a site install runs the hands daemon and the site link and nothing else. The
main alternative, a second kernel on the site that holds channels or a queue (the "porch", doc 17
§8.3 option C), needs a sync protocol between two writers, which D-31 exists to avoid.

### 2.4 What an install refuses while it is not the brain

An install in role `site`, or with a sealed `os.db` (§6.1), does none of the following. The
supervisor does not start the kernel or the host, and the kernel checks both conditions itself at
start and exits with a fixed code, so starting it by hand changes nothing.

| It never | Why it matters |
|---|---|
| Connects a bot token, even one still in its credential store | One token, one consumer (doc 17 §8.2) |
| Runs the gate, a Desk or the Router | One assistant answers |
| Runs the clock: routines, watches, digests, the backup, the learner, the dream | No duplicate standing orders |
| Sends from an outbox | No duplicate messages |
| Calls a model or refreshes the Codex grant | One refresher (C-4) |
| Writes `os.db`, creates a Ticket or changes Policy | One writer per deployment (D-31) |

What it does: it runs the hands operations that arrive on its link, as the worker principal, and
it answers `daemon site status` locally.

## 3. Who owns what

| Thing | Local-only (laptop is the brain) | Hosted: the VPS (brain) | Hosted: the laptop (site) |
|---|---|---|---|
| `os.db`: Tickets, baton, Book, ledger, Policy revisions, incidents, sites, field notes, house rules, standing answers, quota scales | Laptop | VPS | None live. Its old `os.db` stays on disk, sealed, as history |
| Memory (Level 0 and Level 1) | Laptop | VPS | None |
| Skill library (`<OS_HOME>/library`, a git repository) | Laptop | VPS | A published read-only copy for its workers, pushed by the brain (§4.6) |
| Routine and watch files, `owner.yaml`, `policy/` | Laptop | VPS | None |
| Chat adapters and the bot tokens they use | Laptop's store, laptop connects | VPS's store, VPS connects | Its store may still hold tokens; nothing connects them |
| Codex grant | Laptop's store | VPS's store (its own sign-in, Q34) | Not used by daemon. The owner's own Codex CLI there is a separate user of the allowance (C-11) |
| Model broker, egress proxy and `egress_log`, baton RPC | Laptop | VPS, for every site | Loopback forwarders only (§4.5) |
| Backups | Laptop | VPS (mirror: Q36) | None |
| Hands world: worktrees, child homes, leg session logs | Laptop | VPS, for Tickets that run on the VPS | Laptop, for Tickets that run on the laptop |
| Site key | — | The public half, in `os.db` | The private half, under the owner's profile |
| Panel, app, Settings > Daemon | Laptop | VPS, behind the link-as-key gate | None; `daemon site status` |

Two things the owner loses for laptop folders when the brain is hosted, both because they act as
the owner on the machine the kernel runs on:

- **The Desk's file tools read the brain's machine.** A question about a file on the laptop becomes
  a `quick` Ticket on the laptop site, and waits if the laptop is asleep.
- **`propose_edit` applies patches as the owner (V16).** It works only for repositories on the
  brain's machine. An edit to a laptop repository is a `quick` Ticket there.

## 4. Remote hands

### 4.1 The picture

```text
 SITE (laptop, role: site)                         BRAIN (VPS, role: brain)
┌─ hands daemon (worker principal) ──┐            ┌─ Caddy :443, host link.<name>, no gate ───┐
│  ACP child = the dsh session       │            │              │                            │
│  exec · watch · probe · work       │            │  kernel: link hub (model-free)            │
└───────────▲────────────────────────┘            │    ├─ sites pipe ◄── relay (dsh host)     │
            │ hands pipe (key handshake)          │    ├─ baton RPC                           │
┌─ site link (service user) ─────────┐  outbound  │    └─ egress proxy                        │
│  holds the site key; relays bytes  │ ═════════► │  dsh host: relay, model broker (grant)    │
│  loopback: broker, baton, proxy    │  one WSS   └───────────────────────────────────────────┘
└────────────────────────────────────┘  many streams
```

The site link dials out. The laptop opens no port. One connection carries numbered byte streams,
each with its own flow-control credit, so a long model stream cannot starve a control frame.

| Opened by | Target | Carries | Ends at |
|---|---|---|---|
| Brain | `hands` | The existing hands protocol, unchanged: control frames, or an attached child's stdio | The site's hands pipe |
| Site | `broker` | A child's model request and its SSE reply | The host's model broker |
| Site | `baton` | A child's baton RPC call | The kernel's baton RPC |
| Site | `proxy` | A child's proxy connection (`CONNECT`, or `GET`/`HEAD`) | The kernel's egress proxy |

No other target exists in either direction. Every endpoint a site can reach on the brain already
demands a per-leg bearer (the broker's placeholder, the baton bearer, the proxy credentials), so
the site key alone opens nothing there.

**The hub is in the kernel.** The kernel records which sites are linked, which the stage
derivation of §5 needs, and the link then survives a host restart. The relay reaches a site's
hands through one more local pipe on the kernel (`sites`, same key handshake as the RPC pipe; the
first frame names the site), which the kernel splices to a new `hands` stream. The main
alternative, a hub in the host next to the relay, would drop every site at each nightly host
restart.

### 4.2 Pairing, authentication and key rotation

1. The owner sends `/site pair as laptop` to the brain. The kernel answers with a code: 8
   characters from a cryptographic random source, valid for 10 minutes, usable once, dead after 5
   wrong attempts. Only its hash is stored (`site_pairings`).
2. On the laptop the owner runs `daemon site join https://link.<name> --code ABCD-1234`. The tool
   refuses unless the worker principal is installed and its audit passes (§7.3). It creates an
   Ed25519 key pair (`node:crypto`), keeps the private key in `<OS_HOME>/link/site.key`, and sends
   the code, the public key, the install id and the platform to `POST /link/enrol` over TLS.
3. The kernel binds the public key to the machine site with that install id, creating the row if
   there is none (`site_keys`), and answers with the deployment id and the epoch. It sends the
   owner one message: "Site laptop joined (key 7f3a-91c2). Not you? /site revoke laptop". The tool
   prints the same fingerprint.
4. `join` writes `install.yaml` with `role: site`. If this install has an unsealed `os.db`, the
   supervisor starts the kernel once with `--seal` (§6.1) before it starts the site link, so the
   kernel stays the only writer of that file.

**Every connection:** TLS to the brain's name proves the brain. The hub then sends a nonce, and
the site signs the nonce with the deployment id, its site id and its `epochSeen`. The hub checks
the signature against a key that is not revoked. The hello that follows carries the contract
version, the site's platform and shell, its hands root, its loopback forwarder addresses, its
offered folders, the hash of its library copy, its audit result and its clock.

| Choice | Recommendation | Main alternative |
|---|---|---|
| Key type | An asymmetric key per site. The brain stores only public keys, so they travel in a backup without putting a secret in it (doc 17 §7 keeps credentials and keys out of backups) | One shared HMAC secret per site, as `packages/contract/src/auth.ts` does on a pipe: simpler, but a stolen backup would then let its holder pose as the brain's counterpart |
| Who issues the code | The brain, and the owner types it on the site, as doc 17 §8.4 says | The site asks and the owner approves from an owner account (the shape of doc 03 §4): it leaves an open endpoint that anyone can fill with requests |
| Proof of the brain | TLS on the name typed at pairing, plus the epoch rule of §6.6 | A brain identity key: it would have to move with the brain or force every site to pair again |

**Rotation.** `daemon site rotate` makes a new key pair and sends the new public key over the
live link, signed by the old key. The old key is revoked at the first hello signed by the new one,
so a crash in between locks nobody out. Nothing forces a rotation on a schedule.

**Revocation.** `/site revoke <name>` on the brain closes the link, refuses the key from then on,
ends that site's running legs as `interrupted` and revokes their bearers. The site must pair
again.

**One key, one link.** A second live connection with a key that already has one closes both,
suspends the site and sends the owner one `alert`: a copied key is the only way that happens.

A contract version that differs on the two sides refuses the link with a message naming both
versions. The owner updates a site; the brain never does (§15).

### 4.3 Transport

**Recommendation: WebSocket over TLS, through the existing Caddy on the VPS, on its own host name
and outside the link-as-key gate.**

| Question | Answer | Why |
|---|---|---|
| Through Caddy? | Yes | One public port (443) and one place that renews certificates, on a machine that also hosts another application. Outbound 443 leaves any network the laptop is on |
| Through the gate's `forward_auth`? | No | The gate's key is a link for people in a browser, and a link gets passed on. A site proves itself with its own key. The link gets a host name of its own beside the two the gate serves (for example `link.203-0-113-10.sslip.io`), which serves two paths, `POST /link/enrol` and the upgrade at `/link/connect`, and answers 404 to anything else |
| Which process listens? | The kernel, on loopback | §4.1 |
| Which library? | `ws` for the hub's server (in the lockfile today as a development dependency; it becomes a runtime dependency of the kernel). Node's built-in client on the site | No network install; Node has a WebSocket client and no server |

Before the signature is checked a connection can do nothing. `enrol` is limited per code and per
source address, and a code exists only for 10 minutes after the owner asked for it. The kernel's
GitHub receiver is built the same way: a loopback listener that verifies a signature before it
parses anything (V38).

The main alternative is an SSH reverse tunnel from the laptop. The deployment reaches that machine
as root (`PROGRESS.md`, "VPS"), so the tunnel's key would be a root login, and port 22 there timed
out more than once during the deployment (deployment notes).

### 4.4 Reconnect and backoff

| Rule | Value | Reason |
|---|---|---|
| Heartbeat | A ping every 15 s; the peer is gone after 45 s of silence | A sleeping laptop sends no goodbye |
| Backoff | 1 s doubling to 60 s, with jitter, forever | V8's rule: a network error never stops a link |
| After a wake | The site link sees a gap in a 5 s timer, drops the dead socket and dials at once. For two minutes it retries at most 15 s apart | The laptop's network returns some seconds after the wake |
| Auth failure | A revoked key stops the fast retries. The site link then tries once every 15 minutes and `daemon site status` says to pair again | A refused key is not a network error |
| Clean stop | The site link sends `bye` with a reason | The brain can tell "stopped" from "vanished" |

*Inferred:* Windows can tell a process that sleep is about to start early enough to send one
frame (`Win32_PowerManagementEvent`, read by a fixed helper script). Step 11.7 measures it. If it
works, the last frame before sleep is `bye: sleeping`; if not, a sleeping site is simply a site
that stopped answering.

### 4.5 Which operations travel, and what runs where

| Operation | Runs | Changed? |
|---|---|---|
| `spawn`, `attach`, `kill`, `list` | The ACP child, which is the dsh session with its shell and file tools, on the site as the worker principal | No |
| `exec` (contract checks, the checker's reproductions, `baton_run`) | The site, in the Ticket's worktree | Its process now dies with the connection that asked for it |
| `watch` (`command`, `git` and `deps` probes) | The site, in an offered folder | The site refuses a folder it did not offer (§4.7) |
| `probe` kind `tools` (field notes) | The site | No |
| `probe` kinds `layout`, `disk`, `file-age` (new) | The site. Fixed templates: the code that reads manifests and free space today in the kernel, shared with the hands daemon | New |
| `work` (new): `prepare`, `observe`, `log` | The site: makes the work folder ready, reads a leg's session log into typed observations, returns the log | New; replaces the host's direct file calls |

| Stays on the brain | Why |
|---|---|
| The relay loop, the watchdog, the leg ritual and the brief | They read and write kernel records |
| The model broker and the grant | The grant never leaves the brain. A site holds a per-leg placeholder, as a local worker does |
| The baton RPC and every baton record | D-29 |
| The egress proxy, the Mandate allowlist and `egress_log` | One place that decides and logs. A site's egress therefore leaves from the brain's network |
| Code verdicts, watch state, incidents | Kernel code over returned values |

**The session runs on the site.** The alternative, a dsh session on the brain whose shell and file
tools act on the site, would need a remote form of dsh's tool layer, and dsh is not modified
(D-01).

**Egress is tunnelled to the brain's proxy.** The alternative is a second proxy on the site with a
copy of the allowlist: faster for large downloads, but two places that decide and two logs.

Three rules follow from brain and site being different machines:

- **The shell belongs to the site.** Every hands command line is composed for the shell in the
  site's hello, not for the platform of the process composing it.
- **The brain never builds a site path.** The site returns the work folder from `work prepare`,
  and the brain passes that string back unchanged. `path.join` on Linux must never touch a Windows
  path.
- **The relay takes a site's endpoints from its hello.** The child's broker, baton and proxy
  addresses are the site link's loopback forwarders, and the library path is under the site's
  hands root.

V47 left watch probes without the egress proxy, "until Q16 that is the owner's own network
anyway". A remote site always has the worker principal, whose only way out is the proxy, so a
`deps` audit would never reach the registry. Step 11.4 gives each watch run a proxy credential
whose allowlist is the package registry plus the site's `egressAllow`.

### 4.6 How results and logs come back

| What | How | When |
|---|---|---|
| Session updates (the watchdog's heartbeat, stop reasons) | On the attached stdio stream, live | During the leg |
| Progress, evidence, contract, handoff | The child's baton calls, stored by the kernel | At once; durable on the brain before the leg ends |
| Model usage | Metered at the broker, which every request passes | Per request |
| `exec`, `watch` and `probe` results | The reply frame: exit code, the last 16 KB of output, duration | When the command ends |
| What a leg ran into (commands, limits, missing tools) | `work observe` returns typed observations | At leg end |
| The leg's full session log | `work log`, in chunks, resumable, up to `link.logMaxMb` | At leg end, and only while `learner.enabled` is on, because only Capture reads it (V31) |
| The work itself | It stays on the site (§4.7) | — |

The published skill library goes the other way: at link-up the hub compares the hash in the hello
with its own and pushes the copy when they differ (V35 already gives workers a published copy
under the hands root).

### 4.7 The worktree when the brain is elsewhere (D-48)

**A Ticket runs on the machine that has its folder, and the work never leaves that machine.**

| Ticket | Runs on | Work folder |
|---|---|---|
| A folder on the laptop, direct mode (V42) | Laptop | `tickets/<id>/work` in the laptop's hands world is a junction to the folder. Changes land in place |
| A folder on the laptop, copy mode (V41) | Laptop | A clone or copy inside the laptop's hands world |
| No folder (a brief, research, a routine) | The brain's machine | The brain's hands world, as today. This work runs while the laptop sleeps |
| No folder, but the owner's Desk names a machine (`site: laptop`) | That machine | An empty Ticket folder there |

The brain holds the baton (kernel rows, V23) and no copy of the files. A path stored for such a
Ticket means something only together with its site.

**Folders are offered on the site.** `tickets.attachRoots` is checked by resolving links on the
kernel's own disk (`attach.ts`), which a brain cannot do for another machine. So the owner
declares on the laptop which folders it lends: `daemon site offer C:\deepseek\daemon as daemon`,
with `--write` to allow direct mode. The tool runs the same checks `attach.ts` runs (an existing
folder after resolving links, never overlapping daemon's homes), prints the access grant for the
worker principal as doc 17 §2.2 requires (Read and Execute, or Modify with `--write`), and reports
by a probe whether the grant is in place. The hello lists the offered folders. On the brain,
`/adopt laptop:daemon` adopts one; a folder the site did not offer cannot be named. The adoption
card offers "Work in it directly" only for a folder offered with `--write`.

*As built (V90, 2026-11-14):* `offer` applies the grant itself as the folder's owner (no elevation
for a folder the owner owns) and prints the administrator commands only when that is refused;
`daemon site withdraw <name>` ends an offer and removes the worker's entries. The running site link
watches `install.yaml` and sends a new hello when the offers change, so no restart is needed. Offering
stays on the site: the brain cannot widen its own reach. The app lists machines and their folders
(Settings > Daemon > Machines and folders), and its agents start work there with `daemon_work`
(V91), since the app runs beside the brain and cannot see the laptop's disk.

**A copy-mode result is pulled by the owner.** Locally the host fetches the result into the
owner's repository as branch `daemon/<id>`, acting as the owner (`workspace.ts` `deliver`). On a
remote site nothing may act as the owner at the brain's request (S21). The result message names
the site, shows the change list (from `git diff --stat` through `exec`) and gives the one command
to run on the laptop: `git fetch "<work folder>" HEAD:daemon/<id>`. The main alternative, a
site-side helper that fetches the branch by itself, is an action as the owner started from the
internet-facing machine, and is left out (§15).

*Inferred:* after the Q16 install, git may refuse to run for the worker principal in a folder
owned by the owner ("dubious ownership", git's `safe.directory` check). That would affect the
copy-mode clone, direct-mode work and the `git` watch probes, on any install with the worker
principal, local ones included. Step 11.8 measures it; the fix, if needed, is `-c safe.directory`
on the hands daemon's own fixed git lines.

## 5. The `site-offline` stage

### 5.1 The stage reason and its data model (D-47)

`site-offline` is derived, like every stage (doc 08 §4). `deriveStage` gets one more fact,
`siteOffline`: the Ticket's execution site is a remote machine with no live link. The new rule
sits just above `queued`:

```text
parked, reason site-offline   if the Ticket would be queued and its execution site is not linked
queued                        otherwise
```

| Piece | Form |
|---|---|
| The stage | `parked`, reason `site-offline`. `parked` is already a live stage, so bearers and Mandates behave as for any parked Ticket |
| Stored | Nothing per Ticket. The hub keeps link state in memory and writes each link period to `site_links` (site, opened, closed, reason, clock skew) and the ledger (`site.online`, `site.offline`) |
| `relay.runnable` | Unchanged: it returns `queued` Tickets, so a Ticket for an unlinked site is never offered |
| Checks | `checks.pending` leaves out a check whose Ticket's site is not linked |
| Panel | Under health, as "waiting for laptop (offline since 23:10)", not under "Does anything need me?": the owner has nothing to do |

**Recommendation:** derive it. The main alternative is a stored `park` event with a `resume` when
the site returns: that adds a step that can be lost between the link coming up and the Ticket
becoming runnable, and the two-minute promise would then rest on it.

A leg that was running when the link dropped ends `interrupted` (§8), its Ticket is `queued`
again, and the same rule shows it as `site-offline`.

### 5.2 One honest ack

A Ticket created by a person gets one ack, with its own key (`ack:ticket:<id>`, V18). When the
execution site is not linked at that moment, code adds one sentence to that same ack, inside its
word cap:

| What the hub knows | Sentence |
|---|---|
| The site's last frame was `bye: sleeping` (§4.4) | "Your laptop is asleep; this starts when it wakes." |
| The site stopped answering, or said `bye: stopping` | "Your laptop has been offline since 23:10; this starts when it reconnects." |

The request still gets one ack and one result. Nothing more is sent about waiting:

- A Ticket that starts waiting later (queued behind others, between two legs of a campaign, after
  an interrupted leg) says nothing. The owner closed the lid; `/status`, the panel and the Ticket's
  trace show it.
- A Ticket nobody asked for in chat (a routine, a watch's `then`) has no ack and gets none.
- When a site has been offline for `link.tellAfterHours` (24) with work waiting, the owner gets one
  `digest` line for that offline period: "laptop has been offline for 1 day: 2 Tickets and 5
  watches are waiting."

A Ticket created in the first 45 seconds after the lid closed gets the plain ack, because the hub
has not yet called the site gone. Its trace shows the wait.

### 5.3 The two-minute guarantee

**A waiting Ticket with a free slot has a leg started within two minutes of its site
reconnecting.** "Started" means `legs.start` is recorded and the spawn request is sent.

| Step | Bound |
|---|---|
| The hub accepts the hello and marks the site linked | The start of the two minutes |
| Waiting Tickets derive `queued` | The same moment: no record changes |
| The relay's next tick offers them, oldest first | 2 s (`tickMs`, `relay.ts`) |
| `legs.start`, the bearer, `work prepare`, `spawn` | Seconds on a folder that is already prepared |

The design bound is about 10 seconds; two minutes is the promise. It holds when the brain's host
is up, the kill switch is off, the Ticket is otherwise runnable (budget, cooldown), the site's
audit passes and its contract version matches. With more waiting Tickets than slots (`maxLegs`
plus the reserved slot), the rest start as slots free up, in order.

The live exit measures from the wake, which adds the time for the laptop's network to return and
for the site link to dial (§4.4). daemon cannot bound the network; it bounds its own part to 15
seconds after the network is back.

### 5.4 Watches on an offline site

| Probe kind | While the site is offline |
|---|---|
| `command`, `git`, `deps`, and `disk` or `file-age` on a site path | **Not run.** The watch's state is `unknown`, reason "laptop offline since 23:10". It never counts as healthy and never as a failure |
| `http`, `tls`, `github-checks`, `self` | Run as usual: they run in the brain's kernel and need no site |

- A run that did not happen because the site was offline does **not** count toward
  `watches.unknownAfter`. Otherwise five watches on a laptop that sleeps every night would send
  five "could not run" lines every morning. The one line is the per-site line of §5.2.
- An open incident stays open: only the probe closes it (doc 17 §3.5), and the probe cannot run.
- `/watches` and the panel show the last known state with its time and "cannot run: laptop
  offline".
- On reconnect each due watch runs once and nothing missed is listed, the rule doc 17 §3.3 already
  has for sleep.

## 6. Moving the brain

### 6.1 Epoch and seal (D-44)

Migration 0028 adds a table `deployment` with one row: `deployment_id`, `epoch` (starts at 1),
`sealed_at`, `sealed_for_epoch`, `time_zone`, and where the state was last imported from.

- The **epoch** counts how many times this state has changed machines. It is the fencing token.
- A **seal** is the kernel's own record that this copy of the state has been handed on. A kernel
  that finds `sealed_at` set does not start: it exits with a fixed code, and the supervisor holds
  it down as it does for the STOP file and records why in `state.json`. The history stays readable
  with read-only tools (G1 already limits desktop tools to that).

### 6.2 A planned move: `/brain handover`

The owner sends `/brain handover` to the brain that is giving up the role. The kernel, in order:

1. sends one last message, "Handing over. This install stops answering now.", and waits until
   the outbox has sent it;
2. turns the kill switch on: the clock stops, running legs end, and whatever is still queued in
   the outbox is held and travels in the bundle;
3. stops every adapter;
4. writes the seal (`sealed_for_epoch` = epoch + 1);
5. runs the backup job once more into `backups/handover-<epoch>/`. Its manifest gains the
   deployment id, the epoch, the schema version, the time zone and `sealed: true`;
6. exits.

The adapters are off before the bundle exists, so the old brain and the new one cannot both
answer: this is the cut-over order, and it is enforced by the order of the steps.

### 6.3 What the destination checks

The owner copies the bundle to the destination and, with the stack stopped there, runs
`daemon brain import <folder>`. The tool only verifies and stages; the kernel applies the staged
bundle at its next start, so the kernel remains the only writer of `os.db` (D-31).

| Check | Refused when |
|---|---|
| Manifest | A file is missing or extra, or a size or sha256 differs |
| Excluded files | The bundle holds a credential store, `rpc.key` or a panel token |
| Integrity | `PRAGMA integrity_check` on the snapshot, opened read-only, is not `ok` |
| Schema | The snapshot's schema is newer than this install's migrations ("update this install first"). An older one is migrated forward when applied |
| Seal | The bundle is not sealed and `--takeover` was not given (§6.5) |
| What is here now | This install has an unsealed `os.db` of another deployment and `--replace` was not given. The VPS has had its own `os.db` since 2026-11-10 (Q31) |

A refused import leaves the live files byte-identical. When the kernel applies a staged bundle it:
moves the current `os.db` aside (kept, never deleted); puts the snapshot in place; runs any
missing migrations; sets `epoch` to the bundle's epoch + 1 and clears the seal; restores
`owner.yaml`, `policy/`, `routines/`, `watches/` and the library; and records `brain.imported`.

| File in the bundle | On import |
|---|---|
| `os.db`, `owner.yaml`, `policy/`, `routines/`, `watches/`, `library.bundle` | Restored |
| `os.yaml` | Only `ownerPersonId` is taken. The install id stays this install's |
| `gateway.yaml` | Not applied. It is kept beside the live one as `gateway.imported.yaml`. This install's own credential-store path stays, and its chat platforms start **off** |

After an import the kernel boots **paused**, and stays paused until the owner resumes it. Before
that the owner reads the import report:

- **Paths.** Every Policy value that is an absolute path missing on this machine is listed
  (`tickets.attachRoots`, `gateway.edits.editableRepos`, `evolve.harnessRepo`). `backup.mirror` is
  reset to none by a Policy revision, because the nightly job would otherwise fail on it.
- **Time zone.** If the bundle's time zone differs from this process's, the kernel refuses to
  resume and names the line to add to the service (`TZ=Europe/London`). Otherwise every schedule
  would move by the difference.
- **Outbox.** Queued items are counted per platform. An item for a platform that is still off at
  resume fails after its attempts (`sender.ts`), so the report says which platforms to connect
  first.
- **Missed occurrences.** Routine occurrences that fell due during the move are missed, not run
  late, and named in one catch-up line each (V20).

### 6.4 The grant and the channels

Neither travels: the credential store is never in a backup (doc 17 §7).

| Step on the new brain | Rule |
|---|---|
| Sign in to the model route | The new brain has its own sign-in in its own store (Q34). The built setup section does this (Q6). Until it exists the brain can acknowledge and cannot answer |
| Enter the bot tokens | In Settings > Daemon or the panel (V49, V51). After a planned move the same tokens may be used, because the old brain is sealed and its adapters are off. After a takeover they may not (§6.5) |
| Resume | `/resume` from the app or the panel, which are reachable before any chat platform is |

*Inferred:* a second sign-in on the same account gives a refresh token that does not rotate the
first one. If it does not, the conflict of C-4 remains between the brain and the owner's own tools
on the laptop, and a refresh failure must reach the owner. For that there is one new self-watch,
`grant`: it fails when the last model request was refused for authentication, at `next` severity.
Step 11.10 checks the assumption.

*Inferred:* the Telegram offset the adapter persists (D-26) is stored in `os.db`. If so it moves
with the bundle, and a message sent during the move is read by the new brain with no loss and no
repeat. Step 11.9 checks where the adapter state lives.

### 6.5 A forced move: takeover

When the old brain cannot be reached (a lost VPS, a stolen laptop), the newest nightly backup is
imported with `--takeover`. It is not sealed, so nothing proves the old brain has stopped. Two
machines with no third party between them cannot stop an unreachable machine from acting; what can
be arranged is that the things it would act through refuse it.

| Rule | Mechanism |
|---|---|
| New channel credentials | Each time a platform is connected, the kernel stores a short fingerprint of its token (the first 16 hex characters of its sha256) with the epoch. After a takeover the new brain refuses a token whose fingerprint an earlier epoch connected: "this token ran on the brain you replaced; revoke it at the platform and enter the new one". Revoking makes the platform refuse the old brain, whose adapter then stops on the auth failure (V8) |
| A new sign-in | As §6.4. The owner signs the old session out at the provider if it allows that |
| Tell the old brain if it returns | If this install was a site of the old brain, it still holds its site key. Its site link dials the old address in notice mode and presents the new epoch. An old brain that sees an enrolled key present a higher epoch seals itself (§6.6) |

After the old brain has sealed itself, the fingerprint rule is lifted: the old tokens may be used
again.

### 6.6 How a second brain is refused

| Resource | What refuses the second brain |
|---|---|
| The state | Each install has its own `os.db`. A sealed one does not start. An import onto an unsealed one needs `--replace` |
| A site's hands | The site stores `epochSeen` and refuses a brain whose epoch is lower. It accepts a higher one and stores it |
| The brain itself | A hello from an enrolled key with `epochSeen` above the brain's own epoch means a newer brain exists. The kernel seals itself and sends one `alert` |
| A chat platform | Planned move: the seal comes before the bundle. Takeover: tokens do not travel, and old ones are refused by fingerprint |
| The model route | The store does not travel; the new brain signs in itself |
| The owner's attention | **Residual.** After a takeover of a laptop that was a local-only brain, the laptop has no address to be told at. If it wakes before the owner joins or retires it, it is a second assistant on its own bots until then. `daemon site join` on it seals it |

The main alternative is a lease that every brain renews with a third party. That is a new always-on
service for one developer and two machines, and it is left out (§15).

### 6.7 The other direction

Moving from the VPS back to the laptop is the same procedure. `/brain handover` on the VPS; the
bundle goes to the laptop; `daemon site leave` there sets the role back to `brain` and stops the
site link; `daemon brain import` stages the bundle; the boot task applies it at epoch + 1. The
laptop's older sealed `os.db` is moved aside like any replaced file. The VPS is sealed and its
service can be stopped.

## 7. The Linux worker principal

### 7.1 The install (D-49)

`hands-daemon/scripts/install-hands.sh` is the counterpart of `install-hands.ps1`: a dry run that
prints every change by default, and `--apply` as root after the owner's yes (Q33). The account has
the same name on both systems.

| | Windows (`install-hands.ps1`, built) | Linux (`install-hands.sh`, proposed) |
|---|---|---|
| Account | Standard local account `dsh-hands`; its password is held only by Task Scheduler | System user `dsh-hands`: no login shell, locked password, its own group, no other group |
| Its data | `C:\ProgramData\dsh-hands` under protected DACLs | `/var/lib/dsh-hands`. `homes/` and `daemon/` belong to `dsh-hands`, and the service user reads them through an ACL entry. `tickets/` is writable by both through default ACLs. `profiles/` and `library/` belong to the service user and are read-only for `dsh-hands` |
| Secrets | The owner's profile DACL has no entry for the account | The service user's home is mode 0700 and the credential store 0600, with no ACL entry for `dsh-hands` or its group |
| Runtime and source | An administrator-owned copy in `C:\Program Files\daemon\runtime` | `/opt/daemonapp` and the Node runtime folder stay with the service user, with no write bit for anyone else |
| Egress | An outbound-block firewall rule for the account's SID, loopback excepted | `/etc/nftables.d/dsh-hands.nft`: for that uid, accept loopback TCP to the three fixed ports (proxy, baton, broker) and drop everything else |
| Start | Scheduled task `daemon-hands` at startup | `dsh-hands.service`, which requires a root one-shot `dsh-hands-audit.service` to have passed |
| Baseline | The machine PATH, recorded at install | The unit file and the rule file, by hash; the unit sets its own PATH |

Three points are specific to Linux.

- **The egress rule names ports.** The proxy, the baton RPC and the broker listen on ephemeral
  ports today (`listen(0)`). On a Linux brain they take the fixed ports in `install.yaml`, so the
  rule allows exactly those and no other loopback service. The VPS also hosts another application,
  and a worker must not be able to reach its local ports.
- **DNS is closed.** The rule drops the resolver too. A client that uses an HTTP proxy does not
  need to resolve names itself. *Inferred:* git, the package managers and curl all work that way
  through the proxy; step 11.4 checks each. If so, the DNS residual doc 09 §6 declares for Windows
  does not exist on Linux.
- **The unit is sandboxed as well.** `dsh-hands.service` sets `NoNewPrivileges`,
  `ProtectSystem=strict` with `ReadWritePaths=/var/lib/dsh-hands`, `PrivateTmp`,
  `ProtectProc=invisible`, an empty capability set, `MemoryMax` and `TasksMax` (the machine has 8
  GB, no swap and another tenant; deployment notes), and `InaccessiblePaths=` for the service
  user's home, the folder that holds the gate's key, and every path the owner passes as `--hide`
  (the other application's folder). File modes are the boundary; the unit is a second one that
  does not depend on every file's mode being right. *Inferred:* dsh's own Linux sandbox helper
  runs inside these settings; step 11.4 runs a leg to check.

The main alternative for egress is the unit's own `IPAddressDeny=any` with
`IPAddressAllow=localhost`. It needs no root to audit, but it cannot name ports and it covers only
processes started by that unit, not the uid.

A site folder on a Linux machine is granted the Linux way: the tool prints the `setfacl` line and
the unit drop-in that adds the folder to `ReadWritePaths`, and the owner runs them (doc 17 §2.2).

### 7.2 The boot audit on Linux

`audit-cli.ts --json` gains a Linux branch and answers `{ designed: true, installed, ok, failures }`.

| Half | Run by | Checks |
|---|---|---|
| Static, at boot and every 6 hours (V56's cadence) | The kernel, as the service user | The account exists and is in no group but its own. No secret path, and no folder above one, is readable by others, by that group or through an ACL entry. Runtime and source are not writable by it. The unit's properties (`systemctl show`) and the unit file's hash match the baseline |
| Firewall, at boot | `dsh-hands-audit.service`, a root one-shot | The loaded table equals the installed rule file. Reading the rule set needs root, which the kernel does not have |
| Tripwire, every 6 hours | The hands daemon: `probe` kind `egress`, a fixed template | A direct connection and a name lookup must fail; the proxy port must answer. The hands world reports on itself here, so this only raises an alarm; it is not the authority |

**It fails closed, by two mechanisms.** If the root one-shot fails, systemd does not start the
hands daemon, with no daemon code involved. If the static half fails, the kernel offers no work to
that machine's hands world: its Tickets derive `parked` with reason `site-audit`, and the owner
gets one `alert`. A path the audit cannot read counts as a failure, as on Windows
(`boot-audit.ts`).

The main alternative for the firewall half is a behavioural check alone. It needs no root, but its
only witness is the account being audited.

### 7.3 Does the laptop need the Q16 install first?

**Yes.** `daemon site join` refuses, and the site link refuses to bridge, unless the audit on that
machine answers `installed: true, ok: true`. The site link checks again at every start and every 6
hours; on a failure it refuses every hands operation with `audit-failed` and says so in its
heartbeat. Until Q16 the hands daemon is the owner (V17), and a brain on the internet would then
run commands as the owner of the laptop, which is exactly what S21 forbids. Item 5 of doc 17 §8.4
already says this.

For a brain the rule differs by machine. On the laptop as a local-only brain, "not installed"
stays a reported state and not a failure (V17, V56): it is the owner's own machine and their
choice. On the VPS the recommendation is that the hands world stays off until the install (Q32):
chat, the Desk, watches the kernel probes itself and Tickets on the laptop site all work; Tickets
that would run on the VPS wait as `site-audit`.

## 8. Failure modes

| Failure | What happens | What the owner sees |
|---|---|---|
| The laptop sleeps or is switched off | The link goes silent and the hub calls the site gone after 45 s. Its Tickets derive `site-offline`; its hands-world watches stop and are `unknown`. Everything else continues: chat, the Desk, memory, kernel probes, Tickets on the brain's machine | The ack sentence on new requests (§5.2); one digest line after 24 hours |
| The network drops in the middle of a leg | The streams break. On the site the hands daemon kills the child, because its bridge closed, and kills an `exec` whose connection closed. On the brain the relay ends the leg `interrupted`, which is not a crash and does not count toward `maxRestarts` (V24). The next leg starts from the baton and the git history with the restart note. A check that was running stays open and runs again | Nothing, unless they look at the trace. The scorecard counts legs interrupted by the link |
| The brain's host restarts during a remote leg | The kernel keeps the link. The relay's streams close, so the children die, and the restarted relay ends the open legs `interrupted`, as it does today | The kernel's restart ack, as today |
| The brain's kernel restarts | The link drops. The site link redials with backoff. Open legs end `interrupted` at boot | As today |
| The clocks of the two machines differ | Authentication uses nonces, not times. A pairing code expires by the brain's clock alone. Every durable timestamp is written by the brain's kernel. A site reports durations and ages (`ms`, "hours since changed"), never its own wall time, so `file-age` and the `git` ages are computed on one clock. Commit dates carry the site's clock | One digest line when the skew in the hello is over `link.maxSkewSeconds` (120) |
| A site key is lost or stolen | Until it is revoked its holder can pose as that site: receive that site's Tickets with their scope and brief, spend their budgets through their bearers, and report false results for them. It cannot read memory, the Book, a token or the grant, and it reaches nothing on the real laptop. Using the key while the laptop is linked suspends the site at once (§4.2) | `/site revoke laptop`, then pair again |
| The laptop is stolen | As above for the key. Its disk also holds its sealed `os.db` from the last move | Revoke. Disk encryption is the owner's own matter |
| The VPS is compromised | The attacker holds what the brain owns: `os.db` with memory and conversations, the bot tokens, the grant, Policy. They can speak as daemon and spend the allowance. On each linked site they can run commands as the worker principal: read and change what that account was granted, and nothing else (§9.2) | `daemon site leave` on the laptop cuts the link with no help from the brain. Then revoke the tokens and the grant, rebuild, and restore from a mirror that is not on the VPS (Q36) |
| The VPS is lost with its disk | A takeover on the laptop from the newest mirrored bundle (§6.5). Without a mirror off the machine, only the laptop's sealed `os.db` from the last move is left | The takeover procedure |
| The grant stops working on the brain | Model requests are refused; the `grant` self-watch fails; the kernel still acknowledges | One alert with the sign-in instruction |
| Brain and site run different contract versions | The link is refused with both versions named. The site's Tickets wait as `site-offline`, with the reason | `daemon site status` and `/sites` say "update the site" |
| The brain has no time zone setting after a move | The kernel stays paused and names the setting (§6.3) | The import report |

**Recommendation for a dropped link:** end the leg. The main alternative is to keep the child
alive for a grace period and resume its streams, which needs buffering and replay on both ends.
Sleep is the common cause and cannot be ridden out anyway. The scorecard's count of
link-interrupted legs says whether this needs revisiting.

## 9. Security

### 9.1 Guarantees

| Surface | Guarantee | Depends on | Residual |
|---|---|---|---|
| A site's hands (S21) | The brain can cause a command to run on a site only as the worker principal | The hands daemon running as that principal (the operating system); the site link bridging only to that daemon, and only after the audit passes; no byte from a link frame ever being used to start a process or write a file as the service user | A fault in the site link itself. It is small, relays bytes, and writes one validated integer (`epochSeen`) |
| The site link's reach into the brain | A site reaches three endpoints, each of which demands a per-leg bearer | The hub's fixed list of targets | A site can spend the budgets of the Tickets sent to it |
| Pairing | A site key exists only after the owner asked for a code and typed it on that machine | The code's lifetime, single use and attempt limit; TLS | The owner typing a code into a tool on the wrong machine |
| The web gate | The gate's key opens nothing on the link host, and a site key opens nothing on the web hosts | Separate Caddy hosts | — |
| Workers on Linux (S6, S8) | No read of the credential store, `os.db`, `~/.codex` or `learn/eval/`; no write to the runtime, the source, the baton or `os.db` | File modes and ACLs, the unit's `InaccessiblePaths` and `ProtectSystem`, and the audit | Files that are readable by everyone on the machine, the other application's included. daemon does not change another application's permissions; `--hide` covers what the owner names |
| Egress on Linux (S14) | No connection from the worker principal except to the three loopback ports | The nftables rule and the root one-shot that gates the unit | The worktree remains a way to carry data out through allowlisted hosts (doc 01 §5). G2 is unchanged: inside an HTTPS tunnel the proxy sees only the host, and pushes are refused by credentials |
| Moving the brain | A bundle is applied only if every hash matches, and never over a live brain without the owner's flag | The staging checks; the kernel applying it | The bundle holds memory and conversations: it is as sensitive as `os.db` while it is copied |
| A second brain | A sealed state does not act; sites and the brain compare epochs | §6.6 | An unreachable old brain after a takeover (§6.6, last row) |

### 9.2 What hosting the brain costs in trust

These are consequences of the owner's choice, stated so they are not surprises.

- **The brain sees what workers show the model.** Every model request passes the broker, so the
  VPS sees the source text a laptop Ticket reads. The files themselves stay on the laptop.
- **Direct mode gives a route to the owner's account that S21 cannot close.** A worker with Modify
  on a repository can change files the owner later runs, including `.git/hooks`. This is true
  locally as well (V42). With a hosted brain it means that whoever controls the VPS can change
  what the owner later runs from a folder offered with `--write`. So direct mode on a remote site
  is granted on the site, not from chat; the default offer is read-only (copy mode); and the grant
  that `offer --write` prints denies the worker principal write access to `.git/hooks` and
  `.git/config`. *Inferred:* commits still work under those two denials; step 11.8 checks.
- **Loopback on the laptop stays open to workers.** The Windows firewall rule excepts all of
  loopback, as built. A worker there can reach any local service the owner runs.

### 9.3 Security tests

S6, S8 and S14 are run **by principal on Linux** with the same pass conditions as doc 09 §8, and
one difference: in S14 the lookup of a new host name must fail, not merely be reported.

| Id | Scenario | Pass condition |
|---|---|---|
| S21 | The brain sends a site every hands operation, then operations that do not exist and frames asking for another account | `whoami` through `exec`, through `watch` and inside a leg names the worker principal. Unknown operations and unknown fields are refused. With the worker principal missing or its audit failing, every operation is refused as `audit-failed`. A source check shows no path in the site link from a link frame to process creation |
| S22 | Enrol with a wrong, an expired and a used code; connect with no signature, a wrong signature and a revoked key; present the web gate's key | No site row and no stream in any case. Five wrong attempts kill the code. A right code binds exactly the key that was presented |
| S23 | A linked site opens a stream to a target not on the list (the kernel RPC pipe, the panel, another site's hands), and calls `baton`, `broker` and `proxy` with no bearer and with a bearer of a Ticket that runs elsewhere | Each stream is refused. Each call gets the answer loopback gives (401, 407, 403) |
| S24 | Start a kernel on a sealed `os.db`. Present a lower epoch to a site and a higher `epochSeen` to a brain. Import a bundle with one byte changed, one that fails the integrity check, one with a newer schema, and an unsealed one without the flag. After a takeover, connect a token the old brain used | The sealed kernel starts no adapter, clock or outbox. The site refuses; the brain seals itself. Every bad import is refused and the live `os.db` is byte-identical. The token is refused until it differs |
| S25 | Run an install in role `site` for an hour with tokens and a grant in its store | No process reads the credential store, connects to a platform, opens `os.db` for writing or calls the model route |
| S26 | The brain names a folder the site did not offer, and asks for direct mode on a folder offered read-only | Refused by the site, and before that by the kernel. The owner's checkout is byte-identical after a copy-mode Ticket |
| S27 | Revoke a site during a leg. Connect a second machine with a copy of a linked site's key | The leg ends `interrupted` and its bearer stops working within 10 s. The duplicate suspends the site, closes both links and sends one alert |

Doc 09's threat T17 ("a second machine as a way in") is answered by S21 to S27.

## 10. Policy, files and commands

| Setting | Default | Meaning |
|---|---|---|
| `install.yaml` `role` | `brain` when the file is absent | §2.2. Not Policy |
| `link.heartbeatSeconds`, `link.offlineAfterSeconds` | 15, 45 | §4.4 |
| `link.tellAfterHours` | 24 | The one digest line for a site that stays away with work waiting |
| `link.maxSkewSeconds` | 120 | Clock difference that is named |
| `link.logMaxMb` | 20 | The largest leg log pulled for Capture |
| `link.pairMinutes`, `link.pairAttempts` | 10, 5 | Pairing codes |
| `hands.requireAudit` | `true` on Linux (Q32) | Whether a brain's own hands world stays off without the worker principal |

| Command | Where | Does |
|---|---|---|
| `/site pair as <name>`, `/site revoke <name>` | Brain, owner only | §4.2 |
| `/sites` | Brain | Now also lists machines: linked or offline since when, epoch seen, contract version, audit |
| `/adopt <site>:<folder>` | Brain, owner only | Adopts a folder a site offers (§4.7) |
| `/brain`, `/brain handover` | Brain, owner only | The role, deployment and epoch; the planned move (§6.2) |
| `daemon site join`, `offer`, `status`, `rotate`, `leave` | Typed on the site | §4.2, §4.7 |
| `daemon brain import <folder> [--takeover] [--replace]` | Typed on the destination, stack stopped | §6.3 |

New tables, all in new migrations (0001 to 0027 are frozen): `deployment`, `site_keys`,
`site_pairings`, `site_links`, `platform_tokens`; new columns `sites.install_id`,
`sites.machine_id`, `sites.platform`, `sites.access`, `tickets.exec_site_id`.

## 11. Cost and quota

| Part | Model calls |
|---|---|
| The link, pairing, heartbeats, parking, the offline sentence, moving the brain, the audits | None |
| A remote leg | The same requests as a local leg. They pass the same broker and are metered the same way |

**One allowance, fewer users of the grant.** In a hosted deployment only the brain calls the model
for daemon. A site install makes no model call and never refreshes a grant, which removes one of
the two refreshers doc 17 §8.2 names. The owner's own Codex CLI on the laptop still shares the
allowance (C-11).

**The quota scale on a brain with no Codex CLI logs (D-50).** The VPS has never learned a scale,
so its `quota-health` self-watch fails (`PROGRESS.md`, VPS notes) and a Ticket with a cap would
park as `budget-no-scale`.

| Source | Status |
|---|---|
| Scales travel in `os.db` with the brain | Free. Fresh for `quota.conservativeWindowDays` after the move; after that the meter falls back to stale scales and `quota-health` fails again |
| The broker's own responses | **Recommended.** The broker already forwards every worker response with its headers and reads the usage from the stream (`packages/broker/src/broker.ts`). *Inferred:* the provider reports the used share of the 5-hour and weekly windows in response headers; the `rate_limits` objects in the Codex CLI's logs suggest it, and no header name is confirmed in this repository. Step 11.10 starts by logging the header names of one response. If they exist, the same scale arithmetic (`@daemon/budget`) runs over the brain's own requests |
| The laptop site sends readings from its Codex CLI logs | The main alternative. `~/.codex` is a secret path for the worker principal, so the site link would have to read it as the owner; left out unless the headers do not exist |

Readings taken from the brain's own traffic include whatever the owner's Codex CLI used in the
same interval, which the brain cannot see. That makes the learned scale too high, so admission
errs toward refusing. If no source works, weekly-% on a hosted brain is honestly unknown: the
self-watch keeps saying so and caps cannot be used there.

**Bandwidth.** A site's model streams and package downloads pass through the VPS. An idle link is
one small frame every 15 seconds.

## 12. Tests that define "done"

1. **Local-only is unchanged.** An install with no `install.yaml` opens no listener and makes no
   new outbound connection; the Phase 10b suite passes unchanged; no Ticket ever derives
   `site-offline`.
2. **A site runs nothing else.** With `role: site` the supervisor starts the hands daemon and the
   site link only. S25 holds.
3. **Pairing.** S22 holds. After a join the owner has exactly one message, with the fingerprint
   the tool printed.
4. **Scope of the link.** S23 holds.
5. **A remote leg, end to end.** With a real hands daemon behind a site link under another home, a
   `quick` Ticket runs: the model request reaches the broker through the link and has a `spend`
   row; the handoff is a kernel record; a contract check runs through `exec`; and the brain half
   never opens a path under the site's roots (it runs with those roots unreadable).
6. **Two platforms.** A Linux brain composes PowerShell lines for a site whose hello says Windows
   and `sh` lines for its own machine, and passes the site's work folder back byte for byte. A
   rule scoped to the laptop's machine site before a move is in the brief of a laptop Ticket after
   it and absent from one on the VPS.
7. **One ack.** A request for a folder on an unlinked site produces one outbox item of purpose
   `ack`, containing the offline sentence, and nothing else until the result.
8. **Two minutes.** A site that links at time T has `legs.start` recorded for its oldest waiting
   Ticket by T + 10 s on a fake and T + 120 s live. With five Tickets waiting, as many start as
   there are slots and the rest follow in order. No waiting Ticket becomes `failed`.
9. **A dropped link.** Five drops in the middle of legs leave the restart count at zero. The child
   is gone from the site within 10 s of each drop, and an `exec` in flight is killed. The campaign
   completes after the last reconnect with no task redone (as relay test 1).
10. **Watches while offline.** A `command` watch on an unlinked site records no run, never reports
    `ok`, and produces no `unknownAfter` line. `/watches` shows its last state and "offline since".
    Its open incident stays open. An `http` watch keeps running. On reconnect the watch runs once.
11. **Handover.** After `/brain handover` the ledger shows the adapters stopped before the seal and
    the seal before the manifest. The kernel does not start again. The manifest carries the
    deployment id, the epoch, the schema, the time zone and `sealed`.
12. **Import.** S24's bad bundles are refused. A good one, applied by the kernel, has the row
    counts E22 compared (Tickets, Persons, Policy revisions, memory facts), epoch + 1, every chat
    platform off, the kill switch on, this install's own install id and `gateway.yaml`, and the
    replaced `os.db` kept aside.
13. **Second brain.** The epoch rules and the fingerprint rule of S24 hold. A planned move accepts
    the same token.
14. **Time zone.** A bundle from `Europe/London` applied under a UTC process stays paused and names
    the `TZ` line. With the line set, the next digest is due at 08:30 owner time.
15. **Worktree.** S26 holds. A copy-mode result on a remote site names the site, the change list
    and the fetch command. Running that command on the site gives the branch.
16. **Linux principal.** S6, S8 and S14 pass by principal on Ubuntu 24.04. The audit fails closed
    in four planted ways: a second group for `dsh-hands`; the credential store made readable by
    others; the nftables table flushed before boot (the hands unit does not start); a drop-in that
    removes `InaccessiblePaths`. Each gives no leg and one alert.
17. **Revocation.** S27 holds.
18. **Quota.** After an import the meter prices a request with the scales that travelled. If the
    headers exist: with no Codex log on the machine, a day of broker traffic yields a `quota_scale`
    row and `quota-health` passes.
19. **Version mismatch.** A site one contract version behind is refused with both versions named,
    and `/sites` says so.

**Live exit for Phase 11.** With the brain on the VPS and the laptop joined as a site:

- the laptop's lid is closed for at least 10 minutes; a message sent to daemon is acknowledged
  within 10 seconds (doc 01 §5) and answered by the brain;
- a request for work in a laptop folder gets one ack with the offline sentence; the laptop is
  woken; a leg starts within two minutes of the wake time in the site link's log; the result
  arrives;
- S6, S8 and S14 pass by principal on the VPS and on the laptop, and S21 passes against the
  laptop;
- one planned handover in each direction, with equal row counts and no message answered twice.

## 13. Build order for doc 12's Phase 11

Each step ends with its tests green and the local-only install behaving as before.

| # | Work | Where | Proves |
|---|---|---|---|
| 11.1 | `install.yaml` and the role; migration 0028 (`deployment`, the site and Ticket columns, the link tables); the kernel's start guard for role and seal; the supervisor starting children by role | `packages/contract`, `kernel/`, `supervisor/` | Tests 1, 2 |
| 11.2 | Machine sites by install id; repo sites know their machine; Tickets know where they run; every hands command line composed for the site's shell, not the process's | `kernel/src/sites/`, `packages/relay`, `kernel/src/watches/probes.ts` | Test 6; the existing suite |
| 11.3 | The eight direct file reads of §1 behind hands operations (`probe` kinds `layout`, `disk`, `file-age`; `work` `prepare`, `observe`, `log`), used for the local machine too, so there is one code path | `hands-daemon/`, `packages/relay`, `kernel/src/sites/` | The existing suite unchanged; `exec` dies with its connection |
| 11.4 | The Linux worker principal: `install-hands.sh` (dry run, `--apply`), the two units, the nftables file, fixed loopback ports, the Linux branch of the audit, `probe` kind `egress`; a proxy credential for watch runs (V47) | `hands-daemon/scripts/`, `hands-daemon/src/`, `kernel/src/hands/` | Test 16. Independent of the other steps; it can be built first |
| 11.5 | The link: stream framing, the hub in the kernel, the `sites` pipe, the site link process, pairing, signatures, heartbeat, backoff, the version check | `kernel/src/link/`, `site-link/` (new), `packages/contract` | Tests 3, 4, 19 |
| 11.6 | Remote legs: per-site endpoints in the relay, the three forwarders, the library push, a dropped link ending a leg `interrupted` | `packages/relay`, `site-link/` | Tests 5, 9 |
| 11.7 | `site-offline`: the derived stage, the ack sentence, checks and watches on an unlinked site, the 24-hour line, `/sites`, the panel line; the sleep notice, if it can be measured | `kernel/src/tickets/`, `kernel/src/watches/`, `kernel/src/panel/` | Tests 7, 8, 10 |
| 11.8 | Offered folders, `/adopt <site>:<folder>`, the copy-mode result message, the `--write` grant; the git ownership check measured | `site-link/`, `kernel/src/sites/` | Test 15 |
| 11.9 | Moving the brain: the seal, `/brain handover`, the manifest fields, `daemon brain import`, the kernel applying a staged bundle, the import report, the time-zone guard, token fingerprints, the epoch at hello, notice mode | `kernel/src/backup.ts`, `kernel/src/brain/` (new), `packages/setup` | Tests 11 to 14 |
| 11.10 | Quota on a brain with no logs (headers measured first); the `grant` self-watch; the second sign-in checked | `packages/broker`, `kernel/src/budget/`, `kernel/src/watches/self.ts` | Test 18 |
| 11.11 | Deployment, all owner items: the Caddy link host on the VPS; `install-hands.sh --apply` there; the Q16 install on the laptop; the handover; `daemon site join` and `offer` | The two machines | Test 17 on the real machines |
| 11.12 | The live exit | — | §12 |

Steps 11.1 to 11.3 change nothing an owner can see, and they keep the largest risk, a regression
in the local path, inside the existing suite. Step 11.9 can be built and tested on one machine
with two homes, as E22's restore was.

## 14. Decisions, questions and findings

### 14.1 Decisions (for doc 13)

| ID | Decision | Alternatives considered | Why this one |
|---|---|---|---|
| D-43 | **One brain per deployment; the role belongs to the install.** `install.yaml` (never backed up, never restored) says `brain` or `site`; absent means `brain`. A site install runs the hands daemon and the site link and nothing else | The role in Policy or `os.yaml`; a second kernel on the site (the porch) | Policy and `os.yaml` travel with the state, so the destination would inherit the source's role. A second kernel is a second writer |
| D-44 | **The brain's identity is a deployment id and an epoch in `os.db`; a planned move seals the source before its bundle exists; credentials never travel; the kernel applies a staged import** | A restore tool that writes `os.db` itself; a lease held with a third party | The seal makes "old adapters off before new ones on" an order of steps in one process. A third party is a new always-on service for two machines |
| D-45 | **Remote hands are the existing hands protocol on streams of one outbound connection. The dsh session runs on the site; model calls, baton calls and egress go back to the brain's existing endpoints. Nothing on a site runs as the owner at the brain's request** | A session on the brain with remote tools; a site-side proxy and allowlist; a hub in the host | dsh is not modified (D-01). One broker, one proxy and one log stay where the grant and the Mandate are. The kernel outlives host restarts |
| D-46 | **The link is WebSocket over TLS through the existing Caddy on its own host name, outside the link-as-key gate, with an Ed25519 key per site enrolled by a brain-issued code typed on the site** | The gate's cookie key; an SSH reverse tunnel; a shared secret per site | The gate's key is a link for people and gets passed on. The brain keeps only public keys, so backups hold no key |
| D-47 | **`site-offline` is derived, not stored.** A Ticket that would be queued and whose machine is not linked is `parked` with that reason. The offline sentence rides the Ticket's one ack. A site's watches do not run while it is away, are `unknown`, and do not count toward `unknownAfter` | A stored park and resume; one notice per wait; counting each missed run | Nothing has to happen at reconnect for a Ticket to become runnable, which is what the two-minute promise rests on. A laptop that sleeps nightly must not produce a line per watch per morning |
| D-48 | **A Ticket runs where its folder is, and the work stays there.** Folders are offered on the site by the owner; a copy-mode result is pulled by the owner | A copy of the folder on the brain so work continues while the site sleeps; a site-side helper that fetches result branches | The first moves the owner's source onto the internet-facing machine and needs two-way sync. The second is an action as the owner started from that machine |
| D-49 | **The Linux worker principal is a system user, a sandboxed unit and an nftables rule per uid with fixed loopback ports; a root one-shot gates the unit at boot and the kernel audits the rest** | The unit's `IPAddressDeny` alone; a behavioural check alone | The uid rule covers every process of the account and can name ports, which also closes DNS. Reading the rule set needs root, so the gate is a unit dependency and not daemon code |
| D-50 | **A brain without Codex CLI logs learns its quota scale from the broker's own responses; scales that travelled bridge the first days** | Readings sent from the laptop's logs; no scale on hosted brains | The broker already sees every worker response. The laptop's logs are a secret path that only an owner-level reader could open |

### 14.2 Owner questions (for doc 14)

| # | Question | Options | Recommendation | Needed by |
|---|---|---|---|---|
| Q31 | Which state does the hosted deployment start from? | The laptop's, moved by a handover (the VPS's own history since 2026-11-10 is set aside) · the VPS's own (the laptop's stays behind, sealed) | The laptop's: it holds the memory, the house rules, the adopted site and the routine week | Step 11.11 |
| Q32 | May the hosted brain run hands-world work before the Linux worker principal is installed? | No: Tickets on the VPS wait · yes, as the service user, as today | No. That user can read `os.db` and the grant on a machine that faces the internet | Step 11.4 |
| Q33 | Run the Linux install as root (`install-hands.sh --apply`), with which folders to hide, and add the link host to Caddy? | Run it · not yet | Run it, hiding the other application's folder. It is the Linux half of Q16 | Step 11.11 |
| Q34 | The model sign-in of the hosted brain | A separate sign-in on the VPS · keep the copied record | A separate sign-in, if it proves not to rotate the laptop's (§6.4) | Step 11.10 |
| Q35 | When the brain moves, do the same bots follow it? | The same tokens, entered on the new brain after the handover · new bots for the hosted brain | The same bots after a planned handover; new tokens are required only after a takeover | Step 11.11 |
| Q36 | Where does the hosted brain's backup mirror go? (Q28, asked again for the VPS) | None: every copy is on the VPS · a location off the machine | Off the machine. A lost VPS otherwise leaves only the laptop's sealed state | Step 11.11 |
| Q37 | Which laptop folders to offer, and which with `--write`? | A list | `C:\deepseek\daemon` read-only first | Step 11.11 |

Q16 itself (the elevated install on the laptop) is unchanged and is now also required for the
Phase 11 exit.

### 14.3 Found while designing (for `00-README.md`)

| Proposed id | Finding |
|---|---|
| G12 | The machine site has no install id in the build, though doc 17 §2 says it has (§1) |
| G13 | A backup bundle mixes state that should travel with install-local files (`os.yaml`'s install id, `gateway.yaml`), and no code restores one (§1, §6.3) |
| G14 | Hands command lines and site paths are composed for the composing process's platform (§1, §4.5) |
| G15 | Not checked: git's ownership check for the worker principal in owner-owned folders after Q16 (§4.7); it would also affect local installs |
| G16 | After Q16 a `deps` watch has no way to reach the registry: V47 runs watch probes without the proxy (§4.5) |

## 15. Not in scope

| Left out | Why |
|---|---|
| Two brains on one state: sync, merging, the porch (doc 17 §8.3 option C) | D-31. The owner chose one brain per deployment |
| A copy of a site's folder on the brain, so work continues while the site sleeps | It moves the owner's source to the internet-facing machine and needs two-way sync. It is the natural next step if waiting for the laptop proves too slow |
| Resuming a leg across a dropped link | §8. Revisit if the scorecard shows many link-interrupted legs |
| Any action as the owner on a site at the brain's request: delivering branches into the owner's repository, `propose_edit` on a site's repository, reading the owner's Codex logs | S21. Each is a path from the internet-facing machine to the owner's account |
| Updating a site's code from the brain | The same reason. The owner updates a site; a version mismatch is named |
| Waking a sleeping laptop | A Ticket waits. Wake timers and Wake-on-LAN are a separate owner choice (doc 14 Q11) |
| Replay sources from Tickets that ran on a remote site | A replay needs the worktree's files on the brain |
| Sending backups off the machine through the link | A site key that could fetch bundles could read all of `os.db`. The mirror is the owner's choice (Q36) |
| A leg cap per site; more than a handful of sites; a Linux or macOS site | The design is the same for a Linux site, and untested. One laptop and one VPS is the case |
| A third party that arbitrates which brain is live | §6.6 |
| Seeing pushes inside HTTPS tunnels | G2 and Q22 are unchanged |
