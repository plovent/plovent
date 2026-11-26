/**
 * The props editor's frame (API.md §5.67): what the app hears from the
 * site's page, and says to it. The page runs the editor's script the site's
 * Worker serves its session (`@plovent/worker`'s `editor.ts`), which says
 * which slots the page has and which one the person clicked, and outlines
 * the one the app highlights. A message is heard only from the frame's own
 * window, from the site's origin, said as the script says it: any other
 * window, origin or shape is not one. The app tells the frame by its
 * origin alone, never `*`.
 */

export const EDITOR_SOURCE = "plovent-editor";

/** A slot as the page lays it out. */
export interface FrameSlot {
	slot: string;
	spec: string | null;
	top: number;
	height: number;
}

/** What the frame says. */
export type FrameMessage =
	| { type: "ready"; path: string }
	| { type: "slots"; path: string; slots: FrameSlot[] }
	| { type: "select"; slot: string };

const SLOT_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A message from the editor's frame, or null where it is not one: sent by
 * the frame's own window, from the site's origin, in the script's shape.
 */
export function frameMessage(
	event: { source: unknown; origin: string; data: unknown },
	frame: unknown,
	siteOrigin: string,
): FrameMessage | null {
	if (frame === null || frame === undefined || event.source !== frame) return null;
	if (event.origin !== siteOrigin) return null;
	const data = event.data;
	if (!isRecord(data) || data.source !== EDITOR_SOURCE) return null;
	const path = typeof data.path === "string" ? data.path.slice(0, 2000) : "/";
	switch (data.type) {
		case "ready":
			return { type: "ready", path };
		case "select":
			return typeof data.slot === "string" && SLOT_KEY.test(data.slot)
				? { type: "select", slot: data.slot }
				: null;
		case "slots": {
			if (!Array.isArray(data.slots)) return null;
			const slots: FrameSlot[] = [];
			for (const one of data.slots.slice(0, 200)) {
				if (!isRecord(one) || typeof one.slot !== "string" || !SLOT_KEY.test(one.slot)) continue;
				slots.push({
					slot: one.slot,
					spec: typeof one.spec === "string" ? one.spec.slice(0, 128) : null,
					top: typeof one.top === "number" && Number.isFinite(one.top) ? one.top : 0,
					height: typeof one.height === "number" && Number.isFinite(one.height) ? one.height : 0,
				});
			}
			return { type: "slots", path, slots };
		}
		default:
			return null;
	}
}

/** Tells the frame which slot to outline: to the site's origin alone. */
export function highlight(
	frame: { postMessage(message: unknown, targetOrigin: string): void } | null | undefined,
	siteOrigin: string,
	slot: string | null,
): void {
	frame?.postMessage({ source: EDITOR_SOURCE, type: "highlight", slot }, siteOrigin);
}

/** The site's page a session opens: a whole URL, `https:` or this machine's `http:`; null for anything else. */
export function pageUrlOf(text: string, host?: string): URL | null {
	const trimmed = text.trim();
	if (trimmed === "") return null;
	let url: URL;
	try {
		url = new URL(trimmed.startsWith("/") && host ? `https://${host}${trimmed}` : trimmed);
	} catch {
		return null;
	}
	const local = /^(?:localhost|127\.0\.0\.1|\[::1\])$|\.localhost$/u.test(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
	if (url.username !== "" || url.password !== "") return null;
	return url;
}

/**
 * A site as a person types it, as its origin: a whole address or a host
 * alone, taken as `https:`; whatever path came with it left off. Null for
 * what `pageUrlOf` opens no page of.
 */
export function siteOriginOf(text: string): string | null {
	const trimmed = text.trim();
	if (trimmed === "") return null;
	const whole = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
	return pageUrlOf(whole)?.origin ?? null;
}
