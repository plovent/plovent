/**
 * PostHog's validation tests (`posthog/cdp/test/test_validation.py` at
 * `6e7cc9f`), for what saving a destination checks: its inputs schema, each
 * input's value against its type with its templates compiled and stamped, the
 * order inputs read each other in, secret inputs kept or refused, the globals
 * and calls a template may use, hyphenated names in templates and in code, its
 * filters, and the reserved functions its code may not name. Each test is
 * named after PostHog's, a parameterized one's rows after their names.
 *
 * Left out, as plovent does not serve them: email and native email inputs and
 * their senders, integration inputs (plovent keeps no integrations and refuses
 * one with "Integrations are not supported yet."), the task and signals scout
 * inputs, transformations, webhook sources, site destinations, and warehouse
 * sources with their `record` alias; a test's rows or halves for those go with
 * them. Internal destinations are kept, and their filters' tests here.
 *
 * PostHog's errors are DRF's, a dict per field such as
 * `{"inputs": {"url": "This field is required."}}`. Here a refused save is a
 * `DestinationValidationError`: its message the first failing field's, its
 * `attr` that field's path, its `errors` every input's message by key. Where
 * PostHog's test checks only that a save is refused, or that its message holds
 * a phrase, the message is checked whole, as PostHog's source words it.
 */

import { HOGQL_BYTECODE_VERSION } from "@plovent/hog";
import { describe, expect, it } from "vitest";
import { type FilterContext, RUNTIME_CONTRACT } from "./filters.ts";
import type { InputSchema } from "./types.ts";
import {
	compileDestinationCode,
	DestinationValidationError,
	generateTemplateBytecode,
	type InputsValidation,
	reservedFunctionsUsed,
	validateFilters,
	validateInputs,
	validateInputsSchema,
} from "./validation.ts";

/**
 * PostHog's `validate_inputs`: the schema and the inputs, as `MappingsSerializer`
 * checks them for a destination. The inputs are read against the schema as given,
 * as PostHog's read the request's `inputs_schema`.
 */
function validate(schema: InputSchema[], inputs: unknown, options: InputsValidation = {}) {
	validateInputsSchema(schema);
	return validateInputs(schema, inputs, options);
}

/** What `run` threw. */
function thrown(run: () => unknown): Error {
	try {
		run();
	} catch (error) {
		if (error instanceof Error) return error;
	}
	return expect.unreachable("expected an error");
}

/** The save `run` refused. */
function refusal(run: () => unknown): DestinationValidationError {
	const error = thrown(run);
	expect(error).toBeInstanceOf(DestinationValidationError);
	return error as DestinationValidationError;
}

/** Python's `json.loads(json.dumps(…))`. */
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** Python's `dict.get`: the key's value, null where it has none. */
const get = (input: unknown, key: string): unknown =>
	(input as Record<string, unknown> | null | undefined)?.[key] ?? null;

/** PostHog's `filters_context`: a destination's, its project's actions and test-account filters. */
const filtersContext = (): FilterContext => ({ actions: new Map() });

function createExampleInputsSchema(): InputSchema[] {
	return [
		{ key: "url", type: "string", label: "Webhook URL", required: true },
		{ key: "payload", type: "json", label: "JSON Payload", required: true },
		{
			key: "method",
			type: "choice",
			label: "HTTP Method",
			choices: [
				{ label: "POST", value: "POST" },
				{ label: "PUT", value: "PUT" },
				{ label: "PATCH", value: "PATCH" },
				{ label: "GET", value: "GET" },
			],
			required: true,
		},
		{ key: "headers", type: "dictionary", label: "Headers", required: false },
		{ key: "number", type: "number", label: "Number", required: false },
	];
}

function createExampleInputs() {
	return {
		url: {
			value: "http://localhost:2080/0e02d917-563f-4050-9725-aad881b69937",
		},
		method: { value: "POST" },
		headers: {
			value: { version: "v={event.properties.$lib_version}" },
		},
		payload: {
			value: {
				event: "{event}",
				groups: "{groups}",
				nested: { foo: "{event.url}" },
				person: "{person}",
				event_url: "{f'{event.url}-test'}",
			},
		},
		number: { value: 42 },
	};
}

const HYPHENS =
	"Hyphens are not supported in identifiers and are interpreted as subtraction. Use bracket notation:";
const NOT_AVAILABLE_TAIL =
	"Inputs can read event, person, groups, project, source and inputs, and in a workflow also variables.";

