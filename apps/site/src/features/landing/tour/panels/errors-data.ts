/**
 * The errors panel's issues: each error the visitor makes, grouped into one
 * issue by its kind, kept for the page's life so the tour's tabs can come
 * and go. Its stacks are this browser's own, read as thrown and resolved
 * against this folder's source for the source view.
 */

import type { IssueFrame, SourceContext } from "../../../../components/tour/errors-issue.tsx";
import { makeError, type SampleKind } from "./errors-sample.ts";
// oxlint-disable-next-line import/default -- `?raw` is Vite's: the file's text, as a default export
import SOURCE from "./errors-sample.ts?raw";

export type { SampleKind };

/** Where the sample's source sits in the repository, as a source map names it. */
const FILE = "src/features/landing/tour/panels/errors-sample.ts";

export interface Issue {
	readonly kind: SampleKind;
	readonly error: Error;
	readonly first: number;
	readonly last: number;
	readonly count: number;
}

let issues: readonly Issue[] = [];
const subscribers = new Set<() => void>();

export const issueStore = {
	// A property, not a method: it is handed to useSyncExternalStore on its own.
	subscribe: (notify: () => void) => {
		subscribers.add(notify);
		return () => {
			subscribers.delete(notify);
		};
	},
	get: () => issues,
	getServer: (): readonly Issue[] => [],
	/** Makes the error and adds it to its issue, a new one the first time. */
	occur(kind: SampleKind): Issue {
		const error = makeError(kind);
		const now = Date.now();
		const had = issues.find((issue) => issue.kind === kind);
		const next: Issue = had
			? { ...had, error, last: now, count: had.count + 1 }
			: { kind, error, first: now, last: now, count: 1 };
		issues = had ? issues.map((issue) => (issue === had ? next : issue)) : [next, ...issues];
		for (const notify of subscribers) notify();
		return next;
	},
};

/** A stack line as V8 writes it (`at fn (file:1:2)`), or as Gecko and WebKit do (`fn@file:1:2`). */
const V8 = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;
const V8_NATIVE = /^\s*at (.+?) \((?:<anonymous>|native)\)$/;
const GECKO = /^(.*?)@(.+?):(\d+):(\d+)$/;

/** A URL as the stack names it, as a path: no origin, no query. */
const path = (file: string) => {
	try {
		const url = new URL(file, location.href);
		return url.origin === location.origin ? url.pathname : `${url.host}${url.pathname}`;
	} catch {
		return file;
	}
};

/** The frames this browser reported, as it reported them: minified in a production build. */
export function thrownFrames(error: Error, limit = 6): IssueFrame[] {
	const frames: IssueFrame[] = [];
	for (const text of (error.stack ?? "").split("\n")) {
		const native = V8_NATIVE.exec(text);
		if (native) {
			frames.push({ fn: native[1] ?? "?", file: "native", inApp: false });
			continue;
		}
		const m = V8.exec(text) ?? GECKO.exec(text);
		if (!m) continue;
		const file = path(m[2] ?? "");
		frames.push({
			fn: m[1] || "<anonymous>",
			file,
			line: Number(m[3]),
			col: Number(m[4]),
			inApp: !file.includes("node_modules") && !file.includes("/deps/"),
		});
		if (frames.length >= limit) break;
	}
	return frames;
}

const LINES = SOURCE.split("\n");

/** Where `text` first appears in the sample's source, 1-based, after the line holding `after`. */
const find = (text: string, after: string) => {
	const from = LINES.findIndex((line) => line.includes(after));
	for (let i = Math.max(0, from); i < LINES.length; i++) {
		const col = LINES[i]?.indexOf(text) ?? -1;
		if (col !== -1) return { line: i + 1, col: col + 1 };
	}
	return { line: 1, col: 1 };
};

/** The frames a source map resolves the in-app part of the stack to, top first, and the top one's source. */
export function sourceFrames(kind: SampleKind): { frames: IssueFrame[]; context: SourceContext } {
	const top =
		kind === "type"
			? { fn: "planLabel", ...find(".plan}", "export function planLabel") }
			: { fn: "renewalDate", ...find(".toISOString()", "export function renewalDate") };
	const caller = find(
		kind === "type" ? "planLabel({})" : 'renewalDate("',
		"export function makeError",
	);
	const frames: IssueFrame[] = [
		...(kind === "range"
			? [{ fn: "Date.prototype.toISOString", file: "native", inApp: false }]
			: []),
		{ fn: top.fn, file: FILE, line: top.line, col: top.col, inApp: true },
		{ fn: "makeError", file: FILE, line: caller.line, col: caller.col, inApp: true },
	];
	return {
		frames,
		context: {
			first: top.line - 1,
			lines: LINES.slice(top.line - 2, top.line + 1),
			at: top.line,
		},
	};
}
