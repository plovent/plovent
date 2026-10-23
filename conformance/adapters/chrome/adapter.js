/*
 * A Capture V1 browser client in a real Chrome, behind PostHog's SDK compliance
 * harness, speaking Capture V1 (POST /i/v1/analytics/events): PostHog's
 * @posthog/browser, or with CLIENT=plovent, Plovent's own
 * @plovent/browser (packages/browser), which is ported from it.
 *
 * Part of Plovent (Apache-2.0). The endpoint semantics follow PostHog's
 * own compliance adapters (../node/adapter.js, Apache-2.0, (c) 2020 Posthog /
 * Hiberly, Inc. and (c) 2015 Mixpanel, Inc.) so that the same harness
 * contracts mean the same thing against it.
 *
 * What runs. @posthog/browser is PostHog's next browser client. It is private
 * and unreleased, so chrome/build.mjs builds it from the posthog-js monorepo at
 * a pinned commit — or builds @plovent/browser from this repository —
 * and this adapter serves that bundle to a page in headless Chrome and drives
 * the client through its public API, which the two share. The client runs with
 * its own queue, its own retries and backoff, and its own gzip.
 *
 * How. Chrome loads a page from this adapter's second port, and the client is
 * pointed at that same origin — the reverse-proxy setup PostHog recommends.
 * This adapter forwards each request's exact bytes to the harness's mock
 * server and relays the response. So:
 *
 *   - there is no CORS, exactly as in a same-origin deployment;
 *   - the mock records precisely what Chrome sent, byte for byte;
 *   - this adapter sees every response, which /state reports.
 *
 * Remote config is the one thing not forwarded. Both clients only compress
 * once remote config lists `gzip-js`. @posthog/browser has no remote-config
 * request of its own — the integrator supplies a `remoteConfigLoader`, and
 * this adapter's fetches /array/<token>/config from the page's origin — while
 * @plovent/browser makes that same request itself. Either way
 * Plovent answers it with its own handler (packages/wire-posthog/src/
 * responses.ts), so the recording is of the client in its production mode,
 * and doubles as a check that Plovent's remote config turns gzip on.
 * `enable_compression: false` turns the request off, which leaves compression
 * off.
 *
 * @plovent/browser also runs with its web context on, as it ships: its
 * events carry the page's URL, the browser and the rest, as posthog-js's do.
 *
 * Mapping the harness's actions onto the client:
 *
 *   init      createPostHog({ projectToken, apiHost, ... }) with
 *             `analytics: { load: 'eager', flushAt, flushInterval }`, the
 *             initial $pageview off, in-memory storage, and bot detection off
 *             (see below). Waits for remote config, as a page that has been
 *             open for a moment has it.
 *   capture   identify(distinct_id), then capture(event, properties,
 *             { timestamp }). Harness `options` become the client's own
 *             sentinel properties, which it lifts into the V1 event `options`
 *             object (buildCaptureV1Event in capture-v1.ts) — the same
 *             sentinels ../node/adapter.js uses.
 *   flush     posthog.flush(), which resolves once the lane has delivered or
 *             exhausted its own retries.
 *   reset     discards the page, and with it the client and its queue.
 *
 * Differences from a plain integration, all deliberate:
 *
 *   - The contracts set a distinct id per event. The client keeps one
 *     identity, and changing it with identify() emits $identify — unless the
 *     client is already identified, in which case identify() switches ids
 *     silently (posthog.ts). So each page starts with a persisted state that
 *     is already identified, and every capture is preceded by identify().
 *     No extra event is ever sent.
 *   - disableBotDetection is on. The client drops everything when it detects a
 *     bot, and headless Chrome is detected twice over: `HeadlessChrome` in the
 *     user agent, and navigator.webdriver, which automation always sets. The
 *     switch has no effect on the payload.
 *   - Each page sends to its own path prefix, /g/<n>, and anything that arrives
 *     from a page after it was discarded is dropped. Closing a page makes the
 *     client hand what it still holds to a keepalive fetch, and that would
 *     land in the next test. PostHog's own adapters discard queued events at
 *     reset for the same reason (discardClient in ../node/adapter.js).
 *   - Init parameters the client has no way to express are refused with a 400
 *     rather than ignored, so a test that depends on one fails loudly instead
 *     of passing by accident. record.sh skips those tests, with the reason.
 *
 *   node chrome/build.mjs && PORT=8080 node chrome/adapter.js
 *
 * Chrome is found at CHROME_PATH, or the usual macOS and Linux locations.
 */

