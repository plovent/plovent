/**
 * An OTel library's own attribute conventions, turned into PostHog's.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/otel/middleware/types.ts.
 */

import type { OtelEvent } from "../convert.ts";

export interface OtelLibraryMiddleware {
	/** A stable identifier (e.g. 'pydantic-ai', 'vercel-ai'). */
	name: string;

	/** Whether this middleware should handle the given event. */
	matches: (event: OtelEvent) => boolean;

	/** Transform library-specific attributes into PostHog's standard AI properties. */
	process: (event: OtelEvent, next: () => void) => void;
}
