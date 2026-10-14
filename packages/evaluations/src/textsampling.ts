/**
 * How the judge fits a prompt too long for it: its lines numbered, then
 * lines dropped evenly until it fits. PostHog's `add_line_numbers` and
 * `reduce_by_uniform_sampling`
 * (products/ai_observability/backend/text_repr/formatters/message_formatter.py
 * at 019dfc5109), with the constants they read from `constants.py`. The
 * numbers stay on the lines kept, so a gap shows the judge where lines were
 * left out, and a `[SAMPLED VIEW: …]` line after the first two says how
 * much it sees.
 *
 * Lengths and cuts are Python's, as the judge's 150,000-character bound is:
 * a string's length is its code points, so an emoji counts one character
 * where JavaScript's `length` counts two, and a cut never splits one.
 */

/** Lines at the start never dropped: PostHog's `PRESERVE_HEADER_LINES`. */
export const PRESERVE_HEADER_LINES = 5;
/** How often a sample still too long is drawn again: PostHog's `SAMPLING_MAX_ITERATIONS`. */
const SAMPLING_MAX_ITERATIONS = 10;
/** The margin each redraw leaves: PostHog's `SAMPLING_REDUCTION_FACTOR`. */
const SAMPLING_REDUCTION_FACTOR = 0.9;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * Python's `len()` of a str: its code points. A surrogate pair is one, and
 * so is a lone surrogate, as `json.loads` leaves one in a str.
 */
export function pythonLen(text: string): number {
	let pairs = 0;
	for (let at = 0; at < text.length - 1; at++) {
		if (isHighSurrogate(text.charCodeAt(at)) && isLowSurrogate(text.charCodeAt(at + 1))) {
			pairs++;
			at++;
		}
	}
	return text.length - pairs;
}

/**
 * Python's `text[:stop]`: the first `stop` code points, never half a
 * surrogate pair; a negative stop leaves out that many from the end.
 */
export function pythonSlice(text: string, stop: number): string {
	// A string has no more code points than UTF-16 units.
	if (stop >= text.length) return text;
	const count = stop < 0 ? Math.max(0, pythonLen(text) + stop) : stop;
	let at = 0;
	for (let taken = 0; taken < count && at < text.length; taken++)
		at += isHighSurrogate(text.charCodeAt(at)) && isLowSurrogate(text.charCodeAt(at + 1)) ? 2 : 1;
	return text.slice(0, at);
}

/**
 * `format(x, ".0f")` of a percentage: the nearest whole number, a tie to
 * the even one, where `toFixed` would round a tie up.
 */
function wholePercent(x: number): string {
	const floor = Math.floor(x);
	const fraction = x - floor;
	return String(fraction > 0.5 || (fraction === 0.5 && floor % 2 === 1) ? floor + 1 : floor);
}

/** `format(total, ",")`: a whole number, its thousands set off by commas. */
const withCommas = (total: number): string => String(total).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** PostHog's `SAMPLED_VIEW_HEADER`, its `{percent:.0f}` and `{total:,}` as Python writes them. */
const sampledViewHeader = (percent: number, total: number): string =>
	`[SAMPLED VIEW: Showing ~${wholePercent(percent)}% of ${withCommas(total)} lines. ` +
	"Gaps in line numbers indicate omitted content.]";

/** Each line prefixed with its number, zero-padded to the widest: `L001: …`. */
export function addLineNumbers(text: string): string {
	const lines = text.split("\n");
	const padding = String(lines.length).length;
	return lines
		.map((line, index) => `L${String(index + 1).padStart(padding, "0")}: ${line}`)
		.join("\n");
}

/**
 * Text cut to `maxLength` characters by keeping every so many lines, and
 * whether it was cut. The first `preserveHeaderLines` lines always stay;
 * the body is sampled at an even step, a line's average length deciding
 * how many fit, and drawn again smaller while the sample is still too long.
 * Text too long on too few lines to sample, one huge payload on a line,
 * can only be cut mid-line; so is a sample still too long at the end, so
 * the result never passes `maxLength`.
 */
export function reduceByUniformSampling(
	text: string,
	maxLength: number,
	preserveHeaderLines: number = PRESERVE_HEADER_LINES,
): [string, boolean] {
	if (pythonLen(text) <= maxLength) return [text, false];

	const lines = text.split("\n");
	const totalLines = lines.length;
	if (totalLines <= preserveHeaderLines) return [pythonSlice(text, maxLength), true];

	const headerLines = lines.slice(0, preserveHeaderLines);
	const bodyLines = lines.slice(preserveHeaderLines);
	if (bodyLines.length === 0) return [pythonSlice(text, maxLength), true];

	const sampleHeaderTemplateSize = pythonLen(sampledViewHeader(100, totalLines)) + 1;
	const headerSize = pythonLen(headerLines.join("\n")) + 1 + sampleHeaderTemplateSize;
	const availableForBody = maxLength - headerSize;
	if (availableForBody <= 0) return [pythonSlice(text, maxLength), true];

	const avgLineLength =
		bodyLines.reduce((sum, line) => sum + pythonLen(line) + 1, 0) / bodyLines.length;
	let targetBodyLines = Math.trunc(availableForBody / avgLineLength);
	if (targetBodyLines >= bodyLines.length) return [pythonSlice(text, maxLength), true];
	targetBodyLines = Math.max(targetBodyLines, 1);

	/** `target` body lines at an even step, after the header with the sampled-view note third. */
	const sampleLines = (target: number): string => {
		const step = bodyLines.length / target;
		const sampled: string[] = [];
		for (let i = 0; i < target; i++) {
			const line = bodyLines[Math.trunc(i * step)];
			if (line !== undefined) sampled.push(line);
		}
		const note = sampledViewHeader((sampled.length / bodyLines.length) * 100, totalLines);
		return [...headerLines.slice(0, 2), note, ...headerLines.slice(2), ...sampled].join("\n");
	};

	// The first estimate takes the average line, but the lines drawn may be
	// longer: draw again, smaller, until the sample fits.
	let result = sampleLines(targetBodyLines);
	for (
		let iteration = 0;
		pythonLen(result) > maxLength && iteration < SAMPLING_MAX_ITERATIONS;
		iteration++
	) {
		const reductionFactor = (maxLength / pythonLen(result)) * SAMPLING_REDUCTION_FACTOR;
		targetBodyLines = Math.max(Math.trunc(targetBodyLines * reductionFactor), 1);
		result = sampleLines(targetBodyLines);
	}

	// Cut hard as the last resort, so the result is never longer than asked.
	if (pythonLen(result) > maxLength) result = pythonSlice(result, maxLength);
	return [result, true];
}
