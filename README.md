# Pi investigation

This Pi extension keeps evidence and open questions available during long debugging sessions.
It uses the current model without additional inference requests.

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

4. Enter `/investigation` in Pi to see the current notes, storage policy and counters.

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
| `checkpointTokens` | 8,000 | File only |
| `enforceTokens` | 24,000 | File only |

Use positive integers for both token counts.
The extension uses `checkpointTokens` as the reminder interval.
It uses stronger wording at twice that interval.
Only `strict` mode uses `enforceTokens` to block other tools.

Use `PI_WORKING_METHOD=off pi` to disable the extension for one run.
With `storage` set to `off`, the extension still tracks notes in memory if you select an active mode.

## Choose a mode

Select a mode in the file or with `PI_WORKING_METHOD`. Each mode includes all features of the preceding modes. The table shows the default thresholds.

| Mode | What the extension adds |
| --- | --- |
| `checkpoint` | The extension provides the `investigation` tool and tracks usage. |
| `nudge` | It adds a reminder after approximately 8,000 new tokens and a stronger reminder at 16,000. |
| `recap` | It includes the current notes in each scheduled reminder. |
| `investigate` | It flags repeated output from `read` and `bash`. |
| `strict` | It blocks other tools after approximately 24,000 tokens without a change to the notes. |

The extension adds reminders to new tool results. It never edits project files or Git exclusions.

Use `strict` only if the agent can call `investigation`.
In strict mode, Pi runs calls in order when a batch includes `investigation`.
Place the checkpoint first so later calls can use the updated notes.
A failed update or a call that leaves the notes unchanged does not release the block.

The extension checks whether the notes changed. It does not check their accuracy or block the final response.

## How checkpoints work

The agent calls `investigation` to save a checkpoint. Each text field accepts up to 1,800 characters per call.
The extension keeps the previous value of each field that the agent omits.

| Field | How the extension applies the update |
| --- | --- |
| `objective` | Replaces the expected and actual behavior |
| `facts` | Adds evidence with source references |
| `ruledOut` | Adds excluded causes and the reasons for each exclusion |
| `questions` | Adds open questions |
| `resolved` | Deletes open questions that match the supplied text |
| `hypothesis` | Replaces the current explanation and records the previous explanation |
| `next` | Replaces the next check |

Use one line per fact, excluded cause or question.
The extension trims spaces at both ends of each line and ignores exact duplicates.
An update with only duplicate entries does not reset the token count.

An empty call returns a recap of up to 1,800 characters.
The extension keeps earlier evidence even when the recap omits it.
Enter `/investigation history 1` to read the first page of the history.
The agent can request the same page with `{"historyPage": 1}`.

### Review a previous hypothesis

When the agent replaces a hypothesis, it can record the outcome and the reason in the same call.
The outcome applies to the previous hypothesis.

```json
{
  "hypothesis": "The cache contains stale pixels.",
  "outcome": "contradicted",
  "reason": "The trace shows that a single thread performs both writes."
}
```

If the agent omits the outcome, the extension marks the previous hypothesis as unresolved.
It asks the agent for a review without blocking other calls.
The agent can submit a review later with the ID from the history.

```json
{
  "reviewId": 1,
  "outcome": "unresolved",
  "reason": "The trace does not show the order of the writes."
}
```

The extension accepts `supported`, `contradicted` and `unresolved`.
It counts changes in hypothesis text, including changes in wording.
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
| `voluntary` | Checkpoints without a strict block since the previous checkpoint |
| `enforced` | Checkpoints after one or more strict blocks since the previous checkpoint |
| `blockedCalls` | Individual calls that the extension blocked |
| `pendingReviews` | IDs of previous hypotheses that still need a review |
| `unresolvedHypotheses` | Hypotheses that need a review or have an explicit unresolved outcome |
| `estimatedReminderTokens` | Estimated tokens in reminders that the extension added to tool results |
| `contextTokens` | Total tokens that Pi reported for the latest model response, including output |
| `cacheHitPercent` | Cache reads as a percentage of input tokens, including cache reads and writes |

### Interpret the counters

- Pi supplies the input and cache read counts.
- The extension estimates token growth from assistant messages and tool output. It excludes checkpoint results and reminders.
- The extension estimates repeated tokens from exact matches of eight consecutive lines. It retains up to 4,096 blocks for comparison.

The extension flags repeated output only when the matches cover at least half the output and approximately 256 tokens or more.

## Run the local checks

Use Node.js 24 or later. Make sure Git is available.
Run these commands in the package directory.

1. Install the dependencies with `npm install`.
2. Check the TypeScript types with `npm run typecheck`.
3. Run the tests with `npm test`.

The tests use temporary Git repositories. They do not contact a model provider.
