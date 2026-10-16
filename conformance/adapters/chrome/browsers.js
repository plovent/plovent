/*
 * The browsers the real-browser checks run in (plovent-site.js,
 * plovent-replay.js, plovent-clicks.js, plovent-errors.js,
 * plovent-consent.js and plovent-live.js), each behind the one page driver
 * the checks are written against: puppeteer's page or Playwright's, which
 * fit the same calls.
 *
 * - chrome: Chrome at CHROME_PATH, or the usual macOS and Linux locations,
 *   headless, driven with puppeteer-core over CDP.
 * - firefox: release Firefox at FIREFOX_PATH, or the usual macOS and Linux
 *   locations, headless, driven with puppeteer-core over WebDriver BiDi,
 *   with a profile of its own that changes no privacy default. On macOS it
 *   is started through LaunchServices (`open`) rather than as a child of
 *   this process: started from an agent's shell, its main thread spins at
 *   startup and never opens the BiDi port. Where no release Firefox is
 *   installed, Playwright's Firefox stands in, a Gecko build of its own.
 * - webkit: Playwright's WebKit.
 * - chromium: Playwright's Chromium, where asked for.
 *
 * BROWSERS picks which, in order (default `chrome,firefox,webkit`).
 * Playwright is PLAYWRIGHT_CORE's playwright-core, else apps/site's
 * playwright, and runs only the browsers its cache already holds: nothing
 * is downloaded. Part of plovent (Apache-2.0).
 */

