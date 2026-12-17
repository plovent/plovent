/**
 * Stack frames, as cymbal reads and resolves them
 * (`rust/cymbal/src/core/types/{frames,langs}` at PostHog `6e7cc9f`): a raw
 * frame of the platform its `platform` names, and the frame it resolves to,
 * which is what the event keeps. Interpreted languages pass through;
 * JavaScript with a position is looked up in its source map, and a frame
 * whose map cannot be had keeps its position and says why.
 */

import { type Piece, sha512Hex, u32be } from "./hash.ts";
import {
	defaultedBoolean,
	isObject,
	type Json,
	optionalInteger,
	optionalString,
	requiredInteger,
	ShapeError,
	string,
	stringList,
	tag,
} from "./serde.ts";
import type { DebugImage } from "./exceptions.ts";
import type { ReleaseFound } from "./release.ts";

/** A frame as the event keeps it: cymbal's `Frame`. */
export interface Frame {
	/** `<SHA-512 of the raw frame>/<part>`: which raw frame, and which of the frames it made. */
	raw_id: string;
	mangled_name: string;
	line?: number;
	column?: number;
	source?: string;
	module?: string;
	in_app: boolean;
	resolved_name?: string;
	lang: string;
	resolved: boolean;
	resolve_failure?: string;
	synthetic: boolean;
	suspicious: boolean;
	junk_drawer?: Json;
	code_variables?: unknown;
}

/** The lines around a frame, which the event never carries: for the frames the API serves. */
export interface Context {
	before: ContextLine[];
	line: ContextLine;
	after: ContextLine[];
}

export interface ContextLine {
	number: number;
	line: string;
}

/** A frame resolved, and the lines around it where they are known. */
export interface ResolvedFrame {
	frame: Frame;
	context?: Context;
}

interface Meta {
	/** True unless the SDK said otherwise. */
	in_app: boolean;
	synthetic: boolean;
}

export interface RawJsFrame extends Meta {
	platform: "web:javascript";
	location?: { line: number; column: number };
	source_url?: string;
	fn_name: string;
	chunk_id?: string;
}

export interface RawNodeFrame extends Meta {
	platform: "node:javascript";
	filename: string;
	function: string;
	lineno?: number;
	colno?: number;
	module?: string;
	context_line?: string;
	pre_context: string[];
	post_context: string[];
	chunk_id?: string;
}

export interface RawPythonFrame extends Meta {
	platform: "python";
	abs_path?: string;
	context_line?: string;
	filename: string;
	function: string;
	lineno?: number;
	module?: string;
	pre_context: string[];
	post_context: string[];
	code_variables?: unknown;
}

export interface RawRubyFrame extends Meta {
	platform: "ruby";
	abs_path?: string;
	context_line?: string;
	filename: string;
	function: string;
	lineno?: number;
	pre_context: string[];
	post_context: string[];
}

export interface RawPhpFrame extends Meta {
	platform: "php";
	abs_path?: string;
	context_line?: string;
	filename?: string;
	function?: string;
	lineno?: number;
	pre_context: string[];
	post_context: string[];
}

export interface RawGoFrame extends Meta {
	platform: "go";
	filename: string;
	function: string;
	lineno: number;
}

export interface RawCustomFrame extends Meta {
	platform: "custom";
	lang: string;
	function: string;
	filename?: string;
	lineno?: number;
	colno?: number;
	module?: string;
	context_line?: string;
	pre_context: string[];
	post_context: string[];
	resolved: boolean;
}

export interface RawDartFrame extends Meta {
	platform: "dart";
	filename?: string;
	function?: string;
	lineno?: number;
	colno?: number;
	abs_path: string;
	package?: string;
}

/** React Native's Hermes: a column on line 1 of its bytecode bundle. */
export interface RawHermesFrame extends Meta {
	platform: "hermes";
	column?: number;
	source: string;
	fn_name: string;
	chunk_id?: string;
}

/** The JVM's, and Android's, its classes renamed by ProGuard where it has a `map_id`. */
export interface RawJavaFrame extends Meta {
	platform: "java";
	filename?: string;
	function: string;
	lineno?: number;
	module: string;
	map_id?: string;
	context_line?: string;
	pre_context: string[];
	post_context: string[];
	method_synthetic: boolean;
}

/** An Apple platform's: an address in a binary image, symbolicated by its dSYM. */
export interface RawAppleFrame extends Meta {
	platform: "apple";
	instruction_addr?: string;
	symbol_addr?: string;
	image_addr?: string;
	image_uuid?: string;
	module?: string;
	function?: string;
	filename?: string;
	lineno?: number;
	colno?: number;
}

/** A native binary's (posthog-rs): an address, and what the SDK resolved of it itself. */
export interface RawNativeFrame extends Meta {
	platform: "native";
	instruction_addr?: string;
	symbol_addr?: string;
	image_addr?: string;
	lang?: string;
	module?: string;
	function?: string;
	filename?: string;
	lineno?: number;
	colno?: number;
	client_resolved: boolean;
	inline: boolean;
}

export type RawFrame =
	| RawJsFrame
	| RawNodeFrame
	| RawPythonFrame
	| RawRubyFrame
	| RawPhpFrame
	| RawGoFrame
	| RawCustomFrame
	| RawDartFrame
	| RawHermesFrame
	| RawJavaFrame
	| RawAppleFrame
	| RawNativeFrame;

/**
 * The platforms read, as cymbal reads them; `rust` is `native`'s alias. Not
 * read: a legacy `javascript` no current SDK sends.
 */
export const PLATFORMS = [
	"python",
	"ruby",
	"web:javascript",
	"node:javascript",
	"go",
	"php",
	"hermes",
	"java",
	"dart",
	"apple",
	"native",
	"rust",
	"custom",
] as const;

const meta = (object: Json): Meta => ({
	in_app: defaultedBoolean(object, "in_app", true),
	synthetic: defaultedBoolean(object, "synthetic", false),
});

