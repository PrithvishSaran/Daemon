# @daemon/site-probes

## Summary

Fixed, read-only templates that measure files on a site: the layout and declared commands of a
folder, its GitHub remote and public URL, free disk space, the age of a file or folder, and what a
leg ran into (read from its dsh session log). Nothing here runs a command or takes a command line.

## Who calls it

The hands daemon runs these on the machine that has the files, as `probe` kinds (`layout`,
`endpoints`, `disk`, `file-age`) and as `work observe`. The kernel and the host never read a site's
files themselves, so the same path works for this machine and for a remote site.

## Files

| File | What |
|---|---|
| `src/layout.ts` | Manifests, lockfiles and `package.json` script names; the manifest hash |
| `src/endpoints.ts` | GitHub remote and default branch, declared public URL |
| `src/fs-probes.ts` | `disk` and `file-age` |
| `src/observe.ts` | A leg's session log into typed observations |
