/**
 * Generative Slots' catalogue (API.md §5.52, the internal plan's B1):
 * what a site's build declares, uploaded with each production build by
 * `@plovent/vite` (`POST /v0/slots/catalogue`), kept by the project's flags
 * object, and read by agents (`GET /v0/slots`, `GET /v0/slots/{key}`, the
 * MCP server's `slots`) before they write a slot experiment, whose
 * variants' values are checked against it at every write
 * (`@plovent/flags`' `slots.ts`).
 *
 * An upload is the deploy check: a catalogue that would leave a running or
 * paused slot experiment's variant unable to render (its slot gone, or its
 * version or schema changed with no `migrate` from the variant's version)
 * is refused in words, 409 `slot_variants_incompatible`, and the build
 * fails with them, unless it says `force`: then it is kept, each such
 * variant shows its control and reports no exposure, and an ingestion
 * warning (`slot_variant_incompatible`) says so.
 */

import {
	type ConfigProblem,
	compareCatalogue,
	compatibilityOf,
	controlValue,
	experimentStatus,
	type FlagStore,
	incompatibleWords,
	liveSlotVariants,
	readCatalogue,
	ruleOf,
	slotConfigProblems,
	slotEntry,
	type SlotEntry,
	slotOfRule,
	slotValueOf,
	slotValueProblems,
	specHash,
	type StoredCatalogue,
	type StoredExperiment,
	type StoredFlag,
} from "@plovent/flags";
import { ingestionWarning } from "@plovent/schema";
import { currentBrandHash, slotBrand } from "./brand.ts";
import { ApiError, conflict, invalid, json, notConfigured, notFound } from "./errors.ts";
import { checksHashOf, checksJson, checksRecord } from "./slotlaunch.ts";
import { iso } from "./time.ts";

type Json = Record<string, unknown>;
type Config = Parameters<typeof slotConfigProblems>[0];

const CODES: Record<string, string> = { required: "missing_field", invalid: "invalid_value" };

/** A refusal of what was sent, every problem in `extra.problems` where there is more than one. */
export function problemsError(problems: readonly ConfigProblem[]): ApiError {
	const [first, ...more] = problems;
	if (!first) return invalid("invalid_value", "the write was refused");
	const error = invalid(CODES[first.code] ?? first.code, first.detail, first.attr);
	if (more.length > 0) {
		error.body.extra = {
			problems: problems.map((p) => ({
				code: CODES[p.code] ?? p.code,
				detail: p.detail,
				attr: p.attr,
			})),
		};
	}
	return error;
}

function catalogueStore(
	store: FlagStore,
): Required<Pick<FlagStore, "slotCatalogue" | "putSlotCatalogue">> {
	if (!store.slotCatalogue || !store.putSlotCatalogue) {
		throw notConfigured("this deployment keeps no slot catalogue");
	}
	return {
		slotCatalogue: store.slotCatalogue.bind(store),
		putSlotCatalogue: store.putSlotCatalogue.bind(store),
	};
}

/** The deployed catalogue, or null before one is uploaded (or where the store keeps none). */
export async function deployedCatalogue(store: FlagStore): Promise<StoredCatalogue | null> {
	return store.slotCatalogue ? store.slotCatalogue() : null;
}

/**
 * A flag write's slot experiments checked against the deployed catalogue:
 * refused, 400, where a variant's value is not one its slot renders. A flag
 * naming no slot is not read further.
 */