/** A raw frame read as serde reads cymbal's `RawFrame`: by its `platform`. */
export function readRawFrame(value: unknown): RawFrame {
	if (!isObject(value)) {
		throw new ShapeError(
			`invalid type: ${Array.isArray(value) ? "sequence" : JSON.stringify(value)}, expected internally tagged enum RawFrame`,
		);
	}
	const platform = tag(value, "platform", PLATFORMS);
	switch (platform) {
		case "web:javascript": {
			// `lineno` and `colno` together, or no position: serde's flattened option swallows the rest.
			const line = value.lineno;
			const column = value.colno;
			const isU32 = (n: unknown): n is number =>
				typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 4_294_967_295;
			const chunkId =
				optionalString(value, "chunk_id") ?? optionalString(value, "chunkId") ?? undefined;
			return {
				platform,
				...(isU32(line) && isU32(column) ? { location: { line, column } } : {}),
				...(optionalString(value, "filename") === undefined
					? {}
					: { source_url: optionalString(value, "filename") }),
				fn_name: string(value, "function"),
				...(chunkId === undefined ? {} : { chunk_id: chunkId }),
				...meta(value),
			};
		}
		case "node:javascript": {
			const chunkId = optionalString(value, "chunk_id") ?? optionalString(value, "chunkId");
			return {
				platform,
				filename: string(value, "filename"),
				function: string(value, "function"),
				...present("lineno", optionalInteger(value, "lineno", "u32")),
				...present("colno", optionalInteger(value, "colno", "u32")),
				...present("module", optionalString(value, "module")),
				...present("context_line", optionalString(value, "context_line")),
				pre_context: stringList(value, "pre_context"),
				post_context: stringList(value, "post_context"),
				...present("chunk_id", chunkId),
				...meta(value),
			};
		}
		case "python":
			return {
				platform,
				...present("abs_path", optionalString(value, "abs_path")),
				...present("context_line", optionalString(value, "context_line")),
				filename: string(value, "filename"),
				function: string(value, "function"),
				...present("lineno", optionalInteger(value, "lineno", "u32")),
				...present("module", optionalString(value, "module")),
				pre_context: stringList(value, "pre_context"),
				post_context: stringList(value, "post_context"),
				...(value.code_variables === undefined || value.code_variables === null
					? {}
					: { code_variables: value.code_variables }),
				...meta(value),
			};
		case "ruby":
			return {
				platform,
				...present("abs_path", optionalString(value, "abs_path")),
				...present("context_line", optionalString(value, "context_line")),
				filename: string(value, "filename"),
				function: string(value, "function"),
				...present("lineno", optionalInteger(value, "lineno", "u32")),
				pre_context: stringList(value, "pre_context"),
				post_context: stringList(value, "post_context"),
				...meta(value),
			};
		case "php":
			return {
				platform,
				...present("abs_path", optionalString(value, "abs_path")),
				...present("context_line", optionalString(value, "context_line")),
				...present("filename", optionalString(value, "filename")),
				...present("function", optionalString(value, "function")),
				...present("lineno", optionalInteger(value, "lineno", "u32")),
				pre_context: stringList(value, "pre_context"),
				post_context: stringList(value, "post_context"),
				...meta(value),
			};
		case "go":
			return {
				platform,
				filename: string(value, "filename"),
				function: string(value, "function"),
				lineno: requiredInteger(value, "lineno", "u32"),
				...meta(value),
			};
		case "custom":
			return {
				platform,
				lang: string(value, "lang"),
				function: string(value, "function"),
				...present("filename", optionalString(value, "filename")),
				...present("lineno", optionalInteger(value, "lineno", "u32")),
				...present("colno", optionalInteger(value, "colno", "u32")),
				...present("module", optionalString(value, "module")),
				...present("context_line", optionalString(value, "context_line")),
				pre_context: stringList(value, "pre_context"),
				post_context: stringList(value, "post_context"),
				resolved: defaultedBoolean(value, "resolved", false),
				...meta(value),
			};
		case "dart":
			return {
				platform,
				...present("filename", optionalString(value, "filename")),
				...present("function", optionalString(value, "function")),
				...present("lineno", optionalInteger(value, "lineno", "u32")),
				...present("colno", optionalInteger(value, "colno", "u32")),
				abs_path: string(value, "abs_path"),
				...present("package", optionalString(value, "package")),
				...meta(value),
			};
		case "hermes": {
			const chunkId = optionalString(value, "chunkId") ?? optionalString(value, "chunk_id");
			return {
				platform,
				...present("column", optionalInteger(value, "colno", "u32")),
				source: string(value, "filename"),
				fn_name: string(value, "function"),
				...present("chunk_id", chunkId),
				...meta(value),
			};
		}
		case "java":
			return {
				platform,
				...present("filename", optionalString(value, "filename")),
				function: string(value, "function"),
				...present("lineno", optionalInteger(value, "lineno", "u64")),
				module: string(value, "module"),
				...present("map_id", optionalString(value, "map_id")),
				...present("context_line", optionalString(value, "context_line")),
				pre_context: stringList(value, "pre_context"),
				post_context: stringList(value, "post_context"),
				method_synthetic: defaultedBoolean(value, "method_synthetic", false),
				...meta(value),
			};
		case "apple":
			return {
				platform,
				...present("instruction_addr", optionalString(value, "instruction_addr")),
				...present("symbol_addr", optionalString(value, "symbol_addr")),
				...present("image_addr", optionalString(value, "image_addr")),
				...present("image_uuid", optionalString(value, "image_uuid")),
				...present("module", optionalString(value, "module")),
				...present("function", optionalString(value, "function")),
				...present("filename", optionalString(value, "filename")),
				...present("lineno", optionalInteger(value, "lineno", "u32")),
				...present("colno", optionalInteger(value, "colno", "u32")),
				...meta(value),
			};
		case "native":
		case "rust":
			return {
				platform: "native",
				...present("instruction_addr", optionalString(value, "instruction_addr")),
				...present("symbol_addr", optionalString(value, "symbol_addr")),
				...present("image_addr", optionalString(value, "image_addr")),
				...present("lang", optionalString(value, "lang")),
				...present("module", optionalString(value, "module")),
				...present("function", optionalString(value, "function")),
				...present("filename", optionalString(value, "filename")),
				...present("lineno", optionalInteger(value, "lineno", "u32")),
				...present("colno", optionalInteger(value, "colno", "u32")),
				client_resolved: defaultedBoolean(value, "client_resolved", false),
				inline: defaultedBoolean(value, "inline", false),
				...meta(value),
			};
	}
	throw new ShapeError(`unknown variant \`${String(platform)}\``);
}

/** A field only when it has a value, as `Option` leaves it out. */
function present<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
	return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** A resolved frame read from input, as serde reads cymbal's `Frame`. */
export function readFrame(value: unknown): Frame {
	if (!isObject(value)) throw new ShapeError("invalid type, expected struct Frame");
	const rawId = string(value, "raw_id");
	const [hash, part] = rawId.split("/");
	if (part !== undefined && !/^[+-]?\d+$/.test(part)) {
		throw new ShapeError("invalid digit found in string");
	}
	const frame: Frame = {
		raw_id: `${hash}/${part === undefined ? 0 : Number(part)}`,
		mangled_name: string(value, "mangled_name"),
		...present("line", optionalInteger(value, "line", "u32")),
		...present("column", optionalInteger(value, "column", "u32")),
		...present("source", optionalString(value, "source")),
		...present("module", optionalString(value, "module")),
		in_app: defaultedBooleanRequired(value, "in_app"),
		...present("resolved_name", optionalString(value, "resolved_name")),
		lang: string(value, "lang"),
		resolved: defaultedBooleanRequired(value, "resolved"),
		...present("resolve_failure", optionalString(value, "resolve_failure")),
		synthetic: defaultedBoolean(value, "synthetic", false),
		suspicious: defaultedBoolean(value, "suspicious", false),
	};
	if (isObject(value.junk_drawer)) frame.junk_drawer = value.junk_drawer;
	if (value.code_variables !== undefined && value.code_variables !== null) {
		frame.code_variables = value.code_variables;
	}
	return frame;
}

const defaultedBooleanRequired = (object: Json, key: string): boolean => {
	if (!Object.hasOwn(object, key)) throw new ShapeError(`missing field \`${key}\``);
	return defaultedBoolean(object, key, false);
};

// ---------------------------------------------------------------------------
// Frame ids: each platform's SHA-512 over its own fields (`frame_id`).

const preAndPost = (frame: { pre_context: string[]; post_context: string[] }): Piece[] => [
	...frame.pre_context,
	...frame.post_context,
];

