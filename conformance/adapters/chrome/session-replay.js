/*
 * posthog-js recording a session in a real Chrome (REPLAY.md §7): a page
 * clicked, typed into, scrolled and navigated, its console written to, and
 * every request posthog-js sent to `/s/` kept with its bytes as sent, for
 * conformance/session-replay.test.ts to replay through Plovent.
 *
 *   node chrome/session-replay.js
 *
 * writes ../session-replay/posthog-js@<version>.json. Part of Plovent
 * (Apache-2.0).
 *
 * posthog-js runs as a site runs it: `array.js`, with `api_host` this
 * server's own `/posthog`, the reverse proxy PostHog recommends and the path
 * Plovent serves PostHog's protocol at. So:
 *
 *   - remote config is Plovent's own (packages/wire-posthog/src/responses.ts),
 *     with recording on and console logs in it;
 *   - posthog-js loads its recorder from api_host, and Plovent's script route
 *     (packages/edge/src/scripts.ts) answers, from the installed posthog-js's
 *     dist/ in place of jsDelivr, which has the same files;
 *   - `/s/` is answered `{"status":"Ok"}`, as Plovent answers it.
 *
 * Every other request is answered as Plovent would and only its path kept,
 * which says what posthog-js asked for, the recorder's script among them.
 *
 * opt_out_useragent_filter is on, as in posthog-js.js beside this: posthog-js
 * drops everything headless Chrome sends otherwise.
 *
 * Chrome is found at CHROME_PATH, or the usual macOS and Linux locations.
 */

const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const express = require('express')
const puppeteer = require('puppeteer-core')

const SDK_VERSION = require('posthog-js/package.json').version
const DIST = path.dirname(require.resolve('posthog-js/dist/array.js'))
const TOKEN = 'phc_sessionreplayconformance'
const OUT = path.resolve(__dirname, '../../session-replay', `posthog-js@${SDK_VERSION}.json`)

const RESPONSES = path.resolve(__dirname, '../../../packages/wire-posthog/src/responses.ts')
const SCRIPTS = path.resolve(__dirname, '../../../packages/edge/src/scripts.ts')

/** What the page is made to do: the test holds Plovent's counts to it. */
const DID = {
    // #one twice, #two, #log; then #two on the second page.
    clicks: 5,
    typed: 'hello',
    console: { log: 1, warn: 1, error: 1 },
    pages: ['/', '/second'],
}

const PAGE = `<!doctype html>
<html>
  <head>
    <title>replay</title>
    <script src="/static/array.js"></script>
    <script>
      posthog.init(${JSON.stringify(TOKEN)}, {
        api_host: location.origin + '/posthog',
        autocapture: false,
        capture_pageleave: false,
        disable_surveys: true,
        opt_out_useragent_filter: true,
      })
    </script>
  </head>
  <body style="height: 3000px">
    <button id="one">One</button>
    <button id="two">Two</button>
    <button id="log">Log</button>
    <input id="name" />
    <p id="text">Some text to record.</p>
    <script>
      // From a click, so a console line's trace is the page's own.
      document.getElementById('log').addEventListener('click', () => {
        console.log('a log line')
        console.warn('a warning')
        console.error('an error')
      })
    </script>
  </body>
</html>`

