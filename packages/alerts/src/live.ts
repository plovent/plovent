/**
 * Live alerts (API.md §5.29, "Live alerts"): an insight alert of the kind
 * `live`, which watches one event as it is stored rather than an insight's
 * answer on a schedule. What one is — its event, its filters, and its
 * condition, one of four — and how a request's `live` block is read, with
 * this API's words for each refusal. The state each is judged by is the
 * library object's.
 *
 * Plovent's own: PostHog's insight alerts poll ClickHouse at best every two
 * minutes, and only error tracking judges a window as events arrive
 * (cymbal's spike rule, read 2026-12-15 at `91bf421`).
 */

/** The `calculation_interval` a live alert has: no schedule, judged as its events are stored. */
export const LIVE_INTERVAL = "live";

/** The most live alerts a project keeps, enabled or not. */
export const MAX_LIVE_ALERTS = 25;

/** A count's or a stop's window, in minutes: a count's 1 to 60, a stop's 5 to 60. */
export const MIN_COUNT_WINDOW_MINUTES = 1;
export const MIN_STOPPED_WINDOW_MINUTES = 5;
export const MAX_WINDOW_MINUTES = 60;

/** The most a count may ask for: a billion. */
export const MAX_COUNT_ABOVE = 1_000_000_000;

/**
 * The most visitors a minute's bucket keeps of an alert, each as a hash: a
 * count of visitors above it cannot be told, so it may not be asked for.
 */
export const MAX_VISITORS_A_MINUTE = 1_000;

/** A spike's defaults: 50 events at least in the last five minutes, five times the hour before's. */
export const DEFAULT_SPIKE_MIN_COUNT = 50;
export const DEFAULT_SPIKE_MULTIPLIER = 5;
/** A spike's multiplier, more than once its baseline and at most a thousand times. */
export const MAX_SPIKE_MULTIPLIER = 1_000;

/**
 * The most values a first-seen alert knows: past it, it stops judging and
 * says why, as a property with that many values is not one whose new value
 * is news.
 */
export const MAX_FIRST_SEEN_VALUES = 10_000;

/** How long a firing alert waits before it says so again: an hour, unless set; null never. */
export const DEFAULT_RENOTIFY_MINUTES = 60;
/** The longest wait to say so again: a week. */
export const MAX_RENOTIFY_MINUTES = 7 * 24 * 60;

/** The longest an event's name or a property's name may be. */
const MAX_NAME_LENGTH = 400;

/** What a live alert counts of its events: each, or each visitor once. */
export type LiveCounted = "events" | "visitors";

/** Whose property a first-seen alert reads: the event's, or its person's as stored with it. */
export type LivePropertyType = "event" | "person";

/** A live alert's condition: one of four. */
export type LiveCondition =
	| { kind: "count"; window_minutes: number; above: number; of: LiveCounted }
	| { kind: "stopped"; window_minutes: number }
	| { kind: "spike"; min_count: number; multiplier: number }
	| { kind: "first_seen"; property: string; property_type: LivePropertyType };

export type LiveConditionKind = LiveCondition["kind"];

/** A live alert's filters, PostHog-shaped as a destination's, less the event, which it names itself. */
export interface LiveFilters {
	properties: unknown[];
	filter_test_accounts?: boolean;
}

/** A live alert's `live` block, read. */
export interface LiveSpec {
	event: string;
	filters: LiveFilters;
	condition: LiveCondition;
}

/**
 * What the edge matches a stored event to, published to the flags object's
 * definitions copy as destinations' are: the alert, its event, its filters
 * compiled to Hog as a destination's (`filters.bytecode`), and what each
 * match carries back — its visitor where it counts visitors, the value of the
 * property where it counts firsts.
 */
export interface LiveDefinition {
	id: string;
	event: string;
	filters: Record<string, unknown>;
	visitors: boolean;
	property: { name: string; type: LivePropertyType } | null;
}

/** A `live` block the API refuses: its words, and the field at fault. */
export class LiveSpecError extends Error {
	override name = "LiveSpecError";
	readonly attr: string;
	constructor(message: string, attr: string) {
		super(message);
		this.attr = attr;
	}
}

/**
 * Properties that name a person, never kept as a first-seen alert's values
 * nor told in a notice: their names, in lower case. Besides, any whose name
 * holds `email`, `phone` or `password`, and any the project tags `personal`
 * or `pii` in its property definitions (the library object checks those).
 */
