---
name: office-deck-review
description: Review a slide deck before it goes out - numbers consistent across slides and with the source data, story and headlines aligned with the data, layout problems, and language polish - with findings by slide.
---

# Review a deck before it goes out

Findings by slide, most serious first, each with the fix. Change the deck only if asked, then with
`office_edit` (`set_text` keeps the template).

1. `office_read` the deck and `office_check` it (overflow, overlap, off-slide, leftover placeholder text).
   With a renderer, `office_render` and look at every slide.
2. **Numbers.** List every number with its slide. The same figure must match everywhere (a total on
   slide 2 and in the appendix); totals must add up; units and periods must be stated and consistent.
   When the source workbook is given, check each number against it and cite the cell.
3. **Story.** Each slide's title says its point in a sentence, and the body supports it. The sequence
   of titles alone tells the story. Flag a headline the data on the slide does not support.
4. **Polish.** Typos, tense and person consistent, the same name for the same thing, abbreviations
   defined once, one font family and the template's colours (`office_template`).
5. **Report** as `slide N, "shape": problem → fix`, then a two-line verdict: ready, or what must change first.
