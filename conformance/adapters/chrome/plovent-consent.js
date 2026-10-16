/*
 * The consent banner, `<plovent-consent>`, as a keyboard and assistive
 * technology meet it, in real browsers:
 *
 *   (cd ../../packages/browser && node scripts/build.mjs)
 *   node chrome/plovent-consent.js
 *
 * This server serves a site's page: landmarks, a page of links, a "Privacy
 * choices" button (`data-plovent-consent-open`), and the one-script build,
 * whose `plovent.consentBanner()` imports the banner from beside the script.
 * The client is a stand-in that says what the visitor's consent is
 * (`?state=ask`, `granted` or `signal`), so that the banner is what is
 * checked, not plovent: plovent-site.js checks the banner with the real
 * client. In each browser, in light, dark and forced colours where it has
 * them, and under a site's own `--plovent-consent-*`:
 *
 * - axe-core (packages/browser's) finds no violation, the banner's open
 *   shadow root included;
 * - the banner's accessibility: its ARIA snapshot where Playwright drives
 *   the browser, Chrome's own accessibility tree where puppeteer does;
 * - the live region is in the page before it says anything, says the banner
 *   once as it appears by itself, and nothing when the visitor opens it;
 * - keyboard only: that the first Tab reaches it, that no focused control of
 *   the page is hidden behind it, that Enter and Space answer, that Escape
 *   closes it when opened and gives focus back, and that Tab leaves it;
 * - at 200% zoom (640 by 360 CSS pixels at twice the density), 320 pixels
 *   wide, 320 by 256, and 320 by 180 (1280 by 720 at 400%): it fits, nothing
 *   in it is out of reach, and its buttons are 24 pixels or more;
 * - contrast: its text, buttons and focus ring against it.
 *
 * Firefox's colour scheme and forced colours are preferences, so it is
 * launched once for each; WebKit has no forced colours. Prints a JSON summary
 * per browser and colour scheme, `problems` listing what failed. The browsers
 * are browsers.js's: Chrome, release Firefox and Playwright's WebKit by
 * default, BROWSERS to pick. Part of plovent (Apache-2.0).
 */

const { readFileSync } = require('node:fs')
const path = require('node:path')
const express = require('express')
const { browserNames, launch, sleep } = require('./browsers.js')

const ROOT = path.resolve(__dirname, '../../..')
const DIST = path.join(ROOT, 'packages/browser/dist')
const AXE = require.resolve('axe-core/axe.min.js', { paths: [path.join(ROOT, 'packages/browser')] })
const PORT = 8792
const ORIGIN = `http://localhost:${PORT}`

/** What the stand-in client says, by `?state=`. */
const STATES = {
    ask: { choice: 'pending', required: true, country: 'DE', mode: 'cookieless', ask: true },
    granted: { choice: 'granted', required: true, country: 'DE', mode: 'full', ask: false },
    signal: { choice: 'denied', signal: 'gpc', required: true, country: 'DE', mode: 'cookieless', ask: false },
}

/**
 * A site's own `--plovent-consent-*`, by `?theme=`: none, apps/site's (its
 * card, ink, line and accent, light and dark), and a background or the
 * buttons' background alone, as a site that sets its brand colour and no
 * other might. A text colour alone is the site's to pair with a background:
 * the banner's README says so.
 */
const THEMES = {
    none: '',
    site: `plovent-consent { --plovent-consent-background: #fff; --plovent-consent-color: #262626; --plovent-consent-border: #e3e0de; --plovent-consent-focus: #ff5e1f; --plovent-consent-radius: 12px; }
      @media (prefers-color-scheme: dark) { plovent-consent { --plovent-consent-background: #1c1b1a; --plovent-consent-color: #f0e3de; --plovent-consent-border: #f0e3de24; } }`,
    background: 'plovent-consent { --plovent-consent-background: #1d3557; }',
    buttons: 'plovent-consent { --plovent-consent-button-background: #1d3557; }',
}

