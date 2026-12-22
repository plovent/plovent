/**
 * An occurrence's exceptions, as an issue's page shows them: read from its
 * event's properties, `$exception_list` as PostHog's SDKs and ingest write it,
 * each exception's frames most recent first, as a trace is read.
 */

export interface Frame {
	/** The function, as source maps resolved it where they could. */
	name: string;
	/** Where: the source file, resolved, or the script's URL. */
	source: string | null;
	line: number | null;
	column: number | null;
	/** The site's own code, as against a library's or the browser's. */
	inApp: boolean;
}

export interface Thrown {
	type: string;
	message: string;
	/** Caught and reported, as against thrown to the top. */
	handled: boolean | null;
	frames: Frame[];
}

export interface Occurrence {
	exceptions: Thrown[];
	/** What it was seen on: the page, the release, the browser. */
	url: string | null;
	release: string | null;
	browser: string | null;
	os: string | null;
	sessionId: string | null;
}

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
const number = (value: unknown) => (typeof value === "number" ? value : null);
const record = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

function frameOf(raw: unknown): Frame {
	const frame = record(raw);
	const before = record(record(frame.junk_drawer).raw_frame);
	const name = text(frame.resolved_name) ?? text(frame.mangled_name) ?? text(frame.function);
	return {
		name: name === null || name === "?" ? "<anonymous>" : name,
		source: text(frame.source) ?? text(frame.filename) ?? text(before.filename),
		line: number(frame.line) ?? number(frame.lineno),
		column: number(frame.column) ?? number(frame.colno),
		inApp: frame.in_app === true,
	};
}

/** An occurrence from its event's properties, as the API answers them: their JSON. */
export function occurrenceOf(properties: string): Occurrence {
	let parsed: Record<string, unknown>;
	try {
		parsed = record(JSON.parse(properties));
	} catch {
		parsed = {};
	}
	const list = Array.isArray(parsed.$exception_list) ? parsed.$exception_list : [];
	const browser = text(parsed.$browser);
	const version = text(parsed.$browser_version) ?? number(parsed.$browser_version) ?? "";
	return {
		exceptions: list.map((raw) => {
			const exception = record(raw);
			const frames = record(exception.stacktrace).frames;
			const mechanism = record(exception.mechanism);
			return {
				type: text(exception.type) ?? "Error",
				message: text(exception.value) ?? "",
				handled: typeof mechanism.handled === "boolean" ? mechanism.handled : null,
				frames: (Array.isArray(frames) ? frames : []).map(frameOf).reverse(),
			};
		}),
		url: text(parsed.$current_url),
		release: text(parsed.$app_version) ?? text(parsed.$exception_release),
		browser: browser && `${browser} ${version}`.trim(),
		os: text(parsed.$os),
		sessionId: text(parsed.$session_id),
	};
}

/** Where a frame is, as a trace prints it: file:line:column. */
export function placeOf(frame: Frame) {
	if (!frame.source) return null;
	if (frame.line === null) return frame.source;
	return frame.column === null
		? `${frame.source}:${frame.line}`
		: `${frame.source}:${frame.line}:${frame.column}`;
}

/** An occurrence's trace as text, to paste into an issue or hand to an agent: each exception, then its frames. */
export function traceText(exceptions: readonly Thrown[]): string {
	return exceptions
		.map((exception) =>
			[
				exception.message ? `${exception.type}: ${exception.message}` : exception.type,
				...exception.frames.map((frame) => {
					const place = placeOf(frame);
					return `    at ${frame.name}${place ? ` (${place})` : ""}`;
				}),
			].join("\n"),
		)
		.join("\n\nCaused by: ");
}
