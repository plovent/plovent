/**
 * Generative Slots' catalogue and their variants' values (API.md §5.52,
 * the internal plan's B1).
 *
 * A site declares slots in its code (`defineSlot` in `@plovent/vite/react`
 * or `@plovent/astro`): a component whose props a schema types. Its build
 * collects them into a catalogue, `plovent/slots.json`, uploaded with each
 * production build (`POST /v0/slots/catalogue`) and kept here, the last
 * `CATALOGUES_KEPT`: each slot's key, version, JSON Schema and its hash, the
 * props no variant may set (`locked`), whether it migrates an older
 * version's props (`migrate`), where it is declared, and the routes that
 * render it.
 *
 * A slot experiment is an experiment of `type: "slot"` over a flag of its
 * own whose experiment rule names the slot in its `metadata` (`{ slot }`,
 * the flag's own marker, so a flag edited directly is checked as an
 * experiment's write is) and whose variants' values are objects: the
 * control's `{ slot }` alone, the code's `Default` with its own props, and
 * each test variant's a `SlotValue`, checked at every write against the
 * catalogue's entry for the slot, at most `SLOT_VALUE_BYTES` as canonical
 * JSON. Its variants are told apart by their keys, which Plovent's own
 * clients report (`$feature_flag_variant`), the only ones that render a
 * slot.
 *
 * A new catalogue is checked against the variants live on running and
 * paused slot experiments (`compareCatalogue`): one whose slot is gone, or
 * whose version or schema differs without a `migrate` from its version, is
 * incompatible, and the upload is refused in words unless forced; forced,
 * each such variant shows its control and reports no exposure, and an
 * ingestion warning (`slot_variant_incompatible`) says so.
 */

import { Validator } from "@cfworker/json-schema";
import type { ConfigProblem } from "./config.ts";
import { canonical } from "./experimentquestions.ts";
import { isRunning, type StoredExperiment, baselineKeyOf } from "./experiments.ts";
import { sha256Hex } from "./sha256.ts";
import { slotImageProblems } from "./slotassets.ts";
import type { StoredFlag } from "./store.ts";
import type { Config, Experiment as ExperimentRule, FlagValue } from "./types.ts";

type Json = Record<string, unknown>;

/** A variant's value at most, as canonical JSON: under Flagship's 10 KB, so a flag kept elsewhere still carries it. */
export const SLOT_VALUE_BYTES = 8192;
/** A catalogue at most, as sent. */
export const CATALOGUE_BYTES = 1_048_576;
/** Slots a catalogue holds at most. */
export const CATALOGUE_SLOTS = 500;
/** Catalogues kept, the newest first. */
export const CATALOGUES_KEPT = 20;
/** Assets a variant names at most. */
export const SLOT_ASSETS = 20;

/** A slot's key: letters, digits, `_`, `.` and `-`, up to 100. */
export const SLOT_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SHORT = /^[A-Za-z0-9_.:-]{1,200}$/;

/** One slot as a build declares it. */
export interface SlotEntry {
	key: string;
	/** The site's own number for its props' shape, from 1. */
	version: number;
	/** Its props' JSON Schema, the input's (`~standard.jsonSchema.input`, draft 2020-12). */
	schema: Json;
	/** SHA-256 of the schema as canonical JSON, lowercase hex. */
	schema_hash: string;
	/** Props no variant may set: the code's always. */
	locked: string[];
	/** Whether it migrates an older version's props (`migrate(vOld, props)`). */
	migrate: boolean;
	/** Where it is declared, from the site's root, and on which line; null where not said. */
	file: string | null;
	line: number | null;
	/** The routes that render it, as far as the build could tell. */
	routes: string[];
}

/** What a build uploads: `plovent/slots.json`. */
export interface SlotCatalogue {
	format: 1;
	build_id: string | null;
	release: { name: string; version: string; commit?: string } | null;
	slots: SlotEntry[];
	/** Route → the slots it renders. */
	routes: Record<string, string[]>;
}

/** A catalogue as kept: the newest is the deployed one. */
export interface StoredCatalogue extends SlotCatalogue {
	id: number;
	uploaded_at: number;
	/** The token that uploaded it. */
	uploaded_by: string;
	/** The variants it was forced past, each showing its control since. */
	forced: SlotVariantProblem[];
}

