/**
 * A destination saved as PostHog saves a hog function
 * (`products/cdp/backend/api/hog_function.py` and
 * `products/cdp/backend/models/hog_functions/hog_function.py` at `6e7cc9f`,
 * MIT): the request read over what is stored, a template's code and
 * schema where it names one, each field checked as its serializer checks
 * it, the code and every template compiled, the secret inputs split from
 * the rest, and the filters compiled for the runtime. Its version counts
 * changes to what runs; a rename is not one.
 *
 * `destination` functions are kept here, which run on events, and
 * `internal_destination`s, which run on the internal events Plovent emits
 * (`internal.ts`): PostHog's other types run in its browser SDK, during
 * ingestion, or for products Plovent does not have. Drafts, revisions and
 * their publishing are not kept either.
 */

import type { Bytecode } from "@plovent/hog";
import { compileFilters, type FilterContext } from "./filters.ts";
import { INTERNAL_ALERT_EVENTS, RESERVED_INTERNAL_EVENTS } from "./internal.ts";
import { noticeDefaults } from "./notices.ts";
import type {
	DeliveryLimits,
	FunctionInput,
	HogFunctionFilters,
	HogFunctionTemplate,
	InputSchema,
	Inputs,
	Mapping,
	Masking,
} from "./types.ts";
import {
	compileDestinationCode,
	DestinationValidationError,
	moveSecretInputs,
	validateDeliveryLimits,
	validateFilters,
	validateInputs,
	validateInputsSchema,
	validateMasking,
} from "./validation.ts";

/** The function types kept here, of PostHog's. */
export const KEPT_HOG_FUNCTION_TYPES = ["destination", "internal_destination"] as const;
export type KeptHogFunctionType = (typeof KEPT_HOG_FUNCTION_TYPES)[number];

/** A destination as kept: its secret inputs sealed, the rest as PostHog's model holds them. */
export interface StoredHogFunction {
	id: string;
	type: KeptHogFunctionType;
	name: string | null;
	description: string;
	/** Epoch ms. */
	created_at: number;
	created_by: string | null;
	/** Epoch ms. */
	updated_at: number;
	enabled: boolean;
	deleted: boolean;
	hog: string;
	bytecode: Bytecode | null;
	inputs_schema: InputSchema[];
	/** The inputs that are not secret, each with its compiled template. */
	inputs: Inputs;
	/** The secret inputs, sealed (`@plovent/secrets`); null where none is set. */
	encrypted_inputs: string | null;
	filters: HogFunctionFilters;
	mappings: Mapping[] | null;
	masking: Masking | null;
	/** How many deliveries it makes, Plovent's own (`types.ts`); none where null or not kept. */
	delivery_limits?: DeliveryLimits | null;
	icon_url: string | null;
	template_id: string | null;
	execution_order: number | null;
	/** One more each time what runs changes. */
	version: number;
}

/** What a save reads besides the request. */
export interface SaveContext {
	/** The function as stored, or null for a new one. */
	current: StoredHogFunction | null;
	/** Its secret inputs, opened. */
	currentSecrets?: Inputs;
	/** The project's actions, test-account filters and cohorts, which filters compile with. */
	filters: FilterContext;
	template: (id: string) => HogFunctionTemplate | undefined;
	/** A new function's id. */
	newId: () => string;
	by: string;
	now: number;
	/**
	 * Reserved internal events this save may name: those of the product that
	 * makes the function itself, as the forms API makes a form's destinations
	 * hearing `$form_submission` (API.md §5.65). Every other save is refused them.
	 */
	allowReserved?: readonly string[];
}

/** A save: the function to keep, and the secret inputs to seal into it. */
export interface Saved {
	fn: Omit<StoredHogFunction, "encrypted_inputs">;
	secrets: Inputs;
	/** Whether what runs changed, which counts a version. */
	changed: boolean;
}

const fail = (detail: string, attr?: string): never => {
	throw new DestinationValidationError(detail, attr);
};

/** PostHog's function types (`HogFunctionType`), any other not a valid choice. */
const HOG_FUNCTION_TYPES = new Set([
	"destination",
	"site_destination",
	"internal_destination",
	"source_webhook",
	"warehouse_source_webhook",
	"site_app",
	"transformation",
	"transformation_log",
	"legacy_destination",
]);

/** The types PostHog's API never makes, each with its refusal (`UNCREATABLE_TYPE_ERRORS`). */
const UNCREATABLE_TYPE_ERRORS: Record<string, string> = {
	warehouse_source_webhook:
		"Cannot create or modify warehouse source webhook functions via this API.",
	legacy_destination: "Cannot create legacy destination functions via this API.",
};

