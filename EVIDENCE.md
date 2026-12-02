# Evidence for an audit round

Work in the round's private `work` directory. The audit folder in `BRIEF.md` contains `evidence.mjs`. The background reviewer runs its probes and the controller reads the saved evidence during publication. You or the Codex agent in your chat can rerun the same command against a proposed fix, including changes in a working tree.

## Run a portable witness

From `work`, the following PowerShell commands run one witness on the isolated audited checkout and save its receipt. The optional `--case KEY` selects a case in a multi-case probe.

```powershell
$runner = '../../../evidence.mjs'
node $runner ./probe.mjs ../source --save ./base.json
```

The runner supplies an absolute checkout path in `process.argv[2]` and the optional case in `process.argv[3]`. Resolve **all tested runtime code** and repository test helpers from that argument. Keep the retained probe self-contained with Node built-ins or import helpers from the target checkout. Use the same probe file, case, Node version and expectations across comparisons. The probe runs with `--expose-gc`. The default timeout is 120 seconds. Use `--timeout SECONDS` when a longer observation is necessary. Casai uses TypeScript: register `tsx` from the tested checkout or launch its declared runner with `cwd` set to that checkout and `--conditions=casai-source`. Never resolve Casai, SDK or test helpers from the live project accidentally.

The final stdout line is JSON containing the checkout actually used and named checkpoints. Each checkpoint records its coverage area, expected and actual observation, and Boolean pass. A measured defect is a completed probe. Let failures of the harness, import or setup escape. The runner exits 0 if all checkpoints pass, 1 for a completed witness with a failing checkpoint, and 2 for an unusable run. A killed subprocess, timeout, or uncaught exception supplies no red proof. Handle an expected kernel crash at its own causal boundary and retain a healthy opposite control.

```js
import path from "node:path"
import { createRequire } from "node:module"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"

const checkout = path.resolve(process.argv[2])
const require = createRequire(path.join(checkout, "package.json"))
const loader = pathToFileURL(require.resolve("tsx/esm")).href
const program = `
  import { Config, ConfigError, Transcriber } from "casai"
  import { MockTranscriptionModelV4 } from "ai/test"
  let calls = 0
  const model = new MockTranscriptionModelV4({ doGenerate: async () => {
    calls++
    return { text: "local transcript", segments: [], language: "en", durationInSeconds: 0,
      warnings: [], response: { timestamp: new Date(0), modelId: "local-mock" } }
  } })
  const result = await Transcriber({ model })(new Uint8Array(2))
  const ordinary = result.text === "local transcript" && calls === 1
  let rejected = false
  try { Config({ streaming: true }) } catch (error) { rejected = error instanceof ConfigError }
  console.log(JSON.stringify({ checkout: process.cwd(), points: {
    "ordinary-call": { area: "native execution and tools", expected: "one completed native result",
      actual: ordinary ? "one completed native result" : JSON.stringify({ text: result.text, calls }), pass: ordinary },
    "removed-selector": { area: "public calls and configuration", expected: "rejected without another model call",
      actual: rejected && calls === 1 ? "rejected without another model call" : JSON.stringify({ rejected, calls }), pass: rejected && calls === 1 }
  } }))
`
const child = spawnSync(process.execPath, ["--expose-gc", "--import", loader,
  "--conditions=casai-source", "--input-type=module", "-"],
  { cwd: checkout, input: program, encoding: "utf8", windowsHide: true, timeout: 30000 })
if (child.error || child.status !== 0) throw child.error ?? new Error(child.stderr || child.stdout)
process.stdout.write(child.stdout)
```

The tool records Git HEAD, tracked patch digest, untracked-file status, Node version, case, probe digest, elapsed seconds and observations. Save receipts outside the tested checkout. A changed working tree is useful for repair verification. The audited baseline and any claimed previous fix require clean checkouts.

## Report structure

Use `commit`, `verdict`, `summary`, `design` (`pattern`, `candidate`, `evaluation`), `findings`, `coverage`, `checks`, `known`, `gaps`, `blockingGaps`, `questions` and `next`. The four fields `known`, `gaps`, `blockingGaps` and `questions` are lists of strings. `next` names a different falsifiable experiment. For `incomplete` the commit, verdict and concrete summary suffice. A completed report covers every configured area and has an empty `blockingGaps` list.

Set `verdict` to `findings` when the draft includes an important finding. Set it to `no-new` for **no new important findings**, including rounds with only minor findings. At publication the controller applies the same rule to new findings and proven recurrences after deduplication. A known important finding plus a new minor one yields `no-new`.

From the round’s `work` directory, run `node ../../../audit.mjs check` to validate your saved `result.json` before handing it over. From the audit folder use `node audit.mjs check RUN-ID`. This read-only command runs the same evidence and ledger checks as publication. It takes no model turn and invokes no probes.

Register retained checks once, for example (using the setup witness above):

