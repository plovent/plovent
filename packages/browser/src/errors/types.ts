/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/types.ts.
 *
 * Portions of this file are derived from getsentry/sentry-javascript,
 * Copyright (c) 2012 Functional Software, Inc. dba Sentry, licensed under the
 * MIT License: https://github.com/getsentry/sentry-javascript/blob/develop/LICENSE
 *
 * Changed for plovent: exception steps (breadcrumbs) are not ported.
 */

/** A JSON value, as `vars` on a frame carries them. */
export type JsonType = string | number | boolean | null | { [key: string]: JsonType } | JsonType[];

// Levels originally copied from Sentry to work with the Sentry integration,
// provided as an array of literal types so the level below can be constrained.
export const severityLevels = ["fatal", "error", "warning", "log", "info", "debug"] as const;
export type SeverityLevel = (typeof severityLevels)[number];

// The optional fields below also take `undefined`, as upstream writes them out
// (`stack: undefined`): this package checks `exactOptionalPropertyTypes`.
export interface EventHint {
	mechanism?: Partial<Mechanism> | undefined;
	syntheticException?: Error | null | undefined;
	skipFirstLines?: number | undefined;
}

/** What an `$exception` event carries: PostHog's exception list, as plovent's error tracking reads it. */
export interface ErrorProperties {
	$exception_list: Exception[];
	$exception_level?: SeverityLevel;
}

export interface Exception {
	type?: string | undefined;
	value?: string | undefined;
	mechanism?: Mechanism | undefined;
	module?: string | undefined;
	thread_id?: number | undefined;
	stacktrace?: { frames?: StackFrame[] | undefined; type: "raw" } | undefined;
}

export type ExceptionList = Exception[];

export interface Mechanism {
	exception_id?: number | undefined;
	parent_id?: number | undefined;
	handled?: boolean | undefined;
	type?: string | undefined;
	source?: string | undefined;
	synthetic?: boolean | undefined;
}

export type StackParser = (stack: string, skipFirstLines?: number) => StackFrame[];
export type StackLineParser = (line: string, platform: Platform) => StackFrame | undefined;

/**
 * Which runtime a frame is from. This library's own frames are `web:javascript`,
 * which plovent's error tracking resolves through source maps.
 */
export type Platform = "node:javascript" | "web:javascript" | "hermes";

export interface StackFrame {
	platform: Platform;
	filename?: string | undefined;
	function?: string | undefined;
	module?: string | undefined;
	lineno?: number | undefined;
	colno?: number | undefined;
	abs_path?: string | undefined;
	context_line?: string | undefined;
	pre_context?: string[] | undefined;
	post_context?: string[] | undefined;
	in_app?: boolean | undefined;
	instruction_addr?: string | undefined;
	addr_mode?: string | undefined;
	vars?: { [key: string]: JsonType } | undefined;
	/** The chunk the frame's script is, as the build injected it: what its symbol set is uploaded under. */
	chunk_id?: string | undefined;
}

export interface CoercingContext extends EventHint {
	// Used to forward to other types
	apply: (input: unknown) => ExceptionLike;
	// Used to coerce nested exceptions
	next: (input: unknown) => ExceptionLike | undefined;
}

export type ChunkIdMapType = Record<string, string>;

export interface ParsingContext {
	chunkIdMap?: ChunkIdMapType | undefined;
	skipFirstLines: number;
}

interface Coercer<T, U, C> {
	match(input: unknown): input is T;
	coerce(input: T, ctx: C): U;
}

export type ErrorTrackingCoercer<T> = Coercer<T, ExceptionLike | undefined, CoercingContext>;

interface BaseException {
	type: string;
	value: string;
	synthetic: boolean;
}

export interface ExceptionLike extends BaseException {
	stack?: string | undefined;
	cause?: ExceptionLike | undefined;
	level?: SeverityLevel | undefined;
}

export interface ParsedException extends BaseException {
	stack?: StackFrame[] | undefined;
	cause?: ParsedException | undefined;
}
