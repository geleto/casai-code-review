# Working on Casai Code Review

This project configures the Cascada Code Review controller to assess Casai Phase 6 for correctness, simplifications and improvements. Read `START-HERE.md`, the active `REVIEW.md`, `STRATEGY.md` and `settings.json` before operating it.

Keep the controller generic unless a concrete Casai requirement needs a change. Put reusable Phase 6 instructions in `templates/` and keep the initialized local copies aligned when intentionally changing the profile. Do not copy another review project's campaigns, findings, supervisor ID, feedback preference or dependency cache blindly.

Use the Casai checkout selected in local `settings.json` as the target and `cascada-code-review` as the reference controller. Treat both as read-only during review-project setup. Reviewer experiments belong under an isolated round's `work` directory. Use the target's pinned `AGENTS.md`, roadmap, Phase 6 contracts and review process. Preserve the distinction between implemented, candidate-only and planned behavior.

Creating or configuring this project does not start a campaign. Use the existing controller when the user requests a review run. Keep notifications and external feedback disabled unless the user chooses them. Paid model/provider acceptance tests require opt-in. Do not weaken evidence validation or declare a clean pass with missing required checks.

Validate controller changes with `node --test audit.test.mjs`. Validate profile/setup changes with initialization, `status`, local-path/link checks and a representative isolated mock test when dependencies are prepared. Keep test receipts and setup limits in local `SETUP.md`, and distinguish that setup verification from a completed Phase 6 audit.