/** The hash a raw frame is known by, before its part: each platform's `frame_id`. */
export function rawFrameHash(
	frame: RawFrame,
	debugImages: readonly DebugImage[] = [],
): Promise<string> {
	const optional = (value: string | undefined): Piece[] => (value === undefined ? [] : [value]);
	switch (frame.platform) {
		case "hermes":
			return sha512Hex([
				frame.fn_name,
				frame.source,
				...(frame.column === undefined ? [] : [String(frame.column)]),
				...optional(frame.chunk_id),
			]);
		case "java":
			return javaFrameId(frame);
		case "apple":
			return sha512Hex([
				...addressIdentity(frame, debugImages),
				...optional(frame.module),
				...optional(frame.function),
				...optional(frame.image_uuid),
			]);
		case "native":
			return sha512Hex([
				...addressIdentity(frame, debugImages),
				...optional(frame.function),
				...optional(frame.filename),
				u32be(frame.lineno ?? 0),
				u32be(frame.colno ?? 0),
				...optional(frame.module),
				...(frame.inline ? ["inline"] : []),
				"native",
			]);
		case "web:javascript":
			return sha512Hex([
				frame.fn_name,
				...(frame.location ? [String(frame.location.line), String(frame.location.column)] : []),
				frame.source_url ?? "",
			]);
		case "node:javascript":
			return sha512Hex([
				...optional(frame.context_line),
				frame.filename,
				frame.function,
				u32be(frame.lineno ?? 0),
				u32be(frame.colno ?? 0),
				...optional(frame.module),
				...preAndPost(frame),
			]);
		case "python":
			return sha512Hex([
				...optional(frame.context_line),
				frame.filename,
				frame.function,
				u32be(frame.lineno ?? 0),
				...optional(frame.module),
				...preAndPost(frame),
			]);
		case "ruby":
			return sha512Hex([
				...optional(frame.context_line),
				frame.filename,
				frame.function,
				u32be(frame.lineno ?? 0),
				...preAndPost(frame),
			]);
		case "php":
			return sha512Hex([
				...optional(frame.context_line),
				...optional(frame.filename),
				...optional(frame.function),
				u32be(frame.lineno ?? 0),
				...preAndPost(frame),
			]);
		case "go":
			return sha512Hex([frame.filename, frame.function, u32be(frame.lineno)]);
		case "custom":
			return sha512Hex([
				...optional(frame.context_line),
				...optional(frame.filename),
				frame.function,
				u32be(frame.lineno ?? 0),
				u32be(frame.colno ?? 0),
				frame.lang,
				String(frame.resolved),
				...optional(frame.module),
				...preAndPost(frame),
			]);
		case "dart":
			return sha512Hex([
				...optional(frame.filename),
				...optional(frame.package),
				frame.function ?? "",
				u32be(frame.lineno ?? 0),
				u32be(frame.colno ?? 0),
			]);
	}
}

// ---------------------------------------------------------------------------
// Context lines (`frames/mod.rs`'s `ContextLine`): at most 300 characters,
// longer ones marked cut; NUL replaced, indentation kept.

export function contextLine(number: number, line: string): ContextLine {
	const chars = Array.from(line);
	let constrained = chars.slice(0, 300).join("");
	if (line.length > constrained.length) constrained += "...✂️";
	return { number, line: constrained.replaceAll("\u0000", "�") };
}

/** The lines around a frame from what its SDK sent: `get_context`. */
function sentContext(
	frame: { context_line?: string; lineno?: number; pre_context: string[]; post_context: string[] },
	limit?: number,
	reversePre = true,
): Context | undefined {
	if (frame.context_line === undefined || frame.lineno === undefined) return undefined;
	const lineno = frame.lineno;
	const pre = reversePre ? [...frame.pre_context].reverse() : frame.pre_context;
	const before = (limit === undefined ? pre : pre.slice(0, limit)).map((line, i) =>
		contextLine(Math.max(0, lineno - i - 1), line),
	);
	const after = (limit === undefined ? frame.post_context : frame.post_context.slice(0, limit)).map(
		(line, i) => contextLine(lineno + i + 1, line),
	);
	return { before, line: contextLine(lineno, frame.context_line), after };
}

// ---------------------------------------------------------------------------
// Library code: frames clients mark in-app that plainly are not.

const PY_EXTERNAL = /[/\\](?:dist|site)-packages[/\\]/u;
const PY_STDLIB_PATH = /[/\\][Ll]ib[/\\]python\p{Nd}+(?:\.\p{Nd}+)?[/\\]/u;

/** Top-level public stdlib module names across Python 3: cymbal's `STDLIB_MODULES`. */
const PY_STDLIB = new Set(
	`abc aifc argparse array ast asyncio atexit audioop base64 bdb binascii bisect builtins bz2
cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall
concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses
datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno faulthandler fcntl
filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib grp
gzip hashlib heapq hmac html http imaplib imghdr importlib inspect io ipaddress itertools json
keyword linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder
msvcrt multiprocessing netrc nntplib ntpath numbers opcode operator optparse os pathlib pdb
pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats
pty pwd py_compile pyclbr pydoc queue quopri random re readline reprlib resource rlcompleter
runpy sched secrets select selectors shelve shlex shutil signal site smtplib sndhdr socket
socketserver sqlite3 ssl stat statistics string stringprep struct subprocess sunau symtable sys
sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap threading time timeit
tkinter token tokenize tomllib trace traceback tracemalloc tty turtle types typing unicodedata
unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml
xmlrpc zipapp zipfile zipimport zlib zoneinfo`.split(/\s+/u),
);

const isPseudoFilename = (value: string) => value.startsWith("<") && value.endsWith(">");

/** A Python frame that is the standard library or an installed package: `is_library_code`. */
function pythonLibraryCode(frame: RawPythonFrame): boolean {
	const topLevel = frame.module?.split(".")[0];
	const stdlibModule = topLevel !== undefined && PY_STDLIB.has(topLevel);
	const lastSegment = frame.abs_path?.split(/[/\\]/u).at(-1);
	if (
		stdlibModule &&
		(isPseudoFilename(frame.filename) ||
			(lastSegment !== undefined && isPseudoFilename(lastSegment)))
	) {
		return true;
	}
	if (frame.abs_path !== undefined) {
		return PY_EXTERNAL.test(frame.abs_path) || PY_STDLIB_PATH.test(frame.abs_path);
	}
	if (PY_EXTERNAL.test(frame.filename)) return true;
	return stdlibModule;
}

const nodeDependency = (source: string) =>
	source.includes("node_modules") || source.startsWith("node:");

const kotlinCompose = (source: string) => {
	const normalized = source.replaceAll("\\", "/");
	return (
		normalized.includes("/kotlin/androidx/compose/") ||
		normalized.includes("/kotlin/org/jetbrains/compose/")
	);
};

/** A JavaScript source that is a dependency: `node_modules`, or Compose for the web's own. */
export const jsDependency = (source: string) =>
	source.includes("node_modules") || kotlinCompose(source);

// ---------------------------------------------------------------------------
// JavaScript: what a source map gives a position, and why it gave nothing.

