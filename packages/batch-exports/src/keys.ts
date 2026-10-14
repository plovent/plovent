/**
 * Where a batch export's files go in a bucket, as PostHog names them
 * (`products/batch_exports/backend/temporal/destinations/utils.py` at
 * `6e7cc9f`, MIT): the prefix a template, Python's `str.format` filled with
 * the run's end (its year, month, day, hour, minute and second), its two
 * bounds and its model; then the bounds, a file number where files are
 * split, the format's extension and the codec's. Parquet records its codec
 * inside the file and is named without one, as PostHog names new exports'.
 */

export type FileFormat = "JSONLines" | "Parquet";
export type Compression = "gzip" | "brotli" | "zstd" | "lz4" | "snappy";
export type Model = "events" | "persons";

export const FILE_FORMAT_EXTENSIONS: Record<FileFormat, string> = {
	Parquet: "parquet",
	JSONLines: "jsonl",
};

export const COMPRESSION_EXTENSIONS: Record<Compression, string> = {
	gzip: "gz",
	snappy: "sz",
	brotli: "br",
	zstd: "zst",
	lz4: "lz4",
};

/** The codecs each format takes, PostHog's `S3_SUPPORTED_COMPRESSIONS`. */
export const SUPPORTED_COMPRESSIONS: Record<FileFormat, readonly Compression[]> = {
	Parquet: ["zstd", "lz4", "snappy", "gzip", "brotli"],
	JSONLines: ["gzip", "brotli"],
};

class FormatError extends Error {}

/** Python's format spec for a string: `[[fill]align][0][width][.precision][s]`. */
function formatString(value: string, spec: string): string {
	const match = /^(?:(.)?([<>^]))?(0)?(\d+)?(?:\.(\d+))?(s)?$/su.exec(spec);
	if (!match) throw new FormatError(`Invalid format specifier '${spec}' for object of type 'str'`);
	const [, fillGiven, alignGiven, zero, widthText, precisionText] = match;
	let text =
		precisionText === undefined ? value : [...value].slice(0, Number(precisionText)).join("");
	const width = widthText === undefined ? 0 : Number(widthText);
	const fill = fillGiven ?? (zero && !alignGiven ? "0" : " ");
	const align = alignGiven ?? "<";
	const length = [...text].length;
	if (width > length) {
		const pad = width - length;
		if (align === "<") text = text + fill.repeat(pad);
		else if (align === ">") text = fill.repeat(pad) + text;
		else text = fill.repeat(Math.floor(pad / 2)) + text + fill.repeat(pad - Math.floor(pad / 2));
	}
	return text;
}

