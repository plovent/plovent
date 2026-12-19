/*
 * posthog-node capturing exceptions (API.md §5.22): node/exceptions-app.js
 * run twice, each time a process of its own, as a server runs it, with
 * posthog-node's own transport sending to a local server; every request
 * kept with its bytes as sent, for conformance/exceptions.test.ts to replay
 * through Plovent.
 *
 *   node node/posthog-exceptions.js
 *
 * writes ../exceptions/posthog-node@<version>.json. Part of Plovent
 * (Apache-2.0).
 *
 * The first run captures an error it caught, twice, then throws from a
 * timer; the second rejects a promise no one handles. Node's default
 * (`--unhandled-rejections=throw`) makes that an uncaught exception, which
 * posthog-node's autocapture sends as an unhandled rejection. Each uncaught
 * error ends its process, after posthog-node has sent it.
 *
 * Every request is answered as Plovent answers a capture
 * (packages/wire-posthog/src/responses.ts) and kept with its headers, less
 * the connection's own.
 */

const { spawn } = require('node:child_process')
const { mkdirSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const express = require('express')

// posthog-node's `exports` hide package.json, so it is found from the entry point.
const SDK_VERSION = require(path.join(require.resolve('posthog-node'), '../../../package.json')).version
const TOKEN = 'phc_exceptionsconformance_node'
const OUT = path.resolve(__dirname, '../../exceptions', `posthog-node@${SDK_VERSION}.json`)
const RESPONSES = path.resolve(__dirname, '../../../packages/wire-posthog/src/responses.ts')
const APP = 'exceptions-app.js'

/** What each run is made to do: the test holds Plovent's issues to it. */
const DID = {
    runs: ['captured', 'rejected'],
    errors: [
        {
            type: 'Error',
            values: ['the invoice could not be sent: INV-1', 'the invoice could not be sent: INV-2'],
            function: 'sendInvoice',
            how: 'client.captureException',
            mechanism: 'generic',
            handled: true,
        },
        {
            type: 'TypeError',
            values: ['the card was declined'],
            function: 'chargeCard',
            how: 'thrown from a timer, uncaught',
            mechanism: 'onuncaughtexception',
            handled: false,
        },
        {
            type: 'RangeError',
            values: ['the refund was never settled'],
            function: 'settleRefund',
            how: 'a promise rejected, unhandled',
            mechanism: 'onunhandledrejection',
            handled: false,
        },
    ],
}

const DROPPED_HEADERS = new Set(['host', 'connection', 'content-length'])

/**
 * A request's body as its bytes came, into `req.body`: express's body
 * parsers would undo the gzip posthog-node sends under `Content-Encoding`.
 */
function bytesAsSent(req, _res, next) {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
        req.body = Buffer.concat(chunks)
        next()
    })
    req.on('error', next)
}

/** One run of the app, to its exit: its code, and what it wrote to stderr. */
function run(scenario, host) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [APP, scenario], {
            cwd: __dirname,
            env: { PATH: process.env.PATH, HOST: host, TOKEN, TZ: 'UTC' },
            stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        child.stderr.on('data', (chunk) => {
            stderr += chunk
        })
        const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
        child.on('error', reject)
        child.on('exit', (code) => {
            clearTimeout(timer)
            resolve({ code, stderr })
        })
    })
}

async function main() {
    const responses = await import(pathToFileURL(RESPONSES).href)
    const recording = {
        sdk: { name: 'posthog-node', version: SDK_VERSION },
        node: process.version,
        recorded_at: Date.now(),
        token: TOKEN,
        did: DID,
        requests: [],
    }
    let scenario = null

    const server = express()
    server.use(bytesAsSent)
    server.all(/.*/, (req, res) => {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        const headers = {}
        for (const [key, value] of Object.entries(req.headers)) {
            if (!DROPPED_HEADERS.has(key) && typeof value === 'string') headers[key] = value
        }
        recording.requests.push({
            run: scenario,
            at: Date.now(),
            method: req.method,
            path: req.path,
            query: req.originalUrl.slice(req.path.length),
            headers,
            body: body.toString('base64'),
        })
        const request = new Request(`http://localhost${req.originalUrl}`, { method: req.method })
        const answer = responses.captureOk(request)
        res.status(answer.status)
        answer.headers.forEach((value, key) => res.set(key, value))
        answer.text().then((text) => res.send(text))
    })
    const listening = await new Promise((resolve) => {
        const it = server.listen(0, '127.0.0.1', () => resolve(it))
    })
    const host = `http://localhost:${listening.address().port}`

    try {
        for (const name of DID.runs) {
            scenario = name
            const { code, stderr } = await run(name, host)
            // The uncaught error, written as posthog-node's fatal handler writes it, and exit 1.
            console.log(`${name}: exit ${code}; ${stderr.split('\n')[0]}`)
            if (code !== 1) throw new Error(`${name} exited ${code}, where an uncaught error exits 1`)
        }
    } finally {
        listening.close()
    }

    if (recording.requests.length === 0) throw new Error('posthog-node sent nothing')
    mkdirSync(path.dirname(OUT), { recursive: true })
    writeFileSync(OUT, `${JSON.stringify(recording, null, 2)}\n`)
    console.log(`${recording.requests.length} requests: ${path.relative(process.cwd(), OUT)}`)
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
