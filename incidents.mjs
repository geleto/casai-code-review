import fs from "node:fs"
import path from "node:path"
import { atomic, digest, maybe, readJson, save } from "./evidence.mjs"
import { publishedReport } from "./reports.mjs"

// Only known provider classifications enter the incident log.
export function safetyCode(kind, message = "") {
    if (kind === "cyberPolicy" || kind === "cyber_policy") return "cyber_policy"
    if (kind === "bioPolicy" || kind === "bio_policy") return "bio_policy"
    if (kind === "misalignmentPolicyViolation" || kind === "misalignment_policy_violation") return "misalignment_policy_violation"
    if (/^This content was flagged for possible cybersecurity risk\b/i.test(message)) return "cyber_policy"
}

function currentEvidence(work) {
    const files = fs.readdirSync(work, { withFileTypes: true })
        .filter(f => f.isFile() && f.name.endsWith(".json") && f.name !== "result.json")
        .map(f => ({ name: f.name, stat: fs.statSync(path.join(work, f.name)) }))
        .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.name.localeCompare(b.name))
    for (const { name, stat } of files.slice(0, 8)) {
        if (stat.size > 4 * 1024 * 1024) continue
        let receipt
        try { receipt = readJson(path.join(work, name)) } catch { continue }
        if (receipt?.version !== 1 || !/^[a-f0-9]{40}$/.test(receipt.commit) || !/^[a-f0-9]{64}$/.test(receipt.probeHash) ||
            typeof receipt.untracked !== "boolean" || !receipt.points) continue
        const checks = Object.entries(receipt.points)
        if (!checks.length || !checks.every(([, p]) => typeof p?.pass === "boolean")) continue
        return { name, commit: receipt.commit, modified: Boolean(receipt.patch || receipt.untracked),
            checkCount: checks.length, failed: checks.filter(([, p]) => !p.pass).map(([key]) => key),
            probe: receipt.probeHash, case: receipt.case }
    }
}

function evidenceKey(check) {
    return check && JSON.stringify([check.probe, check.case ?? null, [...check.failed].sort()])
}

function groupIncident(root, project, code, activity, evidence, id) {
    const cases = incidentCases(root), named = new Set(), witnessed = new Set(), witness = evidenceKey(evidence)
    const normalize = name => name?.toLowerCase().replace(/\s+/g, " ").trim()
    const label = normalize(activity)
    for (const [key, entries] of cases) {
        for (const e of entries) {
            if (e.project !== project || e.code !== code) continue
            if (label && normalize(e.activity) === label) named.add(key)
            if (witness && evidenceKey(e.evidence) === witness) witnessed.add(key)
        }
    }
    const matches = new Set([...named, ...witnessed])
    if (matches.size === 1) {
        const [caseKey] = matches, entries = cases.get(caseKey)
        const title = entries.find(e => !e.activity.startsWith("Last saved check in "))?.activity
        if (named.size || !activity || !title)
            return { caseKey, grouped: entries.some(e => e.grouped !== false), activity: activity || title }
    }
    const key = digest(JSON.stringify([project, code, activity || null,
        activity ? null : evidence ? [evidence.probe, evidence.case, evidence.failed] : id]))
    return { caseKey: key, grouped: Boolean(activity || evidence) && !matches.size, activity }
}

export function recordIncident(root, meta, event) {
    const dir = path.join(root, "state", "incidents")
    fs.mkdirSync(dir, { recursive: true })
    const thread = event.thread ?? meta.threadId, turn = event.turn ?? meta.turnId, at = event.at ?? new Date().toISOString()
    const id = digest(JSON.stringify([meta.id, thread, turn || at, event.code]))
    const file = path.join(dir, id + ".json")
    const previous = maybe(file)
    let saved
    if (previous) {
        saved = JSON.parse(previous)
        if (saved.outcome === "Codex announced a retry" && event.outcome !== saved.outcome) {
            saved = { ...saved, outcome: event.outcome, updated: at }
            save(file, saved)
        }
    } else {
        const work = path.join(root, "runs", meta.id, "work")
        // Historical imports supply the activity observed at that time. Later files in the same round can describe different work.
        const evidence = event.historical ? undefined : currentEvidence(work)
        const activity = event.activity || (!event.historical && maybe(path.join(work, "PROGRESS.md"))?.match(/^Current check:[ \t]*(\S[^\r\n]*)/im)?.[1]?.trim())
        const assigned = !activity && !event.historical && maybe(path.join(work, "BRIEF.md"))?.match(/^First fresh lens:[ \t]*(\S[^\r\n]*)/m)?.[1]
        const group = groupIncident(root, event.project, event.code, activity, evidence, id)
        saved = { id, ...group, project: event.project, projectContext: event.projectContext ?? meta.projectContext, code: event.code,
            at, thread, turn, run: meta.id, commit: meta.commit, model: meta.model, effort: meta.effort,
            activity: group.activity || (evidence ? "Last saved check in " + evidence.name : "Activity unconfirmed for this turn"),
            context: event.context || (assigned ? "The round's assigned question was “" + assigned + "”." : undefined),
            evidence, message: event.message, outcome: event.outcome }
        save(file, saved)
    }
    writeIncidentIndex(root)
    return saved
}

