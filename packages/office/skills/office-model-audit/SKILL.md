---
name: office-model-audit
description: Audit a spreadsheet model (financial model, forecast, budget, LBO/DCF/3-statement) for formula errors, hard-coded numbers, broken links and balance-sheet integrity, and report findings with cell citations.
---

# Audit a spreadsheet model

The deliverable is a findings list the owner can act on, each with the cell, what is wrong, why it
matters and the fix. Change nothing unless asked; when asked, fix with `office_edit` and say what moved.

1. **Map it.** `office_template` (sheets, defined names), then `office_read`. Name the inputs, the
   calculation sheets and the outputs. Find the key outputs (revenue, EBITDA, net income, cash,
   valuation) and `office_trace` each one.
2. **Errors.** `office_check` lists every error value and `#REF!`. Trace each down to its first wrong
   cell; one root often explains many errors.
3. **Hard-codes.** Numbers typed into a row of formulas (a calculation row where one cell is a
   constant) and constants inside formulas (`=B4*1.08` instead of a growth input). Each is a finding:
   it will not move when inputs change.
4. **Consistency.** A formula that differs from its neighbours in the same row or column (shown by
   `office_read`: the pattern breaks). Ranges in SUMs that stop short of the last row. Signs
   (costs positive in one place, negative in another).
5. **Integrity, for 3-statement models.** Assets = liabilities + equity in every period (find the
   check row or compute it); cash on the balance sheet = ending cash of the cash flow; net income
   flows to retained earnings. Report the periods where it fails and by how much.
6. **Report** most serious first: `[Sheet!Cell] what is wrong → effect → fix`. End with what you could
   not check (formulas without computed values when there is no renderer; external links).
