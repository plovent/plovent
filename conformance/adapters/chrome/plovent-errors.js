/*
 * @plovent/browser's error tracking in real browsers, against Plovent served
 * locally from another origin, with the chunk ids and release a build with
 * `@plovent/vite` leaves in a page:
 *
 *   (cd ../../packages/browser && node scripts/build.mjs)
 *   (cd ../../packages/vite && node ../../scripts/build-package.mjs)
 *   node chrome/plovent-errors.js
 *
 * Plovent runs under `wrangler dev` (plovent-errors/worker.ts: the edge's
 * router with ingest's error tracking, and the API a build uploads to). As
 * `@plovent/vite` does, the check makes a release, builds a chunk with
 * esbuild, minified, with the chunk-id snippet and comment at its end, and
 * uploads its source map as the chunk's symbol set
 * (conformance/plovent-browser-errors.test.ts does the same in Node). This
 * server, on another origin, serves the page: the one-script build with
 * `plovent.errors()`, which imports its module from beside it, and the chunk,
 * with a Ray ID in `Server-Timing`. Each browser throws from the chunk
 * uncaught, rejects a promise in it unhandled, and captures one by hand; the
 * check reads back what Plovent kept: each `$exception` with its mechanism,
 * `$release_id` and the release it names, `$cf_ray`, the chunk's frames named
 * by its chunk id and resolved through its symbol set to the line that threw,
 * and the issue made of them. Each browser formats its stacks its own way,
 * which is the point: the chunk ids are keyed by the stack the browser gave.
 *
 * The browsers are browsers.js's: Chrome, release Firefox and Playwright's
 * WebKit by default, BROWSERS to pick. Prints a JSON summary per browser.
 * Headless browsers name themselves in their user agent, so the page turns
 * bot detection off. Part of Plovent (Apache-2.0).
 */

const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')
const express = require('express')
const { inEachBrowser } = require('./browsers.js')

const ROOT = path.resolve(__dirname, '../../..')
const DIST = path.join(ROOT, 'packages/browser/dist')
const VITE = path.join(ROOT, 'packages/vite/dist')
const TOKEN = 'phc_plovent_real_browsers'
// the fixture's own admin token (plovent-errors/worker.ts), for `wrangler dev` only
const ADMIN = 'admin-token-for-the-local-check'
const WORKER_PORT = 8787
const PAGE_PORT = 8790
const PLOVENT = `http://127.0.0.1:${WORKER_PORT}`
const CHUNK_PATH = '/assets/index-a1b2c3.js'
const PAGE_RAY = '8d3f2c1b7a9e4321-LHR'

/**
 * The app's own source, as its author wrote it: conformance/plovent-browser-errors.test.ts's,
 * a promise, and the page's buttons wired in it, so that every frame of each exception is
 * the app's and resolves, as in a bundled site, and the same error is one issue whatever
 * the browser.
 */
const ORIGINAL = `interface Item {
	price: number;
}

export function checkout(items: Item[]): number {
	return total(items);
}

export function later(items: Item[]): Promise<number> {
	return Promise.resolve().then(() => checkout(items));
}

function total(items: Item[]): number {
	if (items.length === 0) {
		throw new TypeError("the cart is empty");
	}
	return items.reduce((sum, item) => sum + item.price, 0);
}

type Client = { getExtension(name: string): { captureException(error: unknown, properties: object): void } };

// uncaught, and unhandled, as a page's own code fails
document.getElementById("pay")?.addEventListener("click", () => checkout([]));
document.getElementById("later")?.addEventListener("click", () => later([]));
// and caught, then captured by hand
document.getElementById("hand")?.addEventListener("click", () => {
	try {
		checkout([]);
	} catch (error) {
		(globalThis as unknown as { client: Client }).client.getExtension("errors").captureException(error, { step: "payment" });
	}
});
`
// 0-based, as a resolved frame's line is
const THROW_LINE = ORIGINAL.split('\n').findIndex((line) => line.includes('throw new'))

