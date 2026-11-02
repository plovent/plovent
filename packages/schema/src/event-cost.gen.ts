// Written by `pnpm bench:prices` from bench/src/month-model.ts. Do not edit.

/**
 * Ingest and a year's storage of a million events past every allowance of the
 * Workers Paid plan, at Cloudflare's list price: what a project's monthly
 * budget counts each stored event at (API.md §3.10).
 */
export const USD_PER_MILLION_EVENTS = 2.1374;

/**
 * A million of a recording's blocks taken and written past every allowance,
 * at list price: the request, its R2 write, its summary row piped and its
 * log lines, not what R2 keeps, which is counted by the bytes (API.md §3.10).
 * Modelled, not measured: the ingest lab sent no recordings.
 */
export const USD_PER_MILLION_RECORDING_BLOCKS = 5.135;
