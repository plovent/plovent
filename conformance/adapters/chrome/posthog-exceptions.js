/*
 * posthog-js capturing exceptions in a real Chrome (API.md §5.22): a page
 * whose own minified script throws, rejects a promise and calls
 * `posthog.captureException`, and every capture request posthog-js sent kept
 * with its bytes as sent, for conformance/exceptions.test.ts to replay
 * through Plovent. Then the same page again, in a fresh browser context, on
 * a project with a suppression rule posthog-js can apply itself, kept under
 * the recording's `suppressing`.
 *
 *   node chrome/posthog-exceptions.js
 *
 * writes ../exceptions/posthog-js@<version>.json. Part of Plovent
 * (Apache-2.0).
 *
 * posthog-js runs as a site runs it: `array.js`, with `api_host` this
 * server's own `/posthog`, the reverse proxy PostHog recommends and the path
 * Plovent serves PostHog's protocol at. So:
 *
 *   - remote config is Plovent's own (packages/wire-posthog/src/responses.ts),
 *     with exception autocapture on as Plovent's router sends it for a
 *     project that never turned it off: `autocaptureExceptions` and the
 *     `errorTracking` block, with no suppression rules, or with the rule
 *     below on the second visit;
 *   - posthog-js loads its exception autocapture from api_host, and Plovent's
 *     script route (packages/edge/src/scripts.ts) answers, from the installed
 *     posthog-js's dist/ in place of jsDelivr, which has the same files;
 *   - capture requests are answered as Plovent answers them.
 *
 * Every request posthog-js sent with a body, but to `/flags`, is kept with
 * its bytes and headers as sent, less the cookie the browser adds, which no
 * SDK writes; every other request only by its path, which says what
 * posthog-js asked for, the exception autocapture script among them.
 *
 * The page's script is built here as a site's build leaves one: the app's
 * TypeScript minified by esbuild, its map beside it, named by the script's
 * last line, `//# sourceMappingURL=`. Nothing is uploaded, so Plovent finds
 * the map from the script's URL, as cymbal does. The source, the script and
 * the map are kept in the recording, for the test to serve that fetch.
 *
 * opt_out_useragent_filter is on, as in posthog-js.js beside this: posthog-js
 * drops everything headless Chrome sends otherwise. Chrome runs in UTC and
 * English, so the recording says nothing of the machine it was made on.
 *
 * Chrome is found at CHROME_PATH, or the usual macOS and Linux locations.
 */

const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { build } = require('esbuild')
const express = require('express')
const puppeteer = require('puppeteer-core')

const SDK_VERSION = require('posthog-js/package.json').version
const DIST = path.dirname(require.resolve('posthog-js/dist/array.js'))
const TOKEN = 'phc_exceptionsconformance'
const OUT = path.resolve(__dirname, '../../exceptions', `posthog-js@${SDK_VERSION}.json`)

const RESPONSES = path.resolve(__dirname, '../../../packages/wire-posthog/src/responses.ts')
const SCRIPTS = path.resolve(__dirname, '../../../packages/edge/src/scripts.ts')

/** The site's own code, as its author wrote it. */
const SOURCE_FILE = 'src/checkout.ts'
const SOURCE = `interface Item {
	price: number;
}

declare const posthog: { captureException(error: unknown): void };

function checkout(items: Item[]): number {
	return total(items);
}

function total(items: Item[]): number {
	if (items.length === 0) {
		throw new TypeError("the cart is empty");
	}
	return items.reduce((sum, item) => sum + item.price, 0);
}

function refund(order: string): Promise<number> {
	return Promise.resolve(order).then(settle);
}

function settle(order: string): number {
	throw new RangeError("the order was never paid: " + order);
}

function applyCoupon(code: string): void {
	posthog.captureException(new Error("the coupon was refused: " + code));
}

document.getElementById("checkout")?.addEventListener("click", () => {
	checkout([]);
});

document.getElementById("refund")?.addEventListener("click", () => {
	void refund("A-1001");
});

document.getElementById("coupon")?.addEventListener("click", () => {
	applyCoupon("SPRING");
});
`

/** Where the build puts the script, and where the page loads it from. */
const SCRIPT_PATH = '/assets/checkout-4f2a9c.js'

/**
 * What the page is made to do: the test holds Plovent's issues to it. Each
 * error by the function that made it, as the author named it, and how
 * posthog-js came to send it.
 */
const DID = {
    errors: [
        {
            type: 'TypeError',
            value: 'the cart is empty',
            function: 'total',
            how: 'thrown from a click, uncaught',
            times: 2,
        },
        {
            type: 'RangeError',
            value: 'the order was never paid: A-1001',
            function: 'settle',
            how: 'a promise rejected, unhandled',
            times: 1,
        },
        {
            type: 'Error',
            value: 'the coupon was refused: SPRING',
            function: 'applyCoupon',
            how: 'posthog.captureException',
            times: 1,
        },
    ],
}

