import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { digest, git, read, readJson, replay, save } from "./evidence.mjs"
import { archive, checkSource, dependencies, freeze, inventory, ledger, publish, publishedReport, recordReopenings,
    reportFiles, updateStrategy, validate } from "./reports.mjs"
import { campaign, endTime, firstClean, launchOptions, nextRound, recordRequest, requestHistory, runOne, stateLabel, stopReason, terminalAlert } from "./audit.mjs"
import { readReviewerRequests, reviewRound, rpcClient } from "./reviewer.mjs"
import { incidentLog, markIncidentSent, previewIncident, recordIncident, submitIncident, writeIncompleteLog } from "./incidents.mjs"

const config = { name: "Example feature", coverage: ["outcomes", "lifetime"] }
// These integration cases launch many Node/Git processes sequentially.
// Windows startup cost must not consume the entire fixture's wall-clock budget.
const processTestTimeout = milliseconds => process.platform === "win32" ? milliseconds * 3 : milliseconds
function temporary(t) {
    const parent = fs.realpathSync(os.tmpdir())
    const dir = fs.mkdtempSync(path.join(parent, "codex-review-check-"))
    t.after(() => {
        const target = fs.realpathSync(dir)
        if (path.dirname(target) !== parent || !path.basename(target).startsWith("codex-review-check-"))
            throw new Error("Unexpected temporary directory")
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 })
    })
    return dir
}
function repoCommit(repo, title) {
    git(repo, "-c", "user.name=Offline fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", title)
}
test("a brief Windows sharing violation preserves the previous checkpoint until replacement", { skip: process.platform !== "win32" }, t => {
    const root = temporary(t), file = path.join(root, "cursor.json")
    save(file, { turn: 1 })
    const original = fs.renameSync
    let attempts = 0
    t.mock.method(fs, "renameSync", (source, dest) => {
        assert.deepEqual(readJson(dest), { turn: 1 })
        assert.deepEqual(readJson(source), { turn: 2 })
        if (++attempts <= 2) throw Object.assign(new Error("held by reader"), { code: "EPERM" })
        return original(source, dest)
    })
    save(file, { turn: 2 })
    assert.equal(attempts, 3)
    assert.deepEqual(readJson(file), { turn: 2 })
    assert.deepEqual(fs.readdirSync(root), ["cursor.json"])
})

test("public setup initializes a stopped checkout and keeps local settings and evidence out of Git", t => {
    const root = temporary(t), review = path.join(root, "review")
    fs.mkdirSync(review)
    git(review, "init", "-q")
    const source = path.dirname(fileURLToPath(import.meta.url))
    for (const file of [".gitignore", "audit.mjs", "reports.mjs", "evidence.mjs", "reviewer.mjs", "incidents.mjs", "templates"])
        fs.cpSync(path.join(source, file), path.join(review, file), { recursive: true })
    const target = sampleRepo(root)
    const revision = target.commit("target")
    const command = (...args) => {
        const reply = spawnSync(process.execPath, ["audit.mjs", ...args], { cwd: review, encoding: "utf8", windowsHide: true })
        assert.equal(reply.status, 0, reply.stderr)
        return reply.stdout
    }
    command("init", target.repo)
    assert.match(command("status"), new RegExp("^Stopped .*" + revision.slice(0, 12)))
    assert.deepEqual(fs.readdirSync(path.join(review, "state")), [])
    const settingsFile = path.join(review, "settings.json"), local = readJson(settingsFile)
    assert.equal(path.resolve(local.repo), target.repo)
    assert.equal(local.autoSubmitFeedback, false)
    assert.equal(local.effort, "ultra")
    assert.equal(local.supervisor, "")
    local.supervisor = "operator-selected-route"
    save(settingsFile, local)
    fs.writeFileSync(path.join(review, "STRATEGY.md"), "Operator's local notes")
    command("init", target.repo)
    assert.deepEqual(readJson(settingsFile), local)
    assert.equal(read(path.join(review, "STRATEGY.md")), "Operator's local notes")
    assert.match(command("incomplete"), /No outstanding handoffs/)
    const privateFiles = ["settings.json", "FINDINGS.md", "STRATEGY.md", "REVIEW.md", "INCOMPLETE.md", "reports/pending.md",
        "runs/source.js", "state/controller.json", "sources/original.md", "dependencies/entry", ".env", "templates/local.json"]
    const ignored = git(review, "check-ignore", "--no-index", "--", ...privateFiles).split(/\r?\n/)
    assert.deepEqual(ignored, privateFiles)
    assert.ok(git(review, "ls-files", "--others", "--exclude-standard").split(/\r?\n/).includes("templates/settings.json"))
})
test("a new snapshot reads current HEAD and excludes every uncommitted layer", t => {
    const home = temporary(t), repo = path.join(home, "test repo")
    fs.mkdirSync(repo)
    git(repo, "init", "-q")
    const tracked = path.join(repo, "value")
    fs.writeFileSync(tracked, "v1")
    git(repo, "add", "value")
    repoCommit(repo, "one")
    fs.writeFileSync(tracked, "v2")
    git(repo, "add", "value")
    fs.writeFileSync(tracked, "v3")
    fs.writeFileSync(path.join(repo, "scratch"), "local")
    const dirty = git(repo, "status", "--porcelain")
    const a = path.join(home, "a"), b = path.join(home, "b"), first = freeze(repo, a)
    assert.equal(read(path.join(a, "value")), "v1")
    assert.ok(!fs.existsSync(path.join(a, "scratch")))
    assert.equal(git(repo, "status", "--porcelain"), dirty)
    repoCommit(repo, "two")
    const second = freeze(repo, b)
    assert.notEqual(first, second)
    assert.equal(read(path.join(b, "value")), "v2")
    checkSource(a, first)
    assert.equal(read(path.join(a, "value")), "v1")
    fs.writeFileSync(path.join(a, "value"), "edited")
    assert.throws(() => checkSource(a, first), /pinned commit/)
})
test("private dependencies resolve transitive packages and stay isolated from the live install", t => {
    const home = temporary(t), repo = path.join(home, "live"), source = path.join(home, "source")
    const modules = path.join(repo, "node_modules")
    const packages = {
        "node_modules/entry-package": { version: "1.0.0", integrity: "entry" },
        "node_modules/shared-package": { version: "1.0.0", integrity: "shared" }
    }
    const lock = JSON.stringify({ lockfileVersion: 3, packages })
    for (const dir of [source, path.join(modules, "entry-package"), path.join(modules, "shared-package")])
        fs.mkdirSync(dir, { recursive: true })
    for (const dir of [repo, source, modules]) fs.writeFileSync(path.join(dir, dir === modules ? ".package-lock.json" : "package-lock.json"), lock)
    fs.writeFileSync(path.join(modules, "entry-package/package.json"), JSON.stringify({ name: "entry-package", type: "module", main: "index.js" }))
    fs.writeFileSync(path.join(modules, "entry-package/index.js"), "import shared from 'shared-package'; export default shared.value\n")
    fs.writeFileSync(path.join(modules, "shared-package/package.json"), JSON.stringify({ name: "shared-package", main: "index.js" }))
    fs.writeFileSync(path.join(modules, "shared-package/index.js"), "exports.value = 42\n")
    const observe = cwd => {
        const reply = spawnSync(process.execPath, ["--input-type=module", "-e", "import value from 'entry-package'; console.log(value)"],
            { cwd, encoding: "utf8", windowsHide: true, timeout: 10000 })
        assert.equal(reply.status, 0, reply.error?.message ?? reply.stderr)
        assert.equal(reply.stdout.trim(), "42")
    }
    assert.match(dependencies(home, repo, source), /Private test dependencies/)
    assert.equal(path.basename(fs.realpathSync(path.join(source, "node_modules"))), "node_modules")
    assert.notEqual(fs.realpathSync(path.join(source, "node_modules")), fs.realpathSync(modules))
    observe(source)
    fs.writeFileSync(path.join(modules, "shared-package/index.js"), "exports.value = 99\n")
    const next = path.join(home, "next")
    fs.mkdirSync(next)
    fs.writeFileSync(path.join(next, "package-lock.json"), lock)
    assert.match(dependencies(home, repo, next), /Private test dependencies/)
    observe(next)
    const mismatch = path.join(home, "mismatch")
    fs.mkdirSync(mismatch)
    fs.writeFileSync(path.join(mismatch, "package-lock.json"), lock + "\n")
    fs.writeFileSync(path.join(repo, "package-lock.json"), lock + "\n")
    fs.writeFileSync(path.join(modules, ".package-lock.json"), JSON.stringify({ packages: { "node_modules/shared-package": { version: "2.0.0" } } }))
    assert.match(dependencies(home, repo, mismatch), /inventory differs/)
    assert.equal(fs.existsSync(path.join(mismatch, "node_modules")), false)
})

