/**
 * Checking a destination as it is saved, as PostHog does
 * (`posthog/cdp/validation.py` and the hog function serializer in
 * `products/cdp/backend/api/hog_function.py`, at `6e7cc9f`): its code
 * compiled, its inputs schema read, each input's value checked against its
 * type and its templates compiled, in the order inputs read each other, its
 * masking's hash compiled, and its filters compiled.
 *
 * A failure names its field as a path, `inputs.url`, as this API's errors do.
 */

import {
	type Bytecode,
	compileHog,
	createBytecode,
	type Expr,
	HogContext,
	type Node,
	parseProgram,
	parseStringTemplate,
	walk,
} from "@plovent/hog";
import { checkEmailMessage } from "./email.ts";
import {
	compileFilters,
	FILTER_FUNCTIONS,
	type FilterContext,
	RUNTIME_CONTRACT,
	TEMPLATE_CALLABLES,
	TEMPLATE_GLOBALS,
} from "./filters.ts";
import type {
	DeliveryLimits,
	FunctionInput,
	HogFunctionFilters,
	InputSchema,
	Inputs,
	Masking,
} from "./types.ts";

export const CORE_SUPPORTED_FUNCTIONS = new Set(["fetch", "postHogCapture"]);
/**
 * Async functions only PostHog's own messaging consumers can serve: callable
 * only from code a template ships with them, here `template-email`'s
 * `sendEmail`, which the executor sends through the Email Service.
 */
export const RESERVED_ASYNC_FUNCTIONS = new Set(["sendEmail", "sendPushNotification"]);
export const MAX_HOG_CODE_SIZE_BYTES = 100 * 1024;
/** What a secret input reads back as, and what a save that keeps it sends. */
export const MASKED_SECRET_VALUE = "********";

export const INPUT_TYPES = [
	"string",
	"number",
	"boolean",
	"dictionary",
	"choice",
	"json",
	"integration",
	"integration_multi",
	"integration_field",
	"email",
	"native_email",
	"posthog_assignee",
	"posthog_ticket_tags",
	"posthog_business_hours",
	"non_failure_status_codes",
	"customer_analytics_account_properties",
	"customer_analytics_account_relationships",
	"task_model",
	"task_repository",
	"task_mcp_installations",
	"signals_scout",
	"task_skills",
] as const;

/** A save refused: what was wrong, and the field, as a path. */
export class DestinationValidationError extends Error {
	override name = "DestinationValidationError";
	readonly attr: string | undefined;
	/** Every field's problem, where there was more than one. */
	readonly errors: Record<string, string> | undefined;

	constructor(detail: string, attr?: string, errors?: Record<string, string>) {
		super(detail);
		this.attr = attr;
		this.errors = errors;
	}
}

// ---- Code ------------------------------------------------------------------

/** A subtraction of a field from a property with no spaces round the minus: a hyphenated name (`HyphenatedPropertyDetector`). */
function hyphenErrors(node: Node): string[] {
	const errors: string[] = [];
	walk(node, {
		exit: (current) => {
			if (current.node !== "ArithmeticOperation" || current.op !== "-") return;
			const { left, right } = current;
			if (
				left.node !== "Field" ||
				left.chain.length < 2 ||
				right.node !== "Field" ||
				right.chain.length !== 1
			)
				return;
			const adjacent =
				left.end === undefined || right.start === undefined || right.start - left.end === 1;
			if (!adjacent) return;
			const parent = left.chain.slice(0, -1).map(String).join(".");
			errors.push(
				`Hyphens are not supported in identifiers and are interpreted as subtraction. Use bracket notation: ${parent}['${String(left.chain.at(-1))}-${String(right.chain[0])}']`,
			);
		},
	});
	return errors;
}

/** The reserved async functions a program names, called or not (`reserved_functions_used`). */
export function reservedFunctionsUsed(hog: string): Set<string> {
	const names = new Set<string>();
	let program: Node;
	try {
		program = parseProgram(hog);
	} catch {
		return names;
	}
	walk(program, {
		enter: (node) => {
			if (node.node === "Call" && RESERVED_ASYNC_FUNCTIONS.has(node.name)) names.add(node.name);
			if (
				node.node === "Field" &&
				node.chain.length === 1 &&
				RESERVED_ASYNC_FUNCTIONS.has(String(node.chain[0]))
			) {
				names.add(String(node.chain[0]));
			}
		},
	});
	return names;
}