/** A test variant's value: what its slot renders with. */
export interface SlotValue {
	slot: string;
	v: number;
	/** The schema hash it was written for. */
	schema: string;
	props: Json;
	assets: Array<{ id: string; sha256: string; w: number; h: number }>;
	/** The brand pack's hash it was written under (B4); null for none. */
	brand: string | null;
	/** Its checks' id (B3); null for none. */
	checks: string | null;
}

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** A schema's hash: SHA-256 of it as canonical JSON. */
export const schemaHash = (schema: unknown): string => sha256Hex(canonical(schema));

/** A variant's spec hash (`$slot_spec_hash`): SHA-256 of its whole value as canonical JSON. */
export const specHash = (value: unknown): string => sha256Hex(canonical(value));

/** The slot an experiment rule renders: its `metadata.slot`; null for none. */
export function slotOfRule(rule: Pick<ExperimentRule, "metadata">): string | null {
	const slot = rule.metadata?.slot;
	return typeof slot === "string" ? slot : null;
}

// ---------------------------------------------------------------------------
// The catalogue, as uploaded.

const problem = (attr: string, detail: string): ConfigProblem => ({
	code: "invalid",
	attr,
	detail,
});

const stringList = (value: unknown, max: number, each: number): string[] | null =>
	Array.isArray(value) &&
	value.length <= max &&
	value.every((item) => typeof item === "string" && item.length >= 1 && item.length <= each)
		? [...new Set(value as string[])]
		: null;

/**
 * A catalogue as sent, checked: its shape, each slot's key once, each
 * schema's hash its own (worked out again here, so a catalogue says what
 * its schemas are), and its routes naming its slots. Problems never repeat
 * what was sent.
 */
