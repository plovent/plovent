/*
 * @plovent/browser's session replay in real browsers, against plovent served
 * locally from another origin:
 *
 *   (cd ../../packages/browser && node scripts/build.mjs)
 *   node chrome/plovent-replay.js
 *
 * plovent runs under `wrangler dev` (plovent-replay/worker.ts: the edge's
 * router, recordings in memory, a project recording console lines, network
 * timing and canvases). This server, on another origin, serves the page: the
 * one-script build, `plovent-browser.min.js`, whose replay imports its module,
 * `plovent-replay.min.mjs`, from beside it, and that the recorder,
 * `plovent-recorder.min.mjs`, and the parts the recording uses (console logs,
 * network capture, fflate) from beside itself. Each browser clicks,
 * types into an input, logs, draws on a canvas and fetches, then leaves the
 * page; the check reads back what plovent kept, and that no `/s/` request
 * went with a CORS preflight. The page and its API name a Ray ID in
 * `Server-Timing`, as a Worker with `@plovent/worker` does, and the check
 * reads which recorded requests kept it, with no headers recorded; then
 * plays the recording back with upstream rrweb's Replayer, its events
 * inflated as PostHog's player inflates them (plovent-replay/decompress.js),
 * and reads the page it rebuilt.
 *
 * Chrome is found at CHROME_PATH, or the usual macOS and Linux locations,
 * and driven with puppeteer-core. Firefox and WebKit are Playwright's, only
 * where its cache already holds them and PLAYWRIGHT_CORE names a
 * playwright-core of the matching version; nothing is downloaded. Prints a
 * JSON summary per browser. Headless browsers name themselves in their user
 * agent, so the page turns bot detection off, as posthog-js's adapter turns
 * off its user agent filter. Part of plovent (Apache-2.0).
 */

const { spawn } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const path = require('node:path')
const express = require('express')
const puppeteer = require('puppeteer-core')
const { decompressEvent } = require('./plovent-replay/decompress.js')

const ROOT = path.resolve(__dirname, '../../..')
const DIST = path.join(ROOT, 'packages/browser/dist')
// upstream rrweb, whose Replayer plays the recording back: the workspace's, beside the console plugin
const RRWEB = path.join(ROOT, 'node_modules/.pnpm/rrweb@2.1.6/node_modules/rrweb')
const TOKEN = 'phc_plovent_real_browsers'
const WORKER_PORT = 8787
const PAGE_PORT = 8790
const PLOVENT = `http://127.0.0.1:${WORKER_PORT}`
// the Ray IDs the page and its API are served with, as `@plovent/worker`'s `withRayTiming` names them
const PAGE_RAY = '8d3f2c1b7a9e1234-LHR'
const API_RAY = '8d3f2c1b7a9e5678-LHR'
const rayTiming = (ray) => `cf-ray;desc="${ray}"`

const PAGE = `<!doctype html>
<html>
  <head>
    <title>plovent replay</title>
    <script src="/plovent-browser.min.js"></script>
  </head>
  <body>
    <h1>Checkout</h1>
    <button id="buy">Buy</button>
    <input id="card" />
    <p id="text">Some text to record.</p>
    <canvas id="canvas" width="120" height="60"></canvas>
    <script>
      window.ready = plovent
        .createPostHog({
          projectToken: ${JSON.stringify(TOKEN)},
          apiHost: ${JSON.stringify(`${PLOVENT}/posthog`)},
          // headless browsers say so in their user agent, which plovent drops otherwise
          disableBotDetection: true,
          extensions: [plovent.sessionReplay({ allowLocalhostNetworkCapture: true })],
        })
        .then((client) => (window.client = client))
      document.getElementById('buy').addEventListener('click', () => {
        console.log('bought')
        const context = document.getElementById('canvas').getContext('2d')
        context.fillStyle = 'red'
        context.fillRect(10, 10, 50, 30)
        fetch('/api/data').catch(() => {})
      })
    </script>
  </body>
</html>`

const PLAYBACK = `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="/rrweb.css" />
    <script src="/rrweb.umd.min.cjs"></script>
  </head>
  <body></body>
</html>`

