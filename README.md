# Pi investigation

This Pi extension keeps evidence and open questions available during long debugging sessions.
By default, checkpoints and progress indicators add no model requests. You can enable a separate review.

[DeepSeek tool choice](extensions/tool-choice/README.md) is a separate, optional extension for source code lookups.

## Install and start

1. Open the directory that contains your clone of this package.
2. Register the package with Pi once.

   ```sh
   pi install "$PWD"
   ```

3. Start Pi in the project directory.

   ```sh
   PI_WORKING_METHOD=investigate pi
   ```

4. Enter `/investigation` to open the dashboard.

## Monitor a live investigation

You can open the dashboard while the agent works. The dashboard updates when Pi receives a message or a tool result.
The header shows total time since Pi created the session in hours, minutes and seconds.
The clock includes idle time and time between closing and resuming the session.
The Overview also shows the interval between the first prompt and the latest message.

The dashboard uses the current session branch. It does not send requests to the model.

| View | What it shows |
| --- | --- |
| Overview | Mode, storage policy, tool counts, checkpoint activity and token usage |
| Timeline | Each tool call in reverse order, with local times, reminders, blocks and saves |
| Notes | The recap for the latest checkpoint or an earlier checkpoint that you select |

In `nudge`, `recap` and `investigate` modes, the progress bar shows progress toward the next scheduled reminder.
It resets after each scheduled reminder or a change to the notes.

In `gated` and `strict` modes, the progress bar shows estimated token growth since the last checkpoint.
The bar fills when the agent must update the notes before it can use other tools.

| Key | Action |
| --- | --- |
| Tab or Right | Open the next view. |
| Left | Open the previous view. |
| Up or Down | Scroll one line. |
| Page Up or Page Down | Scroll one page. |
| Home or End | Move to the first or last line. |
| `[` or `]` | Select the previous or next checkpoint in Notes. |
| Esc or `q` | Close the dashboard. |

Use `/investigation summary` for a text summary.
Outside the terminal interface, `/investigation` returns the same text summary.

## Check a stalled investigation

In `investigate`, `gated` and `strict` modes, Pi checks for 48,000 estimated tokens without a hypothesis decision or a new exclusion.
If a hypothesis is active, Pi asks the agent once to compare it with contrary evidence.
If the agent has facts but has never proposed a cause, Pi asks for a testable cause or the missing evidence.
A decision or a new exclusion starts a new interval. A refinement alone does not restart the interval.
The reminder cannot decide whether a claim is true.

### Enable automatic review

Set `"autoReview": true` to request an independent review when Pi sends the stall reminder.
You can also set `PI_INVESTIGATION_AUTO_REVIEW=1` for one session.
Each stalled interval permits one request to the selected model. This can incur provider fees.
The request uses the same notes and limits as the manual review below.
Pi displays the reply and gives the agent up to 1,200 characters as unverified advice.
A failed review leaves the local reminder in place. Pi does not retry during the same interval.
The review cannot change the checkpoint or resolve a hypothesis.

## Request a second opinion

Enter `/investigation review` after you save evidence or a hypothesis.
This command sends a separate request to the selected model through Pi.
It sends a recap of the current notes and the original objective if the objective changed.
If the agent refined the active hypothesis, the reviewer also receives up to 600 characters of the preceding version.
It checks whether the agent changed the suspected cause without assessing the previous explanation.
The command does not send the full conversation or give the reviewer tools.

The reviewer checks the direction of the investigation and suggests a static code check to test the explanation.
The reviewer can share the same biases as the main agent. Verify its advice against the code.
Pi displays the answer to you. The command does not change the notes or send the answer to the agent.

The command requests at most 1,024 output tokens and cancels the request after 60 seconds.
Pi records the request under `investigation-review`. The main conversation counters exclude this separate request.
If you change providers, check that you can share the notes with the selected provider before you request a review.

## Save your defaults

Create `investigation.json` in the Pi agent directory. The default path is `~/.pi/agent/investigation.json`.

```json
{
  "mode": "investigate",
  "storage": "repo",
  "checkpointTokens": 8000,
  "enforceTokens": 24000
}
```

Start Pi with `pi` to use these settings. Restart Pi after each change.
Each environment variable overrides only its corresponding setting.

