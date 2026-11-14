/**
 * A site's design tokens read out of its stylesheets, as DTCG 2025.10
 * (`dtcg.ts`), for `plovent brand extract` and the `capturing-brand` skill:
 * deterministic, the same CSS giving the same tokens, so the agent drafts
 * the voice and leaves the numbers to this.
 *
 * Read: Tailwind 4's `@theme` blocks (`@theme`, `@theme inline`, `@theme
 * static`), and the custom properties of `:root`, `:host` and `html`, at the
 * top level or inside `@layer`; the dark values of `.dark`, `[data-theme=dark]`
 * and `@media (prefers-color-scheme: dark)` ride on their tokens as
 * `$extensions["com.plovent"].dark`. Each `@theme` variable is named by
 * Tailwind's namespace, so a token's path is the utility a site writes:
 *
 * | variable                  | token                       | type        |
 * | ------------------------- | --------------------------- | ----------- |
 * | `--color-brand-500`       | `color.brand-500`           | color       |
 * | `--font-sans`             | `font.sans`                 | fontFamily  |
 * | `--font-weight-semibold`  | `font-weight.semibold`      | fontWeight  |
 * | `--text-xl`               | `text.xl`                   | dimension   |
 * | `--text-xl--line-height`  | `text-line-height.xl`       | number      |
 * | `--leading-tight`         | `leading.tight`             | number      |
 * | `--tracking-wide`         | `tracking.wide`             | dimension   |
 * | `--spacing`, `--spacing-18` | `spacing.$root`, `spacing.18` | dimension |
 * | `--radius-lg`, `--radius` | `radius.lg`, `radius.$root` | dimension   |
 * | `--ease-snappy`           | `ease.snappy`               | cubicBezier |
 *
 * A `:root` variable no `@theme` one reads (a site without Tailwind, or
 * shadcn/ui's before Tailwind 4) is a colour where its value is one (bare
 * `H S% L%` too), a radius, a font or a spacing by its name, and is skipped
 * otherwise. A `var()` is followed: to another token, an alias
 * (`{color.primary}`); to a `:root` value, that value. What DTCG has no unit
 * or type for (`em`, `%`, `clamp()`, shadows, breakpoints, animations) is
 * skipped, and each skip said with why.
 */

import {
	parseCssColour,
	parseCssDimension,
	parseCssEasing,
	parseCssFontFamily,
	parseCssFontWeight,
	parseCssNumber,
} from "./css.ts";
import type { DtcgType } from "./dtcg.ts";

export interface Skipped {
	name: string;
	value: string;
	reason: string;
}

export interface Extracted {
	/** A DTCG document: groups by namespace, each with its `$type`, tokens sorted. */
	tokens: Record<string, Record<string, unknown>>;
	/** How many tokens it holds. */
	count: number;
	skipped: Skipped[];
}

interface Declaration {
	name: string;
	value: string;
}

interface Rule {
	prelude: string;
	declarations: Declaration[];
	children: Rule[];
}

