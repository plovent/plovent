/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/src/types/compression.ts.
 */

export const Compression = {
	GZipJS: "gzip-js",
	Base64: "base64",
} as const;

export type Compression = (typeof Compression)[keyof typeof Compression];
