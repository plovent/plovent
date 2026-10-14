/**
 * Scorers (API.md §5.43): score definitions, each with immutable numbered
 * versions of its config, as PostHog's `ScoreDefinitionViewSet` keeps and
 * answers them (products/ai_observability/backend/api/score_definitions.py
 * and models/score_definitions.py at 019dfc5109). Human trace reviews score
 * against them; online evaluations do not.
 *
 * A scorer is two kinds of document in the project's flags object: the
 * definition (`score_definition`), which carries its current version's
 * number, id and config, so a list or a read is one document each; and a
 * version (`score_definition_version`) each, never changed once written,
 * naming the version it followed. The versions are the chain from the
 * definition's current one back to the first, so a version document that
 * belongs to no landed change is never read.
 *
 * A change lands as PostHog's row lock lands it, by the flags object's
 * `ifUpdatedAt`, every write moving `updated_at` on:
 * - **A new version** is written first; then the definition, moved to it,
 *   if it is still as read. Where it is not, the version is deleted, and the
 *   definition read again: a `base_version` it has moved past is refused
 *   with PostHog's 409, and otherwise the version is written again on top,
 *   as PostHog's lock would have queued it behind the other change. Two new
 *   versions from one `base_version` cannot both land.
 * - **A change of name, description or archived** is applied to the
 *   definition as read, and again to a fresh read where another change came
 *   first, as PostHog saves only the fields it changed.
 *
 * Where this differs from PostHog, by design:
 * - A list is `{score_definitions: [...], has_more}` by `limit` and
 *   `offset`; a scorer's versions `{versions: [...], count, next_cursor}`,
 *   this API's opaque cursor. `created_by` is the token's id, not a user;
 *   there is no `team`.
 * - Unknown fields are refused, as this API refuses them (API.md §3.3): a
 *   `kind` sent to `new_version` by name, where PostHog ignores it and reads
 *   the config as the scorer's own kind, as this does.
 * - Errors take this API's layout: `attr` a path (`config.options[1].key`,
 *   where PostHog's is `config__options`), the stale version's number in
 *   `extra.current_version`.
 * - No telemetry, no per-object access control (`llm_analytics:read` and
 *   `:write` are the whole of it), and no `offline_scorers/{id}/history`:
 *   offline experiments are not built.
 */

import {
	firstScorerError,
	pythonStr,
	readScoreDefinitionConfig,
	SCORER_KINDS,
	type ScorerConfig,
	type ScorerErrorDetail,
	type ScorerKind,
	type StoredScoreDefinition,
	type StoredScoreDefinitionVersion,
} from "@plovent/evaluations";
import type { EvaluationDoc, EvaluationDocWritten, FlagStore } from "@plovent/flags";
import {
	booleanField,
	charField,
	DRF,
	integerField,
	objectBody,
	onlyFields,
	pyStrip,
} from "./drf.ts";
import { ApiError, invalid, json, notFound } from "./errors.ts";
import { docRefused, type EvaluationRoute } from "./evaluationroutes.ts";
import { decodeKeyset, encodeKeyset } from "./keyset.ts";
import { readParams } from "./params.ts";
import { pageParams, wholeParam } from "./savedinsights.ts";
import { uuidOf } from "./surveys.ts";
import { iso } from "./time.ts";

/** How many times a change is tried on a fresh read before it is refused as stale. */
const ATTEMPTS = 5;

const asDefinition = (doc: EvaluationDoc) => doc as unknown as StoredScoreDefinition;
const asVersion = (doc: EvaluationDoc) => doc as unknown as StoredScoreDefinitionVersion;
const asDoc = (kept: StoredScoreDefinition | StoredScoreDefinitionVersion) =>
	kept as unknown as EvaluationDoc;

const sent = (body: Record<string, unknown>, key: string): boolean =>
	Object.hasOwn(body, key) && body[key] !== undefined;

/** Strictly after what was read, so `ifUpdatedAt` tells every write from the one before, however fast the clock. */
const nextUpdate = (kept: { updated_at: number }, now: number) =>
	Math.max(now, kept.updated_at + 1);

const STALE_DETAIL =
	"The scorer changed since you opened it. Reload the latest version and try again.";