const html = ({ state, theme }) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>plovent consent</title>
    <style>
      :root { color-scheme: light dark; }
      body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: Canvas; color: CanvasText; }
      header, main, footer { padding: 16px; }
      nav a, main a { color: LinkText; }
      .skip { position: absolute; left: -9999px; }
      .skip:focus { left: 16px; top: 16px; }
      ul { padding-left: 20px; }
      ${THEMES[theme] ?? ''}
    </style>
    <script src="/axe.min.js"></script>
    <script src="/plovent-browser.min.js"></script>
  </head>
  <body>
    <header><a class="skip" href="#main">Skip to content</a><nav aria-label="Site"><a href="#home">Home</a> · <a href="#pricing">Pricing</a> · <a href="#docs">Docs</a></nav></header>
    <main id="main">
      <h1>A site that asks first</h1>
      <p>Its articles, each a link, fill the page down past the corner the banner sits in.</p>
      <ul>
        ${Array.from({ length: 24 }, (_, index) => `<li><a href="#article-${index + 1}">Article ${index + 1}</a></li>`).join('\n        ')}
      </ul>
    </main>
    <footer><button type="button" id="choices" data-plovent-consent-open>Privacy choices</button></footer>
    <script>
      // A client as the banner sees it: the visitor's consent, and their answers.
      let status = { signal: undefined, ...${JSON.stringify(STATES[state] ?? STATES.ask)} }
      const listeners = new Set()
      const set = (next) => {
        status = { ...status, ...next }
        for (const listener of [...listeners]) listener(status)
      }
      window.answers = []
      const client = {
        getConsent: () => status,
        onConsent: (listener) => {
          listeners.add(listener)
          return { dispose: () => listeners.delete(listener) }
        },
        optIn: () => {
          window.answers.push('yes')
          set({ choice: 'granted', mode: 'full', ask: false })
        },
        optOut: () => {
          window.answers.push('no')
          set({ choice: 'denied', mode: 'cookieless', ask: false })
        },
      }

      // What the live region says, and when: watched from the moment the banner is in the page.
      window.live = { inserted: null, atInsertion: null, said: [] }
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.localName !== 'plovent-consent') continue
            const region = node.shadowRoot && node.shadowRoot.querySelector('[aria-live]')
            window.live.inserted = performance.now()
            window.live.atInsertion = region ? region.textContent : null
            if (!region) continue
            new MutationObserver(() =>
              window.live.said.push({ after: Math.round(performance.now() - window.live.inserted), text: region.textContent })
            ).observe(region, { childList: true, characterData: true, subtree: true })
          }
        }
      }).observe(document.body, { childList: true })

      plovent.consentBanner(client, { privacyUrl: '/privacy' })
    </script>
  </body>
</html>`

// ---- In the page ----

/** Where focus is: a part of the banner, or the page's element. */
const focusedIn = () => {
    const active = document.activeElement
    if (active && active.localName === 'plovent-consent') {
        const inner = active.shadowRoot.activeElement
        return inner ? `banner:${(inner.getAttribute('part') || inner.localName).replace('button ', '')}` : 'banner'
    }
    if (!active || active === document.body || active === document.documentElement) return 'body'
    return active.id ? `#${active.id}` : active.getAttribute('href') || active.localName
}

/** How much of the focused element of the page the banner covers, where it covers any. */
const coveredByBanner = () => {
    const active = document.activeElement
    const banner = document.querySelector('plovent-consent')?.shadowRoot?.querySelector('.banner')
    if (!active || !banner || banner.hidden || active.localName === 'plovent-consent') return 0
    const a = active.getBoundingClientRect()
    const b = banner.getBoundingClientRect()
    const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
    const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
    return Math.round(((width * height) / Math.max(1, a.width * a.height)) * 100) / 100
}

/** The banner as it stands: shown or not, its text, its parts. */
const bannerNow = () => {
    const root = document.querySelector('plovent-consent')?.shadowRoot
    const banner = root?.querySelector('.banner')
    if (!banner) return { mounted: false }
    const shown = (element) => !!element && !element.hidden && element.getBoundingClientRect().width > 0
    return {
        mounted: true,
        shown: shown(banner),
        message: root.querySelector('[part~="message"]')?.textContent ?? null,
        actions: shown(root.querySelector('[part~="actions"]')),
        close: shown(root.querySelector('[part~="close"]')),
        link: shown(root.querySelector('[part~="link"]')),
    }
}

