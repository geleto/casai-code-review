import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// Connected Phase 6 probes publish their loopback URL beside the witness.
function advertisement(file) {
    try {
        const version = statSync(file, { bigint: true }).mtimeNs
        return { version, address: readFileSync(file, 'utf8').trim() }
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
    }
}

async function nextAddress(file, previous, exit) {
    const until = Date.now() + 30000
    while (Date.now() < until) {
        const current = advertisement(file)
        if (current?.address && (current.version !== previous?.version || current.address !== previous?.address)) {
            if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(current.address))
                throw new Error('The probe must serve its test on a loopback port.')
            return current.address
        }
        if (await Promise.race([exit.then(() => true), delay(100, false)]))
            throw new Error('The evidence runner exited before the probe published its URL.')
    }
    throw new Error('The probe did not publish a fresh browser-url.txt within 30 seconds.')
}

async function main([probe, checkout, ...options]) {
    if (!probe || !checkout)
        throw new Error('Usage: node dev-browser.mjs PROBE.mjs CHECKOUT [--case connected] --save RECEIPT.json')
    const root = path.dirname(fileURLToPath(import.meta.url))
    const require = createRequire(import.meta.url)
    const { chromium } = require(require.resolve('playwright', { paths: [root, path.resolve(root, '../cascada')] }))
    const browser = await chromium.launch({ headless: true, executablePath: process.env.CASAI_REVIEW_CHROMIUM })
    try {
        const page = await browser.newPage()
        const file = path.resolve(path.dirname(probe), 'browser-url.txt')
        const previous = advertisement(file)
        const runner = spawn(process.execPath, [path.join(root, 'evidence.mjs'), probe, checkout, ...options],
            { windowsHide: true, stdio: 'inherit' })
        const exit = once(runner, 'close')
        const address = await nextAddress(file, previous, exit)
        await page.goto(address, { waitUntil: 'commit', timeout: 15000 })
        const [code, signal] = await exit
        if (code !== 0) throw new Error('The browser evidence runner exited with ' + (signal ?? code) + '.')
    } finally {
        await browser.close()
    }
}

main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
})