/**
 * The same page again, on a project with a suppression rule posthog-js can
 * apply itself: as Plovent's remote config sends one made through its API
 * (`errorTracking.suppressionRules`, in PostHog's shape), which the test
 * holds to what Plovent's router serves for that rule. posthog-js drops
 * what it matches before sending, so only the cart's error is sent.
 */
const SUPPRESSING_TOKEN = 'phc_exceptionssuppressingconformance'
const SUPPRESSION_RULES = [
    {
        type: 'OR',
        values: [
            { key: '$exception_types', type: 'event', operator: 'exact', value: ['RangeError'] },
            { key: '$exception_values', type: 'event', operator: 'icontains', value: ['coupon'] },
        ],
    },
]
const SUPPRESSING_DID = { clicked: ['checkout', 'refund', 'coupon'], sent: ['TypeError'], dropped: ['RangeError', 'Error'] }

const page = (token) => `<!doctype html>
<html>
  <head>
    <title>checkout</title>
    <script src="/static/array.js"></script>
    <script>
      posthog.init(${JSON.stringify(token)}, {
        api_host: location.origin + '/posthog',
        autocapture: false,
        capture_pageleave: false,
        disable_surveys: true,
        disable_session_recording: true,
        opt_out_useragent_filter: true,
      })
    </script>
  </head>
  <body>
    <button id="checkout">Check out</button>
    <button id="refund">Refund</button>
    <button id="coupon">Apply coupon</button>
    <script src="${SCRIPT_PATH}"></script>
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

/**
 * The app built as a site's build leaves it: minified, its map external and
 * named at its end. Built at `/app`, so the map names its source by a path
 * of the app's own, not this machine's.
 */
async function builtApp() {
    const built = await build({
        stdin: { contents: SOURCE, sourcefile: SOURCE_FILE, loader: 'ts' },
        absWorkingDir: '/app',
        outfile: `/app/dist${SCRIPT_PATH}`,
        minify: true,
        format: 'iife',
        sourcemap: 'linked',
        write: false,
        logLevel: 'silent',
    })
    const script = built.outputFiles.find((file) => file.path.endsWith('.js'))?.text
    const map = built.outputFiles.find((file) => file.path.endsWith('.js.map'))?.text
    if (!script || !map) throw new Error('esbuild left no script or map')
    if (!script.trimEnd().endsWith(`//# sourceMappingURL=${path.basename(SCRIPT_PATH)}.map`)) {
        throw new Error('the script does not name its map')
    }
    return { script, map }
}

/**
 * A request's body as its bytes came, into `req.body`: express's body
 * parsers would undo a gzip sent under `Content-Encoding`.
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

/** Headers kept of a capture request: all the browser sent, but its cookie and the connection's own. */
const DROPPED_HEADERS = new Set(['cookie', 'host', 'connection', 'content-length'])

/** The page loaded in a browser context of its own, its buttons clicked, and what it sent let go. */
async function visit(browser, url, clicks) {
    const context = await browser.createBrowserContext()
    const tab = await context.newPage()
    await tab.emulateTimezone('UTC')
    await tab.setExtraHTTPHeaders({ 'accept-language': 'en-US,en;q=0.9' })
    await tab.setViewport({ width: 1024, height: 768 })
    const pageErrors = []
    tab.on('pageerror', (error) => pageErrors.push(error.message))
    await tab.goto(url, { waitUntil: 'load' })
    // Remote config read, the autocapture script loaded, and both handlers in place.
    await tab.waitForFunction(
        () => window.onerror?.__POSTHOG_INSTRUMENTED__ === true && window.onunhandledrejection?.__POSTHOG_INSTRUMENTED__ === true,
        { timeout: 20_000 }
    )
    for (const id of clicks) {
        await tab.click(`#${id}`)
        await sleep(200)
    }
    // posthog-js sends its batches every 3 seconds.
    await sleep(6000)
    await tab.close()
    await sleep(1000)
    await context.close()
    // What Chrome saw thrown: the uncaught errors (a rejection is not one).
    console.log(`${new URL(url).pathname} page errors: ${pageErrors.join(' | ')}`)
}