/** Contrast of the banner's text, buttons and focus ring against it, as the browser draws them. */
const contrasts = () => {
    const root = document.querySelector('plovent-consent').shadowRoot
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })
    const rgb = (color, under) => {
        context.clearRect(0, 0, 1, 1)
        context.fillStyle = `rgb(${under.join(',')})`
        context.fillRect(0, 0, 1, 1)
        context.fillStyle = '#000'
        context.fillStyle = color
        context.fillRect(0, 0, 1, 1)
        return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)]
    }
    const luminance = (channels) =>
        channels
            .map((channel) => {
                const c = channel / 255
                return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
            })
            .reduce((sum, c, index) => sum + c * [0.2126, 0.7152, 0.0722][index], 0)
    const ratio = (a, b) => {
        const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x)
        return Math.round(((high + 0.05) / (low + 0.05)) * 100) / 100
    }
    const page = rgb(getComputedStyle(document.body).backgroundColor, [255, 255, 255])
    const banner = root.querySelector('.banner')
    const background = rgb(getComputedStyle(banner).backgroundColor, page)
    const text = (element) => rgb(getComputedStyle(element).color, background)
    const button = root.querySelector('[part~="reject"]')
    const buttonBackground = rgb(getComputedStyle(button).backgroundColor, background)
    const style = getComputedStyle(button)
    return {
        forcedColors: matchMedia('(forced-colors: active)').matches,
        dark: matchMedia('(prefers-color-scheme: dark)').matches,
        bannerBackground: `rgb(${background.join(', ')})`,
        message: ratio(text(root.querySelector('[part~="message"]')), background),
        link: root.querySelector('[part~="link"]') ? ratio(text(root.querySelector('[part~="link"]')), background) : null,
        button: ratio(rgb(style.color, buttonBackground), buttonBackground),
        buttonBorder: ratio(rgb(style.borderTopColor, background), background),
        bannerBorder: ratio(rgb(getComputedStyle(banner).borderTopColor, page), page),
        // the ring, as drawn round a button focused from the keyboard
        focusRing: style.outlineStyle === 'none' ? 0 : ratio(rgb(style.outlineColor, background), background),
        focusRingColor: style.outlineColor,
    }
}

/** Whether the banner fits its viewport, with nothing in it cut off. */
const fit = () => {
    const root = document.querySelector('plovent-consent').shadowRoot
    const banner = root.querySelector('.banner')
    const box = banner.getBoundingClientRect()
    const width = document.documentElement.clientWidth
    const height = innerHeight
    const inView = (rect) => rect.left >= -0.5 && rect.top >= -0.5 && rect.right <= width + 0.5 && rect.bottom <= height + 0.5
    const scrollable = ['auto', 'scroll'].includes(getComputedStyle(banner).overflowY)
    return {
        viewport: `${innerWidth}x${innerHeight}@${devicePixelRatio}`,
        banner: { width: Math.round(box.width), height: Math.round(box.height) },
        inView: inView(box),
        pageScrollsSideways: document.documentElement.scrollWidth > width,
        // its content taller than it, where it cannot be scrolled to
        cutOff: banner.scrollHeight > banner.clientHeight + 1 && !scrollable,
        buttons: [...root.querySelectorAll('button')]
            .filter((button) => !button.hidden && button.getBoundingClientRect().width > 0)
            .map((button) => {
                const rect = button.getBoundingClientRect()
                return {
                    part: button.getAttribute('part').replace('button ', ''),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                    inView: inView(rect),
                    reachable: scrollable || inView(rect),
                    labelFits: button.scrollWidth <= button.clientWidth + 1,
                }
            }),
    }
}

