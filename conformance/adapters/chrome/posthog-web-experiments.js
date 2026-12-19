/*
 * posthog-js running web experiments in a real Chrome (API.md §5.21):
 * visitors to a page, each in a browser of their own, until one is in an
 * experiment's control and another in its test variant, and a preview link
 * of a draft; what posthog-js asked, what Plovent answered, what it sent, and
 * what each page showed once posthog-js had changed it, kept for
 * conformance/web-experiments.test.ts.
 *
 *   node chrome/posthog-web-experiments.js
 *
 * writes ../web-experiments/posthog-js@<version>.json. Part of Plovent
 * (Apache-2.0).
 *
 * Plovent answers everything (memory-deployment.js). The experiments are
 * made as a person makes them, through the API (`POST /v0/web_experiments`,
 * then `POST /v0/web_experiments/{id}/launch`), in the project's flags store,
 * and `/flags` and `/api/web_experiments/` read them as a deployment reads
 * them (`definitionsOf`). What the store kept of them, the experiments and
 * their flags, is kept beside the requests (`deployment`), so the test can
 * answer them again: a flag's split is drawn by a seed the store makes at
 * random.
 *
 * The page runs posthog-js with `disable_web_experiments: false`, which
 * turns its web experiments on, and every other product off but page views.
 * Each change of the test variant is one posthog-js treats its own way:
 * `html` set as the element's markup, `css` as its style, and `text`, which
 * the toolbar writes beside `html`, never applied. The control's change is
 * never applied either, as posthog-js leaves a control's page as it is.
 */

const { mkdirSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const puppeteer = require('puppeteer-core')
const { SDK_VERSION, fetchScript, launch, plovent, serve, sleep } = require('./memory-deployment')

const TOKEN = 'phc_webexperimentsconformance'
const PROJECT = 'p1'
const ADMIN = 'admin-secret-for-recording'
const OUT = path.resolve(__dirname, '../../web-experiments', `posthog-js@${SDK_VERSION}.json`)

/** The running experiment, as a person sends it. */
const RUNNING = {
    name: 'Hero copy',
    variants: {
        control: {
            rollout_percentage: 50,
            transforms: [{ selector: '#hero h1', text: "The control's own copy", html: "The control's own copy" }],
        },
        test: {
            rollout_percentage: 50,
            transforms: [
                { selector: '#hero h1', text: 'Up, up and away!', html: 'Up, up <em>and</em> away!' },
                { selector: '#cta', css: 'background-color: rgb(255, 94, 31); font-size: 20px;' },
                { selector: '.lede', text: 'Text alone, which posthog-js never sets' },
            ],
        },
    },
}

/** A draft, which only a preview link shows. */
const DRAFT = {
    name: 'Button copy',
    variants: {
        control: { rollout_percentage: 50, transforms: [] },
        test: { rollout_percentage: 50, transforms: [{ selector: '#cta', html: 'Start free' }] },
    },
}

const PAGE = (origin) => `<!doctype html>
<html>
  <head>
    <title>web experiments</title>
    <script src="/static/array.js"></script>
    <script>
      posthog.init(${JSON.stringify(TOKEN)}, {
        api_host: ${JSON.stringify(`${origin}/posthog`)},
        disable_web_experiments: false,
        autocapture: false,
        capture_pageleave: false,
        disable_surveys: true,
        disable_session_recording: true,
        opt_out_useragent_filter: true,
      })
    </script>
  </head>
  <body>
    <section id="hero">
      <h1>Original headline</h1>
      <p class="lede">Original lede</p>
    </section>
    <button id="cta">Sign up</button>
  </body>
</html>`

/** What the test reads of the page: the elements the experiments change. */
const looked = () =>
    ({
        headline: { html: document.querySelector('#hero h1').innerHTML, text: document.querySelector('#hero h1').textContent },
        lede: { text: document.querySelector('.lede').textContent },
        cta: { text: document.querySelector('#cta').textContent, style: document.querySelector('#cta').getAttribute('style') },
    })

async function main() {
    const { edge, adapters, person, flags, api } = await plovent()
    const store = new flags.MemoryFlagStore()
    const call = async (method, at, body) => {
        const response = await api.handleApi(
            new Request(`https://plovent.example${at}`, {
                method,
                headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
                ...(body ? { body: JSON.stringify(body) } : {}),
            }),
            { ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT },
            { tokens: new api.MemoryTokenStore(), flags: store, now: () => Date.now() }
        )
        const answer = await response.json()
        if (!response.ok) throw new Error(`${method} ${at}: ${response.status} ${JSON.stringify(answer)}`)
        return answer
    }
    const running = await call('POST', '/v0/web_experiments', RUNNING)
    await call('POST', `/v0/web_experiments/${running.id}/launch`)
    // Made after, so newer: listed first.
    await sleep(5)
    const draft = await call('POST', '/v0/web_experiments', DRAFT)
    const listed = await store.list()
    const deployment = {
        web_experiments: listed.webExperiments,
        flags: listed.flags,
    }

    const port = {
        definitions: (now) => flags.definitionsOf(store, PROJECT, now),
        person: async () => null,
        timezone: 'UTC',
        geoip: {},
    }
    const objects = new person.MemoryPersonObjects({ overrides: () => {}, persons: () => {} })
    const deps = {
        tenants: {
            byToken: async (asked) => (asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null),
        },
        people: new person.PersonLayer({ objects: objects.get }),
        sink: new adapters.MemorySink(),
        meter: new adapters.NoopMeter(),
        clock: { now: () => Date.now() },
    }
    let requests = []
    const { server, origin } = await serve({
        pages: { '/': PAGE },
        handle: (request) => edge.handleRequest(request, { deps, flags: () => port, fetchScript }),
        record: (request) => requests.push(request),
    })

    const visitors = []
    const { browser, userAgent } = await launch(puppeteer)
    let chrome = null
    try {
        chrome = await browser.version()
        /** One visitor: a browser of their own, a page, what it showed and every request it made. */
        const visit = async (search) => {
            requests = []
            const context = await browser.createBrowserContext()
            const tab = await context.newPage()
            tab.on('pageerror', (error) => console.error('page error:', error.message))
            await tab.setViewport({ width: 1024, height: 768 })
            await tab.goto(`${origin}/${search}`, { waitUntil: 'load' })
            await tab.waitForFunction(() => window.posthog?.featureFlags?.hasLoadedFlags === true, {
                timeout: 20_000,
            })
            // posthog-js asks for its experiments once its flags are in, and changes the page as they come.
            const until = Date.now() + 10_000
            while (!requests.some((request) => request.path.startsWith('/api/web_experiments'))) {
                if (Date.now() > until) throw new Error('posthog-js never asked for its web experiments')
                await sleep(50)
            }
            await sleep(500)
            const showed = await tab.evaluate(looked)
            const distinctId = await tab.evaluate(() => window.posthog.get_distinct_id())
            // posthog-js sends what it queued every three seconds, and the rest as the page goes.
            await sleep(3500)
            await tab.goto('about:blank')
            await sleep(1000)
            await context.close()
            const visitor = { search, distinct_id: distinctId, showed, requests }
            visitors.push(visitor)
            return visitor
        }
        const variantOf = (visitor) => {
            const answer = visitor.requests.find((request) => request.path.startsWith('/flags'))?.answer.body
            return answer ? JSON.parse(answer).flags?.[running.feature_flag_key]?.variant : undefined
        }
        // Visitors until one is in each variant.
        const seen = new Set()
        for (let i = 0; i < 12 && seen.size < 2; i++) {
            const visitor = await visit('')
            const variant = variantOf(visitor)
            if (variant !== undefined && !seen.has(variant)) {
                seen.add(variant)
            } else {
                visitors.pop()
            }
        }
        if (seen.size < 2) throw new Error(`only ${[...seen]} seen`)
        // A preview link of the draft's test variant, which nothing else shows.
        await visit(`?__experiment_id=${draft.id}&__experiment_variant=test`)
    } finally {
        await browser.close()
        server.close()
    }

    const recording = {
        sdk: { name: 'posthog-js', version: SDK_VERSION },
        chrome,
        user_agent: userAgent,
        recorded_at: Date.now(),
        token: TOKEN,
        project: PROJECT,
        made: { running: RUNNING, draft: DRAFT },
        deployment,
        visitors,
    }
    mkdirSync(path.dirname(OUT), { recursive: true })
    writeFileSync(OUT, `${JSON.stringify(recording, null, 2)}\n`)
    console.log(
        `${visitors.length} visitors, ${visitors.map((v) => v.requests.length).join('+')} requests, ${deps.sink.events.length} events: ${path.relative(process.cwd(), OUT)}`
    )
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