/**
 * A destination's code compiled (`compile_hog`): a hyphenated name is said
 * so; any other failure is "Hog code has errors.".
 */
export function compileDestinationCode(hog: string, templateCode?: string | null): Bytecode {
	if (new TextEncoder().encode(hog).length > MAX_HOG_CODE_SIZE_BYTES) {
		throw new DestinationValidationError(
			`HOG code exceeds maximum size of ${MAX_HOG_CODE_SIZE_BYTES / 1024}KB. Please simplify your code or contact support if you need this limit increased.`,
			"hog",
		);
	}
	const used = reservedFunctionsUsed(hog);
	if (used.size > 0) {
		const allowed = templateCode ? reservedFunctionsUsed(templateCode) : new Set<string>();
		const unexpected = [...used].filter((name) => !allowed.has(name)).sort();
		if (unexpected.length > 0) {
			throw new DestinationValidationError(
				`Reserved for PostHog's own use and not callable from a function's code: ${unexpected.join(", ")}. Use the matching workflow step or destination template instead.`,
				"hog",
			);
		}
	}
	let program: Node;
	try {
		program = parseProgram(hog);
	} catch {
		throw new DestinationValidationError("Hog code has errors.", "hog");
	}
	const hyphens = hyphenErrors(program);
	if (hyphens.length > 0) throw new DestinationValidationError(hyphens[0] as string, "hog");
	try {
		return createBytecode(program, {
			// A reserved function its template ships with is the runtime's to serve.
			supportedFunctions: new Set([...CORE_SUPPORTED_FUNCTIONS, ...used]),
			context: new HogContext(),
		}).bytecode;
	} catch {
		throw new DestinationValidationError("Hog code has errors.", "hog");
	}
}

// ---- Input templates -------------------------------------------------------

/** Every name a template declares: its lambdas' parameters and what it binds (`DeclaredNamesCollector`). */
function declaredNames(node: Node): Set<string> {
	const names = new Set<string>();
	walk(node, {
		enter: (current) => {
			if (current.node === "VariableDeclaration") names.add(current.name);
			else if (current.node === "Function") {
				names.add(current.name);
				for (const param of current.params) names.add(param);
			} else if (current.node === "Lambda") for (const arg of current.args) names.add(arg);
			else if (current.node === "ForInStatement") {
				if (current.keyVar) names.add(current.keyVar);
				names.add(current.valueVar);
			}
		},
	});
	return names;
}

/** The globals and calls an input template reads that the runtime will not have (`TemplateGlobalsValidator`). */
function checkTemplateGlobals(node: Expr): void {
	const declared = declaredNames(node);
	const invalidGlobals = new Set<string>();
	const invalidCalls: string[] = [];
	walk(node, {
		exit: (current) => {
			if (current.node === "Field" && current.chain.length > 0) {
				const root = String(current.chain[0]);
				if (
					!declared.has(root) &&
					!TEMPLATE_GLOBALS.has(root) &&
					!TEMPLATE_CALLABLES.has(root) &&
					!CORE_SUPPORTED_FUNCTIONS.has(root)
				) {
					invalidGlobals.add(root);
				}
			}
			if (current.node === "Call" && !declared.has(current.name)) {
				const arity = FILTER_FUNCTIONS[current.name];
				if (arity === undefined) return;
				const [minimum, maximum] = arity;
				const count = current.args.length;
				if (count < minimum)
					invalidCalls.push(`${current.name} needs at least ${minimum} argument(s), got ${count}`);
				else if (maximum !== null && count > maximum) {
					invalidCalls.push(`${current.name} takes at most ${maximum} argument(s), got ${count}`);
				}
			}
		},
	});
	if (invalidGlobals.size > 0) {
		throw new Error(
			`Variable not available in inputs: ${[...invalidGlobals].sort().join(", ")}. Inputs can read event, person, groups, project, source and inputs, and in a workflow also variables.`,
		);
	}
	if (invalidCalls.length > 0)
		throw new Error(`This template would fail on every event: ${invalidCalls.join("; ")}`);
}