export function readCatalogue(
	body: unknown,
): { catalogue: SlotCatalogue } | { problems: ConfigProblem[] } {
	if (!isObject(body)) return { problems: [problem("", "A catalogue is a JSON object.")] };
	if (body.format !== 1) return { problems: [problem("format", "Must be 1.")] };
	if (utf8Bytes(JSON.stringify(body)) > CATALOGUE_BYTES) {
		return {
			problems: [
				{
					code: "limit_exceeded",
					attr: "",
					detail: `A catalogue is at most ${CATALOGUE_BYTES} bytes.`,
				},
			],
		};
	}
	const problems: ConfigProblem[] = [];
	const buildId = body.build_id ?? null;
	if (buildId !== null && (typeof buildId !== "string" || buildId.length > 200)) {
		problems.push(problem("build_id", "A string of at most 200 characters, or null."));
	}
	let release: SlotCatalogue["release"] = null;
	if (body.release !== undefined && body.release !== null) {
		const r = body.release;
		if (
			!isObject(r) ||
			typeof r.name !== "string" ||
			typeof r.version !== "string" ||
			r.name.length > 400 ||
			r.version.length > 400 ||
			(r.commit !== undefined && (typeof r.commit !== "string" || r.commit.length > 200))
		) {
			problems.push(problem("release", "`{name, version, commit?}`, each a string, or null."));
		} else {
			release = {
				name: r.name,
				version: r.version,
				...(typeof r.commit === "string" ? { commit: r.commit } : {}),
			};
		}
	}
	if (!Array.isArray(body.slots)) {
		problems.push(problem("slots", "A list of the build's slots."));
		return { problems };
	}
	if (body.slots.length > CATALOGUE_SLOTS) {
		problems.push({
			code: "limit_exceeded",
			attr: "slots",
			detail: `A catalogue holds at most ${CATALOGUE_SLOTS} slots.`,
		});
		return { problems };
	}
	const slots: SlotEntry[] = [];
	const seen = new Set<string>();
	for (const [i, sent] of body.slots.entries()) {
		const at = `slots[${i}]`;
		if (!isObject(sent)) {
			problems.push(problem(at, "A slot is an object."));
			continue;
		}
		const before = problems.length;
		if (typeof sent.key !== "string" || !SLOT_KEY.test(sent.key)) {
			problems.push(problem(`${at}.key`, "Letters, digits, `_`, `.` and `-`, up to 100."));
		} else if (seen.has(sent.key)) {
			problems.push({ code: "not_unique", attr: `${at}.key`, detail: "Each slot's key once." });
		}
		if (
			typeof sent.version !== "number" ||
			!Number.isInteger(sent.version) ||
			sent.version < 1 ||
			sent.version > 1_000_000
		) {
			problems.push(problem(`${at}.version`, "A whole number from 1."));
		}
		if (!isObject(sent.schema)) {
			problems.push(problem(`${at}.schema`, "Its props' JSON Schema, an object."));
		} else if (sent.schema_hash !== schemaHash(sent.schema)) {
			problems.push(
				problem(
					`${at}.schema_hash`,
					"Not the schema's own: SHA-256 of the schema as canonical JSON, in lowercase hex.",
				),
			);
		} else {
			try {
				// Asked once, so a schema this server cannot read is refused now, not at a write.
				new Validator(sent.schema as never, "2020-12").validate({});
			} catch {
				problems.push(problem(`${at}.schema`, "Not a JSON Schema this server can read."));
			}
		}
		const locked = sent.locked === undefined ? [] : stringList(sent.locked, 100, 200);
		if (locked === null) problems.push(problem(`${at}.locked`, "A list of prop names."));
		if (sent.migrate !== undefined && typeof sent.migrate !== "boolean") {
			problems.push(problem(`${at}.migrate`, "A boolean."));
		}
		const file = sent.file ?? null;
		if (file !== null && (typeof file !== "string" || file.length > 1000)) {
			problems.push(problem(`${at}.file`, "A path from the site's root, or null."));
		}
		const line = sent.line ?? null;
		if (line !== null && (typeof line !== "number" || !Number.isInteger(line) || line < 1)) {
			problems.push(problem(`${at}.line`, "A line number from 1, or null."));
		}
		const routes = sent.routes === undefined ? [] : stringList(sent.routes, 1000, 1000);
		if (routes === null) problems.push(problem(`${at}.routes`, "A list of routes."));
		if (problems.length > before) continue;
		seen.add(sent.key as string);
		slots.push({
			key: sent.key as string,
			version: sent.version as number,
			schema: sent.schema as Json,
			schema_hash: sent.schema_hash as string,
			locked: (locked as string[]).sort(),
			migrate: sent.migrate === true,
			file: file as string | null,
			line: line as number | null,
			routes: (routes as string[]).sort(),
		});
	}
	const routes: Record<string, string[]> = {};
	if (body.routes !== undefined && body.routes !== null) {
		if (!isObject(body.routes)) problems.push(problem("routes", "Route → the slots it renders."));
		else {
			for (const [route, named] of Object.entries(body.routes)) {
				const list = stringList(named, CATALOGUE_SLOTS, 100);
				if (route.length > 1000 || list === null) {
					problems.push(problem("routes", "Each route names a list of slots."));
					break;
				}
				const unknown = list.filter((key) => !seen.has(key));
				if (unknown.length > 0) {
					problems.push(problem("routes", "A route names a slot the catalogue does not have."));
					break;
				}
				routes[route] = list.sort();
			}
		}
	}
	if (problems.length > 0) return { problems };
	slots.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return {
		catalogue: { format: 1, build_id: buildId as string | null, release, slots, routes },
	};
}

/** The catalogue's entry for a slot. */
export const slotEntry = (catalogue: SlotCatalogue | null, key: string): SlotEntry | undefined =>
	catalogue?.slots.find((slot) => slot.key === key);

// ---------------------------------------------------------------------------
// A variant's value, at a write.

const validators = new WeakMap<Json, Validator>();

function validatorOf(schema: Json): Validator {
	let validator = validators.get(schema);
	if (!validator) {
		validator = new Validator(schema as never, "2020-12", false);
		validators.set(schema, validator);
	}
	return validator;
}