function chromePath() {
    const found = [
        process.env.CHROME_PATH,
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
    ].find((candidate) => candidate && existsSync(candidate))
    if (!found) throw new Error('Chrome not found; set CHROME_PATH')
    return found
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function untilPlovent() {
    for (let i = 0; i < 120; i++) {
        try {
            if ((await fetch(`${PLOVENT}/__seen`)).ok) return
        } catch {
            // not up yet
        }
        await sleep(500)
    }
    throw new Error('wrangler dev did not start')
}

const read = async (route) => (await fetch(`${PLOVENT}${route}`)).json()

/** What reached plovent since `from`, and what it kept. */
async function landed(seenFrom, linesFrom) {
    const seen = (await read('/__seen')).slice(seenFrom)
    const { lines } = await read('/__recordings')
    return { seen, lines: lines.slice(linesFrom) }
}

/** One browser through the page and the playback, behind a driver both puppeteer and Playwright fit. */
async function check(name, open, staticHits) {
    const seenBefore = (await read('/__seen')).length
    const linesBefore = (await read('/__recordings')).lines.length
    const eventsBefore = (await read('/__events')).length
    const hitsBefore = staticHits.length
    const { page, close, userAgent } = await open()
    const consoleLines = []
    page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`))
    page.on('pageerror', (error) => consoleLines.push(`pageerror: ${error}`))
    try {
        await page.goto(`http://localhost:${PAGE_PORT}/`)
        await page.evaluate(() => window.ready)
        // rrweb takes its snapshot once the page has loaded, then the hold waits for an input
        await sleep(1000)
        await page.click('#buy')
        await page.click('#card')
        await page.keyboard.type('4242 4242 4242 4242')
        await sleep(3500)
        // leaving the page sends what is held, as a beacon
        await page.goto('about:blank')
        await sleep(1500)

        const { seen, lines } = await landed(seenBefore, linesBefore)
        const events = lines.map(([, event]) => decompressEvent(event))
        const analytics = (await read('/__events')).slice(eventsBefore)
        const firstWith = (key) => analytics.find((event) => event.properties[key] !== undefined)?.properties[key]
        const toS = seen.filter(({ path }) => path === '/posthog/s/')
        const hits = staticHits.slice(hitsBefore)
        const recorderHits = hits.filter((hit) => hit === '/plovent-recorder.min.mjs')
        const pluginEvents = (plugin) => events.filter((event) => event.type === 6 && event.data?.plugin === plugin)
        const result = {
            browser: name,
            userAgent,
            recorderLoadedFromBesideTheScript: recorderHits.length,
            modulesLoadedFromBesideTheScript: [...new Set(hits.filter((hit) => /^\/plovent-.*\.min\.mjs$/.test(hit)))].sort(),
            sRequests: toS.map(({ method, contentType }) => `${method} ${contentType}`),
            preflightsToS: toS.filter(({ method }) => method === 'OPTIONS').length,
            eventsKept: events.length,
            fullSnapshots: events.filter((event) => event.type === 2).length,
            compressed: lines.filter(([, event]) => event.cv === '2024-10').length,
            consoleLines: pluginEvents('rrweb/console@1').length,
            networkRequests: pluginEvents('rrweb/network@1').flatMap((event) => event.data.payload.requests).length,
            rayIdsKept: Object.fromEntries(
                pluginEvents('rrweb/network@1')
                    .flatMap((event) => event.data.payload.requests)
                    .filter((request) => request.responseHeaders?.['cf-ray'])
                    .map((request) => [new URL(request.name).pathname, request.responseHeaders['cf-ray']])
            ),
            rayIdsExpected: { '/': PAGE_RAY, '/api/data': API_RAY },
            canvasMutations: events.filter((event) => event.type === 3 && event.data?.source === 9).length,
            cardTypedInClear: JSON.stringify(events).includes('4242 4242'),
            reachedPlovent: [...new Set(seen.map(({ method, path }) => `${method} ${path}`))],
            analyticsEvents: [...new Set(analytics.map(({ event }) => event))],
            startReason: firstWith('$session_recording_start_reason') ?? null,
            recordingStatus: firstWith('$recording_status') ?? null,
            pageConsole: consoleLines.slice(0, 20),
        }

        if (result.fullSnapshots > 0) {
            await page.goto(`http://localhost:${PAGE_PORT}/playback`)
            result.playback = await page.evaluate((recorded) => {
                const sorted = [...recorded].sort((a, b) => a.timestamp - b.timestamp)
                const replayer = new rrweb.Replayer(sorted, {
                    root: document.body,
                    mouseTail: false,
                    triggerFocus: false,
                    UNSAFE_replayCanvas: true,
                    showWarning: false,
                })
                replayer.pause(sorted[sorted.length - 1].timestamp - sorted[0].timestamp)
                const doc = replayer.iframe.contentDocument
                return {
                    heading: doc.querySelector('h1')?.textContent ?? null,
                    text: doc.querySelector('#text')?.textContent ?? null,
                    button: doc.querySelector('#buy')?.textContent ?? null,
                    card: doc.querySelector('#card')?.value ?? null,
                    canvas: !!doc.querySelector('canvas'),
                }
            }, events)
        }
        return result
    } finally {
        await close()
    }
}

