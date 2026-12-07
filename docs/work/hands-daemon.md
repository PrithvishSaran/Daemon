# @daemon/hands-daemon

## Summary

The worker principal. Everything that will run shell or repository code
runs as the standard local account `dsh-hands`, which cannot read the owner's secrets, has no
network except the kernel's loopback proxy, and cannot rewrite the runtime it runs. This package
holds the hands daemon that runs those workers, the one elevated install that sets the account up,
and the boot audit that keeps workers off unless the boundary still holds. The install is a separate
administrator step: `scripts/install-hands.ps1 -Apply` on Windows (elevated), `sudo sh
scripts/install-hands.sh --apply` on Linux; without the flag each is a dry run that prints every
change. Until it runs, the hands daemon runs under the owner's account, started by the supervisor,
with its root at `~/.daemon/hands`: everything works except the account boundary itself.

## Use this package

```powershell
.\scripts\install-hands.ps1            # dry run: prints every change, changes nothing
.\scripts\install-hands.ps1 -Apply     # elevated (UAC), only after the owner approves
```

```bash
sh scripts/install-hands.sh --service-user <user>             # Linux dry run
sudo sh scripts/install-hands.sh --service-user <user> --apply
```

```bash
node hands-daemon/src/main.ts --harness ../deepseek-harness   # the daemon (the supervisor starts it)
node hands-daemon/src/audit-cli.ts     # read-only boot audit; exit 1 = workers stay off
```

The host talks to it with `HandsClient` (`@daemon/core`): `spawn` starts a `dsh --profile
daemon-hands` ACP child for one worker session of a Ticket, `attach` opens a second connection
that *is* that child's stdio (so the relay speaks ACP over it), `exec` runs one check command
(a contract criterion or a checker's reproduction) in the Ticket's worktree, `probe`
measures which tools this world has by name (`src/probe.ts`, field notes: PATH is read
as files, and only built-in tools are run, with `--version`), `kill` and `list`. The protocol is
in `packages/contract/src/hands.ts`; the pipe uses the kernel's key handshake (server proves
first) with a per-boot key in `<root>/daemon/hands.key`.

| File | Owns |
|---|---|
| `scripts/install-hands.ps1` | Account, per-SID outbound-block firewall rule (all but loopback), `C:\ProgramData\dsh-hands\{homes,tickets}` and `C:\Program Files\daemon\runtime\` with protected DACLs, runtime copy + relink, PATH baseline; hands task once the daemon exists |
| `scripts/acl-snapshot.ps1` | Read-only: the account and its groups, each path's ACL as SIDs and rights masks, PATH and its baseline, as JSON |
| `src/boot-audit.ts` | Pure check, fails closed: no read grant on a secret path to `dsh-hands`, any group it is in, or an implicit group (Everyone, Users, Authenticated Users, Interactive, Batch, Local account, Local); no write grant on protected folders; PATH unchanged |
| `src/main.ts`, `src/server.ts` | The daemon: pipe, handshake, control frames, `attach` switches a connection to raw stdio |
| `src/children.ts` | One child per worker session: `homes/<ticketId>` as its `DSH_HOME` (`profiles/` junctioned to the shared profile), an allowlisted environment (no tokens cross), cwd confined to the Ticket's folder, a cap on children, and a child dies with its bridge |
| `src/exec.ts` | Check commands: Windows PowerShell (`-NoProfile -NonInteractive`) in the Ticket's worktree, the same scrubbed environment, a time limit that kills the process tree (`taskkill /T /F`), the last 16 KB of output |
| `src/profile.ts` | The managed `daemon-hands` profile: ACP app, model route only to the broker (SSE, placeholder token), sandbox `workspace-write` rooted at the worktree, approvals `never` |
| `src/snapshot.ts`, `src/audit-cli.ts` | Run the snapshot with the default paths (`~/.dsh`, the credential store, `~/.daemon`, `os.db`, `~/.codex`; the runtime folders) and print the verdict |

## Model Experience

None. No model reaches this package; it decides whether workers may start at all.

## Known limitations

- No memory cap per child yet: Node cannot create a Job object, so a child only gets Node's own
  kill-on-close job. The design's per-leg memory cap needs `dsh-win32-process` or a native
  helper.
- A child dies when its bridge closes, so a host restart ends a running leg: the relay records it as
  `interrupted` and the next leg resumes from the baton. A live leg is not re-attached.
- The kernel's `boot-audit` self-watch runs the audit and reports a failure to the owner. Policy
  `requireAudit` decides whether local work waits for a passing audit; unset, it does on Linux and
  not elsewhere.
- On Windows, DNS lookups stay open to the worker account. The Linux firewall rule blocks them too.
