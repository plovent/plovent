/*
 * A site on Workers with Plovent, in real browsers: the browser side of
 * `@plovent/worker`.
 *
 *   (cd ../../packages/browser && node scripts/build.mjs)
 *   node chrome/plovent-site.js
 *
 * One Worker runs under `wrangler dev` (plovent-site/worker.ts): the site's
 * page served through `@plovent/worker`'s `handle`, and Plovent's router at
 * `/posthog`. The page runs the one-script build, `plovent-browser.min.js`,
 * with `identityCookie()`, `tracingHeaders({ traceparent: true })` and
 * `flags()`, each loaded from beside it. A forward proxy in this process
 * gives the Worker two subdomains, `www.plovent.test` and `shop.plovent.test`,
 * so the cookie's domain is a real one.
 *
 * Each browser makes a first visit to www: the client keeps the visitor in
 * its identity cookie, and its requests to the page's own host carry the
 * tracing headers (fetch and XHR), while one to another origin carries none
 * and so needs no preflight. Then it opens shop: the cookie goes with the
 * request, the site's server asks Plovent for the visitor's flags and writes
 * them into the page, and the client starts as the same visitor with them.
 * Opting out removes the cookie, and the next page is a first visit's again;
 * a page with storage off sets none. Each page's Ray ID is read from its
 * navigation timing's `Server-Timing`.
 *
 * Then consent, with the real client asking every visitor first
 * (`?consent=required`) and `<plovent-consent>` loaded from beside the
 * script: before an answer, the banner shows, nothing is kept on the device
 * and events go cookieless; the visitor clicks Accept, or in another context
 * Reject, and the answer's cookie (`__ph_opt_in_out_<token>`, its attributes
 * and lifetime), the identity cookie and the events after it are read back,
 * and the next page does not ask again. Prints a JSON summary per browser.
 *
 * Two things of this set-up's own: Firefox gives `Server-Timing` to secure
 * contexts only, so it reads no Ray ID on these plain-http `.test` pages;
 * and Playwright's WebKit, sent through the proxy, drops what a page sends
 * as it unloads, so its events lack a left page's `$pageleave`, which
 * plovent-clicks.js checks without a proxy.
 *
 * The browsers are browsers.js's: Chrome, release Firefox and Playwright's
 * WebKit by default, BROWSERS to pick. Headless browsers name themselves in
 * their user agent, so the page turns bot detection off. Part of Plovent
 * (Apache-2.0).
 */

const { spawn } = require('node:child_process')
const http = require('node:http')
const path = require('node:path')
const { inEachBrowser } = require('./browsers.js')

const ROOT = path.resolve(__dirname, '../../..')
const TOKEN = 'phc_plovent_real_browsers'
// the identity cookie's name: `plovent_` and the token, as `identityCookieName` makes it
const COOKIE = `plovent_${TOKEN}`
// the answer's cookie, and where the client keeps the visitor
const CONSENT_COOKIE = `__ph_opt_in_out_${TOKEN}`
const STATE_KEY = `ph_${TOKEN}_posthog_browser_v2`
const DOMAIN = 'plovent.test'
const SITE_PORT = 8795
const PROXY_PORT = 8796
const SITE = `http://127.0.0.1:${SITE_PORT}`
const at = (subdomain, query = '') => `http://${subdomain}.${DOMAIN}:${SITE_PORT}/${query}`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function untilSite() {
    for (let i = 0; i < 120; i++) {
        try {
            if ((await fetch(`${SITE}/__seen`)).ok) return
        } catch {
            // not up yet
        }
        await sleep(500)
    }
    throw new Error('wrangler dev did not start')
}

const read = async (route) => (await fetch(`${SITE}${route}`)).json()

/** A forward proxy that sends every host's requests to this machine, at the port asked for. */
function hostsProxy() {
    return http.createServer((request, response) => {
        const target = new URL(request.url)
        const upstream = http.request(
            {
                host: '127.0.0.1',
                port: target.port || 80,
                method: request.method,
                path: `${target.pathname}${target.search}`,
                headers: request.headers,
            },
            (answer) => {
                response.writeHead(answer.statusCode ?? 502, answer.rawHeaders)
                answer.pipe(response)
            }
        )
        upstream.on('error', () => response.destroy())
        request.pipe(upstream)
    })
}

/** Until `predicate` holds in the page, or two seconds and a half have passed. */
async function until(page, predicate) {
    for (let i = 0; i < 50; i++) {
        if (await page.evaluate(predicate).catch(() => false)) return true
        await sleep(50)
    }
    return false
}