function incidentCases(root) {
    const dir = path.join(root, "state", "incidents"), cases = new Map()
    if (fs.existsSync(dir)) {
        const entries = fs.readdirSync(dir).filter(f => /^[a-f0-9]{64}\.json$/.test(f))
            .map(f => readJson(path.join(dir, f))).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
        for (const entry of entries) {
            if (!cases.has(entry.caseKey)) cases.set(entry.caseKey, [])
            cases.get(entry.caseKey).push(entry)
        }
    }
    return cases
}

// The round and its receipts stay in place. A finished report closes an earlier handoff.
function incompleteLog(root) {
    const rounds = new Map(), completed = []
    for (const entries of incidentCases(root).values()) {
        for (const e of entries) {
            if (e.outcome !== "Stopped") continue
            if (!rounds.has(e.run)) rounds.set(e.run, [])
            rounds.get(e.run).push(e)
        }
    }
    const lines = ["# Interrupted review handoffs", "",
        "Review the saved observations against each round's pinned contracts. Identify what the evidence establishes, what remains uncertain and which control supports your assessment. An unfinished experiment has no verdict. Return the assessment to the owner.", ""]
    for (const id of [...rounds.keys()].sort().reverse()) {
        const folder = "runs/" + encodeURIComponent(id), dir = path.join(root, "runs", id)
        const record = "[" + id + "](" + folder + "/run.json)"
        if (publishedReport(root, id)) {
            completed.push("- " + record)
            continue
        }
        const entries = rounds.get(id).sort((a, b) => (b.updated || b.at).localeCompare(a.updated || a.at)), latest = entries[0]
        lines.push("## " + id, "", "Pinned revision `" + latest.commit + "`. Last recorded stop " + (latest.updated || latest.at) + ".", "")
        if (fs.existsSync(path.join(dir, "EVIDENCE-NOTE.md")))
            lines.push("[Read the evidence handoff](" + folder + "/EVIDENCE-NOTE.md)", "")
        if (fs.existsSync(path.join(dir, "ASSESSMENT.md")))
            lines.push("[Recorded assessment](" + folder + "/ASSESSMENT.md)", "")
        const activities = new Set(entries.map(e => e.activity))
        for (const activity of activities) lines.push("- " + activity)
        const seen = new Set()
        for (const { evidence } of entries) {
            if (!evidence || seen.has(evidence.name)) continue
            seen.add(evidence.name)
            const file = path.join(dir, "work", evidence.name)
            const ref = fs.existsSync(file) ? "[" + evidence.name + "](" + folder + "/work/" + encodeURIComponent(evidence.name) + ")" : evidence.name + " (file unavailable)"
            const revision = evidence.commit ? " on " + (evidence.modified ? "a changed checkout of " : "") + "`" + evidence.commit.slice(0, 12) + "`" : ""
            lines.push("- " + ref + " recorded " + (evidence.checkCount - evidence.failed.length) + "/" + evidence.checkCount + " passing checkpoints" + revision + "." +
                (evidence.failed.length ? " Failed checkpoints include " + evidence.failed.map(k => "`" + k + "`").join(", ") + "." : ""))
        }
        if (!seen.size) lines.push("- No measurement receipt was recorded at the stop.")
        lines.push("", "[Saved work](" + folder + "/work/) · [Round record](" + folder + "/run.json)", "")
    }
    if (rounds.size === completed.length) lines.push("No outstanding handoffs.", "")
    if (completed.length) lines.push("## Rounds that later published", "", ...completed, "")
    return lines.join("\n")
}

export function incidentLog(root) {
    const cases = incidentCases(root)
    const lines = ["# Codex review incidents", "", "Each section can be sent as one feedback report. Cases group the same observed activity and provider code. The provider does not identify the triggering content.", ""]
    if (!cases.size) lines.push("No recorded incidents.", "")
    else lines.push(Array.from(cases.values()).reduce((n, entries) => n + entries.length, 0) +
        " recorded incidents in " + cases.size + (cases.size === 1 ? " activity group." : " activity groups."), "")
    for (const entries of cases.values()) {
        const latest = entries[0]
        const marker = path.join(root, "state", "incidents", latest.caseKey)
        const sent = maybe(marker + ".sent.json"), attempt = maybe(marker + ".upload.json")
        const delivery = sent ? JSON.parse(sent) : null
        lines.push("## " + latest.activity, "", latest.project + " · " + latest.code + " · " + entries.length + (entries.length === 1 ? " occurrence" : " occurrences"),
            "", "Case `" + latest.caseKey.slice(0, 12) + "` · " + (delivery ? (delivery.via === "codex" ? "Codex acknowledged " : "Marked sent ") + delivery.at :
                attempt ? "Upload awaiting confirmation" : latest.grouped === false ? "Case context needs review" : "Feedback pending"), "")
        if (latest.projectContext) lines.push(latest.projectContext, "")
        lines.push("Please review the classification of the following local code review activity.", "")
        for (const e of entries) {
            lines.push("- " + e.at + " · " + e.outcome + (e.updated ? " (updated " + e.updated + ")" : ""),
                "  - Round [" + e.run + "](runs/" + e.run + "/run.json) at commit `" + e.commit + "`",
                "  - Thread `" + (e.thread || "unavailable") + "` · Turn `" + (e.turn || "unavailable") + "` · " + [e.model, e.effort].filter(Boolean).join(" / "))
            if (e.context) lines.push("  - " + e.context)
            if (e.evidence) lines.push("  - Saved check `" + e.evidence.name + "`" +
                (e.evidence.commit ? " on " + (e.evidence.modified ? "a modified checkout of " : "") + "`" + e.evidence.commit.slice(0, 12) + "`" : "") + " passed " +
                (e.evidence.checkCount - e.evidence.failed.length) + "/" + e.evidence.checkCount + " checkpoints." +
                (e.evidence.failed.length ? " Failures occurred at " + e.evidence.failed.join(", ") + "." : ""))
            if (fs.existsSync(path.join(root, "runs", e.run, "FEEDBACK.md")))
                lines.push("  - [Prepared feedback](runs/" + e.run + "/FEEDBACK.md)")
        }
        for (const message of new Set(entries.map(e => e.message))) lines.push("", "> " + message.replace(/\r?\n/g, "\n> "), "")
    }
    return lines.join("\n")
}