| Setting | Default | Override for one run |
| --- | --- | --- |
| `mode` | `off` | `PI_WORKING_METHOD` |
| `storage` | `repo` | `PI_INVESTIGATION_STORAGE` |
| `autoReview` | `false` | `PI_INVESTIGATION_AUTO_REVIEW` (1 or 0) |
| `checkReferences` | `false` | `PI_INVESTIGATION_CHECK_REFERENCES` (1 or 0) |
| `deepseekGuide` | `false` | `PI_INVESTIGATION_DEEPSEEK_GUIDE` (1 or 0) |
| `checkpointTokens` | 8,000 | File only |
| `enforceTokens` | 24,000 | File only |

### Check source references

Set `"checkReferences": true` to check relative `file:line` and `file:start-end` references in new facts.
The extension reads up to six local files per update. It skips hidden paths and refuses symlinks and files larger than 1 MiB.
For a line with one reference, it also looks for the first snake_case identifier after the reference in the cited lines.
A warning can indicate an abbreviated path or an indirect reference. Check the source before you rely on the claim.
The tool returns up to three warnings and saves the checkpoint. A matching reference cannot establish that a claim is true.

### DeepSeek guidance

Set `"deepseekGuide": true` to add checkpoint instructions for DeepSeek V4.1 Flash.
The model ID must start with `deepseek-v4.1-flash` after any provider prefix. A suffix can start with a hyphen.
Pi adds the guide only when the investigation tool is available to the model.
It asks the model to record the objective before it searches and to save a cause before it tests that cause.
The guide asks the model to keep competing causes in `questions` and specify a check that distinguishes them in `next`.
It does not enforce the order of searches.

To try the guide for one session, select a matching model and run the following command.

```sh
PI_INVESTIGATION_DEEPSEEK_GUIDE=1 PI_WORKING_METHOD=gated PI_INVESTIGATION_STORAGE=session pi
```

With the guide active in `gated` or `strict` mode, a change to an active hypothesis requires an explicit action.

- Use `refine` for more detail about the same cause. Record a new fact or exclusion before or with the refinement.
- Use `replace` for a different cause. Give the outcome and reason for the old cause in the same call.
- Use `resolve` to close a cause with evidence. Omit the hypothesis text.

A refinement needs a distinct line in `facts` or `ruledOut` since the last change to the hypothesis.
The same evidence cannot justify two consecutive refinements.
For an active hypothesis, the guide also accepts the explicit prefix `refine: ` on a single line of hypothesis text.
The tool reports the correction and checks the evidence before it saves the revision.
When a check adds no evidence, omit `hypothesis` and `hypothesisAction`. Record the next check in `next`.
The extension compares trimmed lines. It cannot tell whether a new line supports the explanation.

If the evidence is inconclusive, a replacement can use `unresolved` with a reason that identifies the missing evidence.
Clearing the hypothesis with `insufficientEvidence` also requires an outcome and reason.
The extension rejects incomplete updates. The previous checkpoint and token count stay in effect.
These checks apply to new calls. Pi can still replay earlier checkpoints.

Use positive integers for both token counts.
The extension uses `checkpointTokens` as the reminder interval.
It uses stronger wording at twice that interval.
The `gated` and `strict` modes use `enforceTokens` to block other tools.

Use `PI_WORKING_METHOD=off pi` to disable the extension for one run.
With `storage` set to `off`, the extension still tracks notes in memory if you select an active mode.

## Choose a mode

Select a mode in the file or with `PI_WORKING_METHOD`. Each mode includes all features of the preceding modes. The table shows the default thresholds.

| Mode | What the extension adds |
| --- | --- |
| `checkpoint` | The extension provides the `investigation` tool and tracks usage. |
| `nudge` | It adds a reminder after approximately 8,000 new tokens and a stronger reminder at 16,000. |
| `recap` | It includes a recap in the first scheduled reminder after each save. |
| `investigate` | It flags repeated output from `read` and `bash`. |
| `gated` | It blocks other tools after approximately 24,000 tokens without a change to the notes. Hypotheses are optional. The DeepSeek guide can require reviews. |
| `strict` | It also checks for a hypothesis or an evidence gap, a next check and a review of each hypothesis the agent replaces or clears. |

In `nudge`, `recap`, `investigate`, `gated` and `strict` modes, Pi asks the agent to update its notes at least every 10 tool calls.
Each call in a parallel batch counts separately. The call count does not trigger reminders or blocks.

Pi sends at most one reminder after all tool results in a turn.
A scheduled reminder asks the agent to call `investigation` next and identifies the fields to update.
A checkpoint that changes the notes cancels earlier reminders in that turn.
In modes with recaps, later reminders include up to 240 characters of the planned check if one exists.
After Pi compacts or resumes the session, the next scheduled reminder includes the recap again.
The extension never edits project files or Git exclusions.

