/**
 * A project's IndexNow key as the deployment makes it (API.md §5.72): 32
 * lowercase hex characters, within IndexNow's 8 to 128 of letters, digits
 * and dashes (indexnow.org's documentation, read 2026-12-13). Public by
 * design: the site serves it at `/<key>.txt`.
 */

/** An IndexNow key as the deployment makes one. */
export const INDEXNOW_KEY = /^[0-9a-f]{32}$/u;
