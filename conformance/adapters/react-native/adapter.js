/*
 * A React Native client in Node, behind PostHog's SDK compliance harness,
 * speaking Capture V1: PostHog's posthog-react-native 5.x, pinned in
 * ../package.json, or with CLIENT=plovent, Plovent's own
 * @plovent/react-native (packages/react-native), built from this repository.
 *
 * Part of Plovent (Apache-2.0). The endpoint semantics follow PostHog's own
 * compliance adapters (../node/adapter.js, Apache-2.0, (c) 2020 Posthog /
 * Hiberly, Inc. and (c) 2015 Mixpanel, Inc.), and the transport follows
 * ../chrome/adapter.js, so that the same harness contracts mean the same thing
 * against it.
 *
 * What runs. Each client runs whole, its queue, its retries and its own
 * fetch, with React Native replaced by a stand-in (device.js): an iPhone in
 * the foreground. posthog-react-native's `require('react-native')` resolves
 * to it; @plovent/react-native is given it as its host, the seam its own
 * tests use (createPloventWith). Neither client finds an optional module
 * (Expo's, AsyncStorage, PostHog's native plugin), as in an app without
 * them. And neither has `CompressionStream`, which Hermes, React Native and
 * Expo do not have either, so each sends what it sends on a device:
 * uncompressed JSON, posthog-react-native gzipping only through its native
 * plugin. The adapter claims no encoding capability, so the harness leaves
 * out the tests that need one.
 *
 * How. The client is pointed at this adapter's second port, which forwards
 * each request's exact bytes to the harness's mock server and relays the
 * response, as ../chrome/adapter.js does for a page; so this adapter sees
 * every response, which /state reports. Remote config is the one thing not
 * forwarded: Plovent answers it with its own handler
 * (packages/wire-posthog/src/responses.ts), as a deployment does.
 * @plovent/react-native sends to `/i/v1/b`, which the mock does not serve;
 * on its 404 the client sends the same batch at once to PostHog's path, as
 * it does to a deployment from before `/i/v1/b`, and that is what is recorded.
 *
 * Mapping the harness's actions onto the client:
 *
 *   init      posthog-react-native: `new PostHog(token, { host, flushAt,
 *             flushInterval, persistence: 'memory', ... })`, awaiting
 *             `ready()`. @plovent/react-native: `createPloventWith({
 *             projectToken, apiHost, flushAt, flushInterval, storage:
 *             'async-storage' }, host)`, awaiting `ready()`, over an
 *             AsyncStorage in memory.
 *   capture   the person's id set (below), then capture(event, properties,
 *             { timestamp, uuid }). Harness `options` become the clients'
 *             sentinel properties, as ../node/adapter.js maps them.
 *   flush     flush(), raced against 70 seconds.
 *   reset     discards the client and its queue.
 *
 * Differences from a plain integration, all deliberate:
 *
 *   - The contracts set a distinct id per event, and each client keeps one
 *     identity. @plovent/react-native's identify() switches ids silently once
 *     the client is identified, so each client starts from a kept state that
 *     already is, as ../chrome/adapter.js starts @plovent/browser.
 *     posthog-react-native's identify() captures `$identify` for each new id,
 *     so the adapter keeps the new id and the identified person mode as
 *     identify() keeps them, without the event.
 *     No extra event is ever sent.
 *   - The app's life (`captureAppLifecycleEvents`), feature flags and error
 *     autocapture are off, or each client's first events would be its own
 *     and not the contract's. Explicit captures use the same transport.
 *   - @plovent/react-native's consent is off (`consent: false`), as
 *     posthog-react-native has none: PostHog's mock says nothing of it, and
 *     under the default, `"auto"`, a launch that does not hear counts alone,
 *     away from the kept identity above.
 *   - Each client sends to its own path prefix, /g/<n>, and anything that
 *     arrives after it was discarded is dropped, as in ../chrome/adapter.js.
 *   - Init parameters a client has no way to express are refused with a 400
 *     rather than ignored. record.sh skips those tests, with the reason.
 *
 *   PORT=8080 node react-native/adapter.js
 *   CLIENT=plovent PORT=8080 node react-native/adapter.js   (after building
 *       packages/react-native: pnpm --filter @plovent/react-native build)
 */

const { existsSync, readFileSync } = require('node:fs')
const { registerHooks } = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const zlib = require('node:zlib')
const express = require('express')

// Neither Hermes, React Native nor Expo has it. See the header.
delete globalThis.CompressionStream

const DEVICE = path.join(__dirname, 'device.js')
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === 'react-native') return { url: pathToFileURL(DEVICE).href, format: 'commonjs', shortCircuit: true }
        return nextResolve(specifier, context)
    },
})
const device = require(DEVICE)

const API_PORT = Number(process.env.PORT || 8080)
const ORIGIN_PORT = API_PORT + 1
const ORIGIN = `http://localhost:${ORIGIN_PORT}`

/** Which client to drive: PostHog's, by default, or Plovent's. */
const CLIENT = process.env.CLIENT === 'plovent' ? 'plovent' : 'posthog'
const SDK_NAME = `${CLIENT}-react-native`