/** axe-core's violations, the banner's shadow root included, with the colours it compared. */
const axeViolations = async () => {
    const result = await axe.run(document, { resultTypes: ['violations'] })
    return result.violations.map((violation) => ({
        id: violation.id,
        impact: violation.impact,
        nodes: violation.nodes.map((node) => node.target.flat().join(' >> ')).slice(0, 4),
        data: violation.nodes
            .map((node) => node.any[0]?.data)
            .filter((data) => data && typeof data === 'object' && 'contrastRatio' in data)
            .map(({ fgColor, bgColor, contrastRatio }) => ({ fgColor, bgColor, contrastRatio }))
            .slice(0, 2),
    }))
}

// ---- The checks ----

/** Until the banner shows (or not), its fade done: axe-core counts a fading banner's opacity against its contrast. */
async function untilBanner(page, shown = true) {
    for (let i = 0; i < 100; i++) {
        const now = await page.evaluate(bannerNow)
        if (now.mounted && now.shown === shown) {
            await page.evaluate(() =>
                Promise.all(document.querySelector('plovent-consent').shadowRoot.getAnimations().map((animation) => animation.finished))
            )
            return now
        }
        await sleep(50)
    }
    return page.evaluate(bannerNow)
}

// ' ', not 'Space': WebDriver BiDi's keyboard knows keys by what they type
const press = (page, key) => page.keyboard.press(key === 'Space' ? ' ' : key)
async function shiftTab(page) {
    await page.keyboard.down('Shift')
    await page.keyboard.press('Tab')
    await page.keyboard.up('Shift')
}

/** Tabs from the top of the page until focus is in the banner. */
async function tabToBanner(page, limit = 60) {
    for (let tabs = 1; tabs <= limit; tabs++) {
        await press(page, 'Tab')
        const where = await page.evaluate(focusedIn)
        if (where.startsWith('banner')) return { tabs, where }
    }
    return { tabs: null, where: await page.evaluate(focusedIn) }
}

/**
 * Tabs through every control of the page, noting each the banner covers as
 * it is focused, and stops at the page's end. Past it focus is the
 * browser's, and Firefox driven over WebDriver BiDi then leaves that tab's
 * buttons deaf to Space, reloaded or not: so this runs last, in a context of
 * its own.
 */
async function tabThroughPage(page, limit = 60) {
    const covered = []
    const seen = new Set()
    for (let i = 0; i < limit; i++) {
        await press(page, 'Tab')
        const where = await page.evaluate(focusedIn)
        if (where.startsWith('banner')) continue
        if (where === 'body' || seen.has(where)) break
        seen.add(where)
        // as the visitor sees it: two frames on, once the page and the banner have moved what they move
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const share = await page.evaluate(coveredByBanner)
        if (share > 0) covered.push({ where, share })
    }
    return { stops: seen.size, covered }
}

/**
 * The banner's accessibility: Playwright's ARIA snapshot, or, under
 * puppeteer, Chrome's own tree: the page's, from the banner's region on, and
 * what the live region holds.
 */
async function accessibility(page, driver) {
    if (driver === 'playwright') return page.locator('plovent-consent').ariaSnapshot()
    try {
        const tree = await page.accessibility.snapshot({ interestingOnly: true })
        const lines = []
        const walk = (node, depth) => {
            lines.push(`${'  '.repeat(depth)}- ${node.role}${node.name ? ` "${node.name}"` : ''}${node.focused ? ' [focused]' : ''}`)
            for (const child of node.children ?? []) walk(child, depth + 1)
        }
        const find = (node) => {
            if (node.role === 'region' && node.name === 'Privacy choices') walk(node, 0)
            else if (node.role === 'StaticText' && node.name?.startsWith('Privacy choices:')) walk(node, 0)
            else for (const child of node.children ?? []) find(child)
        }
        find(tree)
        return lines.join('\n')
    } catch (error) {
        return `not available here: ${String(error).split('\n')[0]}`
    }
}