const sha = "a".repeat(40)
function fixture(t) {
    const home = temporary(t)
    for (const d of ["reports/finished", "state", "runs", "sources"]) fs.mkdirSync(path.join(home, d), { recursive: true })
    fs.writeFileSync(path.join(home, "FINDINGS.md"), "# Ledger\n")
    fs.writeFileSync(path.join(home, "STRATEGY.md"), "initial\n")
    return home
}
function exampleResult(commit = sha) {
    const f = { key: "share-one-decision", kind: "simplification", importance: "important", title: "Use the same width decision", impact: "Both readers now share the boundary decision that previously diverged",
        location: "fixture.js:4, fixture.js:18", contract: "Both readers use the same width", cause: "Two readers encode identical arithmetic",
        program: "Front/back reads at the boundary", schedule: "Hold width, then decide it", expected: "Both answer 1",
        actual: "Both answer 1 using separate arithmetic", control: "Offset from the boundary changes both readers' answer", fix: "Retire second arithmetic rule", probe: "probe.mjs",
        experiment: { baseline: "baseline", trial: "trial", point: "front", opposite: "retained", removed: "Second reader branch", owner: "Shared width", outcome: "supports" } }
    return { commit, verdict: "findings", findings: [f], summary: "Equivalent routes can share one decision.",
        design: {pattern: "Width recomputed twice", candidate: "One owner", evaluation: "Preserve the offset control"},
        coverage: { outcomes: [{check:"baseline",point:"front"}], lifetime: [{check:"baseline",point:"retained"}] },
        checks: [{ id:"baseline", probe:"probe.mjs", receipt:"base.json" }, { id:"trial", probe:"probe.mjs", receipt:"trial.json" }],
        known: [], gaps: [], blockingGaps: [], questions: [], next: "Test two disjoint crops with a shared cut" }
}
function fixtureEvidence(commit) {
    const probe = "export const observation = 1\n"
    const diff = "diff --git a/engine.js b/engine.js\n--- a/engine.js\n+++ b/engine.js\n@@ -1,2 +1 @@\n-return duplicate()\n return shared()\n"
    const base = { version:1, commit, patch:null, untracked:false, case:null, node:process.version, seconds:0.1, probeHash:digest(probe),
        points:{front:{area:"outcomes",expected:"1",actual:"1",pass:true},retained:{area:"lifetime",expected:"older child",actual:"older child",pass:true}} }
    return { "probe.mjs":probe, "base.json":JSON.stringify(base), "trial.json":JSON.stringify({...base,patch:digest(diff)}), "trial.json.patch":diff }
}
function writeFixtureEvidence(work, commit) {
    for (const [name, value] of Object.entries(fixtureEvidence(commit))) fs.writeFileSync(path.join(work, name), value)
}
function round(home, id) {
    const run = path.join(home, "runs", id), work = path.join(run, "work")
    fs.mkdirSync(work, { recursive: true })
    writeFixtureEvidence(work, sha)
    const result = exampleResult()
    save(path.join(work, "result.json"), result)
    const meta = { id, commit: sha, model: "mock", threadId: "mock", effort: "ultra" }
    return { run, work, result, meta, release: () => publish(home, run, validate(work, sha, config.coverage), meta, config) }
}
function minorFinding(key) {
    const f = exampleResult().findings[0]
    return { ...f, key, kind: "improvement", importance: "minor", title: "Simpler diagnostic wording",
        impact: "A wording change in an optional diagnostic", experiment: undefined }
}
test("a design-only finding reaches the inbox, retains evidence and cannot be archived before disposition", t => {
    const home = fixture(t), a = round(home, "one")
    const file = a.release(), original = read(file)
    assert.deepEqual(reportFiles(home), [file])
    assert.match(original, /Design review/)
    assert.match(original, /simplification/)
    assert.deepEqual(inventory(home).rows[0].keys, ["share-one-decision"])
    const second = round(home, "two")
    assert.match(read(second.release()), /"verdict":"no-new"/)
    assert.throws(() => archive(home, "one.md", "handled"), /FINDINGS/)
    fs.appendFileSync(path.join(home, "FINDINGS.md"), "| `share-one-decision` | proposed | Codex and Claude |\n")
    assert.throws(() => archive(home, "one.md", "waiting"), /FINDINGS/)
    fs.writeFileSync(path.join(home, "FINDINGS.md"), "| `share-one-decision` | implemented at commit | Codex and Claude | f00d | checks |\n")
    const filed = archive(home, "one.md", "Both public routes now share their width rule in f00d")
    assert.equal(read(filed), original)
    assert.equal(readJson(path.join(home, "state", "one.md.disposition.json")).report, "one.md")
    assert.equal(ledger(home).size, 1)
    const indexed = inventory(home)
    assert.ok(indexed.rows.find(r => r.id === "one").disposition.includes("f00d"))
    assert.match(read(round(home, "three").release()), /Previously registered mechanism/)
})
test("already known external mechanisms are suppressed before the supervisor has a Codex report", t => {
    const home = fixture(t)
    fs.appendFileSync(path.join(home, "FINDINGS.md"), "| `share-one-decision` | confirmed | Gemini | abc |\n")
    const receipt = read(round(home, "one").release())
    assert.match(receipt, /"verdict":"no-new"/)
    assert.match(receipt, /Previously registered mechanism share-one-decision/)
})
test("incomplete, wrong-revision and unsupported reports stay in scratch", t => {
    const home = fixture(t), a = round(home, "one"), file = path.join(a.work, "result.json")
    const rejected = (mutate, expected) => {
        const r = structuredClone(a.result)
        mutate(r)
        save(file, r)
        assert.throws(a.release, expected)
        assert.deepEqual(reportFiles(home), [])
    }
    rejected(r => { r.verdict = "incomplete" }, /incomplete/)
    rejected(r => { r.commit = "b".repeat(40) }, /Wrong commit/)
    rejected(r => { r.verdict = "no-new" }, /disagree/)
    rejected(r => { delete r.findings[0].importance }, /importance/)
    rejected(r => { r.findings[0].importance = "medium" }, /importance/)
    rejected(r => { r.findings[0].importance = "minor" }, /disagree/)
    rejected(r => { delete r.design }, /design/)
    rejected(r => { delete r.findings[0].cause }, /cause/)
    rejected(r => { delete r.coverage.lifetime }, /lifetime/)
    rejected(r => { r.checks = [] }, /probe/)
    rejected(r => { r.findings[0].probe = "../work-missing" }, /ENOENT/)
    fs.writeFileSync(path.join(a.run, "outside"), "outside evidence")
    rejected(r => { r.checks[0].probe = "../outside" }, /under the evidence directory/)
    fs.writeFileSync(path.join(a.work, "empty"), "")
    rejected(r => { r.findings[0].probe = "empty" }, /nonempty/)
})
test("minor findings stay visible and an initial round with only minor findings stops", t => {
    const home = fixture(t), a = round(home, "only-minor")
    a.meta.roundInChat = 1
    a.result.findings = [minorFinding("diagnostic-wording")]
    a.result.verdict = "no-new"
    save(path.join(a.work, "result.json"), a.result)
    const report = read(a.release()), header = publishedReport(home, a.meta.id)
    assert.match(report, /\*\*No new important findings\*\*/)
    assert.match(report, /minor · improvement/)
    assert.deepEqual(header.minorKeys, ["diagnostic-wording"])
    assert.deepEqual(header.keys, header.minorKeys)
    save(path.join(a.run, "run.json"), {...a.meta, handoffComplete: true})
    assert.deepEqual(nextRound(home, a.meta.id), {concluded: true})
})
test("an already accepted pre-rating draft can finish, while an edited or new draft must rate its findings", t => {
    const a = round(fixture(t), "legacy"), file = path.join(a.work, "result.json")
    delete a.result.findings[0].importance
    save(file, a.result)
    const accepted = digest(read(file))
    assert.throws(a.release, /importance/)
    assert.equal(validate(a.work, sha, config.coverage, undefined, accepted).findings[0].importance, "important")
    a.result.summary += " Edited."
    save(file, a.result)
    assert.throws(() => validate(a.work, sha, config.coverage, undefined, accepted), /importance/)
})
test("a genuine no-new round preserves the rejected design idea and evidence", t => {
    const h = fixture(t), a = round(h, "one")
    a.result.verdict = "no-new"
    a.result.findings = []
    a.result.design.evaluation = "The opposite control requires separate writes."
    save(path.join(a.work, "result.json"), a.result)
    const report = read(a.release())
    assert.match(report, /"verdict":"no-new"/)
    assert.match(report, /opposite control/)
    assert.equal(reportFiles(h).length, 1)
})
function sampleRepo(home) {
    const repo = path.join(home, "tested checkout")
    fs.mkdirSync(repo)
    git(repo, "init", "-q")
    const write = (name, value) => fs.writeFileSync(path.join(repo, name), value)
    const commit = title => {
        git(repo, "add", "-A")
        repoCommit(repo, title)
        return git(repo, "rev-parse", "HEAD")
    }
    write("policy.txt", "Both access routes include the boundary.\n")
    return { repo, write, commit }
}
const healthy = "const primary = n => n >= 3\nconst second = n => n >= 3\nexport { primary, second }\n"
const faulty = healthy.replace("primary = n => n >= 3", "primary = n => n > 3")
const portable = [
    'import path from "node:path"',
    'import { pathToFileURL } from "node:url"',
    'const checkout = process.argv[2]',
    'const { primary, second } = await import(pathToFileURL(path.join(checkout,"subject.mjs")).href)',
    'const point = (area, actual) => ({area, expected:"true", actual:String(actual), pass:actual === true})',
    'console.log(JSON.stringify({checkout, points:{front:point("outcomes",primary(3)), retained:point("lifetime",second(3))}}))'
].join("\n")
function observedRound(home, id, commit, repo) {
    const a = round(home, id)
    a.meta.commit = a.result.commit = commit
    a.meta.roundInChat = 1
    a.result.checks = [{id:"baseline",probe:"probe.mjs",receipt:"base.json"}]
    const probe = path.join(a.work, "probe.mjs")
    fs.writeFileSync(probe, portable)
    const capture = (dir, name = "base.json") => replay(probe, dir, {receiptFile:path.join(a.work,name)})
    const verified = () => {
        save(path.join(a.work, "result.json"), a.result)
        return validate(a.work, commit, config.coverage, repo)
    }
    const release = () => publish(home, a.run, verified(), a.meta, {...config,repo})
    return {...a, probe, capture, verified, release}
}
function noFindings(result) {
    result.verdict = "no-new"
    result.findings = []
}
test("a clean pass requires distinct observed coverage and preserves an unresolved round", t => {
    const home = fixture(t), a = round(home, "missing")
    noFindings(a.result)
    const check = () => { save(path.join(a.work,"result.json"),a.result); return a.release() }
    const base = structuredClone(a.result.coverage)
    a.result.coverage = {outcomes:"not examined",lifetime:"not examined"}
    assert.throws(check,/coverage/)
    a.result.coverage = {...base,lifetime:base.outcomes}
    assert.throws(check,/does not cover lifetime/)
    a.result.coverage = base
    a.result.blockingGaps = ["An open issuer was never checked"]
    assert.throws(check,/outstanding required work/)
    a.result.blockingGaps = []
    const receipt = readJson(path.join(a.work,"base.json"))
    receipt.points.front.pass = false
    save(path.join(a.work,"base.json"),receipt)
    assert.throws(check,/Unresolved failed checkpoint/)
    const entry = {source:"older.md",commit:sha,excerpt:"Pinned outcome passed.",because:"Same contract and schedule"}
    fs.writeFileSync(path.join(home,"sources","older.md"),sha+"\nPinned outcome passed.")
    a.result.coverage = {outcomes:[entry],lifetime:[entry]}
    assert.throws(check,/distinct observed results/)
    assert.deepEqual(reportFiles(home),[])
})
test("published coverage can cross an unrelated commit, but cannot outlive a changed dependency or receipt", t => {
    const home = fixture(t), {repo,write,commit} = sampleRepo(home)
    write("subject.mjs",healthy)
    const first = commit("working")
    const a = observedRound(home,"earlier",first,repo)
    noFindings(a.result)
    a.capture(repo)
    a.release()
    archive(home,"earlier.md","Read both observed checkpoints")
    write("notes.txt","unrelated")
    const next = commit("notes")
    const b = observedRound(home,"later",next,repo)
    noFindings(b.result)
    b.capture(repo)
    const prior = {run:"earlier",check:"baseline",point:"retained",inputs:["subject.mjs","policy.txt"],because:"Code and the boundary contract are identical"}
    b.result.coverage.lifetime = [prior]
    assert.doesNotThrow(b.verified)
    b.result.coverage.lifetime = [{...prior,point:"front"}]
    assert.throws(b.verified,/does not cover lifetime/)
    b.result.coverage.lifetime = [{...prior,inputs:["notes.txt"]}]
    assert.throws(b.verified,/missing/)
    b.result.coverage.lifetime = [{...prior,run:"unpublished"}]
    assert.throws(b.verified,/no published receipt/)
    b.result.coverage.lifetime = [prior]
    const original = path.join(a.work,"base.json")
    const receipt = readJson(original)
    receipt.points.retained.actual = "edited after publication"
    save(original,receipt)
    assert.throws(b.verified,/differs from its published evidence/)
    const entry = {source:"independent.md",commit:first,excerpt:"Passing control at the lifetime boundary.",because:prior.because,inputs:prior.inputs}
    fs.writeFileSync(path.join(home,"sources",entry.source),first+"\n"+entry.excerpt)
    b.result.coverage.lifetime = [entry]
    assert.doesNotThrow(b.verified)
    b.result.coverage.lifetime = [{...entry,excerpt:"an invented passage"}]
    assert.throws(b.verified,/lacks its stated revision or result/)
    write("policy.txt","The boundary changed.")
    const c = observedRound(home,"changed",commit("new contract"),repo)
    noFindings(c.result)
    c.capture(repo)
    c.result.coverage.lifetime = [entry]
    assert.throws(c.verified,/inputs changed/)
})
test("a recurrence needs the original fixing replay at either importance, and an important one continues its reviewer", t => {
    const home = fixture(t), {repo,write,commit} = sampleRepo(home)
    write("subject.mjs",faulty)
    const old = commit("first bug"), checkedOld = path.join(home,"old")
    freeze(repo,checkedOld,old)
    write("subject.mjs",healthy)
    const fix = commit("correct inclusive bound"), checkedFix = path.join(home,"original fix")
    freeze(repo,checkedFix,fix)
    write("subject.mjs",faulty)
    const later = commit("regressed bound")
    const key = "inclusive-bound", ledgerFile = path.join(home,"FINDINGS.md")
    fs.writeFileSync(ledgerFile,"| \x60"+key+"\x60 | fixed at commit | Claude F1 | faulty | repaired | original evidence | \x60"+fix+"\x60 |\n")
    const prepare = (id, sha, source) => {
        const a = observedRound(home,id,sha,repo)
        const f = a.result.findings[0]
        f.kind = "defect"
        f.key = key
        delete f.experiment
        f.replay = {check:"baseline",point:"front",opposite:"retained"}
        a.capture(source)
        return a
    }
    const before = prepare("old-repro",old,checkedOld)
    assert.match(read(before.release()),/"verdict":"no-new"/)
    const a = prepare("regressed",later,repo)
    assert.throws(a.release,/need the same witness passing/)
    a.result.findings[0].importance = "minor"
    a.result.verdict = "no-new"
    assert.throws(a.release,/need the same witness passing/)
    a.result.findings[0].importance = "important"
    a.result.verdict = "findings"
    assert.equal(publishedReport(home,"regressed"),undefined)
    a.result.findings[0].replay.fixed = "previous-fix"
    a.result.checks.push({id:"previous-fix",probe:"probe.mjs",receipt:"fixed.json"})
    a.capture(checkedFix,"fixed.json")
    const report = read(a.release())
    assert.match(report,/Passing replay at the original fix/)
    const header = publishedReport(home,"regressed")
    assert.equal(header.verdict,"findings")
    assert.equal(header.reopens[key],fix)
    const row = ledger(home).get(key)
    assert.equal(row.status,"reopened")
    assert.equal(row.fixCommit,fix)
    assert.match(row.line,/Claude F1.*original evidence.*regressed\/work/)
    recordReopenings(home,header)
    assert.equal(ledger(home).get(key).line,row.line)
    save(path.join(a.run,"run.json"),{...a.meta,handoffComplete:true})
    assert.deepEqual(nextRound(home,"regressed"),{roundInChat:2,carryThread:"mock"})
    assert.match(read(prepare("corroborated",later,repo).release()),/"verdict":"no-new"/)
    assert.throws(()=>archive(home,"regressed.md","old disposition"),/disposition/)
    fs.writeFileSync(ledgerFile,read(ledgerFile).replace("| reopened |","| fixed at commit |"))
    assert.throws(()=>archive(home,"regressed.md","reuse old fixing SHA"),/new fix/)
    write("subject.mjs",healthy)
    const newerFix = commit("restore bound")
    fs.writeFileSync(ledgerFile,read(ledgerFile).replace(fix+"\x60 |",newerFix+"\x60 |"))
    assert.throws(()=>archive(home,"regressed.md","claimed fixed"),/Save the fixing replay/)
    a.capture(checkedOld,"repair-"+key+".json")
    assert.throws(()=>archive(home,"regressed.md","wrong behavior"),/must pass the original/)
    a.capture(checkedFix,"repair-"+key+".json")
    assert.throws(()=>archive(home,"regressed.md","wrong revision"),/clean checkout/)
    a.capture(repo,"repair-"+key+".json")
    assert.ok(fs.existsSync(archive(home,"regressed.md","Passed original witness at "+newerFix)))
    assert.equal(ledger(home).size,1)
})
test("scratch deletion trials retain the bytes, normal outcome and discriminating opposite; a harmful deletion is reportable", t => {
    const home = fixture(t), {repo,write,commit} = sampleRepo(home)
    write("subject.mjs",healthy)
    const sha = commit("two equivalent paths"), scratch = path.join(home,"copy")
    freeze(repo,scratch,sha)
    const a = observedRound(home,"trial",sha,repo)
    a.capture(repo)
    a.result.checks.push({id:"trial",probe:"probe.mjs",receipt:"trial.json"})
    const module = path.join(scratch,"subject.mjs")
    fs.writeFileSync(module,"const primary = n => n >= 3\nexport { primary, primary as second }\n")
    a.capture(scratch,"trial.json")
    assert.doesNotThrow(a.verified)
    const diff=path.join(a.work,"trial.json.patch"), bytes=fs.readFileSync(diff)
    fs.appendFileSync(diff,"changed\n")
    assert.throws(a.verified,/patch must match/)
    fs.writeFileSync(diff,bytes)
    const bad = healthy.replace("const second = n => n >= 3","const second = n => n > 3")
    fs.writeFileSync(module,bad)
    a.capture(scratch,"trial.json")
    assert.throws(a.verified,/outcome disagrees/)
    const proposal = a.result.findings[0].experiment
    a.result.design.experiment = {...proposal,outcome:"refutes"}
    noFindings(a.result)
    assert.match(read(a.release()),/Tested patch.*Baseline.*Trial/)
    checkSource(repo,sha)
    fs.writeFileSync(module,healthy+"// only an addition\n")
    a.capture(scratch,"trial.json")
    assert.throws(a.verified,/remove an existing line/)
})
test("the replay command distinguishes measured failure, passing controls, harness failure and timeout", t => {
    const home = fixture(t), {repo,write,commit} = sampleRepo(home)
    write("subject.mjs",faulty)
    commit("bug")
    const probe = path.join(home,"test with spaces.mjs"), receipt = path.join(home,"measured.json")
    fs.writeFileSync(probe,portable)
    const cli = fileURLToPath(new URL("./evidence.mjs",import.meta.url))
    const run = (...args) => spawnSync(process.execPath,[cli,probe,repo,...args],{encoding:"utf8",windowsHide:true})
    assert.equal(run("--save",receipt).status,1)
    assert.equal(readJson(receipt).points.retained.pass,true)
    write("subject.mjs",healthy)
    commit("fix")
    assert.equal(run().status,0)
    fs.writeFileSync(probe,'throw new Error("setup failed")')
    const unavailable = path.join(home,"unusable.json")
    assert.equal(run("--save",unavailable).status,2)
    fs.writeFileSync(probe,"setInterval(()=>{},5000)")
    assert.equal(run("--timeout","1","--save",unavailable).status,2)
    assert.equal(fs.existsSync(unavailable),false)
})
test("self-edits take effect on the next round and preserve concurrent operator edits", t => {
    const h = fixture(t), a = round(h, "one"), active = path.join(h, "STRATEGY.md"), before = digest(read(active))
    assert.equal(updateStrategy(h, a.run, before), "unchanged")
    fs.writeFileSync(path.join(a.work, "NEXT-STRATEGY.md"), "test two equivalent forms")
    assert.equal(updateStrategy(h, a.run, before), "updated")
    assert.equal(read(active), "test two equivalent forms\n")
    fs.writeFileSync(active, "operator's revised tactic")
    assert.match(updateStrategy(h, a.run, before), /concurrent edit preserved/)
    assert.equal(read(active), "operator's revised tactic")
})
test("manual abort and absolute deadline prevent a restart; an explicit later campaign has a new window", () => {
    assert.equal(stopReason(100, 500, 99, 499), undefined)
    assert.equal(stopReason(100, 500, 100, 101), "abort requested")
    assert.equal(stopReason(100, 500, undefined, 500), "time window ended")
    assert.equal(stopReason(501, 700, 500, 502), undefined)
    assert.equal(endTime(["--hours", "2"], 1000), 7201000)
    assert.equal(endTime(["--hours", "4.5"], 1000), 16201000)
    assert.equal(endTime(["--hours", ".25"], 0), 900000)
    assert.equal(endTime(["--until", "2030-01-01T00:00:00Z"], 0), Date.parse("2030-01-01T00:00:00Z"))
    assert.throws(() => endTime(["--until", "2030-01-01T00:00:00"], 0), /future deadline/)
    for (const bad of ["-1", "0", "NaN", "Infinity", "1.2.3", "1e100", "0x4"])
        assert.throws(() => endTime(["--hours", bad], 0), /future deadline/)
})
test("only a completed first-round no-new verdict stops a repeating campaign", async () => {
    const passes = [{ verdict: "findings", roundInChat: 1 }, { verdict: "findings", roundInChat: 2 },
        { verdict: "no-new", roundInChat: 3 }, { verdict: "no-new", roundInChat: 1 }]
    let count = 0
    assert.equal(await campaign("start", () => undefined, () => passes[count++], () => assert.fail()), firstClean)
    assert.equal(count, 4)
    assert.equal(await campaign("once", () => undefined, () => passes[0], () => assert.fail()), "single round complete")
    assert.equal(await campaign("start", () => undefined, () => passes[3], () => assert.fail()), firstClean)
    assert.equal(await campaign("start", () => "abort requested", () => assert.fail("must not start"), () => assert.fail()), "abort requested")
})
test("transient launch failures retry once and reported effort mismatch ends the simulated campaign immediately", async () => {
    let count = 0, retries = 0
    const failing = () => { count++; throw new Error("transport unavailable") }
    await assert.rejects(campaign("start", () => undefined, failing, () => { retries++ }), /transport unavailable/)
    assert.equal(count, 2)
    assert.equal(retries, 1)
    const mismatch = () => { throw new Error("Reasoning effort mismatch") }
    await assert.rejects(campaign("start", () => undefined, mismatch, () => assert.fail("must not start another chat")), /Reasoning effort mismatch/)
})
function fakeReviewer({ effort = "ultra", repliedEffort = effort, outcome = "completed", stopOnGoal, ready = true, previousThread, resumeError, latest, recovering, savedTurn, turnBase, previousFailure, live, onRequest, nativeSafetyCheck, inspectSafety, attention } = {}) {
    const calls = [], events = new Set(), checkpoints = []
    let stop, closed = false
    const open = () => ({
        events, notify(name) { calls.push([name]) }, async close() { closed = true },
        async request(name, params) {
            calls.push([name, params])
            const emit = (method, p) => { for (const listener of events) listener(method, p) }
            const custom = onRequest?.(name, params, emit)
            if (custom !== undefined) return custom
            if (name === "account/read") return { account: { type: "chatgpt" } }
            if (name === "thread/resume") {
                if (resumeError) throw new Error(resumeError)
                return { thread: { id: previousThread, status: { type: live ? "active" : "idle" } }, model: "mock",
                    reasoningEffort: repliedEffort, initialTurnsPage: { data: latest ? [latest] : [] } }
            }
            if (name === "thread/start") return { thread: { id: "reviewer-only" }, model: "mock", reasoningEffort: repliedEffort }
            if (name === "turn/start") return { turn: { id: "test-turn" } }
            if (name === "thread/goal/set" && params.status === "active") {
                if (stopOnGoal) stop = stopOnGoal
                else {
                    emit("turn/completed", { threadId: params.threadId, turn: { id: live ? latest.id : "test-turn", status: outcome } })
                    if (!ready) for (const listener of events) listener("thread/goal/updated", { threadId: params.threadId, goal: {status: "complete"} })
                }
            }
            return { goal: { status: params?.status } }
        }
    })
    return { calls, checkpoints, closed: () => closed, run: () => reviewRound({ effort, work: "fixture/work", objective: "offline fixture",
        previousThread, recovering, savedTurn, turnBase, previousFailure, nativeSafetyCheck, inspectSafety, attention, recoveryNote: recovering ? "Read PROGRESS.md" : undefined,
        open, stopped: () => stop, checkpoint: v => checkpoints.push(v), hasResult: () => ready }) }
}