const PLOVENT_PACKAGE = path.resolve(__dirname, '../../../packages/react-native')
const PLOVENT_CLIENT = path.join(PLOVENT_PACKAGE, 'dist/client.js')
const PLOVENT_STORAGE = path.join(PLOVENT_PACKAGE, 'dist/storage.js')
if (CLIENT === 'plovent' && !existsSync(PLOVENT_CLIENT)) {
    console.error('No @plovent/react-native build. Run `pnpm --filter @plovent/react-native build` first.')
    process.exit(1)
}
const SDK_VERSION =
    CLIENT === 'plovent'
        ? JSON.parse(readFileSync(path.join(PLOVENT_PACKAGE, 'package.json'), 'utf8')).version
        : // Its `exports` hide package.json, so resolve it beside the entry point (dist/index.js).
          JSON.parse(readFileSync(path.join(require.resolve('posthog-react-native'), '../../package.json'), 'utf8')).version

/** Plovent's own responses, for remote config. Node runs the TypeScript as is. */
const PLOVENT_RESPONSES = path.resolve(__dirname, '../../../packages/wire-posthog/src/responses.ts')
let plovent
async function ploventResponses() {
    plovent ??= await import(pathToFileURL(PLOVENT_RESPONSES).href)
    return plovent
}

const V1_PATH = /^\/i\/v1\/analytics\/events\/?$/

// Harness EventOptions -> the clients' sentinel properties, as ../node/adapter.js.
const OPTION_SENTINELS = {
    cookieless_mode: '$cookieless_mode',
    disable_skew_correction: '$ignore_sent_at',
    process_person_profile: '$process_person_profile',
    product_tour_id: '$product_tour_id',
}

/** Init parameters each client has no option for, and why. */
const INEXPRESSIBLE_INIT = {
    plovent: {
        max_retries: 'the client has no retry-count option; it always makes up to 4 attempts',
        historical_migration: 'the client has no historical-migration mode',
        disable_geoip: 'the client has no option to disable GeoIP',
    },
    posthog: {
        max_retries: 'the client has no retry-count option for Capture V1; it resends between flushes, backing off',
    },
}[CLIENT]

const state = {
    mockHost: 'http://localhost:8081',
    client: null,
    /** Which client is live. Its host is ${ORIGIN}/g/<generation>. */
    generation: 0,
    /** Events the client admitted: every capture the adapter made. */
    captured: 0,
    /** Final V1 outcome per event uuid, from the mock's responses. */
    outcomes: new Map(),
    requestsMade: [],
    lastError: null,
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

// --- The host the client sends to ---------------------------------------------

const origin = express()
// The body exactly as the client sent it, as ../chrome/adapter.js keeps it.
origin.use((req, _res, next) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
        req.body = Buffer.concat(chunks)
        next()
    })
    req.on('error', next)
})

/** Relays a web Response from Plovent's handlers. */
async function relay(response, res) {
    res.status(response.status)
    response.headers.forEach((value, key) => res.set(key, value))
    res.send(Buffer.from(await response.arrayBuffer()))
}