async function main() {
    const responses = await import(pathToFileURL(RESPONSES).href)
    const scripts = await import(pathToFileURL(SCRIPTS).href)
    const app = await builtApp()
    // As Plovent's router sends it for a project with the default settings, error tracking bound.
    const config = {
        hasFeatureFlags: false,
        autocaptureExceptions: true,
        errorTracking: { autocaptureExceptions: true, suppressionRules: [] },
    }
    const configs = {
        [TOKEN]: config,
        [SUPPRESSING_TOKEN]: {
            ...config,
            errorTracking: { autocaptureExceptions: true, suppressionRules: SUPPRESSION_RULES },
        },
    }
    const suppressing = {
        token: SUPPRESSING_TOKEN,
        did: SUPPRESSING_DID,
        served: { config: null },
        requested: [],
        requests: [],
    }
    const recording = {
        sdk: { name: 'posthog-js', version: SDK_VERSION },
        chrome: null,
        recorded_at: Date.now(),
        token: TOKEN,
        did: DID,
        app: { source_file: SOURCE_FILE, source: SOURCE, script_path: SCRIPT_PATH, script: app.script, map: app.map },
        served: { config: null },
        requested: [],
        requests: [],
        suppressing,
    }
    // Where what is asked is kept: the page being visited's own. One page is visited at a time,
    // and posthog-js names no page in what it sends (its requests carry the origin alone).
    let current = recording
    // jsDelivr's copy of a release's dist/, from the installed one.
    const fetchScript = async (url) => {
        const match = /^https:\/\/cdn\.jsdelivr\.net\/npm\/posthog-js@([^/]+)\/dist\/([a-z0-9-]+\.js)$/.exec(url)
        const file = match && match[1] === SDK_VERSION ? path.join(DIST, match[2]) : null
        if (!file || !existsSync(file)) return new Response('Not found', { status: 404 })
        return new Response(readFileSync(file), { status: 200 })
    }

    const server = express()
    server.use(bytesAsSent)
    server.get('/', (_req, res) => res.type('html').send(page(TOKEN)))
    server.get('/suppressing', (_req, res) => res.type('html').send(page(SUPPRESSING_TOKEN)))
    server.get('/static/array.js', (_req, res) => res.type('js').send(readFileSync(path.join(DIST, 'array.js'))))
    server.get(SCRIPT_PATH, (_req, res) => res.type('js').send(app.script))
    server.get(`${SCRIPT_PATH}.map`, (_req, res) => res.type('json').send(app.map))
    server.get('/favicon.ico', (_req, res) => res.status(204).end())
    server.all(/^\/posthog\//, async (req, res) => {
        const search = req.originalUrl.slice(req.path.length)
        const rest = req.path.slice('/posthog'.length)
        const into = current
        into.requested.push(`${req.method} ${rest}${search}`)
        const request = new Request(`${origin}${req.originalUrl}`, {
            method: req.method,
            headers: { origin },
        })
        const configPath = /^\/array\/([^/]+)\/config(\.js)?$/.exec(rest)
        if (configPath) {
            const token = decodeURIComponent(configPath[1])
            const served = configs[token]
            if (!served) return res.status(404).end()
            const answer = responses.remoteConfigResponse(request, served)
            into.served.config ??= JSON.parse(await answer.clone().text())
            return relay(configPath[2] ? responses.remoteConfigScriptResponse(request, token, served) : answer, res)
        }
        if (scripts.isScriptPath(rest)) return relay(await scripts.handleScript(request, rest, fetchScript), res)
        if (rest === '/flags/' || rest === '/flags') {
            return relay(responses.flagsResponse(request, { now: Date.now(), requestId: 'r', config }), res)
        }
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        if (body.length > 0) {
            const headers = {}
            for (const [key, value] of Object.entries(req.headers)) {
                if (!DROPPED_HEADERS.has(key) && typeof value === 'string') headers[key] = value
            }
            into.requests.push({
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

    const listening = await new Promise((resolve) => {
        const it = server.listen(0, () => resolve(it))
    })
    const origin = `http://localhost:${listening.address().port}`

    const browser = await puppeteer.launch({
        executablePath: chromePath(),
        headless: true,
        args: ['--no-sandbox', '--lang=en-US'],
        env: { ...process.env, TZ: 'UTC', LANG: 'en_US.UTF-8' },
    })
    try {
        recording.chrome = await browser.version()
        await visit(browser, `${origin}/`, ['checkout', 'checkout', 'refund', 'coupon'])
        current = suppressing
        await visit(browser, `${origin}/suppressing`, SUPPRESSING_DID.clicked)
    } finally {
        await browser.close()
        listening.close()
    }

    if (recording.requests.length === 0) throw new Error('posthog-js sent nothing')
    for (const one of [recording, suppressing]) {
        if (!one.requested.some((asked) => asked.includes('/exception-autocapture.js'))) {
            throw new Error('posthog-js never asked for its exception autocapture')
        }
    }
    mkdirSync(path.dirname(OUT), { recursive: true })
    writeFileSync(OUT, `${JSON.stringify(recording, null, 2)}\n`)
    console.log(
        `${recording.requests.length} capture requests, ${recording.requested.length} in all: ${path.relative(process.cwd(), OUT)}`
    )
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
