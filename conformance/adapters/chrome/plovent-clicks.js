/*
 * @plovent/browser's autocapture, heatmaps and dead clicks in real browsers,
 * against plovent served locally from another origin:
 *
 *   (cd ../../packages/browser && node scripts/build.mjs)
 *   node chrome/plovent-clicks.js
 *
 * plovent runs under `wrangler dev` (plovent-clicks/worker.ts: the edge's
 * router, a project recording heatmaps and capturing dead clicks, events and
 * points in memory). This server, on another origin, serves the page: the
 * one-script build, `plovent-browser.min.js`, whose `autocapture()`,
 * `heatmaps()` and `deadClicks()` import their modules from beside it
 * (`plovent-autocapture.min.mjs`, `plovent-heatmaps.min.mjs`,
 * `plovent-dead-clicks.min.mjs`), and those what does their work from beside
 * themselves once remote config turns each on. Each browser clicks a button
 * that changes the page, one that changes nothing, and a third three times
 * fast, moves the mouse, then leaves the page; the check reads back what
 * plovent kept: `$autocapture` with its element chain, `$rageclick`,
 * `$dead_click` for the button that changed nothing only, and heatmap points
 * by type, never kept as events. Heatmaps and dead clicks share the page's
 * one dead-click detector, which the check reads back as well.
 *
 * Chrome is found at CHROME_PATH, or the usual macOS and Linux locations,
 * and driven with puppeteer-core. Firefox and WebKit are Playwright's, only
 * where its cache already holds them and PLAYWRIGHT_CORE names a
 * playwright-core of the matching version; nothing is downloaded. Prints a
 * JSON summary per browser. Headless browsers name themselves in their user
 * agent, so the page turns bot detection off. Part of plovent (Apache-2.0).
 */

const { spawn } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const path = require('node:path')
const express = require('express')
const puppeteer = require('puppeteer-core')

const ROOT = path.resolve(__dirname, '../../..')
const DIST = path.join(ROOT, 'packages/browser/dist')
const TOKEN = 'phc_plovent_real_browsers'
const WORKER_PORT = 8787
const PAGE_PORT = 8790
const PLOVENT = `http://127.0.0.1:${WORKER_PORT}`

