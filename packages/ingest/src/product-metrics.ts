/**
 * Product metrics in Workers Analytics Engine (API.md "Product metrics at
 * Cloudflare"): what a queue consumer batch stored, counted by project and a
 * small fixed set of dimensions, one data point a group, so Cloudflare's
 * Monitors and Custom Dashboards, which list every Analytics Engine dataset,
 * can alert on and chart them beside Cloudflare's own telemetry: exceptions
 * surging after a release, a signup event stopping, an experiment variant's
 * exposures stalling.
 *
 * ## The data point
 *
 * | position  | holds                                                                    |
 * | --------- | ------------------------------------------------------------------------ |
 * | `index1`  | the project: Analytics Engine samples within it                          |
 * | `blob1`   | the project                                                              |
 * | `blob2`   | the event's name (below)                                                 |
 * | `blob3`   | the host the event was on, no path or query; `""` for none               |
 * | `blob4`   | the SDK, `$lib` (`web`, `posthog-node`); `""` for none                   |
 * | `blob5`   | `$exception` alone: its release, `$app_version`, else `$exception_release`'s version |
 * | `blob6`   | `$feature_flag_called` alone: the flag's key, `$feature_flag`            |
 * | `blob7`   | `$feature_flag_called` alone: its variant, `$feature_flag_response`      |
 * | `double1` | the events                                                               |
 *
 * Positions are kept: a new dimension takes the next blob, never one used.
 *
 * ## What is never written
 *
 * No person, distinct id, session, URL, path or query, and no property's
 * value but the four above, each of which a site's developer names (an SDK,
 * a release, a flag and its variants), and each written only where it reads
 * as an identifier: anything else is `(other)`. An event's name is the
 * site's code's, not a visitor's; one that could hold a person's details
 * (an `@`, a run of digits, over 64 characters) is `(custom)`. PostHog's own
 * events (`$…`) keep their names where they read as one.
 *
 * ## Bounds
 *
 * Workers takes at most 250 `writeDataPoint` calls an invocation. A consumer
 * batch writes at most `PRODUCT_METRICS_MAX_POINTS` (100) here, leaving the
 * error counts' one a message (at most 100) room: past it, the smallest
 * groups are counted together as their project's `(other)`, so a project's
 * total holds whatever its spread. A write that throws ends the batch's
 * writes; none ever holds or fails ingest.
 */

import type { Event } from "@plovent/schema";
import type { EmitReport, EventSink } from "./ports.ts";

/** The most data points one consumer batch writes. */
export const PRODUCT_METRICS_MAX_POINTS = 100;

/** What a group of events past the batch's points is counted as. */
export const OTHER = "(other)";

/** What a custom event's name is written as where it could hold a person's details. */
export const CUSTOM = "(custom)";

/** An Analytics Engine dataset's one method this needs (`AnalyticsEngineDataset`). */
export interface MetricsDataset {
	writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}

/** One data point, as written. */
export interface MetricPoint {
	indexes: [string];
	blobs: [string, string, string, string, string, string, string];
	doubles: [number];
}

/** A value a developer names: an SDK, a release, a flag key or variant. */
const IDENTIFIER = /^[A-Za-z0-9_.:+/-]{1,64}$/;
/** A host, as a URL's hostname keeps it. */
const HOST = /^[a-z0-9.-]{1,253}$/;
/** PostHog's own events: `$pageview`, `$exception`, `$feature_flag_called`. */
const POSTHOG_EVENT = /^\$[a-z0-9_]{1,63}$/;
/** What may name a person in a custom event's name: an email, a phone or an id's digits, a UUID. */
const PERSONAL = /@|\d{6,}|[0-9a-f]{8}-[0-9a-f]{4}/i;

const identifier = (value: unknown): string => {
	if (typeof value === "boolean") return String(value);
	if (typeof value !== "string" || value === "") return "";
	return IDENTIFIER.test(value) ? value : OTHER;
};

/** An event's name as `blob2` holds it. */
export function eventNameOf(name: string): string {
	if (name.startsWith("$")) return POSTHOG_EVENT.test(name) ? name : OTHER;
	if (name === "" || name.length > 64 || PERSONAL.test(name)) return CUSTOM;
	// Control characters never; the rest is the site's code's own name.
	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return CUSTOM;
	}
	return name;
}