const { execFileSync, spawn } = require('node:child_process')
const { existsSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const puppeteer = require('puppeteer-core')

const ROOT = path.resolve(__dirname, '../../..')
const DEFAULT_BROWSERS = ['chrome', 'firefox', 'webkit']

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const firstThatExists = (candidates) => candidates.find((candidate) => candidate && existsSync(candidate))

function chromePath() {
    const found = firstThatExists([
        process.env.CHROME_PATH,
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
    ])
    if (!found) throw new Error('Chrome not found; set CHROME_PATH')
    return found
}

const firefoxPath = () =>
    firstThatExists([
        process.env.FIREFOX_PATH,
        '/Applications/Firefox.app/Contents/MacOS/firefox',
        '/usr/bin/firefox',
        '/usr/lib/firefox/firefox',
    ])

/** Playwright, where there is one to drive its browsers with: PLAYWRIGHT_CORE's, else apps/site's. */
function playwrightCore() {
    try {
        if (process.env.PLAYWRIGHT_CORE) return require(process.env.PLAYWRIGHT_CORE)
        return require(require.resolve('playwright', { paths: [path.join(ROOT, 'apps/site')] }))
    } catch {
        return undefined
    }
}

/** The browsers asked for, in order. */
const browserNames = () =>
    (process.env.BROWSERS ? process.env.BROWSERS.split(',') : DEFAULT_BROWSERS).map((name) => name.trim()).filter(Boolean)

async function freePort() {
    const server = net.createServer()
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    await new Promise((resolve) => server.close(resolve))
    return port
}

/**
 * Media features for puppeteer's Chrome, from the options a context is opened
 * with. Set over CDP itself: puppeteer's `emulateMediaFeatures` refuses
 * `forced-colors`, which Chrome emulates as it renders, system colours and all.
 */
const mediaFeatures = ({ colorScheme, forcedColors, reducedMotion }) =>
    [
        colorScheme && { name: 'prefers-color-scheme', value: colorScheme },
        forcedColors && { name: 'forced-colors', value: forcedColors },
        reducedMotion && { name: 'prefers-reduced-motion', value: reducedMotion },
    ].filter(Boolean)

/** puppeteer's viewport, from `{ width, height, deviceScaleFactor }`. */
const puppeteerViewport = ({ width, height, deviceScaleFactor }) => ({ width, height, deviceScaleFactor: deviceScaleFactor ?? 1 })

/**
 * Headless Chrome, driven with puppeteer-core. `proxy` sends every request
 * through a forward proxy on this machine at that port; plain http is not
 * tried as https first, as `wrangler dev` serves it.
 */
async function launchChrome({ proxy } = {}) {
    const browser = await puppeteer.launch({
        executablePath: chromePath(),
        headless: true,
        args: [
            '--no-sandbox',
            ...(proxy ? [`--proxy-server=http://127.0.0.1:${proxy}`] : []),
            '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable',
        ],
    })
    const userAgent = await browser.userAgent()
    return {
        name: 'chrome',
        version: await browser.version(),
        open: async (options = {}) => {
            const context = await browser.createBrowserContext()
            const page = await context.newPage()
            if (options.viewport) await page.setViewport(puppeteerViewport(options.viewport))
            const features = mediaFeatures(options)
            if (features.length > 0) await (await page.createCDPSession()).send('Emulation.setEmulatedMedia', { features })
            return { page, driver: 'puppeteer', close: () => context.close(), cookies: () => context.cookies(), userAgent }
        },
        close: () => browser.close(),
    }
}

/**
 * Release Firefox's preferences for a check: only what lets it run
 * unattended, and plain http not tried as https first. Its privacy defaults,
 * Total Cookie Protection and Enhanced Tracking Protection among them, are
 * left as a visitor's Firefox has them.
 */
const FIREFOX_PREFS = {
    'app.update.disabledForTesting': true,
    'browser.aboutwelcome.enabled': false,
    'browser.shell.checkDefaultBrowser': false,
    'browser.startup.homepage_override.mstone': 'ignore',
    'datareporting.policy.dataSubmissionPolicyBypassNotification': true,
    'dom.security.https_first': false,
    'dom.security.https_first_pbm': false,
    'dom.security.https_first_schemeless': false,
    'startup.homepage_welcome_url': 'about:blank',
    'startup.homepage_welcome_url.additional': '',
}

/** Firefox's preferences for the options it is launched with: a proxy, a colour scheme, forced colours. */
function firefoxPrefs({ proxy, colorScheme, forcedColors }) {
    const prefs = { ...FIREFOX_PREFS }
    if (proxy) {
        Object.assign(prefs, {
            'network.proxy.type': 1,
            'network.proxy.http': '127.0.0.1',
            'network.proxy.http_port': proxy,
            'network.proxy.no_proxies_on': '',
        })
    }
    // 0 dark, 1 light: what pages are told whatever the system's appearance
    if (colorScheme) prefs['layout.css.prefers-color-scheme.content-override'] = colorScheme === 'dark' ? 0 : 1
    // Firefox's own forced colours, "override the colours specified by the page: always"
    if (forcedColors === 'active') prefs['browser.display.document_color_use'] = 2
    return prefs
}

/** Waits for Firefox's WebDriver BiDi port and connects to it. */
async function connectBiDi(port, isAlive) {
    for (let i = 0; i < 120; i++) {
        try {
            return await puppeteer.connect({ browserWSEndpoint: `ws://127.0.0.1:${port}/session`, protocol: 'webDriverBiDi' })
        } catch {
            if (!isAlive()) break
            await sleep(500)
        }
    }
    throw new Error(`Firefox did not open its WebDriver BiDi port ${port}`)
}

/**
 * Release Firefox, headless, driven with puppeteer-core over WebDriver BiDi.
 * Its colour scheme and forced colours are preferences, so they are set as
 * it launches (`colorScheme`, `forcedColors`), not per context.
 */
async function launchFirefox(options = {}) {
    const executable = firefoxPath()
    if (!executable) return launchPlaywright('firefox', options)
    const profile = mkdtempSync(path.join(os.tmpdir(), 'plovent-firefox-'))
    const prefs = firefoxPrefs(options)
    writeFileSync(
        path.join(profile, 'user.js'),
        Object.entries(prefs)
            .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`)
            .join('\n')
    )
    const port = await freePort()
    const args = ['--headless', '--no-remote', '--remote-debugging-port', String(port), '--profile', profile, 'about:blank']
    let child
    if (process.platform === 'darwin') {
        // the app bundle, `…/Firefox.app`, three levels above its executable
        execFileSync('open', ['-n', '-g', '-a', path.resolve(executable, '../../..'), '--args', ...args])
    } else {
        child = spawn(executable, args, { stdio: 'ignore' })
    }
    const removeProfile = () => {
        // whatever of this Firefox is left, found by its profile, which is no one else's
        try {
            execFileSync('pkill', ['-f', profile])
        } catch {
            // none left
        }
        rmSync(profile, { recursive: true, force: true })
    }
    let browser
    try {
        browser = await connectBiDi(port, () => !child || child.exitCode === null)
    } catch (error) {
        removeProfile()
        throw error
    }
    return {
        name: 'firefox',
        version: await browser.version(),
        open: async (contextOptions = {}) => {
            const context = await browser.createBrowserContext()
            const page = await context.newPage()
            if (contextOptions.viewport) await page.setViewport(puppeteerViewport(contextOptions.viewport))
            return {
                page,
                driver: 'puppeteer',
                close: () => context.close(),
                cookies: () => context.cookies(),
                userAgent: await page.evaluate(() => navigator.userAgent),
            }
        },
        close: async () => {
            await browser.close().catch(() => {})
            // Firefox writes its profile as it quits
            await sleep(500)
            removeProfile()
        },
    }
}

/** Playwright's own build of `name` (`firefox`, `webkit` or `chromium`), where its cache holds it. */
async function launchPlaywright(name, { proxy } = {}) {
    const playwright = playwrightCore()
    if (!playwright) throw new Error('no Playwright to drive it: set PLAYWRIGHT_CORE')
    const browser = await playwright[name].launch({
        headless: true,
        timeout: 60_000,
        ...(proxy ? { proxy: { server: `http://127.0.0.1:${proxy}` } } : {}),
    })
    return {
        name: name === 'firefox' ? 'firefox (Playwright)' : name,
        version: browser.version(),
        open: async ({ viewport, colorScheme, forcedColors, reducedMotion } = {}) => {
            const context = await browser.newContext({
                ...(viewport ? { viewport: { width: viewport.width, height: viewport.height } } : {}),
                ...(viewport?.deviceScaleFactor ? { deviceScaleFactor: viewport.deviceScaleFactor } : {}),
                ...(colorScheme ? { colorScheme } : {}),
                ...(forcedColors ? { forcedColors } : {}),
                ...(reducedMotion ? { reducedMotion } : {}),
            })
            const page = await context.newPage()
            return {
                page,
                driver: 'playwright',
                close: () => context.close(),
                cookies: () => context.cookies(),
                userAgent: await page.evaluate(() => navigator.userAgent),
            }
        },
        close: () => browser.close(),
    }
}