/** Of those, the ones not even an existing function may be saved as (`UNEDITABLE_TYPES`). */
const UNEDITABLE_TYPES = new Set(["warehouse_source_webhook"]);

/**
 * The type as PostHog's serializer checks it (`validate_type`): one of
 * PostHog's, none its API refuses, an existing function's unchanged. Of
 * PostHog's, `destination` and `internal_destination` are kept here. The
 * type kept: a null one is a destination, as PostHog reads one.
 */
function checkType(type: unknown, current: StoredHogFunction | null): KeptHogFunctionType {
	const given = type === null ? null : String(type);
	if (given !== null && !HOG_FUNCTION_TYPES.has(given))
		fail(`"${given}" is not a valid choice.`, "type");
	const changing = current !== null && current.type !== given;
	const refusal = given === null ? undefined : UNCREATABLE_TYPE_ERRORS[given];
	if (refusal && (current === null || changing || UNEDITABLE_TYPES.has(given as string)))
		fail(refusal, "type");
	if (changing) fail("Cannot modify the type of an existing function", "type");
	if (given !== null && !(KEPT_HOG_FUNCTION_TYPES as readonly string[]).includes(given)) {
		fail(
			`"${given}" functions are not supported here: only "destination" and "internal_destination" are.`,
			"type",
		);
	}
	return (given ?? "destination") as KeptHogFunctionType;
}

/** A list as a sentence says it: `"a"`, `"a" and "b"`, `"a", "b" and "c"`. */
const spoken = (items: readonly string[], conjunction = "and"): string =>
	items.length < 2
		? items.join("")
		: `${items.slice(0, -1).join(", ")} ${conjunction} ${items[items.length - 1] as string}`;

/**
 * The events a function's filters name, as PostHog's serializer checks them
 * beside its fields (`HogFunctionSerializer.validate`): none reserved for
 * the product that emits it, whatever the function; and an internal
 * destination's, only internal events emitted here, since nothing would
 * ever fire another. PostHog keeps its managed alert events
 * (`$…_alert_errored` and the like) for destinations made through an alert
 * API; here there is none, and an insight alert's errors and auto-disables
 * are internal events any internal destination may hear.
 */
function checkNamedEvents(filters: HogFunctionFilters, allowed: readonly string[] = []): void {
	const ids = (filters.events ?? []).flatMap((event) =>
		event !== null && typeof event === "object" && typeof event.id === "string" ? [event.id] : [],
	);
	const reserved = [
		...new Set(ids.filter((id) => RESERVED_INTERNAL_EVENTS.has(id) && !allowed.includes(id))),
	].sort();
	if (reserved.length > 0)
		fail(`${reserved.join(", ")} is reserved for the product that emits it.`, "filters");
	if (filters.source !== "internal-events") return;
	// A reserved event is named only where its product makes the function: never offered here.
	const emitted: readonly string[] = INTERNAL_ALERT_EVENTS.filter(
		(id) => !RESERVED_INTERNAL_EVENTS.has(id) || allowed.includes(id),
	);
	const unknown = [...new Set(ids.filter((id) => !emitted.includes(id)))];
	if (unknown.length > 0) {
		const quoted = (items: readonly string[]) => items.map((id) => `"${id}"`);
		fail(
			`${spoken(quoted(unknown))} ${unknown.length === 1 ? "is" : "are"} not emitted here: an internal destination hears ${spoken(quoted(emitted), "or")}.`,
			"filters",
		);
	}
}

const typeName = (value: unknown): string =>
	value === null
		? "NoneType"
		: Array.isArray(value)
			? "list"
			: typeof value === "object"
				? "dict"
				: typeof value === "number"
					? Number.isInteger(value)
						? "int"
						: "float"
					: typeof value === "boolean"
						? "bool"
						: "str";

/** DRF's `CharField`: a string, or a number made one, trimmed; blank and null as allowed. */
function charField(
	value: unknown,
	attr: string,
	options: { allowNull?: boolean; allowBlank?: boolean; maxLength?: number },
): string | null {
	if (value === null) {
		if (options.allowNull) return null;
		return fail("This field may not be null.", attr);
	}
	if (typeof value === "boolean" || (typeof value !== "string" && typeof value !== "number")) {
		return fail("Not a valid string.", attr);
	}
	const text = String(value).trim();
	if (text === "") {
		if (options.allowBlank) return "";
		return fail("This field may not be blank.", attr);
	}
	if (options.maxLength !== undefined && text.length > options.maxLength) {
		return fail(`Ensure this field has no more than ${options.maxLength} characters.`, attr);
	}
	return text;
}