/** What a source map says of a minified position: `SourceLocation`. */
export interface SourceLocation {
	/** 0-based, as symbolic gives them. */
	line: number;
	column: number;
	/** The original file, as the map names it. */
	file?: string;
	/** The enclosing function's name; anonymous; or none known. */
	scope: { kind: "named"; name: string } | { kind: "anonymous" } | { kind: "unknown" };
	/** The map's own name for the token, which Dart's `$async$` scopes use. */
	tokenName?: string;
	context?: Context;
}

/** Why a JavaScript frame resolved to nothing: `JsResolveErr`, with its message. */
export type JsResolveError =
	| { kind: "no_url_or_chunk_id" }
	| { kind: "no_sourcemap"; url: string }
	/** The map has nothing on the frame's line at or before its column. */
	| { kind: "token_not_found" }
	| { kind: "other"; message: string }
	/** Its map not loaded within the batch's symbolication budget: loading still, for the next. */
	| { kind: "pending"; ref: string };

/** How a frame whose map was still loading says so (`$exception_symbolication: "pending"`). */
export const PENDING_FAILURE = "Source map still loading for: ";

/** Whether a frame was left minified because its map was still loading: kept nowhere, so resolved next time. */
export const pendingFrame = (frame: Pick<Frame, "resolve_failure">): boolean =>
	frame.resolve_failure?.startsWith(PENDING_FAILURE) === true;

/** How a frame whose map's fetch was held back, by the project's hosts or its hour, says so (`fetcher.ts`). */
export const HELD_FAILURE = "Not fetched: ";

/**
 * Whether a frame was left minified because its map's fetch was held back:
 * kept nowhere, as one pending is. What held it back was that request's, the
 * page it came from or the hour it came in, and is not the next request's.
 */
export const heldFrame = (frame: Pick<Frame, "resolve_failure">): boolean =>
	frame.resolve_failure?.startsWith(HELD_FAILURE) === true;

const jsErrorMessage = (
	error: JsResolveError,
	frame: { function: string; line: number; column: number },
) =>
	error.kind === "no_url_or_chunk_id"
		? "This frame had no source url or chunk id"
		: error.kind === "no_sourcemap"
			? `Could not find sourcemap for source url: ${error.url}`
			: error.kind === "token_not_found"
				? `Token not found for frame: ${frame.function}:${frame.line}:${frame.column}`
				: error.kind === "pending"
					? `${PENDING_FAILURE}${error.ref}`
					: error.message;

/** Where a frame's map is: its chunk id, its script's URL, or both. */
export interface SymbolRef {
	chunkId?: string;
	url?: string;
}

/**
 * What a composed Hermes map says of a frame's bytecode offset, as
 * `RawHermesFrame::resolve_impl` finds it: its original position, 1-based,
 * the function it is in where the map has Metro's scopes, and the lines
 * around it; that the map read but the frame has no offset; or why not, in
 * cymbal's words (`HermesError`).
 */
export type HermesFound =
	| {
			kind: "located";
			line: number;
			column: number;
			file?: string;
			name?: string;
			context?: Context;
	  }
	| { kind: "no_offset" }
	| { kind: "failed"; message: string }
	/** Its map not loaded within the batch's symbolication budget, as a JavaScript frame's. */
	| { kind: "pending"; ref: string };

/** Finds a frame's position in its source map: chunk id first, then the script's URL. */
export interface SourceMapResolver {
	resolve(ref: SymbolRef, line0: number, column: number): Promise<SourceLocation | JsResolveError>;
	/**
	 * A Hermes frame's bytecode offset in the composed map uploaded under its
	 * chunk id (`hermesmap.ts`); without an offset, whether the map reads.
	 */
	hermes?(chunkId: string, offset: number | undefined): Promise<HermesFound>;
	/**
	 * Whether a symbol set was uploaded under this chunk id: a ProGuard
	 * mapping, dSYM or debug file, which are not read here.
	 */
	uploaded?(chunkId: string): Promise<boolean>;
}

/**
 * A frame's script URL as cymbal reads it: http or https only, without the
 * `:line:column` a stack line leaves on it. Undefined where it is not one.
 */
export function scriptUrl(sourceUrl: string | undefined): URL | undefined {
	if (sourceUrl === undefined) return undefined;
	if (!sourceUrl.startsWith("http://") && !sourceUrl.startsWith("https://")) return undefined;
	let url = sourceUrl;
	for (let pass = 0; pass < 2; pass++) {
		const colon = url.lastIndexOf(":");
		const slash = url.lastIndexOf("/");
		if (colon !== -1 && slash !== -1 && colon > slash) url = url.slice(0, colon);
	}
	try {
		return new URL(url);
	} catch {
		return undefined;
	}
}

const sanitized = (value: string) => sanitizeLong(value);

/** A string as cymbal's `sanitize_string` leaves it: no NUL, no runs of 50 spaces. */
export function sanitizeLong(value: string): string {
	return value.replaceAll("\u0000", "�").replace(/\p{White_Space}{50,}/gu, "<ws trimmed>");
}

/** A JavaScript frame as its input serializes, for `junk_drawer.raw_frame`. */
function rawJs(frame: RawJsFrame): Json {
	return {
		...(frame.location ? { lineno: frame.location.line, colno: frame.location.column } : {}),
		filename: frame.source_url ?? null,
		function: frame.fn_name,
		...(frame.chunk_id === undefined ? {} : { chunk_id: frame.chunk_id }),
		in_app: frame.in_app,
		synthetic: frame.synthetic,
	};
}

function rawNode(frame: RawNodeFrame): Json {
	return {
		filename: frame.filename,
		function: frame.function,
		lineno: frame.lineno ?? null,
		colno: frame.colno ?? null,
		module: frame.module ?? null,
		context_line: frame.context_line ?? null,
		pre_context: frame.pre_context,
		post_context: frame.post_context,
		...(frame.chunk_id === undefined ? {} : { chunk_id: frame.chunk_id }),
		in_app: frame.in_app,
		synthetic: frame.synthetic,
	};
}

/** A frame in the order cymbal's `Frame` serializes, its absent fields left out. */
function frameOf(fields: Omit<Frame, "raw_id">): Frame {
	const frame: Frame = {
		raw_id: "",
		mangled_name: fields.mangled_name,
		...present("line", fields.line),
		...present("column", fields.column),
		...present("source", fields.source),
		...present("module", fields.module),
		in_app: fields.in_app,
		...present("resolved_name", fields.resolved_name),
		lang: fields.lang,
		resolved: fields.resolved,
		...present("resolve_failure", fields.resolve_failure),
		synthetic: fields.synthetic,
		suspicious: fields.suspicious,
		...present("junk_drawer", fields.junk_drawer),
		...present("code_variables", fields.code_variables),
	};
	return frame;
}

