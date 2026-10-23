/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 7ed26223993c2ec63940f398afcc2ada733c87e4:
 * common/replay-shared/src/snapshot-processing/decompress.ts
 * (`decompressEvent`): a recording's `cv: "2024-10"` events as PostHog's
 * player inflates them, each compressed field a latin1 string of gzip.
 *
 * Changed for Plovent: gzip only, which is what browsers send; PostHog's
 * player also takes zstd, which no browser SDK sends.
 */

const { gunzipSync } = require('node:zlib')

const FULL_SNAPSHOT = 2
const INCREMENTAL_SNAPSHOT = 3
const MUTATION = 0
const STYLE_SHEET_RULE = 8

function unzip(compressed) {
    if (!compressed) return undefined
    return JSON.parse(gunzipSync(Buffer.from(compressed, 'latin1')).toString('utf8'))
}

function decompressEvent(ev) {
    if (!ev || typeof ev !== 'object' || !('cv' in ev) || ev.cv !== '2024-10') return ev
    if (ev.type === FULL_SNAPSHOT && typeof ev.data === 'string') {
        return { ...ev, data: unzip(ev.data) }
    }
    if (ev.type === INCREMENTAL_SNAPSHOT && ev.data && typeof ev.data === 'object' && 'source' in ev.data) {
        if (ev.data.source === STYLE_SHEET_RULE) {
            return { ...ev, data: { ...ev.data, adds: unzip(ev.data.adds), removes: unzip(ev.data.removes) } }
        }
        if (ev.data.source === MUTATION && 'texts' in ev.data) {
            return {
                ...ev,
                data: {
                    ...ev.data,
                    adds: unzip(ev.data.adds),
                    removes: unzip(ev.data.removes),
                    texts: unzip(ev.data.texts),
                    attributes: unzip(ev.data.attributes),
                },
            }
        }
    }
    return ev
}

module.exports = { decompressEvent }
