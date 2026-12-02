# Review operator guide

This reviewer checks **Casai Phase 6 for correctness, simplifications and improvements**. Run `node audit.mjs init <casai-checkout>` to select the local Casai repository. Read the generated `REVIEW.md`, `STRATEGY.md` and `settings.json` for scope. Their reusable defaults are in `templates/`. Treat planned 6D work and encoded-worker release gates according to the pinned Casai records. Record setup verification and environment limits in the local `SETUP.md`. Use `start` when ready.

The controller copies installed dependencies only when its lockfile inventory check passes, and caches them privately at `dependencies/<lock-hash>/node_modules`. Keeping that directory name preserves Node's transitive package resolution. It does not install packages automatically. If `BRIEF.md` reports unavailable dependencies, prepare a matching isolated installation or record the required check as incomplete; do not fall back to mutable live dependencies. Casai's optional native/decoder candidates require their own documented setup and version evidence. Keep `.env` files and credentials out of review snapshots.

You control the audit through any local Codex chat with access to this checkout. Ask it to start, check, stop or resume the background reviewer. When a report arrives, you can verify and fix the issue yourself, ask the agent in your chat to do both, or divide those steps between you.

The reviewer looks for bugs, simplifications and improvements. Each completed report traces a design question through real code, including rounds that find no behavioral defect. An actionable simplification gets its own ledger entry. The controller requests the chosen reasoning effort on the thread and turn, verifies the level Codex confirms, and records it in the report.

## Check progress or a report

Run `node audit.mjs status` from this checkout. It shows whether the controller is running, the commit a new round would receive, the last controller record and pending report filenames. Open a report under `reports/` to see its frozen SHA, reviewer thread, coverage, commands, findings, controls, limits, next experiment and saved probes. `reports/finished/` holds reports you or Codex have handled. Read `state/<filename>.disposition.json` for the recorded decision. The same filename survives archiving.

`status` also shows the latest five recorded input requests. Run `node audit.mjs requests [RUN-ID]` to recover questions from the saved reviewer thread, including a round launched by an older controller, and show all local request records. The refresh only reads thread history; it does not resume the thread, start a model turn or interrupt its writer. Records live in `runs/<id>/requests/`. They are history, not a list of unanswered questions: the protocol does not supply answer state. Permission requests rejected before this recording support was installed cannot be reconstructed by this command.

The background controller records reviewer questions and rejects server requests that require interactive approval. For Phase 6 browser checks, run the standalone Playwright development Chromium. From a round's `work` directory, run `node ../../../dev-browser.mjs ./browser-probe.mjs ../source --case connected --save ./browser.json` for a connected witness. The launcher loads Playwright from this review installation or the sibling Cascada development installation, opens the witness's fresh loopback address in a disposable browser profile, and closes the browser after the evidence runner finishes. The default executable is Playwright's managed Chromium. `CASAI_REVIEW_CHROMIUM` selects another development Chromium build.

A running controller loads code changes on its next launch. `requests` and `status` work immediately from disk.

For findings, attribution and fixes, read the local `FINDINGS.md` or run `node audit.mjs findings`. The command also shows newly published Codex keys awaiting triage. Imported source reports live under `sources/`.

Give your Codex chat the path to this guide and ask it to summarize pending findings and completed fixes. Include a filename to ask about one report. If a round has stopped partway, read `runs/<id>/run.json` and `runs/<id>/work` for the reason and draft. Completed reports are published under `reports/`.

## Run and stop controls

Run these commands from the review folder. After a reboot, use `resume` to continue from the saved checkpoint.

| Action | Command |
| --- | --- |
| Show status | `node audit.mjs status` |
| Refresh saved questions and read request history | `node audit.mjs requests [RUN-ID]` |
| List cross-agent findings and fixes | `node audit.mjs findings` |
| Read safety incidents grouped for feedback | `node audit.mjs incidents` |
| List saved observations from interrupted rounds | `node audit.mjs incomplete` |
| Preview the feedback text for a case | `node audit.mjs incidents preview CASE-ID` |
| Submit one case to OpenAI through Codex | `node audit.mjs incidents send CASE-ID` |
| Record feedback you sent separately | `node audit.mjs incidents sent CASE-ID` |
| Start or continue under the saved deadline | `node audit.mjs start` |
| Resume in the saved single-round or repeating mode | `node audit.mjs resume` |
| Continue saved work with a new window | `node audit.mjs start --hours 4` |
| Explicitly start a new campaign with a new reviewer | `node audit.mjs start --new --hours 4` |
| Start with high effort and finish the round in progress after 4½ hours | `node audit.mjs start --effort high --stop-after-hours 4.5` |
| End at a specific quota reset | `node audit.mjs start --until <ISO-timestamp-with-timezone>` |
| Do one round and stop | `node audit.mjs once` |
| Switch a running single round to the usual repeating reviews after publication | `node audit.mjs restart --repeat` |
| Finish the current round, publish its report and stop | `node audit.mjs stop` |
| Set a graceful stop for 4½ hours from now | `node audit.mjs stop --after-hours 4.5` |
| Publish this round and reload the controller and instructions | `node audit.mjs restart` |
| Interrupt immediately and keep the checkpoint | `node audit.mjs abort` |
| Archive an adjudicated report | `node audit.mjs finish <filename.md> "<disposition and relevant commit or check>"` |