/** Launches one browser by name, with the options it takes as it launches (`proxy`, and Firefox's themes). */
function launch(name, options = {}) {
    if (name === 'chrome') return launchChrome(options)
    if (name === 'firefox') return launchFirefox(options)
    if (name === 'webkit' || name === 'chromium') return launchPlaywright(name, options)
    throw new Error(`no browser named ${name}`)
}

/**
 * Runs `check(name, open, browser)` in each browser asked for, one after
 * the other, and resolves with what each returned. `open(options)` gives a
 * fresh context and page (`viewport`, `colorScheme`, `forcedColors`); a
 * browser that does not launch is reported as skipped, with why.
 */
async function inEachBrowser(check, launchOptions = {}) {
    const results = []
    for (const name of browserNames()) {
        let browser
        try {
            browser = await launch(name, launchOptions)
        } catch (error) {
            results.push({ browser: name, skipped: `did not launch: ${String(error).split('\n')[0]}` })
            continue
        }
        try {
            const result = await check(browser.name, browser.open, browser)
            results.push({ browser: browser.name, version: browser.version, ...result })
        } catch (error) {
            results.push({ browser: browser.name, version: browser.version, failed: String(error?.stack ?? error).split('\n').slice(0, 4).join('\n') })
        } finally {
            await browser.close()
        }
    }
    return results
}

module.exports = { chromePath, firefoxPath, playwrightCore, browserNames, launch, inEachBrowser, sleep, freePort }