const { existsSync, readFileSync } = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const zlib = require('node:zlib')
const express = require('express')
const puppeteer = require('puppeteer-core')

const API_PORT = Number(process.env.PORT || 8080)
const ORIGIN_PORT = API_PORT + 1
const ORIGIN = `http://localhost:${ORIGIN_PORT}`

/** Which client to drive: PostHog's, by default, or Plovent's. */
const CLIENT = process.env.CLIENT === 'plovent' ? 'plovent' : 'posthog'
const SDK_NAME = `${CLIENT}-browser`

const BUILD = path.join(__dirname, '.build')
if (!existsSync(path.join(BUILD, `${SDK_NAME}.js`))) {
    console.error(`No ${SDK_NAME} build. Run \`node chrome/build.mjs${CLIENT === 'Plovent' ? ' Plovent' : ''}\` first.`)
    process.exit(1)
}
const SDK_BUNDLE = readFileSync(path.join(BUILD, `${SDK_NAME}.js`), 'utf8')
const SDK_BUILD = JSON.parse(readFileSync(path.join(BUILD, `${SDK_NAME}.json`), 'utf8'))
/**
 * @posthog/browser is an unreleased build: the package version, plus the
 * commit it was built from. @plovent/browser is this repository's.
 */
const SDK_VERSION = SDK_BUILD.commit ? `${SDK_BUILD.version}+${SDK_BUILD.commit.slice(0, 7)}` : SDK_BUILD.version

/** Plovent's own responses, for remote config. Node 24 runs the TypeScript as is. */
const PLOVENT_RESPONSES = path.resolve(__dirname, '../../../packages/wire-posthog/src/responses.ts')
let plovent
async function ploventResponses() {
    plovent ??= await import(pathToFileURL(PLOVENT_RESPONSES).href)
    return plovent
}

const V1_PATH = /^\/i\/v1\/analytics\/events\/?$/

// Harness EventOptions -> the client's sentinel properties, as ../node/adapter.js.
const OPTION_SENTINELS = {
    cookieless_mode: '$cookieless_mode',
    disable_skew_correction: '$ignore_sent_at',
    process_person_profile: '$process_person_profile',
    product_tour_id: '$product_tour_id',
}

/** Init parameters neither client has an option for, and why. */
const INEXPRESSIBLE_INIT = {
    max_retries: 'the client has no retry-count option; it always makes up to 4 attempts',
    historical_migration: 'the client has no historical-migration mode',
    disable_geoip: 'the client has no option to disable GeoIP',
}

const state = {
    mockHost: 'http://localhost:8081',
    page: null,
    /** Which page is live. Its apiHost is ${ORIGIN}/g/<generation>. */
    generation: 0,
    /** Events the client admitted: every capture the adapter made. */
    captured: 0,
    /** Final V1 outcome per event uuid, from the mock's responses. */
    outcomes: new Map(),
    requestsMade: [],
    lastError: null,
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

let browser
async function getBrowser() {
    browser ??= await puppeteer.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox'] })
    return browser
}

/** The events in a V1 request body. */
function eventsIn(body, contentEncoding) {
    try {
        const bytes = /gzip/i.test(contentEncoding || '') ? zlib.gunzipSync(body) : body
        const parsed = JSON.parse(bytes.toString('utf8'))
        return Array.isArray(parsed.batch) ? parsed.batch : []
    } catch {
        return []
    }
}

// --- The origin Chrome loads, and the client sends to ------------------------

const origin = express()
// The body exactly as Chrome sent it. Not express.raw(): body-parser gunzips any
// body labelled Content-Encoding: gzip — which every compressed V1 request is —
// so the mock would be sent decompressed bytes still labelled gzip; and with
// inflate: false it refuses them with a 415 instead.
origin.use((req, _res, next) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
        req.body = Buffer.concat(chunks)
        next()
    })
    req.on('error', next)
})

origin.get('/', (_req, res) => {
    res.type('html').send(
        '<!doctype html><html><head><script src="/__browser-client.js"></script></head><body></body></html>'
    )
})
origin.get('/__browser-client.js', (_req, res) => res.type('js').send(SDK_BUNDLE))
origin.get('/favicon.ico', (_req, res) => res.status(204).end())

/** Relays a web Response from Plovent's handlers. */
async function relay(response, res) {
    res.status(response.status)
    response.headers.forEach((value, key) => res.set(key, value))
    res.send(Buffer.from(await response.arrayBuffer()))
}

