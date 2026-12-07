# @daemon/site-link

## Summary

On an install whose `install.yaml` says `role: site`, the supervisor runs the hands daemon and this,
and nothing else. The site link dials out to the brain over one WebSocket, proves the
site's Ed25519 key on a fresh nonce, says hello, and then only relays bytes:

- the brain's `hands` streams go to this machine's hands daemon, and only while the worker
  principal's audit passes;
- a child's broker, baton and proxy connections arrive on three loopback forwarders and go to the
  brain.

It never starts a process, never acts as the owner at the brain's request, and writes one validated
integer: the highest brain epoch it has accepted.

## Commands (typed on the site)

```
node site-link/src/cli.ts join https://link.<name> --code ABCD-1234 [--name laptop]
node site-link/src/cli.ts offer C:\path\to\repo as repo [--write]
node site-link/src/cli.ts withdraw repo
node site-link/src/cli.ts chrome on [--background] | off | status
node site-link/src/cli.ts status | rotate | leave
```

`join` sends this computer's name (its hostname as a machine name, or `--name`); the brain uses it when
the owner's code named no machine (`/site pair`, or Add a computer in the app), adding `-2`, `-3` when
another machine has it. A computer that pairs again keeps the name it has.

`chrome on` lets daemon's app agents use Chrome on this machine (a flag file `<OS_HOME>/link/chrome.json`):
the owner's own Chrome, once they also turn on chrome://inspect/#remote-debugging (Chrome then asks them
to Allow each new connection), and the laptop browser, a Chrome with its own profile under
`<OS_HOME>/browser-local/profile` that the site link starts on first use. `--background` lets Tickets use
the owner's own Chrome too. A `chrome` stream from the brain carries one request line
(`{which: own|local, caller}`), gets one header line (`{path}` or `{refused}`), then Chrome's DevTools bytes.

`offer` sets the worker principal's access itself, as the folder's owner (who may always change its
DACL, so no elevation for a folder they own): read-only gets `RX` and a deny of every write right but
DELETE (Linux: `setfacl` with a default entry); `--write` gets `M` with `.git/hooks` and `.git/config`
kept out. When that is refused it prints the commands for an administrator. A Linux `--write` offer
still needs root for the `ReadWritePaths=` drop-in. `withdraw` removes the offer and every entry
naming `dsh-hands` on the folder. The running site link polls `install.yaml` (2 s) and dials again
when the offered folders change, so the brain gets a new hello within seconds; no restart.

## Files

| File | What |
|---|---|
| `src/link.ts` | The connection: auth, hello, forwarders, heartbeat, wake, backoff, rotation |
| `src/commands.ts` | `join`, `offer`, `withdraw`, `status`, `rotate`, `leave` |
| `src/grant.ts` | The worker principal's entries on an offered folder: grant at `offer`, removal at `withdraw` |
| `src/files.ts` | `install.yaml`, the key under `<OS_HOME>/link/` |
| `src/chrome.ts`, `src/local-chrome.ts` | `chrome on/off/status`; answering `chrome` streams; starting the laptop browser |
| `src/audit.ts` | The worker principal's audit, from `hands-daemon/src/audit-cli.ts --json` |
| `src/main.ts`, `src/cli.ts` | Entry points |