```json
{"id":"early","probe":"probe.mjs","receipt":"base.json"}
```

Use the exact coverage keys in this round's `settings.json` and `BRIEF.md`. The Casai profile uses `public calls and configuration`, `native execution and tools`, `media fidelity and forwarding`, `streaming and resource ownership`, `Node and browser preparation`, and `types, packaging and documentation`. Each maps to a nonempty list of evidence references. The following are alternative *entries in one area's list*.

```json
[{"check":"early","point":"ordinary-call"}]
```

A fresh checkpoint must belong to that area on the audited SHA. One probe may provide distinct observations for several areas. Each failing checkpoint on the current clean source needs its defect finding. Optional blind spots belong in `gaps`. Keep at least one fresh probe on the pinned source. Avoid rerunning release-scale tests when a saved result applies.

- To cite a previously published round, use `{"run":"ROUND-ID","check":"early","point":"ordinary-call","because":"Same execution, settings and native request","inputs":["src","tests/Phase6Audio.unit.test.ts","package-lock.json"]}`. Cite its original measured check. The controller checks the published round, retained witness and receipt, revision, checkpoint, positive result, and coverage area.
- For an imported or historical result, keep the original receipt under the audit folder's `sources/`. Use `{"source":"prior-review.md","commit":"FULL_REVIEWED_SHA","excerpt":"exact passage containing the applicable measured result","because":"Explain the case, area, host outcomes, settings and why the prior observation applies","inputs":["relevant/source.js","relevant/test.js"]}`. The file must contain the original SHA and the exact excerpt. Use a different excerpt for a different obligation. When verifying a report, check that the cited result tests the claimed behavior.
- Across commits, list the complete tracked code, test/loader, contract and configuration inputs on which the cited check depends. A directory is acceptable. Git must show identical entries at both revisions. Changed or missing inputs call for a focused fresh check. On the same SHA, `inputs` may be omitted.

## Findings and regressions

Every structured finding includes `kind` (`defect`, `simplification`, or `improvement`), `importance` (`important` or `minor`), `key`, `title`, `impact`, `location`, `contract`, `cause`, `program`, `schedule`, `expected`, `actual`, `control`, `fix` and relative `probe`. Use `impact` to explain the observed consequence and why it merits that rating. Judge severity by the consequence under the target's contracts. A one-line fix can restore a critical guarantee. Rate a simplification as important when the deletion trial shows a material reduction in repeated work, duplicate decisions or maintenance risk.

Record incidental polish briefly in `summary` if useful. Focus experiments on material risks. A formal minor finding appears in the published report and needs the usual evidence. A defect of either importance adds `"replay":{"check":"early","point":"held-tail","opposite":"ambiguous-tail"}`. The first point must fail and the distinct opposite must pass. Capture another defect separately if it needs another checkpoint.

For a recurrence, retain the same key and add `"fixed":"previous-fix"` inside `replay`. Register `previous-fix` as a second check using the exact same probe and case on a clean checkout of the ledger's fixing commit. Both points must pass there. An unproved recurrence on a post-fix revision keeps the round incomplete. A pre-fix reproduction corroborates the old finding. Repeated reports for an already reopened episode corroborate it. When closing the episode, keep the fixing SHA in the last ledger column and retain the earlier report and repair history.

After you or Codex fix a reported defect, run the report’s command on the fixing checkout and append `--save` with the `repair-KEY.json` path printed in the report. `finish` checks both original expectations and the recorded fixing SHA before archiving a committed fix. A `fixed in working tree` disposition uses the same command on the tracked patch. Its receipt and patch stay with the original report.

## Deletion experiments

Use a separate Git checkout in `work` at the audited SHA. Route the callers through the proposed owner and remove the old decision, state or subscription. Keep probes, logs and receipts outside the trial checkout. Use `git add -N` on any new implementation file in the scratch checkout so its contents appear in the patch. Run the same command with the trial checkout and `--save trial.json`. The runner also saves `trial.json.patch` for a tracked change.

Classify a recommendation that relies on removing duplicate handling as `kind: "simplification"` and attach the following `experiment` to that finding. Use a single retained witness with separate positive and opposite checkpoints. All baseline checkpoints must pass and the trial must retain them with identical expectations. The trial uses the same commit, witness, case and Node version, and retains a diff with a deletion. A supported trial must pass every checkpoint. Explain which production decision disappeared, which callers now use the shared owner, and how the opposite control could disprove the claim.

```json
{"baseline":"early","trial":"without-duplicate","point":"normal-selection","opposite":"unchanged-width","removed":"The second subscription in the named reader","owner":"The source selection fact that now wakes both readers","outcome":"supports"}
```

For a refuted idea, attach the experiment to `design` with `"outcome":"refutes"`. One of the named points must fail on the scratch change; retain the observation that requires a separate path. A round can report no new important findings after rejecting a simplification this way.