/** A web JavaScript frame resolved through its map, or failing, as `RawJSFrame::resolve_frame`. */
async function resolveJs(frame: RawJsFrame, resolver: SourceMapResolver): Promise<ResolvedFrame> {
	const junk = { raw_frame: rawJs(frame) };
	const url = scriptUrl(frame.source_url);
	const sourcePath = url?.pathname;
	if (!frame.location) {
		// No position: unminified, or native.
		return {
			frame: frameOf({
				mangled_name: frame.fn_name,
				source: sourcePath,
				in_app: frame.in_app && frame.source_url !== "<anonymous>",
				resolved_name: frame.fn_name,
				lang: "javascript",
				resolved: true,
				synthetic: frame.synthetic,
				suspicious: false,
				junk_drawer: junk,
			}),
		};
	}
	const location = frame.location;
	const ref: SymbolRef = {
		...(url ? { url: url.href } : {}),
		...(frame.chunk_id === undefined ? {} : { chunkId: frame.chunk_id }),
	};
	const found: SourceLocation | JsResolveError =
		ref.url === undefined && ref.chunkId === undefined
			? { kind: "no_url_or_chunk_id" }
			: await resolver.resolve(ref, location.line - 1, location.column);
	if ("line" in found) {
		const resolvedName =
			found.scope.kind === "named"
				? sanitized(
						found.scope.name.startsWith("$async$")
							? (found.tokenName ?? found.scope.name)
							: found.scope.name,
					)
				: found.scope.kind === "anonymous"
					? "<anonymous>"
					: undefined;
		const source = found.file === undefined ? undefined : sanitized(found.file);
		return {
			frame: frameOf({
				mangled_name: frame.fn_name,
				line: found.line,
				column: found.column,
				source,
				in_app: frame.in_app && !(source !== undefined && jsDependency(source)),
				resolved_name: resolvedName,
				lang: "javascript",
				resolved: true,
				synthetic: frame.synthetic,
				suspicious: source !== undefined && source.includes("posthog-js@"),
				junk_drawer: junk,
			}),
			...(found.context ? { context: found.context } : {}),
		};
	}
	const minified =
		found.kind === "no_url_or_chunk_id"
			? false
			: found.kind === "no_sourcemap"
				? location.column > 300
				: true;
	return {
		frame: frameOf({
			mangled_name: frame.fn_name,
			line: location.line,
			column: location.column,
			source: sourcePath,
			in_app: frame.in_app,
			resolved_name: minified ? undefined : frame.fn_name,
			lang: "javascript",
			resolved: !minified,
			resolve_failure: jsErrorMessage(found, {
				function: frame.fn_name,
				line: location.line,
				column: location.column,
			}),
			synthetic: frame.synthetic,
			suspicious: false,
			junk_drawer: junk,
		}),
	};
}

/** Whether a Node frame's sent context looks minified: lines averaging over 300 bytes. */
function contextMinified(context: Context | undefined): boolean {
	if (!context) return false;
	const lines = [...context.before, ...context.after];
	const bytes = lines.reduce(
		(total, line) => total + new TextEncoder().encode(line.line).length,
		0,
	);
	return bytes / lines.length > 300;
}

/** A Node frame: passed through, or by its chunk id's map, as `RawNodeFrame::resolve_frame`. */
async function resolveNode(
	frame: RawNodeFrame,
	resolver: SourceMapResolver,
): Promise<ResolvedFrame> {
	const context = sentContext(frame);
	const inApp = frame.in_app && !nodeDependency(frame.filename);
	const passThrough = (): ResolvedFrame => ({
		frame: frameOf({
			mangled_name: frame.function,
			line: frame.lineno,
			source: frame.filename,
			module: frame.module,
			in_app: inApp,
			resolved_name: frame.function,
			lang: "javascript",
			resolved: true,
			synthetic: frame.synthetic,
			suspicious: false,
		}),
		...(context ? { context } : {}),
	});
	if (frame.chunk_id === undefined || frame.lineno === undefined || frame.colno === undefined) {
		return passThrough();
	}
	const junk = { raw_frame: rawNode(frame) };
	const found = await resolver.resolve({ chunkId: frame.chunk_id }, frame.lineno - 1, frame.colno);
	if ("line" in found) {
		const resolvedName =
			found.scope.kind === "named"
				? sanitized(found.scope.name)
				: found.scope.kind === "anonymous"
					? "<anonymous>"
					: undefined;
		const source = found.file === undefined ? undefined : sanitized(found.file);
		return {
			frame: frameOf({
				mangled_name: frame.function,
				line: found.line,
				column: found.column,
				source,
				module: frame.module,
				in_app: inApp && !(found.file !== undefined && nodeDependency(found.file)),
				resolved_name: resolvedName,
				lang: "javascript",
				resolved: true,
				synthetic: frame.synthetic,
				suspicious: false,
				junk_drawer: junk,
			}),
			...(found.context ? { context: found.context } : {}),
		};
	}
	const minified = contextMinified(context);
	return {
		frame: frameOf({
			mangled_name: frame.function,
			line: frame.lineno,
			column: frame.colno,
			module: frame.module,
			in_app: inApp,
			resolved_name: minified ? undefined : frame.function,
			lang: "javascript",
			resolved: !minified,
			resolve_failure: jsErrorMessage(found, {
				function: frame.function,
				line: frame.lineno,
				column: frame.colno,
			}),
			synthetic: frame.synthetic,
			suspicious: false,
			junk_drawer: junk,
		}),
		...(context ? { context } : {}),
	};
}

/**
 * A raw frame resolved: its frames (one, for every platform read here), each
 * with its id, and the lines around it where known.
 */
export async function resolveFrame(
	raw: RawFrame,
	resolver: SourceMapResolver,
	known?: string,
	debugImages: readonly DebugImage[] = [],
): Promise<ResolvedFrame[]> {
	const hash = known ?? (await rawFrameHash(raw, debugImages));
	const resolved = await resolvePlatform(raw, resolver, debugImages);
	resolved.frame.raw_id = `${hash}/0`;
	return [resolved];
}

async function resolvePlatform(
	raw: RawFrame,
	resolver: SourceMapResolver,
	debugImages: readonly DebugImage[],
): Promise<ResolvedFrame> {
	switch (raw.platform) {
		case "web:javascript":
			return resolveJs(raw, resolver);
		case "node:javascript":
			return resolveNode(raw, resolver);
		case "hermes":
			return resolveHermes(raw, resolver);
		case "java":
			return resolveJava(raw, resolver);
		case "apple":
			return resolveApple(raw, resolver, debugImages);
		case "native":
			return resolveNative(raw, resolver, debugImages);
		case "python": {
			const context = sentContext(raw);
			return {
				frame: frameOf({
					mangled_name: raw.function,
					line: raw.lineno,
					source: raw.filename,
					module: raw.module,
					in_app: raw.in_app && !pythonLibraryCode(raw),
					resolved_name: raw.function,
					lang: "python",
					resolved: true,
					synthetic: raw.synthetic,
					suspicious: false,
					code_variables: raw.code_variables,
				}),
				...(context ? { context } : {}),
			};
		}
		case "ruby": {
			const context = sentContext(raw);
			return {
				frame: frameOf({
					mangled_name: raw.function,
					line: raw.lineno,
					source: raw.filename,
					in_app: raw.in_app,
					resolved_name: raw.function,
					lang: "ruby",
					resolved: true,
					synthetic: raw.synthetic,
					suspicious: false,
				}),
				...(context ? { context } : {}),
			};
		}
		case "php": {
			const context = sentContext(raw);
			return {
				frame: frameOf({
					mangled_name: raw.function ?? "<unknown>",
					line: raw.lineno,
					source: raw.filename,
					in_app: raw.in_app,
					resolved_name: raw.function,
					lang: "php",
					resolved: true,
					synthetic: raw.synthetic,
					suspicious: false,
				}),
				...(context ? { context } : {}),
			};
		}
		case "go":
			return {
				frame: frameOf({
					mangled_name: raw.function,
					line: raw.lineno,
					source: raw.filename,
					in_app: raw.in_app,
					resolved_name: raw.function,
					lang: "go",
					resolved: true,
					synthetic: raw.synthetic,
					suspicious: false,
				}),
			};
		case "custom": {
			const context = sentContext(raw, 10, false);
			return {
				frame: frameOf({
					mangled_name: raw.function,
					line: raw.lineno,
					column: raw.colno,
					source: raw.filename,
					module: raw.module,
					in_app: raw.in_app,
					resolved_name: raw.function,
					lang: raw.lang,
					resolved: raw.resolved,
					synthetic: raw.synthetic,
					suspicious: false,
				}),
				...(context ? { context } : {}),
			};
		}
		case "dart":
			return {
				frame: frameOf({
					mangled_name: raw.function ?? "",
					line: raw.lineno,
					column: raw.colno,
					source: raw.abs_path,
					in_app: raw.in_app,
					resolved_name: raw.function ?? "",
					lang: "dart",
					resolved: true,
					synthetic: raw.synthetic,
					suspicious: false,
					junk_drawer: {
						raw_frame: {
							filename: raw.filename ?? null,
							function: raw.function ?? null,
							lineno: raw.lineno ?? null,
							colno: raw.colno ?? null,
							abs_path: raw.abs_path,
							package: raw.package ?? null,
							in_app: raw.in_app,
							synthetic: raw.synthetic,
						},
					},
				}),
			};
	}
}

