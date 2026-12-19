/*
 * posthog-js in its cookieless modes, in a real Chrome (API.md §5.46): five
 * visitors, each in a browser context of their own, and every request
 * posthog-js sent kept with its bytes as sent, for
 * conformance/cookieless.test.ts to replay through Plovent.
 *
 *   node chrome/posthog-cookieless.js
 *
 * writes ../cookieless/posthog-js@<version>.json. Part of Plovent
 * (Apache-2.0).
 *
 * The visitors, each in turn, as `main` drives them:
 *
 *   - `always`: `cookieless_mode: 'always'`. A page viewed, a flag read, an
 *     event of the site's own, and a second page in the same tab.
 *   - `signs_in`: the same mode, and the site identifies them on its first
 *     page (`identify`); their second page, which no longer holds the id, is
 *     anonymous again.
 *   - `refuses`: `cookieless_mode: 'on_reject'`. Nothing is captured while
 *     they have not answered; they refuse (`opt_out_capturing`), are counted
 *     cookieless on that page and the next, then change their mind there
 *     (`opt_in_capturing`), and a third page keeps the identity posthog-js
 *     then stores in its cookie.
 *   - `accepts`: the same mode, and they accept on their first page, before
 *     anything was sent cookieless; a second page keeps the cookie's identity.
 *   - `undecided`: the same mode with `opt_out_capturing_by_default`, which
 *     posthog-js reads as a refusal until an answer: counted cookieless on two
 *     pages without answering, then they accept.
 *
 * posthog-js runs as a site runs it: `array.js`, with `api_host` this
 * server's own `/posthog`, the reverse proxy PostHog recommends and the path
 * Plovent serves PostHog's protocol at. Remote config is Plovent's own
 * (packages/wire-posthog/src/responses.ts), with flags on; the scripts
 * posthog-js loads from api_host are answered by Plovent's script route
 * (packages/edge/src/scripts.ts) from the installed posthog-js's dist/;
 * `/flags` is answered with one flag, `checkout`, on for everyone, as
 * Plovent answers a flag released to all; capture is answered
 * `{"status":"Ok"}`.
 *
 * Every request under `/posthog/` is kept: its method, path, query, headers
 * (but its cookies and those only the connection needs), body bytes, the
 * address the server saw it from, when it came and from which visitor: the
 * one whose steps were running, as they run one after another, and the one
 * its `Referer` names where it names a page (posthog-js's `fetch` sends the
 * origin alone, its scripts and beacons the page). The address is this
 * machine's own for all five; the test places each visitor at an address of
 * their own, as Cloudflare would see five people.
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
const TOKEN = 'phc_cookielessconformance'
const OUT = path.resolve(__dirname, '../../cookieless', `posthog-js@${SDK_VERSION}.json`)

const RESPONSES = path.resolve(__dirname, '../../../packages/wire-posthog/src/responses.ts')
const SCRIPTS = path.resolve(__dirname, '../../../packages/edge/src/scripts.ts')

/** The one flag `/flags` answers: on for everyone, as Plovent's legacy v2 record writes it. */
const CHECKOUT = {
    key: 'checkout',
    enabled: true,
    variant: null,
    reason: { code: 'condition_match', condition_index: 0, description: 'Matched condition set 1' },
    metadata: { id: 1, version: 1, description: null, payload: null, has_experiment: false },
}

/** Each visitor's configuration, by the first part of their pages' paths. */
const CONFIGS = {
    always: { cookieless_mode: 'always' },
    signs_in: { cookieless_mode: 'always' },
    refuses: { cookieless_mode: 'on_reject' },
    accepts: { cookieless_mode: 'on_reject' },
    undecided: { cookieless_mode: 'on_reject', opt_out_capturing_by_default: true },
}