/**
 * A value with every string compiled as a template, in the value's shape
 * (`generate_template_bytecode`). `inputs` collects the inputs the templates read.
 */
export function generateTemplateBytecode(
	value: unknown,
	inputs: Set<string>,
	options: { validateGlobals?: boolean } = {},
): unknown {
	if (Array.isArray(value))
		return value.map((item) => generateTemplateBytecode(item, inputs, options));
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				generateTemplateBytecode(item, inputs, options),
			]),
		);
	}
	if (typeof value !== "string") return value;
	const node = parseStringTemplate(value);
	walk(node, {
		enter: (current) => {
			if (current.node === "Field" && current.chain[0] === "inputs" && current.chain.length > 1) {
				inputs.add(String(current.chain[1]));
			}
		},
	});
	const hyphens = hyphenErrors(node);
	if (hyphens.length > 0) throw new Error(hyphens[0]);
	if (options.validateGlobals ?? true) checkTemplateGlobals(node);
	return createBytecode(node).bytecode;
}

// ---- Inputs ----------------------------------------------------------------

/** An inputs schema as PostHog's `InputsSchemaItemSerializer` reads it. */
export function validateInputsSchema(schema: unknown, attr = "inputs_schema"): InputSchema[] {
	if (schema === null || schema === undefined) return [];
	if (!Array.isArray(schema))
		throw new DestinationValidationError("Expected a list of items.", attr);
	return schema.map((given, index) => {
		const at = `${attr}[${index}]`;
		if (given === null || typeof given !== "object" || Array.isArray(given)) {
			throw new DestinationValidationError("Invalid data. Expected a dictionary.", at);
		}
		const item = given as Record<string, unknown>;
		if (!INPUT_TYPES.includes(item.type as (typeof INPUT_TYPES)[number])) {
			throw new DestinationValidationError(
				`"${String(item.type)}" is not a valid choice.`,
				`${at}.type`,
			);
		}
		if (typeof item.key !== "string" || item.key === "") {
			throw new DestinationValidationError("This field is required.", `${at}.key`);
		}
		const templating = item.templating;
		if (
			templating !== undefined &&
			![true, false, "hog", "liquid"].includes(templating as boolean | string)
		) {
			throw new DestinationValidationError(
				`"${String(templating)}" is not a valid choice.`,
				`${at}.templating`,
			);
		}
		const out: InputSchema = {
			type: item.type as string,
			key: item.key,
			required: item.required === true,
			secret: item.secret === true,
			hidden: item.hidden === true,
		};
		for (const key of [
			"label",
			"description",
			"integration",
			"integration_key",
			"requires_field",
			"integration_field",
			"requiredScopes",
		] as const) {
			if (typeof item[key] === "string") out[key] = item[key] as string;
		}
		if (Array.isArray(item.choices)) out.choices = item.choices as InputSchema["choices"];
		if (typeof item.searchable === "boolean") out.searchable = item.searchable;
		if ("default" in item) out.default = item.default;
		if (templating !== undefined) out.templating = templating as InputSchema["templating"];
		return out;
	});
}

function containsLiquidSyntax(value: unknown): boolean {
	if (typeof value === "string") return value.includes("{{");
	if (Array.isArray(value)) return value.some(containsLiquidSyntax);
	if (value !== null && typeof value === "object")
		return Object.values(value).some(containsLiquidSyntax);
	return false;
}

const TRANSPILED_TYPES = new Set([
	"string",
	"boolean",
	"dictionary",
	"json",
	"email",
	"native_email",
	"posthog_ticket_tags",
	"customer_analytics_account_properties",
	"customer_analytics_account_relationships",
]);

/** Python's truth: an empty list or dict is false, as PostHog's `if not value` reads it. */
function pythonTruthy(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	if (value !== null && typeof value === "object") return Object.keys(value).length > 0;
	return Boolean(value);
}

