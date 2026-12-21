---
name: investigate
description: Primary debugging and root-cause investigation skill for finding and fixing bugs, regressions, crashes, or unexpected behavior in source code. Prefer this over heavier multi-phase debugging workflows whenever investigating or fixing a bug directly from source files. Skip for simple lookups, chat, or straightforward edits.
---

# Structured Investigation

Use the `investigation` tool to maintain structured working memory while diagnosing the issue:

1. **Set the objective early:** Call `investigation` with `objective` (expected vs. actual behavior). List `investigation` first and batch your initial `read`/`grep` calls in the same response.
2. **Prefer `read` and `grep` over `bash` (`sed`/`cat`):** Inspect source with `read` (targeted `offset`/`limit`) and `grep` instead of chaining long `sed` dumps in `bash`, so context stays clean and bounded.
3. **Track verified evidence (`file:line`):** Append only newly verified observations in `facts`, eliminated causes in `ruledOut`, and open questions in `questions`.
4. **Hold one testable hypothesis at a time:** Put the suspected cause in `hypothesis` and the next discriminating check in `next`. Use `hypothesisAction: "refine"` when narrowing the same mechanism.
5. **Batch checkpoints with reads:** Update `investigation` whenever evidence changes (at least every ~10 tool calls). List `investigation` first and batch your next `read`/`grep` calls after it so you don't spend a solo turn.
6. **Move to the minimal fix once confirmed:** As soon as the exact faulty code path is verified against source, resolve the hypothesis and apply the minimal fix instead of exploring unrelated subsystems.

If this skill armed unnecessarily, the user can disable checkpoint reminders and gating for the rest of the session with `/investigation off`.
