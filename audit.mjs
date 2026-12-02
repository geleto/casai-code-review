import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import { randomUUID } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { digest, git, maybe, read, readJson, save } from "./evidence.mjs"
import { archive, checkSource, classifyFindings, dependencies, freeze, inventory, ledger, publish, publishedReport, recordReopenings,
    reportFiles, updateStrategy, validate } from "./reports.mjs"
import * as codex from "./reviewer.mjs"
import { incidentLog, markIncidentSent, previewIncident, recordIncident, submitIncident, writeIncompleteLog } from "./incidents.mjs"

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
const completedBoundary = (reason, request) => reason === roundStop ||
    (!request?.onlyIfContinuing && (reason === "single round complete" || (reason === firstClean && !request?.repeat)))
const roundStopFile = id => path.join(state, id + ".stop-after-round.json")
const roundRequest = info => info?.campaignId && maybeJson(roundStopFile(info.campaignId))
const windowFile = id => path.join(state, id + ".window.json")
const timeWindow = info => (info.campaignId && maybeJson(windowFile(info.campaignId))) ||
    { until: info.until, graceful: info.graceful ?? false }
const hardDeadline = window => window.graceful ? Infinity : Date.parse(window.until)
const restartTicket = request => request?.restart && !(maybeJson(abortFile)?.at >= Date.parse(request.at)) ? request.restart : undefined
const gracefulStopDue = window => window.graceful && Date.now() >= Date.parse(window.until)
export function stopReason(requested, deadline, abortAt, now = Date.now()) {
    if (abortAt >= requested) return "abort requested"
    if (now >= deadline) return "time window ended"
}
export function endTime(args, now = Date.now()) {
    if (!args.length) return now + 16 * 3600000
    if (args.length !== 2) throw new Error("Use --hours NUMBER or --until ISO_TIMESTAMP_WITH_ZONE")
    let end
    if (args[0] === "--hours" && /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(args[1])) end = now + Math.ceil(Number(args[1]) * 3600000)
    if (args[0] === "--until" && /(?:Z|[+-]\d\d:\d\d)$/i.test(args[1])) end = Date.parse(args[1])
    if (!Number.isFinite(end) || end <= now || !Number.isFinite(new Date(end).getTime())) throw new Error("Specify a future deadline with a timezone, or positive hours")
    return end
}
function launchArgs(args, now = Date.now(), restart = false) {
    const { values } = parseArgs({ args, options: { new: { type: "boolean" }, effort: { type: "string" },
        hours: { type: "string" }, until: { type: "string" }, "stop-after-hours": { type: "string" },
        ...(restart ? { repeat: { type: "boolean" } } : {}) } })
    const limits = ["hours", "until", "stop-after-hours"].filter(key => values[key] !== undefined)
    if (limits.length > 1) throw new Error("Choose one time window: --hours, --until or --stop-after-hours.")
    const options = {}
    if (values.new) options.fresh = true
    if (values.repeat) options.repeat = true
    if (values.effort !== undefined) {
        if (!values.effort.trim()) throw new Error("--effort needs a reasoning level supported by the model.")
        options.effort = values.effort.trim()
    }
    if (limits.length) {
        const key = limits[0], end = endTime([key === "until" ? "--until" : "--hours", values[key]], now)
        options.window = { until: new Date(end).toISOString(), graceful: key === "stop-after-hours" }
    }
    return options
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
    const running = await active(), info = maybeJson(controller)
    const inbox = reportFiles(home), finished = reportFiles(home, true)
    let head
    try { head = git(settings().repo, "rev-parse", "--short=12", "HEAD") } catch (e) { head = "unavailable (" + e.message + ")" }
    console.log(stateLabel(running, info), "| Next new round uses local HEAD", head)
    if (info) {
        console.log("Last checkpoint", info.phase, "|", info.updated ?? info.ended ?? info.started, "|", info.restartError ?? info.reason ?? info.lastError ?? "")
        if (info.feedbackError) console.log("Feedback delivery", info.feedbackError)
        const window = timeWindow(info), request = roundRequest(info)
        if (running || !info.ended) {
            console.log(window.graceful ? "Graceful stop scheduled for" : "Hard deadline", window.until)
            if (info.mode) console.log("Campaign mode", info.mode === "once" ? "single round" : "repeating")
            if (info.run) {
                const effort = maybeJson(path.join(home, "runs", info.run, "run.json"))?.effort
                if (effort) console.log("Round reasoning effort", effort)
            }
        }
        if (running && info.retryAt) console.log("Next attempt", info.retryAt)
        if (!info.restartError && restartTicket(request) && (running || (completedBoundary(info.reason, request) && Date.now() < Date.parse(window.until))))
            console.log(request.repeat ? "Repeating mode requested after the current round. A clean first pass ends the campaign." : "Restart requested after the current round.")
        else if (running && (request || gracefulStopDue(window))) console.log("Will stop before starting another round.")
        if (info.run) {
            const run = path.join(home, "runs", info.run)
            console.log("Round", run, "| Commit", info.commit ?? "being selected")
            console.log(requestHistory(run, 5))
            console.log("Refresh saved reviewer questions: node audit.mjs requests")
        }
        if (info.run && !running && (info.phase !== "converged" || info.restartError)) console.log("Continue saved work with: node audit.mjs start")
    }
    const alert = maybeJson(path.join(state, "last-alert.json"))
    if (alert) console.log("Last supervisor alert", alert.at, "|", alert.reason, "|", alert.delivery)
    const notice = maybeJson(path.join(state, "notification.json"))
    if (notice && fs.existsSync(notice.file)) console.log("Inbox notification", notice.at, "|", notice.receipt)
    if (fs.existsSync(path.join(home, "INCIDENTS.md"))) console.log("Safety incident log", path.join(home, "INCIDENTS.md"))
    if (fs.existsSync(path.join(home, "INCOMPLETE.md"))) console.log("Interrupted review handoffs", path.join(home, "INCOMPLETE.md"))
    console.log(inbox.length, "pending reports |", finished.length, "finished reports")
    for (const file of inbox) console.log(file)
}
export function recordRequest(run, request) {
    const folder = path.join(run, "requests")
    fs.mkdirSync(folder, { recursive: true })
    const key = digest(JSON.stringify([request.threadId, request.turnId, request.itemId, request.kind, request.method, request.requestId]))
    const file = path.join(folder, key + ".json"), previous = maybeJson(file)
    // Separate records prevent a read-only refresh racing the running controller
    // from overwriting another request. Started/completed item events deduplicate.
    save(file, { ...request, recordedAt: previous?.recordedAt ?? iso() })
}
export function requestHistory(run, limit = Infinity) {
    const folder = path.join(run, "requests")
    const rows = fs.existsSync(folder) ? fs.readdirSync(folder).filter(f => /^[a-f0-9]{64}\.json$/.test(f))
        .map(f => readJson(path.join(folder, f))).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt)) : []
    if (!rows.length) return "No recorded input requests. This is not a check for pending app permission prompts."
    const lines = [rows.length + " recorded input request(s); history only, answer state is not tracked."]
    for (const request of rows.slice(-limit)) {
        lines.push((request.kind === "rejected" ? "Rejected by unattended client: " + request.method : "Reviewer question") + " | recorded " + request.recordedAt)
        for (const q of request.questions ?? []) {
            lines.push("  " + q.title)
            if (q.options?.length) lines.push("  Options: " + q.options.join(" | "))
        }
    }
    lines.push("These records do not create an approval prompt or authorize access. Details: " + folder)
    return lines.join("\n")
}
export function stateLabel(running, info) {
    if (running && info?.phase === "reconnecting") return "Waiting to reconnect"
    if (running) return "Running"
    if (info?.phase === "failed" || info?.restartError) return "Stopped on error"
    if (info?.phase === "converged") return "Stopped after a first round with no new important findings"
    if (info && info.phase !== "stopped") return "Interrupted — controller is no longer running"
    return "Stopped"
}
const queuedReceipt = "Message queued. Supervisor wake is unconfirmed."
const openThreadReceipt = "Message queued for the Codex client that has the thread open."
function queue(config, message) {
    if (!config.supervisor) return "No supervisor thread configured. The report and status are available locally."
    const r = spawnSync(config.codex, ["queue", "--thread", config.supervisor, "--message", message, "--resume"],
        { cwd: home, windowsHide: true, encoding: "utf8", timeout: 12000 })
    const detail = [r.error?.message, r.stdout, r.stderr].filter(Boolean).join(" ").trim().slice(0, 1000)
    if (r.error || r.status !== 0) return "Delivery failed. The local record is available. " + detail
    // The existing writer consumes the queue when a second client cannot resume the thread.
    if (/^Warning: message was queued, but could not resume thread \S+: thread\/resume failed: thread \S+ already has an active writer(?: \(code -?\d+\))?$/i.test(r.stderr?.trim()))
        return openThreadReceipt
    if (/warn|failed|could not|unable|not running/i.test(detail)) return "Message queued with a wake warning. " + detail
    return queuedReceipt
}
function notifyInbox(config, file) {
    const f = path.join(state, "notification.json"), prior = maybeJson(f)
    if (prior?.supervisor === config.supervisor && [queuedReceipt, openThreadReceipt].includes(prior?.receipt) && fs.existsSync(prior.file))
        return "A pending notification already directs the supervisor to drain the inbox."
    const receipt = queue(config, "A finished " + config.name + " audit is ready at " + file + ". Read " + path.join(home, "START-HERE.md") +
        ". Drain the inbox, verify current code, fix clear issues, and record dispositions in FINDINGS.md.")
    save(f, { at: iso(), file, supervisor: config.supervisor, receipt })
    return receipt
}
export function terminalAlert(root, config, info, send = queue, restarting = false) {
    const file = path.join(root, "state", "last-alert.json")
    const alert = { at: iso(), phase: info.phase, reason: info.reason, run: info.run, commit: info.commit, delivery: "Pending" }
    save(file, alert)
    const message = config.name + " reviewer stopped. " + info.reason + ". " +
        (info.run ? "Run " + path.join(root, "runs", info.run) + ". " : "") +
        "Tell the user why it stopped and check " + path.join(root, "reports") + " for completed reports. " +
        (info.incidentError ? "Saving the incident log failed. " + info.incidentError + ". " :
            info.safetyCode ? "Feedback details are in " + path.join(root, "INCIDENTS.md") + ". " : "") +
        (info.feedbackError ? "Feedback delivery needs attention. " + info.feedbackError + ". " : "") +
        (info.handoffError ? "Saving the evidence handoff failed. " + info.handoffError + ". " :
            info.safetyCode ? "Saved observations for independent review are indexed in " + path.join(root, "INCOMPLETE.md") + ". " : "") +
        (restarting ? "The owner requested a restart with the updated instructions." : "Wait for the owner's restart instruction.")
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
        ...(fs.existsSync(path.join(home, "INCOMPLETE.md")) ? ["The owner handles the interrupted observations listed in " +
            path.join(home, "INCOMPLETE.md") + ". Choose an independent question for this round, including when an older report's next experiment overlaps a handoff.", ""] : []),
        "Plan a focused pass in roughly " + config.roundMinutes + " minutes. See run.json above work for the time window. A graceful stop lets this round finish its report.",
        "Keep PROGRESS.md current after each decisive probe and before a long experiment. Include phase, exact commands/seeds, evidence files, observed results and the next unresolved check.", "",
        "Before starting each experiment, update a single 'Current check:' line in PROGRESS.md. Name the operation and observable in plain language. Keep that description when resuming the same experiment." +
            (config.autoSubmitFeedback === true ? " This line may accompany feedback to OpenAI. Keep it shareable and omit local paths and private data." : ""), "",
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

async function uploadFeedback(binary, root, params) {
    let rpc, dispatched = false
    try {
        rpc = codex.rpcClient(binary, root, os.devNull)
        await rpc.request("initialize", { clientInfo: { name: "cascada_code_review", title: "Cascada Code Review", version: "1" }, capabilities: {} }, 10000)
        rpc.notify("initialized")
        dispatched = true
        return await rpc.request("feedback/upload", params, 25000)
    } catch (e) {
        if (!dispatched) e.beforeUpload = true
        throw e
    } finally { await rpc?.close() }
}

export async function runOne({ root, config, previous, onceRun, deadline, graceful = false, stopped, stopAfterRound, record,
    review = codex.reviewRound, notify = notifyInbox, upload = params => uploadFeedback(config.codex, root, params) }) {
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
        roundInChat: next.roundInChat, carryThread: next.carryThread, projectContext: config.projectContext }
    meta.until = new Date(deadline).toISOString()
    meta.graceful = graceful
    if (!meta.threadId || !meta.effort) meta.effort = config.effort
    const checkpoint = fields => {
        Object.assign(meta, fields)
        save(path.join(run, "run.json"), meta)
        record({ run: id, phase: meta.phase, commit: meta.commit, roundInChat: meta.roundInChat, lastError: null, retryAt: null })
    }
    const checkStop = () => { const reason = stopped(); if (reason) throw new Error(reason) }
    const inspectSafety = (error, outcome) => recordIncident(root, meta, { project: config.name, code: error.safetyCode,
        message: error.message, turn: error.turn, outcome })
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
                const objective = (meta.projectContext ? meta.projectContext + "\n\n" : "") +
                    "Complete one independent, review-only round of " + config.name + " on commit " + meta.commit +
                    " in working directory " + work + ". Use this round's files and frozen source. Read BRIEF.md, REVIEW.md, EVIDENCE.md, FINDINGS.md, STRATEGY.md and the current pending reports before choosing probes. " +
                    "Find important defects, simplifications and improvements. Trace root causes, test shared rules and examine a concrete simplification even when behavior is correct. Cover the fixed protocol and retain reproducible evidence. " +
                    "Give each structured finding an importance of 'important' or 'minor' and explain its consequence in impact. Use verdict 'findings' only if at least one is important. Use 'no-new' for a fully covered round with only minor observations or none. Mention incidental polish briefly and spend the remaining effort on material risks. " +
                    "Update PROGRESS.md after each decisive result and before a long batch. Record commands, receipts, remaining seeds and the next action so an interruption can be resumed. " +
                    "Write result.json last, update NEXT-STRATEGY.md when warranted, then finish this round's goal and turn. The controller selects the next round."
                const recoveryNote = prior ? "Continue this same unfinished round. Read PROGRESS.md, the existing probes, receipts and any draft. Reuse completed evidence. Recheck an interrupted or unverified step." +
                    (graceful ? " Finish this round even if the scheduled stop passes." : " The current hard deadline is " + meta.until + ".") +
                    (meta.reason ? "\n\nRecorded outcome of the previous attempt\n" + meta.reason : "") : undefined
                checkStop()
                await review({ binary: config.codex, effort: meta.effort, work, log: path.join(run, "codex.log"), objective, stopped,
                    previousThread: meta.threadId ?? meta.carryThread, savedTurn: meta.turnId, turnBase: meta.turnBase, previousFailure: prior?.reason, recovering: Boolean(prior && meta.threadId),
                    nativeSafetyCheck: meta.nativeSafetyCheck, inspectSafety, attention: request => recordRequest(run, request),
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
        if (meta.safetyCode || meta.nativeSafetyCheck || fs.existsSync(path.join(run, "EVIDENCE-NOTE.md"))) {
            try { writeIncompleteLog(root) } catch (error) { console.warn("Could not refresh INCOMPLETE.md:", error.message) }
        }
        return { verdict: report.verdict, roundInChat: meta.roundInChat ?? 1 }
    } catch (e) {
        if (e.safetyCode) {
            let incident
            try { incident = inspectSafety(e, "Stopped") }
            catch (logError) { e.incidentError = logError.message }
            if (config.autoSubmitFeedback === true && e.safetyCode === "cyber_policy" && incident?.grouped) {
                try { await submitIncident(root, incident.caseKey, upload) }
                catch (uploadError) { e.feedbackError = uploadError.message }
            }
        }
        if (e.safetyCode) {
            try { writeIncompleteLog(root) } catch (error) { e.handoffError = error.message }
        }
        checkpoint({ phase: "incomplete", reason: e.message, safetyCode: e.safetyCode ?? meta.safetyCode, incidentError: e.incidentError,
            feedbackError: e.feedbackError, handoffError: e.handoffError, updated: iso() })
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

export function launchOptions(action, options, prior, requested) {
    const saved = options.fresh ? undefined : prior
    if (action === "resume" && !saved) throw new Error("No saved campaign selected. Use start for a new campaign.")
    if (saved?.phase === "converged") throw new Error(firstClean + ". Use start --new to begin another campaign.")
    const window = options.window ?? { until: saved?.until ?? new Date(endTime([], requested)).toISOString(), graceful: saved?.graceful ?? false }
    if (!Number.isFinite(Date.parse(window.until)) || hardDeadline(window) <= requested)
        throw new Error("The saved time window has expired. Supply --hours, --until or --stop-after-hours to continue.")
    // A reboot does not turn a one-round authorization into a repeating run.
    const mode = action === "resume" || (action === "start" && saved?.mode === "once" && saved.reason !== "single round complete")
        ? saved.mode : action
    return { mode, window, run: saved?.run, effortOverride: options.effort ?? saved?.effortOverride }
}

async function run(action, requested, options, replacing, ticket) {
    const config = settings()
    const lock = net.createServer(socket => socket.end())
    await listen(lock)
    let reload
    try {
        let prior = options.fresh ? undefined : maybeJson(controller)
        const request = roundRequest(prior)
        const pendingTicket = restartTicket(request), restarting = pendingTicket && completedBoundary(prior?.reason, request)
        if (replacing && (prior?.campaignId !== replacing || !restarting || request.restart !== ticket)) {
            process.send?.({ ok: true })
            return
        }
        if (prior) Object.assign(prior, timeWindow(prior))
        if (replacing && Date.parse(prior.until) <= requested) { process.send?.({ ok: true }); return }
        // An explicit restart after a clean first round authorizes one new
        // reviewer. Its own first clean round still ends the campaign.
        if (restarting && prior.phase === "converged") prior = { ...prior, run: undefined, phase: "stopped", reason: "single round complete" }
        const { mode: savedMode, window, run: priorRun, effortOverride } = launchOptions(action,
            { effort: restarting ? request.effort : undefined, ...options }, prior, requested)
        const mode = restarting && request.repeat ? "start" : savedMode
        config.effort = effortOverride ?? config.effort
        if (typeof config.effort !== "string" || !config.effort.trim()) throw new Error("Set a reasoning level in settings.json or pass --effort LEVEL.")
        if (pendingTicket && !restarting && options.effort) save(roundStopFile(prior.campaignId), { ...request, effort: options.effort })
        // Keep the requested boundary through a restart until it has been honored.
        const continueCampaign = prior && !restarting && prior.reason !== roundStop && prior.reason !== "single round complete"
        const campaignId = (continueCampaign && prior.campaignId) || randomUUID()
        const meta = { started: iso(), ...window, effortOverride, campaignId, mode, run: priorRun, commit: priorRun ? prior.commit : undefined }
        save(windowFile(campaignId), window)
        // A completed handoff may precede the controller's terminal checkpoint.
        // Preserve which round consumed a single-round request across restarts.
        if (mode === "once") meta.onceRun = prior?.mode === "once" && prior.reason !== "single round complete"
            ? ("onceRun" in prior ? prior.onceRun : prior.phase === "running" ? null : priorRun) : null
        const record = fields => {
            if (mode === "once" && fields.run) meta.onceRun ??= fields.run
            Object.assign(meta, fields, { updated: iso() })
            save(controller, meta)
        }
        const stopped = () => stopReason(requested, hardDeadline(timeWindow(meta)), maybeJson(abortFile)?.at)
        record({ phase: "running" })
        process.send?.({ ok: true, ...window, effort: config.effort })
        let phase, reason, failure
        try {
            reason = await campaign(mode, stopped, () => {
                const { until, graceful } = timeWindow(meta)
                return runOne({ root: home, config, previous: meta.run, onceRun: meta.onceRun, deadline: Date.parse(until), graceful,
                    stopAfterRound: () => roundRequest(meta) || gracefulStopDue(timeWindow(meta)), stopped, record })
            }, async (error, wait) => {
                const retryAt = Math.min(Date.now() + wait, hardDeadline(timeWindow(meta)))
                record({ phase: error.retryable ? "reconnecting" : "retrying", lastError: error.message, retryAt: new Date(retryAt).toISOString() })
                while (Date.now() < retryAt && !stopped()) await delay(Math.min(500, retryAt - Date.now()))
            })
            phase = reason === firstClean ? "converged" : "stopped"
        } catch (e) { phase = "failed"; reason = e.message; failure = e }
        record({ ...timeWindow(meta), phase, reason, safetyCode: failure?.safetyCode, incidentError: failure?.incidentError,
            feedbackError: failure?.feedbackError, handoffError: failure?.handoffError, retryAt: null, ended: iso() })
        const finalRequest = roundRequest(meta)
        const nextTicket = completedBoundary(reason, finalRequest) && restartTicket(finalRequest)
        if (nextTicket && Date.now() < Date.parse(timeWindow(meta).until)) reload = [campaignId, nextTicket]
        if (phase === "failed" || phase === "converged") terminalAlert(home, config, meta, queue, Boolean(reload))
    } finally { await new Promise(done => lock.close(done)) }
    if (reload) await restartController(...reload, config)
}
async function background(args) {
    const fd = fs.openSync(path.join(state, "controller.log"), "a")
    let child
    try {
        child = spawn(process.execPath, [script, ...args], {
            cwd: home, detached: true, windowsHide: true, stdio: ["ignore", fd, fd, "ipc"] })
    } finally { fs.closeSync(fd) }
    try {
        const answer = await new Promise((resolve, reject) => {
            child.once("error", reject)
            child.once("exit", code => reject(new Error("Controller exited during startup (" + code + "). See state/controller.log.")))
            child.once("message", resolve)
        })
        if (!answer.ok) throw new Error(answer.error)
        return answer
    } finally { if (child.connected) child.disconnect(); child.unref() }
}

async function restartController(campaignId, ticket, config) {
    try { await background(["_run", "resume", String(Date.now()), "{}", campaignId, ticket]) }
    catch (error) {
        if (await active()) return
        const info = maybeJson(controller)
        if (info?.campaignId !== campaignId || restartTicket(roundRequest(info)) !== ticket) return
        const reason = "Restart failed. " + error.message
        // Keep the completed round and its verdict so resume can retry the handoff.
        save(controller, { ...info, updated: iso(), restartError: reason })
        terminalAlert(home, config, { ...info, phase: "failed", reason })
    }
}
function requestRestart(campaignId, options) {
    const ticket = randomUUID()
    if (options.window) save(windowFile(campaignId), options.window)
    save(roundStopFile(campaignId), { at: iso(), restart: ticket, effort: options.effort, onlyIfContinuing: options.onlyIfContinuing, repeat: options.repeat })
    return ticket
}
// A controller launched before restart support honors the same finish-round
// marker, but needs an outside process to launch the updated controller.
async function legacyHandoff(campaignId, options) {
    const config = settings()
    const running = await active(), info = maybeJson(controller)
    if (!running || info?.campaignId !== campaignId || ["stopped", "converged", "failed"].includes(info.phase))
        throw new Error("The selected campaign is no longer running.")
    const ticket = requestRestart(campaignId, options)
    process.send?.({ ok: true })
    for (;;) {
        const live = await active(), current = maybeJson(controller)
        const request = roundRequest(current)
        if (current?.campaignId !== campaignId || restartTicket(request) !== ticket) return
        if (!live) {
            if (completedBoundary(current.reason, request)) await restartController(campaignId, ticket, config)
            return
        }
        await delay(500)
    }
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
    if (action === "requests") {
        if (rest.length > 1) throw new Error("Use requests [RUN-ID].")
        const id = rest[0] ?? maybeJson(controller)?.run
        if (!id) { console.log("No saved review round."); return }
        const run = path.resolve(home, "runs", id)
        if (path.relative(path.join(home, "runs"), path.dirname(run))) throw new Error("Use a run ID from this checkout.")
        const meta = readJson(path.join(run, "run.json"))
        try {
            if (meta.threadId) await codex.readReviewerRequests({ binary: settings().codex, work: path.join(run, "work"),
                log: path.join(run, "requests.log"), threadId: meta.threadId, since: Date.parse(meta.started), savedTurn: meta.turnId,
                attention: request => recordRequest(run, request) })
        } finally { console.log(requestHistory(run)) }
        return
    }
    if (action === "incomplete") { console.log(writeIncompleteLog(home).trimEnd()); return }
    if (action === "incidents") {
        if (!rest.length) console.log(incidentLog(home).trimEnd())
        else if (rest.length === 2 && rest[0] === "sent") console.log(markIncidentSent(home, rest[1]))
        else if (rest.length === 2 && rest[0] === "preview") console.log(previewIncident(home, rest[1]))
        else if (rest.length === 2 && rest[0] === "send") console.log(await submitIncident(home, rest[1], p => uploadFeedback(settings().codex, home, p)))
        else throw new Error("Use incidents or incidents preview|send|sent CASE-ID.")
        return
    }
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
    if (["start", "once", "resume"].includes(action)) {
        const requested = Date.now(), options = launchArgs(rest, requested)
        const answer = await background(["_run", action, String(requested), JSON.stringify(options)])
        console.log("Review controller started. " + (answer.graceful ? "Graceful stop " : "Hard deadline ") + answer.until + ". Requested effort " + answer.effort + ".")
        return
    }
    if (action === "stop" || action === "restart") {
        let options = {}
        if (action === "restart") {
            options = launchArgs(rest, Date.now(), true)
            if (options.fresh) throw new Error("Restart continues the current campaign. Use start --new for a fresh campaign.")
        } else if (rest.length) {
            if (rest.length !== 2 || rest[0] !== "--after-hours") throw new Error("Use stop [--after-hours N] to finish a round or abort to interrupt it now.")
            options = launchArgs(["--stop-after-hours", rest[1]])
        }
        const running = await active(), info = maybeJson(controller)
        if (!running || ["stopped", "converged", "failed"].includes(info?.phase)) {
            if (action === "stop" && roundRequest(info)?.restart) save(roundStopFile(info.campaignId), { at: iso() })
            console.log("Already stopped.")
            return
        }
        if (!info?.campaignId) throw new Error("This running controller predates graceful stop. Use abort to interrupt it.")
        if (action === "restart" || (options.window && info.graceful === undefined)) {
            if (info.graceful === undefined) await background(["_handoff", info.campaignId, JSON.stringify({ ...options, onlyIfContinuing: action === "stop" })])
            else requestRestart(info.campaignId, options)
            console.log(options.repeat ? "Repeating mode requested after publication. A clean first pass ends the campaign."
                : "Restart requested. The current round can finish and publish before the controller reloads.")
        } else if (options.window) {
            save(windowFile(info.campaignId), options.window)
        } else {
            save(roundStopFile(info.campaignId), { at: iso() })
            console.log("Will stop before starting another round. The current round can finish and publish its report.")
        }
        if (options.window?.graceful) console.log("Scheduled graceful stop " + options.window.until + ". The round in progress then can finish.")
        return
    }
    if (action === "abort") {
        if (rest.length) throw new Error("Use abort without arguments to interrupt immediately.")
        save(abortFile, { at: Date.now() })
        for (let i = 0; i < 20 && await active(); i++) await delay(500)
        console.log(await active() ? "Abort requested. The controller is closing its current operation." : "Stopped.")
        return
    }
    if (action === "finish") { console.log(archive(home, rest[0], rest.slice(1).join(" "))); return }
    if (action === "_run" && process.send && ["start", "once", "resume"].includes(rest[0]))
        return run(rest[0], Number(rest[1]), JSON.parse(rest[2]), rest[3], rest[4])
    if (action === "_handoff" && process.send) return legacyHandoff(rest[0], JSON.parse(rest[1]))
    throw new Error("Commands: init CHECKOUT | status | requests [RUN-ID] | findings | incidents | incomplete | check RUN-ID | start [--new] | resume | once | restart [--repeat] | stop [--after-hours N] | abort | finish REPORT.md DISPOSITION. Launch options: --effort LEVEL and --hours N | --until ISO | --stop-after-hours N.")
}
if (process.argv[1] && !path.relative(path.resolve(process.argv[1]), script)) main(process.argv.slice(2)).catch(e => {
    const message = e.code === "EADDRINUSE" ? "A review controller is already running." : e.message
    if (process.connected) process.send?.({ ok: false, error: message })
    console.error(message)
    process.exitCode = 1
})