const TRUE_VALUES = new Set([
	"t",
	"T",
	"y",
	"Y",
	"yes",
	"Yes",
	"YES",
	"true",
	"True",
	"TRUE",
	"on",
	"On",
	"ON",
	"1",
	1,
	true,
]);
const FALSE_VALUES = new Set([
	"f",
	"F",
	"n",
	"N",
	"no",
	"No",
	"NO",
	"false",
	"False",
	"FALSE",
	"off",
	"Off",
	"OFF",
	"0",
	0,
	false,
]);

/** DRF's `BooleanField`. */
function booleanField(value: unknown, attr: string): boolean {
	if (value === null) return fail("This field may not be null.", attr);
	if (TRUE_VALUES.has(value as string)) return true;
	if (FALSE_VALUES.has(value as string)) return false;
	return fail("Must be a valid boolean.", attr);
}

/** DRF's `IntegerField`, for `execution_order`: 0 to 32,767, or null. */
function executionOrder(value: unknown): number | null {
	if (value === null) return null;
	const number = typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
	if (typeof number !== "number" || !Number.isInteger(number)) {
		return fail("A valid integer is required.", "execution_order");
	}
	if (number < 0)
		return fail("Ensure this value is greater than or equal to 0.", "execution_order");
	if (number > 32767)
		return fail("Ensure this value is less than or equal to 32767.", "execution_order");
	return number;
}

/**
 * The request as PostHog's serializer reads it (`to_internal_value`): stored
 * values beneath, a template's on create; and, from one of Plovent's that
 * says so, its type, filters and delivery limits where none are sent.
 */
function withDefaults(body: Record<string, unknown>, ctx: SaveContext) {
	const { current } = ctx;
	const data: Record<string, unknown> = { ...body };
	data.template_id = current ? current.template_id : data.template_id;
	let template: HogFunctionTemplate | undefined;
	if (data.template_id) {
		template = ctx.template(String(data.template_id));
		if (!template) fail(`No template found for id '${String(data.template_id)}'`, "template_id");
	}
	const own = !current && template?.defaults_on_create === true ? template : undefined;
	// An explicit null stays one, as `data.get("type", …)` keeps it.
	data.type = data.type === undefined ? (current?.type ?? own?.type ?? "destination") : data.type;
	data.inputs_schema =
		"inputs_schema" in data ? data.inputs_schema : (current?.inputs_schema ?? []);
	data.inputs = "inputs" in data ? data.inputs : (current?.inputs ?? {});
	data.filters = ("filters" in data ? data.filters : current?.filters) || {};
	if (!current) {
		// Python's `or`: an empty list or dict gives way too.
		const or = (value: unknown, otherwise: unknown) => (pythonTruthy(value) ? value : otherwise);
		data.inputs_schema = or(data.inputs_schema, []);
		data.inputs = or(data.inputs, {});
		data.mappings = or(data.mappings, null);
		if (template) {
			if (template.status === "hidden") {
				fail(
					`Template '${template.id}' is internal and cannot be used to create a function.`,
					"template_id",
				);
			}
			const fill = (key: string, value: unknown) => {
				const filled = or(data[key], value);
				if (filled !== undefined) data[key] = filled;
			};
			fill("hog", template.code);
			fill("inputs_schema", template.inputs_schema);
			fill("icon_url", template.icon_url);
			fill("description", template.description);
			fill("name", template.name);
			if (own) {
				fill("filters", own.filters);
				if (!("delivery_limits" in data) && own.delivery_limits)
					data.delivery_limits = own.delivery_limits;
			}
			// A chat or email destination hearing one notice's event starts with its message.
			data.inputs = noticeDefaults(template.id, data.filters, data.inputs);
		}
	}
	return { data, template };
}

function pythonTruthy(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	if (value !== null && typeof value === "object") return Object.keys(value).length > 0;
	return Boolean(value);
}

