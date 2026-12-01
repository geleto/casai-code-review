# Review operator guide

Any Codex chat can read this file to answer questions about the audit. Opening this folder and asking for status are read-only. The release owner decides when a campaign starts or stops.

The reviewer looks for bugs, simplifications and improvements. Each completed report traces a design question through real code, including rounds that find no behavioral defect. An actionable simplification gets its own ledger entry. Every review requests `ultra` reasoning at thread creation and on its first turn, which sets the effort for subsequent turns. The controller records the model and effort and stops the campaign if the thread configuration does not confirm the requested effort.

## Check progress or a report

Run `node audit.mjs status` from this checkout. It shows whether the controller is running, the commit a new round would receive, the last controller record and pending report filenames. Open a report under `reports/` to see its frozen SHA, reviewer thread, coverage, commands, findings, controls, limits, next experiment and saved probes. `reports/finished/` holds adjudicated reports. Read `state/<filename>.disposition.json` for the supervisor’s decision. The same filename survives archiving.

For findings, attribution and fixes, read the local `FINDINGS.md` or run `node audit.mjs findings`. The command also shows newly published Codex keys awaiting triage. Imported source reports live under `sources/`.

Give a supervising chat the path to this guide and ask it to summarize pending findings and completed fixes. Include a filename to ask about one report. If a round has stopped partway, read `runs/<id>/run.json` and `runs/<id>/work` for the reason and draft. Completed reports are published under `reports/`.

## Run and stop controls

The controller starts only on explicit instruction. There is no login task, timer or reboot restart. From this folder the Windows commands are:

| Action | Command |
| --- | --- |
| Show status | `node audit.mjs status` |
| List cross-agent findings and fixes | `node audit.mjs findings` |
| Start or continue under the saved deadline | `node audit.mjs start` |
| Resume in the saved single-round or repeating mode | `node audit.mjs resume` |
| Continue saved work with a new window | `node audit.mjs start --hours 4` |
| Explicitly start a new campaign with a new reviewer | `node audit.mjs start --new --hours 4` |
| End at a specific quota reset | `node audit.mjs start --until <ISO-timestamp-with-timezone>` |
| Do one round and stop | `node audit.mjs once` |
| Stop the active round and all restarts | `node audit.mjs stop` |
| Archive an adjudicated report | `node audit.mjs finish <filename.md> "<disposition and relevant commit or check>"` |

Plain-language instructions such as “resume the Array audit”, “start a new Array audit for four hours” and “stop the Array audit” work when you include this file. The first launch and an explicit `--new` campaign default to 16 hours. A resumed campaign keeps its recorded deadline unless the owner supplies a new window. Use `--until` with a timezone near a quota reset. A stop request interrupts the active reviewer and preserves saved work. One controller holds the local lock.

## Errors and recovery

`status` checks the controller's live lock and its durable record in `state/controller.json`. An operational failure shows **Stopped on error** with its reason. A missing process whose last recorded phase was active shows **Interrupted**. The controller attempts to alert the supervisor on a terminal error and when a reviewer completes its first round with no new important findings. `state/last-alert.json` records the reason, run ID, time and queue receipt. A hard shutdown can occur before an alert is sent. The status command still detects the interrupted checkpoint after reboot.

Use ordinary `start` to continue an unfinished round in its existing directory. An interrupted `once` run still ends after that round. Read `work/PROGRESS.md`, the decisive probe receipts and the saved turn before repeating work. The controller reopens the reviewer's saved thread. If Codex reports that the thread is missing, a new reviewer continues the same files and pinned revision. That counts as its first round. Authentication, quota and effort errors surface to the owner. A validated report can finish publication after a reboot, and an already published or archived report keeps its original identity. An experiment interrupted before saving its receipt may need repeating.

If the interruption fell between rounds, the last completed report determines which reviewer receives the next one. A completed first round with no new important findings ends the campaign. A later explicit `start --new` begins on the latest commit while retaining the ledger and inbox used for deduplication.