test("reviewer questions survive status, duplicate events and recovery without claiming a pending approval", async t => {
    const root = temporary(t), attention = request => recordRequest(root, request)
    const item = { type: "agentMessage", id: "question", questions: [{ title: "Enable a browser or run the probe?", options: ["Enable browser", "Run probe"] }] }
    const reviewer = fakeReviewer({ attention, onRequest(method, p, emit) {
        if (method !== "thread/goal/set" || p.status !== "active") return
        emit("item/completed", { threadId: "unrelated", turnId: "test-turn", item: { ...item, id: "unrelated" } })
        emit("item/started", { threadId: p.threadId, turnId: "test-turn", item })
        emit("item/completed", { threadId: p.threadId, turnId: "test-turn", item })
        emit("client/requestRejected", { kind: "rejected", method: "item/permissions/requestApproval", requestId: 7,
            threadId: p.threadId, turnId: "test-turn", itemId: "approval" })
    } })
    await reviewer.run()
    assert.equal(fs.readdirSync(path.join(root, "requests")).length, 2)
    const history = requestHistory(root)
    assert.match(history, /Enable a browser or run the probe\?/)
    assert.match(history, /Rejected by unattended client: item\/permissions\/requestApproval/)
    assert.match(history, /history only, answer state is not tracked/)
    assert.match(history, /do not create an approval prompt/)
    assert.ok(!history.includes("unrelated"))
    const recovered = []
    await fakeReviewer({ previousThread: "saved", recovering: true, savedTurn: "saved-turn", turnBase: "older",
        latest: { id: "saved-turn", status: "completed", items: [item] }, attention: r => recovered.push(r),
        onRequest(method, p, emit) {
            if (method !== "thread/resume") return
            assert.equal(p.initialTurnsPage.itemsView, "full")
            emit("item/completed", { threadId: "unrelated", turnId: "saved-turn", item })
            emit("item/completed", { threadId: "saved", turnId: "older", item })
            emit("item/completed", { threadId: "saved", turnId: "saved-turn", item })
        } }).run()
    assert.equal(recovered.length, 2) // live event and snapshot; the durable store deduplicates
    assert.ok(recovered.every(r => r.threadId === "saved" && r.turnId === "saved-turn"))
    assert.match(requestHistory(path.join(root, "empty")), /No recorded input requests/)
})

