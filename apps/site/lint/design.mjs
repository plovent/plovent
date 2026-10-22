/**
 * The site's design rules that @shadcn/lint leaves out, as an oxlint JS plugin.
 *
 * - `no-arbitrary-variants`: `data-[state=open]:`, `[&_svg]:`, `max-[960px]:`
 *   and their like. @shadcn/lint allows them on purpose; here a state is a
 *   boolean data attribute (`data-open:`), a breakpoint is a theme token
 *   (`max-split:`), and anything more is a named `@utility` in the CSS.
 * - `logical-direction`: `ml-4`, `text-left`, `border-r`, `rounded-tl-lg` and
 *   the rest of the physical inline-direction utilities, which a right-to-left
 *   page would have to find and flip. Their logical twins (`ms-4`,
 *   `text-start`, `border-e`, `rounded-ss-lg`) flip with `dir`. Transform
 *   origins and translations are geometry, not reading direction, and pass.
 *
 * - `one-corner`: any corner but the theme's one, `rounded-corner`
 *   (theme.css's --radius-corner), so corners can't drift apart class by
 *   class. `rounded-full` passes, for a circle; `rounded-none` for none.
 *
 * Each reads every string in a file, as @shadcn/lint's scanAllStrings does: a
 * class list can live in a constant, an object of variants or a cx() call.
 * Prose in JSX is text, not a string, and is not read.
 */

/** A class split at its top-level colons: its variants, then the utility. */
const parts = (token) => {
	const out = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < token.length; i++) {
		const c = token[i];
		if (c === "[" || c === "(") depth++;
		else if (c === "]" || c === ")") depth--;
		else if (c === ":" && depth === 0) {
			out.push(token.slice(start, i));
			start = i + 1;
		}
	}
	out.push(token.slice(start));
	return out;
};

const tokens = (text) => text.split(/\s+/).filter(Boolean);

/** Every string a file holds: literals and the fixed parts of template literals. */
const strings = (check) => ({
	Literal(node) {
		if (typeof node.value === "string") check(node, node.value);
	},
	TemplateElement(node) {
		check(node, node.value.cooked ?? node.value.raw);
	},
});

/** A corner utility, any side or corner of it, and its size: `rounded`, `rounded-se-lg`. */
const CORNER = /^rounded(?:-(?:s|e|t|b|l|r|ss|se|es|ee|tl|tr|bl|br))?(?:-(.+))?$/;

/** Physical inline-direction utilities, and what to write instead. */
const PHYSICAL = [
	[/^(-?)m([lr])-(.+)$/, (m) => `${m[1]}m${m[2] === "l" ? "s" : "e"}-${m[3]}`],
	[/^p([lr])-(.+)$/, (m) => `p${m[1] === "l" ? "s" : "e"}-${m[2]}`],
	[/^scroll-([mp])([lr])-(.+)$/, (m) => `scroll-${m[1]}${m[2] === "l" ? "s" : "e"}-${m[3]}`],
	[/^(-?)(left|right)-(.+)$/, (m) => `${m[1]}${m[2] === "left" ? "start" : "end"}-${m[3]}`],
	[/^text-(left|right)$/, (m) => `text-${m[1] === "left" ? "start" : "end"}`],
	[/^(float|clear)-(left|right)$/, (m) => `${m[1]}-${m[2] === "left" ? "start" : "end"}`],
	[/^border-([lr])(-.+)?$/, (m) => `border-${m[1] === "l" ? "s" : "e"}${m[2] ?? ""}`],
	[/^rounded-([lr])(-.+)?$/, (m) => `rounded-${m[1] === "l" ? "s" : "e"}${m[2] ?? ""}`],
	[
		/^rounded-([tb])([lr])(-.+)?$/,
		(m) => `rounded-${m[1] === "t" ? "s" : "e"}${m[2] === "l" ? "s" : "e"}${m[3] ?? ""}`,
	],
];

export default {
	meta: { name: "design" },
	rules: {
		"no-arbitrary-variants": {
			meta: {
				type: "problem",
				docs: {
					description: "Disallow arbitrary variants such as data-[state=open]: and [&_svg]:",
				},
			},
			create(context) {
				return strings((node, text) => {
					for (const token of tokens(text)) {
						const variants = parts(token).slice(0, -1);
						const arbitrary = variants.find((v) => v.includes("[") || v.includes("("));
						if (!arbitrary) continue;
						context.report({
							node,
							message: `"${token}" uses the arbitrary variant "${arbitrary}:". Use a named variant instead: a boolean data attribute (data-open:), a breakpoint from the theme (max-split:), or a named @utility in the CSS.`,
						});
					}
				});
			},
		},
		"one-corner": {
			meta: {
				type: "problem",
				docs: { description: "Disallow every corner radius but the theme's one" },
			},
			create(context) {
				return strings((node, text) => {
					for (const token of tokens(text)) {
						const all = parts(token);
						const utility = all.at(-1)?.replace(/^!/, "") ?? "";
						const m = CORNER.exec(utility);
						if (!m || ["corner", "full", "none"].includes(m[1] ?? "")) continue;
						context.report({
							node,
							message: `"${token}" is a corner of its own. Use "${[...all.slice(0, -1), "rounded-corner"].join(":")}", the site's one corner (theme.css's --radius-corner), or rounded-full for a circle.`,
						});
					}
				});
			},
		},
		"logical-direction": {
			meta: {
				type: "problem",
				docs: { description: "Disallow physical left/right utilities; use start/end" },
			},
			create(context) {
				return strings((node, text) => {
					for (const token of tokens(text)) {
						const all = parts(token);
						const utility = all.at(-1)?.replace(/^!/, "") ?? "";
						for (const [pattern, logical] of PHYSICAL) {
							const m = pattern.exec(utility);
							if (!m) continue;
							context.report({
								node,
								message: `"${token}" is physical, so a right-to-left page would have to flip it by hand. Use "${[...all.slice(0, -1), logical(m)].join(":")}", which follows the reading direction.`,
							});
							break;
						}
					}
				});
			},
		},
	},
};