/** PostHog's 409 for a `base_version` the scorer has moved past. */
const stale = (currentVersion: number): ApiError =>
	new ApiError(409, {
		type: "invalid_request",
		code: "conflict",
		detail: STALE_DETAIL,
		extra: { current_version: currentVersion },
	});

// ---- Answers ---------------------------------------------------------------------------

/** PostHog's `ScoreDefinitionSerializer`, but `team`. */
function definitionJson(definition: StoredScoreDefinition) {
	return {
		id: definition.id,
		name: definition.name,
		description: definition.description,
		kind: definition.kind,
		archived: definition.archived,
		current_version: definition.current_version,
		current_version_id: definition.current_version_id,
		config: definition.config,
		created_by: definition.created_by,
		created_at: iso(definition.created_at),
		updated_at: iso(definition.updated_at),
	};
}

/** PostHog's `ScoreDefinitionVersionSerializer`. */
function versionJson(version: StoredScoreDefinitionVersion, kind: ScorerKind) {
	return {
		id: version.id,
		definition_id: version.definition_id,
		version: version.version,
		kind,
		config: version.config,
		created_at: iso(version.created_at),
		created_by: version.created_by,
	};
}

// ---- What the store keeps ---------------------------------------------------------------

/** A scorer by id, archived or not: PostHog's `get_object`. */
async function storedDefinition(store: FlagStore, raw: string): Promise<StoredScoreDefinition> {
	const id = uuidOf(raw);
	const doc = id === null ? null : await store.evaluationDoc("score_definition", id);
	// DRF's bare "Not found." points a caller at nothing; a name put where the id goes lands here too.
	if (!doc)
		throw notFound(
			`No scorer '${raw}' in this project. List the project's scorers to look one up by name.`,
		);
	return asDefinition(doc);
}

/** A scorer's versions, newest first: the chain from its current version back to its first. */
async function versionsOf(
	store: FlagStore,
	definition: StoredScoreDefinition,
): Promise<StoredScoreDefinitionVersion[]> {
	const byId = new Map<string, StoredScoreDefinitionVersion>();
	for (const doc of await store.evaluationDocs("score_definition_version")) {
		const version = asVersion(doc);
		if (version.definition_id === definition.id) byId.set(version.id, version);
	}
	const chain: StoredScoreDefinitionVersion[] = [];
	let next: string | null = definition.current_version_id;
	while (next !== null) {
		const version = byId.get(next);
		if (!version) break;
		chain.push(version);
		// Taken out as it is passed, so no chain could ever loop.
		byId.delete(next);
		next = version.previous_version_id;
	}
	return chain;
}

// ---- Reading a body ------------------------------------------------------------------------

/** A path to a field in this API's layout: `config.options[1].key`. */
function attrOf(path: readonly (string | number)[]): string {
	return path
		.map((part, at) => (typeof part === "number" ? `[${part}]` : at === 0 ? part : `.${part}`))
		.join("");
}

/** A config's refusal, as PostHog's error handler picks one: its first, the path to it. */
function configRefused(errors: ScorerErrorDetail): ApiError {
	const first = firstScorerError(errors);
	return invalid(
		"invalid_value",
		first?.message ?? "This config is not valid.",
		attrOf(["config", ...(first?.path ?? [])]),
	);
}

const required = (attr: string): ApiError => invalid("required", DRF.required, attr);

/** `config`: required, not null, read as a scorer of `kind` reads it. */
function configOf(body: Record<string, unknown>, kind: ScorerKind): ScorerConfig {
	if (!sent(body, "config")) throw required("config");
	if (body.config === null) throw invalid("null", DRF.null, "config");
	const checked = readScoreDefinitionConfig(kind, body.config);
	if ("errors" in checked) throw configRefused(checked.errors);
	return checked.value;
}

/** `name`: at most 255 characters, stripped, not blank. */
const nameOf = (body: Record<string, unknown>) =>
	charField(body.name, "name", { max: 255 }) as string;

/** `description`: blank or null for none, which is kept as `""`. */
const descriptionOf = (body: Record<string, unknown>) =>
	charField(body.description, "description", { allowNull: true, allowBlank: true }) ?? "";