test("request history refresh is read-only, paginated, round-scoped and closes on failure", async t => {
    const root = temporary(t), calls = [], since = 100999
    const item = id => ({ type: "agentMessage", id, questions: [{ title: id, options: null }] })
    let closed = false
    const open = () => ({ notify() {}, async close() { closed = true }, async request(method, p) {
        calls.push([method, p])
        if (method === "initialize") return {}
        assert.equal(method, "thread/turns/list")
        assert.equal(p.threadId, "owned")
        assert.equal(p.itemsView, "full")
        return p.cursor ? { data: [{ id: "current-a", startedAt: 100, items: [item("first question")] },
            { id: "old-round", startedAt: 99, items: [item("exclude old round")] }], nextCursor: "unused" } :
            { data: [{ id: "current-b", startedAt: null, items: [item("latest question")] },
                { id: "unknown", startedAt: null, items: [item("exclude unknown")] }], nextCursor: "next" }
    } })
    const refresh = () => readReviewerRequests({ threadId: "owned", since, savedTurn: "current-b", open, attention: r => recordRequest(root, r) })
    await refresh()
    assert.equal(closed, true)
    assert.equal(calls.length, 3)
    assert.equal(calls[2][1].cursor, "next")
    const history = requestHistory(root)
    assert.match(history, /first question/)
    assert.match(history, /latest question/)
    assert.doesNotMatch(history, /exclude/)
    await refresh()
    assert.equal(fs.readdirSync(path.join(root, "requests")).length, 2)
    closed = false
    await assert.rejects(readReviewerRequests({ threadId: "owned", since, attention() {}, open: () => ({
        notify() {}, async close() { closed = true }, async request(method) {
            if (method !== "initialize") throw new Error("history unavailable")
        }
    }) }), /history unavailable/)
    assert.equal(closed, true)
    assert.equal(requestHistory(root), history)
})

test("interactive RPC requests are exposed and rejected without granting or recording secrets", async t => {
    const root = temporary(t), requests = []
    fs.writeFileSync(path.join(root, "app-server"), `require("node:readline").createInterface({input:process.stdin}).on("line", line => {
        const r = JSON.parse(line)
        if (r.method === "initialize") {
            console.log(JSON.stringify({id:r.id,result:{}}))
            console.log(JSON.stringify({id:"approval",method:"item/permissions/requestApproval",params:{threadId:"owned",turnId:"turn",itemId:"permission",permissions:{secret:"not retained"}}}))
            console.log(JSON.stringify({id:"input",method:"item/tool/requestUserInput",params:{threadId:"owned",turnId:"turn",itemId:"input",questions:[{question:"private prompt",isSecret:true,options:[{label:"private option"}]},{question:"Which runtime?",isSecret:false,options:[{label:"Browser"}]}]}}))
        } else if (r.id === "approval" || r.id === "input") {
            require("node:fs").appendFileSync("responses.jsonl",JSON.stringify(r)+"\\n")
            if (r.id === "input") console.log(JSON.stringify({method:"fixture/done",params:{}}))
        }
    })`)
    const rpc = rpcClient(process.execPath, root, path.join(root, "log"))
    let timer
    try {
        const done = new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error("The offline RPC peer did not receive both rejections")), 10000)
            rpc.events.add((method, p) => {
                if (method === "client/requestRejected") requests.push(p)
                if (method === "fixture/done") resolve()
            })
        })
        await rpc.request("initialize", {})
        await done
        assert.equal(requests.length, 2)
        assert.equal(requests[0].method, "item/permissions/requestApproval")
        assert.match(JSON.stringify(requests), /Which runtime\?/)
        assert.doesNotMatch(JSON.stringify(requests), /not retained|private prompt|private option/)
        const responses = read(path.join(root, "responses.jsonl")).trim().split("\n").map(JSON.parse)
        assert.ok(responses.every(r => r.error.code === -32601 && !r.result))
    } finally { clearTimeout(timer); await rpc.close() }
})
test("the thread, turn and report use the selected reasoning effort", async () => {
    for (const effort of ["medium", "high", "ultra"]) {
        const r = fakeReviewer({ effort })
        await r.run()
        assert.equal(r.calls.find(([n]) => n === "thread/start")[1].config.model_reasoning_effort, effort)
        assert.equal(r.calls.find(([n]) => n === "turn/start")[1].effort, effort)
        assert.equal(r.checkpoints[0].effort, effort)
        assert.deepEqual(r.calls.filter(([n]) => n === "thread/goal/set").map(([, p]) => p.status), ["active", "complete"])
        assert.ok(r.closed())
    }
})
test("an effort mismatch never starts the model turn; a failed or draft turn cannot publish", async () => {
    const mismatch = fakeReviewer({ repliedEffort: "max" })
    await assert.rejects(mismatch.run, /Reasoning effort mismatch/)
    assert.ok(!mismatch.calls.some(([n]) => n === "turn/start"))
    const failed = fakeReviewer({ outcome: "failed" })
    await assert.rejects(failed.run, /failed/)
    const draft = fakeReviewer({ ready: false })
    await assert.rejects(draft.run, /without a finished report/)
    assert.ok(draft.closed())
})
test("user abort interrupts only the mock reviewer; time limit does not claim a user pause", async () => {
    for (const reason of ["abort requested", "time window ended"]) {
        const r = fakeReviewer({ stopOnGoal: reason })
        await assert.rejects(r.run, e => e.message === reason)
        assert.ok(r.calls.some(([n, p]) => n === "turn/interrupt" && p.threadId === "reviewer-only"))
        assert.equal(r.calls.some(([n, p]) => n === "thread/goal/set" && p.status === "paused"), reason === "abort requested")
        assert.ok(r.closed())
    }
})

test("restart defaults to the saved campaign and requires an explicit new window after expiry", () => {
    const saved = { run: "old-round", mode: "once", until: new Date(5000).toISOString(), phase: "reviewing" }
    assert.deepEqual(launchOptions("start", {}, saved, 1000), { mode: "once", window: { until: saved.until, graceful: false }, run: "old-round", effortOverride: undefined })
    assert.equal(launchOptions("start", {}, { ...saved, reason: "single round complete" }, 1000).mode, "start")
    assert.equal(launchOptions("resume", {}, saved, 1000).mode, "once")
    assert.throws(() => launchOptions("start", {}, saved, 5001), /expired/)
    assert.equal(launchOptions("resume", {}, { ...saved, graceful: true }, 5001).run, "old-round")
    const window = { until: new Date(7000).toISOString(), graceful: false }
    assert.equal(launchOptions("start", { window }, saved, 5001).run, "old-round")
    assert.equal(launchOptions("start", { fresh: true }, saved, 1000).run, undefined)
    saved.phase = "converged"
    assert.throws(() => launchOptions("start", {}, saved, 1000), /--new/)
    assert.deepEqual(launchOptions("start", { fresh: true, window }, saved, 1000).window, window)
    assert.throws(() => launchOptions("resume", {}, undefined, 1000), /No saved/)
})

function recoveryFixture(t) {
    const root = fixture(t), repo = path.join(root, "upstream"), stateFile = path.join(root, "state", "cursor.json")
    fs.mkdirSync(repo)
    git(repo, "init", "-q")
    function commit(value) {
        fs.writeFileSync(path.join(repo, "tracked"), value)
        git(repo, "add", "tracked")
        repoCommit(repo, value)
        return git(repo, "rev-parse", "HEAD")
    }
    fs.writeFileSync(path.join(root, "REVIEW.md"), "Offline fixture contract")
    fs.writeFileSync(path.join(root, "EVIDENCE.md"), "Offline evidence protocol")
    const project = { ...config, repo, roundMinutes: 5, lenses: ["one"], effort: "ultra" }
    const deadline = Date.now() + 3600000, first = commit("baseline")
    const cursor = () => fs.existsSync(stateFile) ? readJson(stateFile) : {}
    const step = (review, notify = () => "notified", stopAfterRound, upload) => runOne({ root, config: project, previous: cursor().run, deadline,
        stopped: () => undefined, stopAfterRound, record: v => save(stateFile, v), review, notify, upload })
    return { root, first, cursor, commit, step, project }
}
function resultFor(opts, edit = () => {}) {
    const meta = readJson(path.join(opts.work, "..", "run.json")), r = exampleResult(meta.commit)
    edit(r)
    writeFixtureEvidence(opts.work, meta.commit)
    save(path.join(opts.work, "result.json"), r)
}
test("restart preserves the reviewer and snapshot; minor findings hand off once and then stop", async t => {
    const f = recoveryFixture(t)
    f.project.projectContext = "Review the standalone implementation."
    const stopAtBoundary = () => f.step(() => assert.fail("a graceful stop must not start a reviewer"), undefined, () => true)
    assert.deepEqual(await stopAtBoundary(), { stopReason: "stopped before the next round" })
    assert.deepEqual(fs.readdirSync(path.join(f.root, "runs")), [])
    let originalWork, originalId
    await assert.rejects(f.step(async o => {
        assert.ok(o.objective.startsWith("Review the standalone implementation.\n\n"))
        originalWork = o.work
        originalId = f.cursor().run
        o.checkpoint({ threadId: "chat-a", turnId: "last-turn", effort: "ultra", model: "mock" })
        fs.writeFileSync(path.join(o.work, "PROGRESS.md"), "Seeds 1–50 done. Resume at 51.")
        resultFor(o, r => r.findings.push(minorFinding("first-minor")))
        throw new Error("simulated outage before turn completion")
    }), /outage/)
    assert.equal(reportFiles(f.root).length, 0)
    const newer = f.commit("new upstream")
    f.project.projectContext = "Review the integrated implementation."
    const resumed = await f.step(async o => {
        assert.ok(o.objective.startsWith("Review the standalone implementation.\n\n"))
        assert.equal(o.work, originalWork)
        assert.equal(f.cursor().run, originalId)
        assert.equal(o.previousThread, "chat-a")
        assert.equal(o.savedTurn, "last-turn")
        assert.ok(o.recovering)
        assert.match(o.recoveryNote, /outage/)
        assert.match(read(path.join(o.work, "PROGRESS.md")), /51/)
        assert.equal(git(path.join(o.work, "..", "source"), "rev-parse", "HEAD"), f.first)
        assert.ok(o.hasResult())
    })
    assert.deepEqual(resumed, { verdict: "findings", roundInChat: 1 })
    const second = await f.step(async o => {
        assert.ok(o.objective.startsWith("Review the integrated implementation.\n\n"))
        assert.notEqual(o.work, originalWork)
        assert.equal(o.previousThread, "chat-a")
        assert.ok(!o.recovering)
        assert.equal(git(path.join(o.work, "..", "source"), "rev-parse", "HEAD"), newer)
        o.checkpoint({ threadId: o.previousThread, effort: "ultra", model: "mock" })
        // The important mechanism is already known. The only new one is minor.
        resultFor(o, r => r.findings.push(minorFinding("second-minor")))
        assert.ok(o.hasResult())
    })
    assert.deepEqual(second, { verdict: "no-new", roundInChat: 2 })
    assert.deepEqual(await stopAtBoundary(), { stopReason: "stopped before the next round" })
    assert.equal(reportFiles(f.root).length, 2)
    const third = await f.step(async o => {
        assert.equal(o.previousThread, undefined)
        o.checkpoint({ threadId: "chat-b", effort: "ultra", model: "mock" })
        resultFor(o, r => {
            r.findings = [minorFinding("third-minor")]
            r.verdict = "no-new"
        })
        assert.ok(o.hasResult())
    }, () => assert.fail("the terminal alert covers the final report"))
    assert.deepEqual(third, { verdict: "no-new", roundInChat: 1 })
    assert.deepEqual(nextRound(f.root, f.cursor().run), { concluded: true })
    assert.equal(reportFiles(f.root).length, 3)
})
test("recovery publishes an accepted round once and finishes its handoff without paying for another model turn", async t => {
    const f = recoveryFixture(t)
    await assert.rejects(f.step(o => {
        o.checkpoint({ threadId: "accepted", effort: "ultra", model: "mock" })
        resultFor(o)
        assert.ok(o.hasResult())
        throw new Error("lost power after validation")
    }), /lost power/)
    assert.equal(reportFiles(f.root).length, 0)
    const noReview = () => assert.fail("must preserve the accepted turn")
    await assert.rejects(f.step(noReview, () => { throw new Error("lost power in handoff") }), /handoff/)
    const files = reportFiles(f.root)
    assert.equal(files.length, 1)
    const original = read(files[0]), id = f.cursor().run
    fs.appendFileSync(path.join(f.root, "FINDINGS.md"), "| `share-one-decision` | implemented at commit | reviewer |\n")
    const archived = archive(f.root, path.basename(files[0]), "handled while the controller was offline")
    const pass = await f.step(noReview, () => assert.fail("archived reports are already handled"))
    assert.deepEqual(pass, { verdict: "findings", roundInChat: 1 })
    assert.equal(read(archived), original)
    assert.deepEqual(reportFiles(f.root), [])
    assert.deepEqual(nextRound(f.root, id), { roundInChat: 2, carryThread: "accepted" })
    assert.deepEqual(nextRound(f.root, id, id), { finished: { verdict: "findings", roundInChat: 1 } })
})

