import { spawn, spawnSync } from "node:child_process"
import { createInterface } from "node:readline"
import { appendFileSync } from "node:fs"

const delay = ms => new Promise(done => setTimeout(done, ms))

// Only failures at the Codex boundary can put a round into reconnect mode.
// An offline probe or a broken local checkout is still an ordinary review error.
function connectionError(message) {
    return Object.assign(new Error(message), { retryable: true })
}
function reviewerError(detail, prefix = "") {
    const message = detail?.message || "Reviewer turn failed"
    const description = [message, detail?.additionalDetails ?? detail?.data?.additionalDetails].filter(Boolean).join(" ")
    const info = detail?.codexErrorInfo ?? detail?.data?.codexErrorInfo
    const [kind, data] = typeof info === "object" && info ? Object.entries(info)[0] ?? [] : [info]
    const statusText = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?: status)?|status(?: code)?)\s*[:=]?\s*(\d{3})\b|\b(401|403|429) (?:Unauthorized|Forbidden|Too Many Requests)/i.exec(description)
    const status = data?.httpStatusCode ?? Number(statusText?.[1] ?? statusText?.[2])
    const error = new Error(prefix + message)
    if ((status >= 400 && status < 500 && status !== 408) ||
        ["unauthorized", "badRequest", "usageLimitExceeded", "rateLimitExceeded", "sessionBudgetExceeded", "contextWindowExceeded",
            "cyberPolicy", "bioPolicy", "misalignmentPolicyViolation"].includes(kind) ||
        /^This content was flagged for possible cybersecurity risk\b/i.test(message) ||
        /quota exceeded|usage limit|rate limit exceeded|invalid[_ ]grant|token (?:has been )?revoked/i.test(description))
        return Object.assign(error, { retryable: false })
    if (status === 408 || (status >= 500 && status < 600) ||
        ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts", "serverOverloaded"].includes(kind))
        return connectionError(error.message)
    if (kind && kind !== "other") return error
    const networkMessages = [
        /\b(?:EAI_AGAIN|ENOTFOUND|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b/i,
        /stream disconnected|network (?:error|is unreachable|is down|request failed)|error (?:sending|connecting) request/i,
        /failed to (?:connect|resolve|lookup address)|dns error|host not found|connection (?:reset|refused|closed|timed out)/i,
        /timed out (?:connecting|waiting for (?:the )?(?:response|websocket))|socket hang up/i,
    ]
    if (networkMessages.some(pattern => pattern.test(description)))
        return connectionError(error.message)
    return error
}

export function rpcClient(binary, cwd, log, stopped) {
    const env = { ...process.env }
    delete env.CODEX_THREAD_ID
    const child = spawn(binary, ["app-server", "--stdio"], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    const pending = new Map()
    let serial = 0, closed = false, exited = false, initialized = false, exitError
    const events = new Set()
    const stopPoll = stopped && setInterval(() => {
        const reason = pending.size && stopped()
        if (reason) for (const [id, call] of pending) {
            if (call.cleanup) continue
            pending.delete(id)
            call.reject(new Error(reason))
        }
    }, 500).unref()
    function ended(error) {
        if (closed) return
        closed = true
        exitError = error
        for (const call of pending.values()) call.reject(error)
        pending.clear()
        for (const listen of events) listen("transport/closed", error)
    }
    child.once("error", ended)
    child.once("exit", () => { exited = true })
    const transportEnded = message => ended(initialized ? connectionError(message) : new Error(message))
    child.once("close", (code, signal) => transportEnded("Codex app-server closed (" + (code ?? signal) + ")"))
    child.stdin.on("error", e => transportEnded(e.message))
    child.stderr.on("data", chunk => appendFileSync(log, chunk))
    const send = message => child.stdin.write(JSON.stringify(message) + "\n")
    createInterface({ input: child.stdout }).on("line", line => {
        let msg
        try { msg = JSON.parse(line) } catch { return }
        if (msg.id !== undefined && !msg.method) {
            const call = pending.get(msg.id)
            if (!call) return
            pending.delete(msg.id)
            if (msg.error) call.reject(reviewerError(msg.error, call.method + ": "))
            else {
                if (call.method === "initialize") initialized = true
                call.resolve(msg.result)
            }
        } else if (msg.method && msg.id !== undefined) {
            // No external tools or approvals are required for a local review.
            send({ id: msg.id, error: { code: -32601, message: "Unattended local review has no interactive client for " + msg.method } })
        } else if (msg.method) {
            for (const listen of events) listen(msg.method, msg.params)
        }
    }).once("error", e => transportEnded(e.message)).once("close", () => transportEnded("Codex app-server closed its output"))
    return {
        events,
        request(method, params, timeout = 30000) {
            if (closed) return Promise.reject(exitError)
            const id = ++serial
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(id)
                    reject(connectionError("No reply to " + method))
                }, timeout)
                const cleanup = method === "turn/interrupt" || (method === "thread/goal/set" && params.status === "paused")
                pending.set(id, { method, cleanup, resolve: r => { clearTimeout(timer); resolve(r) },
                    reject: e => { clearTimeout(timer); reject(e) } })
                send({ id, method, params })
            })
        },
        notify(method) { send({ method }) },
        async close() {
            clearInterval(stopPoll)
            if (exited || !child.pid) return
            child.stdin.end()
            const deadline = Date.now() + 3500
            while (!exited && Date.now() < deadline) await delay(100)
            if (!exited) {
                if (process.platform === "win32")
                    spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 4500 })
                else child.kill("SIGKILL")
            }
        }
    }
}

