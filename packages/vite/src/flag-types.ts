/**
 * `plovent types`: the project's flags as types, for a site's type checker.
 * Each flag's key, with the variants it can give as `@plovent/vite/variants`
 * reads them (`VariantResult.variant`): an experiment's variant keys, the
 * string values its rules and default give, and `true` or `false`, for a
 * boolean value, a number or an object (whose value is the payload). Written
 * into `PloventFlags`, by declaration merging, so `useVariant`, `getVariant`,
 * `<Experiment>` and `Astro.locals.plovent.variant` take only the project's
 * keys, and an `<Experiment>`'s branches only its variants.
 *
 * The flags are the deployment's `GET /v0/flags` (FLAGS.md §5), in Rules v2's
 * `filters`, asked with a token holding `feature_flag:read`.
 */

/** A flag as `GET /v0/flags` lists it, as far as its types are read from it. */
export interface ListedFlag {
	readonly key: string;
	readonly name?: string | null | undefined;
	readonly active?: boolean | undefined;
	readonly filters?: ListedFilters | null | undefined;
}

interface ListedFilters {
	readonly default_value?: unknown;
	readonly rules?: readonly ListedRule[] | undefined;
}

interface ListedRule {
	readonly rule_type?: string | undefined;
	readonly value?: unknown;
	readonly variants?: readonly { readonly key?: unknown }[] | undefined;
}

/** What a value gives as a variant: itself where it is a string or a boolean, else `true`; none for null. */
function variantOfValue(value: unknown): string | boolean | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value === "string" || typeof value === "boolean") return value;
	return true;
}

/** The variants a flag can give, strings in order and booleans after. */
export function flagVariants(flag: ListedFlag): Array<string | boolean> {
	const strings = new Set<string>();
	const booleans = new Set<boolean>();
	const add = (variant: string | boolean | undefined) => {
		if (typeof variant === "string") strings.add(variant);
		else if (typeof variant === "boolean") booleans.add(variant);
	};
	for (const rule of flag.filters?.rules ?? []) {
		if (rule.rule_type === "experiment") {
			for (const variant of rule.variants ?? []) {
				if (typeof variant.key === "string" && variant.key !== "") strings.add(variant.key);
			}
		} else {
			add(variantOfValue(rule.value));
		}
	}
	add(variantOfValue(flag.filters?.default_value));
	return [...[...strings].sort(), ...[true, false].filter((value) => booleans.has(value))];
}

/** A variant union's text: string literals, then `boolean`, `true` or `false`; `never` for none. */
function unionText(variants: ReadonlyArray<string | boolean>): string {
	const strings = variants.filter((variant): variant is string => typeof variant === "string");
	const yes = variants.includes(true);
	const no = variants.includes(false);
	const parts = [
		...strings.map((variant) => JSON.stringify(variant)),
		...(yes && no ? ["boolean"] : yes ? ["true"] : no ? ["false"] : []),
	];
	return parts.length === 0 ? "never" : parts.join(" | ");
}

/** A comment's text, kept from closing the comment it is in. */
const commentText = (text: string): string => text.replaceAll("*/", "* /").replaceAll(/\s+/gu, " ");

/** The module the types are merged into: where `PloventFlags` is declared. */
export const TYPES_MODULE = "@plovent/vite/variants";

/**
 * A declaration file giving `PloventFlags` the project's flags, sorted by key
 * so that it changes only where they do.
 */
export function flagTypes(flags: readonly ListedFlag[]): string {
	const sorted = [...flags]
		.filter((flag) => typeof flag.key === "string" && flag.key !== "")
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	const lines = sorted.flatMap((flag) => {
		const notes = [
			...(flag.name && flag.name !== flag.key ? [commentText(flag.name)] : []),
			...(flag.active === false ? ["Off: it gives no variant, and the page its default."] : []),
		];
		return [
			...(notes.length > 0 ? [`\t\t/** ${notes.join(" ")} */`] : []),
			`\t\t${JSON.stringify(flag.key)}: ${unionText(flagVariants(flag))};`,
		];
	});
	return [
		"// The project's flags and their variants, written by `plovent types` from the",
		"// deployment: run it again when they change, rather than editing this file.",
		"",
		`import "${TYPES_MODULE}";`,
		"",
		`declare module "${TYPES_MODULE}" {`,
		"\tinterface PloventFlags {",
		...lines,
		"\t}",
		"}",
		"",
	].join("\n");
}

export interface FlagsSource {
	/** The deployment's origin. */
	readonly host: string;
	/** A token holding `feature_flag:read`. */
	readonly token: string;
	/** For a deployment serving several projects, which one (`X-Plovent-Project`). */
	readonly project?: string | undefined;
	readonly fetch?: typeof fetch | undefined;
}

/** The project's flags, from `GET /v0/flags`. Throws, saying why, where they cannot be had; never with the token. */
export async function listFlags(source: FlagsSource): Promise<ListedFlag[]> {
	const doFetch = source.fetch ?? fetch;
	const host = source.host.replace(/\/+$/u, "");
	let response: Response;
	try {
		response = await doFetch(`${host}/v0/flags`, {
			headers: {
				authorization: `Bearer ${source.token}`,
				accept: "application/json",
				...(source.project ? { "x-plovent-project": source.project } : {}),
			},
			signal: AbortSignal.timeout(30_000),
		});
	} catch (error) {
		throw new Error(
			`could not reach ${host}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	if (response.status === 401 || response.status === 403) {
		throw new Error(
			`${host} refused the token (${response.status}): it needs feature_flag:read for this project`,
		);
	}
	if (!response.ok) throw new Error(`GET /v0/flags answered ${response.status}`);
	const body = (await response.json().catch(() => undefined)) as { flags?: unknown } | undefined;
	if (!body || !Array.isArray(body.flags)) {
		throw new Error("GET /v0/flags did not answer with its flags");
	}
	return body.flags.filter(
		(flag): flag is ListedFlag =>
			typeof flag === "object" && flag !== null && typeof (flag as ListedFlag).key === "string",
	);
}