/** What a page started as: its visitor, its bootstrap and flag, and its Ray ID. */
const started = (page) =>
    page.evaluate(() => {
        const flags = window.client.getExtension('featureFlags')
        return {
            distinctId: window.client.distinctId,
            bootstrapped: window.bootstrapped && {
                distinctId: window.bootstrapped.distinctId,
                flag: window.bootstrapped.response?.flags?.['new-checkout']?.value ?? null,
            },
            flag: flags?.getFeatureFlagValue('new-checkout', { sendEvent: false }) ?? null,
            rayFromServerTiming:
                performance
                    .getEntriesByType('navigation')[0]
                    ?.serverTiming?.find((entry) => entry.name === 'cf-ray')?.description ?? null,
        }
    })

/** Whether the page's `<plovent-consent>` shows. */
const bannerShown = () => {
    const banner = document.querySelector('plovent-consent')?.shadowRoot?.querySelector('.banner')
    return !!banner && !banner.hidden && banner.getBoundingClientRect().width > 0
}

/** What the visitor's consent keeps on their device, as the client and the browser's cookie jar say. */
async function kept(page, cookies) {
    const jar = await cookies()
    const answer = jar.find((cookie) => cookie.name === CONSENT_COOKIE)
    return {
        consent: await page.evaluate(() => {
            const { choice, mode, ask } = window.client.getConsent()
            return { choice, mode, ask }
        }),
        bannerShown: await page.evaluate(bannerShown),
        answerCookie: answer
            ? {
                  value: answer.value,
                  domain: answer.domain,
                  sameSite: answer.sameSite,
                  secure: answer.secure,
                  daysToExpiry: Math.round((answer.expires * 1000 - Date.now()) / 86_400_000),
              }
            : null,
        identityCookie: jar.some((cookie) => cookie.name === COOKIE),
        stateKept: await page.evaluate((key) => localStorage.getItem(key) !== null, STATE_KEY),
    }
}

/** A visitor asked first, who answers the banner with a click, and the next page they open. */
async function consented(name, open, answer) {
    const result = {}
    const { page, close, cookies } = await open()
    // this visitor's pages, told from every other's by their URL
    const url = at('www', `?consent=required&visitor=${name}-${answer}`)
    try {
        await page.goto(url)
        await page.evaluate(() => window.ready)
        await until(page, bannerShown)
        result.before = await kept(page, cookies)
        // the visitor's own click, where the button is
        const point = await page.evaluate((part) => {
            const rect = document.querySelector('plovent-consent').shadowRoot.querySelector(`[part~="${part}"]`).getBoundingClientRect()
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
        }, answer)
        await page.mouse.click(point.x, point.y)
        await sleep(800)
        result.after = await kept(page, cookies)
        await page.evaluate(() => window.client.capture('after_answering'))
        await page.evaluate(() => window.client.flush())
        // the next page, which does not ask again
        await page.goto(url)
        await page.evaluate(() => window.ready)
        await sleep(500)
        result.nextPage = await kept(page, cookies)
        await page.evaluate(() => window.client.flush())
    } finally {
        await close()
    }
    await sleep(1000)
    // in the order each was captured: cookieless, or as the visitor
    result.events = (await read('/__events'))
        .filter((event) => event.url === url)
        .sort((a, b) => a.timestamp - b.timestamp)
        .map(({ event, properties }) => `${event}${properties.$cookieless_mode === true ? ' (cookieless)' : ''}`)
    return result
}