const PAGE = `<!doctype html>
<html>
  <head>
    <title>plovent errors</title>
    <script src="/plovent-browser.min.js"></script>
  </head>
  <body>
    <button id="pay">Pay</button>
    <button id="later">Pay later</button>
    <button id="hand">Pay by hand</button>
    <script src="${CHUNK_PATH}"></script>
    <script>
      window.ready = plovent
        .createPostHog({
          projectToken: ${JSON.stringify(TOKEN)},
          apiHost: ${JSON.stringify(`${PLOVENT}/posthog`)},
          // headless browsers say so in their user agent, which Plovent drops otherwise
          disableBotDetection: true,
          extensions: [plovent.errors()],
        })
        .then((client) => (window.client = client))
    </script>
  </body>
</html>`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function untilplovent() {
    for (let i = 0; i < 120; i++) {
        try {
            if ((await fetch(`${PLOVENT}/__events`)).ok) return
        } catch {
            // not up yet
        }
        await sleep(500)
    }
    throw new Error('wrangler dev did not start')
}

const read = async (route) => (await fetch(`${PLOVENT}${route}`)).json()

/** The release, and the chunk as `@plovent/vite` leaves it, its symbol set uploaded. */
async function build() {
    const { resolveRelease, uploadSymbolSets } = await import(path.join(VITE, 'api.js'))
    const { releaseHashId } = await import(path.join(VITE, 'release.js'))
    const { createChunkIdComment, createChunkIdSnippet } = await import(path.join(VITE, 'chunk-ids.js'))
    const { encodeSourceAndMap } = await import(path.join(VITE, 'symbol-data.js'))
    const deployment = { host: PLOVENT, token: ADMIN }
    const releaseId = await resolveRelease(deployment, {
        name: 'checkout-app',
        version: '1.4.0',
        hashId: releaseHashId('checkout-app', '1.4.0'),
    })
    const built = await esbuild.build({
        stdin: { contents: ORIGINAL, sourcefile: 'src/checkout.ts', loader: 'ts' },
        absWorkingDir: '/app',
        outfile: `/app/dist${CHUNK_PATH}`,
        bundle: true,
        minify: true,
        format: 'iife',
        sourcemap: 'external',
        write: false,
        logLevel: 'silent',
    })
    const code = built.outputFiles.find((file) => file.path.endsWith('.js')).text
    const map = built.outputFiles.find((file) => file.path.endsWith('.map')).text
    const chunkId = '0b1c9f3e-5d2a-5c4e-9f10-2a3b4c5d6e7f'
    const chunk = `${code}\n${createChunkIdSnippet(chunkId, releaseId)}${createChunkIdComment(chunkId)}`
    const named = JSON.stringify({ ...JSON.parse(map), chunk_id: chunkId })
    const uploaded = await uploadSymbolSets(deployment, [
        {
            chunkId,
            data: encodeSourceAndMap(chunk, named),
            contentHash: createHash('sha512').update(chunk).update(named).digest('hex'),
        },
    ])
    return { releaseId, chunk, chunkId, uploaded }
}

/** What one `$exception` says, and how its frames in the chunk resolved. */
function exceptionSummary(event, chunkId) {
    const properties = event.properties
    const [exception] = properties.$exception_list ?? []
    const frames = exception?.stacktrace?.frames ?? []
    const ours = frames.filter((frame) => frame.junk_drawer?.raw_frame?.chunk_id === chunkId)
    const thrower = ours.find((frame) => frame.resolved_name === 'total')
    return {
        type: exception?.type ?? null,
        value: exception?.value ?? null,
        mechanism: exception?.mechanism ?? null,
        releaseId: properties.$release_id ?? null,
        release: properties.$exception_release ? { project: properties.$exception_release.project, version: properties.$exception_release.version } : null,
        rayId: properties.$cf_ray ?? null,
        anonymousId: typeof properties.$anonymous_id === 'string',
        issue: properties.$exception_issue_id ?? null,
        framesInTheChunk: ours.length,
        allResolved: ours.length > 0 && ours.every((frame) => frame.resolved),
        resolvedNames: ours.map((frame) => frame.resolved_name ?? null),
        thrower: thrower ? { source: thrower.source, line: thrower.line, column: thrower.column ?? null } : null,
        throwerOnTheLineThatThrew: thrower?.line === THROW_LINE,
        // as the browser gave it, before resolution
        rawThrower: ours[0]?.junk_drawer?.raw_frame
            ? { lineno: ours[0].junk_drawer.raw_frame.lineno, colno: ours[0].junk_drawer.raw_frame.colno, filename: ours[0].junk_drawer.raw_frame.filename }
            : null,
        step: properties.step ?? null,
    }
}