/** A visitor the banner asks: it appears by itself, said once, and keyboard alone answers it. */
async function asked(open, driver) {
    const result = {}
    const first = await open({ viewport: { width: 1280, height: 720 } })
    try {
        const { page } = first
        await page.goto(`${ORIGIN}/?state=ask`)
        result.appeared = await untilBanner(page)
        result.focusAfterAppearing = await page.evaluate(focusedIn)
        // long enough for anything said late
        await sleep(1200)
        result.live = await page.evaluate(() => window.live)
        result.accessibility = await accessibility(page, driver)
        // how soon a keyboard reaches the banner
        const reached = await tabToBanner(page)
        result.tabsToReach = reached.tabs
        result.firstStopInBanner = reached.where
        // on through the banner, and out of it
        const order = [reached.where]
        for (let i = 0; i < 6; i++) {
            await press(page, 'Tab')
            const where = await page.evaluate(focusedIn)
            order.push(where)
            if (!where.startsWith('banner')) break
        }
        result.tabOrder = order
        result.tabLeavesIt = !order[order.length - 1].startsWith('banner')
        // back in, and Space on Reject
        for (let i = 0; i < 8 && !(await page.evaluate(focusedIn)).startsWith('banner:reject'); i++) await shiftTab(page)
        result.focusBeforeAnswering = await page.evaluate(focusedIn)
        await press(page, 'Space')
        await sleep(200)
        result.spaceRejects = { answers: await page.evaluate(() => window.answers), banner: await page.evaluate(bannerNow) }
        result.focusAfterAnswering = await page.evaluate(focusedIn)
        result.liveAfterAnswering = await page.evaluate(() => window.live.said)
    } finally {
        await first.close()
    }
    const second = await open({ viewport: { width: 1280, height: 720 } })
    try {
        const { page } = second
        await page.goto(`${ORIGIN}/?state=ask`)
        await untilBanner(page)
        const reached = await tabToBanner(page)
        for (let i = 0; i < 8 && !(await page.evaluate(focusedIn)).startsWith('banner:accept'); i++) await press(page, 'Tab')
        result.reachedAccept = (await page.evaluate(focusedIn)) === 'banner:accept' && reached.tabs !== null
        await press(page, 'Enter')
        await sleep(200)
        result.enterAccepts = { answers: await page.evaluate(() => window.answers), banner: await page.evaluate(bannerNow) }
        // Escape does not close a banner that asks: the visitor answers it
    } finally {
        await second.close()
    }
    // every control of the page, focused in turn: none behind the banner; last, as it Tabs out of the page
    const third = await open({ viewport: { width: 1280, height: 720 } })
    try {
        const { page } = third
        await page.goto(`${ORIGIN}/?state=ask`)
        await untilBanner(page)
        const through = await tabThroughPage(page)
        result.pageStops = through.stops
        result.pageControlsCovered = through.covered
    } finally {
        await third.close()
    }
    return result
}

/** A visitor who opens their choices: focus in, Escape out, focus back; nothing said. */
async function opened(open, state) {
    const result = {}
    const { page, close } = await open({ viewport: { width: 1280, height: 720 } })
    try {
        await page.goto(`${ORIGIN}/?state=${state}`)
        await sleep(300)
        result.mountedBeforeOpening = (await page.evaluate(bannerNow)).mounted
        for (let i = 0; i < 60 && (await page.evaluate(focusedIn)) !== '#choices'; i++) await press(page, 'Tab')
        result.reachedChoices = (await page.evaluate(focusedIn)) === '#choices'
        await press(page, 'Enter')
        result.openedByEnter = await untilBanner(page)
        result.focusOnOpening = await page.evaluate(focusedIn)
        result.contrasts = await page.evaluate(contrasts)
        await press(page, 'Escape')
        await sleep(200)
        result.closedByEscape = !(await page.evaluate(bannerNow)).shown
        result.focusAfterEscape = await page.evaluate(focusedIn)
        await press(page, 'Space')
        result.openedBySpace = (await untilBanner(page)).shown
        await press(page, 'Escape')
        await sleep(200)
        result.liveWhenOpened = await page.evaluate(() => window.live.said.filter((one) => one.text))
    } finally {
        await close()
    }
    return result
}