/** One browser through the site, behind a driver both puppeteer and Playwright fit. */
async function check(name, open) {
    const seenBefore = (await read('/__seen')).length
    const askedBefore = (await read('/__asked')).length
    const { page, close, cookies, userAgent } = await open()
    const consoleLines = []
    page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`))
    page.on('pageerror', (error) => consoleLines.push(`pageerror: ${error}`))
    const result = { browser: name, userAgent }
    try {
        // A first visit, to www.
        await page.goto(at('www'))
        await page.evaluate(() => window.ready)
        result.extensionsLoaded = await until(
            page,
            () =>
                window.client.getExtension('identityCookie')?.read() !== undefined &&
                window.client.getExtension('tracingHeaders')?.hosts.length > 0
        )
        const first = await started(page)
        result.firstVisit = {
            ...first,
            ...(await page.evaluate(async (port) => {
                const echo = async (url) => (await fetch(url)).json()
                const xhr = (url) =>
                    new Promise((resolve, reject) => {
                        const request = new XMLHttpRequest()
                        request.open('GET', url)
                        request.onload = () => resolve(JSON.parse(request.responseText))
                        request.onerror = () => reject(new Error('XHR failed'))
                        request.send()
                    })
                let otherOrigin
                try {
                    otherOrigin = await echo(`http://127.0.0.1:${port}/__echo`)
                } catch (error) {
                    otherOrigin = { failed: String(error) }
                }
                return {
                    cookieRead: window.client.getExtension('identityCookie').read(),
                    documentCookies: document.cookie.split('; ').map((pair) => pair.split('=')[0]),
                    sameOriginFetch: await echo('/__echo'),
                    sameOriginXhr: await xhr('/__echo'),
                    otherOrigin,
                }
            }, SITE_PORT)),
        }
        const identity = (await cookies()).find((cookie) => cookie.name === COOKIE)
        result.identityCookie = identity && {
            domain: identity.domain,
            path: identity.path,
            sameSite: identity.sameSite,
            secure: identity.secure,
            httpOnly: identity.httpOnly,
            daysToExpiry: Math.round((identity.expires * 1000 - Date.now()) / 86_400_000),
            bytes: identity.name.length + 1 + identity.value.length,
        }
        result.probeCookiesLeft = (await cookies()).filter((cookie) => cookie.name.startsWith('dmn_chk_')).length

        // The next page, on shop: the cookie goes with the request.
        const seenBeforeShop = (await read('/__seen')).length
        await page.goto(at('shop'))
        await page.evaluate(() => window.ready)
        await until(page, () => window.client.getExtension('featureFlags')?.hasLoadedFlags === true)
        result.otherSubdomain = await started(page)
        // whatever the page asks for once it has started
        await sleep(1000)
        const onShop = (await read('/__seen')).slice(seenBeforeShop)
        result.otherSubdomain.pageAskedFlags = onShop.filter(({ path }) => path === '/posthog/flags/').length
        result.serverAskedFlagsFor = (await read('/__asked')).slice(askedBefore).map(({ distinctId }) => distinctId)

        // Opting out removes the cookie; the next page is a first visit's.
        await page.evaluate(() => window.client.optOut())
        await sleep(300)
        result.afterOptOut = {
            cookieLeft: (await cookies()).some((cookie) => cookie.name === COOKIE),
        }
        await page.goto(at('shop'))
        await page.evaluate(() => window.ready)
        await sleep(500)
        // the server writes every page a bootstrap, its consent among it; a first visit's names no one
        result.afterOptOut.nextPageServerKnewVisitor = await page.evaluate(() => window.bootstrapped?.distinctId ?? null)
        result.afterOptOut.cookieLeftAfterNextPage = (await cookies()).some((cookie) => cookie.name === COOKIE)

        const seen = (await read('/__seen')).slice(seenBefore)
        const ingestion = seen.filter(({ path }) => path.startsWith('/posthog/'))
        result.ingestion = {
            requests: ingestion.length,
            withTracingHeaders: ingestion.filter(({ tracing }) => tracing !== null).length,
            preflights: ingestion.filter(({ method }) => method === 'OPTIONS').length,
        }
        result.preflightsToOtherOrigin = seen.filter(
            ({ method, path }) => method === 'OPTIONS' && path === '/__echo'
        ).length
    } finally {
        await close()
    }

    // Storage off: a browser that has not been here, and keeps nothing.
    const fresh = await open()
    try {
        await fresh.page.goto(at('www', '?storage=off'))
        await fresh.page.evaluate(() => window.ready)
        // long enough for the cookie's module to load, and the client's first events
        await sleep(1500)
        result.storageOff = { cookieSet: (await fresh.cookies()).some((cookie) => cookie.name === COOKIE) }
    } finally {
        await fresh.close()
    }

    // Consent asked first, answered each way, each in a browser that has not been here.
    result.consent = { accepted: await consented(name, open, 'accept'), rejected: await consented(name, open, 'reject') }
    result.pageConsole = consoleLines.filter((line) => !line.startsWith('debug')).slice(0, 20)
    return result
}

async function main() {
    const proxy = hostsProxy().listen(PROXY_PORT, '127.0.0.1')
    const wrangler = spawn(
        path.join(ROOT, 'node_modules/.bin/wrangler'),
        ['dev', '--config', path.join(__dirname, 'plovent-site/wrangler.jsonc'), '--ip', '127.0.0.1', '--port', String(SITE_PORT)],
        { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } }
    )
    let results
    try {
        await untilSite()
        // every browser through the proxy, plain http not tried as https first
        results = await inEachBrowser(check, { proxy: PROXY_PORT })
    } finally {
        wrangler.kill('SIGINT')
        proxy.close()
    }
    console.log(JSON.stringify(results, null, 2))
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
