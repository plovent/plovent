/*
 * posthog-js in a real Chrome, behind PostHog's SDK compliance harness: the
 * first protocol, as every site running posthog-js sends it.
 *
 * Part of plovent (Apache-2.0). The endpoint semantics follow PostHog's own
 * browser compliance adapter (posthog-js compliance/browser/adapter.js at
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75, Apache-2.0, (c) 2020 Posthog /
 * Hiberly, Inc. and (c) 2015 Mixpanel, Inc.) so that the same harness contracts
 * mean the same thing against it. adapter.js, beside this, drives the Capture
 * V1 clients.
 *
 * Why this exists. PostHog's browser adapter runs posthog-js in jsdom with
 * `disable_compression: true` and replaces the SDK's `_send_request` with a stub,
 * then sends the events itself. That tests the events posthog-js builds, but not
 * how posthog-js puts them on the wire — and the wire is what a server has to
 * accept. This adapter removes both substitutions: posthog-js runs in headless
 * Chrome with its own transport, its own queue, and its default gzip.
 *
 * How. Chrome loads a page from this adapter's second port, and posthog-js is
 * pointed at that same origin — the reverse-proxy setup PostHog recommends. This
 * adapter forwards each request's exact bytes to the harness's mock server and
 * relays the response. So:
 *
 *   - there is no CORS, exactly as in a same-origin deployment;
 *   - the mock records precisely what Chrome sent, byte for byte;
 *   - this adapter sees every response, which /state reports.
 *
 * Remote config is the one thing not forwarded: plovent answers it, with
 * its own handler (packages/wire-posthog/src/responses.ts). posthog-js only
 * compresses once remote config says the server takes gzip, and PostHog's mock
 * has no remote config — behind it, posthog-js sends uncompressed JSON, which is
 * not what it sends to PostHog or to plovent. Served by plovent, the
 * recording is of posthog-js in its production mode, and doubles as a check that
 * plovent's remote config really does turn gzip on.
 *
 * Differences from PostHog's adapter, all deliberate:
 *
 *   - capture_pageview and capture_pageleave are off. In a real browser
 *     posthog-js captures a $pageview on load, which would become the "first
 *     event" the contracts assert on. Explicit captures use the same transport.
 *   - A caller-supplied timestamp is passed to posthog-js, as the harness's
 *     adapter guide asks. PostHog's adapter drops it.
 *   - /flush waits for posthog-js's own queue to deliver, rather than sending.
 *   - Each page sends to its own path prefix, /g/<n>, and anything that arrives
 *     from a page after it was discarded is dropped. Closing a page makes
 *     posthog-js flush what it still holds — unload beacons, keepalive retries —
 *     and that would land in the next test. PostHog's own adapters discard
 *     queued events at reset for the same reason (discardClient in
 *     ../node/adapter.js).
 *   - opt_out_useragent_filter is on. posthog-js silently drops events from
 *     bots, and it detects headless Chrome three ways: the user-agent string,
 *     the Client Hints brands, and navigator.webdriver, which automation always
 *     sets. This is posthog-js's own supported switch for that case. Its only
 *     effect on the payload is one added property, `$browser_type: "bot"`
 *     (packages/browser/src/posthog-core.ts); transport and encoding are
 *     unchanged, which is what this recording is for.
 *
 *   PORT=8080 node chrome/posthog-js.js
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
const SDK_VERSION = require('posthog-js/package.json').version
const SDK_BUNDLE = readFileSync(require.resolve('posthog-js/dist/array.full.js'), 'utf8')

/** plovent's own responses, for remote config. Node 24 runs the TypeScript as is. */
const PLOVENT_RESPONSES = path.resolve(__dirname, '../../../packages/wire-posthog/src/responses.ts')
let plovent
async function ploventResponses() {
    plovent ??= await import(pathToFileURL(PLOVENT_RESPONSES).href)
    return plovent
}