Use `gated` or `strict` only if the agent can call `investigation`.
In both modes, Pi runs calls in order when a batch includes `investigation`.
Place the checkpoint first so later calls can use the updated notes.
A failed update or a call that leaves the notes unchanged does not release the block.
If the agent has facts but has never saved a hypothesis, the block asks for a suspected cause or missing evidence.
The request stops when the agent records either one. In `gated` mode, new facts alone still release the block.

The extension checks whether the notes changed. It does not check their accuracy or block the final response.

### Delegate independent searches

If the parent maintains the notes, exclude this extension from workers that cannot save checkpoints.
Otherwise, a worker can reach the token limit and lose access to its search tools.

In `gated` and `strict` modes, save the parent checkpoint in a separate batch before you start workers.
If the batch includes `investigation`, Pi can run the worker requests one at a time.
Send independent worker requests together in the next batch.

## How checkpoints work

The agent calls `investigation` to save a checkpoint. Each call accepts up to 2,000 characters in `facts` and 1,800 characters in each other text field.
The extension keeps the previous value of each field that the agent omits.

| Field | How the extension applies the update |
| --- | --- |
| `objective` | Replaces the expected and actual behavior |
| `facts` | Adds evidence with source references |
| `ruledOut` | Adds excluded causes and the reasons for each exclusion |
| `questions` | Adds open questions |
| `resolved` | Deletes open questions that match the supplied text |
| `hypothesis` | Sets the initial explanation or supplies revised text |
| `hypothesisAction` | Specifies how to change the active explanation |
| `insufficientEvidence` | Explains why the agent cannot propose a hypothesis yet |
| `next` | Replaces the next check |

Use one line per fact, excluded cause or question.
The extension trims spaces at both ends of each line and ignores exact duplicates.
An update with only duplicate entries does not reset the token count.

An empty call returns a recap of up to 1,800 characters.
The extension keeps earlier evidence even when the recap omits it.
Enter `/investigation history 1` to read the first page of the history.
The agent can request the same page with `{"historyPage": 1}`.

### Update a hypothesis

Put the suspected cause in `hypothesis`. Keep observations in `facts`.
If the last line of `facts` starts with `Hypothesis:`, the extension can move that line to the first hypothesis.
It moves only one unambiguous label. An active hypothesis, an explicit hypothesis action or a new evidence gap prevents the move.
The tool reports the move and identifies unknown fields. It never reinterprets saved checkpoints.

Set the first `hypothesis` without an action. Omit the field if the explanation has not changed.

Use `refine` when new evidence makes the same explanation more specific.
The extension keeps the previous text in the history without opening a review.

```json
{
  "hypothesisAction": "refine",
  "hypothesis": "Two workers write to the same cache entry before either worker releases it."
}
```

Use `replace` for a different explanation. The previous hypothesis and all its revisions share one review ID.
Outside guided `gated` and `strict` sessions, changed hypothesis text without an action counts as a replacement.

Use `resolve` to close the active hypothesis without proposing another explanation.
Supply `supported` or `contradicted` and the evidence for that outcome.
The extension clears the old check unless you specify a new one in `next`.

```json
{
  "hypothesisAction": "resolve",
  "outcome": "contradicted",
  "reason": "The trace shows only one worker can write to this entry."
}
```

### Establish a hypothesis in strict mode

The agent can save the objective first. An objective alone does not count as progress.
The first checkpoint with progress can contain observations alone.

Starting with the second progress update, the notes must include a hypothesis and a specific check in `next`.
The agent can keep an existing hypothesis and check across updates. A resolution needs neither field.
If the agent cannot propose a hypothesis, each progress update must explain why in `insufficientEvidence`.

```json
{
  "insufficientEvidence": "The trace lacks timestamps for the two writes.",
  "next": "Check the event log for the order of the writes."
}
```

A new hypothesis clears the explanation of missing evidence.
Replacing an existing hypothesis with `insufficientEvidence` also requires a review.
The extension rejects incomplete updates without changing the notes or resetting the token count.
It checks for nonempty fields. It cannot assess the quality of the explanation or the check.

### Review a previous hypothesis

Strict mode and gated mode with the DeepSeek guide require a review when the agent replaces or clears a hypothesis.
The same call must include an outcome and a reason for the previous hypothesis.
If either field is missing, the extension rejects the entire update.
The first hypothesis needs no review.

