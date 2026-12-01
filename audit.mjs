import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import { randomUUID } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { digest, git, maybe, read, readJson, save } from "./evidence.mjs"
import { archive, checkSource, classifyFindings, dependencies, freeze, inventory, ledger, publish, publishedReport, recordReopenings,
    reportFiles, updateStrategy, validate } from "./reports.mjs"
import { reviewRound } from "./reviewer.mjs"

const script = fileURLToPath(import.meta.url), home = path.dirname(script)
// Older controllers also read stop.json as an immediate interruption.
const state = path.join(home, "state"), abortFile = path.join(state, "stop.json"), controller = path.join(state, "controller.json")
const key = "codex-review-" + digest(home).slice(0, 16)
const endpoint = process.platform === "win32" ? "\\\\.\\pipe\\" + key : path.join(os.tmpdir(), key + ".sock")
const delay = ms => new Promise(done => setTimeout(done, ms))
const iso = () => new Date().toISOString()
const settings = () => readJson(path.join(home, "settings.json"))
const maybeJson = f => { const v = maybe(f); return v && JSON.parse(v) }
export const firstClean = "No new important findings in this reviewer's first round"
const roundStop = "stopped before the next round"
const roundStopFile = id => path.join(state, id + ".stop-after-round.json")
const finishingRound = info => info?.campaignId && fs.existsSync(roundStopFile(info.campaignId))
export function stopReason(requested, deadline, abortAt, now = Date.now()) {
    if (abortAt >= requested) return "abort requested"
    if (now >= deadline) return "time window ended"
}
export function endTime(args, now = Date.now()) {
    if (!args.length) return now + 16 * 3600000
    if (args.length !== 2) throw new Error("Use --hours NUMBER or --until ISO_TIMESTAMP_WITH_ZONE")
    let end
    if (args[0] === "--hours" && Number.isFinite(Number(args[1]))) end = now + Number(args[1]) * 3600000
    if (args[0] === "--until" && /(?:Z|[+-]\d\d:\d\d)$/i.test(args[1])) end = Date.parse(args[1])
    if (!Number.isFinite(end) || end <= now || !Number.isFinite(new Date(end).getTime())) throw new Error("Specify a future deadline with a timezone, or positive hours")
    return end
}
function active() {
    return new Promise((resolve, reject) => {
        const s = net.createConnection(endpoint)
        s.once("connect", () => { s.end(); resolve(true) })
        s.once("error", e => ["ENOENT", "ECONNREFUSED"].includes(e.code) ? resolve(false) : reject(e))
    })
}
async function listen(lock) {
    const bind = () => new Promise((ok, fail) => { lock.once("error", fail); lock.listen(endpoint, ok) })
    if (process.platform === "win32") return bind()
    // Unix leaves a socket pathname after a crash. Serialize startup so two
    // resumes cannot both remove it and unlink the other's newly bound socket.
    const { DatabaseSync } = await import("node:sqlite")
    const startup = new DatabaseSync(path.join(state, "startup.sqlite"), { timeout: 3000 })
    try {
        startup.exec("BEGIN IMMEDIATE")
        if (await active()) throw Object.assign(new Error("A review controller is already running."), { code: "EADDRINUSE" })
        if (fs.lstatSync(endpoint, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(endpoint)
        await bind()
    } finally { startup.close() }
}
async function status() {
    const running = await active(), info = maybeJson(controller), config = settings()
    const inbox = reportFiles(home), finished = reportFiles(home, true)
    let head
    try { head = git(config.repo, "rev-parse", "--short=12", "HEAD") } catch (e) { head = "unavailable (" + e.message + ")" }
    console.log(stateLabel(running, info), "| Next new round uses local HEAD", head)
    if (info) {
        console.log("Last checkpoint", info.phase, "|", info.updated ?? info.ended ?? info.started, "|", info.reason ?? info.lastError ?? "")
        if (running && info.retryAt) console.log("Next attempt", info.retryAt, "| Deadline", info.until)
        if (running && finishingRound(info)) console.log("Will stop before starting another round.")
        if (info.run) console.log("Round", path.join(home, "runs", info.run), "| Commit", info.commit ?? "being selected")
        if (info.run && !running && info.phase !== "converged") console.log("Continue saved work with: node audit.mjs start")
    }
    const alert = maybeJson(path.join(state, "last-alert.json"))
    if (alert) console.log("Last supervisor alert", alert.at, "|", alert.reason, "|", alert.delivery)
    const notice = maybeJson(path.join(state, "notification.json"))
    if (notice && fs.existsSync(notice.file)) console.log("Inbox notification", notice.at, "|", notice.receipt)
    console.log(inbox.length, "pending reports |", finished.length, "finished reports")
    for (const file of inbox) console.log(file)
}
export function stateLabel(running, info) {
    if (running && info?.phase === "reconnecting") return "Waiting to reconnect"
    if (running) return "Running"
    if (info?.phase === "failed") return "Stopped on error"
    if (info?.phase === "converged") return "Stopped after a first round with no new important findings"
    if (info && info.phase !== "stopped") return "Interrupted — controller is no longer running"
    return "Stopped"
}
function queue(config, message) {
    if (!config.supervisor) return "No supervisor thread configured. The report and status are available locally."
    const r = spawnSync(config.codex, ["queue", "--thread", config.supervisor, "--message", message, "--resume"],
        { cwd: home, windowsHide: true, encoding: "utf8", timeout: 12000 })
    const detail = [r.error?.message, r.stdout, r.stderr].filter(Boolean).join(" ").trim().slice(0, 1000)
    if (r.error || r.status !== 0) return "Delivery failed. The local record is available. " + detail
    if (/warn|failed|could not|unable|not running/i.test(detail)) return "Message queued with a wake warning. " + detail
    return "Message queued. Supervisor wake is unconfirmed."
}
function notifyInbox(config, file) {
    const f = path.join(state, "notification.json"), prior = maybeJson(f)
    if (prior?.receipt === "Message queued. Supervisor wake is unconfirmed." && fs.existsSync(prior.file))
        return "A pending notification already directs the supervisor to drain the inbox."
    const receipt = queue(config, "A finished " + config.name + " audit is ready at " + file + ". Read " + path.join(home, "START-HERE.md") +
        ". Drain the inbox, verify current code, fix clear issues, and record dispositions in FINDINGS.md.")
    save(f, { at: iso(), file, receipt })
    return receipt
}
export function terminalAlert(root, config, info, send = queue) {
    const file = path.join(root, "state", "last-alert.json")
    const alert = { at: iso(), phase: info.phase, reason: info.reason, run: info.run, commit: info.commit, delivery: "Pending" }
    save(file, alert)
    const message = config.name + " review stopped. " + info.reason + ". " +
        (info.run ? "Run " + path.join(root, "runs", info.run) + ". " : "") +
        "Tell the user why it stopped and check " + path.join(root, "reports") + " for completed reports. Wait for the owner's restart instruction."
    try { alert.delivery = send(config, message) } catch (e) { alert.delivery = "Delivery failed. " + e.message }
    save(file, alert)
    return alert.delivery
}

function makeBrief(home, run, meta, deps, number, config) {
    const work = path.join(run, "work"), known = inventory(home)
    const list = known.rows.map(r => "- " + r.file + " | " + r.commit + " | " + r.verdict + " | " +
        r.keys.map(key => r.minorKeys?.includes(key) ? key + " (minor)" : key).join(", ") +
        " | " + r.summary + (r.disposition ? " | Supervisor: " + r.disposition : "") + (r.next ? " | Next: " + r.next : ""))
    const history = fs.readdirSync(path.join(home, "runs"), { withFileTypes: true }).filter(e => e.isDirectory() && e.name !== meta.id)
        .map(e => maybeJson(path.join(home, "runs", e.name, "run.json"))).filter(Boolean).sort((a, b) => a.id.localeCompare(b.id)).slice(-6)
    const source = path.join(run, "source"), lines = ["# Private " + config.name + " review", "", "Commit " + meta.commit,
        "Private source " + source, "Writable work " + work, "Audit folder " + home,
        "Committed history for optional read-only git show/diff by explicit SHA: " + config.repo, deps, "",
        "First fresh lens: " + config.lenses[number % config.lenses.length], "",
        "Plan a focused pass in roughly " + config.roundMinutes + " minutes. See run.json one directory above work for the current deadline.",
        "Keep PROGRESS.md current after each decisive probe and before a long experiment. Include phase, exact commands/seeds, evidence files, observed results and the next unresolved check.", "",
        "Review every pending report in reports/, then consult the finished report index, dispositions, and FINDINGS.md. Use other run receipts to avoid repeating a retired mechanism, a seed range, or a question. Change the probe if this lens is exhausted.",
        "", "## Published reports, oldest first within each queue", "", ...list, "",
        "## Recent attempts, including incomplete work", "", ...history.map(h => "- " + h.id + " | " + h.commit + " | " + h.phase +
            " | " + (h.reason ?? h.summary ?? "") + " | " + path.join(home, "runs", h.id, "work")), ""]
    fs.writeFileSync(path.join(work, "BRIEF.md"), lines.join("\n"))
    fs.copyFileSync(path.join(home, "FINDINGS.md"), path.join(work, "FINDINGS.md"))
    fs.copyFileSync(path.join(home, "REVIEW.md"), path.join(work, "REVIEW.md"))
    fs.copyFileSync(path.join(home, "EVIDENCE.md"), path.join(work, "EVIDENCE.md"))
    const strategy = read(path.join(home, "STRATEGY.md"))
    fs.writeFileSync(path.join(work, "STRATEGY.md"), strategy)
    return digest(strategy)
}

export function nextRound(root, priorId, onceRun) {
    if (!priorId) return { roundInChat: 1 }
    const prior = readJson(path.join(root, "runs", priorId, "run.json"))
    if (!prior.handoffComplete && !(prior.file && prior.receipt && prior.roundInChat === undefined)) return { resume: prior }
    const report = publishedReport(root, priorId)
    if (!report) throw new Error("Missing published report for " + priorId)
    const number = prior.roundInChat ?? 1
    if (onceRun === priorId) return { finished: { verdict: report.verdict, roundInChat: number } }
    if (report.verdict === "findings") return { roundInChat: number + 1, carryThread: prior.threadId }
    return number === 1 ? { concluded: true } : { roundInChat: 1 }
}

function inspectRound(root, work, meta, config) {
    const result = validate(work, meta.commit, config.coverage, config.repo, meta.accepted)
    return { result, classification: classifyFindings(root, result, meta, config) }
}

export async function runOne({ root, config, previous, onceRun, deadline, stopped, stopAfterRound, record, review = reviewRound, notify = notifyInbox }) {
    const next = nextRound(root, previous, onceRun)
    if (next.finished) return next.finished
    if (next.concluded) return { verdict: "no-new", roundInChat: 1 }
    // A graceful stop permits retries and handoff of the current round. Check
    // at the single point where a new round would otherwise be admitted.
    if (!next.resume && stopAfterRound?.()) return { stopReason: roundStop }
    const prior = next.resume
    const id = prior?.id ?? (iso().replace(/[-:.]/g, "") + "-" + randomUUID().slice(0, 8))
    const run = path.join(root, "runs", id), work = path.join(run, "work"), source = path.join(run, "source")
    const meta = prior ?? { id, started: iso(), phase: "snapshot", commit: git(config.repo, "rev-parse", "--verify", "HEAD^{commit}"),
        lens: fs.readdirSync(path.join(root, "runs"), { withFileTypes: true }).filter(e => e.isDirectory()).length,
        roundInChat: next.roundInChat, carryThread: next.carryThread }
    meta.until = new Date(deadline).toISOString()
    const checkpoint = fields => {
        Object.assign(meta, fields)
        save(path.join(run, "run.json"), meta)
        record({ run: id, phase: meta.phase, commit: meta.commit, roundInChat: meta.roundInChat, lastError: null, retryAt: null })
    }
    const checkStop = () => { const reason = stopped(); if (reason) throw new Error(reason) }
    fs.mkdirSync(work, { recursive: true })
    checkpoint({})
    try {
        let report = publishedReport(root, id)
        if (report && report.commit !== meta.commit) throw new Error("Published report does not match the saved round")
        if (!report) {
            checkStop()
            // Install a finished checkout in one rename. A reboot during fetch can
            // only strand a staging directory. No reviewer ever used that directory.
            if (!fs.existsSync(source)) {
                const staging = path.join(run, "checkout-" + randomUUID() + ".tmp")
                freeze(config.repo, staging, meta.commit)
                fs.renameSync(staging, source)
            }
            checkSource(source, meta.commit)
            if (!meta.strategyBefore) {
                const before = makeBrief(root, run, meta, dependencies(root, config.repo, source), meta.lens ?? 0, config)
                checkpoint({ phase: "prepared", strategyBefore: before })
            }
            const journal = path.join(work, "PROGRESS.md")
            if (!fs.existsSync(journal)) fs.writeFileSync(journal, "# Reviewer progress\n\nRecord the last completed probe, evidence path, outstanding question and next command here.\n", { flag: "wx", flush: true })
            const resultFile = path.join(work, "result.json")
            const acceptedDraft = () => fs.existsSync(resultFile) && meta.accepted === digest(read(resultFile))
            const reopen = () => checkpoint({ accepted: null, goalPending: false, turnBase: undefined, turnId: null })
            if (meta.accepted && !acceptedDraft()) reopen()
            const accept = (goalPending = false) => {
                if (!fs.existsSync(resultFile)) return false
                inspectRound(root, work, meta, config)
                checkSource(source, meta.commit)
                checkpoint({ phase: "validated", accepted: digest(read(resultFile)), goalPending })
                return true
            }
            if (!meta.accepted || meta.goalPending) {
                const objective = "Complete one independent, review-only round of " + config.name + " on commit " + meta.commit +
                    " in working directory " + work + ". Use this round's files and frozen source. Read BRIEF.md, REVIEW.md, EVIDENCE.md, FINDINGS.md, STRATEGY.md and the current pending reports before choosing probes. " +
                    "Find important defects, simplifications and improvements. Trace root causes, test shared rules and examine a concrete simplification even when behavior is correct. Cover the fixed protocol and retain reproducible evidence. " +
                    "Give each structured finding an importance of 'important' or 'minor' and explain its consequence in impact. Use verdict 'findings' only if at least one is important. Use 'no-new' for a fully covered round with only minor observations or none. Mention incidental polish briefly and spend the remaining effort on material risks. " +
                    "Update PROGRESS.md after each decisive result and before a long batch. Record commands, receipts, remaining seeds and the next action so an interruption can be resumed. " +
                    "Write result.json last, update NEXT-STRATEGY.md when warranted, then finish this round's goal and turn. The controller selects the next round."
                const recoveryNote = prior ? "Continue this same unfinished round. Read PROGRESS.md, the existing probes, receipts and any draft. Reuse completed evidence. Recheck an interrupted or unverified step. Address the last recorded issue if relevant: " +
                    (meta.reason ?? "controller interruption") + ". Current allowed deadline: " + meta.until : undefined
                checkStop()
                await review({ binary: config.codex, effort: config.effort, work, log: path.join(run, "codex.log"), objective, stopped,
                    previousThread: meta.threadId ?? meta.carryThread, savedTurn: meta.turnId, turnBase: meta.turnBase, recovering: Boolean(prior && meta.threadId),
                    finishOnly: Boolean(meta.accepted), recoveryNote, checkpoint, hasResult: accept })
            }
            checkStop()
            if (!meta.accepted || !acceptedDraft()) {
                reopen()
                throw new Error("Report differs from its successful-turn checkpoint")
            }
            let inspected
            try {
                inspected = inspectRound(root, work, meta, config)
            } catch (e) {
                reopen()
                throw e
            }
            checkSource(source, meta.commit)
            checkStop()
            publish(root, run, inspected.result, meta, config, inspected.classification)
            report = publishedReport(root, id)
        }
        recordReopenings(root, report)
        checkpoint({ phase: "published", file: report.file, verdict: report.verdict, summary: report.summary })
        if (!meta.strategy && meta.strategyBefore) checkpoint({ strategy: updateStrategy(root, run, meta.strategyBefore) })
        checkStop()
        const isFirstClean = report.verdict === "no-new" && (meta.roundInChat ?? 1) === 1
        const receipt = meta.receipt ?? (isFirstClean ? "Included in the first-round stop alert"
            : path.dirname(report.file) === path.join(root, "reports", "finished") ? "Already archived" : notify(config, report.file))
        checkpoint({ phase: "published", receipt, handoffComplete: true, reason: null, ended: iso() })
        return { verdict: report.verdict, roundInChat: meta.roundInChat ?? 1 }
    } catch (e) {
        checkpoint({ phase: "incomplete", reason: e.message, updated: iso() })
        throw e
    }
}

export async function campaign(mode, stopped, review, onRetry) {
    let failures = 0, reconnectDelay = 5000
    for (;;) {
        const before = stopped()
        if (before) return before
        try {
            const pass = await review()
            if (pass.stopReason) return pass.stopReason
            if (pass.verdict === "no-new" && pass.roundInChat === 1) return firstClean
            failures = 0
            reconnectDelay = 5000
            if (mode === "once") return stopped() || "single round complete"
        } catch (e) {
            const halt = stopped()
            if (halt) return halt
            if (e.retryable === true) {
                await onRetry(e, reconnectDelay)
                reconnectDelay = Math.min(reconnectDelay * 2, 60000)
            } else {
                if (e.retryable === false || mode === "once" || /usageLimited|budgetLimited|usage limit|rate limit|requires the signed-in|authentication|reasoning effort mismatch/i.test(e.message) || ++failures >= 2)
                    throw e
                await onRetry(e, 5000)
            }
        }
    }
}

export function launchOptions(action, fresh, prior, requested, specifiedDeadline) {
    if (action === "resume" && (fresh || !prior)) throw new Error("No saved campaign selected. Use start for a new campaign.")
    const saved = fresh ? undefined : prior
    if (saved?.phase === "converged") throw new Error(firstClean + ". Use start --new to begin another campaign.")
    const deadline = specifiedDeadline || (saved ? Date.parse(saved.until) : endTime([], requested))
    if (!Number.isFinite(deadline) || deadline <= requested)
        throw new Error("The saved time window has expired. Use start --hours N or start --until TIME to continue the saved work.")
    // A reboot does not turn a one-round authorization into a repeating run.
    const mode = action === "resume" || (action === "start" && saved?.mode === "once" && saved.reason !== "single round complete")
        ? saved.mode : action
    return { mode, deadline, run: saved?.run }
}

async function run(action, requested, specifiedDeadline, fresh) {
    const config = settings()
    const lock = net.createServer(socket => socket.end())
    await listen(lock)
    try {
        const prior = fresh ? undefined : maybeJson(controller)
        const { mode, deadline, run: priorRun } = launchOptions(action, fresh, prior, requested, specifiedDeadline)
        // Keep the requested boundary through a restart until it has been honored.
        const continueCampaign = prior && prior.reason !== roundStop && prior.reason !== "single round complete"
        const campaignId = (continueCampaign && prior.campaignId) || randomUUID()
        const meta = { started: iso(), until: new Date(deadline).toISOString(), campaignId, mode, run: priorRun, commit: priorRun ? prior.commit : undefined }
        // A completed handoff may precede the controller's terminal checkpoint.
        // Preserve which round consumed a single-round request across restarts.
        if (mode === "once") meta.onceRun = prior?.mode === "once" && prior.reason !== "single round complete"
            ? ("onceRun" in prior ? prior.onceRun : prior.phase === "running" ? null : priorRun) : null
        const record = fields => {
            if (mode === "once" && fields.run) meta.onceRun ??= fields.run
            Object.assign(meta, fields, { updated: iso() })
            save(controller, meta)
        }
        const stopped = () => stopReason(requested, deadline, maybeJson(abortFile)?.at)
        record({ phase: "running" })
        process.send?.({ ok: true, until: meta.until })
        let phase, reason
        try {
            reason = await campaign(mode, stopped, () => runOne({ root: home, config, previous: meta.run, onceRun: meta.onceRun,
                stopAfterRound: () => finishingRound(meta), stopped, record, deadline }), async (error, wait) => {
                const retryAt = Math.min(Date.now() + wait, deadline)
                record({ phase: error.retryable ? "reconnecting" : "retrying", lastError: error.message, retryAt: new Date(retryAt).toISOString() })
                while (Date.now() < retryAt && !stopped()) await delay(Math.min(500, retryAt - Date.now()))
            })
            phase = reason === firstClean ? "converged" : "stopped"
        } catch (e) { phase = "failed"; reason = e.message }
        record({ phase, reason, retryAt: null, ended: iso() })
        if (phase === "failed" || phase === "converged") terminalAlert(home, config, meta)
    } finally { await new Promise(done => lock.close(done)) }
}
async function start(mode, args) {
    const fresh = args.includes("--new"), time = args.filter(v => v !== "--new")
    const requested = Date.now(), deadline = time.length ? endTime(time, requested) : 0
    launchOptions(mode, fresh, fresh ? undefined : maybeJson(controller), requested, deadline)
    const fd = fs.openSync(path.join(state, "controller.log"), "a")
    let child
    try {
        child = spawn(process.execPath, [script, "_run", mode, String(requested), String(deadline), fresh ? "new" : "continue"], {
            cwd: home, detached: true, windowsHide: true, stdio: ["ignore", fd, fd, "ipc"] })
    } finally { fs.closeSync(fd) }
    try {
        const answer = await new Promise((resolve, reject) => {
            child.once("error", reject)
            child.once("exit", code => reject(new Error("Controller exited during startup (" + code + "). See state/controller.log.")))
            child.once("message", resolve)
        })
        if (!answer.ok) throw new Error(answer.error)
        console.log("Review controller started. Deadline " + answer.until)
    } finally { if (child.connected) child.disconnect(); child.unref() }
}

export async function main(args) {
    const [action = "status", ...rest] = args
    if (action === "init") {
        if (rest.length !== 1) throw new Error("Usage: node audit.mjs init PATH_TO_GIT_CHECKOUT")
        const repo = git(path.resolve(rest[0]), "rev-parse", "--show-toplevel")
        const templates = path.join(home, "templates")
        for (const dir of ["reports/finished", "runs", "state", "sources", "dependencies"])
            fs.mkdirSync(path.join(home, dir), { recursive: true })
        for (const name of ["REVIEW.md", "STRATEGY.md", "FINDINGS.md", "settings.json"]) {
            const template = path.join(templates, name)
            const contents = name === "settings.json" ? JSON.stringify({ ...readJson(template), repo }, null, 2) + "\n" : fs.readFileSync(template)
            try { fs.writeFileSync(path.join(home, name), contents, { flag: "wx", mode: 0o600 }) }
            catch (e) { if (e.code !== "EEXIST") throw e }
        }
        console.log("Local review files are ready. Run node audit.mjs status to inspect the controller.")
        return
    }
    if (action === "status") return status()
    if (action === "check") {
        const work = rest.length ? path.resolve(home, "runs", rest[0], "work") : process.cwd(), run = path.dirname(work)
        if (path.basename(work) !== "work" || path.relative(path.join(home, "runs"), path.dirname(run))) throw new Error("Run check in the round’s work folder or supply its run ID")
        const meta = readJson(path.join(run, "run.json"))
        checkSource(path.join(run, "source"), meta.commit)
        inspectRound(home, work, meta, settings())
        console.log("Evidence checks passed for " + meta.id + " on " + meta.commit)
        return
    }
    if (action === "findings") {
        const recorded = ledger(home)
        console.log(read(path.join(home, "FINDINGS.md")).trimEnd())
        for (const row of inventory(home).rows) row.keys.forEach((key, i) => {
            if (recorded.has(key)) return
            const kind = row.kinds?.[i] ?? "finding"
            const label = row.minorKeys ? (row.minorKeys.includes(key) ? "minor " : "important ") + kind : kind
            console.log("Reported, awaiting triage |", label, "|", key, "| Codex |", row.commit, "|", row.file)
        })
        return
    }
    if (["start", "once", "resume"].includes(action)) return start(action, rest)
    if (action === "stop" || action === "abort") {
        if (rest.length) throw new Error("Use stop to finish the current round or abort to interrupt it now.")
        if (action === "stop") {
            if (!await active()) { console.log("Already stopped."); return }
            const info = maybeJson(controller)
            if (!info?.campaignId) throw new Error("This running controller predates graceful stop. Use abort to interrupt it.")
            if (["stopped", "converged", "failed"].includes(info.phase)) { console.log("Already stopped."); return }
            save(roundStopFile(info.campaignId), { at: iso() })
            console.log("Will stop before starting another round. The current round can finish and publish its report.")
            return
        }
        save(abortFile, { at: Date.now() })
        for (let i = 0; i < 20 && await active(); i++) await delay(500)
        console.log(await active() ? "Abort requested. The controller is closing its current operation." : "Stopped.")
        return
    }
    if (action === "finish") { console.log(archive(home, rest[0], rest.slice(1).join(" "))); return }
    if (action === "_run" && process.send && ["start", "once", "resume"].includes(rest[0]))
        return run(rest[0], Number(rest[1]), Number(rest[2]), rest[3] === "new")
    throw new Error("Commands: init CHECKOUT | status | findings | check RUN-ID | start [--new] [--hours N | --until ISO] | resume | once | stop | abort | finish REPORT.md DISPOSITION")
}
if (process.argv[1] && !path.relative(path.resolve(process.argv[1]), script)) main(process.argv.slice(2)).catch(e => {
    const message = e.code === "EADDRINUSE" ? "A review controller is already running." : e.message
    if (process.connected) process.send?.({ ok: false, error: message })
    console.error(message)
    process.exitCode = 1
})