/** One browser through the page, behind a driver both puppeteer and Playwright fit. */
async function check(name, open, staticHits, built) {
    const eventsBefore = (await read('/__events')).length
    const hitsBefore = staticHits.length
    const { page, close, userAgent } = await open()
    const consoleLines = []
    page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`))
    page.on('pageerror', (error) => consoleLines.push(`pageerror: ${String(error).split('\n')[0]}`))
    try {
        await page.goto(`http://localhost:${PAGE_PORT}/`)
        await page.evaluate(() => window.ready)
        // the errors' processing loads when the page is next idle
        await page.evaluate(() => window.client.getExtension('errors').ready())
        const capturing = await page.evaluate(() => window.client.getExtension('errors').isCapturing)
        await page.click('#pay')
        await page.click('#later')
        await page.click('#hand')
        await sleep(3500)
        // closing the tab sends what is held
        await page.close()
        await sleep(1500)

        const events = (await read('/__events')).slice(eventsBefore)
        const exceptions = events.filter((event) => event.event === '$exception').map((event) => exceptionSummary(event, built.chunkId))
        const hits = staticHits.slice(hitsBefore)
        return {
            browser: name,
            userAgent,
            capturing,
            modulesLoadedFromBesideTheScript: [...new Set(hits.filter((hit) => /^\/plovent-.*\.min\.mjs$/.test(hit)))].sort(),
            releaseExpected: built.releaseId,
            rayExpected: PAGE_RAY,
            exceptions,
            pageConsole: consoleLines.filter((line) => !line.startsWith('debug')).slice(0, 20),
        }
    } finally {
        await close()
    }
}

async function main() {
    const staticHits = []
    const app = express()
    app.use((request, _response, next) => {
        staticHits.push(request.path)
        next()
    })
    let chunk = ''
    app.get('/', (_request, response) => response.set('server-timing', `cf-ray;desc="${PAGE_RAY}"`).type('html').send(PAGE))
    app.get('/favicon.ico', (_request, response) => response.status(204).end())
    app.get(CHUNK_PATH, (_request, response) => response.type('js').send(chunk))
    app.get('/plovent-browser.min.js', (_request, response) =>
        response.type('js').send(readFileSync(path.join(DIST, 'plovent-browser.min.js')))
    )
    // the modules the script, and they in turn, import from beside it
    app.get(/^\/plovent-[a-z-]+\.min\.mjs$/, (request, response) =>
        response.type('js').send(readFileSync(path.join(DIST, path.basename(request.path))))
    )
    const server = app.listen(PAGE_PORT)

    const wrangler = spawn(
        path.join(ROOT, 'node_modules/.bin/wrangler'),
        ['dev', '--config', path.join(__dirname, 'plovent-errors/wrangler.jsonc'), '--ip', '127.0.0.1', '--port', String(WORKER_PORT)],
        { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } }
    )
    let results
    let issues
    try {
        await untilplovent()
        const built = await build()
        chunk = built.chunk
        results = await inEachBrowser((name, open) => check(name, open, staticHits, built))
        // which browsers' exceptions each issue holds: the same error in each browser should be one issue
        issues = (await read('/__issues')).map((issue) => ({
            name: issue.name,
            description: issue.description,
            exceptions: results.flatMap(({ browser, exceptions = [] }) =>
                exceptions
                    .filter((exception) => exception.issue === issue.id)
                    .map((exception) => `${browser}: ${exception.resolvedNames.join(' < ')}${exception.mechanism?.handled ? ' (handled)' : ''}`)
            ),
        }))
        results.push({ uploaded: built.uploaded, issues })
    } finally {
        wrangler.kill('SIGINT')
        server.close()
    }
    console.log(JSON.stringify(results, null, 2))
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