/** One input's value, checked against its type and its templates compiled (`InputsItemSerializer.validate`). */
function validateInput(
	schema: InputSchema,
	input: FunctionInput & { secret?: unknown },
	validateGlobals: boolean,
): FunctionInput & { input_deps?: string[] } {
	const value = input.value;
	const out: FunctionInput & { input_deps?: string[] } = {};
	if ("value" in input) out.value = value;
	if (input.templating === "hog" || input.templating === "liquid")
		out.templating = input.templating;
	else if (input.templating !== undefined)
		throw new Error(`"${String(input.templating)}" is not a valid choice.`);
	if (schema.required && (value === null || value === undefined || value === ""))
		throw new Error("This field is required.");
	if (!pythonTruthy(value)) return out;
	switch (schema.type) {
		case "string":
			if (typeof value !== "string") throw new Error("Value must be a string.");
			break;
		case "number":
			if (typeof value !== "number") throw new Error("Value must be a number.");
			break;
		case "boolean": {
			const templating = schema.templating ?? true;
			if (templating) {
				if (typeof value !== "boolean" && typeof value !== "string") {
					throw new Error("Value must be a boolean or a template string.");
				}
				if (typeof value === "string" && input.templating === "liquid") {
					throw new Error(
						"Liquid templating is not supported for boolean fields. Use Hog templating instead.",
					);
				}
			} else if (typeof value !== "boolean") {
				throw new Error("Value must be a boolean.");
			}
			break;
		}
		case "dictionary":
		case "customer_analytics_account_properties":
		case "customer_analytics_account_relationships":
			if (typeof value !== "object" || Array.isArray(value))
				throw new Error("Value must be a dictionary.");
			break;
		case "native_email":
			// Its recipients are addresses written here, never templates: Plovent's rule.
			checkEmailMessage(value);
			break;
		case "integration":
		case "integration_multi":
			throw new Error("Integrations are not supported yet.");
		case "non_failure_status_codes":
			if (!Array.isArray(value)) throw new Error("Value must be a list of status codes.");
			for (const entry of value) {
				if (typeof entry === "number" && Number.isInteger(entry)) {
					if (entry < 400 || entry > 599)
						throw new Error("Status code numbers must be between 400 and 599.");
				} else if (typeof entry === "string") {
					if (!/^[4-5]xx$/i.test(entry)) throw new Error("Wildcards must be '4xx' or '5xx'.");
				} else {
					throw new Error(
						"Entries must be integers between 400 and 599 or wildcards '4xx' or '5xx'.",
					);
				}
			}
			break;
	}
	if (
		(schema.templating ?? true) &&
		out.templating !== "liquid" &&
		TRANSPILED_TYPES.has(schema.type)
	) {
		try {
			const deps = new Set<string>();
			out.bytecode = generateTemplateBytecode(value, deps, { validateGlobals });
			out.input_deps = [...deps];
			(out as FunctionInput & { bytecode_contract?: string }).bytecode_contract = RUNTIME_CONTRACT;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (containsLiquidSyntax(value)) {
				throw new Error(
					`Invalid template: this field uses single-curly templating like {person.properties.email}. Liquid-style {{ ... }} syntax is not supported here. (${message})`,
				);
			}
			throw new Error(`Invalid template: ${message}`);
		}
	}
	return out;
}

/** Keys in an order each comes after the keys it depends on (`topological_sort`). */
export function topologicalSort(nodes: string[], edges: Record<string, string[]>): string[] {
	const inDegree = new Map(nodes.map((node) => [node, 0]));
	for (const [node, deps] of Object.entries(edges)) {
		for (const dep of deps)
			if (inDegree.has(dep)) inDegree.set(node, (inDegree.get(node) ?? 0) + 1);
	}
	const queue = nodes.filter((node) => inDegree.get(node) === 0);
	const sorted: string[] = [];
	while (queue.length > 0) {
		const current = queue.shift() as string;
		sorted.push(current);
		for (const [node, deps] of Object.entries(edges)) {
			if (deps.includes(current)) {
				inDegree.set(node, (inDegree.get(node) ?? 0) - 1);
				if (inDegree.get(node) === 0) queue.push(node);
			}
		}
	}
	if (sorted.length !== nodes.length)
		throw new DestinationValidationError("Circular dependency detected in input_deps.", "inputs");
	return sorted;
}

export interface InputsValidation {
	/** The function's stored secret inputs, kept where a save sends the mask back. */
	encryptedInputs?: Inputs;
	/** False for a save that disables or deletes: templates' globals then go unchecked. */
	willBeEnabled?: boolean;
	attr?: string;
}