/** A host as `blob3` holds it: the hostname alone, lower case, no port. */
function hostOf(host: string | null): string {
	if (!host) return "";
	const name = host.toLowerCase().replace(/:\d+$/, "");
	return HOST.test(name) ? name : "";
}

function propertiesOf(event: Event): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(event.properties);
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** An exception's release: `$app_version`, else the version of the release it was linked to. */
function releaseOf(properties: Record<string, unknown>): string {
	const version = identifier(properties.$app_version);
	if (version) return version;
	const release = properties.$exception_release;
	return release && typeof release === "object"
		? identifier((release as Record<string, unknown>).version)
		: "";
}

/** An event's blobs: the fixed positions above. */
export function blobsOf(event: Event): MetricPoint["blobs"] {
	const name = eventNameOf(event.event);
	let release = "";
	let flag = "";
	let variant = "";
	if (event.event === "$exception") {
		release = releaseOf(propertiesOf(event));
	} else if (event.event === "$feature_flag_called") {
		const properties = propertiesOf(event);
		flag = identifier(properties.$feature_flag);
		variant = identifier(properties.$feature_flag_response);
	}
	return [
		event.project_id,
		name,
		hostOf(event.host),
		identifier(event.lib),
		release,
		flag,
		variant,
	];
}

/**
 * A consumer batch's stored events, counted: `tap` the sink they are sent
 * to, so only what landed counts (a retry's copies, dropped by the
 * deduplicator, never reach it), then `flush` once the batch is done.
 */
export class ProductMetrics {
	private readonly groups = new Map<string, MetricPoint>();

	/** `events` counted, as stored. */
	count(events: readonly Event[], tooBig?: ReadonlySet<string>): void {
		for (const event of events) {
			if (tooBig?.has(event.event_id)) continue;
			const blobs = blobsOf(event);
			const key = blobs.join("\u0000");
			const group = this.groups.get(key);
			if (group) group.doubles[0] += 1;
			else this.groups.set(key, { indexes: [event.project_id], blobs, doubles: [1] });
		}
	}

	/** `sink`, counting what it took: all of a send, or its first `delivered` where it failed part way. */
	tap(sink: EventSink): EventSink {
		return {
			emit: async (events) => {
				let report: EmitReport | undefined;
				try {
					report = await sink.emit(events);
				} catch (error) {
					const { delivered, too_big } = (error ?? {}) as {
						delivered?: unknown;
						too_big?: unknown;
					};
					if (typeof delivered === "number" && delivered > 0) {
						this.count(
							events.slice(0, delivered),
							too_big instanceof Set ? (too_big as Set<string>) : undefined,
						);
					}
					throw error;
				}
				this.count(events, report?.too_big);
				return report;
			},
		};
	}

	/**
	 * The data points, at most `max`: past it, each project's smallest groups
	 * counted together as its `(other)`, so its total holds.
	 */
	points(max = PRODUCT_METRICS_MAX_POINTS): MetricPoint[] {
		const all = [...this.groups.values()].sort((a, b) => b.doubles[0] - a.doubles[0]);
		if (all.length <= max) return all;
		const projects = new Set(all.map((point) => point.indexes[0]));
		const kept = all.slice(0, Math.max(0, max - projects.size));
		const others = new Map<string, MetricPoint>();
		for (const point of all.slice(kept.length)) {
			const project = point.indexes[0];
			const other = others.get(project) ?? {
				indexes: [project],
				blobs: [project, OTHER, "", "", "", "", ""],
				doubles: [0],
			};
			other.doubles[0] += point.doubles[0];
			others.set(project, other);
		}
		// More projects than points: the smallest projects' left unwritten, the batch's bound before all.
		return [...kept, ...[...others.values()].sort((a, b) => b.doubles[0] - a.doubles[0])].slice(
			0,
			max,
		);
	}

	/**
	 * Writes the points, never throwing: past a write that throws (the
	 * invocation's limit, most likely), the rest are left unwritten. Returns
	 * how many were written.
	 */
	flush(dataset: MetricsDataset, max = PRODUCT_METRICS_MAX_POINTS): number {
		let written = 0;
		for (const point of this.points(max)) {
			try {
				dataset.writeDataPoint({
					indexes: [...point.indexes],
					blobs: [...point.blobs],
					doubles: [...point.doubles],
				});
				written += 1;
			} catch (error) {
				console.error("product metrics not written", error instanceof Error ? error.name : "error");
				break;
			}
		}
		this.groups.clear();
		return written;
	}
}