/** Python's `repr` of a string, which `!r` gives. */
const pythonRepr = (value: string): string =>
	value.includes("'") && !value.includes('"')
		? `"${value.replace(/\\/g, "\\\\")}"`
		: `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/**
 * `template.format(**values)`, for string values: `{name}`, with an index
 * (`{name[0]}`), a conversion (`!s`, `!r`, `!a`) and a string's format spec;
 * `{{` and `}}` for braces. What Python would refuse throws.
 */
export function pythonFormat(template: string, values: Readonly<Record<string, string>>): string {
	let out = "";
	for (let at = 0; at < template.length;) {
		const char = template[at] as string;
		if (char === "{" && template[at + 1] === "{") {
			out += "{";
			at += 2;
			continue;
		}
		if (char === "}") {
			if (template[at + 1] !== "}")
				throw new FormatError("Single '}' encountered in format string");
			out += "}";
			at += 2;
			continue;
		}
		if (char !== "{") {
			out += char;
			at++;
			continue;
		}
		// A field runs to its matching brace; a spec may nest one level of fields, which these never are.
		const close = template.indexOf("}", at);
		if (close === -1) throw new FormatError("expected '}' before end of string");
		const field = template.slice(at + 1, close);
		if (field.includes("{")) throw new FormatError("unexpected '{' in field name");
		const fieldMatch = /^([^![:.]*)((?:\[[^\]]*\])*)(?:!([sra]))?(?::(.*))?$/s.exec(field);
		if (!fieldMatch) throw new FormatError(`invalid field '${field}'`);
		const [, name, indexes, conversion, spec] = fieldMatch as unknown as [
			string,
			string,
			string,
			string | undefined,
			string | undefined,
		];
		if (name === "" || /^\d+$/.test(name))
			throw new FormatError("Replacement index out of range for positional args tuple");
		if (!(name in values)) throw new FormatError(`'${name}'`);
		let value = values[name] as string;
		for (const [, index] of indexes.matchAll(/\[([^\]]*)\]/g)) {
			if (!/^\d+$/.test(index as string)) throw new FormatError("string indices must be integers");
			const chars = [...value];
			const at = Number(index);
			if (at >= chars.length) throw new FormatError("string index out of range");
			value = chars[at] as string;
		}
		if (conversion === "r" || conversion === "a") value = pythonRepr(value);
		out += spec === undefined || spec === "" ? value : formatString(value, spec);
		at = close + 1;
	}
	return out;
}

/** The variables a prefix may name (`get_allowed_template_variables`). */
export function templateVariables(
	dataIntervalStart: string | null,
	dataIntervalEnd: string,
	model: Model | null,
): Record<string, string> {
	const end = parseIso(dataIntervalEnd);
	const two = (n: number) => String(n).padStart(2, "0");
	return {
		second: two(end.second),
		minute: two(end.minute),
		hour: two(end.hour),
		day: two(end.day),
		month: two(end.month),
		year: String(end.year).padStart(4, "0"),
		data_interval_start: dataIntervalStart ?? "START",
		data_interval_end: dataIntervalEnd,
		table: model ?? "events",
	};
}

/**
 * An ISO 8601 date-time's wall-clock fields as written, the offset's own,
 * as Python's `datetime.fromisoformat` keeps them.
 */
function parseIso(text: string): {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
} {
	const match =
		/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,]\d+)?)?)?)?/.exec(text);
	if (!match) throw new Error(`Invalid isoformat string: '${text}'`);
	const [, year, month, day, hour, minute, second] = match;
	return {
		year: Number(year),
		month: Number(month),
		day: Number(day),
		hour: Number(hour ?? 0),
		minute: Number(minute ?? 0),
		second: Number(second ?? 0),
	};
}

/** The prefix filled in; one that does not format is used as written, and said so (`get_key_prefix`). */
export function keyPrefix(
	prefix: string,
	dataIntervalStart: string | null,
	dataIntervalEnd: string,
	model: Model | null,
	warn: (message: string) => void = () => undefined,
): string {
	try {
		return pythonFormat(prefix, templateVariables(dataIntervalStart, dataIntervalEnd, model));
	} catch (error) {
		if (!(error instanceof FormatError)) throw error;
		warn(
			`The key prefix '${prefix}' will be used as-is since it contains invalid template variables: ${error.message}`,
		);
		return prefix;
	}
}

/** A bound as Python's f-string writes it: a run from the beginning of time's start is `None`. */
const pythonStr = (value: string | null) => value ?? "None";

/** `posixpath.join(a, b)`. */
function join(a: string, b: string): string {
	if (b.startsWith("/")) return b;
	if (a === "" || a.endsWith("/")) return a + b;
	return `${a}/${b}`;
}

/** `posixpath.relpath(key, "/")` for an absolute key: its leading slashes gone, `.` for none left. */
function relative(key: string): string {
	const parts = key.split("/").filter((part) => part !== "" && part !== ".");
	const out: string[] = [];
	for (const part of parts) {
		if (part === "..") out.pop();
		else out.push(part);
	}
	return out.length === 0 ? "." : out.join("/");
}

export interface ObjectKeyOptions {
	prefix: string;
	dataIntervalStart: string | null;
	dataIntervalEnd: string;
	model: Model | null;
	fileFormat: FileFormat;
	compression?: Compression | null;
	fileNumber?: number;
	/** Where files are split, every file is numbered, the first 0. */
	includeFileNumber?: boolean;
	warn?: (message: string) => void;
}

/** A file's key (`get_object_key`). */
export function objectKey(options: ObjectKeyOptions): string {
	const prefix = keyPrefix(
		options.prefix,
		options.dataIntervalStart,
		options.dataIntervalEnd,
		options.model,
		options.warn,
	);
	let name = `${pythonStr(options.dataIntervalStart)}-${options.dataIntervalEnd}`;
	if (options.includeFileNumber) name += `-${options.fileNumber ?? 0}`;
	name += `.${FILE_FORMAT_EXTENSIONS[options.fileFormat]}`;
	if (options.compression && options.fileFormat !== "Parquet")
		name += `.${COMPRESSION_EXTENSIONS[options.compression]}`;
	const key = join(prefix, name);
	return key.startsWith("/") ? relative(key) : key;
}

/** The manifest's key, which lists a split run's files (`get_manifest_key`). */
export function manifestKey(
	prefix: string,
	dataIntervalStart: string | null,
	dataIntervalEnd: string,
	model: Model | null,
): string {
	return join(
		keyPrefix(prefix, dataIntervalStart, dataIntervalEnd, model),
		`${pythonStr(dataIntervalStart)}-${dataIntervalEnd}_manifest.json`,
	);
}
