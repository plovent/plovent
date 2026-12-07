/**
 * A source file with its comments blanked: every character of a comment a
 * space, its newlines kept, so the text is as long as it was and every line
 * and column is where it was. A release ships its Workers' source maps so a
 * deployment's stack traces name real files and lines; the maps carry the
 * sources, and the sources' comments are working notes (what was measured
 * where, on which day), which a customer's account has no use for.
 *
 * The comments are found by a parser, rolldown's, not by looking for `//`:
 * a URL in a string, a regular expression and a template's text are left
 * alone. A file the parser cannot read is returned as it is.
 */

import { parseSync } from "rolldown/experimental";

/** Spaces for everything but the line breaks, one for each UTF-16 unit, so nothing after it moves. */
const blank = (comment: string) =>
	comment.replaceAll(/[^\n\r]/gu, (char) => " ".repeat(char.length));

/** `text`, a module named `file`, with its comments blanked in place. */
export function withoutComments(file: string, text: string): string {
	let comments: ReadonlyArray<{ start: number; end: number }>;
	try {
		const parsed = parseSync(file, text);
		if (parsed.errors.length > 0) return text;
		comments = parsed.comments;
	} catch {
		return text;
	}
	if (comments.length === 0) return text;
	let out = "";
	let at = 0;
	for (const { start, end } of [...comments].sort((a, b) => a.start - b.start)) {
		if (start < at || end > text.length) return text;
		out += text.slice(at, start) + blank(text.slice(start, end));
		at = end;
	}
	return out + text.slice(at);
}

/** A source map's first-party sources, as a bundler names them: not a dependency's. */
const ours = (source: string) =>
	!source.includes("node_modules") && /\.[cm]?[jt]sx?$/u.test(source);

/**
 * A source map's JSON with the comments blanked in its own sources, and
 * nothing else changed: the mappings point at the same lines and columns.
 */
export function mapWithoutComments(json: string): string {
	const map = JSON.parse(json) as { sources?: string[]; sourcesContent?: Array<string | null> };
	const { sources, sourcesContent } = map;
	if (!sources || !sourcesContent) return json;
	map.sourcesContent = sourcesContent.map((content, i) => {
		const source = sources[i];
		return content && source && ours(source) ? withoutComments(source, content) : content;
	});
	return JSON.stringify(map);
}