/** Paths posthog-js sends events to. */
const CAPTURE_PATH = /^\/(e|i\/v0\/e|batch|capture|track)\/?$/

const state = {
    mockHost: 'http://localhost:8081',
    page: null,
    /** Which page is live. Its api_host is ${ORIGIN}/g/<generation>. */
    generation: 0,
    /** uuids of events posthog-js built, in order. */
    captured: [],
    /** uuids seen in a 2xx response from the mock. */
    delivered: new Set(),
    requestsMade: [],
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

/** The events in a capture request body, however posthog-js encoded it. */
function eventsIn(body, contentType) {
    let bytes = body
    if (/x-www-form-urlencoded/.test(contentType || '')) {
        const data = new URLSearchParams(bytes.toString('utf8')).get('data') || ''
        bytes = Buffer.from(data.replace(/ /g, '+'), 'base64')
    }
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = zlib.gunzipSync(bytes)
    try {
        const parsed = JSON.parse(bytes.toString('utf8'))
        if (Array.isArray(parsed)) return parsed
        if (Array.isArray(parsed.batch)) return parsed.batch
        return [parsed]
    } catch {
        return []
    }
}

// --- The origin Chrome loads, and posthog-js sends to ----------------------

const origin = express()
origin.use(express.raw({ type: () => true, limit: '20mb' }))

origin.get('/', (_req, res) => {
    res.type('html').send('<!doctype html><html><head><script src="/__posthog.js"></script></head><body></body></html>')
})
origin.get('/__posthog.js', (_req, res) => res.type('js').send(SDK_BUNDLE))
origin.get('/favicon.ico', (_req, res) => res.status(204).end())

/** Relays a web Response from plovent's handlers. */
async function relay(response, res) {
    res.status(response.status)
    response.headers.forEach((value, key) => res.set(key, value))
    res.send(Buffer.from(await response.arrayBuffer()))
}

// Everything else is posthog-js talking to "PostHog", under its page's prefix.
origin.all(/.*/, async (req, res) => {
    const prefixed = /^\/g\/(\d+)(\/.*)$/.exec(req.path)
    if (!prefixed) return res.status(404).end()
    // A discarded page flushing on its way out. See the header.
    if (Number(prefixed[1]) !== state.generation) return res.status(204).end()
    const reqPath = prefixed[2]
    const search = req.originalUrl.slice(req.path.length)

    const config = /^\/array\/([^/]+)\/config(\.js)?$/.exec(reqPath)
    if (config) {
        const { remoteConfigResponse, remoteConfigScriptResponse } = await ploventResponses()
        const request = new Request(`${ORIGIN}${reqPath}${search}`, { headers: { origin: ORIGIN } })
        const token = decodeURIComponent(config[1])
        return relay(config[2] ? remoteConfigScriptResponse(request, token) : remoteConfigResponse(request), res)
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

    if (CAPTURE_PATH.test(reqPath) && body) {
        const uuids = eventsIn(body, req.headers['content-type'])
            .map((e) => e && e.uuid)
            .filter(Boolean)
        const retry = Number(new URLSearchParams(search).get('retry_count') || 0)
        state.requestsMade.push({
            timestamp_ms: Date.now(),
            status_code: upstream.status,
            retry_attempt: retry,
            event_count: uuids.length,
            uuid_list: uuids,
        })
        if (upstream.status >= 200 && upstream.status < 300) {
            for (const uuid of uuids) state.delivered.add(uuid)
        }
    }

    res.status(upstream.status)
    for (const key of ['content-type', 'retry-after']) {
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
        sdk_name: 'posthog-js',
        sdk_version: SDK_VERSION,
        adapter_version: '1.0.0',
        capabilities: ['capture_v0', 'encoding_gzip'],
    })
})

async function discardPage() {
    // First, so that whatever the page flushes as it closes is dropped.
    state.generation += 1
    if (state.page) await state.page.close().catch(() => {})
    state.page = null
}

function resetState() {
    state.captured = []
    state.delivered = new Set()
    state.requestsMade = []
}

api.post('/init', async (req, res) => {
    const { api_key, host, flush_interval_ms, enable_compression } = req.body || {}
    if (!api_key || !host) return res.status(400).json({ error: 'api_key and host are required' })

    try {
        await discardPage()
        resetState()
        state.mockHost = new URL(host).origin

        const page = await (await getBrowser()).newPage()
        page.on('pageerror', (error) => console.error('page error:', error.message))
        await page.goto(`${ORIGIN}/`, { waitUntil: 'load' })

        await page.evaluate(
            (apiKey, apiHost, flushIntervalMs, compression) => {
                window.__captured = []
                const config = {
                    api_host: apiHost,
                    persistence: 'memory',
                    autocapture: false,
                    capture_pageview: false,
                    capture_pageleave: false,
                    disable_session_recording: true,
                    disable_surveys: true,
                    advanced_disable_feature_flags_on_first_load: true,
                    // Or posthog-js drops every event as coming from a bot.
                    opt_out_useragent_filter: true,
                    request_queue_config: { flush_interval_ms: flushIntervalMs ?? 100 },
                    // Observe, never suppress: returning the event lets
                    // posthog-js's own transport deliver it.
                    before_send: (event) => {
                        if (event && event.uuid) window.__captured.push(event.uuid)
                        return event
                    },
                }
                // Only an explicit "no" turns compression off; otherwise the
                // SDK's default — gzip — is what gets recorded.
                if (compression === false) config.disable_compression = true
                window.posthog.init(apiKey, config)
            },
            api_key,
            `${ORIGIN}/g/${state.generation}`,
            flush_interval_ms,
            enable_compression
        )
        state.page = page
        res.json({ success: true })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

api.post('/capture', async (req, res) => {
    if (!state.page) return res.status(400).json({ error: 'SDK not initialized' })
    const { distinct_id, event, properties, timestamp } = req.body || {}
    if (!distinct_id || !event) return res.status(400).json({ error: 'distinct_id and event are required' })

    try {
        const uuid = await state.page.evaluate(
            (distinctId, name, props, ts) => {
                // As PostHog's adapter: set the id without emitting $identify.
                window.posthog.register({ distinct_id: distinctId })
                const result = window.posthog.capture(name, props || {}, ts ? { timestamp: new Date(ts) } : undefined)
                return result ? result.uuid : window.__captured[window.__captured.length - 1]
            },
            distinct_id,
            event,
            properties,
            timestamp
        )
        if (uuid) state.captured.push(uuid)
        res.json({ success: true, uuid: uuid || null })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

api.post('/flush', async (_req, res) => {
    // posthog-js flushes on its own interval and retries on its own schedule.
    // Wait for it rather than second-guess it, up to a bound: some contracts
    // configure the mock to fail forever, and the SDK will keep retrying.
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline && state.captured.some((uuid) => !state.delivered.has(uuid))) {
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
    res.json({ success: true, events_flushed: state.captured.filter((u) => state.delivered.has(u)).length })
})

api.get('/state', (_req, res) => {
    res.json({
        pending_events: state.captured.filter((uuid) => !state.delivered.has(uuid)).length,
        total_events_captured: state.captured.length,
        total_events_sent: state.captured.filter((uuid) => state.delivered.has(uuid)).length,
        total_retries: state.requestsMade.filter((r) => r.retry_attempt > 0).length,
        last_error: null,
        requests_made: state.requestsMade,
    })
})

api.post('/reset', async (_req, res) => {
    await discardPage()
    resetState()
    res.json({ success: true })
})

origin.listen(ORIGIN_PORT, () => console.log(`posthog-js page origin on ${ORIGIN}`))
api.listen(API_PORT, () => console.log(`PostHog Chrome adapter listening on port ${API_PORT}`))

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
        await browser?.close().catch(() => {})
        process.exit(0)
    })
}
