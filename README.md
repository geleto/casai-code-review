# Cascada Code Review

## How rounds and reviewers work

- A background Codex agent looks for important bugs and tests ways to improve or simplify your code.
- Each round reviews a read-only copy of the latest local Git commit.
- The reviewer checks pending and past reports to avoid repeating known findings.
- Completed reports go in `reports/` with checks you can rerun.
- The reviewer can refine its testing strategy for later rounds.
- A new important finding keeps the same reviewer for another round.
- A later round with no new important findings starts a new reviewer.
- If any reviewer’s first round has no new important findings, the review stops.

## Your first review from a Codex chat

1. Use Git, Node.js 24 and a signed-in Codex CLI that supports thread goals and `ultra` reasoning.
2. Open a local Codex chat with terminal access and paste this request with your project path.

> Clone `https://github.com/geleto/cascada-code-review` next to my project at `<project-path>`. Read `START-HERE.md` in the review folder, initialize the tool for my project, and show me its status.

| Ask your chat | Command it runs in the review folder |
| --- | --- |
| “Start a two-hour review.” | `node audit.mjs start --hours 2` |
| “Show review status.” | `node audit.mjs status` |
| “Stop the review and save my place.” | `node audit.mjs stop` |
| “Resume for two more hours.” | `node audit.mjs resume --hours 2` |

## Check progress

- `runs/<id>/work/PROGRESS.md` shows the current round’s last result and next check.
- You or another agent can verify findings, apply fixes and archive handled reports in `reports/finished/`. [Report handling](START-HERE.md#handling-a-completed-report)
- `FINDINGS.md` tracks reported issues and fixes across reviewers.
- `status` shows why the review stopped. After a restart, `resume` continues from the saved checkpoint. [Recovery](START-HERE.md#errors-and-recovery)
- For optional alerts, set `supervisor` in `settings.json` to the receiving chat’s thread ID.

## Use it for another review task

- The starter profile tests asynchronous collections with ready, delayed and failed inputs.
- For another project, run `node audit.mjs init "../target-project"` in a separate clone of this tool.
- Choose review areas and rotating questions in `settings.json`. [Starter settings](templates/settings.json)
- Describe expected behavior in `REVIEW.md` and experiments in `STRATEGY.md`. [Review instructions](templates/REVIEW.md) · [Testing strategy](templates/STRATEGY.md)

## Terminal setup and settings

From the directory containing your project, substitute its folder name for `project-to-review`.

```powershell
git clone https://github.com/geleto/cascada-code-review.git
cd cascada-code-review
node audit.mjs init "../project-to-review"
node audit.mjs status
```

Local settings, reports and review history stay out of Git by default.

[All commands](START-HERE.md#run-and-stop-controls) · [How to replay a check](EVIDENCE.md) · [BSD 2-Clause license](LICENSE)