```json
{
  "hypothesisAction": "replace",
  "hypothesis": "The cache contains stale pixels.",
  "outcome": "contradicted",
  "reason": "The trace shows that a single thread performs both writes."
}
```

Other modes let the agent defer the review.
Each subsequent reminder lists up to three pending IDs and shows the oldest hypothesis in brief.
The agent can review an earlier hypothesis in a separate call with its ID from the history.
An `unresolved` outcome with a reason completes the review. The hypothesis remains unresolved.

```json
{
  "reviewId": 1,
  "outcome": "unresolved",
  "reason": "The trace does not show the order of the writes."
}
```

The extension accepts `supported`, `contradicted` and `unresolved`.
The extension keeps questions and reviews in the current session.

## Choose a storage policy

Select a storage policy in the file or with `PI_INVESTIGATION_STORAGE`.

| Policy | Where the extension keeps checkpoints |
| --- | --- |
| `repo` (default) | The extension keeps session checkpoints and shares selected findings with other sessions in the same Git checkout. |
| `session` | The extension keeps checkpoints only in the active branch of the Pi session. |
| `off` | The extension keeps notes in memory. It clears them when you change session branches or reload the extension. |

Do not record secrets. Pi can include tool arguments and reminders in its transcript under all three policies.
Use `--no-session` to prevent Pi from saving the session.

### Shared records

In `repo` mode, the extension uses read-only Git queries.
The extension disables shared records if any of these conditions apply.

- Pi does not save the session.
- The current directory is outside a Git checkout.
- The Pi agent directory is inside a Git checkout.

Each session has one shared JSON file. Each change to the checkpoint replaces that file.
The default directory is `~/.pi/agent/investigations/<checkout>-<path-hash>/`.
If you configure a different Pi agent directory, the extension uses the same relative path under that directory.

All subdirectories of a checkout share the same records. Separate worktrees and clones have separate directories.
Deleting a Pi transcript leaves the shared record intact.
To clear the shared records for one checkout, delete its directory under `investigations/`.

The extension shares only the objective, facts and excluded causes from the notes.
Each record also includes an ID, a timestamp, the Git branch and the commit at `HEAD` when the extension saved the record.
The extension does not track uncommitted changes.

The agent can search earlier records with `list_investigations`.
It can request one record by ID with `read_investigation`.
Earlier findings enter the prompt only when the agent requests them.
Check earlier findings against the current code. They can be out of date.

## Run an isolated benchmark

Start a fresh session for each run. The following command prevents the extension from reading or writing shared records.

```sh
PI_INVESTIGATION_STORAGE=session PI_WORKING_METHOD=investigate pi
```

Use the benchmark timestamps to measure elapsed time.
Check the solution against the benchmark rubric separately.

### Inspect and export the results

Enter `/investigation` to see the counters and current notes.
Enter `/investigation export` to save the counters as JSON.
Pi shows the path to the new file under `~/.pi/agent/investigation-exports/` or your configured agent directory.
The export includes the session ID, model and settings. It excludes note text and tool output.
The export command writes this file even when you set `storage` to `off`.

| Counter | Meaning |
| --- | --- |
| `referenceWarnings` | Source references that need verification |
| `stallPrompts` | Reminders to check for contrary evidence. The reminder totals include these prompts. |
| `automaticReviews` | Reviewer answers that Pi delivered to the agent |
| `voluntary` | Checkpoints without a block since the previous checkpoint |
| `enforced` | Checkpoints after one or more blocks since the previous checkpoint |
| `blockedCalls` | Individual calls that the extension blocked |
| `firstHypothesisCall` | First tool call that saved a hypothesis, starting at 1. The value is `null` if no call saved one. |
| `activeHypothesis` | The current notes contain a hypothesis |
| `hypothesisRefinements` | Revisions of the same explanation |
| `refinementsWithoutEvidence` | Saved refinements without a new fact or exclusion since the previous version of the hypothesis |
| `hypothesisChanges` | Archived hypotheses, including replacements and resolutions |
| `pendingReviews` | IDs of previous hypotheses that still need a review |
| `unresolvedHypotheses` | Hypotheses that need a review or have an explicit unresolved outcome |
| `estimatedReminderTokens` | Estimated tokens in reminders |
| `output` | Total output tokens in recorded model responses |
| `contextTokens` | Last nonzero token count reported by Pi, including output |
| `cacheHitPercent` | Cache reads as a percentage of input tokens, including cache reads and writes |

