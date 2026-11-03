// Written by `pnpm bench:prices` from bench/src/month-model.ts. Do not edit.

/**
 * Ingest and a year's storage of a million events past every allowance of the
 * Workers Paid plan, at Cloudflare's list price: what a project's monthly
 * budget counts each stored event at (API.md §3.10).
 */
export const USD_PER_MILLION_EVENTS = 2.1374;

/**
 * A million of a recording's blocks taken and written past every allowance,
 * at list price: the request and its CPU, its R2 write, its calls to the usage
 * object, its summary row and console lines piped, and their log lines, not
 * what R2 keeps, which is counted by the bytes (API.md §3.10). Measured on
 * plovent-test on 2026-11-03 (bench/src/features.ts, `REPLAY_BLOCK`).
 */
export const USD_PER_MILLION_RECORDING_BLOCKS = 5.3116;