const READ_ONLY: Record<string, string> = Object.fromEntries(
	["id", "current_version", "current_version_id", "created_by", "created_at", "updated_at"].map(
		(field) => [field, `\`${field}\` is read only: leave it out`],
	),
);

const FIXED_KIND =
	"a scorer's `kind` is fixed once it is made: make another scorer for another kind";

// ---- Scorers ----------------------------------------------------------------------------------

const LIST_PARAMS = ["search", "kind", "archived", "order_by", "limit", "offset"];

/** A query parameter's one value, an empty one too, which PostHog's filters take as not sent. */
function queryText(params: URLSearchParams, name: string): string | undefined {
	const values = params.getAll(name);
	if (values.length > 1)
		throw invalid("invalid_value", `\`${name}\` is given more than once`, name);
	return values[0];
}

/** `ScoreDefinitionFilter.order_by`'s fields, by the name a client sorts by. */
const ORDER_FIELDS = {
	name: (definition: StoredScoreDefinition) => definition.name,
	kind: (definition: StoredScoreDefinition) => definition.kind,
	created_at: (definition: StoredScoreDefinition) => definition.created_at,
	updated_at: (definition: StoredScoreDefinition) => definition.updated_at,
	current_version: (definition: StoredScoreDefinition) => definition.current_version,
} as const;
type OrderField = keyof typeof ORDER_FIELDS;

const notAChoice = (value: string, attr: string): ApiError =>
	invalid(
		"invalid_choice",
		`Select a valid choice. ${value} is not one of the available choices.`,
		attr,
	);

/** `order_by` (django-filter's `OrderingFilter`): fields, comma-separated, `-` first for descending; empty ones passed over. */
function orderingOf(text: string | undefined): { field: OrderField; descending: boolean }[] {
	const parts = (text ?? "").split(",").filter((part) => part !== "");
	return parts.map((part) => {
		const descending = part.startsWith("-");
		const field = descending ? part.slice(1) : part;
		if (!Object.hasOwn(ORDER_FIELDS, field)) throw notAChoice(part, "order_by");
		return { field: field as OrderField, descending };
	});
}

/** PostHog's `ordering = ["name", "id"]`: what the list is in unless asked, and how ties fall. */
function compareBy(orderings: readonly { field: OrderField; descending: boolean }[]) {
	const keys = [
		...orderings,
		{ field: "name" as const, descending: false },
		{ field: "id" as const, descending: false },
	];
	return (a: StoredScoreDefinition, b: StoredScoreDefinition): number => {
		for (const { field, descending } of keys) {
			const x = field === "id" ? a.id : ORDER_FIELDS[field](a);
			const y = field === "id" ? b.id : ORDER_FIELDS[field](b);
			const order = x < y ? -1 : x > y ? 1 : 0;
			if (order !== 0) return descending ? -order : order;
		}
		return 0;
	};
}

/** django-filter's `BooleanWidget`: these, in any case, and nothing else. */
const BOOLEAN_WIDGET = new Map([
	["true", true],
	["1", true],
	["false", false],
	["0", false],
]);

/**
 * `GET /v0/score_definitions`: the project's scorers by name unless
 * `order_by` says, a page at a time. Active ones only, unless `archived` is
 * one of PostHog's booleans, read as PostHog reads it: stripped to decide
 * whether it was said, but not to say which.
 */
export async function listScoreDefinitions(route: EvaluationRoute): Promise<Response> {
	const params = readParams(route.url, LIST_PARAMS);
	const search = queryText(params, "search");
	if (search?.includes("\u0000"))
		throw invalid("null_characters_not_allowed", DRF.nullCharacters, "search");
	const kind = queryText(params, "kind") || undefined;
	if (kind !== undefined && !(SCORER_KINDS as readonly string[]).includes(kind))
		throw notAChoice(kind, "kind");
	const archivedText = queryText(params, "archived");
	const archivedSaid =
		archivedText !== undefined && BOOLEAN_WIDGET.has(pyStrip(archivedText).toLowerCase());
	const archived =
		archivedText === undefined ? undefined : BOOLEAN_WIDGET.get(archivedText.toLowerCase());
	const ordering = orderingOf(queryText(params, "order_by"));
	const { limit, offset } = pageParams(params);
	// Django's `icontains` on PostgreSQL: `UPPER(name) LIKE UPPER(%value%)`.
	const needle = search ? search.toUpperCase() : undefined;
	const found = (await route.store.evaluationDocs("score_definition"))
		.map(asDefinition)
		.filter((definition) => archivedSaid || !definition.archived)
		.filter((definition) => archived === undefined || definition.archived === archived)
		.filter((definition) => kind === undefined || definition.kind === kind)
		.filter(
			(definition) =>
				needle === undefined ||
				definition.name.toUpperCase().includes(needle) ||
				definition.description.toUpperCase().includes(needle),
		)
		.sort(compareBy(ordering));
	return json({
		score_definitions: found.slice(offset, offset + limit).map(definitionJson),
		has_more: found.length > offset + limit,
	});
}