A new campaign defaults to a 16-hour hard deadline. Choose one time window. `--hours` and `--until` interrupt at the deadline. `--stop-after-hours` accepts positive decimal hours. At that time the controller finishes the admitted round, including reconnecting and publishing its report. Changing a running campaign with `stop --after-hours` replaces its previous window. `status` shows the cutoff. To continue beyond a cutoff already reached, supply a new window on `resume`.

Set the default effort in `settings.json` or use `--effort LEVEL` on `start`, `once`, `resume` or `restart`. The starter profile uses `ultra`. An explicit level carries forward in the campaign. A round with an established reviewer keeps its effort through recovery.

`stop` and `restart` return as soon as the request is recorded. A restart waits for publication, loads the controller and settings from disk, and continues with the latest instructions and target commit. Plain `restart` authorizes another round even after a clean first pass. Use `restart --repeat` to switch a single-round run to the regular campaign rules. Important findings continue with the same reviewer. A later clean round starts a fresh reviewer, and a clean first round ends the campaign. The existing time window still applies. A subsequent `stop` or `abort` cancels the restart. If the laptop restarts during the handoff, use `resume`.

A reviewer already running when you install these controls can finish its round and reload through `restart`. Its original hard deadline applies until that handoff.

## Errors and recovery

Open `INCIDENTS.md` to see each flagged activity, its occurrences and its feedback status. In the local `settings.json`, set `autoSubmitFeedback` to `true` to report distinct terminal cybersecurity stops through your signed-in Codex account. New installations default to `false`. Reports include your project description, the current check, available checkpoint counts, revision, model, timestamps and thread/turn IDs. Use shareable wording for the project description and check. Logs and attachments are disabled. [Codex feedback API](https://learn.chatgpt.com/docs/app-server)

Repeat occurrences stay on the same case. If the activity is unclear, the controller leaves it for local review. If delivery loses its acknowledgment, the case shows **Upload awaiting confirmation** and repeat submissions are suppressed. A connection failure before dispatch leaves the case available for `incidents send CASE-ID`.

If Codex explicitly announces a retry for a cybersecurity warning, the controller checks the same turn’s server status once per round and follows it if it is still running or has completed. A final safety decision, a repeated warning, or an inconclusive check stops the controller with its checkpoint and the original message. The owner decides when to resume.

Give a second reviewer the local `INCOMPLETE.md`. It links saved checks from rounds interrupted by a safety stop to their pinned revisions. Ask for an independent assessment of the recorded observations. You can add context in `runs/<id>/EVIDENCE-NOTE.md` and keep responses in `runs/<id>/ASSESSMENT.md`. Refresh the index with `node audit.mjs incomplete`. A round that later publishes appears under completed work. To begin a separate investigation, choose a different question in `STRATEGY.md` and use `start --new` with the desired deadline.

`status` checks the controller's live lock and its durable record in `state/controller.json`. An operational failure shows **Stopped on error** with its reason. A missing process whose last recorded phase was active shows **Interrupted**. The controller tries to notify the configured chat on a terminal error and when a reviewer completes its first round with no new important findings. `state/last-alert.json` records the reason, run ID, time and queue receipt. A hard shutdown can occur before an alert is sent. The status command still detects the interrupted checkpoint after reboot.

If the laptop loses coverage, leave the controller running. Codex first tries to reconnect its stream. If the controller needs to reconnect, `status` shows **Waiting to reconnect**, the last error, the next attempt and the current time window. It retries after 5 seconds and doubles the interval up to one minute, in both repeating and single-round reviews. An abort or an expired hard deadline ends the wait. The signed-in account, quota and reasoning-effort checks still apply.

On reconnection the controller reopens the saved thread, commit and work folder. It rejoins a live turn, checks a completed turn’s report, or continues an interrupted turn from the progress notes. If the computer slept past the deadline or restarted, use `node audit.mjs resume --hours 2` to give the saved work another two hours. Local reports and status remain available if a chat notification fails.

Use ordinary `start` to continue an unfinished round in its existing directory. An interrupted `once` run still ends after that round. Read `work/PROGRESS.md`, the decisive probe receipts and the saved turn before repeating work. The controller reopens the reviewer's saved thread. If Codex reports that the thread is missing, a new reviewer continues the same files and pinned revision. That counts as its first round. Authentication, quota and effort errors surface to the owner. A validated report can finish publication after a reboot, and an already published or archived report keeps its original identity. An experiment interrupted before saving its receipt may need repeating.

If the interruption fell between rounds, the last completed report determines which reviewer receives the next one. A completed first round with no new important findings ends the campaign. A later explicit `start --new` begins on the latest commit while retaining the ledger and inbox used for deduplication.

## What each round receives

1. Every **new round** pins the latest local `HEAD` of the configured repository in `runs/<id>/source`. This applies to every round by the same reviewer. Resuming an **interrupted round** uses its original commit and evidence.
2. `runs/<id>/work/BRIEF.md` points to pending reports, dispositions, known mechanisms, recent experiments and a rotating question. Each round has a native review goal, the local `REVIEW.md` protocol and active tactics from `STRATEGY.md`. In a repeating campaign the same reviewer continues when the published report contains a new important finding. A later round with no new important findings starts a new reviewer. A first round with no new important findings stops the campaign, including a first round containing minor findings. [Round lifecycle](README.md#how-rounds-and-reviewers-work)
3. Only a completed turn with a validated report and a clean pinned checkout can publish. Each required coverage area links to an observation, including at least one fresh checkpoint. Earlier results can cover other areas when their recorded dependencies still match. The controller checks known keys immediately before publication and moves the report into `reports/` in one rename. A proven recurrence reopens the original key. Its importance determines whether it qualifies for continuation. Incomplete runs remain in `runs/`. [Evidence requirements and replay command](EVIDENCE.md)
4. When a reviewer learns a cheaper or more discriminating way to test, it can write `NEXT-STRATEGY.md`. The controller installs that playbook after a completed round. Copies of the incoming and proposed tactics stay with the run. A concurrent human edit takes precedence. You retain control of the review protocol, controller and project fixes.
5. Short fresh probes get priority. Reviewers record elapsed times and reuse coverage receipts whose code and contracts still apply. The default planning allowance is 45 minutes per round. You can run release-scale tests and maintain the local ledger yourself or delegate that work to your Codex chat.

## Handling a completed report

Open `reports/` yourself or ask any local Codex chat to check it. For automatic alerts, set `supervisor` in `settings.json` to the receiving chat’s thread ID before the next campaign or graceful restart. The configured CLI must list `--resume` in `queue --help`.

Start the local daemon with `codex app-server daemon start`. On Windows with an npm installation, use `codex.cmd` for this command if the VS Code executable reports an incomplete package. After a reboot, run the start command again when resuming reviews. `codex app-server daemon version` checks whether the daemon is running.

`state/notification.json` records the last inbox alert. A missing-daemon warning means the message is already queued. Open the receiving chat to pick it up. An open client can consume its own queue while it holds the thread. [Codex queue reference](https://developers.openai.com/codex/cli/reference#codex-queue)

On receipt of a completed external review, save its original under `sources/` and add the claims to `FINDINGS.md` as reported. For every finding, preserve the original reporter and ID, revision, reproducer and first divergence. Record additional independent sources on the same row. Whether you handle the report personally or delegate it to Codex, verify each finding against the pinned evidence and current code, run the relevant checks after a fix, and record the outcome. Use `fixed in working tree` until a fixing commit is identified and checked. Keep unresolved language decisions open for discussion. For Codex reports, `finish` requires a resolved ledger entry for every published mechanism key, including a minor finding if it was formally reported. A report without new keys can be archived once its coverage and blind spots have been read.

Every confirmed defect has a checkout-based replay command. Run it on the faulty and fixing revisions and record both outcomes in the ledger. The last table column holds the full most recent fixing SHA. When an old bug recurs, publication marks its existing row `reopened` and adds the report link. Preserve earlier fixes and reporters when recording a subsequent fix. For a simplification, read the saved deletion patch and both receipts to see exactly which control would require the old path.

Run `node --test audit.test.mjs` here for the offline control tests. They use disposable Git repositories, mock messages and temporary inboxes. The first explicitly authorized live round checks sign-in, sandbox access, native goal continuation and, if you configured alerts, delivery to your chat.

## Reusing the controller

For another project, use another checkout of the controller and run `node audit.mjs init <target-checkout>` there. Set the project name, coverage areas and rotating questions in the local `settings.json`. The optional `projectContext` opens each new round's request with a short description of the project and purpose. Resumed rounds keep their original wording. Choose a chat to receive alerts if you want them. Tailor `REVIEW.md` and `STRATEGY.md` to the target's contracts. Each checkout has its own stop control, inbox and history. [Starter review protocol](templates/REVIEW.md) · [Starter tactics](templates/STRATEGY.md)