/** Each mapping as `MappingsSerializer` reads it: its schema, its inputs against that schema, its filters. */
function validateMappings(
	given: unknown,
	ctx: SaveContext,
	willBeEnabled: boolean,
	secrets: Inputs,
	functionType: KeptHogFunctionType,
): Mapping[] | null {
	if (given === null || given === undefined) return null;
	if (!Array.isArray(given))
		return fail(`Expected a list of items but got type "${typeName(given)}".`, "mappings");
	return given.map((raw, index) => {
		const attr = `mappings.${index}`;
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
			return fail(`Invalid data. Expected a dictionary, but got ${typeName(raw)}.`, attr);
		}
		const item = raw as Record<string, unknown>;
		const mapping: Mapping = {};
		if ("name" in item) mapping.name = charField(item.name, `${attr}.name`, {}) as string;
		if ("inputs_schema" in item)
			mapping.inputs_schema = validateInputsSchema(item.inputs_schema, `${attr}.inputs_schema`);
		if ("inputs" in item) {
			if (!Array.isArray(item.inputs_schema)) fail("Missing inputs_schema.", `${attr}.inputs`);
			mapping.inputs = validateInputs(item.inputs_schema as InputSchema[], item.inputs, {
				encryptedInputs: secrets,
				willBeEnabled,
				attr: `${attr}.inputs`,
			});
		}
		if ("filters" in item)
			mapping.filters = validateFilters(item.filters, ctx.filters, {
				willBeEnabled,
				attr: `${attr}.filters`,
				functionType,
			});
		// Anything else is not a mapping's, and is not kept.
		return mapping;
	});
}

/**
 * The filters as kept (`HogFunction._compile_filters`): compiled for the
 * runtime; where they no longer compile but say what they said, the last
 * program that ran keeps running, the error beside it; a new function
 * saved on with filters that do not compile is saved off.
 */
export function compileStoredFilters(
	filters: HogFunctionFilters,
	ctx: FilterContext,
	previous: HogFunctionFilters | null,
): { filters: HogFunctionFilters; disable: boolean } {
	const compiled = compileFilters(filters, ctx);
	if (!compiled.bytecode_error) return { filters: compiled, disable: false };
	const raw = (value: HogFunctionFilters | null) => {
		const { bytecode: _b, bytecode_error: _e, bytecode_contract: _c, ...rest } = value ?? {};
		return JSON.stringify(sorted(rest));
	};
	if (
		previous?.bytecode !== undefined &&
		previous.bytecode !== null &&
		raw(compiled) === raw(previous)
	) {
		const kept: HogFunctionFilters = { ...compiled, bytecode: previous.bytecode };
		if (previous.bytecode_contract !== undefined)
			kept.bytecode_contract = previous.bytecode_contract;
		else delete kept.bytecode_contract;
		return { filters: kept, disable: false };
	}
	return { filters: compiled, disable: previous === null };
}

/** Keys sorted, deeply: two documents compared as Python compares two dicts. */
function sorted(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sorted);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
	);
}

const without = (value: unknown, keys: readonly string[]): unknown =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
		: value;

const inputsWithoutDerived = (inputs: unknown): unknown =>
	inputs !== null && typeof inputs === "object" && !Array.isArray(inputs)
		? Object.fromEntries(
				Object.entries(inputs).map(([key, value]) => [
					key,
					without(value, ["bytecode", "bytecode_contract", "transpiled", "order"]),
				]),
			)
		: inputs;

const FILTER_DERIVED = ["bytecode", "bytecode_error", "bytecode_contract", "transpiled"] as const;

/** What runs, without what is compiled from it (`comparable_content`). */
export function comparableContent(
	fn: Pick<
		StoredHogFunction,
		"hog" | "inputs_schema" | "inputs" | "filters" | "mappings" | "masking" | "delivery_limits"
	>,
): string {
	return JSON.stringify(
		sorted({
			hog: fn.hog,
			inputs_schema: fn.inputs_schema,
			inputs: inputsWithoutDerived(fn.inputs),
			filters: without(fn.filters, FILTER_DERIVED),
			masking: without(fn.masking, ["bytecode"]),
			// Plovent's; a function kept before it had none.
			delivery_limits: fn.delivery_limits ?? null,
			mappings: Array.isArray(fn.mappings)
				? fn.mappings.map((mapping) => ({
						...mapping,
						filters: without(mapping.filters, FILTER_DERIVED),
						inputs: inputsWithoutDerived(mapping.inputs),
					}))
				: fn.mappings,
		}),
	);
}

/**
 * A request to create (with no function stored) or change a destination,
 * saved: checked, compiled and split, or refused with the first field that
 * is wrong. `deleted: true` deletes it, and `false` brings it back.
 */