/** The ref a frame's set is known by: its chunk id, else its script's URL (`symbol_set_ref`). */
export function frameSymbolRef(
	raw: RawFrame,
	debugImages: readonly DebugImage[] = [],
): string | undefined {
	switch (raw.platform) {
		case "web:javascript":
			return raw.chunk_id ?? scriptUrl(raw.source_url)?.href;
		case "node:javascript":
		case "hermes":
			return raw.chunk_id;
		case "java":
			return raw.map_id;
		case "apple":
		case "native":
			return debugIdOf(raw, debugImages);
		default:
			return undefined;
	}
}

/** A batch's view of the frames kept: what it found, and what it resolved. */
export interface FrameCache {
	/**
	 * Each raw frame's kept frames fetched at once, where still fresh, and
	 * the releases the batch's events may report.
	 */
	prefetch(
		hashes: readonly string[],
		releases?: { ids: string[]; hashes: string[]; refs: string[] },
	): Promise<void>;
	/** The releases found: by id, by `hash_id`, and bound to each ref's set. */
	releases(): ReleaseFound | undefined;
	get(hash: string): ResolvedFrame[] | undefined;
	put(hash: string, frames: ResolvedFrame[], symbolRef: string | undefined): void;
	/** What was resolved, kept. */
	flush(symbolSetIdOf?: (ref: string) => string | undefined): Promise<void>;
}

// ---------------------------------------------------------------------------
// Compiled platforms: Hermes, whose composed maps are read (`hermesmap.ts`);
// and Java, Apple and native, whose symbol files are not read here, as cymbal
// resolves them without (`langs/{hermes,java,apple,native}.rs`).

/** `parse_hex_address`: an address in hex, `0x` before it or not; undefined where it is none. */
export function parseHexAddress(text: string): bigint | undefined {
	let hex = text.trim();
	while (hex.startsWith("0x") || hex.startsWith("0X")) hex = hex.slice(2);
	if (!/^\+?[0-9a-fA-F]+$/u.test(hex)) return undefined;
	const value = BigInt(`0x${hex.replace("+", "")}`);
	return value < 2n ** 64n ? value : undefined;
}

const strippedAddress = (text: string) => {
	let hex = text.trim();
	while (hex.startsWith("0x") || hex.startsWith("0X")) hex = hex.slice(2);
	return hex;
};

/** `find_debug_image`: the frame's own `image_addr`, else the image whose range holds the address. */
function findDebugImage(
	address: bigint,
	frameImageAddr: string | undefined,
	images: readonly DebugImage[],
): DebugImage | undefined {
	const own = frameImageAddr === undefined ? undefined : parseHexAddress(frameImageAddr);
	for (const image of images) {
		const base = parseHexAddress(image.image_addr);
		if (own !== undefined && base !== undefined && own === base) return image;
		if (base !== undefined && image.image_size !== null) {
			const end = base + BigInt(image.image_size);
			if (address >= base && address < (end > 2n ** 64n - 1n ? 2n ** 64n - 1n : end)) return image;
		}
	}
	return undefined;
}

/** An address's image and offset in it, or why not: `find_debug_image` then `calculate_relative_addr`. */
function relativeAddress(
	frame: { instruction_addr?: string; image_addr?: string },
	images: readonly DebugImage[],
): { image: DebugImage; offset: bigint } | { error: string } {
	if (frame.instruction_addr === undefined) {
		return { error: "Invalid address format: missing instruction_addr" };
	}
	const address = parseHexAddress(frame.instruction_addr);
	if (address === undefined) {
		return { error: `Invalid address format: ${strippedAddress(frame.instruction_addr)}` };
	}
	const image = findDebugImage(address, frame.image_addr, images);
	if (!image) return { error: "No matching debug image found for frame" };
	const base = parseHexAddress(image.image_addr);
	if (base === undefined) {
		return { error: `Invalid address format: ${strippedAddress(image.image_addr)}` };
	}
	if (address < base) {
		return {
			error: `Invalid address format: instruction_addr 0x${address.toString(16)} < image_addr 0x${base.toString(16)}`,
		};
	}
	return { image, offset: address - base };
}

/** A frame's identity across launches, ASLR aside: `launch_invariant_addr`, else its address. */
function addressIdentity(
	frame: { instruction_addr?: string; image_addr?: string },
	images: readonly DebugImage[],
): Piece[] {
	const found = relativeAddress(frame, images);
	if ("image" in found) return [found.image.debug_id, `rel:0x${found.offset.toString(16)}`];
	return frame.instruction_addr === undefined ? [] : [frame.instruction_addr];
}

/** The id of the symbol file an address frame resolves against: its image's `debug_id`. */
export function debugIdOf(
	frame: { instruction_addr?: string; image_addr?: string },
	images: readonly DebugImage[],
): string | undefined {
	const found = relativeAddress(frame, images);
	return "image" in found ? found.image.debug_id : undefined;
}

/** `update_len_prefixed`: a value's length, as a big-endian u64, then its bytes. */
function lengthPrefixed(value: string): Uint8Array[] {
	const bytes = new TextEncoder().encode(value);
	return [u64be(bytes.length), bytes];
}

function u64be(value: number): Uint8Array {
	const out = new Uint8Array(8);
	const view = new DataView(out.buffer);
	view.setUint32(0, Math.floor(value / 2 ** 32));
	view.setUint32(4, value >>> 0);
	return out;
}

/** `update_optional`: a presence byte, then the value. */
const optionalPrefixed = (value: string | undefined): Uint8Array[] =>
	value === undefined ? [Uint8Array.of(0)] : [Uint8Array.of(1), ...lengthPrefixed(value)];