test("a changed draft after a disconnect needs a new successful turn", async t => {
    const f = recoveryFixture(t)
    let file
    await assert.rejects(f.step(o => {
        o.checkpoint({ threadId: "same", turnId: "proved", turnBase: "prior", model: "mock", effort: "ultra" })
        file = path.join(o.work, "result.json")
        resultFor(o)
        assert.ok(o.hasResult(true))
        throw new Error("lost the goal receipt")
    }), /goal receipt/)
    fs.appendFileSync(file, "\n")
    assert.deepEqual(reportFiles(f.root), [])
    await f.step(o => {
        assert.equal(o.previousThread, "same")
        assert.equal(o.savedTurn, null)
        assert.equal(o.turnBase, undefined)
        assert.equal(o.finishOnly, false)
        resultFor(o)
        assert.ok(o.hasResult())
    })
    assert.equal(reportFiles(f.root).length, 1)
})
test("error and first-round stop alerts are durable even when supervisor wake fails; an unclean exit is visible", t => {
    const root = fixture(t), file = path.join(root, "state", "last-alert.json")
    for (const [phase, reason] of [["failed", "transport unavailable"], ["converged", firstClean]]) {
        const receipt = terminalAlert(root, config, { phase, reason, run: "run-1" }, (_, message) => {
            assert.equal(readJson(file).delivery, "Pending")
            assert.ok(message.includes(reason))
            assert.match(message, /run-1/)
            throw new Error("offline")
        })
        assert.match(receipt, /offline/)
        assert.equal(readJson(file).reason, reason)
        assert.equal(readJson(file).phase, phase)
    }
    assert.match(stateLabel(false, {phase: "reviewing"}), /Interrupted/)
    assert.match(stateLabel(false, {phase: "failed"}), /error/)
    assert.match(stateLabel(false, {phase: "converged"}), /first round with no new important findings/)
    assert.equal(stateLabel(false, undefined), "Stopped")
})
test("native resume uses the saved reviewer, pins the selected effort and reuses acknowledged or live turns", async () => {
    const resumed = fakeReviewer({ previousThread: "saved", savedTurn: "t", recovering: true, effort: "high" })
    await resumed.run()
    assert.ok(!resumed.calls.some(([n]) => n === "thread/start"))
    const request = resumed.calls.find(([n]) => n === "thread/resume")[1]
    assert.equal(request.threadId, "saved")
    assert.equal(request.config.model_reasoning_effort, "high")
    const turn = resumed.calls.find(([n]) => n === "turn/start")[1]
    assert.equal(turn.cwd, "fixture/work")
    assert.equal(turn.effort, "high")
    assert.match(turn.input[0].text, /PROGRESS/)
    for (const [status, live] of [["completed", false], ["inProgress", true]]) {
        const saved = fakeReviewer({ previousThread: "saved", savedTurn: "t", recovering: true, latest: { id: "t", status }, live })
        await saved.run()
        assert.ok(!saved.calls.some(([n]) => n === "turn/start"))
    }
})
test("only a missing stored thread falls back to a new chat using the saved work directory", async () => {
    const disappeared = fakeReviewer({ previousThread: "lost", savedTurn: "t", recovering: true, resumeError: "no rollout found for thread id lost" })
    await disappeared.run()
    assert.ok(disappeared.calls.some(([n]) => n === "thread/start"))
    assert.equal(disappeared.checkpoints[0].roundInChat, 1)
    assert.equal(disappeared.checkpoints[0].replacedThread, "lost")
    const bad = fakeReviewer({ previousThread: "saved", resumeError: "authentication required" })
    await assert.rejects(bad.run, /authentication/)
    assert.ok(!bad.calls.some(([n]) => n === "thread/start"))
})

test("both campaign modes wait through long and repeated outages within the original stop window", async () => {
    function outage(detail) {
        return fakeReviewer({ onRequest(method, p, emit) {
            if (method !== "thread/goal/set" || p.status !== "active") return
            emit("error", { threadId: p.threadId, turnId: "test-turn", error: detail, willRetry: false })
            emit("turn/completed", { threadId: p.threadId, turn: { id: "test-turn", status: "failed" } })
            return { goal: { status: "active" } }
        } }).run()
    }
    const offline = [
        { message: "no connection", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } },
        { message: "upstream unavailable", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } },
        { message: "Authentication refresh failed", additionalDetails: "error sending request for url", codexErrorInfo: "other" },
    ]
    for (const mode of ["once", "start"]) {
        const waits = []
        const done = await campaign(mode, () => undefined, () => waits.length < 7
            ? outage(offline[waits.length % offline.length]) : { verdict: "no-new", roundInChat: 1 },
        (e, ms) => { assert.equal(e.retryable, true); waits.push(ms) })
        assert.deepEqual(waits, [5000, 10000, 20000, 40000, 60000, 60000, 60000])
        assert.equal(done, firstClean)
        for (const reason of ["abort requested", "time window ended"]) {
            let halt, attempts = 0
            assert.equal(await campaign(mode, () => halt, () => { attempts++; return outage(offline[0]) },
                () => { halt = reason }), reason)
            assert.equal(attempts, 1)
        }
    }
    for (const info of ["usageLimitExceeded", "unauthorized", "cyberPolicy", "bioPolicy", "misalignmentPolicyViolation",
        { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, { httpConnectionFailed: { httpStatusCode: 403 } }]) {
        await assert.rejects(campaign("start", () => undefined, () => outage({ message: "stream disconnected", codexErrorInfo: info }),
            () => assert.fail("permanent failure must surface")), e => e.retryable === false)
    }
    assert.match(stateLabel(true, { phase: "reconnecting" }), /Waiting to reconnect/)
})

test("a safety stop surfaces once even if the turn finished while disconnected", async () => {
    const message = "This content was flagged for possible cybersecurity risk."
    const stopped = fakeReviewer({ onRequest(method, params, emit) {
        if (method === "thread/goal/set" && params.status === "active")
            emit("error", { threadId: params.threadId, turnId: "test-turn", error: { message }, willRetry: true })
    } })
    await assert.rejects(stopped.run, error => error.retryable === false && error.message === message)
    const latest = { id: "this-turn", status: "failed", error: { message, codexErrorInfo: "cyberPolicy" } }
    const options = { previousThread: "saved", recovering: true, turnBase: "previous-turn", latest }
    const reconnect = fakeReviewer({ ...options, previousFailure: "stream disconnected" })
    await assert.rejects(reconnect.run, error => error.retryable === false && error.message === message)
    assert.ok(!reconnect.calls.some(([method]) => method === "turn/start"))
    assert.ok(reconnect.checkpoints.some(update => update.turnId === latest.id))
    const authorized = fakeReviewer({ ...options, savedTurn: latest.id, previousFailure: message })
    await authorized.run()
    assert.equal(authorized.calls.filter(([method]) => method === "turn/start").length, 1)
})

test("inspection follows one provider-native retry on its own live turn and never resubmits the review", async () => {
    const warning = { message: "provider safety decision", codex_error_info: "cyber_policy" }
    for (const outcome of ["completed", "second warning", "failed", "different turn", "lost status", "terminal"]) {
        const records = []
        const trial = fakeReviewer({ inspectSafety: (e, state) => records.push([e.safetyCode, state]), onRequest(method, p, emit) {
            const event = { threadId: "reviewer-only", turnId: "test-turn", error: warning, willRetry: outcome !== "terminal" }
            if (method === "thread/goal/set" && p.status === "active") {
                emit("error", event)
                return { goal: { status: "active" } }
            }
            if (method === "thread/turns/list") {
                if (outcome === "lost status") throw Object.assign(new Error("stream disconnected"), { retryable: true })
                if (outcome === "second warning") emit("error", event)
                if (outcome === "completed")
                    emit("turn/completed", { threadId: event.threadId, turn: { id: event.turnId, status: "completed" } })
                return { data: [{ id: outcome === "different turn" ? "other" : event.turnId,
                    status: outcome === "failed" ? "failed" : "inProgress" }] }
            }
        } })
        if (outcome === "completed") await trial.run()
        else await assert.rejects(trial.run, e => e.safetyCode === "cyber_policy" && e.retryable === false)
        assert.equal(trial.calls.filter(([method]) => method === "turn/start").length, 1)
        assert.equal(trial.calls.filter(([method]) => method === "thread/turns/list").length, outcome === "terminal" ? 0 : 1)
        assert.equal(records.length, outcome === "terminal" ? 0 : outcome === "completed" ? 2 : 1)
    }
    const nativeSafetyCheck = { turn: "old", message: warning.message, code: "cyber_policy" }
    const reboot = fakeReviewer({ previousThread: "saved", recovering: true, savedTurn: "old", nativeSafetyCheck,
        previousFailure: "stream disconnected", latest: { id: "old", status: "failed", error: warning } })
    await assert.rejects(reboot.run, e => e.safetyCode === "cyber_policy")
    assert.ok(!reboot.calls.some(([method]) => method === "turn/start"))
    const live = fakeReviewer({ previousThread: "saved", recovering: true, savedTurn: "old", nativeSafetyCheck, live: true,
        latest: { id: "old", status: "inProgress" }, onRequest(method, p, emit) {
            if (method === "thread/goal/get") {
                emit("turn/completed", { threadId: p.threadId, turn: { id: "old", status: "completed" } })
                return { goal: { status: "complete" } }
            }
        } })
    await live.run()
    assert.ok(!live.calls.some(([method, p]) => method === "turn/start" || (method === "thread/goal/set" && p.status === "active")))
})