export function saveHogFunction(body: unknown, ctx: SaveContext): Saved {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		fail(`Invalid data. Expected a dictionary, but got ${typeName(body)}.`);
	}
	const { current } = ctx;
	const { data, template } = withDefaults(body as Record<string, unknown>, ctx);
	const secrets = ctx.currentSecrets ?? {};

	// Fields, in the serializer's order: the type first.
	const type = checkType(data.type, current);
	const name =
		"name" in data
			? charField(data.name, "name", { allowNull: true, allowBlank: true, maxLength: 400 })
			: (current?.name ?? null);
	const description =
		"description" in data
			? (charField(data.description, "description", { allowBlank: true }) as string)
			: (current?.description ?? "");
	const enabledGiven =
		data.enabled === undefined ? undefined : booleanField(data.enabled, "enabled");
	const deletedGiven =
		data.deleted === undefined ? undefined : booleanField(data.deleted, "deleted");
	const deleted = deletedGiven ?? current?.deleted ?? false;
	// Templates' globals are checked only where the function will run.
	const willBeEnabled = deleted ? false : (enabledGiven ?? current?.enabled ?? false);
	const hog =
		"hog" in data && data.hog !== undefined
			? (charField(data.hog, "hog", {}) as string)
			: current?.hog;
	const inputsSchema = validateInputsSchema(data.inputs_schema);
	const inputs = validateInputs(inputsSchema, data.inputs, {
		encryptedInputs: secrets,
		willBeEnabled,
	});
	let filters = validateFilters(data.filters, ctx.filters, { willBeEnabled, functionType: type });
	if (filters.source === "person-updates") {
		fail(
			"Destinations triggered by person updates are not supported yet: only events trigger them.",
			"filters.source",
		);
	}
	// PostHog keeps such a destination and runs it on nothing: only an internal destination hears internal events.
	if (filters.source === "internal-events" && type !== "internal_destination") {
		fail(
			'Internal events trigger only an "internal_destination": a destination runs on events.',
			"filters.source",
		);
	}
	const masking = "masking" in data ? validateMasking(data.masking) : (current?.masking ?? null);
	const deliveryLimits =
		"delivery_limits" in data
			? validateDeliveryLimits(data.delivery_limits)
			: (current?.delivery_limits ?? null);
	const mappings =
		"mappings" in data
			? validateMappings(data.mappings, ctx, willBeEnabled, secrets, type)
			: (current?.mappings ?? null);
	const iconUrl =
		"icon_url" in data
			? charField(data.icon_url, "icon_url", { allowNull: true, allowBlank: true })
			: (current?.icon_url ?? null);
	const templateId =
		data.template_id === undefined || data.template_id === null
			? null
			: charField(data.template_id, "template_id", {
					allowNull: true,
					allowBlank: true,
					maxLength: 400,
				});
	const order =
		"execution_order" in data
			? executionOrder(data.execution_order)
			: (current?.execution_order ?? null);

	checkNamedEvents(filters, ctx.allowReserved);

	// One made from an internal template may be turned off or deleted, never kept on
	// (`_validate_hidden_template_not_enabled`); making one is refused above.
	if (
		current &&
		deletedGiven !== true &&
		(enabledGiven ?? current.enabled) &&
		template?.status === "hidden"
	) {
		fail(
			"This function was created from an internal template and can only be disabled or deleted, not kept enabled.",
			"enabled",
		);
	}

	// Mappings take over from the filters' events and actions.
	if (mappings !== null && "mappings" in data) {
		const { events: _events, actions: _actions, ...rest } = filters;
		filters = rest;
		if (type !== "destination") fail("Mappings are only allowed for destinations.", "mappings");
	}

	if (hog === undefined || hog === "") fail("Required.", "hog");
	// A conversions destination is sent by Plovent's own code: its Hog is the template's, which only says so.
	if (template?.native && hog !== template.code.trim())
		fail(
			"This destination is sent by Plovent's conversions sender: its code cannot be changed.",
			"hog",
		);
	const bytecode =
		"hog" in data || !current
			? compileDestinationCode(hog as string, template?.code ?? null)
			: (current.bytecode as Bytecode);

	// Saved: the secret inputs split off, the filters compiled for the runtime.
	const split = moveSecretInputs(inputsSchema, inputs, secrets);
	const stored = compileStoredFilters(filters, ctx.filters, current ? current.filters : null);
	const enabled = stored.disable ? false : (enabledGiven ?? current?.enabled ?? false);

	const fn: Omit<StoredHogFunction, "encrypted_inputs"> = {
		id: current?.id ?? ctx.newId(),
		type,
		name,
		description,
		created_at: current?.created_at ?? ctx.now,
		created_by: current ? current.created_by : ctx.by,
		updated_at: ctx.now,
		enabled,
		deleted,
		hog: hog as string,
		bytecode,
		inputs_schema: inputsSchema,
		inputs: split.inputs,
		filters: stored.filters,
		mappings,
		masking,
		delivery_limits: deliveryLimits,
		icon_url: iconUrl,
		template_id: current ? current.template_id : templateId,
		execution_order: order,
		version: current?.version ?? 1,
	};
	const changed = current !== null && comparableContent(fn) !== comparableContent(current);
	if (changed) fn.version = (current?.version ?? 0) + 1;
	const sealed: Inputs = Object.fromEntries(
		Object.entries(split.encrypted).filter(([, value]) => value !== null && value !== undefined),
	);
	return { fn, secrets: sealed, changed };
}

