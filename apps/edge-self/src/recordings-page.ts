/**
 * The recordings pages' own calls (API.md §9): the auth Worker signs a person
 * in and, for each call its player or list makes, a token for these routes
 * alone, five minutes long, `purpose: "recordings"`, its audience
 * `/v0/recordings`, carrying `session_recording:read` where the person's cap
 * holds it. It opens a recording, its blocks and its timeline, and the
 * recordings question at `/v0/query`: all that scope reads, and nothing else,
 * whatever else a token claims. No access token opens these as the person's,
 * as with the approval page's (`index.ts`, `approverOf`).
 */

import type { Caller } from "@plovent/api";
import { looksLikeJwt, type OAuthResource, verifyAccessToken } from "@plovent/mcp";

/** What the recordings pages' token reads, and all it reads. */
const READS = "session_recording:read";

/** The routes the recordings pages call: a recording's, and the recordings question. */
export const forRecordingsPage = (pathname: string): boolean =>
	pathname.startsWith("/v0/recordings/") || pathname === "/v0/query";

/** The audience the recordings pages' token is for, beside the MCP endpoint. */
export const recordingsAudience = (oauth: Pick<OAuthResource, "resource">): string =>
	new URL("/v0/recordings", oauth.resource).toString();

/**
 * The person a recordings page asks as, where its token verifies: limited,
 * and reading recordings alone. Null for any other token, which is then
 * taken as the route takes any.
 */
export async function recordingsViewerOf(
	request: Request,
	oauth: OAuthResource,
): Promise<Caller | null> {
	const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	if (!bearer || !looksLikeJwt(bearer)) return null;
	const claims = await verifyAccessToken(bearer, { ...oauth, resource: recordingsAudience(oauth) });
	if (!claims?.sub || claims.purpose !== "recordings") return null;
	const granted = (typeof claims.scope === "string" ? claims.scope : "").split(" ");
	return {
		id: `oauth:${claims.sub}`,
		label: typeof claims.name === "string" && claims.name !== "" ? claims.name : "a person",
		scopes: granted.includes(READS) ? [READS] : [],
		// It reads; it changes nothing, and so is held to every limit a change would be.
		template: "custom",
		limited: true,
		...(Array.isArray(claims.projects)
			? {
					projects: claims.projects.filter(
						(project): project is string => typeof project === "string",
					),
				}
			: {}),
	};
}