// Each control placed where the check clicks it: (60, 40), (60, 120) and (60, 200).
const PAGE = `<!doctype html>
<html>
  <head>
    <title>plovent clicks</title>
    <style>
      body { margin: 0; height: 2000px; }
      button { position: absolute; left: 20px; width: 120px; height: 40px; }
      #signup { top: 20px; }
      #buy { top: 100px; }
      #more { top: 180px; }
    </style>
    <script src="/plovent-browser.min.js"></script>
  </head>
  <body>
    <main>
      <button id="signup" class="cta">Sign up</button>
      <button id="buy">Buy now</button>
      <button id="more">More</button>
      <p id="status" style="position: absolute; top: 260px; left: 20px"></p>
    </main>
    <script>
      window.ready = plovent
        .createPostHog({
          projectToken: ${JSON.stringify(TOKEN)},
          apiHost: ${JSON.stringify(`${PLOVENT}/posthog`)},
          // headless browsers say so in their user agent, which plovent drops otherwise
          disableBotDetection: true,
          extensions: [
            plovent.autocapture(),
            // points sent every half second, rather than every five
            plovent.heatmaps({ flushIntervalMilliseconds: 500 }),
            plovent.deadClicks(),
          ],
        })
        .then((client) => (window.client = client))
      // signing up changes the page, so it is no dead click; buying changes nothing
      document.getElementById('signup').addEventListener('click', () => {
        document.getElementById('status').textContent = 'Thanks for signing up'
      })
    </script>
  </body>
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

/** Whether all three extensions have loaded what does their work, as remote config turned each on. */
async function untilOn(page) {
    for (let i = 0; i < 100; i++) {
        const on = await page.evaluate(() =>
            ['autocapture', 'heatmaps', 'deadClicks'].map((name) => window.client.getExtension(name)?.isEnabled === true)
        )
        if (on.every(Boolean)) return true
        await sleep(100)
    }
    return false
}

/** One browser through the page, behind a driver both puppeteer and Playwright fit. */
async function check(name, open, staticHits) {
    const seenBefore = (await read('/__seen')).length
    const eventsBefore = (await read('/__events')).length
    const pointsBefore = (await read('/__heatmaps')).length
    const hitsBefore = staticHits.length
    const { page, close, userAgent } = await open()
    const consoleLines = []
    page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`))
    page.on('pageerror', (error) => consoleLines.push(`pageerror: ${error}`))
    try {
        await page.goto(`http://localhost:${PAGE_PORT}/`)
        await page.evaluate(() => window.ready)
        const allOn = await untilOn(page)
        // heatmaps' dead clicks and dead clicks' own, from the one detector
        const sharedDetector = await page.evaluate(() => {
            const shared = globalThis[Symbol.for('plovent.deadClicks.detectors')]?.get(document)
            return shared ? { subscribers: shared.subscribers.size, running: shared.detector !== undefined } : null
        })
        // the page settles first: a change the detector hears after a click would mean it did something
        await sleep(300)
        await page.mouse.move(200, 300)
        await page.mouse.move(60, 40, { steps: 5 })
        await page.mouse.click(60, 40)
        await sleep(200)
        await page.mouse.click(60, 120)
        await sleep(200)
        for (let i = 0; i < 3; i++) {
            await page.mouse.click(60, 200)
            await sleep(50)
        }
        await page.mouse.move(300, 400, { steps: 5 })
        // a dead click is called a few seconds on, once nothing happened
        await sleep(4500)
        // leaving the page sends what is held
        await page.goto('about:blank')
        await sleep(1500)

        const seen = (await read('/__seen')).slice(seenBefore)
        const events = (await read('/__events')).slice(eventsBefore)
        const points = (await read('/__heatmaps')).slice(pointsBefore)
        const hits = staticHits.slice(hitsBefore)
        const named = (event) => events.filter((one) => one.event === event)
        const chainHas = (event, needle) => named(event).filter((one) => (one.elements_chain ?? '').includes(needle)).length
        const byType = {}
        for (const point of points) byType[point.type] = (byType[point.type] ?? 0) + 1
        const signup = named('$autocapture').find((one) => (one.elements_chain ?? '').includes('attr__id="signup"'))
        return {
            browser: name,
            userAgent,
            allOn,
            sharedDetector,
            modulesLoadedFromBesideTheScript: [...new Set(hits.filter((hit) => /^\/plovent-.*\.min\.mjs$/.test(hit)))].sort(),
            reachedPlovent: [...new Set(seen.map(({ method, path }) => `${method} ${path}`))],
            events: Object.fromEntries([...new Set(events.map(({ event }) => event))].map((event) => [event, named(event).length])),
            autocapture: {
                signupChain: signup?.elements_chain ?? null,
                signupText: signup?.properties.$el_text ?? null,
                signupEventType: signup?.properties.$event_type ?? null,
                elementsListSent: named('$autocapture').some((one) => one.properties.$elements !== undefined),
            },
            rageclicksOnMore: chainHas('$rageclick', 'attr__id="more"'),
            deadClicks: {
                onBuy: chainHas('$dead_click', 'attr__id="buy"'),
                onSignup: chainHas('$dead_click', 'attr__id="signup"'),
            },
            heatmapPointsByType: byType,
            heatmapEventsKeptAsEvents: named('$$heatmap').length,
            pageConsole: consoleLines.slice(0, 20),
        }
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
    app.get('/', (_request, response) => response.type('html').send(PAGE))
    app.get('/favicon.ico', (_request, response) => response.status(204).end())
    app.get('/plovent-browser.min.js', (_request, response) =>
        response.type('js').send(readFileSync(path.join(DIST, 'plovent-browser.min.js')))
    )
    // the modules the script, and they in turn, import from beside it
    app.get(/^\/plovent-[a-z-]+\.min\.mjs$/, (request, response) =>
        response.type('js').send(readFileSync(path.join(DIST, path.basename(request.path))))
    )
    const server = app.listen(PAGE_PORT)

    const wrangler = spawn(
        path.join(ROOT, 'node_modules/.bin/wrangler'),
        ['dev', '--config', path.join(__dirname, 'plovent-clicks/wrangler.jsonc'), '--ip', '127.0.0.1', '--port', String(WORKER_PORT)],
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
                    await page.setViewport({ width: 1024, height: 768 })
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
                        const context = await browser.newContext({ viewport: { width: 1024, height: 768 } })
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