export const PERSONAL_PROPERTIES: ReadonlySet<string> = new Set([
	"email",
	"$email",
	"name",
	"$name",
	"first_name",
	"last_name",
	"full_name",
	"phone",
	"$phone",
	"phone_number",
	"$ip",
	"ip",
	"distinct_id",
	"$distinct_id",
	"$user_id",
	"user_id",
	"$device_id",
	"$anon_distinct_id",
	"$session_id",
	"$window_id",
	"address",
	"$set",
	"$set_once",
]);

/** The tags a project marks a property personal with, in its property definitions. */
export const PERSONAL_TAGS: ReadonlySet<string> = new Set(["personal", "pii"]);

/** Whether a property's name says it names a person (`PERSONAL_PROPERTIES`). */
export function isPersonalProperty(name: string): boolean {
	const lower = name.trim().toLowerCase();
	return PERSONAL_PROPERTIES.has(lower) || /e-?mail|phone|password/.test(lower);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const refuse = (message: string, attr: string) => new LiveSpecError(message, attr);

/** Only these keys, or the first other refused. */
function onlyKeys(
	value: Record<string, unknown>,
	keys: readonly string[],
	attr: string,
	what: string,
) {
	for (const key of Object.keys(value)) {
		if (!keys.includes(key))
			throw refuse(
				`${what} does not take \`${key}\`: it takes ${keys.map((k) => `\`${k}\``).join(", ")}`,
				`${attr}.${key}`,
			);
	}
}

/** A whole number in a range, or refused in this API's words. */
function wholeIn(value: unknown, low: number, high: number, attr: string): number {
	if (typeof value !== "number" || !Number.isInteger(value))
		throw refuse("A valid integer is required.", attr);
	if (value < low) throw refuse(`Ensure this value is greater than or equal to ${low}.`, attr);
	if (value > high) throw refuse(`Ensure this value is less than or equal to ${high}.`, attr);
	return value;
}

/** A name: a string, trimmed, not empty, 400 characters at most. */
function nameOf(value: unknown, attr: string, what: string): string {
	if (typeof value !== "string" || value.trim() === "")
		throw refuse(`${what} is required: a name, as events are sent with it.`, attr);
	const name = value.trim();
	if (name.length > MAX_NAME_LENGTH)
		throw refuse(`Ensure this field has no more than ${MAX_NAME_LENGTH} characters.`, attr);
	return name;
}

/** A condition read: its kind's fields, its defaults filled. */
function conditionOf(raw: unknown, attr: string): LiveCondition {
	if (!isObject(raw))
		throw refuse(
			'`condition` is required: `{kind: "count" | "stopped" | "spike" | "first_seen", …}`.',
			attr,
		);
	const kind = raw.kind;
	if (kind === "count") {
		onlyKeys(raw, ["kind", "window_minutes", "above", "of"], attr, "A count");
		const of = raw.of === undefined ? "events" : raw.of;
		if (of !== "events" && of !== "visitors")
			throw refuse(
				`${JSON.stringify(of)} is not a valid choice: \`events\` or \`visitors\`.`,
				`${attr}.of`,
			);
		const above = wholeIn(
			raw.above,
			1,
			of === "visitors" ? MAX_VISITORS_A_MINUTE : MAX_COUNT_ABOVE,
			`${attr}.above`,
		);
		return {
			kind,
			window_minutes: wholeIn(
				raw.window_minutes,
				MIN_COUNT_WINDOW_MINUTES,
				MAX_WINDOW_MINUTES,
				`${attr}.window_minutes`,
			),
			above,
			of,
		};
	}
	if (kind === "stopped") {
		onlyKeys(raw, ["kind", "window_minutes"], attr, "A stop");
		return {
			kind,
			window_minutes: wholeIn(
				raw.window_minutes,
				MIN_STOPPED_WINDOW_MINUTES,
				MAX_WINDOW_MINUTES,
				`${attr}.window_minutes`,
			),
		};
	}
	if (kind === "spike") {
		onlyKeys(raw, ["kind", "min_count", "multiplier"], attr, "A spike");
		const min =
			raw.min_count === undefined
				? DEFAULT_SPIKE_MIN_COUNT
				: wholeIn(raw.min_count, 1, MAX_COUNT_ABOVE, `${attr}.min_count`);
		let multiplier = DEFAULT_SPIKE_MULTIPLIER;
		if (raw.multiplier !== undefined) {
			if (
				typeof raw.multiplier !== "number" ||
				!Number.isFinite(raw.multiplier) ||
				raw.multiplier <= 1 ||
				raw.multiplier > MAX_SPIKE_MULTIPLIER
			) {
				throw refuse(
					`A spike's multiplier is a number more than 1 and at most ${MAX_SPIKE_MULTIPLIER}.`,
					`${attr}.multiplier`,
				);
			}
			multiplier = raw.multiplier;
		}
		return { kind, min_count: min, multiplier };
	}
	if (kind === "first_seen") {
		onlyKeys(raw, ["kind", "property", "property_type"], attr, "A first-seen alert");
		const property = nameOf(raw.property, `${attr}.property`, "`property`");
		const type = raw.property_type === undefined ? "event" : raw.property_type;
		if (type !== "event" && type !== "person")
			throw refuse(
				`${JSON.stringify(type)} is not a valid choice: \`event\` or \`person\`.`,
				`${attr}.property_type`,
			);
		if (isPersonalProperty(property)) {
			throw refuse(
				`\`${property}\` names a person, and a first-seen alert tells each new value in its notice: watch a property that names no one, such as \`$geoip_country_code\`, \`$referring_domain\` or \`utm_source\`.`,
				`${attr}.property`,
			);
		}
		return { kind, property, property_type: type };
	}
	throw refuse(
		`"${typeof kind === "string" ? kind : JSON.stringify(kind)}" is not a valid choice: \`count\`, \`stopped\`, \`spike\` or \`first_seen\`.`,
		`${attr}.kind`,
	);
}

