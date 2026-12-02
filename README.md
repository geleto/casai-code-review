# Casai Code Review

Review **Casai Phase 6 for correctness, simplifications and improvements** using the controller from [Cascada Code Review](https://github.com/geleto/cascada-code-review). Each round receives a frozen copy of the latest local Casai commit and produces replayable evidence. Production fixes stay with the project owner or their operator.

Initialize the reviewer with the path to your local Casai checkout. The controller defaults to `ultra` effort and a 45-minute planning allowance per round. Git tracks the reusable profile in `templates/`. Working settings, findings, snapshots and reports stay local.

## Review scope

The profile covers modifier/configuration/type/tool migration, completed and incremental audio, original-media forwarding, PCM/WAV conversion, Node `.loadsAudio`, browser preparation, stream ownership, package consumers and documentation. Every pass sweeps all six configured coverage areas and examines a concrete simplification or improvement with an opposite control.

The reviewer determines current status from the pinned roadmap and Phase 6 acceptance record. Implemented A/B and browser PCM/forwarding paths, encoded-worker candidates and planned 6D input composition are assessed according to their actual status. Missing planned features are not treated as implemented-contract defects. Later phases are outside scope except for shared Phase 6 boundaries.

Initialization copies the protocol, experiment strategy and settings into the reviewer directory. Mock providers and local receivers are the default. Paid provider tests require opt-in. [Review protocol](templates/REVIEW.md) · [Strategy](templates/STRATEGY.md) · [Settings](templates/settings.json) · [Evidence requirements](EVIDENCE.md)

## Start and inspect

Run these commands from the reviewer directory with Node.js 24, Git and a signed-in Codex CLI supporting thread goals.

| Action | Command |
| --- | --- |
| Initialize for a local Casai checkout | `node audit.mjs init <casai-checkout>` |
| Inspect the target and controller | `node audit.mjs status` |
| Recover reviewer questions without interrupting work | `node audit.mjs requests` |
| Run one review round | `node audit.mjs once` |
| Switch the current round to repeating reviews after it publishes | `node audit.mjs restart --repeat` |
| Review at high effort for 4.5 hours, then finish the round | `node audit.mjs start --effort high --stop-after-hours 4.5` |
| Finish the current round and stop | `node audit.mjs stop` |
| Interrupt and preserve the checkpoint | `node audit.mjs abort` |
| Resume for two hours | `node audit.mjs resume --hours 2` |
| Inspect findings | `node audit.mjs findings` |
| Run offline controller tests | `node --test audit.test.mjs` |

See [START-HERE.md](START-HERE.md) for all controls, recovery, report handling and dependency preparation. A plain start has a 16-hour hard deadline; specify a window when appropriate. Notifications have no receiving chat until `supervisor` is configured. Automatic feedback submission defaults to disabled.

`status` shows recorded questions and rejected interactive requests. Phase 6 browser checks use the standalone Playwright development Chromium. See the connected-probe command in [START-HERE.md](START-HERE.md).

## How rounds and reviewers work

- Each new round pins the latest committed local `HEAD`; uncommitted changes are excluded.
- The reviewer checks prior reports and reuses evidence whose inputs still apply.
- An important new finding keeps the same reviewer for another round.
- A later fully covered round without an important new finding starts a fresh reviewer.
- A reviewer's first fully covered round without an important new finding stops the campaign.
- Only validated completed reports enter `reports/`. Interrupted work remains in `runs/`.

Record confirmed decisions and fixes in the local `FINDINGS.md`, then archive handled reports with `finish`. Keep the original reporters and replay the same witness against a proposed fix. Simplification reports include a private deletion patch and baseline/trial receipts. [Findings template](templates/FINDINGS.md)

## Reuse the profile

Run `node audit.mjs init <casai-checkout>` in a separate clone for each independent campaign. Initialization creates the local settings and instructions. Use `start` when you are ready to review.

[Profile settings](templates/settings.json) · [Review protocol](templates/REVIEW.md) · [Tactics](templates/STRATEGY.md) · [BSD 2-Clause license](LICENSE)
