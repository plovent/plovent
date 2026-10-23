/*
 * @posthog/ai's `Prompts` fetching prompts from Plovent (API.md §5.42), each
 * call one step of the scenario conformance/record-prompts.ts serves and
 * records: the SDK's own client and transport, pointed at Plovent's
 * `/posthog` with a Plovent token in its personal-key slot. Part of Plovent
 * (Apache-2.0). @posthog/ai's package names the MIT License and ships the
 * Apache License 2.0's text, (c) 2020 Posthog / Hiberly, Inc.; see NOTICE.
 *
 *   HOST=… CONTROL=… PROJECT_TOKEN=… READER=… NOSCOPE=… node node/prompts.js
 *
 * Before each step it names the step to CONTROL, so the recorder files each
 * request under it; then it prints `{"step", "outcome"}`, a line a step: what
 * the SDK answered, or the error it threw.
 */

const path = require('node:path')
const { Prompts } = require('@posthog/ai')
// @posthog/ai's `exports` map hides package.json, so resolve it beside the entry point.
const VERSION = require(path.join(require.resolve('@posthog/ai'), '../../package.json')).version

const { HOST, CONTROL, PROJECT_TOKEN, READER, NOSCOPE } = process.env

/** A client as an application makes one: a personal key, the project's token, and the host. */
const client = (personalApiKey, projectApiKey = PROJECT_TOKEN) =>
    new Prompts({ personalApiKey, projectApiKey, host: HOST })

/** What a result says, the same fields from each SDK: absent ones as null. */
const described = (result) => ({
    source: result.source,
    prompt: result.prompt,
    name: result.name ?? null,
    version: result.version ?? null,
    label: result.label ?? null,
    config: result.config ?? null,
})

async function step(name, call) {
    await fetch(`${CONTROL}/_step/${name}`)
    let outcome
    try {
        outcome = { ok: true, result: await call() }
    } catch (error) {
        outcome = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    process.stdout.write(`${JSON.stringify({ step: name, outcome })}\n`)
}

async function main() {
    process.stdout.write(`${JSON.stringify({ sdk: { name: '@posthog/ai', version: VERSION } })}\n`)
    // The SDK only warns where these are noted; the outcomes are what is recorded.
    console.warn = () => undefined
    const prompts = client(READER)
    const one = async (...args) => described(await prompts.get(...args))
    const all = async (options) =>
        Object.fromEntries(
            Object.entries(await prompts.getAll(options))
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, result]) => [key, described(result)])
        )
    await step('get_latest', () => one('support-system-prompt'))
    await step('get_cached', () => one('support-system-prompt'))
    await step('get_version', () => one('support-system-prompt', { version: 1 }))
    await step('get_label', () => one('support-system-prompt', { label: 'production' }))
    await step('get_json_prompt', () => one('chat-messages'))
    await step('get_with_references', () => one('agent'))
    await step('get_missing', () => one('missing-prompt'))
    await step('get_missing_with_fallback', () =>
        one('missing-prompt', { fallback: 'You are a helpful assistant.' })
    )
    await step('get_missing_version', () => one('support-system-prompt', { version: 9 }))
    await step('get_missing_label', () => one('support-system-prompt', { label: 'canary' }))
    await step('get_all', () => all())
    await step('get_all_label', () => all({ label: 'production' }))
    await step('access_denied', async () => described(await client(NOSCOPE).get('support-system-prompt')))
    await step('authentication_failed', async () =>
        described(await client('prc_not_issued_here').get('support-system-prompt'))
    )
    await step('wrong_project', async () =>
        described(await client(READER, 'phc_another_project').get('support-system-prompt'))
    )
}

main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    process.exit(1)
})
