# @daemon/bundle

## Summary

The dsh bundle daemon adds to its own `daemon` profile, plus the installer that sets
that profile up in daemon's home (`~/.daemon`, never `~/.dsh`). The profile stacks
`dsh-base`, `dsh-web-app` and this bundle.

| Layer | File | Holds |
|---|---|---|
| Bundle | `cordis.patch.yml` | Product defaults: Codex provider; default model `gpt-6.1-terra` |
| Owner | `~/.daemon/profiles/daemon/cordis.patch.yml` | This machine: credentials path → `~/.dsh/.credentials.yaml` (shared store). Yours to edit |

## Use this package

```bash
node packages/bundle/src/install-cli.ts            # idempotent; touches only ~/.daemon
# inspect the composed tree (from the harness root, Node 24 on PATH):
DSH_HOME=~/.daemon node --import tsx/esm apps/cli/src/bin.ts --profile daemon --dump-config
```

The installer creates the profile from dsh's `web` template, links this bundle into it
(`dsh plugin add link:…`, so bundle edits take effect without reinstalling), writes the owner patch
only while it is still empty, and writes `supervisor.yaml` only if missing. The host's web UI runs on
port 3090 (the owner's own dsh keeps 3080).

## Model Experience

The host's default model is Terra; daemon's roles take their routes from Policy, which the owner
edits (Terra default, Sol `demanding`).

## Known limitations

- The installer does not do machine-level steps (boot task, `dsh-hands` account, firewall,
  protected folders); those are separate scripts that need the owner's approval.
