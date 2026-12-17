/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 904f80264e6788cdaf4514fd225b71e59b402632,
 * frontend/src/scenes/session-recordings/player/snapshot-processing/
 * process-all-snapshots.test.ts: its "synthetic full snapshot creation" and
 * "screenshot frames as attribute mutations" cases, run through Plovent's
 * reading of an event (`readEvent`, events.ts) and `ScreenshotFrames`
 * (frames.ts), behind stand-ins with PostHog's names, so the cases read as
 * PostHog's do.
 *
 * Changed for Plovent: the stand-ins; Vitest for Jest; `?.` where a case
 * reads an item of a list, and `findLast` for a filter's last, for the
 * stricter types and lint; "leaves web recordings
 * untouched" run over a small recording of Plovent's own, in place of
 * PostHog's 1 MB perf fixture. Four cases expect no meta where PostHog's
 * comes from its viewport fallback, which frames.ts leaves out: two full
 * snapshots of wireframes, with no screenshot to size a meta from, and the
 * two that check a meta is not sized from an image or from a screenshot
 * without a size. Its other blocks are its parsing, its detection of a
 * mobile recording, and the checks events.ts ports and tests.
 */

import { IncrementalSource, MouseInteractions } from "@rrweb/types";
import { describe, expect, it } from "vitest";
import { type RecordedEvent, readEvent } from "../events.ts";
import { ScreenshotFrames } from "./frames.ts";

type RecordingSnapshot = RecordedEvent & { windowId: number };
type SessionRecordingSnapshotSource = { source: string; blob_key: string };

const keyForSource = (source: SessionRecordingSnapshotSource): string =>
	`${source.source}-${source.blob_key}`;

/**
 * PostHog's `parseEncodedSnapshots`, for lines of `{ window_id, data }`: each
 * event as Plovent's player reads it, its window numbered as PostHog's
 * registry numbers them, from 1 in the order first seen.
 */
async function parseEncodedSnapshots(
	items: string[],
	_sessionId: string,
): Promise<RecordingSnapshot[]> {
	const windows = new Map<string, number>();
	const parsed: RecordingSnapshot[] = [];
	for (const item of items) {
		const { window_id, data } = JSON.parse(item) as { window_id: string; data: unknown[] };
		if (!windows.has(window_id)) windows.set(window_id, windows.size + 1);
		const windowId = windows.get(window_id) as number;
		for (const raw of data) for (const event of readEvent(raw)) parsed.push({ ...event, windowId });
	}
	return parsed;
}

/**
 * PostHog's `processAllSnapshots`: each source a block, in order, through one
 * recording's `ScreenshotFrames`. Its cache and viewport are not Plovent's.
 */
async function processAllSnapshots(
	sources: SessionRecordingSnapshotSource[],
	snapshotsBySource: Record<string, { snapshots: RecordingSnapshot[] }>,
	_cache: unknown,
	_viewportForTimestamp: unknown,
	_sessionId: string,
): Promise<RecordingSnapshot[]> {
	const frames = new ScreenshotFrames();
	const result: RecordingSnapshot[] = [];
	for (const source of sources) {
		const snapshots = snapshotsBySource[keyForSource(source)]?.snapshots ?? [];
		const lines = [...snapshots]
			.sort((a, b) => a.timestamp - b.timestamp)
			.map(({ windowId, ...event }) => ({ windowId: String(windowId), event }));
		for (const { windowId, event } of frames.block(lines))
			result.push({ ...event, windowId: Number(windowId) });
	}
	return result.sort((a, b) => a.timestamp - b.timestamp);
}

