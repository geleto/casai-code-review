# Cascada Code Review

Run a review-only Codex agent against a private snapshot of a local Git checkout. Each new round takes the latest committed revision and produces a report with reproducible evidence for defects, simplifications and improvements. The supervisor verifies findings and makes fixes in the target project. The included review profile focuses on asynchronous collections.

## Set up a checkout

Use Node.js 24 and Git. Live reviews also require a signed-in Codex CLI whose app server supports thread goals and `ultra` reasoning. From this repository, initialize the local working files with the path to the Git checkout you want reviewed.

```powershell
node audit.mjs init "../project-to-review"
node audit.mjs status
```

Edit `settings.json` to set the project name, Codex executable and coverage areas. An optional `supervisor` thread ID enables local Codex queue notifications when the installed CLI supports them. Adapt the local `REVIEW.md` and `STRATEGY.md` to the target's contracts. Initialization preserves existing settings and audit history. The tool starts a reviewer only on an explicit start command.

Git tracks the controller, tests, guides and starter templates. Each checkout keeps its live settings, tailored prompts, ledger, source snapshots, reports, evidence and logs private by default. The offline controller tests run with `node --test audit.test.mjs`.

## Check progress

From the review checkout, run the read-only status command. It shows whether the loop is running, its last checkpoint or stop reason, delivery of the latest supervisor alert, and any reports waiting for review.

```powershell
node audit.mjs status
```

| To see | Where to look |
| --- | --- |
| The current round | Open the matching folder under `runs/`. Its `run.json` records the commit, phase, chat and round number. Read `work/PROGRESS.md` for the last saved result and next check. Probe scripts and results sit beside it. |
| A completed round | Look in `reports/`. Once the supervisor has handled a report, the same filename moves to `reports/finished/`. |
| What was found and fixed | Read the local `FINDINGS.md` for the reporter, affected revision, fix status and verification. Imported reviews live under `sources/`. |

The phase can stay at `reviewing` while experiments run. To ask another chat for an update, give it the path to this checkout and ask it to summarize the latest round.

## Start or stop

Run these commands from the review checkout.

| Action | Command |
| --- | --- |
| Start or continue saved work after an interruption | `node audit.mjs start` |
| Continue the saved campaign with its original single-round or repeating mode | `node audit.mjs resume` |
| Continue the same work with a new four-hour window | `node audit.mjs start --hours 4` |
| Begin a fresh campaign, keeping previous reports and findings | `node audit.mjs start --new --hours 4` |
| Review one round and stop | `node audit.mjs once` |
| Stop the current round and further rounds | `node audit.mjs stop` |
| List recorded findings and newly published ones awaiting triage | `node audit.mjs findings` |

## Why the loop stopped

- **An error.** The controller saves the reason, run ID and alert delivery receipt under `state/` and tries to notify the supervising chat. Use `status` for the local answer if the chat is asleep. A transient failure during a repeating campaign gets one retry from the same checkpoint.
- **A computer restart or abrupt exit.** Windows waits for you to restart the audit. Ask the supervisor to “resume the Array audit,” or use `start`. With no running controller, `status` labels an unfinished checkpoint `Interrupted`. The reviewer continues its saved chat, commit, probes and journal. A probe in flight when the machine stopped may need to run again. If the old deadline has passed, give a new window with `--hours` or `--until`.
- **A new chat found nothing on its first round.** The campaign stops, saves the completed report and alerts the supervisor. During a repeating campaign, a chat that finds a new defect, simplification or improvement keeps going. Its first later round with no new findings hands off to one fresh chat. This also means that an empty first round in the very first chat stops the campaign. Use `start --new` when you explicitly want to begin another campaign.

Each required coverage area needs an observed checkpoint or an applicable prior result. A missing check keeps the round open. A previously fixed bug that passes its witness at the fixing commit and fails it at a later commit reopens its original ledger entry and counts as a finding. A simplification report includes the actual deletion patch and its before-and-after controls.

To verify a defect, copy its report’s replay command and supply the checkout you want to test. Exit code `0` means its expectations held, `1` means a measured expectation failed, and `2` means the probe could not complete. The witness and its expected result stay the same when comparing revisions. [Replay and evidence guide](EVIDENCE.md)

The detailed guide covers frozen revisions, recovery, notifications, and supervisor handoff. [Full operator guide](START-HERE.md)

Released under the BSD 2-Clause license. [License text](LICENSE)