/** CSS without its comments. */
const uncommented = (css: string) => css.replace(/\/\*[\s\S]*?\*\//gu, "");

/** A stylesheet as nested rules: enough of CSS's syntax for custom properties. */
export function parseRules(css: string): Rule[] {
	const text = uncommented(css);
	let at = 0;
	const block = (): Rule => {
		const rule: Rule = { prelude: "", declarations: [], children: [] };
		let buffer = "";
		let quote: string | null = null;
		let depth = 0;
		while (at < text.length) {
			const ch = text[at++] as string;
			if (quote) {
				buffer += ch;
				if (ch === "\\") buffer += text[at++] ?? "";
				else if (ch === quote) quote = null;
				continue;
			}
			if (ch === '"' || ch === "'") {
				quote = ch;
				buffer += ch;
				continue;
			}
			if (ch === "(") depth++;
			if (ch === ")") depth = Math.max(0, depth - 1);
			if (depth === 0 && ch === "{") {
				const child = block();
				child.prelude = buffer.trim();
				rule.children.push(child);
				buffer = "";
				continue;
			}
			if (depth === 0 && ch === "}") break;
			if (depth === 0 && ch === ";") {
				declare(rule, buffer);
				buffer = "";
				continue;
			}
			buffer += ch;
		}
		declare(rule, buffer);
		return rule;
	};
	const root: Rule[] = [];
	while (at < text.length) {
		const top = block();
		root.push(...top.children);
		if (top.declarations.length > 0)
			root.push({ prelude: "", declarations: top.declarations, children: [] });
	}
	return root;
}

function declare(rule: Rule, text: string) {
	const colon = text.indexOf(":");
	if (colon === -1) return;
	const name = text.slice(0, colon).trim();
	if (!name.startsWith("--")) return;
	const value = text
		.slice(colon + 1)
		.replace(/!important\s*$/u, "")
		.trim();
	rule.declarations.push({ name: name.replaceAll("\\", ""), value });
}

const ROOT_SELECTOR = /^(?::root|:host|html)$/u;
const DARK_SELECTOR =
	/^(?:\.dark|:root\.dark|html\.dark|\[data-theme=["']?dark["']?\]|:root\[data-theme=["']?dark["']?\]|\.dark\s+:root)$/u;

interface Sheets {
	theme: Map<string, string>;
	root: Map<string, string>;
	dark: Map<string, string>;
}

function collect(rules: readonly Rule[], into: Sheets, darkMedia = false) {
	for (const rule of rules) {
		const prelude = rule.prelude.replace(/\s+/gu, " ").trim();
		if (/^@theme\b/u.test(prelude)) {
			if (/\breference\b/u.test(prelude)) continue;
			for (const d of rule.declarations) into.theme.set(d.name, d.value);
			continue;
		}
		if (/^@layer\b/u.test(prelude)) {
			collect(rule.children, into, darkMedia);
			continue;
		}
		if (/^@media\b/u.test(prelude)) {
			if (/prefers-color-scheme\s*:\s*dark/u.test(prelude)) collect(rule.children, into, true);
			continue;
		}
		if (prelude.startsWith("@")) continue;
		const selectors = prelude.split(",").map((s) => s.trim());
		const rooted = selectors.some(
			(s) => ROOT_SELECTOR.test(s) || (darkMedia && /^:root\b/u.test(s)),
		);
		if (selectors.some((s) => DARK_SELECTOR.test(s)) || (darkMedia && rooted)) {
			for (const d of rule.declarations) into.dark.set(d.name, d.value);
		} else if (selectors.some((s) => ROOT_SELECTOR.test(s))) {
			for (const d of rule.declarations) into.root.set(d.name, d.value);
		}
	}
}

/** Tailwind 4's namespaces this reads, longest first so `font-weight` wins over `font`. */
const NAMESPACES: ReadonlyArray<{ prefix: string; group: string; type: DtcgType }> = [
	{ prefix: "font-weight", group: "font-weight", type: "fontWeight" },
	{ prefix: "color", group: "color", type: "color" },
	{ prefix: "font", group: "font", type: "fontFamily" },
	{ prefix: "text", group: "text", type: "dimension" },
	{ prefix: "leading", group: "leading", type: "number" },
	{ prefix: "tracking", group: "tracking", type: "dimension" },
	{ prefix: "spacing", group: "spacing", type: "dimension" },
	{ prefix: "radius", group: "radius", type: "dimension" },
	{ prefix: "ease", group: "ease", type: "cubicBezier" },
];

const SKIPPED_NAMESPACES =
	/^--(?:breakpoint|container|shadow|inset-shadow|drop-shadow|text-shadow|blur|perspective|aspect|animate|default)(?:-|$)/u;

interface Placed {
	group: string;
	name: string;
	type: DtcgType;
}

/** A token name as DTCG allows one: `.` as `_`, braces dropped. */
const tokenName = (raw: string) => raw.replaceAll(".", "_").replace(/[{}]/gu, "") || "$root";

/** Where a `@theme` variable goes: its namespace's group, or nowhere. */
function placeTheme(variable: string): Placed | null {
	const body = variable.slice(2);
	const lineHeight = /^text-(.+)--line-height$/u.exec(body);
	if (lineHeight)
		return { group: "text-line-height", name: tokenName(lineHeight[1] as string), type: "number" };
	// Tailwind's companions of a token (`--font-sans--font-feature-settings`): no token of their own.
	if (body.includes("--")) return null;
	for (const ns of NAMESPACES) {
		if (body === ns.prefix) return { group: ns.group, name: "$root", type: ns.type };
		if (body.startsWith(`${ns.prefix}-`)) {
			return { group: ns.group, name: tokenName(body.slice(ns.prefix.length + 1)), type: ns.type };
		}
	}
	return null;
}

/** Where a `:root` variable no `@theme` one reads goes: by its value, then its name. */
function placeRoot(variable: string, value: string): Placed | null {
	const body = variable.slice(2);
	// A namespace's name, where the value is of its type: `--font-size: 16px` is no font family.
	const themed = placeTheme(variable);
	if (
		themed &&
		valueOf(themed.type, value) !== null &&
		(themed.type !== "fontFamily" || parseCssDimension(value) === null)
	) {
		return themed;
	}
	if (parseCssColour(value, { bareHsl: true }))
		return { group: "color", name: tokenName(body), type: "color" };
	if (/^radius(?:-|$)/u.test(body))
		return { group: "radius", name: tokenName(body.slice(7)), type: "dimension" };
	if (/(?:^|-)(?:space|spacing|gap|gutter)(?:-|$)/u.test(body)) {
		return { group: "spacing", name: tokenName(body), type: "dimension" };
	}
	if (
		/(?:^|-)font(?:-family)?(?:-|$)/u.test(body) &&
		parseCssDimension(value) === null &&
		parseCssNumber(value) === null
	)
		return {
			group: "font",
			name: tokenName(body.replace(/^font-(?:family-)?/u, "")),
			type: "fontFamily",
		};
	return null;
}

/** A value read as its type; null where DTCG cannot hold it. */
function valueOf(type: DtcgType, text: string): unknown {
	switch (type) {
		case "color":
			return parseCssColour(text, { bareHsl: true });
		case "dimension":
			return parseCssDimension(text);
		case "fontFamily":
			return parseCssFontFamily(text);
		case "fontWeight":
			return parseCssFontWeight(text);
		case "number":
			return parseCssNumber(text);
		case "cubicBezier":
			return parseCssEasing(text);
		default:
			return null;
	}
}

const WHY: Partial<Record<DtcgType, string>> = {
	color:
		"not a colour this reads (a named colour other than black and white, color-mix(), relative colour)",
	dimension: "not px or rem, the only units DTCG has for a dimension",
	fontFamily: "not a list of font names",
	fontWeight: "not a weight from 1 to 1000",
	number: "not a plain number",
	cubicBezier: "not a cubic-bezier() or a named easing",
};

/** Reads stylesheets, in order (a later one's value wins), into DTCG tokens. */
export function extractTokens(stylesheets: readonly string[]): Extracted {
	const sheets: Sheets = { theme: new Map(), root: new Map(), dark: new Map() };
	for (const css of stylesheets) collect(parseRules(css), sheets);
	const skipped: Skipped[] = [];
	const groups = new Map<string, Map<string, { type: DtcgType; value: unknown; dark?: unknown }>>();
	const placed = new Map<string, Placed>();

	const themeNames = [...sheets.theme.keys()];
	for (const variable of themeNames) {
		const value = sheets.theme.get(variable) as string;
		if (value === "initial") {
			skipped.push({
				name: variable,
				value,
				reason: "resets Tailwind's namespace, which is no token",
			});
			continue;
		}
		const place = placeTheme(variable);
		if (!place) {
			skipped.push({
				name: variable,
				value,
				reason: SKIPPED_NAMESPACES.test(variable)
					? "a namespace DTCG has no type for here (shadows, breakpoints, animations and the like)"
					: "no Tailwind namespace this reads",
			});
			continue;
		}
		placed.set(variable, place);
	}
	// `:root` variables read by a `@theme` one are its values; the rest are tokens of their own.
	const readByTheme = new Set<string>();
	const reads = (value: string) =>
		[...value.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/gu)].map((m) => m[1] as string);
	for (const variable of themeNames)
		for (const read of reads(sheets.theme.get(variable) as string)) readByTheme.add(read);
	for (const [variable, value] of sheets.root) {
		if (sheets.theme.has(variable) || readByTheme.has(variable)) continue;
		const place = placeRoot(variable, resolve(value, sheets.root, 0) ?? value);
		if (!place) {
			skipped.push({
				name: variable,
				value,
				reason: "neither a colour, a font, a radius nor a spacing by its value or name",
			});
			continue;
		}
		placed.set(variable, place);
	}

	const tokenOf = new Map<string, string>();
	for (const [variable, place] of placed) tokenOf.set(variable, `${place.group}.${place.name}`);

	const light = new Map([...sheets.root, ...sheets.theme]);
	const darkVars = new Map([...sheets.root, ...sheets.dark, ...sheets.theme]);
	const aliases: Array<[string, Placed, string, string]> = [];
	for (const [variable, place] of placed) {
		const raw = (sheets.theme.get(variable) ?? sheets.root.get(variable)) as string;
		// A whole-value `var()` of another token of its type is an alias, once that token is in.
		const whole = /^var\(\s*(--[A-Za-z0-9_-]+)\s*\)$/u.exec(raw)?.[1];
		const target = whole === undefined ? undefined : tokenOf.get(whole);
		if (
			target !== undefined &&
			whole !== variable &&
			placed.get(whole as string)?.type === place.type
		) {
			aliases.push([variable, place, raw, target]);
			continue;
		}
		literal(variable, place, raw);
	}
	// An alias whose token was skipped is its value instead; a chain of them settles in a few rounds.
	for (let round = 0; round < 10 && aliases.length > 0; round++) {
		for (const [i, [variable, place, raw, target]] of [...aliases.entries()].reverse()) {
			const [group, ...name] = target.split(".");
			if (groups.get(group as string)?.has(name.join("."))) {
				put(place, `{${target}}`, undefined);
				aliases.splice(i, 1);
			} else if (round === 9 || !aliases.some(([other]) => tokenOf.get(other) === target)) {
				literal(variable, place, raw);
				aliases.splice(i, 1);
			}
		}
	}

	function literal(variable: string, place: Placed, raw: string) {
		const text = resolve(raw, light, 0);
		const value = text === null ? null : valueOf(place.type, text);
		if (value === null || value === undefined) {
			skipped.push({
				name: variable,
				value: raw,
				reason:
					text === null
						? "reads a variable that is not defined"
						: (WHY[place.type] ?? "not a value of its type"),
			});
			return;
		}
		// A `:root` token's dark value is its own in the dark block; a `@theme` one's, what it reads there.
		const ownDark = sheets.theme.has(variable) ? undefined : sheets.dark.get(variable);
		const darkText = resolve(ownDark ?? raw, darkVars, 0);
		const dark = darkText !== null && darkText !== text ? valueOf(place.type, darkText) : null;
		put(place, value, dark ?? undefined);
	}

	function put(place: Placed, value: unknown, dark: unknown) {
		let group = groups.get(place.group);
		if (!group) groups.set(place.group, (group = new Map()));
		group.set(place.name, { type: place.type, value, ...(dark === undefined ? {} : { dark }) });
	}

	const tokens: Record<string, Record<string, unknown>> = {};
	let count = 0;
	for (const groupName of [...groups.keys()].sort()) {
		const group = groups.get(groupName) as Map<
			string,
			{ type: DtcgType; value: unknown; dark?: unknown }
		>;
		const types = new Set([...group.values()].map((t) => t.type));
		const shared = types.size === 1 ? [...types][0] : undefined;
		const out: Record<string, unknown> = shared ? { $type: shared } : {};
		for (const name of [...group.keys()].sort()) {
			const token = group.get(name) as { type: DtcgType; value: unknown; dark?: unknown };
			const entry: Record<string, unknown> = { $value: token.value };
			if (!shared) entry.$type = token.type;
			if (token.dark !== undefined) entry.$extensions = { "com.plovent": { dark: token.dark } };
			out[name] = entry;
			count++;
		}
		tokens[groupName] = out;
	}
	skipped.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return { tokens, count, skipped };
}

/** A value with every `var()` replaced by what it is in `vars`, fallbacks taken; null where one is not defined. */
function resolve(value: string, vars: ReadonlyMap<string, string>, depth: number): string | null {
	if (depth > 10) return null;
	if (!value.includes("var(")) return value;
	let out = "";
	let i = 0;
	while (i < value.length) {
		const at = value.indexOf("var(", i);
		if (at === -1) {
			out += value.slice(i);
			break;
		}
		out += value.slice(i, at);
		let depthParen = 0;
		let end = at + 3;
		for (; end < value.length; end++) {
			if (value[end] === "(") depthParen++;
			if (value[end] === ")" && --depthParen === 0) break;
		}
		const inner = value.slice(at + 4, end);
		const comma = inner.indexOf(",");
		const name = (comma === -1 ? inner : inner.slice(0, comma)).trim();
		const fallback = comma === -1 ? null : inner.slice(comma + 1).trim();
		const found = vars.get(name) ?? fallback;
		if (found === null) return null;
		const resolved = resolve(found, vars, depth + 1);
		if (resolved === null) return null;
		out += resolved;
		i = end + 1;
	}
	return out;
}
