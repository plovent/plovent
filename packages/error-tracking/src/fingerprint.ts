/**
 * The fingerprint that groups an exception into an issue, as cymbal makes
 * it (`rust/cymbal/src/modes/processing/fingerprinting/mod.rs` and
 * `stages/grouping/fingerprint.rs` at PostHog `6e7cc9f`): the client's own,
 * a grouping rule's, or one SHA-512 over the exceptions' types, their
 * messages where they have no resolved stack, and their frames' sources,
 * modules and names, with no separators.
 *
 * PostHog computes every version it has had and keeps the one an issue
 * already uses; a project here has only ever had `v2`, PostHog's newest and
 * the one it creates issues under, so `v2` is the only version made. Its
 * knobs are the strategy's parameters, so PostHog's `v1` goldens check the
 * same code (in the tests).
 */

import type { Exception } from "./exceptions.ts";
import type { Frame } from "./frames.ts";
import { byteLength, sha512Hex } from "./hash.ts";

/** One part of how a fingerprint was made: what the event keeps as `$exception_fingerprint_record`. */
export type RecordPart =
	| { type: "frame"; raw_id: string; pieces: string[] }
	| { type: "exception"; id: string | null; pieces: string[] }
	| { type: "custom"; rule_id: string }
	| { type: "manual" };

export interface Fingerprint {
	value: string;
	/** `v2` for an automatic one; none for the client's or a rule's. */
	version?: "v2";
	record: RecordPart[];
}

/** The parameters of an automatic fingerprint: cymbal's `FingerprintStrategy`. */
export interface Strategy {
	/** Every frame, or (V1) in-app frames, the resolved ones where any frame resolved. */
	allFrames: boolean;
	/** Whether an unresolved frame hashes its line and column. */
	unresolvedLine: boolean;
	unresolvedColumn: boolean;
	/** Whether sources, modules and messages are normalized. */
	normalize: boolean;
}

/** PostHog's `v2`: every frame, no positions, volatile tokens masked. */
export const V2: Strategy = {
	allFrames: true,
	unresolvedLine: false,
	unresolvedColumn: false,
	normalize: true,
};

const HASHED_CHUNK = /[A-Za-z0-9]{8,}/g;

/** A frame's source as `v2` hashes it: no query, its basename, build hashes masked. */
export function normalizeSource(source: string): string {
	let out = source;
	const query = out.indexOf("?");
	if (query !== -1) out = out.slice(0, query);
	const slash = Math.max(out.lastIndexOf("/"), out.lastIndexOf("\\"));
	if (slash !== -1) out = out.slice(slash + 1);
	return out.replace(HASHED_CHUNK, (token) =>
		/[0-9]/.test(token) || /^[A-Z]+$/.test(token) ? "*" : token,
	);
}

/** A frame's module as `v2` hashes it: no query. */
export function normalizeModule(module: string): string {
	const query = module.indexOf("?");
	return query === -1 ? module : module.slice(0, query);
}

/**
 * A message with what `v2` masks masked: quoted text, hex ids and numbers.
 * Rust's `\d` is any Unicode digit, so this is `\p{Nd}`.
 */
export function maskMessage(message: string): string {
	return message
		.replace(/'[^']*'|"[^"]*"/g, "'*'")
		.replace(
			/0x[0-9a-fA-F]+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{16,}/g,
			"*",
		)
		.replace(/\p{Nd}+(?:\.\p{Nd}+)?/gu, "#");
}

/** A message as `v2` hashes it: masked (`maskMessage`), at most 200 characters. */
export function normalizeMessage(message: string): string {
	return Array.from(maskMessage(message)).slice(0, 200).join("");
}

function selectFrames(frames: readonly Frame[], strategy: Strategy): readonly Frame[] {
	if (strategy.allFrames) return frames;
	if (!frames.some((frame) => frame.in_app)) return frames.slice(0, 1);
	const noneResolved = !frames.some((frame) => frame.resolved);
	return frames.filter((frame) => frame.in_app && (noneResolved || frame.resolved));
}

/** An automatic fingerprint of an exception list, by a strategy: `from_exception_list`. */
export async function automaticFingerprint(
	exceptions: readonly Exception[],
	strategy: Strategy = V2,
): Promise<{ value: string; record: RecordPart[] }> {
	const pieces: string[] = [];
	const record: RecordPart[] = [];
	for (const exception of exceptions) {
		const resolved = exception.stacktrace?.type === "resolved";
		pieces.push(exception.type);
		const exceptionPieces = ["Exception Type"];
		if (!resolved) {
			pieces.push(strategy.normalize ? normalizeMessage(exception.value) : exception.value);
			exceptionPieces.push("Exception Message");
		}
		record.push({ type: "exception", id: exception.id ?? null, pieces: exceptionPieces });
		if (exception.stacktrace?.type !== "resolved") continue;
		for (const frame of selectFrames(exception.stacktrace.frames, strategy)) {
			const framePieces: string[] = [];
			if (frame.source !== undefined) {
				pieces.push(strategy.normalize ? normalizeSource(frame.source) : frame.source);
				framePieces.push("Source file name");
			}
			if (frame.module !== undefined) {
				pieces.push(strategy.normalize ? normalizeModule(frame.module) : frame.module);
				framePieces.push("Module name");
			}
			if (frame.resolved_name !== undefined) {
				pieces.push(frame.resolved_name);
				framePieces.push("Resolved function name");
			} else {
				pieces.push(frame.mangled_name);
				framePieces.push("Mangled function name");
				if (strategy.unresolvedLine && frame.line !== undefined) {
					pieces.push(String(frame.line));
					framePieces.push("Line number");
				}
				if (strategy.unresolvedColumn && frame.column !== undefined) {
					pieces.push(String(frame.column));
					framePieces.push("Column number");
				}
				pieces.push(frame.lang);
				framePieces.push("Language");
			}
			record.push({ type: "frame", raw_id: frame.raw_id, pieces: framePieces });
		}
	}
	return { value: await sha512Hex(pieces), record };
}

/** The longest client fingerprint kept as sent; a longer one is hashed. */
const MANUAL_LIMIT = 64;

/** The client's own fingerprint: as sent up to 64 bytes, else its SHA-512. */
export async function manualFingerprint(value: string): Promise<Fingerprint> {
	return {
		value: byteLength(value) > MANUAL_LIMIT ? await sha512Hex([value]) : value,
		record: [{ type: "manual" }],
	};
}

/** A grouping rule's fingerprint: one issue for every exception it matches. */
export function customFingerprint(ruleId: string): Fingerprint {
	return { value: `custom-rule:${ruleId}`, record: [{ type: "custom", rule_id: ruleId }] };
}
