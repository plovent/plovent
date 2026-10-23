/*
 * Checks @plovent/browser's web context in a real headless Chrome: a
 * page loads with a campaign URL and a search referrer, the client starts, a
 * single-page app navigates with history.pushState, and the tab closes. What
 * reaches the server must be what posthog-js would send — a $pageview with the
 * page, device and campaign context, another on navigation with the previous
 * page's, and a $pageleave on the way out.
 *
 *   node chrome/build.mjs Plovent && node chrome/check-web.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import express from 'express'
import puppeteer from 'puppeteer-core'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BUNDLE = path.join(HERE, '.build', 'plovent-browser.js')
if (!existsSync(BUNDLE)) {
    console.error('No @plovent/browser build. Run `node chrome/build.mjs plovent` first.')
    process.exit(1)
}

const PORT = Number(process.env.PORT || 18580)
const ORIGIN = `http://localhost:${PORT}`
const events = []
const waiters = []

const app = express()
app.use((req, _res, next) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
        req.body = Buffer.concat(chunks)
        next()
    })
})
app.get('/favicon.ico', (_req, res) => res.status(204).end())
app.get('/client.js', (_req, res) => res.type('js').send(readFileSync(BUNDLE, 'utf8')))
app.get(['/start', '/pricing'], (_req, res) =>
    res.type('html').send('<!doctype html><title>Launch</title><script src="/client.js"></script><body>plovent</body>')
)
app.get('/ingest/array/:token/config', (_req, res) => res.json({ supportedCompression: ['gzip', 'gzip-js'] }))
app.post('/ingest/i/v1/analytics/events', (req, res) => {
    const body = /gzip/i.test(req.headers['content-encoding'] || '') ? gunzipSync(req.body) : req.body
    const { batch } = JSON.parse(body.toString('utf8'))
    events.push(...batch)
    for (const waiter of waiters.splice(0)) waiter()
    res.json({ results: Object.fromEntries(batch.map((event) => [event.uuid, { result: 'ok' }])) })
})

const until = async (predicate, what) => {
    const deadline = Date.now() + 10_000
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
        await new Promise((resolve) => {
            waiters.push(resolve)
            setTimeout(resolve, 100)
        })
    }
}
const named = (name) => events.filter((event) => event.event === name)

const server = app.listen(PORT)
const executablePath = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].find((candidate) => candidate && existsSync(candidate))
const browser = await puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
try {
    const page = await browser.newPage()
    page.on('pageerror', (error) => console.error('page error:', error.message))
    await page.goto(`${ORIGIN}/start?utm_source=newsletter&utm_campaign=launch`, {
        referer: 'https://www.google.com/search?q=plovent',
        // Or Chrome sends no referrer at all from https to http.
        referrerPolicy: 'unsafeUrl',
        waitUntil: 'load',
    })
    await page.evaluate(async (apiHost) => {
        window.posthog = await window.BrowserClient.createPostHog({
            projectToken: 'phc_check',
            apiHost,
            // Headless Chrome says so in its user agent, and is a bot to the client.
            disableBotDetection: true,
            analytics: { flushAt: 1, flushInterval: 0 },
        })
    }, `${ORIGIN}/ingest`)
    await until(() => named('$pageview').length >= 1, 'the first $pageview')

    const [first] = named('$pageview')
    const userAgent = await page.evaluate(() => navigator.userAgent)
    assert.equal(first.properties.$current_url, `${ORIGIN}/start?utm_source=newsletter&utm_campaign=launch`)
    assert.equal(first.properties.$host, `localhost:${PORT}`)
    assert.equal(first.properties.$pathname, '/start')
    assert.equal(first.properties.title, 'Launch')
    assert.equal(first.properties.$pageview_id, first.uuid)
    assert.equal(first.properties.$raw_user_agent, userAgent)
    assert.equal(first.properties.$browser, 'Chrome')
    assert.equal(typeof first.properties.$browser_version, 'number')
    assert.ok(first.properties.$os, '$os')
    assert.equal(first.properties.$device_type, 'Desktop')
    for (const key of ['$screen_height', '$screen_width', '$viewport_height', '$viewport_width', '$timezone_offset']) {
        assert.equal(typeof first.properties[key], 'number', key)
    }
    assert.equal(first.properties.$referrer, 'https://www.google.com/search?q=plovent')
    assert.equal(first.properties.$referring_domain, 'www.google.com')
    assert.equal(first.properties.$search_engine, 'google')
    assert.equal(first.properties.ph_keyword, 'plovent')
    assert.equal(first.properties.utm_source, 'newsletter')
    assert.equal(first.properties.utm_campaign, 'launch')
    assert.equal(first.properties.$session_entry_pathname, '/start')
    assert.equal(first.options.process_person_profile, false, 'an anonymous visitor creates no person')
    assert.equal(first.session_id && first.window_id ? 'ok' : 'missing', 'ok')

    await page.evaluate(() => history.pushState({}, '', '/pricing'))
    await until(() => named('$pageview').length >= 2, 'the $pageview on pushState')
    const second = named('$pageview')[1]
    assert.equal(second.properties.navigation_type, 'pushState')
    assert.equal(second.properties.$current_url, `${ORIGIN}/pricing`)
    assert.equal(second.properties.$pathname, '/pricing')
    assert.equal(second.properties.$prev_pageview_id, first.uuid)
    assert.equal(second.properties.$prev_pageview_pathname, '/start')
    assert.equal(typeof second.properties.$prev_pageview_duration, 'number')
    // The campaign stays with the tab, as posthog-js keeps it.
    assert.equal(second.properties.utm_source, 'newsletter')

    await page.close({ runBeforeUnload: true })
    await until(() => named('$pageleave').length >= 1, 'the $pageleave')
    const [leave] = named('$pageleave')
    assert.equal(leave.properties.$prev_pageview_id, second.uuid)
    assert.equal(leave.properties.$prev_pageview_pathname, '/pricing')

    console.log(`OK: ${events.map((event) => event.event).join(', ')}`)
    console.log(JSON.stringify(first.properties, null, 2))
} finally {
    await browser.close()
    server.close()
}