/**
 * `POST /v0/score_definitions`: a scorer and its first version, checked as
 * PostHog's `ScoreDefinitionCreateSerializer` checks one, field by field in
 * its order. New scorers are active. 201.
 */
export async function createScoreDefinition(route: EvaluationRoute): Promise<Response> {
	const body = objectBody(await route.body());
	onlyFields(body, ["name", "description", "kind", "archived", "config"], "a scorer", READ_ONLY);
	if (!sent(body, "name")) throw required("name");
	const name = nameOf(body);
	const description = sent(body, "description") ? descriptionOf(body) : "";
	if (!sent(body, "kind")) throw required("kind");
	if (body.kind === null) throw invalid("null", DRF.null, "kind");
	if (!(SCORER_KINDS as readonly unknown[]).includes(body.kind))
		throw invalid("invalid_choice", `"${pythonStr(body.kind)}" is not a valid choice.`, "kind");
	const kind = body.kind as ScorerKind;
	const archived = sent(body, "archived") ? booleanField(body.archived, "archived") : false;
	const config = configOf(body, kind);
	if (archived)
		throw invalid("invalid_value", "New scorers must be created as active.", "archived");

	const now = route.now;
	const definitionId = route.newId();
	const version: StoredScoreDefinitionVersion = {
		id: route.newId(),
		definition_id: definitionId,
		version: 1,
		config,
		previous_version_id: null,
		created_by: route.by,
		created_at: now,
		updated_at: now,
	};
	const definition: StoredScoreDefinition = {
		id: definitionId,
		name,
		description,
		kind,
		archived: false,
		current_version: 1,
		current_version_id: version.id,
		config,
		created_by: route.by,
		created_at: now,
		updated_at: now,
	};
	// The version first, so no scorer is ever read without the version it names.
	const keptVersion = await route.store.putEvaluationDoc(
		"score_definition_version",
		asDoc(version),
	);
	if ("refused" in keptVersion) throw docRefused(keptVersion.refused);
	let kept: EvaluationDocWritten;
	try {
		kept = await route.store.putEvaluationDoc("score_definition", asDoc(definition));
	} catch (error) {
		await forgetUnlessLanded(route.store, definition.id, version.id);
		throw error;
	}
	if ("refused" in kept) {
		await forgetVersion(route.store, version.id);
		throw docRefused(kept.refused);
	}
	return json(definitionJson(definition), 201);
}

/** `GET /v0/score_definitions/{id}`: archived ones too. */
export async function scoreDefinition(route: EvaluationRoute): Promise<Response> {
	return json(definitionJson(await storedDefinition(route.store, route.id)));
}

/**
 * `PATCH /v0/score_definitions/{id}`: its name, description or archived
 * state, checked before the scorer is looked up, as PostHog's
 * `@validated_request` checks a body before the view runs. Its config
 * changes only by a new version. A change of nothing changes nothing, not
 * even `updated_at`.
 */
