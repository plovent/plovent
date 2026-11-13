/*
 * Builds the browser client the Chrome adapter drives, into one script a page
 * can load:
 *
 *   node chrome/build.mjs                 PostHog's @posthog/browser (default)
 *   node chrome/build.mjs Plovent   Plovent's @plovent/browser
 *
 * @posthog/browser is PostHog's next browser client, and until
 * @plovent/browser the only browser client that spoke Capture V1
 * (POST /i/v1/analytics/events). It lives in the posthog-js monorepo as
 * packages/browser-next and is private and unreleased (0.0.3, "experimental"),
 * so there is no npm package to install. This builds it at a pinned commit:
 *
 *   1. fetches only the four packages it needs from github.com/PostHog/posthog-js
 *      (browser-next, and the workspace packages it imports: browser-common,
 *      core, types) into conformance/.posthog-js, shallow and sparse;
 *   2. bundles them with esbuild into .build/posthog-browser.js.
 *
 * @plovent/browser is this repository's port of it (packages/browser),
 * bundled the same way from its source into .build/plovent-browser.js.
 *
 * Either bundle is an IIFE that sets `window.BrowserClient = { createPostHog,
 * version }`. PostHog builds its package with rslib, one output file per
 * source file; a page needs one script, so this bundles instead, with the
 * version defines each package's own build sets. The delivery code PostHog's
 * client loads lazily (`import('./analytics-delivery')`) is inlined by the
 * bundler; Plovent's client carries it already.
 *
 * @posthog/browser's source is MIT, (c) PostHog Inc. Nothing built here is
 * committed; the checkout and the bundles are gitignored.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = 'https://github.com/PostHog/posthog-js'
export const COMMIT = 'c7bf8ca76b5aaad2a4badd1d1476dc499ca0009a'
const PACKAGES = ['browser-next', 'browser-common', 'core', 'types']
const CHECKOUT = path.resolve(HERE, '../../.posthog-js')
const OUT_DIR = path.join(HERE, '.build')
export const BUNDLE = path.join(OUT_DIR, 'posthog-browser.js')
export const METADATA = path.join(OUT_DIR, 'posthog-browser.json')
const PLOVENT_BROWSER = path.resolve(HERE, '../../../packages/browser')
export const PLOVENT_BUNDLE = path.join(OUT_DIR, 'plovent-browser.js')
export const PLOVENT_METADATA = path.join(OUT_DIR, 'plovent-browser.json')

const packageDir = (name) => path.join(CHECKOUT, 'packages', name)
const packageJson = (name) => JSON.parse(readFileSync(path.join(packageDir(name), 'package.json'), 'utf8'))

function git(...args) {
    return execFileSync('git', args, { cwd: CHECKOUT, stdio: ['ignore', 'pipe', 'pipe'] })
        .toString()
        .trim()
}

function ensureCheckout() {
    if (existsSync(path.join(CHECKOUT, '.git'))) {
        try {
            if (
                git('rev-parse', 'HEAD') === COMMIT &&
                PACKAGES.every((name) => existsSync(path.join(packageDir(name), 'package.json')))
            ) {
                return
            }
        } catch {
            // Not a usable checkout; fetch it again below.
        }
    }
    mkdirSync(CHECKOUT, { recursive: true })
    git('init', '-q')
    try {
        git('remote', 'remove', 'origin')
    } catch {
        // Absent on a fresh checkout.
    }
    git('remote', 'add', 'origin', REPO)
    git('sparse-checkout', 'set', '--no-cone', ...PACKAGES.map((name) => `/packages/${name}/`))
    git('fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', COMMIT)
    git('checkout', '-q', '--detach', 'FETCH_HEAD')
}

/**
 * Resolves the monorepo's workspace imports to source, as its own TypeScript
 * paths do: `@posthog/<package>[/<subpath>]` to that package's src, and `@/…`
 * inside @posthog/core to core/src (core's tsconfig `paths`).
 */
