/*
 * A live site running Plovent, visited once in each browser: what its page
 * keeps on the visitor's device, and who set it. Visits only: nothing is
 * clicked, no banner answered, no form sent.
 *
 *   node chrome/plovent-live.js https://plovent-site.example.workers.dev [more sites…]
 *
 * Each URL is tagged `?qa=browsers`, so its visit is told from a visitor's.
 * For each page: the cookies its server set on the document's response
 * (`Set-Cookie`, names and attributes), the cookies the browser holds after,
 * with their lifetime and whether a script could have written them, the
 * names of what the page keeps in localStorage and sessionStorage, the
 * visitor's consent as the page's client (`window.__plovent`, from
 * `@plovent/vite` or `@plovent/astro`) sees it, which hosts it sent to, and
 * any error it logged. No cookie or storage value is printed.
 *
 * Why it matters for Safari: WebKit's Intelligent Tracking Prevention caps a
 * cookie written by script (`document.cookie`) at seven days, where one the
 * site's own server sets, from the site's own address, keeps the lifetime it
 * was given. The browsers are browsers.js's, BROWSERS to pick. Part of
 * Plovent (Apache-2.0).
 */

const { inEachBrowser, sleep } = require('./browsers.js')

const sites = process.argv.slice(2)
if (sites.length === 0) {
    console.error('Name the sites to visit: node chrome/plovent-live.js https://example.com …')
    process.exit(1)
}

const tagged = (site) => {
    const url = new URL(site)
    url.searchParams.set('qa', 'browsers')
    return url.toString()
}

/** A `Set-Cookie` line's name and attributes, its value left out. */
function setCookie(line) {
    const [pair, ...attributes] = line.split(';').map((part) => part.trim())
    const name = pair.split('=')[0]
    const named = Object.fromEntries(
        attributes.map((attribute) => {
            const [key, ...value] = attribute.split('=')
            return [key.toLowerCase(), value.join('=') || true]
        })
    )
    return {
        name,
        domain: named.domain ?? null,
        path: named.path ?? null,
        maxAge: named['max-age'] ?? null,
        expires: named.expires ?? null,
        sameSite: named.samesite ?? null,
        secure: named.secure === true,
        httpOnly: named.httponly === true,
    }
}

async function visit(open, site) {
    const { page, close, cookies, userAgent } = await open({ viewport: { width: 1280, height: 800 } })
    const errors = []
    const hosts = new Set()
    let documentCookies = []
    page.on('pageerror', (error) => errors.push(String(error).split('\n')[0]))
    page.on('console', (message) => message.type() === 'error' && errors.push(message.text().slice(0, 200)))
    page.on('request', (request) => hosts.add(new URL(request.url()).host))
    page.on('response', (response) => {
        if (response.url() !== tagged(site)) return
        const headers = response.headers()
        // one header, its cookies joined by newlines where the driver joins them
        const lines = String(headers['set-cookie'] ?? '').split('\n').filter(Boolean)
        documentCookies = lines.map(setCookie)
    })
    try {
        await page.goto(tagged(site), { waitUntil: 'load' })
        // the client starts, and its extensions load, as the page settles
        await sleep(4000)
        const kept = await page.evaluate(async () => {
            const names = (storage) => {
                try {
                    return Object.keys(storage).sort()
                } catch {
                    return null
                }
            }
            let consent = null
            try {
                const client = await Promise.race([window.__plovent, new Promise((resolve) => setTimeout(resolve, 2000))])
                const status = client?.getConsent?.()
                if (status) consent = { choice: status.choice, mode: status.mode, ask: status.ask, required: status.required, country: status.country }
            } catch {
                consent = 'unreadable'
            }
            const banner = document.querySelector('plovent-consent')?.shadowRoot?.querySelector('.banner')
            return {
                localStorage: names(localStorage),
                sessionStorage: names(sessionStorage),
                scriptCookies: document.cookie ? document.cookie.split('; ').map((pair) => pair.split('=')[0]).sort() : [],
                consent,
                bannerShown: !!banner && !banner.hidden,
            }
        })
        const jar = (await cookies()).map((cookie) => ({
            name: cookie.name,
            domain: cookie.domain,
            sameSite: cookie.sameSite ?? null,
            secure: cookie.secure,
            httpOnly: cookie.httpOnly,
            daysToExpiry: cookie.expires > 0 ? Math.round((cookie.expires * 1000 - Date.now()) / 86_400_000) : 'session',
            setByServer: documentCookies.some((set) => set.name === cookie.name),
        }))
        return {
            site,
            userAgent,
            setCookieOnDocument: documentCookies,
            cookies: jar,
            ...kept,
            hosts: [...hosts].sort(),
            errors: errors.slice(0, 10),
        }
    } finally {
        await close()
    }
}

async function main() {
    const results = await inEachBrowser(async (name, open) => {
        const visits = []
        for (const site of sites) visits.push(await visit(open, site))
        return { browser: name, visits }
    })
    console.log(JSON.stringify(results, null, 2))
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
