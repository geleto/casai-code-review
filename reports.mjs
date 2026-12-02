import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"
import { atomic, digest, evidence, git, loadCheck, maybe, named, read, readJson, rename, requireClean, sameWitness, save, textField as string, unchangedInputs } from "./evidence.mjs"

// Fetch exactly the commit read at the beginning of THIS run. Dirty source
// files and a concurrent later commit cannot enter this review.
export function freeze(repo, source, sha = git(repo, "rev-parse", "--verify", "HEAD^{commit}")) {
    fs.mkdirSync(source, { recursive: true })
    git(source, "init", "--quiet")
    git(source, "fetch", "--quiet", "--depth=1", "--no-tags", pathToFileURL(repo).href, sha)
    git(source, "checkout", "--quiet", "--detach", sha)
    checkSource(source, sha)
    return sha
}
export function checkSource(source, sha) {
    if (git(source, "rev-parse", "HEAD") !== sha || git(source, "status", "--porcelain", "--untracked-files=all"))
        throw new Error("Private checkout differs from the pinned commit")
}

// Reuse an offline copy of the installed test dependencies, keyed by the
// committed lockfile. No round installs packages or links to the live repo.
export function dependencies(home, repo, source) {
    const lock = maybe(path.join(source, "package-lock.json"))
    if (!lock) return "No committed package-lock.json"
    // Keep the real directory named node_modules: Node resolves transitive
    // imports from real paths after following the checkout's junction.
    const id = digest(lock), cache = path.join(home, "dependencies", id, "node_modules")
    if (!fs.existsSync(cache)) {
        const live = path.join(repo, "node_modules"), installed = maybe(path.join(live, ".package-lock.json"))
        if (maybe(path.join(repo, "package-lock.json"))?.replaceAll("\r\n", "\n") !== lock.replaceAll("\r\n", "\n") || !installed)
            return "Installed dependencies do not match this checkout. Use standalone Node probes."
        const packages = JSON.parse(lock).packages ?? {}, actual = JSON.parse(installed).packages ?? {}
        if (!Object.keys(actual).length || Object.entries(actual).some(([k, v]) => !packages[k] || v.link ||
            packages[k].version !== v.version || packages[k].integrity !== v.integrity))
            return "Installed dependency inventory differs from this checkout. Use standalone Node probes."
        const temp = cache + "." + randomUUID()
        fs.mkdirSync(path.dirname(cache), { recursive: true })
        fs.cpSync(live, temp, { recursive: true, verbatimSymlinks: true })
        fs.renameSync(temp, cache)
    }
    const modules = path.join(source, "node_modules")
    if (!fs.existsSync(modules)) fs.symlinkSync(cache, modules, process.platform === "win32" ? "junction" : "dir")
    return "Private test dependencies for " + id.slice(0, 12)
}