/** A web recording: its meta, its page, the pointer moving and a mutation. */
const webRecording = JSON.stringify({
	window_id: "web-window",
	data: [
		{ type: 4, timestamp: 1000, data: { href: "https://example.com/", width: 1280, height: 800 } },
		{
			type: 2,
			timestamp: 1001,
			data: {
				node: {
					type: 0,
					id: 1,
					childNodes: [
						{
							type: 2,
							tagName: "html",
							id: 2,
							attributes: {},
							childNodes: [{ type: 2, tagName: "body", id: 3, attributes: {}, childNodes: [] }],
						},
					],
				},
				initialOffset: { top: 0, left: 0 },
			},
		},
		{
			type: 3,
			timestamp: 1500,
			data: { source: 1, positions: [{ x: 10, y: 20, id: 3, timeOffset: 0 }] },
		},
		{
			type: 3,
			timestamp: 2000,
			data: {
				source: 0,
				adds: [{ parentId: 3, nextId: null, node: { type: 3, textContent: "hello", id: 4 } }],
				removes: [],
				texts: [],
				attributes: [],
			},
		},
	],
});

describe("process all snapshots", () => {
	describe("synthetic full snapshot creation", () => {
		it("creates synthetic full snapshot when mobile recording starts with incremental snapshot", async () => {
			const sessionId = "test-mobile-session";

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 3,
						timestamp: 1000,
						data: {
							source: 0,
							updates: [
								{
									wireframe: {
										id: 12345,
										type: "screenshot",
										base64: "data:image/webp;base64,test",
										width: 400,
										height: 800,
										x: 0,
										y: 0,
									},
								},
							],
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);

			// In the new single-loop model, synthetic/Meta injection happens in processAllSnapshots, not parse
			// So parsed should contain only the original incremental
			expect(parsed).toHaveLength(1);
			expect(parsed[0]?.type).toBe(3);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			expect(results.length).toBeGreaterThanOrEqual(2);
			expect(results[0]?.windowId).toBe(1);

			const hasFullSnapshot = results.some((r) => r.type === 2);
			const hasIncrementalSnapshot = results.some((r) => r.type === 3);
			expect(hasFullSnapshot).toBe(true);
			expect(hasIncrementalSnapshot).toBe(true);

			const fullSnapshot = results.find((r) => r.type === 2);
			const incrementalSnapshot = results.find((r) => r.type === 3);
			expect(fullSnapshot?.timestamp).toBe(999);
			expect(incrementalSnapshot?.timestamp).toBe(1000);
		});

		it("does not create synthetic snapshot when mobile recording starts with full snapshot", async () => {
			const sessionId = "test-mobile-session";

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 2,
						timestamp: 1000,
						data: {
							wireframes: [
								{
									type: "screenshot",
									base64: "data:image/webp;base64,test",
									width: 400,
									height: 800,
								},
							],
							initialOffset: { top: 0, left: 0 },
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);
			expect(parsed).toHaveLength(1);
			expect(parsed[0]?.type).toBe(2);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			expect(results.length).toBeGreaterThanOrEqual(2); // Meta + Full
			expect(results[0]?.windowId).toBe(1);

			const fullSnapshots = results.filter((r) => r.type === 2);
			expect(fullSnapshots).toHaveLength(1);
			expect(fullSnapshots[0]?.timestamp).toBe(1000);
		});

		it("extracts dimensions from mobile snapshot when viewportForTimestamp returns undefined", async () => {
			const sessionId = "test-mobile-no-viewport";

			const snapshotJson = JSON.stringify({
				window_id: "mobile-window",
				data: [
					{
						type: 2,
						timestamp: 1000,
						data: {
							wireframes: [
								{
									id: 12345,
									type: "screenshot",
									base64: "data:image/webp;base64,test",
									width: 375,
									height: 667,
								},
							],
							initialOffset: { top: 0, left: 0 },
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);
			expect(parsed).toHaveLength(1);
			expect(parsed[0]?.type).toBe(2);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			// viewportForTimestamp returns undefined - should extract from mobile snapshot
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => undefined,
				sessionId,
			);

			expect(results.length).toBeGreaterThanOrEqual(2);

			const metaEvents = results.filter((r) => r.type === 4);
			expect(metaEvents.length).toBeGreaterThan(0);

			const firstMeta = metaEvents[0];
			expect(firstMeta?.data).toEqual({
				width: 375,
				height: 667,
				href: "unknown",
			});
			expect(firstMeta?.windowId).toBe(1);
		});

		it("prefers mobile snapshot dimensions over viewportForTimestamp for mobile data", async () => {
			const sessionId = "test-mobile-prefer-snapshot";

			const snapshotJson = JSON.stringify({
				window_id: "mobile-window",
				data: [
					{
						type: 2,
						timestamp: 1000,
						data: {
							wireframes: [
								{
									id: 12345,
									type: "screenshot",
									base64: "data:image/webp;base64,test",
									width: 375,
									height: 667,
								},
							],
							initialOffset: { top: 0, left: 0 },
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);
			expect(parsed).toHaveLength(1);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			// viewportForTimestamp returns different dimensions - should use snapshot dimensions
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "999", height: "999", href: "https://wrong.com" }),
				sessionId,
			);

			const metaEvents = results.filter((r) => r.type === 4);
			expect(metaEvents.length).toBeGreaterThan(0);

			// Should use dimensions from mobile snapshot, not from viewportForTimestamp
			const firstMeta = metaEvents[0];
			expect(firstMeta?.data).toEqual({
				width: 375,
				height: 667,
				href: "unknown",
			});
		});

		it("does not create synthetic snapshot for web recordings", async () => {
			const sessionId = "test-web-session";

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 3,
						timestamp: 1000,
						data: {
							source: 0,
							adds: [],
							removes: [],
							texts: [],
							attributes: [],
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);
			expect(parsed).toHaveLength(1);
			expect(parsed[0]?.windowId).toBe(1);
			expect(parsed[0]?.type).toBe(3);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "100", height: "100", href: "https://example.com" }),
				sessionId,
			);

			// Web events should not generate synthetic full
			const hasFullSnapshot = results.some((r) => r.type === 2);
			expect(hasFullSnapshot).toBe(false);
		});

		it("creates synthetic snapshot with correct windowId from original event", async () => {
			const sessionId = "test-mobile-session";

			const snapshotJson = JSON.stringify({
				window_id: "custom-window-123",
				data: [
					{
						type: 3,
						timestamp: 2000,
						data: {
							source: 0,
							updates: [
								{
									wireframe: {
										id: 12345,
										type: "screenshot",
										base64: "data:image/webp;base64,test",
										width: 400,
										height: 800,
									},
								},
							],
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const result = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			result.forEach((event) => {
				expect(event.windowId).toBe(1);
			});

			const fullSnapshot = result.find((r) => r.type === 2);
			expect(fullSnapshot?.timestamp).toBe(1999);
		});

		it("keeps a synthetic full for each screenshot update when the wireframe id changes", async () => {
			const sessionId = "test-mobile-session";

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 3,
						timestamp: 1000,
						data: {
							source: 0,
							updates: [
								{
									wireframe: {
										id: 12345,
										type: "screenshot",
										base64: "data:image/webp;base64,test",
										width: 400,
										height: 800,
									},
								},
							],
						},
					},
					{
						type: 3,
						timestamp: 2000,
						data: {
							source: 0,
							updates: [
								{
									wireframe: {
										id: 12346,
										type: "screenshot",
										base64: "data:image/webp;base64,test",
										width: 400,
										height: 800,
									},
								},
							],
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			const fullSnapshots = results.filter((r) => r.type === 2);
			expect(fullSnapshots).toHaveLength(2);
			expect(fullSnapshots[0]?.timestamp).toBe(999);
			expect(fullSnapshots[1]?.timestamp).toBe(1999);

			const incrementalSnapshots = results.filter((r) => r.type === 3);
			expect(incrementalSnapshots).toHaveLength(2);
			expect(incrementalSnapshots[0]?.timestamp).toBe(1000);
			expect(incrementalSnapshots[1]?.timestamp).toBe(2000);
		});

		it("keeps the touch target node in the synthetic full snapshot before a screenshot update", async () => {
			const sessionId = "test-mobile-touch-target";
			const screenshot = {
				id: 12345,
				type: "screenshot",
				base64: "data:image/webp;base64,first",
				width: 400,
				height: 800,
				x: 0,
				y: 0,
			};

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{ type: 4, timestamp: 1000, data: { href: "", width: 400, height: 800 } },
					{
						type: 2,
						timestamp: 1000,
						data: { wireframes: [screenshot], initialOffset: { top: 0, left: 0 } },
					},
					{
						type: 3,
						timestamp: 2000,
						data: {
							source: 0,
							// a new wireframe id keeps the synthetic full instead of a src swap
							updates: [
								{
									wireframe: { ...screenshot, id: 54321, base64: "data:image/webp;base64,second" },
								},
							],
						},
					},
					{
						type: 3,
						timestamp: 2200,
						data: {
							source: IncrementalSource.MouseInteraction,
							type: MouseInteractions.TouchStart,
							id: 0,
							x: 100,
							y: 200,
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			const touch = results.find(
				(r) => r.type === 3 && (r.data as any).source === IncrementalSource.MouseInteraction,
			);
			const fullSnapshotBeforeTouch = results.findLast(
				(r) => r.type === 2 && touch && r.timestamp < touch.timestamp,
			);
			const nodeIds = (node: any): number[] => [
				node.id,
				...(node.childNodes ?? []).flatMap(nodeIds),
			];
			const touchTargetId = (touch?.data as any)?.id;
			const fullSnapshotNode = (fullSnapshotBeforeTouch?.data as any)?.node;

			expect(fullSnapshotBeforeTouch?.timestamp).toBe(1999);
			expect(nodeIds(fullSnapshotNode)).toContain(touchTargetId);
		});

		it("does not synthesize a full snapshot when a mutation adds an image wireframe", async () => {
			const sessionId = "test-mobile-session";

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 2,
						timestamp: 1000,
						data: {
							wireframes: [
								{
									id: 1,
									type: "text",
									text: "hello",
									width: 400,
									height: 800,
									x: 0,
									y: 0,
								},
							],
							initialOffset: { top: 0, left: 0 },
						},
					},
					{
						type: 3,
						timestamp: 2000,
						data: {
							source: 0,
							adds: [
								{
									parentId: 1,
									wireframe: {
										id: 2,
										type: "image",
										base64: "data:image/png;base64,icon",
										width: 32,
										height: 32,
										x: 0,
										y: 0,
									},
								},
							],
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			const fullSnapshots = results.filter((r) => r.type === 2);
			expect(fullSnapshots).toHaveLength(1);
			expect(fullSnapshots[0]?.timestamp).toBe(1000);
			expect(JSON.stringify(fullSnapshots[0]?.data)).toContain("hello");

			const incrementalSnapshots = results.filter((r) => r.type === 3);
			expect(incrementalSnapshots).toHaveLength(1);
			expect(incrementalSnapshots[0]?.timestamp).toBe(2000);
		});

		it("does not patch meta from an image wireframe at the root of a full snapshot", async () => {
			const sessionId = "test-mobile-session";

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 2,
						timestamp: 1000,
						data: {
							wireframes: [
								{
									id: 2,
									type: "image",
									base64: "data:image/png;base64,icon",
									width: 32,
									height: 32,
									x: 0,
									y: 0,
								},
							],
							initialOffset: { top: 0, left: 0 },
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			const meta = results.find((r) => r.type === 4);
			// Plovent: no meta at all, where PostHog's comes from its viewport fallback, not the image.
			expect(meta).toBeUndefined();
		});

		it("does not patch meta from a screenshot wireframe without dimensions", async () => {
			const sessionId = "test-mobile-session";

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 2,
						timestamp: 1000,
						data: {
							wireframes: [
								{
									id: 2,
									type: "screenshot",
									base64: "data:image/webp;base64,test",
									x: 0,
									y: 0,
								},
							],
							initialOffset: { top: 0, left: 0 },
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			const meta = results.find((r) => r.type === 4);
			// Plovent: no meta at all, where PostHog's comes from its viewport fallback, not the image.
			expect(meta).toBeUndefined();
		});

		it("transforms mobile event data during parsing", async () => {
			const sessionId = "test-mobile-session";

			const mobileEventData = {
				source: 0,
				updates: [
					{
						wireframe: {
							id: 12345,
							type: "screenshot",
							base64: "data:image/webp;base64,original-data",
							width: 400,
							height: 800,
						},
					},
				],
			};

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 3,
						timestamp: 1000,
						data: mobileEventData,
					},
				],
			});

			const result = await parseEncodedSnapshots([snapshotJson], sessionId);

			const transformedEvent = result.find((r) => r.type === 3 && r.timestamp === 1000);
			expect(transformedEvent).toBeTruthy();
			// After transformation, wireframe updates become mutation adds with img nodes
			expect(transformedEvent?.data).toMatchObject({
				source: 0,
				adds: expect.arrayContaining([
					expect.objectContaining({
						node: expect.objectContaining({
							tagName: "img",
							attributes: expect.objectContaining({
								"data-rrweb-id": 12345,
								width: 400,
								height: 800,
							}),
						}),
					}),
				]),
			});
		});

		it("synthetic full snapshot for mobile incremental includes img node for dimension extraction", async () => {
			const sessionId = "test-synthetic-with-img";

			const snapshotJson = JSON.stringify({
				window_id: "mobile-window",
				data: [
					{
						type: 3,
						timestamp: 1000,
						data: {
							source: 0,
							updates: [
								{
									wireframe: {
										id: 12345,
										type: "screenshot",
										base64: "data:image/webp;base64,test",
										width: 414,
										height: 896,
									},
								},
							],
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([snapshotJson], sessionId);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const results = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => undefined,
				sessionId,
			);

			const syntheticFull = results.find((r) => r.type === 2 && r.timestamp === 999);
			expect(syntheticFull).toBeTruthy();

			const metaEvents = results.filter((r) => r.type === 4);
			expect(metaEvents.length).toBeGreaterThan(0);

			const firstMeta = metaEvents[0];
			expect(firstMeta?.data).toEqual({
				width: 414,
				height: 896,
				href: "unknown",
			});
			expect(firstMeta?.windowId).toBe(1);
		});

		it("handles edge cases gracefully", async () => {
			const sessionId = "test-edge-cases";

			const emptyWireframesJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 3,
						timestamp: 1000,
						data: {
							source: 0,
							updates: [
								{
									wireframe: {
										type: "screenshot",
										base64: "",
										width: 0,
										height: 0,
									},
								},
							],
						},
					},
				],
			});

			const parsed = await parseEncodedSnapshots([emptyWireframesJson], sessionId);

			const key = keyForSource({ source: "blob_v2", blob_key: "0" } as any);
			const result = await processAllSnapshots(
				[{ source: "blob_v2", blob_key: "0" } as any],
				{ [key]: { snapshots: parsed } } as any,
				{ snapshots: {} },
				() => ({ width: "400", height: "800", href: "https://example.com" }),
				sessionId,
			);

			// Edge case wireframes (empty base64, zero dimensions) produce placeholder divs,
			// not img nodes, so no synthetic full snapshot is created — but processing doesn't crash
			expect(result.length).toBeGreaterThan(0);
			const hasFullSnapshot = result.some((r) => r.type === 2);
			expect(hasFullSnapshot).toBe(false);
		});

		it("handles missing windowId gracefully", async () => {
			const sessionId = "test-missing-windowid";

			const snapshotJson = JSON.stringify({
				window_id: "1",
				data: [
					{
						type: 3,
						timestamp: 1000,
						data: {
							source: 0,
							updates: [{ wireframe: { type: "screenshot" } }],
						},
					},
				],
			});

			const result = await parseEncodedSnapshots([snapshotJson], sessionId);

			expect(result.length).toBeGreaterThan(0);
			result.forEach((event) => {
				expect(event.windowId).toBe(1);
			});
		});
	});

	describe("screenshot frames as attribute mutations", () => {
		// Flutter and iOS send every screenshot as a full snapshot; rebuilding the document for each one
		// flashes white in WebKit, so same-size frames after the first become a src update of the same img.
		const sessionId = "test-screenshot-session";
		const viewport = (): { width: string; height: string; href: string } => ({
			width: "400",
			height: "800",
			href: "https://example.com",
		});

		const screenshotWireframe = (
			base64: string,
			overrides: Record<string, unknown> = {},
		): Record<string, unknown> => ({
			id: 12345,
			type: "screenshot",
			base64,
			width: 400,
			height: 800,
			x: 0,
			y: 0,
			style: {},
			...overrides,
		});

		const screenshotFull = (
			timestamp: number,
			base64: string,
			overrides: Record<string, unknown> = {},
		): Record<string, unknown> => ({
			type: 2,
			timestamp,
			data: {
				wireframes: [screenshotWireframe(base64, overrides)],
				initialOffset: { top: 0, left: 0 },
			},
		});

		const screenshotUpdate = (
			timestamp: number,
			base64: string,
			overrides: Record<string, unknown> = {},
		): Record<string, unknown> => ({
			type: 3,
			timestamp,
			data: { source: 0, updates: [{ wireframe: screenshotWireframe(base64, overrides) }] },
		});

		const textFull = (timestamp: number): Record<string, unknown> => ({
			type: 2,
			timestamp,
			data: {
				wireframes: [
					{ id: 12345, type: "text", text: "hello", width: 400, height: 800, x: 0, y: 0 },
				],
				initialOffset: { top: 0, left: 0 },
			},
		});

		const processWindows = async (
			windows: Record<string, Record<string, unknown>[]>,
			blobKey = "0",
		): Promise<RecordingSnapshot[]> => {
			const lines = Object.entries(windows).map(([windowId, data]) =>
				JSON.stringify({ window_id: windowId, data }),
			);
			const parsed = await parseEncodedSnapshots(lines, sessionId);
			const source = { source: "blob_v2", blob_key: blobKey } as SessionRecordingSnapshotSource;
			return processAllSnapshots(
				[source],
				{ [keyForSource(source)]: { snapshots: parsed } },
				{ snapshots: {} },
				viewport,
				sessionId,
			);
		};

		const process = (data: Record<string, unknown>[]): Promise<RecordingSnapshot[]> =>
			processWindows({ "1": data });

		const eventTypes = (results: RecordingSnapshot[]): number[] => results.map((r) => r.type);

		it("turns consecutive same-size screenshots into one full snapshot and attribute mutations", async () => {
			const results = await process([
				screenshotFull(1000, "data:image/webp;base64,one"),
				screenshotFull(2000, "data:image/webp;base64,two"),
				screenshotFull(3000, "data:image/webp;base64,two"),
				screenshotFull(4000, "data:image/webp;base64,three"),
			]);

			expect(eventTypes(results)).toEqual([4, 2, 3, 3, 3]);
			expect(results[0]?.timestamp).toBe(1000);
			expect(results[1]?.timestamp).toBe(1000);
			expect(results[2]).toEqual({
				type: 3,
				timestamp: 2000,
				windowId: 1,
				data: {
					source: IncrementalSource.Mutation,
					texts: [],
					attributes: [
						{
							id: 12345,
							attributes: {
								src: "data:image/webp;base64,two",
								width: "400",
								height: "800",
								style: expect.any(String),
								"data-posthog-screenshot": "true",
							},
						},
					],
					removes: [],
					adds: [],
				},
			});
			expect((results[3]?.data as any)?.attributes[0]?.attributes.src).toBe(
				"data:image/webp;base64,two",
			);
			expect((results[4]?.data as any)?.attributes[0]?.attributes.src).toBe(
				"data:image/webp;base64,three",
			);
		});

		it("keeps the first screenshot of every source as a full snapshot with a meta", async () => {
			const sourceOne = await processWindows(
				{
					"1": [
						screenshotFull(1000, "data:image/webp;base64,one"),
						screenshotFull(2000, "data:image/webp;base64,two"),
					],
				},
				"0",
			);
			const sourceTwo = await processWindows(
				{
					"1": [
						screenshotFull(3000, "data:image/webp;base64,three"),
						screenshotFull(4000, "data:image/webp;base64,four"),
					],
				},
				"1",
			);

			expect(eventTypes(sourceOne)).toEqual([4, 2, 3]);
			expect(eventTypes(sourceTwo)).toEqual([4, 2, 3]);
		});

		it("goes back to a full snapshot when the screenshot size changes", async () => {
			const results = await process([
				screenshotFull(1000, "data:image/webp;base64,one"),
				screenshotFull(2000, "data:image/webp;base64,two"),
				screenshotFull(3000, "data:image/webp;base64,three", { width: 800, height: 400 }),
				screenshotFull(4000, "data:image/webp;base64,four", { width: 800, height: 400 }),
			]);

			expect(eventTypes(results)).toEqual([4, 2, 3, 4, 2, 3]);
			expect(results[3]?.data).toEqual({ width: 800, height: 400, href: "unknown" });
		});

		it("goes back to a full snapshot when the screenshot wireframe id changes", async () => {
			const results = await process([
				screenshotFull(1000, "data:image/webp;base64,one"),
				screenshotFull(2000, "data:image/webp;base64,two", { id: 54321 }),
				screenshotFull(3000, "data:image/webp;base64,three", { id: 54321 }),
			]);

			expect(eventTypes(results)).toEqual([4, 2, 4, 2, 3]);
			expect((results[4]?.data as any)?.attributes[0]?.id).toBe(54321);
		});

		it("tracks screenshots per window", async () => {
			const results = await processWindows({
				"1": [
					screenshotFull(1000, "data:image/webp;base64,one"),
					screenshotFull(3000, "data:image/webp;base64,three"),
				],
				"2": [
					screenshotFull(2000, "data:image/webp;base64,two"),
					screenshotFull(4000, "data:image/webp;base64,four"),
				],
			});

			expect(results.map((r) => [r.windowId, r.type])).toEqual([
				[1, 4],
				[1, 2],
				[2, 4],
				[2, 2],
				[1, 3],
				[2, 3],
			]);
		});

		it("goes back to a full snapshot after a meta event", async () => {
			const results = await process([
				screenshotFull(1000, "data:image/webp;base64,one"),
				{ type: 4, timestamp: 2000, data: { width: 400, height: 800, href: "screen-two" } },
				screenshotFull(3000, "data:image/webp;base64,two"),
				screenshotFull(4000, "data:image/webp;base64,three"),
			]);

			expect(eventTypes(results)).toEqual([4, 2, 4, 2, 3]);
			expect(results[2]?.data).toEqual({ width: 400, height: 800, href: "screen-two" });
		});

		it("goes back to a full snapshot after a full snapshot that is not just a screenshot", async () => {
			const results = await process([
				screenshotFull(1000, "data:image/webp;base64,one"),
				textFull(2000),
				screenshotFull(3000, "data:image/webp;base64,two"),
				screenshotFull(4000, "data:image/webp;base64,three"),
			]);

			// Plovent: no meta before the wireframe's full snapshot (PostHog's: [4, 2, 4, 2, 4, 2, 3]).
			expect(eventTypes(results)).toEqual([4, 2, 2, 4, 2, 3]);
		});

		it("turns android screenshot updates after the first into attribute mutations", async () => {
			const results = await process([
				screenshotUpdate(1000, "data:image/webp;base64,one"),
				screenshotUpdate(2000, "data:image/webp;base64,two"),
				screenshotUpdate(3000, "data:image/webp;base64,three"),
			]);

			expect(eventTypes(results)).toEqual([4, 2, 3, 3, 3]);
			expect(results[1]?.timestamp).toBe(999);
			// the first update still replaces the img the synthetic full snapshot drew
			expect((results[2]?.data as any)?.adds).toHaveLength(1);
			expect((results[3]?.data as any)?.adds).toEqual([]);
			expect((results[3]?.data as any)?.attributes).toEqual([
				{
					id: 12345,
					attributes: {
						src: "data:image/webp;base64,two",
						width: "400",
						height: "800",
						style: expect.any(String),
						"data-posthog-screenshot": "true",
					},
				},
			]);
			expect((results[4]?.data as any)?.attributes[0]?.attributes.src).toBe(
				"data:image/webp;base64,three",
			);
		});

		it("keeps the synthetic full for an android update that carries more than the screenshot", async () => {
			const withText = screenshotUpdate(2000, "data:image/webp;base64,two");
			(withText.data as any).updates.push({
				parentId: 5,
				wireframe: { id: 777, type: "text", text: "hello", width: 100, height: 20, x: 0, y: 0 },
			});
			const results = await process([
				screenshotUpdate(1000, "data:image/webp;base64,one"),
				withText,
			]);

			expect(eventTypes(results)).toEqual([4, 2, 3, 2, 3]);
		});

		it("leaves web recordings untouched", async () => {
			const source = { source: "blob_v2", blob_key: "0" } as SessionRecordingSnapshotSource;
			const snapshots = await parseEncodedSnapshots([webRecording], sessionId);
			const results = await processAllSnapshots(
				[source],
				{ [keyForSource(source)]: { snapshots: [...snapshots] } },
				{ snapshots: {} },
				viewport,
				sessionId,
			);

			expect(results).toEqual(snapshots);
		});

		it.each([
			[
				"a null child node",
				{
					type: 2,
					tagName: "html",
					id: 2,
					attributes: {},
					childNodes: [{ type: 2, tagName: "body", id: 3, attributes: {}, childNodes: [null] }],
				},
			],
			[
				"a non-array childNodes",
				{ type: 2, tagName: "html", id: 2, attributes: {}, childNodes: "H4sI_truncated" },
			],
		])("keeps a full snapshot with %s instead of throwing", async (_label, html) => {
			const results = await process([
				{
					type: 4,
					timestamp: 1000,
					data: { width: 400, height: 800, href: "https://example.com" },
				},
				{
					type: 2,
					timestamp: 1000,
					data: {
						node: { type: 0, id: 1, childNodes: [html] },
						initialOffset: { top: 0, left: 0 },
					},
				},
			]);

			expect(eventTypes(results)).toEqual([4, 2]);
		});

		it("leaves wireframe mode mobile recordings untouched", async () => {
			const results = await process([textFull(1000), textFull(2000)]);

			// Plovent: no meta, as a wireframe holds no screenshot to size one from (PostHog's: [4, 2, 4, 2],
			// from its viewport fallback).
			expect(eventTypes(results)).toEqual([2, 2]);
		});

		it("goes back to a full snapshot when the keyboard opens between screenshots", async () => {
			const results = await process([
				screenshotFull(1000, "data:image/webp;base64,one"),
				{
					type: 5,
					timestamp: 1500,
					data: { tag: "keyboard", payload: { open: true, height: 300 } },
				},
				screenshotFull(2000, "data:image/webp;base64,two"),
				screenshotFull(3000, "data:image/webp;base64,three"),
			]);

			// the keyboard mutation is followed by a real full snapshot, which rebuilds the document without it
			expect(eventTypes(results)).toEqual([4, 2, 3, 4, 2, 3]);
			expect((results[2]?.data as any)?.source).toBe(IncrementalSource.Mutation);
			expect(results[4]?.timestamp).toBe(2000);
		});

		it("does not treat an empty element other than the screen chrome containers as part of a screenshot", async () => {
			const withOverlay = (timestamp: number, base64: string): Record<string, unknown> => {
				const full = screenshotFull(timestamp, base64);
				(full.data as any).wireframes.push({
					id: 888,
					type: "rectangle",
					width: 400,
					height: 100,
					x: 0,
					y: 0,
					style: { backgroundColor: "#000000" },
				});
				return full;
			};
			const results = await process([
				withOverlay(1000, "data:image/webp;base64,one"),
				withOverlay(2000, "data:image/webp;base64,two"),
			]);

			expect(eventTypes(results)).toEqual([4, 2, 4, 2]);
		});

		it("keeps a real full snapshot every 30 screenshot frames so seeking stays cheap", async () => {
			const swapsPerFull = 30;
			const frames = Array.from({ length: swapsPerFull + 3 }, (_, i) =>
				screenshotFull(1000 * (i + 1), `data:image/webp;base64,frame${i}`),
			);
			const results = await process(frames);

			const fullIndexes = results.flatMap((r, i) => (r.type === 2 ? [i] : []));
			expect(fullIndexes).toHaveLength(2);
			// the first frame is a full snapshot, then 30 swaps, then the next frame is a full snapshot again
			expect(results[fullIndexes[1] ?? -1]?.timestamp).toBe(1000 * (swapsPerFull + 2));
			expect(results.filter((r) => r.type === 3)).toHaveLength(swapsPerFull + 1);
		});
	});
});
