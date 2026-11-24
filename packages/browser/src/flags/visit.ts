/*
 * The visit cookie as the page keeps it (API.md §5.46, `visits`;
 * `../cookie/visit.ts`): read for each `/flags` request while the visitor
 * may have their visit kept, written with what the deployment answers, and
 * removed at a no. The page's `document.cookie`; nothing where there is none.
 */

import { mergeVisitKept, readVisitCookie, type VisitKept, visitCookie } from "../cookie/visit.ts";

const pageCookies = (): { cookie: string } | undefined => {
	const document = (globalThis as { document?: { cookie?: unknown } }).document;
	return typeof document?.cookie === "string" ? (document as { cookie: string }) : undefined;
};

const secure = (): boolean =>
	(globalThis as { location?: { protocol?: string } }).location?.protocol === "https:";

/** What the visit cookie kept; undefined where there is none. */
export function keptVisit(projectToken: string): VisitKept | undefined {
	try {
		return readVisitCookie(pageCookies()?.cookie, projectToken);
	} catch {
		return undefined;
	}
}

/** What the deployment answered the visit keeps, laid over what it kept, where anything changed. */
export function keepVisit(projectToken: string, answered: Readonly<Record<string, unknown>>): void {
	const since: Record<string, string> = {};
	for (const [id, token] of Object.entries(answered)) {
		if (typeof token === "string") since[id] = token;
	}
	const kept = keptVisit(projectToken);
	if (Object.entries(since).every(([id, token]) => kept?.[id] === token)) return;
	try {
		const jar = pageCookies();
		if (jar) jar.cookie = visitCookie(projectToken, mergeVisitKept(kept, since), secure());
	} catch {
		// A page that refuses cookies keeps nothing: the next request draws again.
	}
}

/** The visit cookie removed, where it is set. */
export function forgetVisit(projectToken: string): void {
	try {
		const jar = pageCookies();
		if (jar && readVisitCookie(jar.cookie, projectToken) !== undefined) {
			jar.cookie = visitCookie(projectToken, null, secure());
		}
	} catch {
		// Nothing to remove.
	}
}