// Everything else is the client talking to "PostHog", under its page's prefix.
origin.all(/.*/, async (req, res) => {
    const prefixed = /^\/g\/(\d+)(\/.*)$/.exec(req.path)
    if (!prefixed) return res.status(404).end()
    // A discarded page flushing on its way out. See the header.
    if (Number(prefixed[1]) !== state.generation) return res.status(204).end()
    const reqPath = prefixed[2]
    const search = req.originalUrl.slice(req.path.length)

    const config = /^\/array\/([^/]+)\/config$/.exec(reqPath)
    if (config) {
        const { remoteConfigResponse } = await ploventResponses()
        return relay(remoteConfigResponse(new Request(`${ORIGIN}${reqPath}${search}`, { headers: { origin: ORIGIN } })), res)
    }

    // Forward the exact bytes.
    const body = Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
        if (['host', 'connection', 'content-length'].includes(key)) continue
        headers[key] = Array.isArray(value) ? value.join(', ') : value
    }

    let upstream
    try {
        upstream = await fetch(`${state.mockHost}${reqPath}${search}`, { method: req.method, headers, body })
    } catch (error) {
        return res.status(502).send(String(error))
    }
    const responseBody = Buffer.from(await upstream.arrayBuffer())

    if (V1_PATH.test(reqPath) && body) {
        const uuids = eventsIn(body, req.headers['content-encoding'])
            .map((e) => e && e.uuid)
            .filter(Boolean)
        const attempt = Number(req.headers['posthog-attempt'] || 1)
        state.requestsMade.push({
            timestamp_ms: Date.now(),
            status_code: upstream.status,
            retry_attempt: Math.max(0, attempt - 1),
            event_count: uuids.length,
            uuid_list: uuids,
        })
        if (upstream.status >= 200 && upstream.status < 300) {
            let results = {}
            try {
                results = JSON.parse(responseBody.toString('utf8')).results || {}
            } catch {
                // An unparseable 2xx: the client treats it as terminal too.
            }
            for (const uuid of uuids) {
                const outcome = results[uuid]
                state.outcomes.set(uuid, outcome && typeof outcome.result === 'string' ? outcome.result : 'missing')
            }
        } else {
            state.lastError = `${upstream.status}, message='${responseBody.toString('utf8').slice(0, 200)}'`
        }
    }

    res.status(upstream.status)
    for (const key of ['content-type', 'retry-after', 'posthog-request-id', 'date']) {
        const value = upstream.headers.get(key)
        if (value) res.set(key, value)
    }
    res.send(responseBody)
})

// --- The harness's adapter API ------------------------------------------------

const api = express()
api.use(express.json())

api.get('/health', (_req, res) => {
    res.json({
        sdk_name: SDK_NAME,
        sdk_version: SDK_VERSION,
        adapter_version: '1.0.0',
        capabilities: ['capture_v1', 'encoding_gzip'],
    })
})

async function discardPage() {
    // First, so that whatever the page flushes as it closes is dropped.
    state.generation += 1
    if (state.page) await state.page.close().catch(() => {})
    state.page = null
}

function resetState() {
    state.captured = 0
    state.outcomes = new Map()
    state.requestsMade = []
    state.lastError = null
}

/** Delivered: the mock answered 2xx with `ok` or `warning` for it. */
const delivered = () => [...state.outcomes.values()].filter((r) => r === 'ok' || r === 'warning').length