export async function checkSlotFlag(
	store: FlagStore,
	filters: unknown,
	/** The flag as it is, for a change; null for one being made. */
	before: StoredFlag | null = null,
): Promise<void> {
	if (typeof filters !== "object" || filters === null) return;
	const config = filters as Partial<Config>;
	if (!Array.isArray(config.rules)) return;
	const named = (config.rules as unknown[]).flatMap((rule, i) => {
		const metadata = (rule as { metadata?: unknown } | null)?.metadata;
		return typeof metadata === "object" &&
			metadata !== null &&
			(metadata as Json).slot !== undefined
			? [{ rule: rule as Json, i }]
			: [];
	});
	// A slot rule is its slot experiment's, written by that experiment's own routes: a flag's
	// route keeps one where it is, as it is, and makes none.
	for (const { rule, i } of named) {
		const kept = before?.filters.rules.find((one) => one.id === rule.id);
		if (
			kept?.rule_type !== "experiment" ||
			kept.experiment_id !== rule.experiment_id ||
			slotOfRule(kept) !== (rule.metadata as Json).slot
		) {
			throw invalid(
				"invalid_value",
				"A rule naming a slot is its slot experiment's, made by the experiment (`POST /v0/slots/{key}/proposals`, `POST /v0/experiments` with `type: \"slot\"`): a flag's route keeps one as it is.",
				`filters.rules[${i}].metadata.slot`,
			);
		}
	}
	const problems = slotConfigProblems(
		config as Config,
		named.length > 0 ? await deployedCatalogue(store) : null,
	);
	if (problems.length > 0) throw problemsError(problems);
}

/** What an experiment's variant may send of a slot's: its props, and what it was written with. */
const SLOT_FIELDS = ["props", "assets", "brand", "checks"] as const;

/**
 * An experiment write's variants made a slot experiment's: the control's
 * value `{slot}`, each test variant's from its props for the slot as
 * deployed, checked; others refused a slot's fields. `slot` is the
 * experiment's slot, null for an experiment of another type.
 */
export async function slotVariants(
	store: FlagStore,
	slot: string | null,
	variants: readonly Json[] | null | undefined,
	/** A slot experiment being made, which sends its variants: there is no default for its test variant's props. */
	required: boolean,
): Promise<Json[] | undefined> {
	if (!variants) {
		if (required) {
			throw invalid(
				"missing_field",
				"A slot experiment sends its variants: `control`, the code's own Default, and each test variant with the props its slot renders with.",
				"variants",
			);
		}
		return undefined;
	}
	if (slot === null) {
		for (const [i, variant] of variants.entries()) {
			const field = SLOT_FIELDS.find((name) => variant[name] !== undefined);
			if (field)
				throw invalid(
					"invalid_value",
					"Only a slot experiment's variants take a slot's props.",
					`variants[${i}].${field}`,
				);
		}
		return [...variants];
	}
	const entry = slotEntry(await deployedCatalogue(store), slot);
	if (!entry) {
		throw invalid(
			"invalid_value",
			`The deployed catalogue has no slot \`${slot}\`: deploy the build that declares it first (its catalogue is uploaded with it).`,
			"slot",
		);
	}
	const problems: ConfigProblem[] = [];
	// A variant made with no brand pack's hash is stamped with the current one's (B4).
	const current = await currentBrandHash(store);
	const made = variants.map((variant, i) => {
		const { props, assets, brand, checks, ...share } = variant;
		const key =
			typeof share.key === "string" && share.key.toLowerCase() === "control"
				? "control"
				: share.key;
		if (key === "control") {
			const sent = SLOT_FIELDS.find((name) => variant[name] !== undefined);
			if (sent)
				problems.push({
					code: "invalid",
					attr: `variants[${i}].${sent}`,
					detail: "The control is the code's own Default, with its own props.",
				});
			return { ...share, value: controlValue(slot) };
		}
		if (props === undefined) {
			problems.push({
				code: "required",
				attr: `variants[${i}].props`,
				detail: "A slot experiment's test variant gives the props its slot renders with.",
			});
			return share;
		}
		const value = slotValueOf(entry, { props, assets, brand: brand ?? current, checks });
		problems.push(...slotValueProblems(value, slot, entry, `variants[${i}]`, false));
		return { ...share, value };
	});
	if (problems.length > 0) throw problemsError(problems);
	return made;
}

