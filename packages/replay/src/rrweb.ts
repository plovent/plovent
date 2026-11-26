/**
 * What a recording's rrweb events mean for its summary: which are clicks,
 * key presses and mouse activity, the page each names, and, for mobile, how
 * the screen was captured.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `nodejs/src/ingestion/pipelines/sessionreplay/rrweb-types.ts`.
 */

import { withoutRouteLinksParam } from "@plovent/schema";

/** An rrweb event as it arrives: an object with a timestamp, the rest unchecked. */
export interface SnapshotEvent {
	timestamp: number;
	type?: unknown;
	data?: unknown;
	[field: string]: unknown;
}

export const EventType = {
	DomContentLoaded: 0,
	Load: 1,
	FullSnapshot: 2,
	IncrementalSnapshot: 3,
	Meta: 4,
	Custom: 5,
	Plugin: 6,
} as const;

export const IncrementalSource = {
	Mutation: 0,
	MouseMove: 1,
	MouseInteraction: 2,
	Scroll: 3,
	ViewportResize: 4,
	Input: 5,
	TouchMove: 6,
	MediaInteraction: 7,
	StyleSheetRule: 8,
	CanvasMutation: 9,
	Font: 10,
	Log: 11,
	Drag: 12,
	StyleDeclaration: 13,
	Selection: 14,
	AdoptedStyleSheet: 15,
} as const;

export const MouseInteraction = {
	MouseUp: 0,
	MouseDown: 1,
	Click: 2,
	ContextMenu: 3,
	DblClick: 4,
	Focus: 5,
	Blur: 6,
	TouchStart: 7,
	TouchMove_Departed: 8,
	TouchEnd: 9,
	TouchCancel: 10,
} as const;

/** A mobile recording's screens: pictures of them, or the views drawn as boxes. */
export type SnapshotMode = "screenshot" | "wireframe";

const CLICK_TYPES: readonly number[] = [
	MouseInteraction.Click,
	MouseInteraction.DblClick,
	MouseInteraction.TouchEnd,
	MouseInteraction.ContextMenu, // right click
];

const MOUSE_ACTIVITY_SOURCES: readonly number[] = [
	IncrementalSource.MouseInteraction,
	IncrementalSource.MouseMove,
	IncrementalSource.TouchMove,
];

const dataOf = (event: SnapshotEvent): Record<string, unknown> | undefined =>
	event.data !== null && typeof event.data === "object"
		? (event.data as Record<string, unknown>)
		: undefined;

function incremental(event: SnapshotEvent): Record<string, unknown> | undefined {
	return event.type === EventType.IncrementalSnapshot ? dataOf(event) : undefined;
}

export function isClick(event: SnapshotEvent): boolean {
	const data = incremental(event);
	return (
		data?.source === IncrementalSource.MouseInteraction &&
		CLICK_TYPES.includes(typeof data.type === "number" ? data.type : -1)
	);
}

export function isKeypress(event: SnapshotEvent): boolean {
	return incremental(event)?.source === IncrementalSource.Input;
}

export function isMouseActivity(event: SnapshotEvent): boolean {
	const source = incremental(event)?.source;
	return MOUSE_ACTIVITY_SOURCES.includes(typeof source === "number" ? source : -1);
}

/**
 * The page an event names: a Meta event's `href`, or a custom `$pageview`'s
 * or `$url_changed`'s `payload.href`; never a `$json_ld` one's.
 */
export function hrefFrom(event: SnapshotEvent): string | undefined {
	const data = dataOf(event);
	if (event.type === EventType.Custom && data?.tag === "$json_ld") return undefined;
	const meta = trimmed(data?.href);
	const payload = data?.payload;
	const custom =
		payload !== null && typeof payload === "object"
			? trimmed((payload as Record<string, unknown>).href)
			: undefined;
	return meta || custom || undefined;
}

/**
 * The event without a router's routes (`plv_rt`, API.md §5.62) in the page
 * it names, changed in place: a Meta event's `href`, and a custom event's
 * `payload.href`, the address a recording starts at or moves to. The
 * parameter lives in the page address alone, and no recording keeps it.
 */
export function withoutRouteHref(event: SnapshotEvent): void {
	const data = dataOf(event);
	const payload = data?.payload;
	for (const named of [data, payload]) {
		if (named === null || typeof named !== "object" || Array.isArray(named)) continue;
		const holder = named as Record<string, unknown>;
		const cut = withoutRouteLinksParam(holder.href);
		if (cut !== holder.href) holder.href = cut;
	}
}

function trimmed(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() : undefined;
}

/** A mobile event's capture mode, or null for one that does not show it. */
export function snapshotModeFrom(event: SnapshotEvent): SnapshotMode | null {
	const data = dataOf(event);
	if (event.type === EventType.FullSnapshot && Array.isArray(data?.wireframes)) {
		for (const wireframe of data.wireframes) {
			const mode = modeFromWireframe(wireframe);
			if (mode) return mode;
		}
	}
	if (event.type === EventType.IncrementalSnapshot && data?.source === IncrementalSource.Mutation) {
		for (const mutations of [data.adds, data.updates]) {
			if (!Array.isArray(mutations)) continue;
			for (const mutation of mutations) {
				const wireframe =
					mutation !== null && typeof mutation === "object"
						? (mutation as Record<string, unknown>).wireframe
						: undefined;
				const mode = modeFromWireframe(wireframe);
				if (mode) return mode;
			}
		}
	}
	return null;
}

function modeFromWireframe(value: unknown): SnapshotMode | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const wireframe = value as { id?: unknown; type?: unknown };
	if (typeof wireframe.id !== "number" || !Number.isFinite(wireframe.id)) return null;
	return wireframe.type === "screenshot" ? "screenshot" : "wireframe";
}