describe("TestHogFunctionValidation", () => {
	it("test_validate_inputs_schema", () => {
		const inputsSchema = createExampleInputsSchema();
		expect(validateInputsSchema(inputsSchema)).toEqual([
			{
				type: "string",
				key: "url",
				label: "Webhook URL",
				required: true,
				secret: false,
				hidden: false,
			},
			{
				type: "json",
				key: "payload",
				label: "JSON Payload",
				required: true,
				secret: false,
				hidden: false,
			},
			{
				type: "choice",
				key: "method",
				label: "HTTP Method",
				choices: [
					{ label: "POST", value: "POST" },
					{ label: "PUT", value: "PUT" },
					{ label: "PATCH", value: "PATCH" },
					{ label: "GET", value: "GET" },
				],
				required: true,
				secret: false,
				hidden: false,
			},
			{
				type: "dictionary",
				key: "headers",
				label: "Headers",
				required: false,
				secret: false,
				hidden: false,
			},
			{
				type: "number",
				key: "number",
				label: "Number",
				required: false,
				secret: false,
				hidden: false,
			},
		]);
	});

	it("test_validate_inputs", () => {
		const inputsSchema = createExampleInputsSchema();
		const inputs = createExampleInputs();
		expect(json(validate(inputsSchema, inputs))).toEqual({
			url: {
				value: "http://localhost:2080/0e02d917-563f-4050-9725-aad881b69937",
				bytecode_contract: RUNTIME_CONTRACT,
				bytecode: [
					"_H",
					HOGQL_BYTECODE_VERSION,
					32,
					"http://localhost:2080/0e02d917-563f-4050-9725-aad881b69937",
				],
				order: 0, // Now that we have ordering, url should have some order assigned
			},
			payload: {
				value: {
					event: "{event}",
					groups: "{groups}",
					nested: { foo: "{event.url}" },
					person: "{person}",
					event_url: "{f'{event.url}-test'}",
				},
				bytecode_contract: RUNTIME_CONTRACT,
				bytecode: {
					event: ["_H", HOGQL_BYTECODE_VERSION, 32, "event", 1, 1],
					groups: ["_H", HOGQL_BYTECODE_VERSION, 32, "groups", 1, 1],
					nested: { foo: ["_H", HOGQL_BYTECODE_VERSION, 32, "url", 32, "event", 1, 2] },
					person: ["_H", HOGQL_BYTECODE_VERSION, 32, "person", 1, 1],
					event_url: [
						"_H",
						HOGQL_BYTECODE_VERSION,
						32,
						"url",
						32,
						"event",
						1,
						2,
						32,
						"-test",
						2,
						"concat",
						2,
					],
				},
				order: 1,
			},
			method: {
				value: "POST",
				order: 2,
			},
			headers: {
				value: { version: "v={event.properties.$lib_version}" },
				bytecode_contract: RUNTIME_CONTRACT,
				bytecode: {
					version: [
						"_H",
						HOGQL_BYTECODE_VERSION,
						32,
						"v=",
						32,
						"$lib_version",
						32,
						"properties",
						32,
						"event",
						1,
						3,
						2,
						"concat",
						2,
					],
				},
				order: 3,
			},
			number: {
				value: 42,
				order: 4,
			},
		});
	});

	it("test_omitted_required_input_falls_back_to_the_schema_default", () => {
		const schema: InputSchema[] = [
			{ key: "url", type: "string", label: "Webhook URL", required: true },
			{ key: "method", type: "string", label: "HTTP Method", required: true, default: "POST" },
		];

		const inputs = validate(schema, { url: { value: "https://example.com" } });

		expect(inputs.method?.value).toBe("POST");
	});

	it("test_explicitly_emptied_required_input_is_still_rejected", () => {
		const schema: InputSchema[] = [
			{ key: "method", type: "string", label: "HTTP Method", required: true, default: "POST" },
		];

		const error = refusal(() => validate(schema, { method: { value: "" } }));

		expect(error.message).toBe("This field is required.");
		expect(error.attr).toBe("inputs.method");
		expect(error.errors).toEqual({ method: "This field is required." });
	});

	it("test_validate_inputs_creates_bytecode_for_html", () => {
		// NOTE: CSS block curly brackets must be escaped beforehand
		const htmlWithCss =
			'<html>\n<head>\n<style type="text/css">\n  .css \\{\n    width: 500px !important;\n  }</style>\n</head>\n\n<body>\n    <p>Hi {person.properties.email}</p>\n</body>\n</html>';

		expect(
			json(
				validate([{ key: "html", type: "string", label: "HTML", required: true }], {
					html: { value: htmlWithCss },
				}),
			),
		).toEqual({
			html: {
				bytecode_contract: RUNTIME_CONTRACT,
				bytecode: [
					"_H",
					HOGQL_BYTECODE_VERSION,
					32,
					'<html>\n<head>\n<style type="text/css">\n  .css {\n    width: 500px !important;\n  }</style>\n</head>\n\n<body>\n    <p>Hi ',
					32,
					"email",
					32,
					"properties",
					32,
					"person",
					1,
					3,
					32,
					"</p>\n</body>\n</html>",
					2,
					"concat",
					3,
				],
				value:
					'<html>\n<head>\n<style type="text/css">\n  .css \\{\n    width: 500px !important;\n  }</style>\n</head>\n\n<body>\n    <p>Hi {person.properties.email}</p>\n</body>\n</html>',
				order: 0,
			},
		});
	});

	// New tests for ordering
	it("test_validate_inputs_with_dependencies_simple_chain", () => {
		// Schema: A->B->C
		// A has no deps, B uses A, C uses B
		const inputsSchema: InputSchema[] = [
			{ key: "A", type: "string", required: true },
			{ key: "C", type: "string", required: true },
			{ key: "B", type: "string", required: true },
		];
		// Values: B depends on A, C depends on B
		// We'll use templates referencing inputs.A, inputs.B
		const inputs = {
			A: { value: "A value" },
			C: { value: "{inputs.B} + C value" },
			B: { value: "{inputs.A} + B value" },
		};

		const validated = validate(inputsSchema, inputs);
		// Order should be A=0, B=1, C=2
		expect(validated.A?.order).toBe(0);
		expect(validated.B?.order).toBe(1);
		expect(validated.C?.order).toBe(2);
	});

	it("test_validate_inputs_with_multiple_dependencies", () => {
		// Schema: W, X, Y, Z
		// Z depends on W and Y
		// Y depends on X
		// X depends on W
		// So order: W=0, X=1, Y=2, Z=3
		const inputsSchema: InputSchema[] = [
			{ key: "X", type: "string", required: true },
			{ key: "W", type: "string", required: true },
			{ key: "Z", type: "string", required: true },
			{ key: "Y", type: "string", required: true },
		];
		const inputs = {
			X: { value: "{inputs.W}_x" },
			W: { value: "w" },
			Z: { value: "{inputs.W}{inputs.Y}_z" }, // depends on W and Y
			Y: { value: "{inputs.X}_y" },
		};

		const validated = validate(inputsSchema, inputs);
		expect(validated.W?.order).toBe(0);
		expect(validated.X?.order).toBe(1);
		expect(validated.Y?.order).toBe(2);
		expect(validated.Z?.order).toBe(3);
	});

	it("test_validate_inputs_with_no_dependencies", () => {
		// All inputs have no references, so they keep the schema's order, starting from 0.
		const inputsSchema: InputSchema[] = [
			{ key: "one", type: "string", required: true },
			{ key: "two", type: "string", required: true },
			{ key: "three", type: "string", required: true },
		];
		const inputs = {
			one: { value: "1" },
			two: { value: "2" },
			three: { value: "3" },
		};

		const validated = validate(inputsSchema, inputs);
		expect(validated.one?.order).toBe(0);
		expect(validated.two?.order).toBe(1);
		expect(validated.three?.order).toBe(2);
	});

	it("test_validate_inputs_with_circular_dependencies", () => {
		// A depends on B, B depends on A -> should fail
		const inputsSchema: InputSchema[] = [
			{ key: "A", type: "string", required: true },
			{ key: "B", type: "string", required: true },
		];

		const inputs = {
			A: { value: "{inputs.B} + A" },
			B: { value: "{inputs.A} + B" },
		};

		const error = refusal(() => validate(inputsSchema, inputs));
		expect(error.message).toContain("Circular dependency");
		expect(error.message).toBe("Circular dependency detected in input_deps.");
		expect(error.attr).toBe("inputs");
	});

	it("test_validate_inputs_with_extraneous_dependencies", () => {
		// A depends on a non-existing input X
		// This should ignore X since it's not defined.
		// So no error, but A has no real dependencies that matter.
		const inputsSchema: InputSchema[] = [{ key: "A", type: "string", required: true }];
		const inputs = {
			A: { value: "{inputs.X} + A" },
		};

		const validated = validate(inputsSchema, inputs);
		// Only A is present, so A=0
		expect(validated.A?.order).toBe(0);
	});

	it("test_validate_inputs_no_bytcode_if_not_hog", () => {
		const inputsSchema: InputSchema[] = [
			{ key: "A", type: "string", required: true, templating: false },
		];
		const inputs = {
			A: { value: "{inputs.X} + A" },
		};

		const validated = validate(inputsSchema, inputs);
		expect(get(validated.A, "bytecode")).toBeNull();
		expect(get(validated.A, "transpiled")).toBeNull();
		expect(get(validated.A, "value")).toBe("{inputs.X} + A");
	});

	// The native_email row is left out with email inputs.
	it.each([["string_input", "string", "Hey {{ person.properties.name }}"]])(
		"test_liquid_syntax_in_hog_templated_input_names_the_expected_syntax_%s",
		(_name, itemType, value) => {
			// Liquid-style {{ ... }} in a hog-templated field is the dominant authoring mistake
			// behind template errors, and the compiler's own message ("Placeholders are not
			// allowed in this context") never names it - agents bisect blind on it. The error
			// must state the expected single-curly syntax and call out Liquid.
			const inputsSchema: InputSchema[] = [{ key: "field", type: itemType, required: true }];
			const inputs = { field: { value } };

			const error = refusal(() => validate(inputsSchema, inputs));
			expect(error.message).toContain("{person.properties.email}");
			expect(error.message).toContain("Liquid");
			expect(error.message).toBe(
				"Invalid template: this field uses single-curly templating like {person.properties.email}. Liquid-style {{ ... }} syntax is not supported here. (Placeholders are not allowed in this context)",
			);
			expect(error.attr).toBe("inputs.field");
		},
	);

	it("test_liquid_templated_input_still_accepts_liquid_syntax", () => {
		const inputsSchema: InputSchema[] = [
			{ key: "field", type: "string", required: true, templating: "liquid" },
		];
		const inputs = { field: { value: "Hey {{ person.properties.name }}" } };

		const validated = validate(inputsSchema, inputs);
		expect(validated.field?.value).toBe("Hey {{ person.properties.name }}");
	});

	it("test_filters_carry_a_stamp_only_beside_bytecode", () => {
		// A client echoes stored filters back on save. The stamp it sends is ignored: bytecode filters
		// get the compiler's stamp. (Transpiled filters, a site destination's, are left out.)
		const filters = { events: [{ id: "$pageview", type: "events" }], bytecode_contract: "older" };
		const compiled = validateFilters(filters, filtersContext());
		expect(compiled.bytecode_contract).toBe(RUNTIME_CONTRACT);
	});

	it("test_validate_inputs_stamps_compiled_templates_with_the_runtime_contract", () => {
		// A hog template gets the stamp beside its bytecode. A liquid template has no bytecode and no
		// stamp, and a plain value compiles to nothing that could drift.
		const inputsSchema: InputSchema[] = [
			{ key: "hog", type: "string", required: false },
			{ key: "liquid", type: "string", required: false },
			{ key: "body", type: "json", required: false },
		];
		const inputs = {
			hog: { value: "{event.uuid}", bytecode_contract: "older" },
			liquid: { value: "{{ event.uuid }}", templating: "liquid" },
			body: { value: { id: "{event.uuid}", kind: "x" } },
		};
		const validated = validate(inputsSchema, inputs);
		expect(get(validated.hog, "bytecode_contract")).toBe(RUNTIME_CONTRACT);
		expect(get(validated.body, "bytecode_contract")).toBe(RUNTIME_CONTRACT);
		expect(validated.liquid).not.toHaveProperty("bytecode_contract");
	});

	it("test_validate_inputs_refuses_a_call_the_runtime_would_reject", () => {
		// The stamp says "checked against this runtime", so a call with an argument count the runtime
		// refuses must not compile, or it would later read as a compiler bug instead of a typo.
		const inputsSchema: InputSchema[] = [{ key: "amount", type: "string", required: false }];
		const error = refusal(() =>
			validate(inputsSchema, { amount: { value: "{round(19.99, 2, 3)}" } }),
		);
		expect(error.message).toContain("round");
		expect(error.message).toContain("2");
		expect(error.message).toBe(
			"Invalid template: This template would fail on every event: round takes at most 2 argument(s), got 3",
		);
		expect(error.attr).toBe("inputs.amount");

		const validated = validate(inputsSchema, { amount: { value: "{round(19.99, 2)}" } });
		expect(get(validated.amount, "bytecode_contract")).toBe(RUNTIME_CONTRACT);
	});

	it("test_validate_inputs_with_secret_values", () => {
		const inputsSchema: InputSchema[] = [
			{ key: "secret_field", type: "string", required: true, secret: true },
		];

		const existingSecretInputs = {
			secret_field: { value: "EXISTING_SECRET_VALUE", order: 1 },
		};

		for (const [inputs, expectedResult] of [
			[{ secret_field: {} }, { secret_field: { value: "EXISTING_SECRET_VALUE" } }],
			[
				{ secret_field: { value: "NEW_SECRET_VALUE" } },
				{ secret_field: { value: "NEW_SECRET_VALUE" } },
			],
			[{ secret_field: { secret: true } }, { secret_field: { value: "EXISTING_SECRET_VALUE" } }],
			// The UI sends the read-back mask as the value when a secret is left untouched. This
			// must keep the stored secret, not encrypt the mask over it.
			[
				{ secret_field: { value: "********", secret: true } },
				{ secret_field: { value: "EXISTING_SECRET_VALUE" } },
			],
		]) {
			const validated = validate(inputsSchema, inputs, { encryptedInputs: existingSecretInputs });

			const valuesOnly = Object.fromEntries(
				Object.entries(validated).map(([key, input]) => [key, { value: input?.value }]),
			);
			expect(valuesOnly).toEqual(expectedResult);
		}
	});

	it.each([
		// Read-back mask flagged as secret, nothing stored to restore.
		[
			{ value: "********", secret: true },
			"No value is saved for this secret input. Enter the value again.",
		],
		// Mask that lost its secret flag - the persistence guard must still refuse it.
		[{ value: "********" }, "This secret input was not updated correctly. Enter the value again."],
	])("test_masked_secret_without_stored_value_is_rejected_%#", (inputValue, message) => {
		// The mask must never be encrypted as the real credential when there is nothing to restore.
		const inputsSchema: InputSchema[] = [
			{ key: "secret_field", type: "string", required: true, secret: true },
		];

		const error = refusal(() =>
			validate(inputsSchema, { secret_field: inputValue }, { encryptedInputs: {} }),
		);
		expect(error.message).toBe(message);
		expect(error.attr).toBe("inputs.secret_field");
		expect(error.errors).toEqual({ secret_field: message });
	});

	it("test_validate_filters_builds_bytecode", () => {
		const filters = {
			properties: [
				{ key: "email", value: ["test@posthog.com"], operator: "exact", type: "person" },
			],
			events: [{ id: "$pageview", type: "events", name: "$pageview", order: 0 }],
		};

		const value = json(validateFilters(filters, filtersContext()));
		expect(value).toEqual({
			bytecode_contract: RUNTIME_CONTRACT,
			source: "events",
			events: [{ id: "$pageview", type: "events", name: "$pageview", order: 0 }],
			properties: [
				{ key: "email", value: ["test@posthog.com"], operator: "exact", type: "person" },
			],
			bytecode: [
				"_H",
				1,
				32,
				"test@posthog.com",
				32,
				"email",
				32,
				"properties",
				32,
				"person",
				1,
				3,
				11,
				32,
				"$pageview",
				32,
				"event",
				1,
				1,
				11,
				3,
				2,
			],
		});
	});

	// Behavioral filters compile to a ClickHouse subquery over events history, which neither
	// bytecode (per-event) nor transpiled JS (in-browser) filters can evaluate. The site
	// destination row is left out with site destinations.
	it.each([
		["destination_global_properties", "properties"],
		["destination_event_properties", "event_properties"],
	])("test_validate_filters_rejects_behavioral_properties_%s", (_name, placement) => {
		const behavioralProperty = {
			type: "behavioral",
			value: "performed_event",
			key: "$pageview",
			event_type: "events",
			time_value: 30,
			time_interval: "day",
		};
		const event = { id: "$pageview", type: "events", name: "$pageview", order: 0 };
		const filters =
			placement === "properties"
				? { events: [event], properties: [behavioralProperty] }
				: { events: [{ ...event, properties: [behavioralProperty] }] };

		const error = refusal(() => validateFilters(filters, filtersContext()));
		expect(error.message.toLowerCase()).toContain("behavioral");
		expect(error.message).toBe(
			"Behavioral (performed event) filters can't be evaluated in realtime functions. Use a cohort to filter on past behavior.",
		);
		expect(error.attr).toBe("filters");
	});

	it("test_validate_filters_person_updates_only_allows_properties", () => {
		const filters = {
			source: "person-updates",
			properties: [
				{ key: "email", value: ["test@posthog.com"], operator: "exact", type: "person" },
			],
			events: [{ id: "$pageview", type: "events", name: "$pageview", order: 0 }],
		};

		const value = json(validateFilters(filters, filtersContext()));
		expect(value).toEqual({
			bytecode_contract: RUNTIME_CONTRACT,
			source: "person-updates",
			properties: [
				{ key: "email", value: ["test@posthog.com"], operator: "exact", type: "person" },
			],
			bytecode: [
				"_H",
				1,
				32,
				"test@posthog.com",
				32,
				"email",
				32,
				"properties",
				32,
				"person",
				1,
				3,
				11,
			],
		});
	});

	it("test_internal_destination_filters_are_normalized_to_internal_events", () => {
		const value = validateFilters(
			{ events: [{ id: "$internal_event", type: "events" }] },
			filtersContext(),
			{ functionType: "internal_destination" },
		);

		expect(value.source).toBe("internal-events");
	});

	it.each([
		["no_events", { source: "internal-events" }, "events"],
		[
			"empty_event_id",
			{ source: "internal-events", events: [{ id: "", type: "events" }] },
			"events",
		],
		[
			"actions",
			{
				source: "internal-events",
				events: [{ id: "$internal_event", type: "events" }],
				actions: [{ id: "1", type: "actions" }],
			},
			"actions",
		],
		[
			"data_warehouse",
			{
				source: "internal-events",
				events: [{ id: "$internal_event", type: "events" }],
				data_warehouse: [{ id: "1" }],
			},
			"data_warehouse",
		],
	])("test_internal_event_filters_require_explicit_events_%s", (_name, filters, field) => {
		const error = refusal(() => validateFilters(filters, filtersContext()));
		expect(error.message).toBe(
			field === "events"
				? "Internal event filters require at least one event with a non-empty id."
				: "This filter is not supported for internal events.",
		);
		expect(error.attr).toBe(`filters.${field}`);
	});

	// The last column is what PostHog's message suggests in bracket notation.
	it.each([
		["valid_dotted", "{person.properties.email}", false, null],
		["valid_bracket", "{person.properties['self-serve']}", false, null],
		[
			"hyphenated_single",
			"{person.properties.self-serve}",
			true,
			"person.properties['self-serve']",
		],
		[
			"hyphenated_multi",
			"{event.properties.multi-word-name}",
			true,
			"event.properties['multi-word']",
		],
		["subtraction_with_spaces", "{event.properties.count - inputs.total}", false, null],
		[
			"subtraction_field_minus_field",
			"{event.properties.amount - event.properties.discount}",
			false,
			null,
		],
	])("test_hyphenated_property_detection_%s", (_name, template, shouldError, bracket) => {
		const inputsSchema: InputSchema[] = [{ key: "msg", type: "string", required: true }];
		const inputs = { msg: { value: template } };

		if (shouldError) {
			const error = refusal(() => validate(inputsSchema, inputs));
			expect(error.message).toContain("Hyphens are not supported");
			expect(error.message).toContain("bracket notation");
			expect(error.message).toBe(`Invalid template: ${HYPHENS} ${bracket}`);
			expect(error.attr).toBe("inputs.msg");
		} else {
			validate(inputsSchema, inputs);
		}
	});

	it("test_destination_templates_accept_lambda_locals_and_node_callables", () => {
		for (const template of [
			"{arrayMap(a -> { let b := a return b }, [1])}",
			"{arrayMap(tryBase64Decode, event.properties.ids)}",
		]) {
			expect(generateTemplateBytecode(template, new Set()), template).toBeTruthy();
		}
	});

	it("test_template_globals_check_covers_every_function_type_and_input_shape", () => {
		// Every non-transformation type resolves its inputs against the same invocation globals, and a
		// bad root inside a json input or a list fails the same way as a plain string. (The rows for
		// webhook sources and transformations are left out; an internal destination's is the last.)
		for (const [template, root] of [
			[{ headers: { "x-id": "{distinct_id}" } }, "distinct_id"],
			[["ok", "{properties.foo}"], "properties"],
			["{timestamp}", "timestamp"],
		] as const) {
			const error = thrown(() => generateTemplateBytecode(template, new Set()));
			expect(error.message, JSON.stringify(template)).toContain("Variable not available in inputs");
			expect(error.message).toBe(
				`Variable not available in inputs: ${root}. ${NOT_AVAILABLE_TAIL}`,
			);
		}

		// Roots a specific path provides stay allowed everywhere, so a template valid on one path is
		// never refused on another.
		for (const template of ["{variables.total}", "{groups.company.properties.name}"]) {
			expect(generateTemplateBytecode(template, new Set()), template).toBeTruthy();
		}
	});

	it("test_destination_templates_refuse_a_python_only_callback", () => {
		// max2 is in the Python standard library and not in the Node VM, so a template that passes it
		// as a callback fails on every event.
		const error = thrown(() => generateTemplateBytecode("{arrayMap(max2, [1, 2])}", new Set()));
		expect(error.message).toContain("Variable not available in inputs: max2");
		expect(error.message).toBe(`Variable not available in inputs: max2. ${NOT_AVAILABLE_TAIL}`);
	});

	it("test_destination_templates_skip_the_globals_check_when_the_function_stays_off", () => {
		expect(() => generateTemplateBytecode("{distinct_id}", new Set())).toThrow();
		expect(
			generateTemplateBytecode("{distinct_id}", new Set(), { validateGlobals: false }),
		).toBeTruthy();
	});

	it("test_record_alias_not_rewritten_without_dwh_source", () => {
		// Without a warehouse source there is no `record` global at run time, so it is refused like any
		// other. (The warehouse half, where it is rewritten, is left out.)
		const error = thrown(() => generateTemplateBytecode("{record.name}", new Set()));
		expect(error.message).toContain("Variable not available in inputs: record");
		expect(error.message).toBe(`Variable not available in inputs: record. ${NOT_AVAILABLE_TAIL}`);
	});

	it("test_validate_boolean_input_with_bool_value", () => {
		const inputsSchema: InputSchema[] = [{ key: "opt_out", type: "boolean", required: false }];
		const inputs = { opt_out: { value: true } };
		const validated = validate(inputsSchema, inputs);
		expect(validated.opt_out?.value).toBe(true);
	});

	it("test_validate_boolean_input_with_false_value", () => {
		const inputsSchema: InputSchema[] = [{ key: "opt_out", type: "boolean", required: false }];
		const inputs = { opt_out: { value: false } };
		const validated = validate(inputsSchema, inputs);
		// False is falsy so it skips transpilation, value should still be preserved
		expect(validated.opt_out?.value).toBe(false);
	});

	it("test_validate_boolean_input_with_template_string", () => {
		const inputsSchema: InputSchema[] = [{ key: "opt_out", type: "boolean", required: false }];
		const inputs = { opt_out: { value: "{event.properties.opt_out}" } };
		const validated = validate(inputsSchema, inputs);
		expect(validated.opt_out?.value).toBe("{event.properties.opt_out}");
		expect(validated.opt_out).toHaveProperty("bytecode");
	});

	it("test_validate_boolean_input_rejects_invalid_type", () => {
		const inputsSchema: InputSchema[] = [{ key: "opt_out", type: "boolean", required: true }];
		const inputs = { opt_out: { value: 42 } };
		const error = refusal(() => validate(inputsSchema, inputs));
		expect(error.message).toContain("boolean or a template string");
		expect(error.message).toBe("Value must be a boolean or a template string.");
		expect(error.attr).toBe("inputs.opt_out");
	});

	it("test_validate_boolean_input_rejects_liquid_templating", () => {
		const inputsSchema: InputSchema[] = [{ key: "opt_out", type: "boolean", required: false }];
		const inputs = { opt_out: { value: "{{ event.properties.opt_out }}", templating: "liquid" } };
		const error = refusal(() => validate(inputsSchema, inputs));
		expect(error.message).toContain("Liquid templating is not supported for boolean fields");
		expect(error.message).toBe(
			"Liquid templating is not supported for boolean fields. Use Hog templating instead.",
		);
		expect(error.attr).toBe("inputs.opt_out");
	});

	it("test_validate_boolean_input_allows_hog_templating", () => {
		const inputsSchema: InputSchema[] = [{ key: "opt_out", type: "boolean", required: false }];
		const inputs = { opt_out: { value: "{event.properties.opt_out}", templating: "hog" } };
		const validated = validate(inputsSchema, inputs);
		expect(validated.opt_out?.value).toBe("{event.properties.opt_out}");
		expect(validated.opt_out).toHaveProperty("bytecode");
	});

	it.each([
		["valid_code", "let x := person.properties.email", false],
		["hyphenated_code", "let x := person.properties.self-serve", true],
		["subtraction_code", "let x := event.properties.count - total", false],
	])("test_hyphenated_property_detection_in_hog_%s", (_name, hogCode, shouldError) => {
		if (shouldError) {
			const error = refusal(() => compileDestinationCode(hogCode));
			expect(error.message).toContain("Hyphens are not supported");
			expect(error.message).toContain("bracket notation");
			expect(error.message).toBe(`${HYPHENS} person.properties['self-serve']`);
			expect(error.attr).toBe("hog");
		} else {
			compileDestinationCode(hogCode);
		}
	});

	it("test_non_failure_status_codes_schema_type_is_valid", () => {
		const inputsSchema = [
			{
				key: "non_failure_status_codes",
				type: "non_failure_status_codes",
				label: "Ignored response codes",
				required: false,
			},
		];
		const validated = validateInputsSchema(inputsSchema);
		expect(validated[0]?.type).toBe("non_failure_status_codes");
		expect(validated[0]?.key).toBe("non_failure_status_codes");
	});

	it.each([
		["exact_numbers", [400, 429]],
		["wildcards", ["4xx", "5xx"]],
		["mixed", ["4xx", 500]],
		["single_number", [400]],
		["single_wildcard", ["4xx"]],
		["empty_list", []],
	])("test_validate_non_failure_status_codes_accepts_valid_values_%s", (_name, value) => {
		const inputsSchema: InputSchema[] = [
			{ key: "non_failure_status_codes", type: "non_failure_status_codes", required: false },
		];
		const inputs = { non_failure_status_codes: { value } };
		const validated = validate(inputsSchema, inputs);
		// Empty list short-circuits (falsy value path), but anything truthy round-trips intact
		if (value.length > 0) expect(validated.non_failure_status_codes?.value).toEqual(value);
	});

	// The last column is the message PostHog's source refuses the value with.
	it.each([
		["non_list_string", "4xx", "Value must be a list of status codes."],
		["non_list_number", 400, "Value must be a list of status codes."],
		["non_list_dict", { foo: "bar" }, "Value must be a list of status codes."],
		["invalid_wildcard_9xx", ["9xx"], "Wildcards must be '4xx' or '5xx'."],
		["informational_wildcard_1xx", ["1xx"], "Wildcards must be '4xx' or '5xx'."],
		["success_wildcard_2xx", ["2xx"], "Wildcards must be '4xx' or '5xx'."],
		["redirect_wildcard_3xx", ["3xx"], "Wildcards must be '4xx' or '5xx'."],
		["invalid_string", ["foo"], "Wildcards must be '4xx' or '5xx'."],
		["out_of_range_low_negative", [-1], "Status code numbers must be between 400 and 599."],
		["out_of_range_low_below_400", [200], "Status code numbers must be between 400 and 599."],
		["out_of_range_low_399", [399], "Status code numbers must be between 400 and 599."],
		["out_of_range_high", [1000], "Status code numbers must be between 400 and 599."],
		["mixed_invalid", [400, "9xx"], "Wildcards must be '4xx' or '5xx'."],
		["mixed_with_2xx", [500, "2xx"], "Wildcards must be '4xx' or '5xx'."],
		[
			"float_value",
			[400.5],
			"Entries must be integers between 400 and 599 or wildcards '4xx' or '5xx'.",
		],
		[
			"bool_value",
			[true],
			"Entries must be integers between 400 and 599 or wildcards '4xx' or '5xx'.",
		],
	])(
		"test_validate_non_failure_status_codes_rejects_invalid_values_%s",
		(_name, value, message) => {
			const inputsSchema: InputSchema[] = [
				{ key: "non_failure_status_codes", type: "non_failure_status_codes", required: false },
			];
			const inputs = { non_failure_status_codes: { value } };
			const error = refusal(() => validate(inputsSchema, inputs));
			expect(error.message).toBe(message);
			expect(error.attr).toBe("inputs.non_failure_status_codes");
		},
	);

	it("test_posthog_ticket_tags_schema_type_is_valid", () => {
		const inputsSchema = [
			{
				key: "tags",
				type: "posthog_ticket_tags",
				label: "Tags",
				required: false,
			},
		];
		const validated = validateInputsSchema(inputsSchema);
		expect(validated[0]?.type).toBe("posthog_ticket_tags");
		expect(validated[0]?.key).toBe("tags");
	});

	it("test_customer_analytics_account_properties_compiles_dict_values_to_bytecode", () => {
		// Without the opt-in into transpilation, the dict values ship without bytecode and the
		// Node runtime sets the literal placeholder string instead of the interpolated value.
		const clearMarker = { __posthog_clear_property: true };
		const inputsSchema: InputSchema[] = [
			{ key: "properties", type: "customer_analytics_account_properties", required: true },
		];
		const inputs = {
			properties: {
				value: {
					"Plan tier": "{event.properties.plan}",
					MRR: "5000",
					"Property to clear": clearMarker,
				},
			},
		};

		const validated = validate(inputsSchema, inputs);

		expect(get(validated.properties, "bytecode")).not.toBeNull();
		expect(get(validated.properties?.value, "Property to clear")).toEqual(clearMarker);
		expect(get(validated.properties?.bytecode, "Property to clear")).toEqual(clearMarker);
	});

	it("test_customer_analytics_account_relationships_validates_assignment_dict", () => {
		// Guards the type's registration in InputsSchemaItemSerializer's ChoiceField —
		// without it, publishing a workflow with the relationships node 400s.
		const inputsSchema: InputSchema[] = [
			{ key: "relationships", type: "customer_analytics_account_relationships", required: true },
		];
		const inputs = {
			relationships: {
				value: { "0197f9f0-1111-0000-0000-000000000000": { type: "user", id: 42 } },
			},
		};

		const validated = validate(inputsSchema, inputs);

		expect(get(validated.relationships, "bytecode")).not.toBeNull();
	});

	it.each([
		// Reproduces the original user report: a mixed literal prefix plus a workflow variable.
		["template_workflow_variable", ["zendesk/{variables.zendesk_ticketid}"]],
		// Pure event-property substitution.
		["template_event_property", ["{event.properties.region}"]],
		// Literal-only list still gets per-element bytecode — back-compat path.
		["literal_only", ["top_20"]],
		// Mix of literal and templated tags in a single list.
		["mixed_literal_and_templated", ["plan_enterprise", "{event.properties.region}"]],
	])("test_posthog_ticket_tags_compiles_per_element_bytecode_%s", (_name, value) => {
		// Regression guard for the InputsItemSerializer opt-in. Before posthog_ticket_tags
		// was added to the list of types that go through generate_template_bytecode, list
		// values shipped without a `bytecode` field, so the Node runtime had nothing to
		// interpolate against and tags ended up containing the literal placeholder text
		// (e.g. a tag literally named `zendesk/{variables.zendesk_ticketid}`).
		const inputsSchema: InputSchema[] = [
			{ key: "tags", type: "posthog_ticket_tags", required: false },
		];
		const inputs = { tags: { value } };
		const validated = validate(inputsSchema, inputs);

		const bytecode = get(validated.tags, "bytecode");
		expect(bytecode, "tags input must have bytecode after the opt-in").not.toBeNull();
		expect(Array.isArray(bytecode), "list values compile to a list of per-element bytecode").toBe(
			true,
		);
		expect(bytecode, "one bytecode entry per tag element").toHaveLength(value.length);
		for (const entry of bytecode as unknown[]) {
			expect(
				Array.isArray(entry) && entry.slice(0, 2),
				"each element is itself a Hog bytecode array",
			).toEqual(["_H", HOGQL_BYTECODE_VERSION]);
		}
		// The original value round-trips so the UI can still render the templated source string.
		expect(validated.tags?.value).toEqual(value);
	});
});

