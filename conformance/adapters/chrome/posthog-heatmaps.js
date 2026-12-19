/*
 * posthog-js recording heatmaps in a real Chrome (API.md §5.17): a page
 * clicked at known places, on an element that scrolls with it and one fixed
 * to the viewport, rage clicked, rested on, scrolled and left for a second
 * page, which is scrolled and left in turn by the History API, and every
 * request posthog-js made kept with its bytes as sent, for
 * conformance/heatmaps.test.ts to replay through Plovent.
 *
 *   node chrome/posthog-heatmaps.js
 *
 * writes ../heatmaps/posthog-js@<version>.json. Part of Plovent (Apache-2.0).
 *
 * Plovent answers everything (memory-deployment.js): its project has opted
 * into heatmaps (`HEATMAPS_OPT_IN`) and its deployment keeps them (the
 * `heatmaps` stream, here in memory), so its remote config turns posthog-js's
 * heatmaps on, as it does for a site. Autocapture is off, so what posthog-js
 * sends of a click is its heatmap's point alone; page views are captured on
 * each change of the History API, as `capture_pageview: 'history_change'`
 * says, and page leaves with them.
 *
 * What the page is made to do is kept beside the requests (`did`): each
 * click's and rest's place in the viewport, the page's scroll then, and
 * whether its element is fixed, from which the test works out the points
 * posthog-js should have sent, as its `Heatmaps._getProperties` works them
 * out; and how far each page was scrolled.
 */

const { mkdirSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const puppeteer = require('puppeteer-core')
const { SDK_VERSION, fetchScript, launch, plovent, serve, sleep } = require('./memory-deployment')

const TOKEN = 'phc_heatmapsconformance'
const PROJECT = 'p1'
const OUT = path.resolve(__dirname, '../../heatmaps', `posthog-js@${SDK_VERSION}.json`)
const VIEWPORT = { width: 1024, height: 768 }

const page = (title, body) => (origin) => `<!doctype html>
<html>
  <head>
    <title>${title}</title>
    <style>
      body { margin: 0; height: 3000px; font: 16px sans-serif; }
      #bar { position: fixed; top: 0; left: 0; right: 0; height: 48px; background: #eee; }
      button, a { position: absolute; width: 128px; height: 32px; margin: 0; padding: 0; border: 0; }
    </style>
    <script src="/static/array.js"></script>
    <script>
      posthog.init(${JSON.stringify(TOKEN)}, {
        api_host: ${JSON.stringify(`${origin}/posthog`)},
        autocapture: false,
        capture_pageview: 'history_change',
        disable_surveys: true,
        disable_session_recording: true,
        opt_out_useragent_filter: true,
      })
    </script>
  </head>
  <body>
    <div id="bar"><button id="menu" style="left: 16px; top: 8px">Menu</button></div>
    ${body}
  </body>
</html>`

const PAGES = {
    '/': page(
        'first',
        `<button id="cta" style="left: 96px; top: 304px">Sign up</button>
    <button id="rage" style="left: 640px; top: 1184px">Nothing</button>
    <a id="next" href="/second" style="left: 96px; top: 1904px">Next</a>`
    ),
    '/second': page('second', `<button id="more" style="left: 320px; top: 704px">More</button>`),
}

async function main() {
    const { edge, adapters, person } = await plovent()
    const requests = []
    const objects = new person.MemoryPersonObjects({ overrides: () => {}, persons: () => {} })
    const deps = {
        tenants: {
            byToken: async (asked) =>
                asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null, heatmaps_opt_in: true } : null,
        },
        people: new person.PersonLayer({ objects: objects.get }),
        sink: new adapters.MemorySink(),
        heatmaps: new adapters.MemoryHeatmapSink(),
        meter: new adapters.NoopMeter(),
        clock: { now: () => Date.now() },
    }
    const { server, origin } = await serve({
        pages: PAGES,
        handle: (request) => edge.handleRequest(request, { deps, fetchScript }),
        record: (request) => requests.push(request),
    })

    const did = { viewport: VIEWPORT, pages: [], clicks: [], rests: [], scrolled: {} }
    const { browser, userAgent } = await launch(puppeteer)
    let chrome = null
    try {
        chrome = await browser.version()
        const tab = await browser.newPage()
        await tab.setViewport(VIEWPORT)
        tab.on('pageerror', (error) => console.error('page error:', error.message))

        const scroll = () => tab.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))
        const scrollTo = async (y) => {
            await tab.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y)
            await sleep(300)
            const at = await scroll()
            if (at.y !== y) throw new Error(`scrolled to ${at.y}, not ${y}`)
        }
        /** A click at a place in the viewport, kept with the page's scroll and whether its element is fixed. */
        const click = async (selector, clientX, clientY, fixed, times = 1) => {
            const pathname = new URL(tab.url()).pathname
            const at = await scroll()
            for (let i = 0; i < times; i++) {
                await tab.mouse.click(clientX, clientY)
                if (i < times - 1) await sleep(100)
            }
            did.clicks.push({ page: pathname, selector, clientX, clientY, scrollX: at.x, scrollY: at.y, fixed, times })
        }
        /** The pointer moved to a place and left there, past posthog-js's half second. */
        const rest = async (clientX, clientY) => {
            const pathname = new URL(tab.url()).pathname
            const at = await scroll()
            await tab.mouse.move(clientX, clientY, { steps: 5 })
            await sleep(800)
            did.rests.push({ page: pathname, clientX, clientY, scrollX: at.x, scrollY: at.y })
        }
        const heatmapsOn = () =>
            tab.waitForFunction(() => window.posthog?.heatmaps?.isEnabled === true, { timeout: 20_000 })

        // The first page: remote config turns heatmaps on.
        await tab.goto(`${origin}/`, { waitUntil: 'load' })
        did.pages.push('/')
        await heatmapsOn()
        await sleep(500)
        // A button that scrolls with the page, unscrolled.
        await click('#cta', 160, 320, false)
        await rest(512, 400)
        // Scrolled: a button in the fixed bar, whose point is the viewport's,
        // and one that scrolls, clicked three times as a rage.
        await scrollTo(800)
        await click('#menu', 80, 24, true)
        await click('#rage', 704, 400, false, 3)
        await rest(300, 500)
        // posthog-js flushes its points every five seconds.
        await sleep(6000)
        // The deepest it goes, then left by a link: the page leave carries the
        // page's scroll, and what points are left go as the page unloads.
        await scrollTo(1500)
        await scrollTo(1400)
        did.scrolled['/'] = 1500
        await Promise.all([
            tab.waitForNavigation({ waitUntil: 'load' }),
            click('#next', 160, 1904 + 16 - 1400, false),
        ])

        // The second page, then a third by the History API: the page view
        // carries the second's scroll.
        did.pages.push('/second')
        await heatmapsOn()
        await sleep(500)
        await scrollTo(600)
        await click('#more', 384, 720 - 600, false)
        did.scrolled['/second'] = 600
        await sleep(300)
        await tab.evaluate(() => history.pushState({}, '', '/second/next'))
        did.pages.push('/second/next')
        await sleep(6000)
        // Left for another site: its page leave, and what points are left.
        await tab.goto('about:blank')
        await sleep(1500)
        await tab.close()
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
        did,
        requests,
    }
    if (!requests.some((request) => request.body)) throw new Error('posthog-js sent nothing')
    mkdirSync(path.dirname(OUT), { recursive: true })
    writeFileSync(OUT, `${JSON.stringify(recording, null, 2)}\n`)
    console.log(
        `${requests.length} requests, ${deps.heatmaps.rows.length} points kept, ${deps.sink.events.length} events: ${path.relative(process.cwd(), OUT)}`
    )
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