const workspaceSources = {
    name: 'posthog-workspace-sources',
    setup(build) {
        const subpaths = {
            'browser-common': { '': 'index.ts', pubsub: 'pubsub.ts' },
            core: { '': 'index.ts', surveys: 'surveys/index.ts', utils: 'utils/index.ts' },
            types: { '': 'index.ts' },
        }
        build.onResolve({ filter: /^@posthog\/(browser-common|core|types)(\/.+)?$/ }, (args) => {
            const [, name, rest] = /^@posthog\/([^/]+)(?:\/(.+))?$/.exec(args.path)
            const file = subpaths[name][rest ?? '']
            if (!file) return { errors: [{ text: `No source mapping for ${args.path}` }] }
            return { path: path.join(packageDir(name), 'src', file) }
        })
        build.onResolve({ filter: /^@\// }, async (args) => {
            const coreSrc = path.join(packageDir('core'), 'src')
            if (!args.importer.startsWith(coreSrc + path.sep)) {
                return { errors: [{ text: `'${args.path}' outside @posthog/core` }] }
            }
            return build.resolve(`./${args.path.slice(2)}`, { resolveDir: coreSrc, kind: args.kind })
        })
    },
}

export async function buildBrowserClient() {
    ensureCheckout()
    const version = packageJson('browser-next').version
    const result = await esbuild.build({
        stdin: {
            contents: "export { createPostHog, version } from './packages/browser-next/src/index.ts'",
            resolveDir: CHECKOUT,
            loader: 'ts',
            sourcefile: 'posthog-browser-entry.ts',
        },
        bundle: true,
        format: 'iife',
        globalName: 'BrowserClient',
        platform: 'browser',
        target: 'es2022',
        // The packages' tsconfigs extend a base config that only exists in a
        // full monorepo install; none of their settings change the output.
        tsconfigRaw: '{}',
        define: {
            __POSTHOG_BROWSER_VERSION__: JSON.stringify(version),
            __BROWSER_COMMON_VERSION__: JSON.stringify(packageJson('browser-common').version),
        },
        plugins: [workspaceSources],
        write: false,
        logLevel: 'warning',
    })
    mkdirSync(OUT_DIR, { recursive: true })
    writeFileSync(BUNDLE, result.outputFiles[0].contents)
    const metadata = { name: '@posthog/browser', version, repo: REPO, commit: COMMIT }
    writeFileSync(METADATA, `${JSON.stringify(metadata, null, 2)}\n`)
    return metadata
}

export async function buildPloventBrowser() {
    const { version } = JSON.parse(readFileSync(path.join(PLOVENT_BROWSER, 'package.json'), 'utf8'))
    const result = await esbuild.build({
        stdin: {
            contents: "export { createPostHog, version } from './src/index.ts'",
            resolveDir: PLOVENT_BROWSER,
            loader: 'ts',
            sourcefile: 'plovent-browser-entry.ts',
        },
        bundle: true,
        format: 'iife',
        globalName: 'BrowserClient',
        platform: 'browser',
        target: 'es2022',
        tsconfigRaw: '{}',
        define: { __PLOVENT_BROWSER_VERSION__: JSON.stringify(version) },
        write: false,
        logLevel: 'warning',
    })
    mkdirSync(OUT_DIR, { recursive: true })
    writeFileSync(PLOVENT_BUNDLE, result.outputFiles[0].contents)
    const metadata = { name: '@plovent/browser', version, source: 'packages/browser' }
    writeFileSync(PLOVENT_METADATA, `${JSON.stringify(metadata, null, 2)}\n`)
    return metadata
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    if (process.argv[2] === 'plovent') {
        const metadata = await buildPloventBrowser()
        console.log(`Built ${metadata.name} ${metadata.version} from ${metadata.source} into ${path.relative(process.cwd(), PLOVENT_BUNDLE)}`)
    } else {
        const metadata = await buildBrowserClient()
        console.log(`Built ${metadata.name} ${metadata.version} at ${metadata.commit.slice(0, 7)} into ${path.relative(process.cwd(), BUNDLE)}`)
    }
}
