# Cascada Code Review

Cascada Code Review runs a background Codex agent that looks for important bugs and tests ways to improve or simplify your code. It reviews a copy of your Git project and leaves reports with checks you can rerun. You or another agent can verify the findings and apply fixes.

## Start using it

You’ll need Git, Node.js 24 and a signed-in Codex CLI that supports thread goals. In a local Codex chat with terminal access, paste this request with your project path.

> Clone `https://github.com/geleto/cascada-code-review` beside my project at `<project-path>`. Read `START-HERE.md` in the review folder, initialize the tool for my project, and show me its status.

For terminal setup, clone this tool beside your project and run `node audit.mjs init "../your-project"` from the clone. Setup leaves the reviewer stopped.

| What you want | Ask your Codex chat | Terminal command |
| --- | --- | --- |
| Start with a chosen effort and time window | “Use high effort for 4½ hours, then finish that round.” | `node audit.mjs start --effort high --stop-after-hours 4.5` |
| Check progress | “What is the reviewer working on?” | `node audit.mjs status` |
| Finish this round and stop | “Publish the current round’s report, then stop.” | `node audit.mjs stop` |
| Schedule a graceful stop while running | “In 4½ hours, finish the round in progress and stop.” | `node audit.mjs stop --after-hours 4.5` |
| Reload updates after this round | “Finish this round, then restart with my updated instructions.” | `node audit.mjs restart` |
| Interrupt now | “Abort the review and save my place.” | `node audit.mjs abort` |
| Resume | “Continue the saved review for two more hours.” | `node audit.mjs resume --hours 2` |
| See findings | “What has been found or fixed?” | `node audit.mjs findings` |

The default effort is `ultra`. Use `--effort` with a level your model supports. A graceful stop lets the last round publish. Use `--hours` or `--until` for a hard deadline. If Wi-Fi drops, the controller retries. After a reboot, use `resume`.

## Check progress and use the results

- `status` shows the current round, any stop reason and which reports are ready. Open that round’s `work/PROGRESS.md` for its latest check.
- `node audit.mjs incidents` lists safety stops and their feedback status. Set `autoSubmitFeedback` in `settings.json` to send one report to OpenAI per distinct cybersecurity stop. [Feedback controls](START-HERE.md#errors-and-recovery)
- Give an independent reviewer `INCOMPLETE.md` to assess the evidence a stopped round already saved. Refresh the list with `node audit.mjs incomplete`.
- Open a completed report in `reports/`. For a bug, run its replay command. For a simplification, inspect the tested patch and results.
- To delegate, ask a Codex chat to read `<review-folder>/START-HERE.md`, verify the pending reports and fix confirmed issues.
- Record decisions in `FINDINGS.md`, then use `finish` to archive the report in `reports/finished/`. [Report handling](START-HERE.md#handling-a-completed-report)

## How rounds and reviewers work

- Each new round reviews a read-only snapshot of the latest local commit.
- The reviewer checks earlier reports and reuses evidence that still applies.
- Only completed reports enter the inbox.
- The reviewer can refine its testing strategy between rounds.
- A new important finding keeps the same reviewer for another round.
- A later round with no new important findings starts a new reviewer.
- If any reviewer’s first round has no new important findings, the review stops.

## Use it for another review task

The starter profile tests asynchronous collections with ready, delayed and failed inputs. In a separate clone of this tool, run `node audit.mjs init "../target-project"`. Choose review areas in `settings.json`, describe expected behavior in `REVIEW.md`, and put suggested experiments in `STRATEGY.md`. [Starter settings](templates/settings.json) · [Review instructions](templates/REVIEW.md)

[All commands and recovery](START-HERE.md) · [Replay guide](EVIDENCE.md) · [BSD 2-Clause license](LICENSE)
