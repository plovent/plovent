/*
 * A Plovent deployment in memory for posthog-js in a real Chrome: Plovent's
 * own router (packages/edge/src/router.ts) over in-memory adapters, behind an
 * Express server on localhost that serves the site's pages and records every
 * request posthog-js makes of it, its bytes as sent and Plovent's answer. For
 * posthog-heatmaps.js and posthog-web-experiments.js beside this. Part of
 * Plovent (Apache-2.0).
 *
 * posthog-js runs as a site runs it: `array.js`, with `api_host` this
 * server's own `/posthog`, the reverse proxy PostHog recommends and the path
 * Plovent serves PostHog's protocol at. Every request under it is answered by
 * the router, remote config, `/flags`, `/api/web_experiments/` and capture
 * alike; the scripts posthog-js loads lazily are served by the router's
 * script route (packages/edge/src/scripts.ts) from the installed posthog-js's
 * dist/, in place of jsDelivr, which has the same files.
 *
 * Plovent's packages are TypeScript, which Node runs as it is. The few that
 * import `cloudflare:workers` for a Durable Object's class are given the
 * stand-ins the core tests are given (vitest.workers-shim.ts and
 * vitest.durable-objects-shim.ts at the repository's root): nothing here
 * makes an object.
 *
 * Chrome is found at CHROME_PATH, or the usual macOS and Linux locations.
 */

const { existsSync, readFileSync } = require('node:fs')
const { registerHooks } = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const express = require('express')

const SDK_VERSION = require('posthog-js/package.json').version
const DIST = path.dirname(require.resolve('posthog-js/dist/array.js'))
const ROOT = path.resolve(__dirname, '../../..')

const SHIMS = {
    'cloudflare:workers': path.join(ROOT, 'vitest.workers-shim.ts'),
    'cloudflare:durable-objects': path.join(ROOT, 'vitest.durable-objects-shim.ts'),
}

let hooked = false

/** Plovent's modules the deployment is made of, imported from its source. */
async function plovent() {
    if (!hooked) {
        registerHooks({
            resolve(specifier, context, next) {
                const shim = SHIMS[specifier]
                return shim ? { url: pathToFileURL(shim).href, shortCircuit: true } : next(specifier, context)
            },
        })
        hooked = true
    }
    const load = (file) => import(pathToFileURL(path.join(ROOT, 'packages', file)).href)
    const [edge, adapters, person, flags, api] = await Promise.all([
        load('edge/src/index.ts'),
        load('adapters/src/index.ts'),
        load('person/src/portable.ts'),
        load('flags/src/index.ts'),
        load('api/src/index.ts'),
    ])
    return { edge, adapters, person, flags, api }
}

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

/**
 * Headless Chrome as a visitor's Chrome, not an automated one. posthog-js
 * takes a browser for a bot by its user agent, its Client Hints brands and
 * `navigator.webdriver` (`isLikelyBot` in @posthog/browser-common's
 * `blocked-uas`): it marks a bot's events `$browser_type: "bot"` where
 * `opt_out_useragent_filter` lets it send them, and shows a bot no web
 * experiment. So Chrome is launched with its own user agent less "Headless"
 * (which leaves it no brands) and `navigator.webdriver` off, from launch:
 * a page's own override is not the one its beacons are sent with as it
 * unloads. Its time zone is UTC and its language English, whatever the
 * machine's, so a recording says nothing of where it was made. Resolves to
 * the browser and its user agent.
 */
async function launch(puppeteer) {
    const executablePath = chromePath()
    const env = { ...process.env, TZ: 'UTC' }
    const probe = await puppeteer.launch({ executablePath, env, headless: true, args: ['--no-sandbox'] })
    const userAgent = (await probe.userAgent()).replace('HeadlessChrome/', 'Chrome/')
    await probe.close()
    const browser = await puppeteer.launch({
        executablePath,
        env,
        headless: true,
        args: [
            '--no-sandbox',
            '--lang=en-US',
            '--disable-blink-features=AutomationControlled',
            `--user-agent=${userAgent}`,
        ],
    })
    return { browser, userAgent }
}

/** jsDelivr's copy of a release's dist/, from the installed one. */
async function fetchScript(url) {
    const match = /^https:\/\/cdn\.jsdelivr\.net\/npm\/posthog-js@([^/]+)\/dist\/([a-z0-9-]+\.js)$/.exec(url)
    const file = match && match[1] === SDK_VERSION ? path.join(DIST, match[2]) : null
    if (!file || !existsSync(file)) return new Response('Not found', { status: 404 })
    return new Response(readFileSync(file), { status: 200 })
}

/** What a request's headers keep: what says how its body is sent and who sent it. Never cookies. */
const KEPT_HEADERS = ['content-type', 'content-encoding', 'user-agent', 'origin']

/** The paths whose answers are kept whole: what posthog-js reads. Scripts are kept by their status. */
const KEPT_ANSWERS = /^\/(array\/[^/]+\/config(\.js)?|flags\/?|api\/web_experiments\/?|e\/?|i\/v0\/e\/?|batch\/?)$/

/**
 * An Express server: `pages`, by path, each a function of the server's
 * origin giving its HTML; `/static/array.js`, posthog-js's; and everything
 * under `/posthog` answered by `handle`, a web Request to a web Response, and
 * given to `record`, each with the time it came, its method, path below
 * `/posthog`, query, kept headers, body (base64, where it has one) and answer.
 */
async function serve({ pages, handle, record }) {
    const app = express()
    app.use(express.raw({ type: () => true, limit: '30mb' }))
    for (const [at, html] of Object.entries(pages)) {
        app.get(at, (_req, res) => res.type('html').send(html(origin)))
    }
    app.get('/static/array.js', (_req, res) => res.type('js').send(readFileSync(path.join(DIST, 'array.js'))))
    app.get('/favicon.ico', (_req, res) => res.status(204).end())
    app.all(/^\/posthog\//, async (req, res) => {
        const at = Date.now()
        const search = req.originalUrl.slice(req.path.length)
        const rest = req.path.slice('/posthog'.length)
        const body = Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : null
        const headers = {}
        for (const key of KEPT_HEADERS) {
            if (req.headers[key]) headers[key] = req.headers[key]
        }
        const request = new Request(`${origin}${req.originalUrl}`, {
            method: req.method,
            headers,
            ...(body && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}),
        })
        const response = await handle(request)
        const bytes = Buffer.from(await response.arrayBuffer())
        record({
            at,
            method: req.method,
            path: rest,
            query: search,
            headers,
            ...(body ? { body: body.toString('base64') } : {}),
            answer: {
                status: response.status,
                ...(KEPT_ANSWERS.test(rest) && bytes.length > 0 ? { body: bytes.toString('utf8') } : {}),
            },
        })
        res.status(response.status)
        response.headers.forEach((value, key) => res.set(key, value))
        res.send(bytes)
    })
    const server = await new Promise((resolve) => {
        const listening = app.listen(0, () => resolve(listening))
    })
    const origin = `http://localhost:${server.address().port}`
    return { server, origin }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

module.exports = { SDK_VERSION, fetchScript, launch, plovent, serve, sleep }
