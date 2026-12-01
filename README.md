# Cascada Code Review

Use Cascada Code Review from a local Codex chat to start a background **reviewer**. It looks for important bugs, improvements and simplifications on a private snapshot of your project's latest local commit. It writes reports and runnable checks to your local review folder. From your chat you can check progress, stop the reviewer, or resume it later.

**Any Codex chat can be the supervisor.** The supervisor is the chat you ask to read the reports and verify the findings. It needs access to the review folder. If you ask it to fix an issue, it also needs write access to the project being reviewed. The saved reports and findings ledger let you hand that role to another chat later.

## Your first review from a Codex chat

You'll need Git, Node.js 24, and a signed-in Codex CLI whose app server supports thread goals and `ultra` reasoning. Open a Codex chat with terminal access on your computer. Replace `<project-path>` with the path to the local Git checkout you want reviewed, then paste this request.

> Clone `https://github.com/geleto/cascada-code-review` next to my project at `<project-path>`. Read `START-HERE.md` in the review folder, initialize the tool for my project, and show me its status.

Setup leaves the reviewer stopped. The starter profile focuses on asynchronous collections. For a different project, tailor the review instructions before starting. [Use it for another review task](#use-it-for-another-review-task)

| What to say in chat | What the chat runs from the review folder |
| --- | --- |
| “Start reviewing my project for up to two hours.” | `node audit.mjs start --hours 2` |
| “Is the review running? What has it found so far?” | `node audit.mjs status`, then read the current progress note and any completed reports. |
| “Stop the review and save my place.” | `node audit.mjs stop` |
| “Resume the saved review for up to two more hours.” | `node audit.mjs resume --hours 2` |

When you're ready to act on the findings, you can give the same chat or a new one this request. Replace `<review-folder>` with the path to your `cascada-code-review` checkout.

> Read `<review-folder>/START-HERE.md` and the pending reports. Verify each finding against my project, fix the issues with clear solutions, and bring any design decisions to me. Record the outcomes and archive each report when handled.

If your Codex CLI supports queue notifications, you can receive automatic alerts in a particular chat by putting its thread ID in the local `supervisor` setting before starting the review. Any chat with access to the review folder can check the inbox manually.

## How rounds and reviewers work

A **campaign** is the review you start. A **round** is one pass by one reviewer over a single commit. At the start of each new round, the controller takes the latest local `HEAD`. The reviewer reads pending and previous reports, investigates the required coverage areas, and saves its evidence. The round finishes when the reviewer completes its turn and the controller validates and publishes the report. An interrupted round resumes from its saved commit and progress.

The controller checks for duplicate findings before deciding what happens next in a repeating campaign.

| Result of the completed round | What happens next |
| --- | --- |
| At least one **new important finding**, including a verified important regression | The same reviewer takes another round in its existing thread. |
| **No new important findings** after an earlier important finding by this reviewer | The controller starts one new reviewer in a separate Codex thread. It can read the saved evidence and choose a different line of investigation. |
| **No new important findings in the reviewer's first round** | The campaign stops. This applies to the initial reviewer and every replacement. |

For example, reviewer A finds a bug in round one and only a wording nit in round two. Reviewer B then takes its first round and finds only another nit. The campaign ends after those three rounds. `once` ends after one completed round. An explicit stop or deadline can interrupt a round earlier.

**Importance depends on the demonstrated consequence.** A wrong result, a reader that stays blocked after its inputs are ready, or a measured work-bound violation can each justify another round. So can a tested simplification that removes a recurring source of errors. Cosmetic wording and a tiny cleanup with no material effect can be noted briefly in the current report. Any number of minor findings still counts as **no new important findings** for deciding whether to continue.

## Use it for another review task

The supplied profile reviews asynchronous collection code. It runs the same operations with inputs ready, delayed or failed, then compares results, side effects, progress, memory ownership and work. It also tries proposed simplifications in a scratch copy. The controller handles snapshots, evidence, repeat findings and reviewer handoffs independently of that profile.

1. **Give the task its own review checkout.** Clone this tool into a separate folder and run `node audit.mjs init "../target-project"` there. Each checkout has its own inbox, findings ledger and stop control.
2. **Choose what each round must cover.** In `settings.json`, set `name` and `coverage`. Put questions under `lenses` to rotate the starting point between rounds. The report needs evidence for every required area. [Starter settings](templates/settings.json)
3. **Define what matters for this task.** In the local `REVIEW.md`, name the contracts to check and give examples of important and minor findings. Put practical probes in `STRATEGY.md` and any already-known findings in `FINDINGS.md`. A portable Node witness can invoke the target project's own commands or tests. [Starter review instructions](templates/REVIEW.md) · [Evidence format](EVIDENCE.md)

For example, to review a command-line tool, choose areas such as argument precedence, exit status and files written. Run the same command with a flag that conflicts with a config file. Writing to the wrong destination is important. A punctuation inconsistency in the help text can go in the round summary.

## Terminal setup and settings

You can also set up the tool directly. From the directory containing the project you want reviewed, run the following commands, substituting its folder name for `project-to-review`.

```powershell
git clone https://github.com/geleto/cascada-code-review.git
cd cascada-code-review
node audit.mjs init "../project-to-review"
node audit.mjs status
```

Edit `settings.json` to set the project name, Codex executable and coverage areas. The review instructions live in `REVIEW.md` and `STRATEGY.md`. Initialization preserves existing settings and audit history.

Git tracks the controller, tests, guides and starter templates. Each checkout keeps its live settings, tailored prompts, ledger, source snapshots, reports, evidence and logs private by default. The offline controller tests run with `node --test audit.test.mjs`.

## Check progress

The read-only status command shows whether the loop is running, its last checkpoint or stop reason, the latest supervisor alert, and any reports waiting for review.

| To see | Where to look |
| --- | --- |
| The current round | Open the matching folder under `runs/`. Its `run.json` records the commit, phase, chat and round number. Read `work/PROGRESS.md` for the last saved result and next check. Probe scripts and results sit beside it. |
| A completed round | Look in `reports/`. Once the supervisor has handled a report, the same filename moves to `reports/finished/`. |
| What was found and fixed | Read the local `FINDINGS.md` for the reporter, affected revision, fix status and verification. Imported reviews live under `sources/`. |

The phase can stay at `reviewing` while experiments run. The progress note in `runs/<id>/work/PROGRESS.md` records the last completed check.

## Other commands

Run these commands from the review checkout.

| Action | Command |
| --- | --- |
| Continue saved work with its existing deadline | `node audit.mjs resume` |
| Begin a fresh campaign, keeping previous reports and findings | `node audit.mjs start --new --hours 4` |
| Review one round and stop | `node audit.mjs once` |
| List recorded findings and newly published ones awaiting triage | `node audit.mjs findings` |

## Errors and restarts

- **An error.** The controller saves the reason, run ID and alert delivery receipt under `state/` and tries to notify the supervising chat. Use `status` for the local answer if the chat is asleep. A transient failure during a repeating campaign gets one retry from the same checkpoint.
- **A computer restart or abrupt exit.** Windows waits for you to restart the audit. Ask the supervisor to “resume the Array audit,” or use `start`. With no running controller, `status` labels an unfinished checkpoint `Interrupted`. The reviewer continues its saved chat, commit, probes and journal. A probe in flight when the machine stopped may need to run again. If the old deadline has passed, give a new window with `--hours` or `--until`.

Each required coverage area needs an observed checkpoint or an applicable prior result. A missing check keeps the round incomplete. A previously fixed bug that passes its witness at the fixing commit and fails it at a later commit reopens its original ledger entry. A simplification report includes the actual deletion patch and its before-and-after controls.

To verify a defect, copy its report’s replay command and supply the checkout you want to test. Exit code `0` means its expectations held, `1` means a measured expectation failed, and `2` means the probe could not complete. The witness and its expected result stay the same when comparing revisions. [Replay and evidence guide](EVIDENCE.md)

The detailed guide covers frozen revisions, recovery, notifications, and supervisor handoff. [Full operator guide](START-HERE.md)

Released under the BSD 2-Clause license. [License text](LICENSE)