/** The banner at 200% zoom, 320 pixels wide, and 320 by 256. */
async function sizes(open) {
    const result = {}
    for (const viewport of [
        { width: 640, height: 360, deviceScaleFactor: 2 },
        { width: 320, height: 568 },
        { width: 320, height: 256 },
        // 1280 by 720 at 400%
        { width: 320, height: 180, deviceScaleFactor: 4 },
    ]) {
        const { page, close } = await open({ viewport })
        try {
            await page.goto(`${ORIGIN}/?state=ask`)
            await untilBanner(page)
            result[`${viewport.width}x${viewport.height}`] = await page.evaluate(fit)
        } finally {
            await close()
        }
    }
    return result
}

/** Each site theme's contrasts, with the reject button focused from the keyboard, and axe-core's view. */
async function themes(open, contextOptions) {
    const result = {}
    for (const theme of Object.keys(THEMES)) {
        const { page, close } = await open({ viewport: { width: 1280, height: 720 }, ...contextOptions })
        try {
            await page.goto(`${ORIGIN}/?state=ask&theme=${theme}`)
            await untilBanner(page)
            await tabToBanner(page)
            for (let i = 0; i < 8 && !(await page.evaluate(focusedIn)).startsWith('banner:reject'); i++) await press(page, 'Tab')
            result[theme] = { contrasts: await page.evaluate(contrasts), axe: await page.evaluate(axeViolations) }
        } finally {
            await close()
        }
    }
    return result
}

/** What failed, by WCAG 2.2 AA unless said. */
function problemsOf(result) {
    const problems = []
    const add = (condition, what) => condition && problems.push(what)
    for (const [theme, { contrasts: c, axe: violations }] of Object.entries(result.themes ?? {})) {
        add(violations.length > 0, `${theme}: axe-core: ${violations.map((v) => `${v.id} (${v.nodes.join(', ')})`).join('; ')}`)
        add(c.message < 4.5, `${theme}: the message's contrast is ${c.message}:1, under 4.5:1 (1.4.3)`)
        add(c.link !== null && c.link < 4.5, `${theme}: the privacy link's contrast is ${c.link}:1, under 4.5:1 (1.4.3)`)
        add(c.button < 4.5, `${theme}: a button's label's contrast is ${c.button}:1, under 4.5:1 (1.4.3)`)
        add(c.focusRing < 3, `${theme}: the focus ring's contrast is ${c.focusRing}:1 (${c.focusRingColor}), under 3:1 (1.4.11)`)
    }
    const asked = result.asked
    if (asked) {
        add(!asked.appeared?.shown, 'the banner did not appear for a visitor it asks')
        add(asked.focusAfterAppearing !== 'body', `the banner took focus as it appeared (${asked.focusAfterAppearing})`)
        add(asked.live?.atInsertion, 'the live region had its text as it entered the page, where screen readers miss it (4.1.3)')
        const said = (asked.live?.said ?? []).filter((one) => one.text)
        add(said.length !== 1, `the live region said ${said.length} things as the banner appeared, not one`)
        add(asked.tabsToReach === null, 'Tab never reached the banner (2.1.1)')
        add(asked.tabsToReach > 1, `the banner took ${asked.tabsToReach} Tabs to reach, not one`)
        add(asked.pageControlsCovered?.some((one) => one.share >= 1), `focused controls of the page entirely behind the banner: ${asked.pageControlsCovered?.filter((one) => one.share >= 1).map((one) => one.where).join(', ')} (2.4.11)`)
        add(!asked.tabLeavesIt, 'Tab does not leave the banner (2.1.2)')
        add(asked.spaceRejects?.answers?.[0] !== 'no' || asked.spaceRejects?.banner?.shown, 'Space on Reject did not answer and close it')
        add(!asked.reachedAccept || asked.enterAccepts?.answers?.[0] !== 'yes' || asked.enterAccepts?.banner?.shown, 'Enter on Accept did not answer and close it')
    }
    for (const [state, open] of Object.entries(result.opened ?? {})) {
        add(!open.reachedChoices || !open.openedByEnter?.shown, `${state}: the "Privacy choices" button did not open it with Enter`)
        add(!open.focusOnOpening?.startsWith('banner'), `${state}: opening it did not move focus into it`)
        add(!open.closedByEscape, `${state}: Escape did not close it`)
        add(open.focusAfterEscape !== '#choices', `${state}: focus did not go back to what opened it (${open.focusAfterEscape})`)
        add(!open.openedBySpace, `${state}: Space on the button did not open it`)
        add(open.liveWhenOpened?.length > 0, `${state}: the live region spoke when the visitor opened it`)
    }
    for (const [size, f] of Object.entries(result.sizes ?? {})) {
        add(!f.inView, `${size}: the banner does not fit the viewport (${f.banner.width}x${f.banner.height}) (1.4.10)`)
        add(f.pageScrollsSideways, `${size}: the page scrolls sideways (1.4.10)`)
        add(f.cutOff, `${size}: the banner's content is cut off (1.4.10)`)
        for (const button of f.buttons) {
            add(!button.reachable, `${size}: ${button.part} cannot be reached (1.4.10)`)
            add(button.width < 24 || button.height < 24, `${size}: ${button.part} is ${button.width}x${button.height}, under 24x24 (2.5.8)`)
            add(!button.labelFits, `${size}: ${button.part}'s label does not fit it`)
        }
    }
    return problems
}

