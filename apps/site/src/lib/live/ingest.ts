/**
 * What an ingest Worker answers to a Capture V1 batch, decided in the page.
 *
 * The landing page runs `@plovent/browser` for real, but has no deployment to
 * send to yet, so its `fetch` answers here instead: every event in the batch
 * gets `ok`, keyed by its uuid, which is the shape the client reads back
 * (packages/browser/src/capture-v1.ts).
 */

export interface CaptureV1Event {
	readonly uuid: string;
	readonly event: string;
}

export interface CaptureV1Answer {
	readonly results: Record<string, { readonly result: "ok" }>;
	readonly events: readonly CaptureV1Event[];
}

/** Answers one Capture V1 envelope, `{"created_at": …, "batch": [...]}`. */
export const answerBatch = (body: string): CaptureV1Answer => {
	const envelope: unknown = JSON.parse(body);
	const batch =
		typeof envelope === "object" &&
		envelope !== null &&
		"batch" in envelope &&
		Array.isArray(envelope.batch)
			? envelope.batch
			: [];
	const events: CaptureV1Event[] = [];
	const results: Record<string, { readonly result: "ok" }> = {};
	for (const item of batch) {
		if (typeof item !== "object" || item === null) continue;
		const { uuid, event } = item as Record<string, unknown>;
		if (typeof uuid !== "string" || typeof event !== "string") continue;
		results[uuid] = { result: "ok" };
		events.push({ uuid, event });
	}
	return { results, events };
};

/** The request body as text, gunzipping it when the client compressed it. */
export const readBody = async (body: BodyInit | null | undefined): Promise<string> => {
	if (typeof body === "string") return body;
	if (!body) return "";
	const stream = new Response(body).body;
	if (!stream) return "";
	return new Response(stream.pipeThrough(new DecompressionStream("gzip"))).text();
};