/**
 * Refused, 409, where the slot already has a slot experiment not ended: a
 * visitor is shown one variant of a slot, so one experiment renders it at
 * a time.
 */
export async function checkSlotFree(store: FlagStore, slot: string): Promise<void> {
	const [listed, { flags }] = await Promise.all([store.experiments({ op: "list" }), store.list()]);
	// A router routing the slot's variants is no experiment of it: it routes what one makes (§5.62).
	const taken = liveSlotVariants(listed.experiments, flags).find(
		(one) => one.slot === slot && one.router !== true,
	);
	if (taken) {
		throw conflict(
			`The slot \`${slot}\` already has an experiment not ended (${taken.experiment_id}, on the flag \`${taken.flag}\`): end it, or change its variants, first.`,
		);
	}
}

/** The slot of an experiment: its rule's `metadata.slot`. */
export function slotOfExperiment(
	rule: { metadata?: Record<string, unknown> } | undefined,
): string | null {
	const slot = rule?.metadata?.slot;
	return typeof slot === "string" ? slot : null;
}

// ---------------------------------------------------------------------------
// The catalogue.

const catalogueSummary = (catalogue: StoredCatalogue) => ({
	id: catalogue.id,
	uploaded_at: iso(catalogue.uploaded_at),
	build_id: catalogue.build_id,
	release: catalogue.release,
	slots: catalogue.slots.length,
});

/**
 * `POST /v0/slots/catalogue`: a build's catalogue, checked, compared with
 * the variants live, and kept as the deployed one; refused, 409, where it
 * would leave a live variant unable to render, unless `force`.
 */
export async function uploadCatalogue(
	store: FlagStore,
	body: unknown,
	by: string,
	now: number,
): Promise<Response> {
	const keep = catalogueStore(store);
	const force = typeof body === "object" && body !== null && (body as Json).force === true;
	if (
		typeof body === "object" &&
		body !== null &&
		(body as Json).force !== undefined &&
		typeof (body as Json).force !== "boolean"
	) {
		throw invalid("invalid_value", "A boolean.", "force");
	}
	const { force: _force, ...sent } = (
		typeof body === "object" && body !== null ? body : {}
	) as Json;
	const read = readCatalogue(typeof body === "object" && body !== null ? sent : body);
	if ("problems" in read) throw problemsError(read.problems);
	const [listed, { flags }] = await Promise.all([store.experiments({ op: "list" }), store.list()]);
	const live = liveSlotVariants(listed.experiments, flags);
	const { incompatible, migrated } = compareCatalogue(read.catalogue, live);
	if (incompatible.length > 0 && !force) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "slot_variants_incompatible",
			detail: incompatibleWords(incompatible),
			extra: { incompatible },
		});
	}
	const stored = await keep.putSlotCatalogue({
		...read.catalogue,
		uploaded_at: now,
		uploaded_by: by,
		forced: incompatible,
	});
	if (incompatible.length > 0) {
		await store.recordIngestionWarnings(
			incompatible.map((one) =>
				ingestionWarning(
					"slot_variant_incompatible",
					{
						slot: one.slot,
						flag: one.flag,
						experiment_id: one.experiment_id,
						variant: one.variant,
						reason: one.reason,
						catalogue: stored.id,
						message: `The variant \`${one.variant}\` of \`${one.flag}\` cannot render with the slot \`${one.slot}\` as deployed: it shows its control and reports no exposure until it is ended.`,
					},
					"slots",
					"catalogue",
					now,
				),
			),
			now,
		);
	}
	return json({ catalogue: catalogueSummary(stored), migrated, forced: incompatible });
}

/** The live variants of each slot, by slot. */
async function liveBySlot(store: FlagStore) {
	const [listed, { flags }] = await Promise.all([store.experiments({ op: "list" }), store.list()]);
	const live = liveSlotVariants(listed.experiments, flags);
	return { live, experiments: listed.experiments, flags };
}