/**
 * The inputs, checked against their schema, compiled and ordered
 * (`InputsSerializer.run_child_validation`). Iterates the schema, not the
 * inputs: an input no schema item names is dropped.
 */
export function validateInputs(
	schema: readonly InputSchema[],
	given: unknown,
	options: InputsValidation = {},
): Inputs {
	const attr = options.attr ?? "inputs";
	const data =
		given !== null && typeof given === "object" && !Array.isArray(given)
			? (given as Record<string, unknown>)
			: {};
	const result: Record<string, FunctionInput & { input_deps?: string[] }> = {};
	const errors: Record<string, string> = {};
	for (const item of schema) {
		const key = String(item.key);
		let value = (data[key] ?? {}) as FunctionInput & { secret?: unknown };
		if (typeof value !== "object" || value === null || Array.isArray(value)) value = {};
		if (item.secret) {
			const masked =
				Boolean(value.secret) && (!("value" in value) || value.value === MASKED_SECRET_VALUE);
			if (masked || Object.keys(value).length === 0) {
				const existing = options.encryptedInputs?.[key];
				if (existing) value = { ...existing };
				else if (masked) {
					errors[key] = "No value is saved for this secret input. Enter the value again.";
					continue;
				}
			}
		}
		if (
			Object.keys(value).length === 0 &&
			item.required &&
			item.default !== undefined &&
			item.default !== null
		) {
			value = { value: item.default };
		}
		value = { ...value };
		if (item.templating !== undefined) {
			if (typeof item.templating === "boolean") {
				if (item.templating) value.templating = "hog";
			} else {
				value.templating = item.templating;
			}
		}
		try {
			const checked = validateInput(item, value, options.willBeEnabled ?? true);
			if (!("value" in checked)) continue;
			if (item.secret && checked.value === MASKED_SECRET_VALUE) {
				errors[key] = "This secret input was not updated correctly. Enter the value again.";
				continue;
			}
			result[key] = checked;
		} catch (error) {
			errors[key] = error instanceof Error ? error.message : String(error);
		}
	}
	const failed = Object.keys(errors);
	if (failed.length > 0) {
		const first = failed[0] as string;
		throw new DestinationValidationError(errors[first] as string, `${attr}.${first}`, errors);
	}
	const keys = Object.keys(result);
	const edges = Object.fromEntries(
		keys.map((key) => [key, (result[key]?.input_deps ?? []).filter((dep) => dep in result)]),
	);
	const sorted = topologicalSort(keys, edges);
	const ordered: Inputs = {};
	sorted.forEach((key, index) => {
		const { input_deps: _deps, ...input } = result[key] as FunctionInput & {
			input_deps?: string[];
		};
		ordered[key] = { ...input, order: index };
	});
	return ordered;
}

/**
 * Inputs split by the schema's `secret` flag (`move_secret_inputs`): every
 * plain key the schema names, null where unset; every secret one, the value
 * given or else the one stored.
 */
export function moveSecretInputs(
	schema: readonly InputSchema[],
	inputs: Inputs,
	stored: Inputs = {},
): { inputs: Inputs; encrypted: Inputs } {
	const plain: Inputs = {};
	const encrypted: Inputs = {};
	for (const item of schema) {
		const value = inputs[item.key];
		const kept = stored[item.key];
		const given = value && Object.keys(value).length > 0 ? value : null;
		if (!item.secret) plain[item.key] = value ?? null;
		else encrypted[item.key] = given ?? kept ?? null;
	}
	return { inputs: plain, encrypted };
}

// ---- Masking and filters ----------------------------------------------------

