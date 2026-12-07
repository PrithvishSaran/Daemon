# @daemon/core

## Summary

The host side of daemon, used inside the dsh host: the kernel RPC client, the read-only `os.db`
handle, and daemon's `MessageSourceMap` declarations (`gateway`, `relay`, `memory`, `learner`).
Also `receiveFiles` (`src/receive.ts`): files sent with a chat message, saved per message under
`<os>/received` from the platform's own file hosts only, with a size cap and a reason for each one
not saved. And `zipFolder` (`src/zip.ts`): a folder as one in-memory `.zip` with no dependency, so a Ticket's
files leave a server (the kernel's result attachment, the app's download).

## Use this package

```ts
import { KernelClient, openReadOnly } from '@daemon/core'
import { resolvePaths } from '@daemon/contract'

const paths = resolvePaths()
const kernel = await KernelClient.connectTo(paths)     // every durable change goes here
await kernel.call('ledger.append', { kind: 'desk.note', actor: 'desk' })
const db = openReadOnly(paths.dbPath)                   // reads only; writes throw
```

## Model Experience

The message-source kinds label where text in a session came from. The owner's own Desk
messages stay `kind: 'user'`.

## Known limitations

- Not a Cordis service (`ctx.os`): each host plugin opens its own kernel client.
- A client opened with `KernelClient.connectTo` redials a kernel that restarted on its next call; a
  call already in flight when the kernel went down fails, and its caller retries.