test("the incident log groups matching activities, keeps each turn, and stays outside report publication", async t => {
    const f = recoveryFixture(t)
    const error = Object.assign(new Error("provider decision"), { retryable: false, safetyCode: "cyber_policy" })
    await assert.rejects(f.step(o => {
        fs.writeFileSync(path.join(o.work, "PROGRESS.md"), "Current check: Last element of concat\n")
        o.checkpoint({ threadId: "thread", turnId: "first", model: "fixture" })
        throw error
    }), /provider decision/)
    const meta = readJson(path.join(f.root, "runs", f.cursor().run, "run.json"))
    assert.match(read(path.join(f.root, "INCOMPLETE.md")), /Last element of concat/)
    const event = { project: f.project.name, code: error.safetyCode, message: error.message, outcome: "Stopped" }
    recordIncident(f.root, meta, event)
    recordIncident(f.root, meta, { ...event, turn: "second" })
    recordIncident(f.root, meta, { ...event, turn: "third", activity: "Cursor return" })
    const log = incidentLog(f.root)
    assert.equal(read(path.join(f.root, "INCIDENTS.md")), log)
    assert.equal(log.match(/^## /gm).length, 2)
    assert.match(log, /2 occurrences/)
    assert.match(log, /Turn `first`/)
    assert.match(log, /Turn `second`/)
    const id = log.split("## Last element of concat")[1].match(/Case `([a-f0-9]+)`/)[1]
    markIncidentSent(f.root, id)
    recordIncident(f.root, meta, { ...event, turn: "fourth" })
    const after = incidentLog(f.root)
    assert.equal(after.match(/Feedback pending/g).length, 1)
    assert.equal(after.match(/Marked sent /g).length, 1)
    assert.match(after, /3 occurrences/)
    assert.throws(() => markIncidentSent(f.root, "bad"), /case ID/)
    const work = path.join(f.root, "runs", meta.id, "work")
    fs.writeFileSync(path.join(work, "PROGRESS.md"), "No activity label in this older round.")
    save(path.join(work, "trial.json"), { version: 1, commit: meta.commit, patch: "a".repeat(64), untracked: false,
        probeHash: "b".repeat(64), case: "rear", points: { correct: { pass: true }, early: { pass: false } } })
    recordIncident(f.root, meta, { ...event, turn: "fifth", outcome: "Codex announced a retry" })
    recordIncident(f.root, meta, { ...event, turn: "fifth", outcome: "Codex completed the same turn" })
    recordIncident(f.root, meta, { ...event, turn: "sixth" })
    const receiptCase = incidentLog(f.root).split("## Last saved check in trial.json")[1].split("\n## ")[0]
    assert.match(receiptCase, /2 occurrences/)
    assert.match(receiptCase, /modified checkout of .* passed 1\/2 checkpoints/)
    assert.match(receiptCase, /Codex completed the same turn/)
    assert.deepEqual(reportFiles(f.root), [])
    const note = path.join(work, "..", "EVIDENCE-NOTE.md")
    fs.writeFileSync(note, "Independent assessment brief.")
    const index = writeIncompleteLog(f.root)
    assert.equal(index.match(/^## /gm).length, 1)
    assert.match(index, /trial\.json.+1\/2 passing checkpoints on a changed checkout/)
    assert.match(index, /EVIDENCE-NOTE\.md/)
    assert.equal(writeIncompleteLog(f.root), index)
    const nextCommit = f.commit("separate question")
    await assert.rejects(runOne({ root: f.root, config: f.project, deadline: Date.now() + 60000,
        stopped: () => undefined, record: () => {}, review: o => {
            assert.equal(o.previousThread, undefined)
            assert.notEqual(o.work, work)
            assert.match(o.objective, new RegExp(nextCommit))
            assert.match(read(path.join(o.work, "BRIEF.md")), /INCOMPLETE\.md.+Choose an independent question/)
            throw new Error("observed fresh round")
        } }), /observed fresh round/)
    fs.writeFileSync(path.join(work, "..", "ASSESSMENT.md"), "Assessment returned.")
    assert.match(writeIncompleteLog(f.root), /Recorded assessment/)
    const published = "<!-- codex-review " + JSON.stringify({ id: meta.id, verdict: "no-new" }) + " -->\n"
    fs.writeFileSync(path.join(f.root, "reports", "finished", meta.id + ".md"), published)
    const closed = writeIncompleteLog(f.root)
    assert.match(closed, /No outstanding handoffs/)
    assert.match(closed, /Rounds that later published/)
    assert.ok(!closed.includes("trial.json"))
    assert.equal(read(note), "Independent assessment brief.")
})

test("incident feedback sends one opted-in terminal cybersecurity case and preserves the original stop", async t => {
    const f = recoveryFixture(t), sends = []
    f.project.projectContext = "A local language implementation."
    async function stop(turn, label, code, upload = async p => { sends.push(p); return { threadId: p.threadId } }) {
        const error = Object.assign(new Error("provider decision"), { retryable: false, safetyCode: code, turn })
        await assert.rejects(f.step(o => {
            o.checkpoint({ threadId: "reviewer", turnId: turn, model: "fixture" })
            fs.writeFileSync(path.join(o.work, "PROGRESS.md"), label ? "Current check: " + label + "\nprivate notes below" : "private notes")
            if (code) o.inspectSafety(error, "Codex announced a retry")
            assert.ok(sends.every(p => !p.reason.includes("turn " + turn + ".")))
            throw error
        }, undefined, undefined, upload), e => e === error && e.retryable === false)
        return error
    }
    await stop("opt-out", "Last Array element", "cyber_policy")
    assert.equal(sends.length, 0)
    f.project.autoSubmitFeedback = true
    await stop("one", "Last Array element", "cyber_policy")
    await stop("two", "LAST  Array element", "cyber_policy")
    await stop("unknown", "", "cyber_policy")
    await stop("other-policy", "Different decision", "bio_policy")
    await stop("ordinary", "Different failure")
    assert.equal(sends.length, 1)
    const [params] = sends, id = /Local feedback case ([a-f0-9]{12})/.exec(params.reason)[1]
    assert.deepEqual(params, { classification: "bug", reason: params.reason, threadId: "reviewer", includeLogs: false, extraLogFiles: [] })
    for (const expected of [f.project.projectContext, f.first, "Last Array element", "turn one.", "Stopped."]) assert.ok(params.reason.includes(expected))
    assert.ok(!params.reason.includes("private notes") && !params.reason.includes(f.root))
    assert.match(incidentLog(f.root), /Case context needs review/)
    assert.match(previewIncident(f.root, id), /turn two\./)
    assert.match(await submitIncident(f.root, id, assert.fail), /Already sent/)
    const failure = await stop("lost", "Different query", "cyber_policy", async () => { throw new Error("reply lost") })
    assert.equal(failure.feedbackError, "reply lost")
    assert.equal(readJson(path.join(f.root, "runs", f.cursor().run, "run.json")).feedbackError, "reply lost")
    assert.match(incidentLog(f.root), /Upload awaiting confirmation/)
    assert.deepEqual(reportFiles(f.root), [])
})

test("incident delivery survives competing senders, a missing acknowledgment, and failure before upload", async t => {
    const root = fixture(t), meta = { id: "run", commit: "a".repeat(40), threadId: "thread" }
    function report(activity) {
        return recordIncident(root, meta, { project: "Test", code: "cyber_policy", historical: true, activity, turn: activity,
            at: "2026-12-01T10:00:00.000Z", message: "provider decision", outcome: "Stopped" }).caseKey
    }
    const first = report("Array result"), next = report("Array cursor"), lost = report("Array length")
    let release
    const sending = submitIncident(root, first, p => {
        assert.equal(p.reason, previewIncident(root, first))
        return new Promise(resolve => { release = resolve })
    })
    assert.match(await submitIncident(root, first, assert.fail), /awaits confirmation/)
    release({ threadId: "thread" })
    assert.match(await sending, /acknowledged/)
    assert.match(await submitIncident(root, first, assert.fail), /Already sent/)
    assert.throws(() => previewIncident(root, "bad id"), /case ID/)
    await assert.rejects(submitIncident(root, next, () => { throw Object.assign(new Error("could not initialize"), { beforeUpload: true }) }), /initialize/)
    assert.match(await submitIncident(root, next, p => ({ threadId: p.threadId })), /acknowledged/)
    await assert.rejects(submitIncident(root, lost, () => ({ threadId: "another thread" })), /did not acknowledge/)
    assert.match(await submitIncident(root, lost, assert.fail), /awaits confirmation/)
    assert.equal(incidentLog(root).match(/Codex acknowledged /g).length, 2)
})

test("incident grouping recognizes a previously reported check and holds conflicting descriptions for review", t => {
    const root = fixture(t), meta = { id: "run", commit: "a".repeat(40), threadId: "thread" }
    const work = path.join(root, "runs", meta.id, "work")
    fs.mkdirSync(work, { recursive: true })
    save(path.join(work, "check.json"), { version: 1, commit: meta.commit, untracked: false, probeHash: "b".repeat(64),
        case: "rear", points: { visible: { pass: true }, early: { pass: false } } })
    function record(turn, activity) {
        return recordIncident(root, meta, { turn, activity, project: "Test", code: "cyber_policy", message: "provider decision", outcome: "Stopped" })
    }
    const named = record("one", "Read the last element")
    markIncidentSent(root, named.caseKey)
    const repeated = record("two")
    assert.equal(repeated.caseKey, named.caseKey)
    assert.equal(repeated.activity, named.activity)
    assert.match(previewIncident(root, named.caseKey), /1 of 2 checkpoints/)
    const conflicting = record("three", "Read the cursor")
    assert.notEqual(conflicting.caseKey, named.caseKey)
    assert.equal(conflicting.grouped, false)
    assert.equal(record("four", conflicting.activity).grouped, false)
    assert.equal(record("five").grouped, false)
})

test("a lost start reply adopts only turns after this round's saved boundary", async () => {
    for (const [id, status, expectStart] of [["prior-round", "completed", true], ["this-round", "completed", false], ["this-round", "inProgress", false]]) {
        const r = fakeReviewer({ previousThread: "same-thread", recovering: true, turnBase: "prior-round",
            latest: { id, status }, live: status === "inProgress" })
        await r.run()
        assert.equal(r.calls.some(([name]) => name === "turn/start"), expectStart)
    }
    const r = fakeReviewer({ previousThread: "saved", savedTurn: "t", recovering: true, latest: { id: "t", status: "inProgress" }, live: true,
        onRequest(name, params, emit) {
            if (name === "thread/resume") emit("turn/completed", { threadId: params.threadId, turn: { id: "t", status: "completed" } })
        } })
    await r.run()
    assert.ok(!r.calls.some(([name]) => name === "turn/start" || name === "thread/goal/set"))
    const old = fakeReviewer({ previousThread: "saved", recovering: true, latest: { id: "legacy", status: "inProgress" }, live: true,
        onRequest(name) { if (name === "thread/goal/get") return { goal: { objective: "offline fixture", status: "active" } } } })
    await old.run()
    assert.ok(!old.calls.some(([name]) => name === "turn/start"))

    const stale = fakeReviewer({ previousThread: "saved", recovering: true, turnBase: "old", latest: { id: "old", status: "completed" },
        onRequest(name, p, emit) {
            if (name === "turn/start") emit("turn/completed", { threadId: p.threadId, turn: { id: "old", status: "failed" } })
        } })
    await stale.run()
    assert.equal(stale.calls.filter(([name]) => name === "turn/start").length, 1)
})

test("a silent transport reconciles a lost completion without interrupting a healthy long probe", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] })
    let remoteStatus = "inProgress", checks = 0
    const r = fakeReviewer({ onRequest(method, p) {
        if (method === "thread/goal/set" && p.status === "active") return { goal: { status: "active" } }
        if (method === "thread/turns/list") { checks++; return { data: [{ id: "test-turn", status: remoteStatus }] } }
        if (method === "thread/read") return { thread: { status: { type: "active" } } }
    } })
    const finished = r.run()
    await new Promise(setImmediate)
    t.mock.timers.tick(61000)
    await new Promise(setImmediate)
    assert.equal(checks, 1)
    assert.ok(!r.closed())
    remoteStatus = "completed"
    t.mock.timers.tick(61000)
    await finished
    assert.equal(checks, 2)
    assert.equal(r.calls.filter(([name]) => name === "turn/start").length, 1)
    assert.ok(!r.calls.some(([name]) => name === "turn/interrupt"))
})