function chromePath() {
    const candidates = [
        process.env.CHROME_PATH,
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
    ].filter(Boolean)
    const found = candidates.find((p) => existsSync(p))
    if (!found) throw new Error('Chrome not found; set CHROME_PATH')
    return found
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A web Response, from Plovent's handlers, written to Express. */
async function relay(response, res) {
    res.status(response.status)
    response.headers.forEach((value, key) => res.set(key, value))
    res.send(Buffer.from(await response.arrayBuffer()))
}

async function main() {
    const responses = await import(pathToFileURL(RESPONSES).href)
    const scripts = await import(pathToFileURL(SCRIPTS).href)
    const recording = {
        sdk: { name: 'posthog-js', version: SDK_VERSION },
        chrome: null,
        recorded_at: Date.now(),
        token: TOKEN,
        did: DID,
        requested: [],
        requests: [],
    }
    const config = { hasFeatureFlags: false, sessionRecording: responses.sessionRecordingConfig(true) }
    // jsDelivr's copy of a release's dist/, from the installed one.
    const fetchScript = async (url) => {
        const match = /^https:\/\/cdn\.jsdelivr\.net\/npm\/posthog-js@([^/]+)\/dist\/([a-z0-9-]+\.js)$/.exec(url)
        const file = match && match[1] === SDK_VERSION ? path.join(DIST, match[2]) : null
        if (!file || !existsSync(file)) return new Response('Not found', { status: 404 })
        return new Response(readFileSync(file), { status: 200 })
    }

    const app = express()
    app.use(express.raw({ type: () => true, limit: '30mb' }))
    app.get(['/', '/second'], (_req, res) => res.type('html').send(PAGE))
    app.get('/static/array.js', (_req, res) => res.type('js').send(readFileSync(path.join(DIST, 'array.js'))))
    app.get('/favicon.ico', (_req, res) => res.status(204).end())
    app.all(/^\/posthog\//, async (req, res) => {
        const search = req.originalUrl.slice(req.path.length)
        const rest = req.path.slice('/posthog'.length)
        recording.requested.push(`${req.method} ${rest}${search}`)
        const request = new Request(`${origin}${req.originalUrl}`, {
            method: req.method,
            headers: { origin },
        })
        const configPath = /^\/array\/([^/]+)\/config(\.js)?$/.exec(rest)
        if (configPath) {
            return relay(
                configPath[2]
                    ? responses.remoteConfigScriptResponse(request, decodeURIComponent(configPath[1]), config)
                    : responses.remoteConfigResponse(request, config),
                res
            )
        }
        if (scripts.isScriptPath(rest)) return relay(await scripts.handleScript(request, rest, fetchScript), res)
        if (rest === '/flags/' || rest === '/flags') {
            return relay(responses.flagsResponse(request, { now: Date.now(), requestId: 'r', config }), res)
        }
        if (rest === '/s/' || rest === '/s') {
            const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
            const headers = {}
            for (const key of ['content-type', 'content-encoding', 'user-agent']) {
                if (req.headers[key]) headers[key] = req.headers[key]
            }
            recording.requests.push({
                at: Date.now(),
                method: req.method,
                path: rest,
                query: search,
                headers,
                body: body.toString('base64'),
            })
        }
        return relay(responses.captureOk(request), res)
    })

    const server = await new Promise((resolve) => {
        const listening = app.listen(0, () => resolve(listening))
    })
    const origin = `http://localhost:${server.address().port}`

    const browser = await puppeteer.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox'] })
    try {
        recording.chrome = await browser.version()
        const page = await browser.newPage()
        await page.setViewport({ width: 1024, height: 768 })
        page.on('pageerror', (error) => console.error('page error:', error.message))
        await page.goto(`${origin}/`, { waitUntil: 'load' })
        await page.waitForFunction(() => window.posthog?.sessionRecordingStarted?.() === true, { timeout: 20_000 })
        // The full snapshot is taken as recording starts; what follows is incremental.
        await sleep(500)

        for (const [x, y] of [
            [100, 100],
            [200, 150],
            [300, 200],
        ]) {
            await page.mouse.move(x, y, { steps: 5 })
        }
        await page.click('#one')
        await page.click('#one')
        await page.click('#two')
        await page.type('#name', DID.typed, { delay: 50 })
        await page.click('#log')
        await page.evaluate(() => window.scrollTo(0, 800))
        // posthog-js flushes its buffer every 2 seconds and sends every 3.
        await sleep(6000)
        // A second page in the same tab: the same session and window, a new
        // full snapshot, and whatever the first page held sent as it unloads.
        await page.goto(`${origin}/second`, { waitUntil: 'load' })
        await page.waitForFunction(() => window.posthog?.sessionRecordingStarted?.() === true, { timeout: 20_000 })
        await sleep(500)
        await page.click('#two')
        await sleep(6000)
        await page.close()
        await sleep(1000)
    } finally {
        await browser.close()
        server.close()
    }

    if (recording.requests.length === 0) throw new Error('posthog-js sent nothing to /s/')
    mkdirSync(path.dirname(OUT), { recursive: true })
    writeFileSync(OUT, `${JSON.stringify(recording, null, 2)}\n`)
    console.log(
        `${recording.requests.length} requests to /s/, ${recording.requested.length} in all: ${path.relative(process.cwd(), OUT)}`
    )
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