origin.all(/.*/, async (req, res) => {
    const prefixed = /^\/g\/(\d+)(\/.*)$/.exec(req.path)
    if (!prefixed) return res.status(404).end()
    // A discarded client still sending. See the header.
    if (Number(prefixed[1]) !== state.generation) return res.status(204).end()
    const reqPath = prefixed[2]
    const search = req.originalUrl.slice(req.path.length)

    const config = /^\/array\/([^/]+)\/config$/.exec(reqPath)
    if (config) {
        const { remoteConfigResponse } = await ploventResponses()
        return relay(remoteConfigResponse(new Request(`${ORIGIN}${reqPath}${search}`)), res)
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

// --- The clients --------------------------------------------------------------

/** An AsyncStorage in memory, holding what it is given. */
function memoryAsyncStorage(entries) {
    const store = new Map(entries)
    return {
        getItem: async (key) => (store.has(key) ? store.get(key) : null),
        setItem: async (key, value) => void store.set(key, String(value)),
        removeItem: async (key) => void store.delete(key),
    }
}

const clients = {
    async plovent({ apiKey, host, flushAt, flushInterval }) {
        const { createPloventWith } = await import(pathToFileURL(PLOVENT_CLIENT).href)
        const { storeName } = await import(pathToFileURL(PLOVENT_STORAGE).href)
        // An already-identified identity, kept as the core keeps it. See the header.
        const id = crypto.randomUUID()
        const kept = {
            [`ph_${apiKey}_posthog_browser_v2`]: JSON.stringify({
                version: 1,
                deviceId: id,
                anonymousId: id,
                distinctId: id,
                isIdentified: true,
                groups: {},
                extensionData: {},
            }),
        }
        const client = createPloventWith(
            {
                projectToken: apiKey,
                apiHost: host,
                storage: 'async-storage',
                consent: false,
                captureAppLifecycleEvents: false,
                flags: false,
                errors: false,
                ...(flushAt == null ? {} : { flushAt }),
                ...(flushInterval == null ? {} : { flushInterval }),
            },
            {
                platform: device.Platform,
                appState: device.AppState,
                dimensions: () => device.Dimensions.get('window'),
                initialUrl: () => device.Linking.getInitialURL(),
                modules: { asyncStorage: memoryAsyncStorage([[storeName(apiKey, 'state'), JSON.stringify(kept)]]) },
            }
        )
        await client.ready()
        return {
            capture: async (distinctId, event, properties, options) => {
                await client.identify(distinctId)
                client.capture(event, properties, options)
            },
            flush: () => client.flush(),
            discard: () => client.shutdown(),
        }
    },

    async posthog({ apiKey, host, flushAt, flushInterval, rest }) {
        const { PostHog } = require('posthog-react-native')
        const client = new PostHog(apiKey, {
            host,
            persistence: 'memory',
            captureAppLifecycleEvents: false,
            preloadFeatureFlags: false,
            enableSessionReplay: false,
            ...(flushAt == null ? {} : { flushAt }),
            ...(flushInterval == null ? {} : { flushInterval }),
            ...(rest.disable_geoip == null ? {} : { disableGeoip: rest.disable_geoip }),
            ...(rest.historical_migration == null ? {} : { historicalMigration: rest.historical_migration }),
        })
        await client.ready()
        return {
            capture: async (distinctId, event, properties, options) => {
                // As identify() keeps a new id (@posthog/core's posthog-core.ts), without
                // the `$identify` event or a flags reload. See the header.
                const previous = client.getDistinctId()
                if (distinctId !== previous) {
                    client.setPersistedProperty('anonymous_id', previous)
                    client.setPersistedProperty('distinct_id', distinctId)
                    client.setPersistedProperty('person_mode', 'identified')
                }
                client.capture(event, properties, options)
            },
            flush: () => client.flush(),
            discard: () => client.shutdown(1),
        }
    },
}

// --- The harness's adapter API ------------------------------------------------

const api = express()
api.use(express.json())

api.get('/health', (_req, res) => {
    res.json({
        sdk_name: SDK_NAME,
        sdk_version: SDK_VERSION,
        adapter_version: '1.0.0',
        capabilities: ['capture_v1'],
    })
})

async function discardClient() {
    // First, so that whatever the client sends as it stops is dropped.
    state.generation += 1
    const client = state.client
    state.client = null
    if (client) {
        await Promise.race([
            Promise.resolve(client.discard()).catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 2_000)),
        ])
    }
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
    const { api_key, host, flush_at, flush_interval_ms, enable_compression: _compression, ...rest } = req.body || {}
    if (!api_key || !host) return res.status(400).json({ error: 'api_key and host are required' })
    for (const [param, reason] of Object.entries(INEXPRESSIBLE_INIT)) {
        const value = rest[param]
        // A default value asks for nothing the client does not already do.
        if (value !== undefined && value !== null && value !== false) {
            return res.status(400).json({ error: `${param} is not supported by ${SDK_NAME}: ${reason}` })
        }
    }

    try {
        await discardClient()
        resetState()
        state.mockHost = new URL(host).origin
        state.client = await clients[CLIENT]({
            apiKey: api_key,
            host: `${ORIGIN}/g/${state.generation}`,
            flushAt: flush_at,
            flushInterval: flush_interval_ms,
            rest,
        })
        res.json({ success: true })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

api.post('/capture', async (req, res) => {
    if (!state.client) return res.status(400).json({ error: 'SDK not initialized' })
    const { distinct_id, event, properties, timestamp, options, uuid } = req.body || {}
    if (!distinct_id || !event) return res.status(400).json({ error: 'distinct_id and event are required' })

    const merged = { ...(properties || {}) }
    if (options && typeof options === 'object') {
        for (const [optionKey, sentinel] of Object.entries(OPTION_SENTINELS)) {
            if (Object.prototype.hasOwnProperty.call(options, optionKey)) merged[sentinel] = options[optionKey]
        }
    }
    const captureOptions = {}
    if (timestamp) captureOptions.timestamp = new Date(timestamp)
    if (uuid) captureOptions.uuid = uuid

    try {
        await state.client.capture(distinct_id, event, merged, captureOptions)
        state.captured += 1
        // Neither client returns the uuid it generates.
        res.json({ success: true, uuid: uuid ?? null })
    } catch (error) {
        state.lastError = error.message
        res.status(500).json({ error: error.message })
    }
})

api.post('/flush', async (_req, res) => {
    if (!state.client) return res.status(400).json({ error: 'SDK not initialized' })
    const before = delivered()
    try {
        await Promise.race([
            state.client.flush().then(() => 'flushed'),
            new Promise((resolve) => setTimeout(() => resolve('timeout'), 70_000)),
        ])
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
    await discardClient()
    resetState()
    res.json({ success: true })
})

origin.listen(ORIGIN_PORT, () => console.log(`${SDK_NAME} host on ${ORIGIN}`))
api.listen(API_PORT, () => console.log(`${SDK_NAME} adapter listening on port ${API_PORT}`))