## What each round receives

1. Every **new round** pins the latest local `HEAD` of the configured repository in `runs/<id>/source`. This applies to every round by the same reviewer. Resuming an **interrupted round** uses its original commit and evidence.
2. `runs/<id>/work/BRIEF.md` points to pending reports, dispositions, known mechanisms, recent experiments and a rotating question. Each round has a native review goal, the local `REVIEW.md` protocol and active tactics from `STRATEGY.md`. In a repeating campaign the same reviewer continues when the published report contains a new important finding. A later round with no new important findings starts a new reviewer. A first round with no new important findings stops the campaign, including a first round containing minor findings. [Round lifecycle](README.md#how-rounds-and-reviewers-work)
3. Only a completed turn with a validated report and a clean pinned checkout can publish. Each required coverage area links to an observation, including at least one fresh checkpoint. Earlier results can cover other areas when their recorded dependencies still match. The controller checks known keys immediately before publication and moves the report into `reports/` in one rename. A proven recurrence reopens the original key. Its importance determines whether it qualifies for continuation. Incomplete runs remain in `runs/`. [Evidence requirements and replay command](EVIDENCE.md)
4. When a reviewer learns a cheaper or more discriminating way to test, it can write `NEXT-STRATEGY.md`. The controller installs that playbook after a completed round. Copies of the incoming and proposed tactics stay with the run. A concurrent human edit takes precedence. The fixed protocol, controller and supervisor responsibilities stay under operator control.
5. Short fresh probes get priority. Reviewers record elapsed times and reuse coverage receipts whose code and contracts still apply. The default planning allowance is 45 minutes per round. The operator's deadline applies even mid-round. The supervisor owns release-scale testing and maintains the local ledger.

## Supervisor handoff

On publication the controller tries to queue a message to the owning chat using the configured local Codex CLI and requests a wake-up. The inbox itself is the handoff. `state/notification.json` records whether queueing succeeded, warned or failed. A successful queue cannot prove that an idle chat resumed. If needed, tell this chat or a replacement supervisor to “check the Array audit inbox.” A new supervisor can explicitly update the thread ID in `settings.json` for the next campaign. Read-only inquiries should leave routing alone.

On receipt of a completed external review, save its original under `sources/` and add the claims to `FINDINGS.md` as reported. For every finding, preserve the original reporter and ID, revision, reproducer and first divergence. Record additional independent sources on the same row. Verify against the pinned evidence and current code. The supervisor fixes clear defects, runs the relevant checks and records the outcome. Use `fixed in working tree` until a fixing commit is identified and checked. Put genuine language decisions to the user and keep them open. For Codex reports, `finish` requires a resolved ledger entry for every published mechanism key, including a minor finding if it was formally reported. A report without new keys can be archived once its coverage and blind spots have been read.

Every confirmed defect has a checkout-based replay command. Run it on the faulty and fixing revisions and record both outcomes in the ledger. The last table column holds the full most recent fixing SHA. When an old bug recurs, publication marks its existing row `reopened` and adds the report link. Preserve earlier fixes and reporters when recording a subsequent fix. For a simplification, read the saved deletion patch and both receipts to see exactly which control would require the old path.

Run `node --test audit.test.mjs` here for the offline control tests. They use disposable Git repositories, mock messages and temporary inboxes. The first explicitly authorized live round is the integration check for sign-in, sandbox access, native goal continuation and delivery to the supervisor.

## Reusing the controller

For another project, use another checkout of the controller and run `node audit.mjs init <target-checkout>` there. Set the name, supervisor, coverage areas and rotating questions in the local `settings.json`. Tailor `REVIEW.md` and `STRATEGY.md` to the target's contracts. Each checkout has its own stop control, inbox and history. [Starter review protocol](templates/REVIEW.md) · [Starter tactics](templates/STRATEGY.md)
