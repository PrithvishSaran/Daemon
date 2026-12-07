# @daemon/memory

## Summary

The host's side of memory Level 0: recall over the read-only `os.db`, the trust
filter, the context block (card + pinned facts) and the owner's Desk tools `memory_search` and
`memory_remember`. No model calls. Writing is the kernel's (`kernel/src/memory/`): capture, stated
facts by rule, the card, `/remember`, `/forget`, `/memory`. Owner only: nothing about any other
Person is stored, so non-owner Desks get no memory at all.

## Use this package

`@daemon/desk` mounts it on the owner's Desk: `contextBlock` as dsh runtime context
(`systemPrompt.context`, name `daemon-memory`), and `memoryTools(...)` as two tools.

| File | Owns |
|---|---|
| `src/recall.ts` | Query terms (rarest first, ≤ 8), FTS5 candidates over facts, episodes and messages, the score `0.6·bm25 + 0.25·recency(30 d) + kind + 0.05·log(1+uses)`, whole-item assembly (pinned → facts → episodes → messages), and the trust filter (owner/trusted only, `/forget` suppressions, instruction scan) |
| `src/blocks.ts` | `<memory … trust="data">` and `<pinned … trust="owner-standing-order">` blocks; recalled quotes keep their date ("On 7 Nov you said: …") |
| `src/tools.ts` | `memory_search` (≤ 4,800 characters, about 1,200 tokens; filter drops go to the ledger as `memory.filtered`) and `memory_remember` (kernel RPC `memory.remember`) |

The instruction scan itself lives in `@daemon/contract` (`trust.ts`), so the kernel applies the same
rule before storing a fact.

## Model Experience

The owner's Desk gets a `## Memory` section in its rules, its card and pinned facts as runtime
context (only when there are any), and two tools. A search returns one labelled block; with no
match it returns "Nothing in memory matches that." `memory_remember` refuses words the owner did not
write in the message being answered.

## Known limitations

- No episodes yet: Desk bursts rarely compact, and capturing `compaction/summary` needs a host
  hook; the table and its recall path are in place.
- `uses` is never incremented (the host is read-only; counting would cost an RPC per search), so
  that score term is 0 for now.
- `/forget` deletes from memory only. The intake archive (`envelopes`, 30 days, and raw payloads)
  keeps the original messages, and a Desk rotated within that time sees the delivered tail of its
  Thread, which can include them.