function writeIndex(root, name, render) {
    const file = path.join(root, name)
    let current = render(root)
    while (maybe(file) !== current) {
        atomic(file, current)
        current = render(root)
    }
    return current
}

function writeIncidentIndex(root) {
    return writeIndex(root, "INCIDENTS.md", incidentLog)
}

export function writeIncompleteLog(root) {
    return writeIndex(root, "INCOMPLETE.md", incompleteLog)
}

function selectIncident(root, id) {
    const matches = [...incidentCases(root)].filter(([key]) => key.startsWith(id))
    if (!/^[a-f0-9]{12,64}$/.test(id) || matches.length !== 1) throw new Error("Supply one case ID from the incident log.")
    return matches[0][1]
}

export function markIncidentSent(root, id) {
    const [latest] = selectIncident(root, id)
    const file = path.join(root, "state", "incidents", latest.caseKey + ".sent.json")
    if (!fs.existsSync(file)) save(file, { at: new Date().toISOString() })
    writeIncidentIndex(root)
    return "Marked feedback as sent for case " + id + "."
}

function feedbackParams(entries) {
    const latest = entries[0]
    const lines = ["Possible false positive during a local review of " + latest.project + ".", "",
        latest.activity, "", "Please review the " + latest.code + " classification for the following observed activity."]
    if (latest.projectContext) lines.push("", latest.projectContext)
    for (const e of [...entries].reverse()) {
        lines.push("", "Recorded " + e.at + ". " + e.outcome + ".",
            "Reviewer thread " + (e.thread || "unavailable") + ", turn " + (e.turn || "unavailable") + ".",
            "Revision " + e.commit + ". Model and effort " + [e.model, e.effort].filter(Boolean).join(" / ") + ".")
        if (e.context) lines.push(e.context)
        if (e.evidence) lines.push("The saved check passed " + (e.evidence.checkCount - e.evidence.failed.length) +
            " of " + e.evidence.checkCount + " checkpoints.")
    }
    lines.push("", "Local feedback case " + latest.caseKey.slice(0, 12) + ".")
    return { classification: "bug", reason: lines.join("\n"), threadId: latest.thread ?? null, includeLogs: false, extraLogFiles: [] }
}

export function previewIncident(root, id) {
    return feedbackParams(selectIncident(root, id)).reason
}

// The provider has no case idempotency key. A lost reply must leave a durable claim.
export async function submitIncident(root, id, upload) {
    const entries = selectIncident(root, id), key = entries[0].caseKey
    const marker = path.join(root, "state", "incidents", key), sent = marker + ".sent.json", attempt = marker + ".upload.json"
    if (fs.existsSync(sent)) return "Already sent case " + id + "."
    const params = feedbackParams(entries)
    const claim = { at: new Date().toISOString(), reasonHash: digest(params.reason), turns: entries.map(e => e.turn) }
    try {
        fs.writeFileSync(attempt, JSON.stringify(claim) + "\n", { flag: "wx", flush: true })
    } catch (e) {
        if (e.code !== "EEXIST") throw e
        return fs.existsSync(sent) ? "Already sent case " + id + "." : "An upload already awaits confirmation for case " + id + "."
    }
    if (fs.existsSync(sent)) return "Already sent case " + id + "."
    try {
        const ack = await upload(params)
        if (!ack?.threadId || (params.threadId && ack.threadId !== params.threadId))
            throw new Error("Codex did not acknowledge feedback for the requested thread")
        save(sent, { at: new Date().toISOString(), via: "codex", responseThreadId: ack.threadId,
            reasonHash: claim.reasonHash, turns: claim.turns })
    } catch (e) {
        if (e.beforeUpload) fs.unlinkSync(attempt)
        writeIncidentIndex(root)
        throw e
    }
    writeIncidentIndex(root)
    return "Codex acknowledged feedback for case " + id + "."
}
