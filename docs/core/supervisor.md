# @daemon/supervisor

## Summary

The long-lived process that runs everything else. `daemon start`, `daemon autostart on`, the Windows
boot task or a systemd unit starts it. It starts the kernel, waits for `kernel ready`, then starts the
dsh host, the hands daemon and the panel (on a site install, only the hands daemon and the site
link); checks kernel health over RPC; restarts any child with backoff (5 s → 5 min; gives up after 5
restarts in 30 min with an `[ALERT]` line); holds the host down while `<OS_HOME>/supervisor/STOP`
exists; and writes rotated logs (10 × 20 MB) and `state.json`. No agent tool can reach it.

## Use this package

```bash
node supervisor/src/main.ts      # reads <OS_HOME>/supervisor/supervisor.yaml (written by the install script)
```

| File | Owns |
|---|---|
| `src/supervisor.ts` | Start order, restarts, STOP, kernel health, `state.json` |
| `src/managed-process.ts` | One child: spawn, log capture, clean stop via stdin, tree kill |
| `src/restart-policy.ts` | Backoff and give-up |
| `src/rotating-log.ts` | Log rotation |
| `src/config.ts` | `supervisor.yaml` schema |
| `scripts/boot-task.ps1` | Boot-start (S4U) task; `-DryRun` changes nothing |

Children always get `DAEMON_HOME` and `DSH_HOME` set to the supervised home, so the host never uses
`~/.dsh`.

**Stopping.** A clean stop closes the kernel's stdin (`--supervised`), and the kernel shuts down and
writes `kernel.stop` to the ledger. dsh cannot be asked to stop, so the host's process tree is killed;
its session log is crash-safe by design.

**Children never outlive the supervisor.** On Windows, Node puts every child it spawns in a job
object that kills it when the parent dies (measured: hard-killing the supervisor took the kernel and
the whole dsh host tree down within seconds). Task Scheduler ending the supervisor therefore leaves no
orphan holding the pipe or the web port. The kernel gets no clean stop in that case, which is safe:
`os.db` is WAL and crash-safe.

## Model Experience

None.

## Known limitations

- Host health is process liveness; only the kernel is checked over RPC.
- The supervisor's own alerts are log lines. The owner hears about a host that keeps restarting, or
  that the supervisor gave up on, through the kernel's `host` self-watch, which reads `state.json`.
- Starting before anyone logs in needs an administrator: `scripts/boot-task.ps1` on Windows, or a
  system unit on Linux. `daemon autostart on` starts it at login without admin rights.
