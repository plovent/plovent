/**
 * Which version of the Worker answered (health.ts): a module of its own, so
 * the main module answers it without loading the health object's code.
 */

/** Where the Worker says which version of it answered (`VERSION_PATHS.api` in scripts/smoke.ts). */
export const VERSION_PATH = "/_plovent/version";
/** The response header it says so in, as the auth Worker does on its OAuth metadata. */
export const VERSION_HEADER = "x-plovent-version";

/**
 * Which version answered, to anyone who asks `GET /_plovent/version`: its id
 * as JSON and in `x-plovent-version`, never cached; null for any other
 * request. What a deploy's checks ask before a version takes traffic and
 * once it has (`scripts/smoke.ts`): until a deploy has reached a location
 * the version before it answers there, so a check that passed said nothing
 * of the version asked for. An id opens nothing: `GET /v0/health` gives it
 * to a token as it is. Without the version binding, null and no header.
 */
export function versionAnswer(
	request: Request,
	version: Pick<WorkerVersionMetadata, "id"> | undefined,
): Response | null {
	if (request.method !== "GET" || !request.url.endsWith(VERSION_PATH)) return null;
	if (new URL(request.url).pathname !== VERSION_PATH) return null;
	return Response.json(
		{ id: version?.id ?? null },
		{
			headers: {
				"cache-control": "no-store",
				...(version?.id ? { [VERSION_HEADER]: version.id } : {}),
			},
		},
	);
}