/** A Java frame's id: `java-v2:` and a hash of its fields, each length-prefixed. */
async function javaFrameId(frame: RawJavaFrame): Promise<string> {
	const pieces: Piece[] = [
		...optionalPrefixed(frame.filename),
		...lengthPrefixed(frame.function),
		...(frame.lineno === undefined ? [Uint8Array.of(0)] : [Uint8Array.of(1), u64be(frame.lineno)]),
		...lengthPrefixed(frame.module),
		...optionalPrefixed(frame.map_id),
	];
	if (
		frame.context_line !== undefined ||
		frame.pre_context.length > 0 ||
		frame.post_context.length > 0
	) {
		pieces.push(...optionalPrefixed(frame.context_line));
		for (const [side, lines] of [
			[0, frame.pre_context],
			[1, frame.post_context],
		] as const) {
			pieces.push(Uint8Array.of(side), u64be(lines.length), ...lines.flatMap(lengthPrefixed));
		}
	}
	return `java-v2:${await sha512Hex(pieces)}`;
}

/** An upload's id answered: whether one was uploaded, which is all a compiled frame asks. */
const uploadedUnder = async (resolver: SourceMapResolver, id: string) =>
	(await resolver.uploaded?.(id)) ?? false;

function rawHermes(frame: RawHermesFrame): Json {
	return {
		colno: frame.column ?? null,
		filename: frame.source,
		function: frame.fn_name,
		...(frame.chunk_id === undefined ? {} : { chunkId: frame.chunk_id }),
		in_app: frame.in_app,
		synthetic: frame.synthetic,
	};
}

/**
 * A Hermes frame resolved through the composed map uploaded under its chunk
 * id, as `RawHermesFrame::resolve_frame`: its original file, line, column
 * and function; without an offset, passed through as unminified; and
 * failing, on line 1 at its offset, saying why.
 */
async function resolveHermes(
	frame: RawHermesFrame,
	resolver: SourceMapResolver,
): Promise<ResolvedFrame> {
	const junk = { raw_frame: rawHermes(frame) };
	const found: HermesFound =
		frame.chunk_id === undefined
			? { kind: "failed", message: "No chunk id sent with frame" }
			: resolver.hermes
				? await resolver.hermes(frame.chunk_id, frame.column)
				: { kind: "failed", message: `No sourcemap uploaded for chunk id: ${frame.chunk_id}` };
	if (found.kind === "located") {
		const source = found.file === undefined ? undefined : sanitized(found.file);
		return {
			frame: frameOf({
				mangled_name: frame.fn_name,
				line: found.line,
				column: found.column,
				source,
				in_app: source === undefined ? frame.in_app : !source.includes("node_modules"),
				resolved_name: found.name,
				lang: "javascript",
				resolved: true,
				synthetic: frame.synthetic,
				suspicious: false,
				junk_drawer: junk,
			}),
			...(found.context ? { context: found.context } : {}),
		};
	}
	if (found.kind === "no_offset") {
		// No position: a native function, or something else not minified.
		return {
			frame: frameOf({
				mangled_name: frame.fn_name,
				source: frame.source,
				in_app: frame.in_app && frame.source !== "<anonymous>",
				resolved_name: frame.fn_name,
				lang: "javascript",
				resolved: true,
				synthetic: frame.synthetic,
				suspicious: false,
				junk_drawer: junk,
			}),
		};
	}
	return {
		frame: frameOf({
			mangled_name: frame.fn_name,
			line: 1,
			column: frame.column,
			source: frame.source,
			in_app: frame.in_app,
			lang: "javascript",
			resolved: false,
			resolve_failure: found.kind === "pending" ? `${PENDING_FAILURE}${found.ref}` : found.message,
			synthetic: frame.synthetic,
			suspicious: false,
			junk_drawer: junk,
		}),
	};
}

/** What a Java frame keeps of its client's lines: `bounded_for_junk`. */
function rawJava(frame: RawJavaFrame, contextLines: number): Json {
	const cap = (line: string) => Array.from(line).slice(0, 300).join("");
	const kept = contextLines > 0;
	return {
		filename: frame.filename ?? null,
		function: frame.function,
		lineno: frame.lineno ?? null,
		module: frame.module,
		map_id: frame.map_id ?? null,
		context_line: kept && frame.context_line !== undefined ? cap(frame.context_line) : null,
		pre_context: kept ? frame.pre_context.slice(-contextLines).map(cap) : [],
		post_context: kept ? frame.post_context.slice(0, contextLines).map(cap) : [],
		method_synthetic: frame.method_synthetic,
		in_app: frame.in_app,
		synthetic: frame.synthetic,
	};
}

/** cymbal's `context_line_count`, which bounds a Java frame's client lines. */
const JAVA_CONTEXT_LINES = 15;

/**
 * A Java frame: without a `map_id`, already readable, and passed through
 * resolved; with one, its mapping is needed, which is not read here.
 */
async function resolveJava(
	frame: RawJavaFrame,
	resolver: SourceMapResolver,
): Promise<ResolvedFrame> {
	if (frame.map_id === undefined) {
		const context = sentContext(frame, JAVA_CONTEXT_LINES);
		return {
			frame: frameOf({
				mangled_name: frame.function,
				line: frame.lineno,
				source: frame.filename,
				module: frame.module,
				in_app: frame.in_app,
				lang: "java",
				resolved: true,
				synthetic: frame.synthetic,
				suspicious: false,
				junk_drawer: { raw_frame: rawJava(frame, JAVA_CONTEXT_LINES) },
			}),
			...(context ? { context } : {}),
		};
	}
	const failure = (await uploadedUnder(resolver, frame.map_id))
		? "Invalid mapping"
		: `No proguard map uploaded for id: ${frame.map_id}`;
	return {
		frame: frameOf({
			mangled_name: frame.function,
			line: frame.lineno,
			source: frame.filename,
			module: frame.module,
			in_app: frame.in_app,
			lang: "java",
			resolved: false,
			resolve_failure: failure,
			synthetic: frame.synthetic,
			suspicious: false,
			junk_drawer: { raw_frame: rawJava(frame, 0) },
		}),
	};
}

/** Apple's own frameworks and libraries, never the app: `APPLE_SYSTEM_MODULES`. */
const APPLE_SYSTEM_MODULES = [
	"Foundation",
	"UIKit",
	"CoreFoundation",
	"SwiftUI",
	"Combine",
	"CoreGraphics",
	"QuartzCore",
	"Security",
	"CFNetwork",
	"CoreData",
	"CoreLocation",
	"AVFoundation",
	"Metal",
	"MetalKit",
	"AppKit",
	"WebKit",
	"IOKit",
	"GraphicsServices",
	"UpdateCycle",
	"UIKitCore",
	"UIKitServices",
	"UIFoundation",
	"FrontBoardServices",
	"BackBoardServices",
	"SpringBoardServices",
	"BaseBoard",
	"AttributeGraph",
	"SwiftUICore",
	"libsystem_",
	"libdispatch",
	"libswift",
	"libobjc",
	"libxpc",
	"libdyld",
];

/** An Apple frame's in-app flag: the client's, unless a system module, generated code or Compose. */
function appleInApp(
	module: string | undefined,
	path: string | undefined,
	client: boolean,
): boolean {
	const system =
		module !== undefined && APPLE_SYSTEM_MODULES.some((prefix) => module.startsWith(prefix));
	const generated = path !== undefined && (path === "<compiler-generated>" || kotlinCompose(path));
	return client && !system && !generated;
}

