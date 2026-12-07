# @daemon/kernel

## Summary

The model-free kernel. It is the **only** process that opens `os.db` read-write, and it runs
no model. Everything durable lives here: `os.db` (WAL) with versioned migrations, immutable Policy
revisions, the append-only ledger and the clock; the chat platforms, intake, gate and outbox; Tickets,
the baton and budgets; memory, house rules and the learner's records; routines, watches and backups;
and the link other machines join through. It serves all of it over one named-pipe RPC endpoint
(a Unix socket on Linux and macOS).

## Use this package

```bash
node kernel/src/main.ts            # DAEMON_HOME defaults to ~/.daemon
```

Prints `kernel ready pid=… pipe=…` once RPC is served. Callers use `KernelClient` from `@daemon/core`;
every method and its schema is in `packages/contract/src/methods.ts`.

| File | Owns |
|---|---|
| `src/kernel.ts` | Boot order and the RPC handler table |
| `src/db/open-writer.ts` | The one read-write `DatabaseSync`, and `transaction()` |
| `src/db/migrate.ts`, `migrations/*.sql` | Schema versions; one file per version, applied in a transaction |
| `src/ledger.ts` | Append-only ledger (the schema refuses UPDATE and DELETE) |
| `src/policy/` | Policy revisions and the revision-1 defaults |
| `src/quota.ts` | Stores learned quota scales |
| `src/gateway/` | Identity, intake, gate, outbox, sender, host link, Desk routing |
| `src/book/` | The Book: commitment rules (`rules.ts`), dates by code (`dates.ts`), entries/events/inbox (`book.ts`) |
| `src/budget/meter.ts` | Budget meter: spend in weekly-%, admission, budget parks and their one alert |
| `src/hands/` | Hands world, kernel side: per-leg bearers (`bearers.ts`), the baton store and its loopback RPC (`baton.ts`, `baton-http.ts`), the egress proxy (`proxy.ts`) |
| `src/tickets/` | Tickets and Mandates (`tickets.ts`), derived stage (`stage.ts`), done criteria and the ack (`criteria.ts`), standing answers (`standing.ts`) |
| `src/sites/` | Sites and field notes: site rows, the probe queue, leg observations and verified commands (`sites.ts`), the site probe (`layout.ts`), the fact store (`facts.ts`), the site sheet (`sheet.ts`), the recorded brief (`brief.ts`) |
| `src/rules/` | House rules and lesson cards: the rule store and probation (`rules.ts`), cards with Keep / Discard (`cards.ts`), `/teach` (`teach.ts`), the Desk's `rule_propose` (`propose.ts`), feedback bound to a Ticket or burst (`feedback.ts`) |
| `src/scorecard.ts` | The weekly scorecard and friction log: code-computed, counts beside every rate, `/score` |
| `src/watches/` | Watches: the file compiler and card summary (`compile.ts`), probes and their judgement (`probes.ts`), the clock, state machine, incidents and flap guard (`watches.ts`), self-watches (`self.ts`), `then` Tickets (`then.ts`), files proposed from chat (`proposals.ts`), the starter pack (`starter.ts`) |
| `src/sites/adopt.ts` | Adoption, `/sites`, `/site remove` |
| `src/backup.ts` | The nightly backup job with retention, mirror and weekly verification |
| `src/selfwork.ts` | "Draft a fix": self-work campaigns on a copy, changed and sensitive files listed |
| `src/routines/` | Routines: the file compiler (`compile.ts`), timing kinds (`timing.ts`), the scheduler that turns a due routine into a Ticket (`routines.ts`) |
| `src/memory/` | Memory: capture with secrets redacted (`redact.ts`), the fact store (`facts.ts`), background learning about the owner and its checks (`level1.ts`, `validate.ts`), the nightly dream (`dream.ts`) |
| `src/learner/` | The nightly learner: finished work captured (`capture.ts`), turned into skills (`consolidate.ts`), admitted only through replays and gates (`replays.ts`, `gates.ts`), the skill library (`library.ts`, `store.ts`), upkeep and drift (`maintain.ts`, `drift.ts`), the one-time mode question (`mode-ask.ts`) |
| `src/evolve/` | Evolve, off by default: a search that improves skills against held-out replays, with its own safety gate |
| `src/router/` | The Router's kernel side: Evals, the owner's rules, and code checks on every decision before it is stored |
| `src/edits/` | Patches the Desk proposes, sent with Apply / Discard |
| `src/link/` | Other machines: the link hub (`hub.ts`), machines and pairing codes (`machines.ts`, `pairing.ts`), the pipe the relay reaches a remote machine's hands through (`sites-pipe.ts`) |
| `src/brain/` | The deployment and its epoch (`deployment.ts`), and moving the brain to another machine (`bundle.ts`, `import.ts`, `handover.ts`) |
| `src/console/`, `src/panel/` | Read models for the app's pages (board, learning, runs) and the panel (state, trace) |
| `src/clock.ts` | Tick and liveness |
| `src/rpc/server.ts` | Pipe binding (one kernel per home), handshake, dispatch |

Adding a table: write `migrations/000N_name.sql`; never edit an applied migration.
Adding an RPC method: add its schema to `methods.ts` in the contract, then its handler in `kernel.ts`.

## Model Experience

None. No model reaches the kernel directly; model output arrives only as schema-checked RPC params.

## Known limitations

- The pipe uses Node's default DACL (owner, SYSTEM, Administrators full; Everyone read-only). RPC
  additionally requires the per-boot key in `<OS_HOME>/kernel/rpc.key`.
- Handlers are synchronous; a slow one blocks the others. That is deliberate for ordering, so keep
  each handler a short SQLite transaction.