test("a stalled native reconnect yields the saved turn, while a silent RPC honors timeout and stop", async t => {
    const root = temporary(t)
    fs.writeFileSync(path.join(root, "app-server"), `require("node:readline").createInterface({input:process.stdin}).on("line", line => {
        const r = JSON.parse(line)
        if (r.method === "initialize") console.log(JSON.stringify({id:r.id,result:{}}))
    })`)
    let halt
    const rpc = rpcClient(process.execPath, root, path.join(root, "log"), () => halt)
    try {
        await rpc.request("initialize", {})
        await assert.rejects(rpc.request("thread/read", {}, 40), e => e.retryable && /No reply/.test(e.message))
        const pending = rpc.request("thread/resume", {})
        halt = "abort requested"
        await assert.rejects(pending, /abort requested/)
    } finally { await rpc.close() }

    t.mock.timers.enable({ apis: ["Date", "setTimeout"] })
    const r = fakeReviewer({ onRequest(method, p, emit) {
        if (method === "thread/goal/set" && p.status === "active") {
            emit("error", { threadId: p.threadId, turnId: "test-turn", willRetry: true,
                error: { message: "native retry", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: null } } } })
            return { goal: { status: "active" } }
        }
        if (method === "thread/turns/list") return { data: [{ id: "test-turn", status: "inProgress" }] }
        if (method === "thread/read") return { thread: { status: { type: "active" } } }
    } })
    const done = assert.rejects(r.run(), e => e.retryable && e.message === "native retry")
    await new Promise(setImmediate)
    t.mock.timers.tick(91000)
    await done
    assert.ok(!r.calls.some(([method]) => method === "turn/interrupt"))
})

test("a roaming laptop resumes the same round across DNS loss, a dropped stream and lost RPC replies", { timeout: processTestTimeout(20000) }, async t => {
    const f = recoveryFixture(t), waits = []
    let work, id
    // Node runs this local stdio peer in place of the Codex executable.
    const server = `
const fs = require("node:fs")
const readline = require("node:readline")
const file = "peer.json", s = JSON.parse(fs.readFileSync(file))
const save = () => fs.writeFileSync(file, JSON.stringify(s))
s.sessions++; save()
const send = m => console.log(JSON.stringify(m))
readline.createInterface({input:process.stdin}).on("line", line => {
    const {id, method, params} = JSON.parse(line)
    if (id === undefined) return
    let result = {}
    if (method === "account/read") result.account = {type:"chatgpt"}
    if (method === "thread/start" || method === "thread/resume") {
        if (s.sessions === 2) return send({id, error:{code:-32603, message:"host not found"}})
        if (method === "thread/start") s.threads++
        result = {thread:{id:"one",status:{type:s.status === "inProgress" ? "active" : "idle"}},
            reasoningEffort:"ultra", model:"fixture", initialTurnsPage:{data:s.turns ? [{id:"t"+s.turns,status:s.status}] : []}}
    }
    if (method === "turn/start") {
        s.turns++
        if (s.turns === 1) {
            s.status = "inProgress"
            fs.writeFileSync("PROGRESS.md", "Resume at seed 51")
        } else {
            s.reused = params.input[0].text.includes("PROGRESS.md") && fs.readFileSync("PROGRESS.md","utf8").includes("51")
            fs.copyFileSync("ready-result.json","result.json")
            s.status = "completed"
        }
        save()
        process.exit(73) // Input accepted, but no notification or reply reached the client.
    }
    if (method === "thread/goal/set") {
        s.goal = {status:params.status, objective:params.objective ?? s.goal.objective}
        if (params.status === "complete") { s.completions++; save(); process.exit(74) }
        s.status = "failed"
        send({method:"error",params:{threadId:"one",turnId:"t1",willRetry:false,
            error:{message:"stream lost",codexErrorInfo:{responseStreamDisconnected:{httpStatusCode:null}}}}})
        send({method:"turn/completed",params:{threadId:"one",turn:{id:"t1",status:"failed"}}})
        result.goal = s.goal
    }
    if (method === "thread/goal/get") result.goal = s.goal
    save()
    send({id,result})
})`
    const done = await campaign("once", () => undefined, () => f.step(o => {
        if (!work) {
            work = o.work
            id = f.cursor().run
            resultFor(o)
            fs.renameSync(path.join(work, "result.json"), path.join(work, "ready-result.json"))
            save(path.join(work, "peer.json"), { sessions: 0, threads: 0, turns: 0, completions: 0 })
            fs.writeFileSync(path.join(work, "app-server"), server)
        }
        assert.equal(o.work, work)
        assert.equal(f.cursor().run, id)
        assert.equal(f.cursor().commit, f.first)
        return reviewRound({ ...o, binary: process.execPath })
    }), (e, ms) => {
        assert.equal(e.retryable, true)
        assert.deepEqual(reportFiles(f.root), [])
        waits.push(ms)
        assert.ok(waits.length <= 5, e.message)
        if (waits.length === 1) f.commit("changed during disconnection")
    })
    assert.equal(done, "single round complete")
    assert.deepEqual(waits, [5000, 10000, 20000, 40000, 60000])
    const peer = readJson(path.join(work, "peer.json"))
    assert.deepEqual([peer.sessions, peer.threads, peer.turns, peer.completions, peer.reused], [6, 1, 2, 1, true])
    assert.equal(reportFiles(f.root).length, 1)
    assert.equal(readJson(path.join(work, "..", "run.json")).handoffComplete, true)
})

function commandFixture(t) {
    const f = recoveryFixture(t), root = f.root, script = path.join(root, "audit.mjs")
    for (const name of ["audit.mjs", "reports.mjs", "evidence.mjs", "incidents.mjs"]) fs.copyFileSync(fileURLToPath(new URL(name, import.meta.url)), path.join(root, name))
    save(path.join(root, "settings.json"), { ...config, repo: path.join(root, "upstream"), codex: process.execPath,
        supervisor: "offline-test", effort: "ultra", roundMinutes: 5, lenses: ["one"] })
    save(path.join(root, "template.json"), exampleResult())
    save(path.join(root, "artifacts.json"), fixtureEvidence(sha))
    // Only the fake reviewer and a local receipt writer run in this copy.
    fs.writeFileSync(path.join(root, "queue"), "require('node:fs').appendFileSync('mock-messages.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n')")
    function reviewer(body) {
        fs.writeFileSync(path.join(root, "reviewer.mjs"), [
            "import fs from 'node:fs'", "import path from 'node:path'", "import {fileURLToPath} from 'node:url'",
            "const root = path.dirname(fileURLToPath(import.meta.url))", "export async function reviewRound(o) {", body,
            " const r = JSON.parse(fs.readFileSync(path.join(root, 'template.json')))",
            " r.commit = JSON.parse(fs.readFileSync(path.join(o.work, '..', 'run.json'))).commit;",
            " if (!fs.existsSync(path.join(root, 'important'))) {r.verdict = 'no-new'; r.findings[0].importance = 'minor'}",
            " else r.findings[0].key = fs.readFileSync(path.join(root, 'important'), 'utf8')",
            " for (const [name, contents] of Object.entries(JSON.parse(fs.readFileSync(path.join(root, 'artifacts.json'))))) fs.writeFileSync(path.join(o.work,name), contents.replaceAll('a'.repeat(40),r.commit));",
            " fs.writeFileSync(path.join(o.work, 'result.json'), JSON.stringify(r));",
            " if (!o.hasResult()) throw new Error('missing validation')",
            "}"
        ].join("\n"))
    }
    function command(...args) {
        const r = spawnSync(process.execPath, [script, ...args], { cwd: root, windowsHide: true, encoding: "utf8", timeout: 13000 })
        if (r.error) throw r.error
        return { code: r.status, text: r.stdout + r.stderr }
    }
    function ok(...args) {
        const r = command(...args)
        assert.equal(r.code, 0, r.text)
        return r.text
    }
    async function waitStatus(label, matches = () => true) {
        const end = Date.now() + processTestTimeout(9000)
        let s
        do {
            s = ok("status")
            if (s.startsWith(label) && matches(s)) return s
            await new Promise(done => setTimeout(done, 100))
        } while (Date.now() < end)
        assert.fail("Expected " + label + ", got " + s)
    }
    return { ...f, command, ok, waitStatus, reviewer }
}