/** `lang_from_filename` for Apple platforms. */
function appleLang(filename: string | undefined): string {
	const extension = filename?.split(".").pop();
	switch (extension) {
		case "kt":
		case "kts":
			return "kotlin";
		case "m":
			return "objectivec";
		case "mm":
			return "objectivecpp";
		case "c":
		case "h":
			return "c";
		case "cpp":
		case "cc":
		case "cxx":
			return "cpp";
		default:
			return "swift";
	}
}

/** Where an unresolved frame was, where it has no file: its module and image, as `Module +0x…`. */
const moduleSource = (frame: { filename?: string; module?: string; image_addr?: string }) =>
	frame.filename ??
	(frame.module !== undefined && frame.image_addr !== undefined
		? `${frame.module} +${frame.image_addr}`
		: frame.module);

function rawApple(frame: RawAppleFrame): Json {
	return {
		instruction_addr: frame.instruction_addr ?? null,
		symbol_addr: frame.symbol_addr ?? null,
		image_addr: frame.image_addr ?? null,
		image_uuid: frame.image_uuid ?? null,
		module: frame.module ?? null,
		function: frame.function ?? null,
		filename: frame.filename ?? null,
		lineno: frame.lineno ?? null,
		colno: frame.colno ?? null,
		in_app: frame.in_app,
		synthetic: frame.synthetic,
	};
}

/**
 * An Apple frame: its address found in an image and its dSYM looked up,
 * which, not read here, leaves it unresolved, as without one. The name is
 * not demangled, where cymbal demangles Swift and C++.
 */
async function resolveApple(
	frame: RawAppleFrame,
	resolver: SourceMapResolver,
	images: readonly DebugImage[],
): Promise<ResolvedFrame> {
	const found = relativeAddress(frame, images);
	const failure =
		"error" in found
			? found.error
			: (await uploadedUnder(resolver, found.image.debug_id))
				? "Failed to parse dSYM: dSYMs are not read here"
				: `No dSYM uploaded for debug_id: ${found.image.debug_id}`;
	const mangled = frame.function ?? "";
	return {
		frame: frameOf({
			mangled_name: mangled,
			line: frame.lineno,
			column: frame.colno,
			source: moduleSource(frame),
			module: frame.module,
			in_app: appleInApp(frame.module, frame.filename, frame.in_app),
			resolved_name: mangled === "" ? undefined : mangled,
			lang: appleLang(frame.filename),
			resolved: false,
			resolve_failure: failure,
			synthetic: frame.synthetic,
			suspicious: false,
			junk_drawer: { raw_frame: rawApple(frame) },
		}),
	};
}

/** `is_library_source_path`: the cargo registry, git checkouts, or Rust's standard library. */
function librarySource(path: string): boolean {
	const normalized = path.replaceAll("\\", "/");
	const rustcHash = normalized
		.split("/rustc/")
		.slice(1)
		.some((rest) => {
			const segment = rest.split("/")[0] ?? "";
			return segment.length >= 7 && /^[0-9a-fA-F]+$/u.test(segment);
		});
	return (
		normalized.includes("/cargo/registry/src/") ||
		normalized.includes(".cargo/registry/src/") ||
		normalized.includes("/registry/src/index.crates.io-") ||
		normalized.includes("/cargo/git/checkouts/") ||
		normalized.includes(".cargo/git/checkouts/") ||
		rustcHash ||
		normalized.includes("/rustlib/src/rust/library/") ||
		["std", "core", "alloc", "proc_macro", "test"].some((crate) =>
			normalized.startsWith(`library/${crate}/src/`),
		)
	);
}

/** `RawNativeFrame::lang_for`: the file's extension, else the SDK's hint, else `native`. */
function nativeLang(frame: RawNativeFrame): string {
	switch (frame.filename?.split(".").pop()) {
		case "rs":
			return "rust";
		case "go":
			return "go";
		case "c":
		case "h":
			return "c";
		case "cpp":
		case "cc":
		case "cxx":
		case "hpp":
		case "hh":
		case "hxx":
			return "cpp";
		case "swift":
			return "swift";
		case "m":
			return "objectivec";
		default:
			return frame.lang ?? "native";
	}
}

function rawNative(frame: RawNativeFrame): Json {
	return {
		instruction_addr: frame.instruction_addr ?? null,
		symbol_addr: frame.symbol_addr ?? null,
		image_addr: frame.image_addr ?? null,
		lang: frame.lang ?? null,
		module: frame.module ?? null,
		function: frame.function ?? null,
		filename: frame.filename ?? null,
		lineno: frame.lineno ?? null,
		colno: frame.colno ?? null,
		client_resolved: frame.client_resolved,
		inline: frame.inline,
		in_app: frame.in_app,
		synthetic: frame.synthetic,
	};
}

/**
 * A native frame: an inline member, or one without an address, as its SDK
 * sent it; else its address looked up in its image's debug file, which, not
 * read here, leaves it unresolved. The name is not demangled.
 */
async function resolveNative(
	frame: RawNativeFrame,
	resolver: SourceMapResolver,
	images: readonly DebugImage[],
): Promise<ResolvedFrame> {
	const inApp = frame.in_app && !(frame.filename !== undefined && librarySource(frame.filename));
	if (frame.inline || frame.instruction_addr === undefined) {
		return {
			frame: frameOf({
				mangled_name: frame.function ?? "",
				line: frame.lineno,
				column: frame.colno,
				source: frame.filename,
				module: frame.module,
				in_app: inApp,
				resolved_name: frame.function,
				lang: nativeLang(frame),
				resolved: frame.function !== undefined,
				synthetic: frame.synthetic,
				suspicious: false,
				junk_drawer: { raw_frame: rawNative(frame) },
			}),
		};
	}
	const found = relativeAddress(frame, images);
	const failure =
		"error" in found
			? found.error
			: (await uploadedUnder(resolver, found.image.debug_id))
				? "Failed to parse debug symbols: debug symbols are not read here"
				: `No debug symbols uploaded for debug_id: ${found.image.debug_id}`;
	const mangled = frame.function ?? "";
	return {
		frame: frameOf({
			mangled_name: mangled,
			line: frame.lineno,
			column: frame.colno,
			source: moduleSource(frame),
			module: frame.module,
			in_app: inApp,
			resolved_name: mangled === "" ? undefined : mangled,
			lang: nativeLang(frame),
			resolved: false,
			resolve_failure: failure,
			synthetic: frame.synthetic,
			suspicious: false,
			junk_drawer: { raw_frame: rawNative(frame) },
		}),
	};
}

/** A resolver with no source maps: what a project that has uploaded none and fetches none gets. */
export const NO_SOURCE_MAPS: SourceMapResolver = {
	resolve: async (ref) =>
		ref.url !== undefined
			? { kind: "no_sourcemap", url: ref.url }
			: { kind: "other", message: `No sourcemap uploaded for chunk id: ${ref.chunkId ?? ""}` },
	hermes: async (chunkId) => ({
		kind: "failed",
		message: `No sourcemap uploaded for chunk id: ${chunkId}`,
	}),
};
