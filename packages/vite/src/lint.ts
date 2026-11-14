/**
 * `@plovent/vite/lint`: a lint plugin for oxlint (`jsPlugins`) and ESLint,
 * with one rule, `literal-flag-key`: a flag's key is a string literal where
 * it is read, so the code-reference manifest names every flag a site reads
 * from its source alone. The type checker refuses a key typed `string`, a
 * template or a union (`LiteralKey`); this refuses what it cannot, a key
 * held in a constant.
 *
 * ```jsonc
 * // .oxlintrc.json
 * { "jsPlugins": ["@plovent/vite/lint"], "rules": { "plovent/literal-flag-key": "error" } }
 * ```
 *
 * Read: `useVariant(key)`, `getVariant(ctx, key)`, `<Experiment flag={key}>`
 * and `plovent.variant(key)` (`Astro.locals.plovent.variant`).
 */

interface Node {
	readonly type: string;
	readonly [field: string]: unknown;
}

interface Context {
	report(problem: { node: Node; message: string }): void;
}

const MESSAGE =
	'Write the flag\'s key as a string literal where it is read, as in useVariant("hero-test"): the code-reference manifest names each flag a site reads by its literal, and cannot follow a variable.';

/** A string literal, or a template with nothing in it. */
function isLiteralKey(node: unknown): boolean {
	const given = node as Node | undefined;
	if (!given) return false;
	if (given.type === "Literal") return typeof given.value === "string";
	if (given.type === "TemplateLiteral") {
		return Array.isArray(given.expressions) && given.expressions.length === 0;
	}
	if (given.type === "JSXExpressionContainer") return isLiteralKey(given.expression);
	return false;
}

/** The name a callee or a JSX element is called by: its identifier, or a member's property. */
function nameOf(node: unknown): string | undefined {
	const given = node as Node | undefined;
	if (!given) return undefined;
	if (given.type === "Identifier" || given.type === "JSXIdentifier") {
		return typeof given.name === "string" ? given.name : undefined;
	}
	if (given.type === "MemberExpression" || given.type === "JSXMemberExpression") {
		return nameOf(given.property);
	}
	return undefined;
}

/** Which argument of a call is a flag's key: `useVariant`'s first, `getVariant`'s second, `plovent.variant`'s first. */
function keyArgument(call: Node): number | undefined {
	const callee = call.callee as Node | undefined;
	if (callee?.type === "Identifier") {
		if (callee.name === "useVariant") return 0;
		if (callee.name === "getVariant") return 1;
		return undefined;
	}
	if (callee?.type === "MemberExpression" && nameOf(callee.property) === "variant") {
		// `plovent.variant(…)`, `Astro.locals.plovent.variant(…)`: the object is Plovent's.
		return nameOf(callee.object) === "plovent" ? 0 : undefined;
	}
	return undefined;
}

const plugin = {
	meta: { name: "plovent" },
	rules: {
		"literal-flag-key": {
			meta: {
				type: "problem",
				docs: { description: "Require a flag's key to be a string literal where it is read" },
			},
			create(context: Context) {
				return {
					CallExpression(node: Node) {
						const at = keyArgument(node);
						if (at === undefined) return;
						const args = node.arguments as readonly Node[] | undefined;
						const key = args?.[at];
						if (!key || key.type === "SpreadElement" || !isLiteralKey(key)) {
							context.report({ node: key ?? node, message: MESSAGE });
						}
					},
					JSXOpeningElement(node: Node) {
						if (nameOf(node.name) !== "Experiment") return;
						const attributes = (node.attributes as readonly Node[] | undefined) ?? [];
						const flag = attributes.find(
							(attribute) => attribute.type === "JSXAttribute" && nameOf(attribute.name) === "flag",
						);
						if (!flag) {
							// Spread props can hide the key as well as a variable can.
							if (attributes.some((attribute) => attribute.type === "JSXSpreadAttribute")) {
								context.report({ node, message: MESSAGE });
							}
							return;
						}
						if (!isLiteralKey(flag.value)) context.report({ node: flag, message: MESSAGE });
					},
				};
			},
		},
	},
};

export default plugin;