api.post('/init', async (req, res) => {
    const { api_key, host, flush_at, flush_interval_ms, enable_compression, ...rest } = req.body || {}
    if (!api_key || !host) return res.status(400).json({ error: 'api_key and host are required' })
    for (const [param, reason] of Object.entries(INEXPRESSIBLE_INIT)) {
        const value = rest[param]
        // A default value asks for nothing the client does not already do.
        if (value !== undefined && value !== null && value !== false) {
            return res.status(400).json({ error: `${param} is not supported by ${SDK_NAME}: ${reason}` })
        }
    }

    try {
        await discardPage()
        resetState()
        state.mockHost = new URL(host).origin

        const page = await (await getBrowser()).newPage()
        page.on('pageerror', (error) => console.error('page error:', error.message))
        await page.goto(`${ORIGIN}/`, { waitUntil: 'load' })

        await page.evaluate(
            async (apiKey, apiHost, flushAt, flushInterval, compression, client) => {
                // An already-identified identity, so that identify() switches ids
                // without emitting $identify. See the header.
                const id = crypto.randomUUID()
                const store = new Map([
                    [
                        `ph_${apiKey}_posthog_browser_v2`,
                        JSON.stringify({
                            version: 1,
                            deviceId: id,
                            anonymousId: id,
                            distinctId: id,
                            isIdentified: true,
                            groups: {},
                            extensionData: {},
                        }),
                    ],
                ])
                const storage = {
                    getItem: (key) => (store.has(key) ? store.get(key) : null),
                    setItem: (key, value) => void store.set(key, String(value)),
                    removeItem: (key) => void store.delete(key),
                }
                const analytics = { load: 'eager' }
                if (flushAt != null) analytics.flushAt = flushAt
                if (flushInterval != null) analytics.flushInterval = flushInterval
                const options = {
                    projectToken: apiKey,
                    apiHost,
                    storage,
                    capturePageview: false,
                    // Or every event is dropped as coming from a bot.
                    disableBotDetection: true,
                    analytics,
                }
                // Only an explicit "no" leaves compression off; otherwise remote
                // config advertises gzip, as a real deployment's does.
                // @plovent/browser loads it itself unless told not to.
                if (compression === false) {
                    if (client === 'plovent') options.remoteConfigLoader = false
                } else if (client !== 'plovent') {
                    options.remoteConfigLoader = async () => {
                        const response = await fetch(`${apiHost}/array/${encodeURIComponent(apiKey)}/config`)
                        return response.ok ? response.json() : undefined
                    }
                }
                window.posthog = await window.BrowserClient.createPostHog(options)
                await window.posthog.getRemoteConfig()
            },
            api_key,
            `${ORIGIN}/g/${state.generation}`,
            flush_at,
            flush_interval_ms,
            enable_compression,
            CLIENT
        )
        state.page = page
        res.json({ success: true })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

api.post('/capture', async (req, res) => {
    if (!state.page) return res.status(400).json({ error: 'SDK not initialized' })
    const { distinct_id, event, properties, timestamp, options, uuid } = req.body || {}
    if (!distinct_id || !event) return res.status(400).json({ error: 'distinct_id and event are required' })

    const merged = { ...(properties || {}) }
    if (options && typeof options === 'object') {
        for (const [optionKey, sentinel] of Object.entries(OPTION_SENTINELS)) {
            if (Object.prototype.hasOwnProperty.call(options, optionKey)) merged[sentinel] = options[optionKey]
        }
    }

    try {
        await state.page.evaluate(
            async (distinctId, name, props, ts, id) => {
                await window.posthog.identify(distinctId)
                const captureOptions = {}
                if (ts) captureOptions.timestamp = new Date(ts)
                if (id) captureOptions.uuid = id
                window.posthog.capture(name, props, captureOptions)
            },
            distinct_id,
            event,
            merged,
            timestamp ?? null,
            uuid ?? null
        )
        state.captured += 1
        // The client generates the uuid inside capture() and does not return it.
        res.json({ success: true, uuid: uuid ?? null })
    } catch (error) {
        state.lastError = error.message
        res.status(500).json({ error: error.message })
    }
})

api.post('/flush', async (_req, res) => {
    if (!state.page) return res.status(400).json({ error: 'SDK not initialized' })
    const before = delivered()
    try {
        // flush() resolves once the lane has delivered or given up, retries and
        // backoff included. The client bounds its own retries at 60 seconds.
        await state.page.evaluate(
            () =>
                Promise.race([
                    window.posthog.flush().then(() => 'flushed'),
                    new Promise((resolve) => setTimeout(() => resolve('timeout'), 70_000)),
                ]),
            null
        )
        res.json({ success: true, events_flushed: delivered() - before })
    } catch (error) {
        state.lastError = error.message
        res.json({ success: false, events_flushed: delivered() - before, error: error.message })
    }
})

api.get('/state', (_req, res) => {
    const terminal = [...state.outcomes.values()].filter((r) => r !== 'retry').length
    res.json({
        pending_events: Math.max(0, state.captured - terminal),
        total_events_captured: state.captured,
        total_events_sent: delivered(),
        total_retries: state.requestsMade.filter((r) => r.retry_attempt > 0).length,
        last_error: state.lastError,
        requests_made: state.requestsMade,
    })
})

api.post('/reset', async (_req, res) => {
    await discardPage()
    resetState()
    res.json({ success: true })
})

origin.listen(ORIGIN_PORT, () => console.log(`${SDK_NAME} page origin on ${ORIGIN}`))
api.listen(API_PORT, () => console.log(`${SDK_NAME} Chrome adapter listening on port ${API_PORT}`))

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
        await browser?.close().catch(() => {})
        process.exit(0)
    })
}
