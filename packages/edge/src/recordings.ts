/**
 * `/s/`: session replay's recordings, as PostHog's capture takes them and its
 * replay consumer keeps them (REPLAY.md §3): refused where capture refuses,
 * answered as capture answers, and each session's part of a request stored as
 * a block, its console lines and a summary row.
 */

import { type IngestDeps, keepsVisitor, personIdFor } from "@plovent/ingest";
import {
	type ConsoleLogSink,
	RecordingRequestError,
	type RecordingRowSink,
	type RecordingStore,
	readRecordings,
	recordingEvents,
	recordingSentAt,
	recordingToken,
	storeRecordings,
} from "@plovent/replay";
import {
	captureOk,
	type DecodeLimits,
	decodeJson,
	errorResponse,
	MAX_BATCH_EVENTS,
	quotaLimited,
	rateLimited,
	tooManyEvents,
	WireDecodeError,
} from "@plovent/wire-posthog";
import type { IngestLimits } from "./limits.ts";

/** Where a deployment keeps recordings: R2 for blocks, streams for rows and console lines. */
export interface RecordingsPort {
	store: RecordingStore;
	rows: RecordingRowSink;
	/** Without it, console lines are counted and not kept for search. */
	console?: ConsoleLogSink;
}

/**
 * 25 MiB sent, as PostHog's capture takes. 16 MiB once decoded: posthog-js
 * splits what it sends at about 6.3 MiB, and three seconds of one session
 * rarely carry two such parts.
 */
export const RECORDING_LIMITS: DecodeLimits = {
	body: 25 * 1024 * 1024,
	decoded: 16 * 1024 * 1024,
};

export async function handleRecordings(
	request: Request,
	deps: IngestDeps,
	recordings: RecordingsPort | undefined,
	limits?: IngestLimits,
): Promise<Response> {
	if (request.method !== "POST") return errorResponse(request, 405, "Method not allowed");
	try {
		const events = recordingEvents(await decodeJson(request, RECORDING_LIMITS));
		// As a capture request is counted (API.md §3.10): a browser sends a few at a time.
		if (events.length > MAX_BATCH_EVENTS) throw tooManyEvents(events.length);
		const tenant = await deps.tenants.byToken(recordingToken(events));
		if (!tenant) return errorResponse(request, 401, "Unknown project token");
		if (!tenant.enabled) return errorResponse(request, 403, "Project disabled");
		const limited = limits ? await limits.admit(tenant, request, events.length) : null;
		if (limited) return rateLimited(request, limited.retryAfter);

		// Not recording, or over quota: posthog-js pauses for 60 seconds on
		// this, where a refusal would make it drop what it holds. PostHog's
		// capture answers a project that does not record 200 and drops the
		// recordings later; this tells the SDK, which remote config also does.
		const settings = tenant.session_recording;
		if (!recordings || !settings || tenant.quota?.over_limit) {
			return quotaLimited(request, ["recordings"]);
		}

		// Past its budget (API.md §3.10), only the visitors its events keep:
		// the same one in `tenant.sample`, by distinct id, as ingest keeps.
		const sessions = readRecordings(events, request.headers.get("user-agent")).filter((session) =>
			keepsVisitor(tenant.project_id, session.distinctId, tenant.sample),
		);
		let stored: Awaited<ReturnType<typeof storeRecordings>>;
		try {
			stored = await storeRecordings(
				{
					projectId: tenant.project_id,
					personIdOf: (distinctId) => personIdFor(tenant.project_id, distinctId),
					settings,
					sessions,
					now: deps.clock.now(),
					sentAt: recordingSentAt(events, new URL(request.url).searchParams),
				},
				recordings,
			);
		} catch (error) {
			// What was written is written again over itself (REPLAY.md §4), so
			// the SDK's retry is safe: posthog-js retries any 5xx.
			console.error("recordings not stored", error);
			return errorResponse(request, 503, "transient error, please retry");
		}
		// Counted toward the project's monthly budget (API.md §3.10).
		if (stored.blocks > 0) {
			deps.meter.record(tenant.project_id, {
				events: 0,
				bytes_in: 0,
				do_touches: 0,
				recording_blocks: stored.blocks,
				recording_byte_months: stored.byteMonths,
			});
		}
		return captureOk(request);
	} catch (error) {
		if (error instanceof WireDecodeError || error instanceof RecordingRequestError) {
			return errorResponse(request, error.status, error.message);
		}
		throw error;
	}
}