describe("TestReservedFunctionsUsed", () => {
	// The worker's async function registry is global, so the save-time check is the only thing
	// that stops user-authored hog from reaching a handler only PostHog's machinery should call.
	it.each([
		["direct_call", "let res := sendEmail(inputs.email)", ["sendEmail"]],
		["bare_reference", "let f := sendEmail", ["sendEmail"]],
		["inside_block", "if (true) { sendEmail(inputs.email) }", ["sendEmail"]],
		["inside_lambda", "let f := (to) -> sendEmail(to)", ["sendEmail"]],
		["as_argument", "print(sendEmail)", ["sendEmail"]],
		["two_names", "sendEmail(1)\nsendPushNotification(2)", ["sendEmail", "sendPushNotification"]],
		["supported_function", "let res := fetch('https://example.com', {})", []],
		["similar_name", "let res := sendEmails(inputs.email)", []],
		["property_of_same_name", "return inputs.sendEmail", []],
		["string_only", "return f'sendEmail is not called here'", []],
		["does_not_parse", "let res := sendEmail(", []],
	])("test_reserved_functions_used_%s", (_name, hog, expected) => {
		expect(reservedFunctionsUsed(hog)).toEqual(new Set(expected));
	});
});

describe("Python's truth", () => {
	it("leaves an empty list or dict unchecked, as `if not value` does", () => {
		const schema: InputSchema[] = [
			{ key: "name", type: "string", label: "Name" },
			{ key: "count", type: "number", label: "Count" },
			{ key: "headers", type: "dictionary", label: "Headers" },
		];
		const validated = validate(schema, {
			name: { value: [] },
			count: { value: {} },
			headers: { value: {} },
		});
		expect(validated.name).toEqual({ value: [], order: 0 });
		expect(validated.count).toEqual({ value: {}, order: 1 });
		expect(validated.headers).toEqual({ value: {}, order: 2 });
	});
});