/** One browser in one colour scheme: everything above in light, the themes alone in the others. */
async function inScheme(name, scheme) {
    const colorScheme = scheme === 'dark' ? 'dark' : 'light'
    const forcedColors = scheme === 'forced' ? 'active' : undefined
    // Firefox takes them as preferences, as it launches; the others per context
    const browser = await launch(name, name === 'firefox' ? { colorScheme, forcedColors } : {})
    const open = (options = {}) => browser.open({ ...options, colorScheme, forcedColors })
    const result = { browser: browser.name, version: browser.version, scheme }
    try {
        const probe = await open()
        result.driver = probe.driver
        await probe.close()
        result.themes = await themes(open, {})
        if (scheme === 'light') {
            result.asked = await asked(open, result.driver)
            result.opened = { granted: await opened(open, 'granted'), signal: await opened(open, 'signal') }
            result.sizes = await sizes(open)
        }
        result.problems = problemsOf(result)
    } catch (error) {
        result.failed = String(error?.stack ?? error).split('\n').slice(0, 4).join('\n')
    } finally {
        await browser.close()
    }
    return result
}

async function main() {
    const app = express()
    app.get('/', (request, response) =>
        response.type('html').send(html({ state: request.query.state ?? 'ask', theme: request.query.theme ?? 'none' }))
    )
    app.get('/favicon.ico', (_request, response) => response.status(204).end())
    app.get('/privacy', (_request, response) => response.type('html').send('<!doctype html><title>Privacy</title><main><h1>Privacy</h1></main>'))
    app.get('/axe.min.js', (_request, response) => response.type('js').send(readFileSync(AXE)))
    app.get('/plovent-browser.min.js', (_request, response) =>
        response.type('js').send(readFileSync(path.join(DIST, 'plovent-browser.min.js')))
    )
    // the banner's module, which the script imports from beside itself
    app.get(/^\/plovent-[a-z-]+\.min\.mjs$/, (request, response) =>
        response.type('js').send(readFileSync(path.join(DIST, path.basename(request.path))))
    )
    const server = app.listen(PORT)
    const results = []
    try {
        for (const name of browserNames()) {
            for (const scheme of ['light', 'dark', 'forced']) {
                if (name === 'webkit' && scheme === 'forced') {
                    results.push({ browser: name, scheme, skipped: 'WebKit has no forced colours' })
                    continue
                }
                try {
                    results.push(await inScheme(name, scheme))
                } catch (error) {
                    results.push({ browser: name, scheme, skipped: `did not launch: ${String(error).split('\n')[0]}` })
                }
            }
        }
    } finally {
        server.close()
    }
    console.log(JSON.stringify(results, null, 2))
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
