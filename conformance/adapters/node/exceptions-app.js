/*
 * A server's own code with posthog-node in it, for node/posthog-exceptions.js
 * to run: it captures an error it caught, twice, with
 * `client.captureException`, then fails as a server fails, an error thrown
 * from a timer, or a promise rejected that no one handles, which
 * posthog-node's exception autocapture sends before the process exits.
 *
 *   HOST=… node exceptions-app.js captured|rejected
 *
 * Run from this directory, so posthog-node names its frames by their paths
 * from here (its relative-path modifier), not this machine's. Part of
 * Plovent (Apache-2.0).
 */

const { PostHog } = require('posthog-node')

const client = new PostHog(process.env.TOKEN, {
    host: process.env.HOST,
    flushAt: 1,
    flushInterval: 0,
    enableExceptionAutocapture: true,
})

function sendInvoice(id) {
    throw new Error(`the invoice could not be sent: ${id}`)
}

function chargeCard() {
    throw new TypeError('the card was declined')
}

async function settleRefund() {
    throw new RangeError('the refund was never settled')
}

if (process.argv[2] === 'captured') {
    for (const id of ['INV-1', 'INV-2']) {
        try {
            sendInvoice(id)
        } catch (error) {
            client.captureException(error, 'customer-42')
        }
    }
    setTimeout(chargeCard, 100)
} else {
    setTimeout(() => {
        void settleRefund()
    }, 100)
}