/** A masking configuration checked, its hash compiled (`HogFunctionMaskingSerializer`). */
export function validateMasking(given: unknown): Masking | null {
	if (given === null || given === undefined) return null;
	if (typeof given !== "object" || Array.isArray(given)) {
		throw new DestinationValidationError("Invalid data. Expected a dictionary.", "masking");
	}
	const masking = given as Record<string, unknown>;
	const ttl = masking.ttl;
	if (ttl === undefined || ttl === null)
		throw new DestinationValidationError("This field is required.", "masking.ttl");
	if (typeof ttl !== "number" || !Number.isInteger(ttl)) {
		throw new DestinationValidationError("A valid integer is required.", "masking.ttl");
	}
	if (ttl < 60)
		throw new DestinationValidationError(
			"Ensure this value is greater than or equal to 60.",
			"masking.ttl",
		);
	if (ttl > 86_400) {
		throw new DestinationValidationError(
			"Ensure this value is less than or equal to 86400.",
			"masking.ttl",
		);
	}
	const threshold = masking.threshold ?? null;
	if (threshold !== null && (typeof threshold !== "number" || !Number.isInteger(threshold))) {
		throw new DestinationValidationError("A valid integer is required.", "masking.threshold");
	}
	if (typeof masking.hash !== "string" || masking.hash === "") {
		throw new DestinationValidationError("This field is required.", "masking.hash");
	}
	let bytecode: Bytecode;
	try {
		bytecode = generateTemplateBytecode(masking.hash, new Set(), {
			validateGlobals: false,
		}) as Bytecode;
	} catch (error) {
		throw new DestinationValidationError(
			error instanceof Error ? error.message : String(error),
			"masking.hash",
		);
	}
	return { ttl, threshold: threshold as number | null, hash: masking.hash, bytecode };
}

/** The most deliveries a day a limit may allow, and a period's longest, a week: what the object keeps. */
export const MAX_DELIVERIES_PER_DAY = 10_000;
export const MAX_DELIVERIES_PER_SUBJECT = 1_000;
export const MAX_DELIVERY_PERIOD_HOURS = 168;

/** A whole number from `min` to `max`, as DRF's `IntegerField` checks one, in its words. */
function boundedInteger(value: unknown, attr: string, min: number, max: number): number {
	if (value === undefined || value === null)
		throw new DestinationValidationError("This field is required.", attr);
	if (typeof value !== "number" || !Number.isInteger(value))
		throw new DestinationValidationError("A valid integer is required.", attr);
	if (value < min)
		throw new DestinationValidationError(
			`Ensure this value is greater than or equal to ${min}.`,
			attr,
		);
	if (value > max)
		throw new DestinationValidationError(
			`Ensure this value is less than or equal to ${max}.`,
			attr,
		);
	return value;
}

const DELIVERY_LIMIT_KEYS = new Set(["per_day", "per_subject"]);
const PER_SUBJECT_KEYS = new Set(["count", "period_hours"]);

/** A function's delivery limits (Plovent's, `types.ts`): each null or within its bounds; null where none is set. */
export function validateDeliveryLimits(given: unknown): DeliveryLimits | null {
	if (given === null || given === undefined) return null;
	if (typeof given !== "object" || Array.isArray(given))
		throw new DestinationValidationError("Invalid data. Expected a dictionary.", "delivery_limits");
	const limits = given as Record<string, unknown>;
	const unknown = Object.keys(limits).find((key) => !DELIVERY_LIMIT_KEYS.has(key));
	if (unknown !== undefined)
		throw new DestinationValidationError(
			"Only `per_day` and `per_subject` are delivery limits.",
			`delivery_limits.${unknown}`,
		);
	const perDay =
		limits.per_day === undefined || limits.per_day === null
			? null
			: boundedInteger(limits.per_day, "delivery_limits.per_day", 1, MAX_DELIVERIES_PER_DAY);
	let perSubject: DeliveryLimits["per_subject"] = null;
	if (limits.per_subject !== undefined && limits.per_subject !== null) {
		const raw = limits.per_subject;
		if (typeof raw !== "object" || Array.isArray(raw))
			throw new DestinationValidationError(
				"Invalid data. Expected a dictionary.",
				"delivery_limits.per_subject",
			);
		const subject = raw as Record<string, unknown>;
		const extra = Object.keys(subject).find((key) => !PER_SUBJECT_KEYS.has(key));
		if (extra !== undefined)
			throw new DestinationValidationError(
				"Only `count` and `period_hours` limit deliveries per subject.",
				`delivery_limits.per_subject.${extra}`,
			);
		perSubject = {
			count: boundedInteger(
				subject.count,
				"delivery_limits.per_subject.count",
				1,
				MAX_DELIVERIES_PER_SUBJECT,
			),
			period_hours: boundedInteger(
				subject.period_hours,
				"delivery_limits.per_subject.period_hours",
				1,
				MAX_DELIVERY_PERIOD_HOURS,
			),
		};
	}
	return perDay === null && perSubject === null
		? null
		: { per_day: perDay, per_subject: perSubject };
}