// The client owns only this one reviewer. It never resumes the supervisor.
export async function reviewRound({ binary, effort, work, log, objective, stopped, checkpoint, hasResult,
    previousThread, savedTurn, turnBase, previousFailure, recovering = false, finishOnly = false, recoveryNote, open = rpcClient }) {
    if (stopped()) throw new Error(stopped())
    const rpc = open(binary, work, log, stopped)
    let threadId, turnId, failure, goal, lastTurn, armed = false, finishedAt = 0, completed = finishOnly
    let nextCheck = Date.now() + 60000, nativeRetry, attachingTurn, observed = 0, attaching = true
    function rememberFailure(error) {
        if (!failure || error.retryable === false || (failure.retryable === undefined && error.retryable === true))
            failure = error
    }
    function observe(turn, status) {
        observed++
        if (turnId !== turn.id) checkpoint({ turnId: turn.id })
        turnId = turn.id
        lastTurn = status === "inProgress" ? undefined : status
        if (lastTurn) {
            finishedAt = Date.now()
            if (status !== "completed") rememberFailure(turn.error ? reviewerError(turn.error) :
                (status === "failed" && nativeRetry?.error) || new Error(status))
        }
    }
    function onEvent(method, p) {
        if (!p) return
        if (method === "transport/closed") { rememberFailure(p); return }
        const turnEvent = method === "turn/started" || method === "turn/completed"
        // A live turn can finish between the server's resume snapshot and its reply.
        if (attaching) {
            if (recovering && p.threadId === previousThread && turnEvent)
                attachingTurn = { ...p.turn, status: method === "turn/started" ? "inProgress" : p.turn.status }
            return
        }
        if (p.threadId !== threadId || !threadId) return
        if (turnBase && (p.turn?.id ?? p.turnId) === turnBase) return
        if (method === "error") {
            if (turnId && p.turnId && p.turnId !== turnId) return
            const error = reviewerError(p.error)
            if (!p.willRetry || error.retryable === false) rememberFailure(error)
            else if (error.retryable && !nativeRetry) nativeRetry = { error, at: Date.now() }
            return
        }
        if (method === "thread/status/changed" && ["idle", "systemError"].includes(p.status?.type)) nextCheck = 0
        if (turnEvent) {
            if (method === "turn/completed" && turnId && p.turn.id !== turnId) return
            try { observe(p.turn, method === "turn/started" ? "inProgress" : p.turn.status) }
            catch (e) { rememberFailure(e) }
        }
        if (turnEvent || method.startsWith("item/")) {
            nextCheck = Date.now() + 60000
            nativeRetry = undefined
        } else if (method === "thread/goal/updated") {
            if (!armed || (p.goal?.objective && p.goal.objective !== objective)) return
            goal = p.goal?.status
        }
    }
    rpc.events.add(onEvent)
    async function finishGoal() {
        if (!goal) {
            const saved = (await rpc.request("thread/goal/get", { threadId })).goal
            goal = saved?.objective === objective ? saved.status : "complete"
        }
        if (goal !== "complete") await rpc.request("thread/goal/set", { threadId, status: "complete", origin: "automatic" })
        checkpoint({ goalPending: false })
        return { threadId, goal }
    }
    try {
        await rpc.request("initialize", { clientInfo: { name: "local_review_loop", version: "1" }, capabilities: { experimentalApi: true } })
        rpc.notify("initialized")
        const auth = await rpc.request("account/read", { refreshToken: false })
        if (auth.account?.type !== "chatgpt") throw new Error("This loop requires the signed-in ChatGPT account")
        if (stopped()) throw new Error(stopped())
        const common = { cwd: work, modelProvider: "openai", approvalPolicy: "never",
            sandbox: "workspace-write", config: { model_reasoning_effort: effort } }
        let started, replacedThread
        if (previousThread) {
            try {
                started = await rpc.request("thread/resume", { ...common, threadId: previousThread, excludeTurns: true,
                    initialTurnsPage: { limit: 1, sortDirection: "desc", itemsView: "notLoaded" } })
            } catch (e) {
                const detail = e.message.replace(/^thread\/resume:\s*/, "")
                if (e.retryable !== undefined || !/\bno (?:rollout|session|thread) found\b|\b(?:thread|session|rollout)(?: (?:with )?id)?(?: [\w-]+)? (?:not found|does not exist)\b/i.test(detail)) throw e
                if (finishOnly) { checkpoint({ goalPending: false }); return { threadId: previousThread } }
                replacedThread = previousThread
            }
            if (started && started.thread.id !== previousThread) throw new Error("Codex resumed a different reviewer thread")
        }
        if (stopped()) throw new Error(stopped())
        started ??= await rpc.request("thread/start", { ...common, allowProviderModelFallback: false })
        threadId = started.thread.id
        if (started.reasoningEffort !== effort) throw new Error("Reasoning effort mismatch. Requested " + effort + ", received " + started.reasoningEffort)
        checkpoint({ threadId, model: started.model, effort: started.reasoningEffort, phase: "reviewing",
            ...(replacedThread ? { roundInChat: 1, replacedThread, turnId: null, turnBase: null } : {}) })
        if (stopped()) throw new Error(stopped())
        if (finishOnly) return await finishGoal()
        let latest = started.initialTurnsPage?.data?.[0]
        if (!replacedThread && attachingTurn) {
            if (latest && attachingTurn.id !== latest.id) {
                // Different turns crossed the resume reply. Read the current tail.
                const event = attachingTurn
                const page = await rpc.request("thread/turns/list", { threadId, limit: 1, itemsView: "notLoaded" })
                latest = (event !== attachingTurn ? attachingTurn : page.data[0]) ?? latest
            } else if (!latest || latest.status === "inProgress") latest = attachingTurn
        }
        let ownsLatest = recovering && !replacedThread && latest &&
            (latest.id === savedTurn || (turnBase !== undefined && latest.id !== turnBase))
        // Older checkpoints can have an active turn but no recorded start reply.
        // Its round-specific goal identifies it on this otherwise reusable thread.
        if (recovering && !replacedThread && !ownsLatest && turnBase === undefined && latest?.status === "inProgress") {
            const saved = await rpc.request("thread/goal/get", { threadId })
            ownsLatest = saved.goal?.objective === objective
            if (attachingTurn?.id === latest.id) latest = attachingTurn
        }
        attaching = false
        if (ownsLatest && latest.status === "failed" && latest.error) {
            // A terminal decision may have arrived offline. Surface it before
            // issuing more work unless the operator already saw this turn's stop.
            const error = reviewerError(latest.error)
            if (error.retryable === false && (latest.id !== savedTurn || error.message !== previousFailure)) {
                checkpoint({ turnId: latest.id })
                throw error
            }
        }
        if (ownsLatest && latest.status === "completed") {
            try { completed = hasResult(true) } catch { /* A rejected draft needs a turn to repair it. */ }
            if (completed) return await finishGoal()
        }
        if ((attachingTurn || started.thread.status?.type === "active") && latest?.status === "inProgress") {
            if (!ownsLatest) throw new Error("Unexpected active turn on the saved reviewer thread")
            observe(latest, latest.status)
        } else {
            // The private thread can span rounds. Save its boundary *before*
            // sending input, so a lost reply can be reconciled without replay.
            turnBase = latest?.id ?? null
            checkpoint({ turnBase, turnId: null })
            const input = recoveryNote ? objective + "\n\n" + recoveryNote : objective
            const turn = await rpc.request("turn/start", { threadId, cwd: work, effort, input: [{ type: "text", text: input }] })
            if (!observed) observe(turn.turn, turn.turn.status ?? "inProgress")
        }
        if (stopped()) throw new Error(stopped())
        if (failure) throw failure
        if (lastTurn === "completed" && hasResult(true)) {
            completed = true
            return await finishGoal()
        }
        armed = true
        const set = await rpc.request("thread/goal/set", { threadId, objective, origin: "user", status: "active" })
        goal ??= set.goal.status
        for (;;) {
            if (stopped()) throw new Error(stopped())
            if (failure) throw failure
            if (["usageLimited", "budgetLimited", "blocked", "paused"].includes(goal))
                throw Object.assign(new Error("Reviewer goal " + goal), { retryable: false })
            if (lastTurn === "completed" && hasResult(goal !== "complete")) {
                completed = true
                return await finishGoal()
            }
            if (lastTurn === "completed" && goal === "complete")
                throw new Error("Goal closed without a finished report")
            if (Date.now() >= nextCheck) {
                // Read local metadata only. A quiet, running probe may take as
                // long as its campaign allows; a lost terminal event must settle.
                const version = observed
                const page = await rpc.request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" })
                nextCheck = Date.now() + 60000
                const recent = page.data[0]
                if (version === observed && recent && recent.id !== turnBase && (recent.id !== turnId || recent.status !== (lastTurn ?? "inProgress"))) {
                    observe(recent, recent.status)
                    if (recent.status !== "inProgress") continue
                }
                if (version === observed && !lastTurn) {
                    const live = await rpc.request("thread/read", { threadId, includeTurns: false })
                    if (version === observed && live.thread.status.type !== "active")
                        throw connectionError("Codex no longer has a live reviewer turn; resuming its checkpoint")
                }
            }
            if (nativeRetry && Date.now() - nativeRetry.at >= 90000) throw nativeRetry.error
            if (lastTurn === "completed" && Date.now() - finishedAt > 90000)
                throw new Error("Idle goal produced no report or continuation")
            await delay(500)
        }
    } catch (e) {
        rememberFailure(e)
        throw failure
    } finally {
        if (threadId) {
            try {
                if (!completed && goal === "active" && stopped() === "abort requested")
                    await rpc.request("thread/goal/set", { threadId, status: "paused", origin: "user" }, 3000)
            } catch { /* Closing our private server also ends this run. */ }
            if (!completed && turnId && !lastTurn && (!failure?.retryable || stopped())) {
                try { await rpc.request("turn/interrupt", { threadId, turnId }, 3000) } catch {}
            }
        }
        rpc.events.delete(onEvent)
        await rpc.close()
    }
}