export async function updateScoreDefinition(route: EvaluationRoute): Promise<Response> {
	const body = objectBody(await route.body());
	onlyFields(body, ["name", "description", "archived"], "a change to a scorer", {
		...READ_ONLY,
		kind: FIXED_KIND,
		config:
			"a scorer's `config` changes only by a new version: `POST /v0/score_definitions/{id}/new_version`",
		base_version:
			"`base_version` is a new version's: `POST /v0/score_definitions/{id}/new_version`",
	});
	const change: Partial<Pick<StoredScoreDefinition, "name" | "description" | "archived">> = {};
	if (sent(body, "name")) change.name = nameOf(body);
	if (sent(body, "description")) change.description = descriptionOf(body);
	if (sent(body, "archived")) change.archived = booleanField(body.archived, "archived") as boolean;
	for (let attempt = 1; ; attempt++) {
		const definition = await storedDefinition(route.store, route.id);
		const changed = (Object.keys(change) as (keyof typeof change)[]).filter(
			(field) => definition[field] !== change[field],
		);
		if (changed.length === 0) return json(definitionJson(definition));
		const next: StoredScoreDefinition = {
			...definition,
			...change,
			updated_at: nextUpdate(definition, route.now),
		};
		const kept = await route.store.putEvaluationDoc("score_definition", asDoc(next), {
			ifUpdatedAt: definition.updated_at,
		});
		if ("doc" in kept) return json(definitionJson(next));
		if (kept.refused.status === 400 || attempt >= ATTEMPTS) throw docRefused(kept.refused);
	}
}

/** A version that did not land, deleted; one this fails to delete is in no chain, so never read. */
async function forgetVersion(store: FlagStore, id: string): Promise<void> {
	try {
		await store.deleteEvaluationDoc("score_definition_version", id);
	} catch {
		// Left behind, it belongs to no scorer's chain.
	}
}

/**
 * After a scorer's write that threw, which may have landed all the same (a
 * Durable Object's answer can be lost after it wrote): its version deleted
 * only where the scorer, read again, does not name it, so a scorer never
 * names a version that is gone. Where the read fails too, it is left.
 */
async function forgetUnlessLanded(
	store: FlagStore,
	definitionId: string,
	versionId: string,
): Promise<void> {
	let doc: EvaluationDoc | null;
	try {
		doc = await store.evaluationDoc("score_definition", definitionId);
	} catch {
		return;
	}
	if (doc === null || asDefinition(doc).current_version_id !== versionId)
		await forgetVersion(store, versionId);
}

/**
 * `POST /v0/score_definitions/{id}/new_version`: the next version of its
 * config, as the scorer's own kind reads it, with a new name or
 * description beside if sent; refused with PostHog's 409 where
 * `base_version` is given and the scorer has moved past it. The scorer is
 * looked up first, as PostHog's view does. 200, as PostHog answers.
 */
export async function newScoreDefinitionVersion(route: EvaluationRoute): Promise<Response> {
	const found = await storedDefinition(route.store, route.id);
	const body = objectBody(await route.body());
	onlyFields(body, ["name", "description", "config", "base_version"], "a new version of a scorer", {
		...READ_ONLY,
		kind: FIXED_KIND,
		archived: "archive or restore a scorer with `PATCH /v0/score_definitions/{id}`",
	});
	const change: Partial<Pick<StoredScoreDefinition, "name" | "description">> = {};
	if (sent(body, "name")) change.name = nameOf(body);
	if (sent(body, "description")) change.description = descriptionOf(body);
	const config = configOf(body, found.kind);
	let baseVersion: number | undefined;
	if (sent(body, "base_version")) {
		baseVersion = integerField(body.base_version, "base_version") as number;
		if (baseVersion < 1)
			throw invalid(
				"min_value",
				"Ensure this value is greater than or equal to 1.",
				"base_version",
			);
	}
	let definition = found;
	for (let attempt = 1; ; attempt++) {
		if (baseVersion !== undefined && baseVersion !== definition.current_version)
			throw stale(definition.current_version);
		if (attempt > ATTEMPTS) throw stale(definition.current_version);
		const updatedAt = nextUpdate(definition, route.now);
		const version: StoredScoreDefinitionVersion = {
			id: route.newId(),
			definition_id: definition.id,
			version: definition.current_version + 1,
			config,
			previous_version_id: definition.current_version_id,
			created_by: route.by,
			created_at: route.now,
			updated_at: route.now,
		};
		const next: StoredScoreDefinition = {
			...definition,
			...change,
			current_version: version.version,
			current_version_id: version.id,
			config,
			updated_at: updatedAt,
		};
		const keptVersion = await route.store.putEvaluationDoc(
			"score_definition_version",
			asDoc(version),
		);
		if ("refused" in keptVersion) throw docRefused(keptVersion.refused);
		let kept: EvaluationDocWritten;
		try {
			kept = await route.store.putEvaluationDoc("score_definition", asDoc(next), {
				ifUpdatedAt: definition.updated_at,
			});
		} catch (error) {
			// PostHog's transaction rolls the version back with the failed save; here it goes unless it landed.
			await forgetUnlessLanded(route.store, definition.id, version.id);
			throw error;
		}
		if ("doc" in kept) return json(definitionJson(next));
		// Another change came first, or the scorer would not fit its row: this version did not land.
		await forgetVersion(route.store, version.id);
		// Too large to keep, it never will be: that is the answer.
		if (kept.refused.status === 400) throw docRefused(kept.refused);
		// Read what did land, and try again on top.
		definition = await storedDefinition(route.store, route.id);
	}
}