const slotSummary = (entry: SlotEntry, live: number) => ({
	key: entry.key,
	version: entry.version,
	schema_hash: entry.schema_hash,
	locked: entry.locked,
	migrate: entry.migrate,
	file: entry.file,
	line: entry.line,
	routes: entry.routes,
	live_variants: live,
});

/** `GET /v0/slots`: the deployed catalogue's slots, each with how many variants are live on it. */
export async function listSlots(store: FlagStore): Promise<Response> {
	const catalogue = await deployedCatalogue(store);
	if (!catalogue) return json({ catalogue: null, slots: [], routes: {} });
	const { live } = await liveBySlot(store);
	return json({
		catalogue: catalogueSummary(catalogue),
		slots: catalogue.slots.map((entry) =>
			slotSummary(entry, live.filter((one) => one.slot === entry.key).length),
		),
		routes: catalogue.routes,
	});
}

/** Where a slot's evidence is read: its pages, and `opportunities` on the first. */
function evidenceOf(routes: readonly string[]) {
	const pages = routes.filter((route) => route.startsWith("/") && !/[*:$[\]{}()]/u.test(route));
	const [page] = pages;
	return { pages, next: page ? { tool: "opportunities", args: { page } } : null };
}

/**
 * `GET /v0/slots/{key}`: one slot as deployed, its schema whole, and its
 * variants not ended, each with its value, spec hash and whether it renders
 * with the slot as deployed, and its proposal's checks (B3); `brand` is the
 * project's current brand pack as the slot's copy reads it (B4), `evidence`
 * where the evidence pack of its pages is read (D1, §5.56): read on asking,
 * as it reads events, never here.
 */
export async function slotAt(store: FlagStore, key: string, now: number): Promise<Response> {
	const catalogue = await deployedCatalogue(store);
	const entry = slotEntry(catalogue, key);
	if (!entry) throw notFound(`the deployed catalogue has no slot \`${key}\``);
	const { live, experiments, flags } = await liveBySlot(store);
	const byId = new Map(experiments.map((one) => [one.id, one]));
	// Each proposed variant's checks (B3), as `POST /v0/slots/{key}/proposals` kept them, or
	// as its render settled them since: `pending` until it does.
	const checksOf = async (value: unknown) => {
		const id = (value as Json | null)?.checks;
		if (typeof id !== "string" || !store.slotChecks) return null;
		const record = await checksRecord(store, id, now);
		if (!record) return { id, status: null, current: false };
		return { ...checksJson(record), current: record.props_hash === checksHashOf(value as Json) };
	};
	const checks = new Map(
		await Promise.all(
			live
				.filter((one) => one.slot === key)
				.map(
					async (one) =>
						[`${one.experiment_id}:${one.variant}`, await checksOf(one.value)] as const,
				),
		),
	);
	const variants = live
		.filter((one) => one.slot === key)
		.map((one) => {
			const compatible = compatibilityOf(one.value, entry);
			const experiment = byId.get(one.experiment_id) as StoredExperiment;
			const flag = flags.find((f) => f.key === one.flag);
			return {
				flag: one.flag,
				experiment_id: one.experiment_id,
				experiment: experiment.name,
				status: experimentStatus(experiment, ruleOf(experiment, flag)),
				variant: one.variant,
				value: one.value,
				spec_hash: specHash(one.value),
				renders: compatible.ok,
				checks: checks.get(`${one.experiment_id}:${one.variant}`) ?? null,
				...(compatible.ok
					? compatible.migrated
						? { migrated: true }
						: {}
					: { reason: compatible.reason }),
			};
		});
	return json({
		...slotSummary(entry, variants.length),
		schema: entry.schema,
		// The control is the code's own Default with its own props, which the build cannot read.
		control: { value: controlValue(key), spec_hash: specHash(controlValue(key)), props: null },
		variants,
		catalogue: catalogue ? catalogueSummary(catalogue) : null,
		brand: await slotBrand(store, key),
		evidence: evidenceOf(entry.routes),
	});
}