/** Whether a function is a destination's: enabled, not deleted. */
export const isRunning = (fn: Pick<StoredHogFunction, "enabled" | "deleted">): boolean =>
	fn.enabled && !fn.deleted;

export interface HogFunctionStatus {
	state: number;
	tokens: number;
}

/** PostHog's status of a function that is off: unknown, no tokens. */
export const DEFAULT_STATUS: HogFunctionStatus = { state: 0, tokens: 0 };

const iso = (ms: number) => new Date(ms).toISOString();

/** The inputs as read back: each secret one that is set only as `{"secret": true}`. */
function readInputs(
	fn: Pick<StoredHogFunction, "inputs_schema" | "inputs">,
	secretKeys: ReadonlySet<string>,
): Inputs {
	const inputs: Inputs = { ...fn.inputs };
	for (const item of fn.inputs_schema) {
		if (!item.secret) continue;
		if (secretKeys.has(item.key) || inputs[item.key])
			inputs[item.key] = { secret: true } as FunctionInput;
	}
	return inputs;
}

/** The template as the function's `template` field shows it. */
export function templateJson(template: HogFunctionTemplate): Record<string, unknown> {
	return {
		id: template.id,
		name: template.name,
		description: template.description,
		code: template.code.trim(),
		code_language: template.code_language,
		inputs_schema: template.inputs_schema,
		type: template.type,
		status: template.status,
		category: template.category,
		free: template.free,
		icon_url: template.icon_url ?? null,
		filters: template.filters ?? null,
		masking: template.masking ?? null,
		mapping_templates: template.mapping_templates ?? null,
		...(template.delivery_limits ? { delivery_limits: template.delivery_limits } : {}),
	};
}

/** A function in a list (`HogFunctionMinimalSerializer`). */
export function minimalHogFunctionJson(
	fn: StoredHogFunction,
	status: HogFunctionStatus,
	template: HogFunctionTemplate | undefined,
): Record<string, unknown> {
	return {
		id: fn.id,
		type: fn.type,
		name: fn.name,
		description: fn.description,
		created_at: iso(fn.created_at),
		created_by: fn.created_by,
		updated_at: iso(fn.updated_at),
		enabled: fn.enabled,
		hog: fn.hog,
		filters: fn.filters,
		icon_url: fn.icon_url,
		template: template ? templateJson(template) : null,
		status,
		execution_order: fn.execution_order,
		draft_updated_at: null,
	};
}

/** A function as read (`HogFunctionSerializer.to_representation`): its secret inputs only as set or not. */
export function hogFunctionJson(
	fn: StoredHogFunction,
	status: HogFunctionStatus,
	template: HogFunctionTemplate | undefined,
	secretKeys: ReadonlySet<string>,
): Record<string, unknown> {
	return {
		id: fn.id,
		type: fn.type,
		name: fn.name,
		description: fn.description,
		created_at: iso(fn.created_at),
		created_by: fn.created_by,
		updated_at: iso(fn.updated_at),
		enabled: fn.enabled,
		hog: fn.hog,
		bytecode: fn.bytecode,
		transpiled: null,
		inputs_schema: fn.inputs_schema,
		inputs: readInputs(fn, secretKeys),
		filters: fn.filters,
		masking: fn.masking,
		delivery_limits: fn.delivery_limits ?? null,
		mappings: fn.mappings,
		icon_url: fn.icon_url,
		template: template ? templateJson(template) : null,
		status,
		execution_order: fn.execution_order,
		batch_export_id: null,
		version: fn.version,
		draft: null,
		draft_updated_at: null,
	};
}