// ---- Versions -------------------------------------------------------------------------------

/** PostHog's version numbers are a Postgres `PositiveIntegerField`'s. */
const MAX_VERSION = 2_147_483_647;

const VERSION_PAGE_DEFAULT = 50;
const VERSION_PAGE_MOST = 100;

/** Whose list a versions cursor is: one scorer's. */
const versionsList = (definitionId: string) => `score_definition_versions/${definitionId}`;

/** A cursor's place: the last version's number and id, as PostHog's cursor holds them. */
function afterOf(value: unknown): { version: number; id: string } {
	const [version, id] = Array.isArray(value) ? value : [];
	if (
		typeof version !== "number" ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		version > MAX_VERSION ||
		typeof id !== "string" ||
		uuidOf(id) !== id
	)
		throw invalid("invalid_value", "`cursor` is not one this API made", "cursor");
	return { version, id };
}

/**
 * `GET /v0/score_definitions/{id}/versions`: a scorer's versions, newest
 * first, `limit` (1 to 100, 50 unless asked) at a time, and `count`, how
 * many it has. The cursor holds the last version's place, so versions made
 * meanwhile do not move the pages.
 */
export async function scoreDefinitionVersions(route: EvaluationRoute): Promise<Response> {
	const params = readParams(route.url, ["limit", "cursor"]);
	const limit = wholeParam(params, "limit", 1, VERSION_PAGE_MOST) ?? VERSION_PAGE_DEFAULT;
	const cursor = queryText(params, "cursor");
	const definition = await storedDefinition(route.store, route.id);
	const after =
		cursor === undefined
			? null
			: afterOf(decodeKeyset(cursor, versionsList(definition.id), params));
	const versions = await versionsOf(route.store, definition);
	const rest =
		after === null
			? versions
			: versions.filter(
					(version) =>
						version.version < after.version ||
						(version.version === after.version && version.id > after.id),
				);
	const page = rest.slice(0, limit);
	const last = page.at(-1);
	return json({
		versions: page.map((version) => versionJson(version, definition.kind)),
		count: versions.length,
		next_cursor:
			rest.length > limit && last
				? encodeKeyset(versionsList(definition.id), params, [last.version, last.id])
				: null,
	});
}

/**
 * `GET /v0/score_definitions/{id}/versions/{version}`: one version of a
 * scorer, by its id, as PostHog's `retrieve_version` takes it. It takes no
 * query parameter (PostHog's `EmptyQuerySerializer`), and is checked for
 * one before the scorer is looked up.
 */
export async function scoreDefinitionVersion(route: EvaluationRoute): Promise<Response> {
	const unexpected = [...new Set(route.url.searchParams.keys())][0];
	if (unexpected !== undefined)
		throw invalid(
			"unknown_field",
			`this path takes no query parameters: leave out \`${unexpected}\``,
			unexpected,
		);
	const definition = await storedDefinition(route.store, route.id);
	const raw = route.ids[1] ?? "";
	const id = uuidOf(raw);
	if (id === null) throw invalid("invalid", "Must be a valid UUID.", "version");
	const version = (await versionsOf(route.store, definition)).find((kept) => kept.id === id);
	if (!version) throw notFound("Scorer version not found.");
	return json(versionJson(version, definition.kind));
}
