import fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

export const digest = value => createHash("sha256").update(value).digest("hex")
export const read = file => fs.readFileSync(file, "utf8")
export const readJson = file => JSON.parse(read(file))
export function maybe(file) { try { return read(file) } catch (e) { if (e.code !== "ENOENT") throw e } }
export function rename(source, dest) {
    for (let wait = 10; ; wait *= 2) {
        try { return fs.renameSync(source, dest) } catch (e) {
            // A Windows reader can briefly hold the previous checkpoint open.
            if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(e.code) || wait > 320) throw e
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
        }
    }
}
export function atomic(file, contents) {
    const temp = file + "." + randomUUID() + ".tmp"
    fs.writeFileSync(temp, contents, { flag: "wx", flush: true })
    try { rename(temp, file) } catch (e) {
        try { fs.unlinkSync(temp) } catch { /* Keep the original rename error. */ }
        throw e
    }
}
export const save = (file, value) => atomic(file, JSON.stringify(value, null, 2) + "\n")

function gitBytes(cwd, ...args) {
    const r = spawnSync("git", ["-C", cwd, ...args], { windowsHide: true, timeout: 90000, maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } })
    if (r.error || r.status !== 0) throw new Error(r.error?.message ?? r.stderr.toString().trim())
    return r.stdout
}
export const git = (cwd, ...args) => gitBytes(cwd, ...args).toString("utf8").trim()
export function textField(value, name) {
    if (typeof value !== "string" || !value.trim()) throw new Error("Missing " + name)
    return value.trim()
}
export function evidence(root, relative) {
    textField(relative, "evidence path")
    if (path.isAbsolute(relative)) throw new Error("Use a relative path for retained evidence")
    const base = fs.realpathSync(root), file = fs.realpathSync(path.resolve(base, relative)), sub = path.relative(base, file)
    if (path.isAbsolute(sub) || !sub || sub === ".." || sub.startsWith(".." + path.sep) ||
        !fs.statSync(file).isFile() || !fs.statSync(file).size)
        throw new Error("Evidence must be a nonempty file under the evidence directory")
    return file
}

const commitId = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/
export const named = value => typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
function checkPoints(points) {
    if (!points || !Object.keys(points).length || Array.isArray(points)) throw new Error("Witness returned no checkpoints")
    for (const [id, point] of Object.entries(points)) {
        if (!named(id) || typeof point?.pass !== "boolean") throw new Error("Invalid checkpoint " + id)
        for (const prop of ["area", "expected", "actual"]) textField(point[prop], id + "." + prop)
    }
}
function checkoutState(dir) {
    const commit = git(dir, "rev-parse", "HEAD")
    const status = git(dir, "status", "--porcelain", "--untracked-files=normal")
    const diff = status ? gitBytes(dir, "diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--") : Buffer.alloc(0)
    return { commit, patch: diff.length ? digest(diff) : null, untracked: /^\?\?/m.test(status), diff }
}

