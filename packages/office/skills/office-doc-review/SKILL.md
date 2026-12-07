---
name: office-doc-review
description: Review or redline a Word document (contract, memo, report, a colleague's draft) - answer questions with paragraph citations, suggest edits as tracked changes, and work through comment threads.
---

# Review or redline a document

1. `office_read` with `ids: true`: every paragraph with its ¶ number, and the comments. Answers about
   the document cite paragraphs (¶12), and quote the words when they matter.
2. **Questions** ("what is the liability cap, is it mutual?"): find every paragraph that bears on it,
   including definitions and cross-references, and answer from them with citations. Say so when the
   document is silent or contradicts itself.
3. **Redlines.** Unless told to change the text outright, edit with `office_edit` and `tracked: true`,
   so each change is a revision the person accepts or rejects. Change only the words that need it;
   keep defined terms, numbering and cross-references intact. One `office_edit` call for the batch.
4. **Comment threads.** For each open comment: make the change it asks for (tracked), then
   `comment_reply` saying what you changed, or why not; `comment_resolve` only when the person asked
   you to close threads.
5. **Counterparty redlines.** `office_read` shows their changes as {+inserted+} and {-deleted-}. Summarise
   each by paragraph: what it does to the person's position, and whether to accept, reject or counter.
6. Finish with `office_diff` and `office_check`, and a summary of every change by ¶.