export function reportFiles(home, finished = false) {
    const dir = path.join(home, "reports", finished ? "finished" : "")
    return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith(".md"))
        .map(e => path.join(dir, e.name)).sort()
}
function header(body) {
    const match = body.match(/^<!-- codex-review (.+) -->$/m)
    return match ? JSON.parse(match[1]) : { keys: [], summary: "Read this report for its findings" }
}
export function publishedReport(home, id) {
    for (const dir of ["reports", "reports/finished"]) {
        const file = path.join(home, dir, id + ".md"), body = maybe(file)
        if (body !== undefined) {
            const info = header(body)
            if (info.id !== id || !["findings", "no-new"].includes(info.verdict)) throw new Error("Invalid published report " + file)
            return { ...info, file }
        }
    }
}
export function ledger(home) {
    const rows = new Map()
    for (const line of read(path.join(home, "FINDINGS.md")).split(/\r?\n/)) {
        const match = line.match(/^\| \`([a-z0-9-]+)\` \| ([^|]+) \|/)
        if (match) {
            if (rows.has(match[1])) throw new Error("Repeated ledger key " + match[1])
            const fixed = line.match(/\|\s*\x60?([0-9a-f]{40}|[0-9a-f]{64})\x60?\s*\|\s*$/)
            rows.set(match[1], { status: match[2].trim(), fixCommit: fixed?.[1], line })
        }
    }
    return rows
}
export function inventory(home) {
    const names = new Set([...reportFiles(home), ...reportFiles(home, true)].map(f => path.basename(f)))
    const rows = [...names].map(name => {
        let file = path.join(home, "reports", name), body = maybe(file)
        if (body === undefined) { file = path.join(home, "reports", "finished", name); body = read(file) }
        const disposition = maybe(path.join(home, "state", name + ".disposition.json"))
        return { ...header(body), file: path.relative(home, file), disposition: disposition && JSON.parse(disposition).disposition }
    })
    const keys = new Set(ledger(home).keys())
    for (const row of rows) for (const key of row.keys) keys.add(key)
    return { rows, keys }
}

function array(value, description) {
    if (!Array.isArray(value)) throw new Error("Missing list " + description)
    return value
}
function checkAt(checks, id) {
    const row = checks.get(id)
    if (!row) throw new Error("Unknown evidence check " + id)
    return row
}
function pointAt(receipt, id) {
    if (!named(id) || !Object.hasOwn(receipt.points, id)) throw new Error("Missing observed checkpoint " + id)
    return receipt.points[id]
}
function publishedResult(home, id, info) {
    const work = path.join(home, "runs", id, "work"), raw = read(path.join(work, "result.json"))
    if (digest(raw) !== info.resultHash) throw new Error("Result differs from its published evidence")
    return { work, result: JSON.parse(raw) }
}
function trackedPatch(work, check, hash) {
    const file = evidence(work, check + ".patch"), bytes = fs.readFileSync(file)
    if (digest(bytes) !== hash) throw new Error("Saved patch must match its replay receipt")
    return {file, bytes}
}
function experiment(work, sha, checks, trial, actionable) {
    const base = checkAt(checks, trial.baseline), copy = checkAt(checks, trial.trial)
    for (const k of ["removed", "owner"]) string(trial[k], "deletion experiment " + k)
    if (!["supports", "refutes"].includes(trial.outcome) || (actionable && trial.outcome !== "supports")) throw new Error("Actionable simplification needs a supported deletion experiment")
    if (trial.point === trial.opposite) throw new Error("Deletion experiment needs a distinct opposite control")
    requireClean(base.receipt, sha)
    if (copy.receipt.commit !== sha || copy.receipt.untracked || !copy.receipt.patch) throw new Error("Deletion trial needs a recorded patch on the same commit")
    const {file: diff, bytes} = trackedPatch(work, copy.check.receipt, copy.receipt.patch)
    if (!/^diff --git /m.test(bytes.toString()) || !/^@@ /m.test(bytes.toString()) ||
        !/^-(?!-{2} )[^\r\n]*\S/m.test(bytes.toString()))
        throw new Error("Trial patch must match the replay receipt and remove an existing line")
    const ids = [trial.point, trial.opposite]
    for (const id of ids) pointAt(base.receipt, id)
    const baselinePoints = Object.keys(base.receipt.points)
    if (baselinePoints.length !== Object.keys(copy.receipt.points).length) throw new Error("Deletion trial changed its checkpoints")
    sameWitness(base.receipt, copy.receipt, baselinePoints)
    if (!baselinePoints.every(id => base.receipt.points[id].pass)) throw new Error("Deletion controls must pass on the baseline")
    const retained = Object.values(copy.receipt.points).every(p => p.pass)
    if (trial.outcome === "supports" ? !retained : ids.every(id => pointAt(copy.receipt, id).pass))
        throw new Error("Deletion trial outcome disagrees with its checkpoints")
    return diff
}
function coverageRef(home, work, repo, sha, area, ref, checks) {
    if (ref.source !== undefined) {
        const file = evidence(path.join(home, "sources"), ref.source), body = read(file)
        string(ref.excerpt, "exact prior result excerpt")
        string(ref.because, "prior check applicability")
        if (!body.includes(ref.commit) || !body.includes(ref.excerpt) || ref.excerpt.trim() === ref.commit)
            throw new Error("Prior source lacks its stated revision or result")
        unchangedInputs(repo, ref.commit, sha, ref.inputs)
        return { file, excerpt: ref.excerpt.trim(), note: ref.excerpt + " (" + ref.commit + "). " + ref.because, fresh: false }
    }
    let row, file, from = sha
    if (ref.run !== undefined) {
        if (typeof ref.run !== "string" || !/^[0-9A-Za-z][0-9A-Za-z_-]*$/.test(ref.run)) throw new Error("Invalid prior run")
        const older = publishedReport(home, ref.run)
        if (!older) throw new Error("Prior run has no published receipt")
        const {work: priorWork, result: prior} = publishedResult(home, ref.run, older)
        const c = prior.checks?.find(item => item.id === ref.check)
        if (!c || prior.commit !== older.commit) throw new Error("Prior round lacks the cited check")
        from = prior.commit
        string(ref.because, "prior check applicability")
        unchangedInputs(repo, from, sha, ref.inputs)
        row = { check: c, receipt: loadCheck(priorWork, c) }
        file = evidence(priorWork, c.receipt)
        if (older.receipts?.[c.id] !== digest(fs.readFileSync(file))) throw new Error("Prior receipt differs from its published evidence")
    } else {
        row = checkAt(checks, ref.check)
        file = evidence(work, row.check.receipt)
    }
    requireClean(row.receipt, from)
    const p = pointAt(row.receipt, ref.point)
    if (p.area !== area || (ref.run && !p.pass)) throw new Error("Cited checkpoint does not cover " + area)
    return { file, note: ref.point + " — expected " + p.expected + ", observed " + p.actual +
        (ref.run ? " (" + from + "). " + ref.because : ""), fresh: !ref.run }
}
function verdictFor(findings) {
    return findings.some(f => f.importance === "important") ? "findings" : "no-new"
}
export function validate(work, sha, areas, repo, acceptedHash) {
    const raw = read(path.join(work, "result.json")), r = JSON.parse(raw)
    if (r.verdict === "incomplete") throw new Error("Reviewer marked this round incomplete: " + r.summary)
    if (r.commit !== sha || !["findings", "no-new"].includes(r.verdict)) throw new Error("Wrong commit or unfinished verdict")
    for (const field of ["summary", "next"]) string(r[field], field)
    for (const field of ["pattern", "candidate", "evaluation"]) string(r.design?.[field], "design." + field)
    for (const field of ["known", "gaps", "questions"]) for (const item of array(r[field], field)) string(item, field)
    if (array(r.blockingGaps, "blockingGaps").length) throw new Error("Incomplete coverage: outstanding required work")
    const checks = new Map(), coverage = {}, failures = new Set(), trials = new Map()
    if (!array(r.checks, "checks").length) throw new Error("Missing fresh probe/check receipt")
    for (const check of r.checks) {
        if (!named(check.id) || checks.has(check.id)) throw new Error("Invalid or repeated check ID")
        checks.set(check.id, { check, receipt: loadCheck(work, check) })
    }
    const keys = new Set(), alreadyAccepted = acceptedHash && digest(raw) === acceptedHash
    for (const f of array(r.findings, "findings")) {
        if (!["defect", "simplification", "improvement"].includes(f.kind)) throw new Error("Missing finding kind")
        // Preserve the decision on an exact draft already accepted by an older controller.
        if (f.importance === undefined && alreadyAccepted) f.importance = "important"
        if (!["important", "minor"].includes(f.importance)) throw new Error("Rate each finding's importance as important or minor and explain it in impact")
        for (const k of ["key", "title", "impact", "location", "contract", "cause", "program", "schedule", "expected", "actual", "control", "fix"])
            string(f[k], k)
        if (!named(f.key) || keys.has(f.key)) throw new Error("Invalid or repeated mechanism key")
        keys.add(f.key)
        evidence(work, f.probe)
        if (f.kind === "defect") {
            const w = f.replay
            if (!w) throw new Error("Confirmed defect needs portable replay evidence")
            const bad = checkAt(checks, w.check)
            requireClean(bad.receipt, sha)
            if (bad.check.probe !== f.probe || w.point === w.opposite || pointAt(bad.receipt, w.point).pass || !pointAt(bad.receipt, w.opposite).pass)
                throw new Error("Expected a failing checkpoint and passing opposite control for " + f.key)
            failures.add(w.check + "/" + w.point)
            if (w.fixed !== undefined) {
                const good = checkAt(checks, w.fixed).receipt
                requireClean(good, good.commit)
                sameWitness(bad.receipt, good, [w.point, w.opposite])
                if (good.commit === sha || !pointAt(good, w.point).pass || !pointAt(good, w.opposite).pass)
                    throw new Error("Fixing revision must pass the same witness and opposite control")
            }
        }
        if (f.kind === "simplification" && !f.experiment) throw new Error("Simplification needs a scratch deletion experiment")
        if (f.experiment) {
            trials.set(f.key, experiment(work, sha, checks, f.experiment, true))
            if (checkAt(checks, f.experiment.baseline).check.probe !== f.probe) throw new Error("Simplification must retain its tested probe")
        }
    }
    if (r.design.experiment) trials.set(null, experiment(work, sha, checks, r.design.experiment, false))
    if (r.verdict !== verdictFor(r.findings)) throw new Error("Verdict and findings disagree about whether a finding is important")
    const home = path.resolve(work, "../../..")
    const excerpts = new Map()
    for (const area of areas) {
        const refs = array(r.coverage?.[area], "coverage for " + area)
        if (!refs.length) throw new Error("Incomplete coverage for " + area)
        coverage[area] = refs.map(ref => coverageRef(home, work, repo, sha, area, ref, checks))
        for (const {file, excerpt} of coverage[area]) {
            if (!excerpt) continue
            const key = JSON.stringify([file, excerpt])
            if (excerpts.has(key) && excerpts.get(key) !== area) throw new Error("Different coverage areas need distinct observed results")
            excerpts.set(key, area)
        }
    }
    if (!Object.values(coverage).flat().some(ref => ref.fresh)) throw new Error("Missing a fresh covered checkpoint on the pinned checkout")
    for (const [id, {receipt}] of checks) {
        if (receipt.commit !== sha || receipt.patch || receipt.untracked) continue
        for (const [point, p] of Object.entries(receipt.points))
            if (!p.pass && !failures.has(id + "/" + point)) throw new Error("Unresolved failed checkpoint " + id + "/" + point)
    }
    Object.defineProperty(r, "verified", { value: { checks, coverage, trials } })
    return r
}
function link(file, text) { return "[" + text + "](<" + file.replaceAll("\\", "/") + ">)" }
export function recordReopenings(home, report) {
    if (!Object.keys(report.reopens ?? {}).length) return
    const file = path.join(home, "FINDINGS.md"), before = read(file), rows = ledger(home)
    let updated = before
    for (const [key, fixing] of Object.entries(report.reopens)) {
        const row = rows.get(key)
        if (!row || row.status !== "fixed at commit" || row.fixCommit !== fixing) continue
        const note = "[Recurrence on " + report.commit.slice(0, 12) + "](runs/" + report.id + "/work/result.json)"
        const replacement = row.line.replace(/^(\| [^|]+ \| )fixed at commit( \|)/, "$1reopened$2")
            .replace(/\s*\|([^|]+)\|\s*$/, " · " + note + " |$1|")
        updated = updated.replace(row.line, () => replacement)
    }
    if (before !== updated) {
        if (read(file) !== before) throw new Error("Ledger edited concurrently; retry the published handoff")
        atomic(file, updated)
    }
}
function replayCommand(work, c) {
    const cli = path.join(path.dirname(path.dirname(path.dirname(work))), "evidence.mjs")
    return 'node "' + cli.replaceAll("\\", "/") + '" "' + path.join(work, c.probe).replaceAll("\\", "/") + '" "<checkout>"' +
        (c.case ? " --case " + c.case : "")
}
export function classifyFindings(home, r, meta, config) {
    const prior = inventory(home), history = ledger(home)
    const novel = [], repeated = [], reopens = Object.create(null), { checks } = r.verified
    for (const f of r.findings) {
        const row = history.get(f.key)
        if (!prior.keys.has(f.key)) { novel.push(f); continue }
        if (f.kind === "defect" && row?.status === "fixed at commit") {
            const fix = row.fixCommit
            if (!fix) throw new Error("Incomplete regression check: record the fixing commit for " + f.key)
            const base = git(config.repo, "merge-base", fix, meta.commit)
            if (base !== meta.commit || fix === meta.commit) {
                const good = checks.get(f.replay.fixed)?.receipt
                if (base !== fix || fix === meta.commit || good?.commit !== fix)
                    throw new Error("Unresolved recurrence of " + f.key + ": need the same witness passing on the recorded fixing commit " + fix + " and failing on a later descendant")
                if (!prior.rows.some(older => older.reopens?.[f.key] === fix)) {
                    reopens[f.key] = fix
                    novel.push(f)
                    continue
                }
            }
        }
        repeated.push(f)
    }
    return { novel, repeated, reopens }
}
export function publish(home, run, r, meta, config, classification = classifyFindings(home, r, meta, config)) {
    const work = path.join(run, "work"), { checks, coverage, trials } = r.verified
    const { novel, repeated, reopens } = classification
    const known = [...r.known, ...repeated.map(f => "Previously registered mechanism " + f.key + ". " + f.actual + " " + link(path.join(work, f.probe), "This round's evidence"))]
    const verdict = verdictFor(novel)
    const summary = r.findings.length && !novel.length ? "All reproduced mechanisms were already recorded. " + r.summary : r.summary
    const h = { id: meta.id, commit: meta.commit, verdict, roundInChat: meta.roundInChat, keys: novel.map(f => f.key), kinds: novel.map(f => f.kind),
        minorKeys: novel.filter(f => f.importance === "minor").map(f => f.key),
        reopens, corroborates: repeated.map(f => f.key), summary, next: r.next, resultHash: digest(read(path.join(work, "result.json"))),
        receipts: Object.fromEntries([...checks].map(([id, {check}]) => [id, digest(fs.readFileSync(evidence(work, check.receipt)))])) }
    const lines = ["<!-- codex-review " + JSON.stringify(h) + " -->", "# " + config.name + " review " + meta.id, "",
        (verdict === "findings" ? "**New important findings**" : "**No new important findings**") + " on " + meta.commit, "", summary, "",
        "Reviewer thread \x60" + meta.threadId + "\x60. " + meta.model + " (" + meta.effort + "). " + link(work, "Probes and original result") + ".", ""]
    if (meta.roundInChat) lines.push("Round " + meta.roundInChat + " for this reviewer." +
        (verdict === "no-new" && meta.roundInChat === 1 ? " This first round meets the campaign's stop condition." : ""), "")
    function showTrial(t, patch) {
        lines.push("**Deletion experiment.** " + t.removed + " Shared owner: " + t.owner + ". Outcome: " + t.outcome + ".", "",
            link(patch, "Tested patch") + " · " + link(path.join(work, checks.get(t.baseline).check.receipt), "Baseline") + " · " +
            link(path.join(work, checks.get(t.trial).check.receipt), "Trial") + ". Checkpoints: " + t.point + " and " + t.opposite + ".", "")
    }
    for (const f of novel) {
        lines.push("## " + f.title, "", "\x60" + f.key + "\x60 · " + f.importance + " · " + f.kind + " · " + f.impact, "",
        f.location, "", f.contract, "", "**Underlying cause.** " + f.cause, "", "\x60\x60\x60", f.program, "\x60\x60\x60", "", f.schedule, "",
        "**Expected.** " + f.expected, "", "**Observed.** " + f.actual, "", "**Opposite control.** " + f.control, "",
        "**Proposed change and what it replaces.** " + f.fix, "", link(path.join(work, f.probe), "Evidence"), "")
        if (f.replay) {
            const c = checks.get(f.replay.check).check
            lines.push("**Replay on a checkout**", "", "\x60\x60\x60powershell", replayCommand(work, c), "\x60\x60\x60", "",
                link(path.join(work, c.receipt), "Audited revision") + ". Failing checkpoint: " + f.replay.point + ". Opposite control: " + f.replay.opposite + ".", "")
            lines.push("When verifying the repair, append " + '\x60--save "' + path.join(work, "repair-" + f.key + ".json").replaceAll("\\", "/") + '"\x60 to the command.', "")
            if (reopens[f.key]) lines.push("Reopened after fixing commit \x60" + reopens[f.key] + "\x60. " +
                link(path.join(work, checks.get(f.replay.fixed).check.receipt), "Passing replay at the original fix") + ".", "")
        }
        if (f.experiment) showTrial(f.experiment, trials.get(f.key))
    }
    lines.push("## Design review", "", r.design.pattern, "", r.design.candidate, "", r.design.evaluation, "")
    if (r.design.experiment) showTrial(r.design.experiment, trials.get(null))
    lines.push("## Coverage", "", ...config.coverage.flatMap(k => coverage[k].map(ref => "- **" + k + "** — " + ref.note + " " + link(ref.file, "receipt"))), "", "## Checks", "",
        ...[...checks.values()].map(({check,receipt}) => "- " + receipt.seconds.toFixed(3) + "s · " + check.id + " · " +
            link(path.join(work, check.probe), "probe") + " · " + link(path.join(work, check.receipt), "observations")), "")
    for (const [title, items] of [["Already known", known], ["Limits", r.gaps], ["Owner questions", r.questions]])
        if (items.length) lines.push("## " + title, "", ...items.map(t => "- " + t), "")
    lines.push("## Suggested next investigation", "", r.next, "")
    const dest = path.join(home, "reports", meta.id + ".md"), temp = path.join(run, "completed-report.md")
    if (fs.existsSync(dest) || fs.existsSync(path.join(home, "reports", "finished", meta.id + ".md")))
        throw new Error("This round was already published")
    atomic(temp, lines.join("\n"))
    rename(temp, dest)
    recordReopenings(home, h)
    return dest
}

export function updateStrategy(home, run, before) {
    const next = maybe(path.join(run, "work", "NEXT-STRATEGY.md"))
    if (!next) return "unchanged"
    const file = path.join(home, "STRATEGY.md")
    if (!next.trim() || Buffer.byteLength(next) > 12288) return "out-of-range proposal retained in the round"
    const current = read(file)
    if (current === next.trim() + "\n") return "updated"
    if (digest(current) !== before) return "concurrent edit preserved; proposal saved in the round"
    atomic(file, next.trim() + "\n")
    return "updated"
}

export function archive(home, name, note) {
    if (!name || name !== path.basename(name) || !name.endsWith(".md")) throw new Error("Use a report filename")
    string(note, "supervisor disposition")
    const source = path.join(home, "reports", name), dest = path.join(home, "reports", "finished", name)
    if (fs.existsSync(dest)) throw new Error("Report already archived")
    // Store the adjudication beside the run. Moving the original report
    // preserves its exact bytes. An interrupted move can be retried.
    if (!fs.statSync(source).isFile()) throw new Error("No pending report " + name)
    const history = ledger(home)
    const report = header(read(source))
    for (const key of report.keys) {
        const row = history.get(key), resolved = row?.status
        if (!["fixed in working tree", "fixed at commit", "implemented in working tree", "implemented at commit", "duplicate", "dismissed", "accepted limitation"].includes(resolved))
            throw new Error("Record the disposition of " + key + " in FINDINGS.md before archiving")
        if (report.reopens?.[key] && resolved === "fixed at commit" && (!row.fixCommit || [report.commit, report.reopens[key]].includes(row.fixCommit)))
            throw new Error("Record the new fix for reopened " + key + " before archiving")
        if (report.resultHash && report.kinds[report.keys.indexOf(key)] === "defect" && ["fixed in working tree", "fixed at commit"].includes(resolved)) {
            const {work, result} = publishedResult(home, report.id, report)
            const witness = result.findings.find(f => f.key === key).replay
            const check = result.checks.find(c => c.id === witness.check)
            if (digest(fs.readFileSync(evidence(work, check.receipt))) !== report.receipts[check.id]) throw new Error("Audited receipt differs from its published evidence")
            const audited = loadCheck(work, check), receipt = "repair-" + key + ".json"
            if (!fs.existsSync(path.join(work, receipt))) throw new Error("Save the fixing replay as " + receipt + " before archiving")
            const repair = loadCheck(work, {...check, receipt}), ids = [witness.point, witness.opposite]
            sameWitness(audited, repair, ids)
            if (!ids.every(id => pointAt(repair, id).pass)) throw new Error("The repair must pass the original witness and opposite control")
            if (resolved === "fixed at commit") requireClean(repair, row.fixCommit)
            else {
                if (repair.untracked || !repair.patch) throw new Error("Working-tree repair evidence needs its tracked patch")
                trackedPatch(work, receipt, repair.patch)
            }
        }
    }
    save(path.join(home, "state", name + ".disposition.json"), { report: name, disposition: note, at: new Date().toISOString() })
    rename(source, dest)
    return dest
}
