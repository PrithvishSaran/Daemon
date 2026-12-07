---
name: office-data-cleanup
description: Clean messy spreadsheet or CSV data (duplicates, inconsistent dates, numbers stored as text, stray spaces, mixed categories) into a tidy table, reporting every change by count.
---

# Clean a messy sheet

The result is a tidy table (one header row, one record per row, one type per column) plus a short
account of every change by count, so nothing disappears silently. Keep the original untouched.

1. **Look first.** `office_read` the sheet (raise `maxCells` for a big one) or read the CSV. Note per
   column: its type, the formats in use, blanks, and odd values.
2. **Plan, then do it in a script.** Write one Node script with `exceljs` that reads the original and
   writes `<name>-clean.xlsx`: never edit by hand cell by cell when there are more than a few.
   - Trim spaces and collapse doubled ones; one case for codes and categories.
   - Dates to real date cells in one format; say which ambiguous ones (03/04) you read which way and why.
   - Numbers stored as text to numbers (strip currency signs and thousands separators, keep the unit
     in the header); percentages as fractions with a % format.
   - Duplicates by the key the person names (or the obvious one: email, ID); keep the most complete
     or most recent row and say which rule you used.
   - Category spellings mapped to one form (show the mapping).
3. **Do not invent.** Leave a value blank rather than guess it; list the rows you could not fix.
4. **Report**: rows in, rows out, duplicates removed, values changed per column, rows flagged. Add a
   "Changes" sheet with the same, so the file explains itself. `office_check` the result.