/** A JSON pointer as a path: `#/cta` → `.cta`, `#/items/0` → `[0]`. */
function pathOf(pointer: string): string {
	return pointer
		.replace(/^#/u, "")
		.split("/")
		.filter((part) => part !== "")
		.map((part) => part.replace(/~1/gu, "/").replace(/~0/gu, "~"))
		.map((part) => (/^\d+$/u.test(part) ? `[${part}]` : `.${part}`))
		.join("");
}

/** The control's value of a slot experiment: the slot alone, the code's `Default` with its own props. */
export const controlValue = (slot: string): Json => ({ slot });

/**
 * Whether a flag's value names a slot (`{ slot: "…", … }`), as a site's
 * `resolveSlot` would render it: only a slot experiment's rule may give one.
 */
const slotShaped = (value: unknown): boolean => isObject(value) && typeof value.slot === "string";

/** Why a value naming a slot is refused anywhere but a slot experiment's rule. */
const SLOT_SHAPED =
	"An object naming a `slot` renders that slot, so only a slot experiment's rule gives one, its variants checked at their launch: make it a slot experiment (`POST /v0/slots/{key}/proposals`), or name the field otherwise.";

/**
 * What is wrong with a variant's value for `entry`, at `attr`: the control's
 * must be `{ slot }` alone; a test variant's a `SlotValue` written for the
 * slot as deployed (its version and schema hash), its props valid against
 * the schema and setting no locked prop, at most `SLOT_VALUE_BYTES`. A slot
 * the deployed catalogue lacks is said as such.
 */
export function slotValueProblems(
	value: unknown,
	slot: string,
	entry: SlotEntry | undefined,
	attr: string,
	control: boolean,
): ConfigProblem[] {
	if (!isObject(value)) return [problem(attr, "A slot experiment's variant's value is an object.")];
	if (value.slot !== slot) return [problem(`${attr}.slot`, `Must be the slot's key, \`${slot}\`.`)];
	if (control) {
		return Object.keys(value).length === 1
			? []
			: [
					problem(
						attr,
						`The control of a slot experiment is the code's own \`Default\`: its value is \`{"slot": "${slot}"}\` alone.`,
					),
				];
	}
	const bytes = utf8Bytes(canonical(value));
	if (bytes > SLOT_VALUE_BYTES) {
		return [
			{
				code: "limit_exceeded",
				attr,
				detail: `A slot variant's value is at most ${SLOT_VALUE_BYTES} bytes as canonical JSON; this one is ${bytes}. Larger content goes by reference (an asset).`,
			},
		];
	}
	if (!entry) {
		return [
			problem(
				`${attr}.slot`,
				`The deployed catalogue has no slot \`${slot}\`: deploy the build that declares it first (its catalogue is uploaded with it).`,
			),
		];
	}
	const problems: ConfigProblem[] = [];
	for (const field of Object.keys(value)) {
		if (!["slot", "v", "schema", "props", "assets", "brand", "checks"].includes(field)) {
			problems.push(problem(`${attr}.${field}`, "Not a slot variant's field."));
		}
	}
	if (value.v !== entry.version) {
		problems.push(problem(`${attr}.v`, `Must be the deployed slot's version, ${entry.version}.`));
	}
	if (value.schema !== entry.schema_hash) {
		problems.push(
			problem(`${attr}.schema`, "Must be the deployed slot's schema hash (`GET /v0/slots/{key}`)."),
		);
	}
	if (
		value.brand !== null &&
		value.brand !== undefined &&
		(typeof value.brand !== "string" || !HEX64.test(value.brand))
	) {
		problems.push(problem(`${attr}.brand`, "A brand pack's hash, or null."));
	}
	if (
		value.checks !== null &&
		value.checks !== undefined &&
		(typeof value.checks !== "string" || !SHORT.test(value.checks))
	) {
		problems.push(problem(`${attr}.checks`, "Its checks' id, or null."));
	}
	const assets = value.assets ?? [];
	if (!Array.isArray(assets) || assets.length > SLOT_ASSETS) {
		problems.push(problem(`${attr}.assets`, `A list of at most ${SLOT_ASSETS} assets.`));
	} else {
		for (const [i, asset] of assets.entries()) {
			const ok =
				isObject(asset) &&
				typeof asset.id === "string" &&
				SHORT.test(asset.id) &&
				typeof asset.sha256 === "string" &&
				HEX64.test(asset.sha256) &&
				Number.isInteger(asset.w) &&
				(asset.w as number) > 0 &&
				Number.isInteger(asset.h) &&
				(asset.h as number) > 0 &&
				Object.keys(asset).every((key) => ["id", "sha256", "w", "h"].includes(key));
			if (!ok)
				problems.push(
					problem(
						`${attr}.assets[${i}]`,
						"`{id, sha256, w, h}`: an id, a SHA-256 in hex, and its width and height in pixels.",
					),
				);
		}
	}
	if (!isObject(value.props)) {
		problems.push(problem(`${attr}.props`, "The props the slot renders with: an object."));
		return problems;
	}
	for (const name of entry.locked) {
		if (Object.hasOwn(value.props, name)) {
			problems.push(
				problem(`${attr}.props.${name}`, "Locked: the code's always, never a variant's."),
			);
		}
	}
	const checked = validatorOf(entry.schema).validate(value.props);
	if (!checked.valid) {
		// The deepest of each place's errors: what is wrong there, never what it holds.
		const said = new Set<string>();
		for (const error of checked.errors) {
			const at = `${attr}.props${pathOf(error.instanceLocation)}`;
			const detail = `Not allowed by the slot's schema (\`${error.keyword}\`): ${error.error}`;
			const key = `${at}\u0000${error.keyword}`;
			if (said.has(key) || error.keyword === "properties" || error.keyword === "allOf") continue;
			said.add(key);
			problems.push(problem(at, detail));
			if (problems.length >= 20) break;
		}
		if (said.size === 0)
			problems.push(problem(`${attr}.props`, "Not allowed by the slot's schema."));
	} else {
		// Its images (B5): each an uploaded one by `id`, with alt text, listed in `assets` at its own size.
		problems.push(...slotImageProblems(value, entry.schema, attr));
	}
	return problems;
}

/** A test variant's value, made from what is sent of it for the slot as deployed. */
export function slotValueOf(
	entry: Pick<SlotEntry, "key" | "version" | "schema_hash">,
	sent: { props?: unknown; assets?: unknown; brand?: unknown; checks?: unknown },
): Json {
	return {
		slot: entry.key,
		v: entry.version,
		schema: entry.schema_hash,
		props: sent.props,
		assets: sent.assets ?? [],
		brand: sent.brand ?? null,
		checks: sent.checks ?? null,
	};
}

/**
 * What is wrong with a flag's slot experiments' values against the deployed
 * catalogue: each experiment rule naming a slot (`metadata.slot`), its
 * baseline's value the control's and each other's a valid `SlotValue`. A
 * flag naming no slot has nothing wrong here.
 */
export function slotConfigProblems(
	config: Pick<Config, "rules" | "return_type"> & { default_value?: unknown },
	catalogue: SlotCatalogue | null,
	attr = "filters",
): ConfigProblem[] {
	const problems: ConfigProblem[] = [];
	// A value naming a slot renders it, so only a slot experiment's rule gives one: never a
	// release's, a rollout's, another experiment's or the default, which no launch checks.
	const notSlots = (value: unknown, at: string) => {
		if (slotShaped(value)) problems.push(problem(at, SLOT_SHAPED));
	};
	notSlots(config.default_value, `${attr}.default_value`);
	for (const [r, rule] of config.rules.entries()) {
		const at = `${attr}.rules[${r}]`;
		if (rule.rule_type !== "experiment") {
			if (rule.metadata?.slot !== undefined) {
				problems.push(problem(`${at}.metadata.slot`, "Only an experiment rule renders a slot."));
			}
			notSlots(rule.value, `${at}.value`);
			continue;
		}
		if (rule.metadata?.slot === undefined) {
			for (const [i, variant] of rule.variants.entries()) {
				notSlots(variant.value, `${at}.variants[${i}].value`);
			}
			continue;
		}
		const slot = slotOfRule(rule);
		if (slot === null || !SLOT_KEY.test(slot)) {
			problems.push(problem(`${at}.metadata.slot`, "A slot's key."));
			continue;
		}
		if (config.return_type !== "object") {
			problems.push(
				problem(`${attr}.return_type`, "A slot experiment's flag gives objects: `object`."),
			);
			continue;
		}
		const entry = slotEntry(catalogue, slot);
		const control = baselineKeyOf(
			null,
			rule.variants.map((variant) => variant.key),
		);
		for (const [i, variant] of rule.variants.entries()) {
			problems.push(
				...slotValueProblems(
					variant.value,
					slot,
					entry,
					`${at}.variants[${i}].value`,
					variant.key === control,
				),
			);
		}
	}
	return problems;
}

// ---------------------------------------------------------------------------
// The variants live, against a catalogue.

/** A test variant of a slot experiment that is not ended. */
export interface LiveSlotVariant {
	slot: string;
	flag: string;
	experiment_id: number;
	status: "running" | "paused" | "draft";
	variant: string;
	value: FlagValue;
	/**
	 * A router's (API.md §5.62): one of the slot experiment's variants it
	 * routes an audience to, live while it is not ended. Never the slot's own
	 * experiment.
	 */
	router?: true;
}

/** Why a variant cannot render with a catalogue's slot. */
export type SlotIncompatibility =
	| "slot_removed"
	| "schema_changed"
	| "version_changed"
	| "not_a_slot_value";

export interface SlotVariantProblem {
	slot: string;
	flag: string;
	experiment_id: number;
	variant: string;
	reason: SlotIncompatibility;
	/** The version and schema hash it was written for. */
	v: number | null;
	schema: string | null;
}

/**
 * The test variants of every slot experiment not ended nor deleted, by its
 * flag's experiment rule: a draft's too, said as such.
 */
export function liveSlotVariants(
	experiments: readonly StoredExperiment[],
	flags: readonly StoredFlag[],
): LiveSlotVariant[] {
	const byId = new Map(flags.map((flag) => [flag.id, flag]));
	const live: LiveSlotVariant[] = [];
	for (const experiment of experiments) {
		if (experiment.deleted || experiment.external || experiment.end_date !== null) continue;
		const flag =
			experiment.feature_flag_id === null ? undefined : byId.get(experiment.feature_flag_id);
		if (!flag) continue;
		if (experiment.type === "router") {
			// A router's routed variants, each once, across its routes: live while it is not ended.
			const slot = experiment.router?.slot ?? null;
			if (slot === null) continue;
			const seen = new Set<string>();
			for (const rule of flag.filters.rules) {
				if (rule.rule_type !== "experiment" || rule.metadata?.router !== true) continue;
				const status = !isRunning(experiment) ? "draft" : rule.paused ? "paused" : "running";
				for (const variant of rule.variants) {
					if (variant.key === "control" || seen.has(variant.key)) continue;
					seen.add(variant.key);
					live.push({
						slot,
						flag: flag.key,
						experiment_id: experiment.id,
						status,
						variant: variant.key,
						value: variant.value,
						router: true,
					});
				}
			}
			continue;
		}
		const rule = flag.filters.rules.find(
			(one): one is ExperimentRule =>
				one.rule_type === "experiment" &&
				(experiment.flag_rule_id === null
					? one.experiment_id === experiment.id
					: one.id === experiment.flag_rule_id),
		);
		const slot = rule ? slotOfRule(rule) : null;
		if (!rule || slot === null) continue;
		const status = !isRunning(experiment) ? "draft" : rule.paused ? "paused" : "running";
		const control = baselineKeyOf(
			experiment.baseline,
			rule.variants.map((variant) => variant.key),
		);
		for (const variant of rule.variants) {
			if (variant.key === control) continue;
			live.push({
				slot,
				flag: flag.key,
				experiment_id: experiment.id,
				status,
				variant: variant.key,
				value: variant.value,
			});
		}
	}
	return live;
}

/**
 * Whether a variant renders with the catalogue's slot: written for its
 * version and schema, or for an older version the slot migrates from.
 */
export function compatibilityOf(
	value: FlagValue,
	entry: SlotEntry | undefined,
): { ok: true; migrated: boolean } | { ok: false; reason: SlotIncompatibility } {
	if (!isObject(value) || typeof value.v !== "number" || typeof value.schema !== "string") {
		return { ok: false, reason: "not_a_slot_value" };
	}
	if (!entry) return { ok: false, reason: "slot_removed" };
	if (value.v === entry.version && value.schema === entry.schema_hash) {
		return { ok: true, migrated: false };
	}
	if (entry.migrate && value.v < entry.version) return { ok: true, migrated: true };
	return { ok: false, reason: value.v === entry.version ? "schema_changed" : "version_changed" };
}

const REASON_WORDS: Record<SlotIncompatibility, string> = {
	slot_removed: "its slot is no longer in the build",
	schema_changed: "the slot's schema changed but not its version",
	version_changed: "the slot's version changed and it supplies no `migrate` from the variant's",
	not_a_slot_value: "its value is not a slot variant's",
};

/** What a catalogue does to the live variants: those it cannot render, and those it migrates. */
export function compareCatalogue(
	next: SlotCatalogue,
	live: readonly LiveSlotVariant[],
): { incompatible: SlotVariantProblem[]; migrated: SlotVariantProblem[] } {
	const incompatible: SlotVariantProblem[] = [];
	const migrated: SlotVariantProblem[] = [];
	for (const variant of live) {
		// A draft is checked again as it launches; only what visitors are shown holds a deploy.
		if (variant.status === "draft") continue;
		const entry = slotEntry(next, variant.slot);
		const value = variant.value as Json;
		const said = {
			slot: variant.slot,
			flag: variant.flag,
			experiment_id: variant.experiment_id,
			variant: variant.variant,
			v: typeof value?.v === "number" ? value.v : null,
			schema: typeof value?.schema === "string" ? value.schema : null,
		};
		const compatible = compatibilityOf(variant.value, entry);
		if (!compatible.ok) incompatible.push({ ...said, reason: compatible.reason });
		else if (compatible.migrated) migrated.push({ ...said, reason: "version_changed" });
	}
	return { incompatible, migrated };
}

/** A refusal of a catalogue, in words: which variants it would leave behind, and how to go on. */
export function incompatibleWords(incompatible: readonly SlotVariantProblem[]): string {
	const shown = incompatible
		.slice(0, 5)
		.map(
			(one) =>
				`\`${one.slot}\`'s variant \`${one.variant}\` of the flag \`${one.flag}\` (experiment ${one.experiment_id}): ${REASON_WORDS[one.reason]}`,
		);
	const more = incompatible.length > 5 ? `; and ${incompatible.length - 5} more` : "";
	return `This build's slots would leave ${incompatible.length} live variant${incompatible.length === 1 ? "" : "s"} unable to render: ${shown.join("; ")}${more}. Bump the slot's \`version\` and give \`defineSlot\` a \`migrate(vOld, props)\`, or end those experiments first, or deploy anyway with \`force\` (PLOVENT_SLOTS_FORCE=1, or the plugin's \`slots: { force: true }\`), when each shows its control and reports no exposure until it is ended.`;
}

// ---------------------------------------------------------------------------
// Where catalogues are kept.

/** The catalogues kept, in a flags object's SQLite or in memory. */
export interface SlotRows {
	/** The newest; null before the first. */
	current(): StoredCatalogue | null;
	/** Keeps a new one as the newest, its id the next; the oldest past `CATALOGUES_KEPT` go. */
	put(catalogue: Omit<StoredCatalogue, "id">): StoredCatalogue;
}

const SLOT_SCHEMA = `
CREATE TABLE IF NOT EXISTS slot_catalogues (
	id INTEGER PRIMARY KEY,
	uploaded_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
`;

export function sqlSlotRows(sql: SqlStorage): SlotRows {
	sql.exec(SLOT_SCHEMA);
	return {
		current() {
			const row = sql
				.exec<{ id: number; doc: string }>(
					"SELECT id, doc FROM slot_catalogues ORDER BY id DESC LIMIT 1",
				)
				.toArray()[0];
			return row ? ({ ...(JSON.parse(row.doc) as object), id: row.id } as StoredCatalogue) : null;
		},
		put(catalogue) {
			const last = sql
				.exec<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM slot_catalogues")
				.toArray()[0];
			const id = (last?.id ?? 0) + 1;
			sql.exec(
				"INSERT INTO slot_catalogues (id, uploaded_at, doc) VALUES (?, ?, ?)",
				id,
				catalogue.uploaded_at,
				JSON.stringify(catalogue),
			);
			sql.exec("DELETE FROM slot_catalogues WHERE id <= ?", id - CATALOGUES_KEPT);
			return { ...structuredClone(catalogue), id };
		},
	};
}

export class MemorySlotRows implements SlotRows {
	private readonly kept: StoredCatalogue[] = [];
	current(): StoredCatalogue | null {
		const last = this.kept.at(-1);
		return last ? structuredClone(last) : null;
	}
	put(catalogue: Omit<StoredCatalogue, "id">): StoredCatalogue {
		const id = (this.kept.at(-1)?.id ?? 0) + 1;
		const stored = { ...structuredClone(catalogue), id };
		this.kept.push(stored);
		while (this.kept.length > CATALOGUES_KEPT) this.kept.shift();
		return structuredClone(stored);
	}
}
