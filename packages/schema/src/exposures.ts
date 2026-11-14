/**
 * The experiment arms a heatmap point or a recording's block was taken in, as
 * a column of its own (`exposures`, API.md §5.17 and §5.8, the internal plan
 * plan's C3): what flags the visitor was served, read from the event that
 * carried the point or the block, so a heatmap or a list of recordings is
 * filtered by an arm without reading the events table.
 *
 * Its text is a JSON object, keys in order, at most `EXPOSURES_MAX_BYTES`:
 *
 * - `"<flag>": "<variant>"`, each flag the event says the visitor was in a
 *   variant of, by the variant's key: `@plovent/browser`'s
 *   `$feature_variants`, the key of each flag an experiment split them in
 *   (its record's `variant_key`: a slot's value, an object, is named too, and
 *   a holdout or a rollout's miss is in no variant); else, from posthog-js,
 *   which sends a multivariate flag's key as its value, every
 *   `$feature/<flag>` whose value is text; and an exposure's own flag,
 *   `$feature_flag` at `$feature_flag_variant`, else at its
 *   `$feature_flag_response` as text. A flag or variant key is letters,
 *   digits, `_` and `-`, as the API takes them; anything else is no arm, and
 *   a boolean flag is none.
 * - `"$spec": {"<flag>": "<16 hex>"}`, the start of the hash of the slot
 *   variant's value shown (`$slot_spec_hash` with an exposure's
 *   `$feature_flag`), so a value changed mid-run is told from the one before.
 * - `"$cookieless": true` where the event was cookieless (`$cookieless_mode`):
 *   an experiment holds such a visitor in its control unless it splits them
 *   by visit day, and its views leave them out unless it does.
 * - `"$more": true` where flags were left out to keep within the size.
 *
 * Null where the event names no arm, and for a bot-marked one
 * (`$browser_type` `bot`), which no experiment's results count. Its size
 * keeps it within Basin SQL's 2,000-byte cap on a JSON function's argument,
 * with room to spare, so a query reads it with one.
 */

/** The most bytes of an `exposures` value: half the cap on what a Basin SQL JSON function reads. */
export const EXPOSURES_MAX_BYTES = 1_000;

/** How many characters of a `$slot_spec_hash` the column keeps: 64 bits, enough to tell values of one variant apart. */
export const EXPOSURE_SPEC_CHARS = 16;

/** The member a slot variant's spec hashes are under. */
export const EXPOSURE_SPECS = "$spec";
/** The member a cookieless visitor's point or block is marked by. */
export const EXPOSURE_COOKIELESS = "$cookieless";
/** The member that says flags were left out to keep within the size. */
export const EXPOSURE_MORE = "$more";

/** What the API takes as a flag's key and a variant's. */
const FLAG_KEY = /^[A-Za-z0-9_-]{1,400}$/;
const VARIANT_KEY = /^[A-Za-z0-9_-]{1,200}$/;
const SPEC_HASH = /^[0-9a-f]{64}$/;
const FEATURE_PREFIX = "$feature/";

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** The arms an event's properties name, by flag, and the slot specs shown; empty for none. */
export function armsOf(properties: Readonly<Record<string, unknown>>): {
	arms: Map<string, string>;
	specs: Map<string, string>;
} {
	const arms = new Map<string, string>();
	const specs = new Map<string, string>();
	const take = (flag: unknown, variant: unknown) => {
		if (typeof flag !== "string" || typeof variant !== "string") return;
		if (!FLAG_KEY.test(flag) || !VARIANT_KEY.test(variant) || arms.has(flag)) return;
		arms.set(flag, variant);
	};
	const named = properties.$feature_variants;
	if (isObject(named)) {
		// `@plovent/browser`'s: the flags an experiment split the visitor in, and no others.
		for (const [flag, variant] of Object.entries(named)) take(flag, variant);
	} else {
		for (const [key, value] of Object.entries(properties)) {
			if (key.startsWith(FEATURE_PREFIX)) take(key.slice(FEATURE_PREFIX.length), value);
		}
	}
	const flag = properties.$feature_flag;
	if (typeof flag === "string") {
		const variant = properties.$feature_flag_variant;
		take(flag, typeof variant === "string" ? variant : properties.$feature_flag_response);
		const spec = properties.$slot_spec_hash;
		if (arms.has(flag) && typeof spec === "string" && SPEC_HASH.test(spec)) {
			specs.set(flag, spec.slice(0, EXPOSURE_SPEC_CHARS));
		}
	}
	return { arms, specs };
}

/** An event's `exposures` (see above): its JSON text, or null. */
export function exposuresOf(properties: Readonly<Record<string, unknown>>): string | null {
	if (properties.$browser_type === "bot") return null;
	const { arms, specs } = armsOf(properties);
	if (arms.size === 0) return null;
	const cookieless = properties.$cookieless_mode === true;
	// What the object takes without its flags: its braces and the marks.
	let bytes = 2 + (cookieless ? `"${EXPOSURE_COOKIELESS}":true,`.length : 0);
	const kept: Array<[string, string]> = [];
	const keptSpecs: Array<[string, string]> = [];
	let more = false;
	// Room for `"$more":true,` and the specs' member, held back while flags are added.
	const reserve = `"${EXPOSURE_MORE}":true,`.length + `"${EXPOSURE_SPECS}":{},`.length;
	for (const flag of [...arms.keys()].sort()) {
		const variant = arms.get(flag) as string;
		const spec = specs.get(flag);
		const cost = flag.length + variant.length + 6 + (spec ? flag.length + spec.length + 6 : 0);
		if (bytes + cost + reserve > EXPOSURES_MAX_BYTES) {
			more = true;
			continue;
		}
		bytes += cost;
		kept.push([flag, variant]);
		if (spec) keptSpecs.push([flag, spec]);
	}
	if (kept.length === 0) return null;
	const object: Record<string, unknown> = {};
	if (cookieless) object[EXPOSURE_COOKIELESS] = true;
	if (more) object[EXPOSURE_MORE] = true;
	if (keptSpecs.length > 0) object[EXPOSURE_SPECS] = Object.fromEntries(keptSpecs);
	for (const [flag, variant] of kept) object[flag] = variant;
	return JSON.stringify(object);
}

/**
 * Recordings a day each experiment arm is recorded for, at least, whatever
 * its weight (API.md §5.8): its sessions are recorded past the project's
 * sample rate until it has this many that UTC day.
 */
export const RECORDINGS_PER_ARM = 20;

/** Between an arm's flag and variant, and a session after them, in a counted arm. */
export const ARM_SEPARATOR = "\u0000";

/**
 * The arms a recording's block was taken in, `<flag>\0<variant>`, from its
 * `exposures`: none for a cookieless visitor's, whom an experiment holds in
 * its control unless it splits them by visit day.
 */
export function recordingArms(exposures: string | null | undefined): string[] {
	if (!exposures) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(exposures);
	} catch {
		return [];
	}
	if (!isObject(parsed) || parsed[EXPOSURE_COOKIELESS] === true) return [];
	return Object.entries(parsed).flatMap(([flag, variant]) =>
		flag.startsWith("$") || typeof variant !== "string"
			? []
			: [`${flag}${ARM_SEPARATOR}${variant}`],
	);
}