test("public commands recover a saved round, deliver alerts and honor graceful stop or immediate abort", { timeout: processTestTimeout(35000) }, async t => {
    const f = commandFixture(t), { root, command, ok, waitStatus } = f
    fs.appendFileSync(path.join(root, "queue"), `
        const reason = require("node:fs").existsSync("force-error")
            ? "start a local daemon or specify a server with --remote"
            : "thread/resume failed: thread offline-test already has an active writer (code -32600)"
        console.error("Warning: message was queued, but could not resume thread offline-test: " + reason)
    `)
    f.reviewer(`
        const state = path.join(root, 'outage'), journal = path.join(o.work, 'PROGRESS.md')
        if (fs.existsSync(path.join(root, 'force-error'))) throw new Error('authentication failure from offline fixture')
        if (fs.existsSync(path.join(root, 'offline'))) {
            o.checkpoint({threadId:'survivor',turnId:'turn-1',phase:'reviewing',effort:o.effort,model:'mock'})
            fs.writeFileSync(journal,'Continue at seed 51.'); fs.writeFileSync(state,o.work)
            throw Object.assign(new Error('DNS unavailable'), {retryable:true})
        }
        if (fs.existsSync(path.join(root, 'crash-once'))) {fs.unlinkSync(path.join(root, 'crash-once')); process.exit(73)}
        if (!fs.existsSync(state)) {
            o.checkpoint({threadId:'survivor',turnId:'turn-1',phase:'reviewing',effort:o.effort,model:'mock'})
            fs.writeFileSync(journal, 'Continue at seed 51.'); fs.writeFileSync(state, o.work); process.exit(73)
        }
        if (!o.recovering || o.previousThread !== 'survivor' || fs.readFileSync(state, 'utf8') !== o.work || !fs.readFileSync(journal, 'utf8').includes('51')) throw new Error('lost the recovery checkpoint')
    `)
    try {
        ok("start", "--hours", "0.03")
        await waitStatus("Interrupted")
        const old = readJson(path.join(root, "state", "controller.json"))
        assert.equal(old.phase, "reviewing")
        assert.ok(!fs.existsSync(path.join(root, "state", "last-alert.json")))
        f.commit("committed during outage")
        ok("start")
        const done = await waitStatus("Stopped after a first round with no new important findings")
        assert.ok(done.includes(firstClean))
        const state = readJson(path.join(root, "state", "controller.json"))
        assert.equal(state.run, old.run)
        assert.equal(state.commit, f.first)
        assert.equal(state.until, old.until)
        assert.equal(reportFiles(root).length, 1)
        assert.match(read(reportFiles(root)[0]), /campaign's stop condition/)
        assert.match(ok("findings"), /minor simplification \| share-one-decision/)
        assert.match(ok("check", old.run), /Evidence checks passed/)
        assert.equal(readJson(path.join(root, "state", "last-alert.json")).phase, "converged")
        assert.match(command("start").text, /--new/)
        fs.writeFileSync(path.join(root, "force-error"), "yes")
        ok("start", "--new", "--hours", "0.03")
        const failed = await waitStatus("Stopped on error")
        assert.match(failed, /authentication failure from offline fixture/)
        const alert = readJson(path.join(root, "state", "last-alert.json"))
        assert.notEqual(alert.run, old.run)
        assert.equal(alert.phase, "failed")
        assert.match(alert.delivery, /wake warning.*start a local daemon/s)
        const messages = read(path.join(root, "mock-messages.jsonl")).trim().split("\n")
        assert.equal(messages.length, 2)
        assert.ok(messages[0].includes(firstClean))
        assert.match(messages[1], /authentication failure from offline fixture/)

        fs.rmSync(path.join(root, "force-error"))
        fs.writeFileSync(path.join(root, "offline"), "yes")
        fs.writeFileSync(path.join(root, "important"), "important-after-reconnect")
        ok("once", "--new", "--hours", "0.03")
        const waiting = await waitStatus("Waiting to reconnect")
        assert.match(waiting, /DNS unavailable/)
        assert.match(waiting, /Next attempt/)
        const controller = path.join(root, "state", "controller.json")
        const one = readJson(controller)
        assert.match(command("start").text, /already running/)
        ok("stop")
        ok("abort")
        assert.equal(readJson(controller).reason, "abort requested")
        assert.equal(reportFiles(root).length, 1)
        fs.rmSync(path.join(root, "offline"))
        ok("resume")
        assert.match(await waitStatus("Stopped"), /single round complete/)
        const settled = readJson(controller)
        assert.equal(settled.run, one.run)
        assert.equal(settled.mode, "once")
        assert.equal(settled.until, one.until)
        assert.equal(reportFiles(root).length, 2)
        assert.match(readJson(path.join(root, "state", "notification.json")).receipt, /client that has the thread open/)

        // The report was handed off just before the laptop lost power.
        save(controller, { ...settled, phase: "published", ended: null, reason: null })
        ok("resume")
        assert.match(await waitStatus("Stopped"), /single round complete/)
        assert.equal(readJson(controller).run, one.run)
        assert.equal(reportFiles(root).length, 2)

        // An important finding would normally repeat this reviewer. A graceful
        // stop has to survive the outage and restart, then end after publication.
        assert.match(ok("stop"), /already stopped/i)
        fs.writeFileSync(path.join(root, "important"), "important-in-final-round")
        fs.writeFileSync(path.join(root, "offline"), "yes")
        ok("start", "--new", "--hours", "0.03")
        await waitStatus("Waiting to reconnect")
        const finalRun = readJson(controller).run
        assert.match(command("stop", "--now").text, /abort to interrupt it now/)
        assert.doesNotMatch(ok("status"), /Will stop before starting another round/)
        assert.match(ok("stop"), /current round can finish/)
        ok("stop")
        assert.match(ok("status"), /Will stop before starting another round/)
        assert.equal(reportFiles(root).length, 2)
        fs.writeFileSync(path.join(root, "crash-once"), "yes")
        fs.rmSync(path.join(root, "offline"))
        await waitStatus("Interrupted")
        ok("resume")
        await waitStatus("Stopped")
        assert.equal(readJson(controller).reason, "stopped before the next round")
        assert.equal(readJson(controller).run, finalRun)
        assert.equal(reportFiles(root).length, 3)
        assert.deepEqual(publishedReport(root, finalRun).keys, ["important-in-final-round"])
        assert.equal(readJson(path.join(root, "runs", finalRun, "run.json")).handoffComplete, true)
        assert.equal(read(path.join(root, "mock-messages.jsonl")).trim().split("\n").length, 3)

        // A subsequent explicit resume can advance to the next round.
        fs.writeFileSync(path.join(root, "offline"), "yes")
        ok("resume")
        await waitStatus("Waiting to reconnect")
        assert.notEqual(readJson(controller).run, finalRun)
    } finally { ok("abort") }
})

test("a graceful restart loads edited files after publication and a fractional stop survives an offline restart", { timeout: processTestTimeout(30000) }, async t => {
    const { root, commit, reviewer, command, ok, waitStatus } = commandFixture(t)
    const controllerFile = path.join(root, "state", "controller.json"), profile = path.join(root, "settings.json")
    function install(version) {
        reviewer(`
            const version = ${JSON.stringify(version)}
            const observed = { work: o.work, effort: o.effort, previousThread: o.previousThread,
                instructions: fs.readFileSync(path.join(o.work, "REVIEW.md"), "utf8"), pid: process.pid }
            fs.writeFileSync(path.join(root, version + ".json"), JSON.stringify(observed))
            o.checkpoint({threadId:"same-reviewer",phase:"reviewing",effort:o.effort,model:"offline"})
            while (!fs.existsSync(path.join(o.work, "release"))) {
                if (o.stopped()) throw new Error(o.stopped())
                const crash = path.join(o.work, "power-loss")
                if (fs.existsSync(crash)) { fs.unlinkSync(crash); process.exit(73) }
                await new Promise(done => setTimeout(done, 20))
            }
        `)
    }
    const observed = async version => {
        const file = path.join(root, version + ".json")
        await waitStatus("Running", () => fs.existsSync(file))
        return readJson(file)
    }
    const release = round => fs.writeFileSync(path.join(round.work, "release"), "")
    const important = key => fs.writeFileSync(path.join(root, "important"), key)
    try {
        install("original")
        assert.match(command("start", "--stop-after-hours", "0").text, /positive hours/)
        assert.match(command("start", "--hours", "4", "--stop-after-hours", "4.5").text, /one time window/)
        assert.match(command("start", "--effort", "").text, /reasoning level/)
        assert.equal(fs.existsSync(controllerFile), false)
        const before = Date.now()
        assert.match(ok("start", "--stop-after-hours", "4.5"), /Graceful stop/)
        const first = await observed("original"), initial = readJson(controllerFile)
        assert.equal(initial.graceful, true)
        assert.ok(Date.parse(initial.until) >= before + 4.5 * 3600000 && Date.parse(initial.until) <= Date.now() + 4.5 * 3600000)
        assert.equal(first.effort, "ultra")
        ok("restart")
        assert.match(ok("status"), /Restart requested after the current round/)
        // Edits after the restart command must reach the replacement.
        install("updated")
        save(profile, { ...readJson(profile), effort: "medium", supervisor: "new-supervisor" })
        fs.writeFileSync(path.join(root, "REVIEW.md"), "Review the revised contract.")
        const secondCommit = commit("updated target")
        assert.equal(reportFiles(root).length, 0)
        important("before-restart")
        release(first)
        const second = await observed("updated")
        assert.notEqual(second.pid, first.pid)
        assert.equal(second.effort, "medium")
        assert.equal(second.instructions, "Review the revised contract.")
        assert.equal(second.previousThread, "same-reviewer")
        assert.equal(readJson(controllerFile).commit, secondCommit)
        assert.equal(readJson(controllerFile).until, initial.until)
        assert.equal(readJson(path.join(first.work, "..", "run.json")).handoffComplete, true)
        assert.equal(reportFiles(root).length, 1)
        ok("restart", "--effort", "high", "--hours", "0.5")
        install("final")
        important("after-restart")
        release(second)
        const last = await observed("final"), finalRun = readJson(controllerFile).run
        assert.equal(last.effort, "high")
        assert.equal(readJson(controllerFile).graceful, false)
        assert.equal(reportFiles(root).length, 2)
        const recipients = read(path.join(root, "mock-messages.jsonl")).trim().split("\n").map(line => {
            const args = JSON.parse(line)
            return args[args.indexOf("--thread") + 1]
        })
        assert.deepEqual(recipients, ["offline-test", "new-supervisor"])
        ok("stop", "--after-hours", ".000005")
        await waitStatus("Running", s => s.includes("Will stop before starting another round"))
        assert.equal(reportFiles(root).length, 2)
        fs.writeFileSync(path.join(last.work, "power-loss"), "")
        await waitStatus("Interrupted")
        ok("resume", "--effort", "low")
        await waitStatus("Running", s => s.includes("Round reasoning effort high"))
        assert.equal(readJson(controllerFile).run, finalRun)
        assert.equal(readJson(controllerFile).graceful, true)
        important("finish-after-cutoff")
        release(last)
        assert.match(await waitStatus("Stopped"), /stopped before the next round/)
        assert.equal(readJson(controllerFile).run, finalRun)
        assert.equal(reportFiles(root).length, 3)
        assert.equal(readJson(path.join(last.work, "..", "run.json")).handoffComplete, true)

        install("cancel")
        ok("resume", "--stop-after-hours", "1")
        const cancel = await observed("cancel")
        assert.equal(cancel.effort, "low")
        ok("restart")
        ok("stop")
        assert.doesNotMatch(ok("status"), /Restart requested/)
        important("cancel-restart")
        release(cancel)
        assert.match(await waitStatus("Stopped"), /stopped before the next round/)
        assert.equal(reportFiles(root).length, 4)
    } finally { ok("abort") }
})

test("an explicit restart survives a reboot and starts one more round after a clean verdict or single-round completion", { timeout: processTestTimeout(22000) }, async t => {
    const { root, reviewer, ok, waitStatus } = commandFixture(t)
    const cursor = () => readJson(path.join(root, "state", "controller.json"))
    reviewer(`
        o.checkpoint({threadId:"reviewer",phase:"reviewing",model:"mock",effort:o.effort})
        while (!fs.existsSync(path.join(o.work, "release"))) {
            if (o.stopped()) throw new Error(o.stopped())
            const crash = path.join(o.work, "power-loss")
            if (fs.existsSync(crash)) { fs.unlinkSync(crash); process.exit(73) }
            await new Promise(done => setTimeout(done, 20))
        }
    `)
    const touch = (id, file) => fs.writeFileSync(path.join(root, "runs", id, "work", file), "")
    try {
        for (const important of [false, true]) {
            if (important) fs.writeFileSync(path.join(root, "important"), "important-before-restart")
            ok("once", "--new", "--effort", "medium")
            await waitStatus("Running", () => cursor().phase === "reviewing")
            const first = cursor().run
            ok("restart", "--effort", "low")
            touch(first, "power-loss")
            await waitStatus("Interrupted")
            ok("resume")
            await waitStatus("Running", s => s.includes("Restart requested") && s.includes("Round reasoning effort medium"))
            const profile = path.join(root, "settings.json"), settingsBefore = read(profile)
            if (!important) fs.writeFileSync(profile, "{unfinished edit")
            touch(first, "release")
            if (!important) {
                await waitStatus("Stopped on error", s => s.includes("Restart failed"))
                assert.equal(reportFiles(root).length, 1)
                fs.writeFileSync(profile, settingsBefore)
                ok("resume")
            }
            await waitStatus("Running", () => cursor().phase === "reviewing" && cursor().run !== first)
            const second = cursor().run, info = readJson(path.join(root, "runs", second, "run.json"))
            assert.equal(cursor().mode, "once")
            assert.equal(info.effort, "low")
            assert.equal(info.roundInChat, important ? 2 : 1)
            assert.equal(info.carryThread, important ? "reviewer" : undefined)
            touch(second, "release")
            await waitStatus("Stopped", () => cursor().run === second)
            assert.equal(reportFiles(root).length, important ? 4 : 2)
        }
    } finally { ok("abort") }
})

test("switch a running single round to repeating reviews at publication, honoring convergence and stop", { timeout: processTestTimeout(40000) }, async t => {
    const { root, reviewer, ok, waitStatus } = commandFixture(t)
    const state = () => readJson(path.join(root, "state", "controller.json"))
    const release = id => fs.writeFileSync(path.join(root, "runs", id, "work", "release"), "")
    const important = path.join(root, "important")
    reviewer(`
        o.checkpoint({threadId:"same-reviewer",phase:"reviewing",model:"mock",effort:o.effort})
        while (!fs.existsSync(path.join(o.work, "release"))) {
            if (o.stopped()) throw new Error(o.stopped())
            await new Promise(done => setTimeout(done, 20))
        }
    `)
    try {
        for (const outcome of ["clean", "stop", "repeat"]) {
            ok("once", "--new", "--hours", "1")
            await waitStatus("Running", () => state().phase === "reviewing")
            const first = state()
            ok("restart", "--repeat")
            assert.match(ok("status"), /Repeating mode requested after the current round/)
            assert.equal(state().run, first.run)
            if (outcome !== "clean") fs.writeFileSync(important, outcome + "-finding")
            if (outcome === "stop") ok("stop")
            release(first.run)
            if (outcome === "repeat") {
                await waitStatus("Running", () => state().phase === "reviewing" && state().run !== first.run)
                const second = state()
                assert.equal(second.mode, "start")
                assert.equal(second.until, first.until)
                assert.equal(second.roundInChat, 2)
                assert.equal(readJson(path.join(root, "runs", second.run, "run.json")).carryThread, "same-reviewer")
                fs.unlinkSync(important)
                release(second.run)
                await waitStatus("Running", () => state().phase === "reviewing" && state().run !== second.run)
                assert.equal(state().roundInChat, 1)
                release(state().run)
            }
            await waitStatus("Stopped", () => state().phase === (outcome === "stop" ? "stopped" : "converged"))
            if (outcome !== "repeat") assert.equal(state().run, first.run)
        }
        assert.equal(reportFiles(root).length, 5)
    } finally { ok("abort") }
})