function page(config) {
    return `<!doctype html>
<html>
  <head>
    <title>cookieless</title>
    <script src="/static/array.js"></script>
    <script>
      posthog.init(${JSON.stringify(TOKEN)}, {
        api_host: location.origin + '/posthog',
        ...${JSON.stringify(config)},
        autocapture: false,
        disable_surveys: true,
        opt_out_useragent_filter: true,
      })
    </script>
  </head>
  <body>
    <p>A page of a site counting its visitors without cookies.</p>
  </body>
</html>`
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A web Response, from Plovent's handlers, written to Express. */
async function relay(response, res) {
    res.status(response.status)
    response.headers.forEach((value, key) => res.set(key, value))
    res.send(Buffer.from(await response.arrayBuffer()))
}

/** Headers only the connection needs, and cookies, which no route of PostHog's reads: not kept. */
const UNKEPT = new Set(['host', 'connection', 'content-length', 'cookie'])

/** The visitor a `Referer` names, by the first part of its page's path. */
function visitorOf(referer) {
    if (!referer) return null
    const first = new URL(referer).pathname.split('/')[1]
    return Object.hasOwn(CONFIGS, first) ? first : null
}

async function main() {
    const responses = await import(pathToFileURL(RESPONSES).href)
    const scripts = await import(pathToFileURL(SCRIPTS).href)
    const recording = {
        sdk: { name: 'posthog-js', version: SDK_VERSION },
        chrome: null,
        recorded_at: Date.now(),
        token: TOKEN,
        configs: CONFIGS,
        /** What each visitor's pages did, in order, as the test reads them. */
        did: {},
        requests: [],
    }
    const config = { hasFeatureFlags: true }
    // jsDelivr's copy of a release's dist/, from the installed one.
    const fetchScript = async (url) => {
        const match = /^https:\/\/cdn\.jsdelivr\.net\/npm\/posthog-js@([^/]+)\/dist\/([a-z0-9-]+\.js)$/.exec(url)
        const file = match && match[1] === SDK_VERSION ? path.join(DIST, match[2]) : null
        if (!file || !existsSync(file)) return new Response('Not found', { status: 404 })
        return new Response(readFileSync(file), { status: 200 })
    }

    /** The visitor whose steps are running. */
    let current = null
    const misplaced = []

    const app = express()
    app.use(express.raw({ type: () => true, limit: '30mb' }))
    app.get('/static/array.js', (_req, res) => res.type('js').send(readFileSync(path.join(DIST, 'array.js'))))
    app.get('/favicon.ico', (_req, res) => res.status(204).end())
    app.all(/^\/posthog\//, async (req, res) => {
        const url = new URL(req.originalUrl, origin)
        const rest = url.pathname.slice('/posthog'.length)
        const headers = {}
        for (const [key, value] of Object.entries(req.headers)) {
            if (!UNKEPT.has(key)) headers[key] = Array.isArray(value) ? value.join(', ') : value
        }
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        const named = visitorOf(req.headers.referer)
        if (current === null || (named !== null && named !== current)) misplaced.push(`${req.method} ${rest}`)
        recording.requests.push({
            at: Date.now(),
            visitor: current,
            ip: req.socket.remoteAddress,
            method: req.method,
            path: rest,
            query: url.search,
            headers,
            body: body.toString('base64'),
        })
        const request = new Request(url, { method: req.method, headers: { origin } })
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
            return relay(
                responses.flagsResponse(request, { now: Date.now(), requestId: 'r', flags: { checkout: CHECKOUT } }),
                res
            )
        }
        return relay(responses.captureOk(request), res)
    })
    app.get(/^\/([a-z_]+)\/([a-z]*)$/, (req, res) => {
        const config = CONFIGS[req.params[0]]
        if (!config) return res.status(404).end()
        res.type('html').send(page(config))
    })

    const server = await new Promise((resolve) => {
        const listening = app.listen(0, () => resolve(listening))
    })
    const origin = `http://localhost:${server.address().port}`

    const browser = await puppeteer.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox'] })
    try {
        recording.chrome = await browser.version()

        /** A visitor of their own: a browser context, so nothing of another's is stored with theirs. */
        async function visitor(name, steps) {
            const context = await browser.createBrowserContext()
            const tab = await context.newPage()
            // In UTC, as the React Native recordings run: posthog-js sends the visitor's zone, which
            // would otherwise be this machine's.
            await tab.emulateTimezone('UTC')
            tab.on('pageerror', (error) => console.error(`${name}: page error:`, error.message))
            const did = []
            recording.did[name] = did
            current = name
            const open = async (pathname) => {
                await tab.goto(`${origin}/${name}/${pathname}`, { waitUntil: 'load' })
                await tab.waitForFunction(() => window.posthog?.__loaded === true, { timeout: 20_000 })
                did.push({ step: 'page', path: `/${name}/${pathname}` })
            }
            // One argument at most, kept as it is: the recording is formatted as the repository's JSON is.
            const run = async (step, fn, arg) => {
                const done = { step, ...(arg === undefined ? {} : { arg }) }
                did.push(done)
                const result = await tab.evaluate(fn, arg)
                if (result !== undefined) done.result = result
                return result
            }
            // posthog-js sends what it holds every 3 seconds; a page left sends it as it goes.
            const flushed = () => sleep(4000)
            await steps({ open, run, flushed })
            did.push({ step: 'close' })
            await tab.close({ runBeforeUnload: true })
            await sleep(1000)
            await context.close()
            current = null
        }

        /**
         * The flag read once posthog-js has its flags, which it reports with
         * `$feature_flag_called`; what it holds after 5 seconds without them.
         */
        const readFlag = () =>
            new Promise((resolve) => {
                const read = () => resolve(window.posthog.getFeatureFlag('checkout') ?? null)
                window.posthog.onFeatureFlags(read)
                setTimeout(read, 5000)
            })

        await visitor('always', async ({ open, run, flushed }) => {
            await open('')
            await run('flag', readFlag)
            await run('capture', (name) => {
                window.posthog.capture(name, { plan: 'pro' })
            }, 'signed_up')
            await flushed()
            await open('second')
            await run('flag', readFlag)
            await flushed()
        })

        await visitor('signs_in', async ({ open, run, flushed }) => {
            await open('')
            await run('flag', readFlag)
            await run('identify', (id) => {
                window.posthog.identify(id, { plan: 'pro' })
            }, 'user-42')
            await run('capture', (name) => {
                window.posthog.capture(name)
            }, 'signed_in')
            await flushed()
            await open('second')
            await run('flag', readFlag)
            await flushed()
        })

        await visitor('refuses', async ({ open, run, flushed }) => {
            await open('')
            // Not yet answered: posthog-js holds back.
            await flushed()
            await run('opt_out', () => window.posthog.opt_out_capturing())
            await run('flag', readFlag)
            await run('capture', (name) => {
                window.posthog.capture(name, { plan: 'pro' })
            }, 'signed_up')
            await flushed()
            await open('second')
            await run('flag', readFlag)
            await flushed()
            await run('opt_in', () => window.posthog.opt_in_capturing())
            await run('flag', readFlag)
            await run('capture', (name) => {
                window.posthog.capture(name)
            }, 'after_yes')
            await flushed()
            await open('third')
            await flushed()
        })

        await visitor('accepts', async ({ open, run, flushed }) => {
            await open('')
            await flushed()
            await run('opt_in', () => window.posthog.opt_in_capturing())
            await run('flag', readFlag)
            await run('capture', (name) => {
                window.posthog.capture(name, { plan: 'pro' })
            }, 'signed_up')
            await flushed()
            await open('second')
            await flushed()
        })

        await visitor('undecided', async ({ open, run, flushed }) => {
            await open('')
            await run('flag', readFlag)
            await run('capture', (name) => {
                window.posthog.capture(name, { plan: 'pro' })
            }, 'signed_up')
            await flushed()
            await open('second')
            await flushed()
            await run('opt_in', () => window.posthog.opt_in_capturing())
            await run('capture', (name) => {
                window.posthog.capture(name)
            }, 'after_yes')
            await flushed()
        })
    } finally {
        await browser.close()
        server.close()
    }

    if (misplaced.length > 0) throw new Error(`requests from another visitor's page: ${misplaced.join(', ')}`)
    mkdirSync(path.dirname(OUT), { recursive: true })
    writeFileSync(OUT, `${JSON.stringify(recording, null, 2)}\n`)
    console.log(`${recording.requests.length} requests: ${path.relative(process.cwd(), OUT)}`)
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