function hasBehavioral(filters: HogFunctionFilters): boolean {
	const lists = [
		filters.properties ?? [],
		...[...(filters.events ?? []), ...(filters.actions ?? [])].map(
			(entity) => entity.properties ?? [],
		),
	];
	return lists.some((list) =>
		list.some((prop) => (prop as { type?: unknown } | null)?.type === "behavioral"),
	);
}

/** PostHog's truth of a value: an empty list or dict is false. */
const truthy = (value: unknown): boolean =>
	Array.isArray(value)
		? value.length > 0
		: value !== null && typeof value === "object"
			? Object.keys(value).length > 0
			: Boolean(value);

/**
 * Filters checked and compiled (`HogFunctionFiltersSerializer.validate`).
 * Ones that do not compile stop a save only where the function will run.
 * An internal destination's are internal events' whatever was sent; those
 * name each event by a non-empty id, and take no action or warehouse
 * filters, which the internal events' stream cannot evaluate.
 */
export function validateFilters(
	given: unknown,
	ctx: FilterContext,
	options: { willBeEnabled?: boolean; attr?: string; functionType?: string } = {},
): HogFunctionFilters {
	const attr = options.attr ?? "filters";
	if (
		given !== null &&
		given !== undefined &&
		(typeof given !== "object" || Array.isArray(given))
	) {
		throw new DestinationValidationError("Invalid data. Expected a dictionary.", attr);
	}
	const data: HogFunctionFilters & { data_warehouse?: unknown } = {
		...(given as HogFunctionFilters | null),
	};
	delete data.bytecode_contract;
	const source = data.source ?? "events";
	if (source !== "events" && source !== "internal-events" && source !== "person-updates") {
		throw new DestinationValidationError(
			`"${String(source)}" is not a valid choice.`,
			`${attr}.source`,
		);
	}
	data.source = source;
	for (const key of ["events", "actions", "properties", "data_warehouse"] as const) {
		if (data[key] !== undefined && !Array.isArray(data[key])) {
			throw new DestinationValidationError("Expected a list of items.", `${attr}.${key}`);
		}
	}
	if (hasBehavioral(data)) {
		throw new DestinationValidationError(
			"Behavioral (performed event) filters can't be evaluated in realtime functions. Use a cohort to filter on past behavior.",
			attr,
		);
	}
	if (options.functionType === "internal_destination") data.source = "internal-events";
	if (data.source === "internal-events") {
		const disallowed = (["actions", "data_warehouse"] as const).filter((key) => truthy(data[key]));
		if (disallowed.length > 0) {
			const message = "This filter is not supported for internal events.";
			throw new DestinationValidationError(
				message,
				`${attr}.${disallowed[0] as string}`,
				disallowed.length > 1
					? Object.fromEntries(disallowed.map((key) => [key, message]))
					: undefined,
			);
		}
		delete data.actions;
		const events: unknown = data.events;
		const named = (event: unknown) => {
			const id: unknown =
				event !== null && typeof event === "object" && !Array.isArray(event)
					? (event as { id?: unknown }).id
					: undefined;
			return typeof id === "string" && id.trim() !== "";
		};
		if (!Array.isArray(events) || events.length === 0 || !events.every(named)) {
			throw new DestinationValidationError(
				"Internal event filters require at least one event with a non-empty id.",
				`${attr}.events`,
			);
		}
	}
	delete data.data_warehouse;
	if (data.source === "person-updates") {
		delete data.events;
		delete data.actions;
	}
	const compiled = compileFilters(data, ctx);
	if (compiled.bytecode_error && (options.willBeEnabled ?? true)) {
		throw new DestinationValidationError(
			`Invalid filter configuration: ${compiled.bytecode_error}`,
			attr,
		);
	}
	return compiled;
}

/** A template's code compiled once, as PostHog compiles templates when it syncs them. */
export function compileTemplateCode(code: string): Bytecode {
	return compileHog(code, { supportedFunctions: CORE_SUPPORTED_FUNCTIONS });
}