### Check for stalled work

The Overview shows activity in the last 24,000 estimated tokens. These indicators do not trigger reminders or block tools.
A signal can have a valid explanation. For example, a verification can repeat earlier reads.
Compare the next planned check with the objective before you change direction.

The JSON report includes `rejectedCheckpoints` and a `progress` object.

| Field | Meaning |
| --- | --- |
| `windowTokens` | Estimated tokens in the current window |
| `newEvidence`, `evidencePer10k` | New distinct fact and exclusion lines, and their rate per 10,000 tokens |
| `newReadFiles` | Paths first seen in successful `read` calls during the window. Shell commands do not count. |
| `repeatedOutputPercent` | Estimated share of repeated text in `read` and `bash` output in the window |
| `unresolvedChanges` | Hypotheses archived in the window that still lack a decision. Refinements do not count. |
| `reviewedUnresolved` | All explicit unresolved reviews. See `pendingReviews` for missing reviews. |
| `resolutionPercent` | Percentage of all archived hypotheses with a supported or contradicted outcome |
| `tokensSinceResolutionOrExclusion` | Estimated tokens since the last decision or new exclusion. Before the first decision or exclusion, the count starts at zero at session start. |

A null value indicates missing data or a zero denominator. Evidence counts require a recorded checkpoint.
The extension estimates partial output at the start of the window in proportion to its length.
A full window can flag no new evidence or more than 35% repeated output with at least 256 repeated tokens.
Other signals flag three unresolved changes or 48,000 tokens without a decision or exclusion.
These counts cannot establish whether the investigation still addresses the objective.

### Compare saved sessions

Run this command in the extension checkout after you install the dependencies.

```sh
node scripts/report.mjs first.jsonl second.jsonl
```

The command reads the last saved branch in each Pi session. It prints one JSON record per file.
The status is `finished`, `aborted`, `error` or `incomplete`. A finished response does not establish a correct fix.
The command does not start a model or change the transcripts. The records exclude note text and tool output.
Record the mode, storage policy and thresholds separately. Pi does not always save these settings in the transcript.
If storage was off, Pi cannot restore the checkpoint contents.

To include direct workers, supply the parent transcript first. List each worker transcript once.

```sh
node scripts/report.mjs --group parent.jsonl worker-a.jsonl worker-b.jsonl
```

The group report shows separate counters for the parent and each worker.
It adds token use, calls and turns across the supplied sessions. It does not add elapsed times because workers can run concurrently.
Use independent worker transcripts. A fork that copies earlier messages can count the same work twice.

### Interpret the counters

- Pi supplies the input and cache read counts.
- The extension estimates token growth from assistant messages and tool output. It excludes checkpoint results and reminders.
- The extension estimates repeated tokens from exact matches of eight consecutive lines. It retains up to 4,096 blocks for comparison.

The extension flags repeated output only when the matches cover at least half the output and approximately 256 tokens or more.

## Skill mode and opt-out

Set `"mode": "skill"` in `~/.pi/agent/investigation.json` (or `PI_WORKING_METHOD=skill`) to keep checkpoints and gating dormant during normal chat and feature coding, and arm `gated` mode automatically when a debugging investigation starts:

```json
{
  "mode": "skill",
  "storage": "repo",
  "checkpointTokens": 10000,
  "enforceTokens": 24000
}
```

- The extension bundles `skills/investigate/SKILL.md` and exposes it to Pi via `resources_discover` (no external skill plugins required).
- `gated` mode arms automatically when the model reads `investigate/SKILL.md`, when you invoke `/skill:investigate`, or when `investigation` is called directly. Configure additional trigger skill names with `triggerSkills` or `PI_INVESTIGATION_TRIGGER_SKILLS`.
- Use `/investigation off` to disarm reminders and gating for the rest of the session (persisted across resume/branching without touching the KV cache), or `/investigation on` to arm manually.
- Override thresholds per session with `PI_INVESTIGATION_CHECKPOINT_TOKENS` and `PI_INVESTIGATION_ENFORCE_TOKENS`.

## Run the local checks

Use Node.js 24 or later. Make sure Git is available.
Run these commands in the package directory.

1. Install the dependencies with `npm install`.
2. Check the TypeScript types with `npm run typecheck`.
3. Run the tests with `npm test`.

The tests use temporary Git repositories. They do not contact a model provider.