/** A live alert's filters read: `properties` and `filter_test_accounts`, as a destination's take them. */
function filtersOf(raw: unknown, attr: string): LiveFilters {
	if (raw === undefined || raw === null) return { properties: [] };
	if (!isObject(raw)) throw refuse("Invalid data. Expected a dictionary.", attr);
	onlyKeys(raw, ["properties", "filter_test_accounts"], attr, "A live alert's filters");
	if (raw.properties !== undefined && !Array.isArray(raw.properties))
		throw refuse("Expected a list of items.", `${attr}.properties`);
	if (raw.filter_test_accounts !== undefined && typeof raw.filter_test_accounts !== "boolean")
		throw refuse("Must be a valid boolean.", `${attr}.filter_test_accounts`);
	return {
		properties: (raw.properties as unknown[] | undefined) ?? [],
		...(raw.filter_test_accounts === true ? { filter_test_accounts: true } : {}),
	};
}

/**
 * A request's `live` block read: `event`, a stored event's name, never
 * `$exception`, whose issues alert of their own (API.md §5.22); `filters`, a
 * destination's `properties` and `filter_test_accounts`; and `condition`,
 * its kind's fields with their defaults. What only the project can tell —
 * its filters compiled, a property it tags personal, its limits — is the
 * caller's.
 */
export function readLiveSpec(raw: unknown, attr = "live"): LiveSpec {
	if (!isObject(raw))
		throw refuse(
			"A live alert needs `live`: `{event, filters, condition}`, the event it watches as it is stored.",
			attr,
		);
	onlyKeys(raw, ["event", "filters", "condition"], attr, "`live`");
	const event = nameOf(raw.event, `${attr}.event`, "`event`");
	if (event === "$exception") {
		throw refuse(
			"Exceptions alert through error tracking's issues (`$error_tracking_issue_*`, API.md §5.22), which group them first: watch another event.",
			`${attr}.event`,
		);
	}
	return {
		event,
		filters: filtersOf(raw.filters, `${attr}.filters`),
		condition: conditionOf(raw.condition, `${attr}.condition`),
	};
}

/** The filters a live alert's event and filters compile to, as a destination's: its event first. */
export function liveDestinationFilters(
	spec: Pick<LiveSpec, "event" | "filters">,
): Record<string, unknown> {
	return {
		events: [{ id: spec.event, type: "events", name: spec.event }],
		properties: spec.filters.properties,
		...(spec.filters.filter_test_accounts ? { filter_test_accounts: true } : {}),
	};
}
