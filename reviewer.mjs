import { spawn, spawnSync } from "node:child_process"
import { createInterface } from "node:readline"
import { appendFileSync } from "node:fs"

const delay = ms => new Promise(done => setTimeout(done, ms))

export function rpcClient(binary, cwd, log) {
    const env = { ...process.env }
    delete env.CODEX_THREAD_ID
    const child = spawn(binary, ["app-server", "--stdio"], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    const pending = new Map()
    let serial = 0, closed = false, exited = false, exitError
    const events = new Set()
    function ended(error) {
        if (closed) return
        closed = true
        exitError = error
        for (const call of pending.values()) call.reject(error)
        pending.clear()
        for (const listen of events) listen("transport/closed", { message: error.message })
    }
    child.once("error", ended)
    child.once("exit", (code, signal) => { exited = true; ended(new Error("Codex app-server closed (" + (code ?? signal) + ")")) })
    child.stdin.on("error", ended)
    child.stderr.on("data", chunk => appendFileSync(log, chunk))
    const send = message => child.stdin.write(JSON.stringify(message) + "\n")
    createInterface({ input: child.stdout }).on("line", line => {
        let msg
        try { msg = JSON.parse(line) } catch { return }
        if (msg.id !== undefined && !msg.method) {
            const call = pending.get(msg.id)
            if (!call) return
            pending.delete(msg.id)
            if (msg.error) call.reject(new Error(call.method + ": " + msg.error.message))
            else call.resolve(msg.result)
        } else if (msg.method && msg.id !== undefined) {
            // No external tools or approvals are required for a local review.
            send({ id: msg.id, error: { code: -32601, message: "Unattended local review has no interactive client for " + msg.method } })
        } else if (msg.method) {
            for (const listen of events) listen(msg.method, msg.params)
        }
    })
    return {
        events,
        request(method, params, timeout = 30000) {
            if (closed) return Promise.reject(exitError)
            const id = ++serial
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(id)
                    reject(new Error("No reply to " + method))
                }, timeout)
                pending.set(id, { method, resolve: r => { clearTimeout(timer); resolve(r) },
                    reject: e => { clearTimeout(timer); reject(e) } })
                send({ id, method, params })
            })
        },
        notify(method) { send({ method }) },
        async close() {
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
    previousThread, savedTurn, recovering = false, recoveryNote, open = rpcClient }) {
    if (stopped()) throw new Error(stopped())
    const rpc = open(binary, work, log)
    let threadId, turnId, failure, goal, lastTurn, armed = false, finishedAt = 0
    function onEvent(method, p) {
        if (!p) return
        if (method === "transport/closed") { failure = p.message; return }
        if (p.threadId !== threadId || !threadId) return
        if (method === "turn/started") {
            turnId = p.turn.id
            lastTurn = undefined
            try { checkpoint({ turnId }) } catch (e) { failure = e.message }
        } else if (method === "turn/completed") {
            turnId = undefined
            lastTurn = p.turn.status
            finishedAt = Date.now()
            if (lastTurn !== "completed") failure = p.turn.error?.message ?? lastTurn
        } else if (method === "thread/goal/updated") {
            if (!armed || (p.goal?.objective && p.goal.objective !== objective)) return
            goal = p.goal?.status
            if (["usageLimited", "budgetLimited", "blocked", "paused"].includes(goal)) failure = "Reviewer goal " + goal
        } else if (method === "error" && !p.willRetry) {
            failure = p.error?.message ?? "Reviewer turn failed"
        }
    }
    rpc.events.add(onEvent)
    let completed = false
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
                    initialTurnsPage: { limit: 1, sortDirection: "desc" } })
            } catch (e) {
                if (!/no (?:rollout|session|thread) found|(?:thread|session|rollout)[^\n]*(?:not found|does not exist)/i.test(e.message)) throw e
                replacedThread = previousThread
            }
            if (started && started.thread.id !== previousThread) throw new Error("Codex resumed a different reviewer thread")
        }
        if (stopped()) throw new Error(stopped())
        started ??= await rpc.request("thread/start", { ...common, allowProviderModelFallback: false })
        threadId = started.thread.id
        checkpoint({ threadId, model: started.model, effort: started.reasoningEffort, phase: "reviewing",
            ...(replacedThread ? { roundInChat: 1, replacedThread, turnId: null } : {}) })
        if (started.reasoningEffort !== effort) throw new Error("Reasoning effort mismatch. Requested " + effort + ", received " + started.reasoningEffort)
        if (stopped()) throw new Error(stopped())
        const latest = started.initialTurnsPage?.data?.[0]
        if (recovering && savedTurn && latest?.id === savedTurn && latest.status === "completed") {
            // The app may have acknowledged the turn just before we lost power.
            // A draft rejected by validation still needs a model turn to repair it.
            try { completed = hasResult() } catch { /* Continue from the saved evidence. */ }
            if (completed) return { threadId }
        }
        if (started.thread.status?.type === "active" && latest?.status === "inProgress") {
            if (!recovering || (savedTurn && latest.id !== savedTurn)) throw new Error("Unexpected active turn on the saved reviewer thread")
            turnId = latest.id
            checkpoint({ turnId })
        } else {
            const input = recoveryNote ? objective + "\n\n" + recoveryNote : objective
            const turn = await rpc.request("turn/start", { threadId, cwd: work, effort, input: [{ type: "text", text: input }] })
            if (!lastTurn) turnId = turn.turn.id
            checkpoint({ turnId: turn.turn.id })
        }
        if (stopped()) throw new Error(stopped())
        armed = true
        const set = await rpc.request("thread/goal/set", { threadId, objective, origin: "user", status: "active" })
        goal ??= set.goal.status
        for (;;) {
            if (stopped()) throw new Error(stopped())
            if (failure) throw new Error(failure)
            if (lastTurn === "completed" && hasResult()) {
                // A successful turn can leave the native goal active. Mark it
                // complete only after the controller has validated the result.
                completed = true
                return { threadId, goal }
            }
            if (lastTurn === "completed" && goal === "complete")
                throw new Error("Goal closed without a finished report")
            if (lastTurn === "completed" && Date.now() - finishedAt > 90000)
                throw new Error("Idle goal produced no report or continuation")
            await delay(500)
        }
    } finally {
        if (threadId) {
            try {
                if (completed && goal !== "complete")
                    await rpc.request("thread/goal/set", { threadId, status: "complete", origin: "automatic" }, 3000)
                if (!completed && goal === "active" && stopped() === "stop requested")
                    await rpc.request("thread/goal/set", { threadId, status: "paused", origin: "user" }, 3000)
            } catch { /* Closing our private server also ends this run. */ }
            if (!completed && turnId) {
                try { await rpc.request("turn/interrupt", { threadId, turnId }, 3000) } catch {}
            }
        }
        rpc.events.delete(onEvent)
        await rpc.close()
    }
}