// The controller only reads receipts. Execution is explicit and takes place
// in the calling reviewer or supervisor's environment.
export function replay(probe, checkout, { caseName = null, receiptFile, timeoutSeconds = 120 } = {}) {
    const file = fs.realpathSync(probe), dir = fs.realpathSync(checkout)
    if (caseName !== null && !named(caseName)) throw new Error("Invalid witness case")
    if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 2147483) throw new Error("Use a positive timeout in seconds")
    if (path.relative(dir, fs.realpathSync(git(dir, "rev-parse", "--show-toplevel")))) throw new Error("Pass the checkout root")
    if (receiptFile) {
        const relative = path.relative(dir, path.join(fs.realpathSync(path.dirname(path.resolve(receiptFile))), path.basename(receiptFile)))
        if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
            throw new Error("Save the receipt outside the tested checkout")
    }
    const before = checkoutState(dir), probeHash = digest(fs.readFileSync(file)), start = performance.now()
    const r = spawnSync(process.execPath, ["--expose-gc", file, dir, ...(caseName ? [caseName] : [])],
        { cwd: path.dirname(file), encoding: "utf8", windowsHide: true, timeout: timeoutSeconds * 1000, maxBuffer: 8 * 1024 * 1024 })
    const seconds = (performance.now() - start) / 1000
    if (r.error || r.status !== 0) throw new Error("Witness did not complete: " + (r.error?.message ?? (r.stderr || r.stdout || r.signal || r.status)).toString().slice(-1800))
    const output = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1))
    if (typeof output.checkout !== "string" || path.relative(dir, fs.realpathSync(output.checkout))) throw new Error("Witness reported the wrong checkout")
    checkPoints(output.points)
    const after = checkoutState(dir)
    if (before.commit !== after.commit || before.patch !== after.patch || before.untracked !== after.untracked || digest(fs.readFileSync(file)) !== probeHash)
        throw new Error("Checkout or witness changed during replay")
    const receipt = { version: 1, commit: before.commit, patch: before.patch, untracked: before.untracked, node: process.version,
        case: caseName, probeHash, seconds, points: output.points }
    if (receiptFile) {
        if (before.patch) atomic(receiptFile + ".patch", before.diff)
        save(receiptFile, receipt)
    }
    return receipt
}
export function loadCheck(work, check) {
    const file = evidence(work, check.probe)
    const receipt = readJson(evidence(work, check.receipt))
    if (receipt.version !== 1 || !commitId.test(receipt.commit) || (receipt.patch !== null && !/^[0-9a-f]{64}$/.test(receipt.patch)) ||
        typeof receipt.untracked !== "boolean" || !Number.isFinite(receipt.seconds) || receipt.seconds < 0 || !receipt.node ||
        (receipt.case !== null && !named(receipt.case)) || receipt.case !== (check.case ?? null) || receipt.probeHash !== digest(fs.readFileSync(file)))
        throw new Error("Replay receipt does not match the retained witness " + check.probe)
    checkPoints(receipt.points)
    return receipt
}
export function requireClean(receipt, commit) {
    if (receipt.commit !== commit || receipt.patch !== null || receipt.untracked) throw new Error("Evidence needs a clean checkout of " + commit)
}
export function sameWitness(a, b, ids) {
    if (a.probeHash !== b.probeHash || a.case !== b.case || a.node !== b.node) throw new Error("Comparisons need the same witness, case and Node version")
    for (const id of ids) {
        const x = a.points[id], y = b.points[id]
        if (!Object.hasOwn(a.points, id) || !Object.hasOwn(b.points, id) || x.area !== y.area || x.expected !== y.expected)
            throw new Error("Comparisons need the same expectation at " + id)
    }
}
export function unchangedInputs(repo, from, to, paths) {
    if (!commitId.test(from) || !commitId.test(to)) throw new Error("Prior evidence needs a full commit ID")
    if (from === to) return
    if (!repo || !Array.isArray(paths) || !paths.length) throw new Error("Cross-commit reuse needs its tracked inputs")
    for (const p of paths) if (typeof p !== "string" || /^[\\/]|^[A-Za-z]:/.test(p) || p.includes("\\") || p.split("/").some(v => !v || v === "." || v === ".."))
        throw new Error("Invalid tracked input path " + p)
    function inventory(sha) {
        const entries = gitBytes(repo, "--literal-pathspecs", "ls-tree", "--full-tree", "-z", sha, "--", ...paths).toString().split("\0").filter(Boolean)
        const names = new Set(entries.map(e => e.slice(e.indexOf("\t") + 1)))
        if (paths.some(p => !names.has(p))) throw new Error("A cited input is missing at " + sha)
        return entries.sort().join("\0")
    }
    if (inventory(from) !== inventory(to)) throw new Error("Cited inputs changed since the prior check; rerun the affected probe")
}

if (process.argv[1] && !path.relative(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
    try {
        const [probe, checkout, ...options] = process.argv.slice(2)
        if (!probe || !checkout) throw new Error("Usage: node evidence.mjs PROBE.mjs CHECKOUT [--case KEY] [--save RECEIPT.json] [--timeout SECONDS]")
        const args = {}
        for (let i = 0; i < options.length; i += 2) {
            if (!options[i + 1]) throw new Error("Missing value for " + options[i])
            switch (options[i]) {
                case "--save": args.receiptFile = options[i + 1]; break
                case "--case": args.caseName = options[i + 1]; break
                case "--timeout": args.timeoutSeconds = Number(options[i + 1]); break
                default: throw new Error("Unknown option " + options[i])
            }
        }
        const receipt = replay(probe, checkout, args)
        console.log(JSON.stringify(receipt, null, 2))
        process.exitCode = Object.values(receipt.points).some(p => !p.pass) ? 1 : 0
    } catch (e) { console.error(e.message); process.exitCode = 2 }
}
