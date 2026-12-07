# @daemon/budget

## Summary

The quota unit. Every budget is in **weekly-%** of the Plus allowance:

```text
credits  = uncached × rate_uncached + cached × rate_cached + output × rate_output   (published table, in Policy)
weekly-% = credits × s × 0.156                                                     (s learned from Codex logs)
```

`s` (primary-% of the 5-hour window per credit) is learned from **solo** stretches of the owner's
Codex CLI sessions. Admission uses the **conservative** `s`: the largest daily scale over the trailing
14 days. Health is reported prequentially (each day predicted only from earlier days) as WAPE, signed
error and the share of days under-predicted. Unhealthy or unscored → fall back to
halt-on-first-limit-error with a flat margin (fails closed).

## Use this package

```bash
node packages/budget/src/cli.ts            # report (needs os.db: boot the kernel once)
node packages/budget/src/cli.ts --record   # also store daily scales through the kernel
```

| File | Owns |
|---|---|
| `src/codex-log.ts` | Fields-only reader of `~/.codex/sessions` and `archived_sessions` |
| `src/increments.ts` | Solo increments: one session, one model, one window, nobody else active |
| `src/credits.ts` | Credit and weekly-% arithmetic |
| `src/scale.ts` | Daily, pooled, conservative and per-model scales |
| `src/prequential.ts` | The prequential check and the health verdict |

## Model Experience

None directly. The kernel's budget meter (`kernel/src/budget/meter.ts`) admits each model step
against this unit; caps are optional Policy settings, off by default. When a cap applies, a step the
meter cannot price (a model with no learned scale, or one used through an API key) is refused, so caps
only work for the ChatGPT/Codex subscription.

## Known limitations

- **Privacy:** the reader parses only `total_token_usage` and `rate_limits` from `token_count` lines
  and matches only `"model"` in `turn_context` lines; message content is never parsed.
- `--record` writes through kernel RPC, which a hand-run tool cannot reach when the kernel was
  started by the boot task. The kernel runs its own quota learner on its clock; the hand-run report
  only reads and always works.
- Models without a published price (today `gpt-5.4`, `gpt-5.5`) are left out of the credit unit.
- Days are UTC days.
- The 5-hour window is not yet part of the admission unit.