async function main() {
    const staticHits = []
    const app = express()
    app.use((request, _response, next) => {
        staticHits.push(request.path)
        next()
    })
    app.get('/', (_request, response) => response.set('server-timing', rayTiming(PAGE_RAY)).type('html').send(PAGE))
    app.get('/favicon.ico', (_request, response) => response.status(204).end())
    app.get('/playback', (_request, response) => response.type('html').send(PLAYBACK))
    app.get('/api/data', (_request, response) =>
        response.set({ 'cf-ray': API_RAY, 'server-timing': rayTiming(API_RAY) }).json({ ok: true })
    )
    app.get('/plovent-browser.min.js', (_request, response) =>
        response.type('js').send(readFileSync(path.join(DIST, 'plovent-browser.min.js')))
    )
    // the modules the script, and they in turn, import from beside it
    app.get(/^\/plovent-[a-z-]+\.min\.mjs$/, (request, response) =>
        response.type('js').send(readFileSync(path.join(DIST, path.basename(request.path))))
    )
    app.get('/rrweb.umd.min.cjs', (_request, response) =>
        response.type('js').send(readFileSync(path.join(RRWEB, 'dist/rrweb.umd.min.cjs')))
    )
    app.get('/rrweb.css', (_request, response) =>
        response.type('css').send(readFileSync(path.join(RRWEB, 'dist/style.css')))
    )
    const server = app.listen(PAGE_PORT)

    const wrangler = spawn(
        path.join(ROOT, 'node_modules/.bin/wrangler'),
        ['dev', '--config', path.join(__dirname, 'plovent-replay/wrangler.jsonc'), '--ip', '127.0.0.1', '--port', String(WORKER_PORT)],
        { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } }
    )
    const results = []
    try {
        await untilPlovent()

        const chrome = await puppeteer.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox'] })
        results.push(
            await check(
                'chrome',
                async () => {
                    const page = await chrome.newPage()
                    return { page, close: () => page.close(), userAgent: await chrome.userAgent() }
                },
                staticHits
            )
        )
        await chrome.close()

        let playwright
        try {
            playwright = process.env.PLAYWRIGHT_CORE ? require(process.env.PLAYWRIGHT_CORE) : require('playwright-core')
        } catch {
            playwright = undefined
        }
        for (const name of ['firefox', 'webkit']) {
            if (!playwright) {
                results.push({ browser: name, skipped: 'no playwright-core to drive it: set PLAYWRIGHT_CORE' })
                continue
            }
            let browser
            try {
                browser = await playwright[name].launch({ headless: true, timeout: 60_000 })
            } catch (error) {
                results.push({ browser: name, skipped: `did not launch: ${String(error).split('\n')[0]}` })
                continue
            }
            results.push(
                await check(
                    name,
                    async () => {
                        const context = await browser.newContext()
                        const page = await context.newPage()
                        return {
                            page,
                            close: () => context.close(),
                            userAgent: await page.evaluate(() => navigator.userAgent),
                        }
                    },
                    staticHits
                )
            )
            await browser.close()
        }
    } finally {
        wrangler.kill('SIGINT')
        server.close()
    }
    console.log(JSON.stringify(results, null, 2))
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
