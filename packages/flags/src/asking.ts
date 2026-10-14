/**
 * How a question asked for the flags object's Workflows failed: whether
 * another try may answer it, and the error as a point or a check keeps it.
 */

/** Whether a failed question may answer on another try: throttled, or the server's fault. */
export function mayAnswerLater(error: unknown): boolean {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status !== "number" || status === 429 || status >= 500;
}

/** An error as a point keeps it: the API's code and detail, or what was thrown. */
export function pointError(error: unknown): { code: string; detail: string } {
	const body = (error as { body?: { code?: unknown; detail?: unknown } } | null)?.body;
	if (body && typeof body.code === "string" && typeof body.detail === "string") {
		return { code: body.code, detail: body.detail };
	}
	return { code: "failed", detail: error instanceof Error ? error.message : String(error) };
}
