/**
 * PostHog's Knock template tests
 * (`posthog/cdp/templates/knock/test_knock_template.py` at `6e7cc9f`).
 */

import { execSync, HogVMException } from "@plovent/hog";
import { describe, expect, it } from "vitest";
import { generateTemplateBytecode } from "../validation.ts";
import { HogTemplateTest } from "./harness.fixture.ts";
import { template } from "./knock.ts";

const USER_ID_DEFAULT = template.inputs_schema.find((item) => item.key === "userId")?.default;

const DEVICE_ID = "0192c3d4-5e6f-7081-9234-56789abcdef0";
const PERSON = { id: "1c1e0d6f-2b3a-4c5d-8e9f-0a1b2c3d4e5f", properties: {} };

function resolveUserIdDefault(globals: Record<string, unknown>): unknown {
	const bytecode = generateTemplateBytecode(USER_ID_DEFAULT, new Set()) as unknown[];
	try {
		return execSync(bytecode, { globals });
	} catch (error) {
		// Warehouse rows and account batches build globals with no person key at all, which the VM
		// rejects. That leaves the destination without a user ID, same as an unset value.
		if (error instanceof HogVMException) return null;
		throw error;
	}
}

const createInputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	webhookUrl: "https://api.knock.app/integrations/receive/tkN_P18rTjBq30waf1RLp",
	include_all_properties: false,
	userId: "8b9c729c-c59b-4c39-b5a6-af9fa1233054",
	attributes: { phone: "0123456789" },
	...overrides,
});

describe("Knock template", () => {
	const harness = new HogTemplateTest(template);

	it("works", () => {
		harness.runFunction(createInputs(), {
			event: {
				uuid: "9d67cc3f-edf7-490d-b311-f03c21c64caf",
				distinct_id: "8b9c729c-c59b-4c39-b5a6-af9fa1233054",
				event: "$pageview",
				timestamp: "2024-09-16T16:11:48.577Z",
				url: "http://localhost:8000/project/1/events/",
				properties: {
					$current_url:
						"http://localhost:8000/project/1/pipeline/destinations/hog-0191fb90-bb37-0000-fba4-3377db3ac5e6/configuration",
					$browser: "Chrome",
					price: 15,
					phone: "0123456789",
				},
			},
		});

		expect(harness.getMockFetchCalls()[0]).toEqual([
			"https://api.knock.app/integrations/receive/tkN_P18rTjBq30waf1RLp",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: {
					type: "track",
					event: "$pageview",
					userId: "8b9c729c-c59b-4c39-b5a6-af9fa1233054",
					properties: { phone: "0123456789" },
					messageId: "9d67cc3f-edf7-490d-b311-f03c21c64caf",
					timestamp: "2024-09-16T16:11:48.577Z",
				},
			},
		]);
	});

	it("the body includes all properties if set", () => {
		harness.runFunction(createInputs({ include_all_properties: false }), {
			event: {
				uuid: "9d67cc3f-edf7-490d-b311-f03c21c64caf",
				distinct_id: "8b9c729c-c59b-4c39-b5a6-af9fa1233054",
				event: "$pageview",
				timestamp: "2024-09-16T16:11:48.577Z",
				url: "http://localhost:8000/project/1/events/",
				properties: {
					$current_url:
						"http://localhost:8000/project/1/pipeline/destinations/hog-0191fb90-bb37-0000-fba4-3377db3ac5e6/configuration",
					$browser: "Chrome",
					price: 15,
				},
			},
		});

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.properties", {
			phone: "0123456789",
		});

		harness.runFunction(createInputs({ include_all_properties: true }), {
			event: {
				uuid: "9d67cc3f-edf7-490d-b311-f03c21c64caf",
				distinct_id: "8b9c729c-c59b-4c39-b5a6-af9fa1233054",
				event: "$pageview",
				timestamp: "2024-09-16T16:11:48.577Z",
				url: "http://localhost:8000/project/1/events/",
				properties: {
					$current_url:
						"http://localhost:8000/project/1/pipeline/destinations/hog-0191fb90-bb37-0000-fba4-3377db3ac5e6/configuration",
					$browser: "Chrome",
					price: 15,
				},
			},
		});

		expect(harness.getMockFetchCalls()[0]?.[1]).toHaveProperty("body.properties", {
			price: 15,
			$current_url:
				"http://localhost:8000/project/1/pipeline/destinations/hog-0191fb90-bb37-0000-fba4-3377db3ac5e6/configuration",
			$browser: "Chrome",
			phone: "0123456789",
		});
	});

	it("requires an identifier", () => {
		harness.runFunction(createInputs({ userId: "" }));

		expect(harness.getMockFetchCalls()).toEqual([]);
		expect(harness.getMockPrintCalls()).toEqual([["No User ID set. Skipping..."]]);
	});

	const cases: [string, Record<string, unknown>, string | null][] = [
		[
			"server-side event carrying no device ID",
			{ event: { distinct_id: "app-user-42", properties: {} }, person: PERSON },
			"app-user-42",
		],
		[
			"identified browser event",
			{
				event: { distinct_id: "app-user-42", properties: { $device_id: DEVICE_ID } },
				person: PERSON,
			},
			"app-user-42",
		],
		[
			"anonymous browser event",
			{ event: { distinct_id: DEVICE_ID, properties: { $device_id: DEVICE_ID } }, person: PERSON },
			null,
		],
		[
			"event with an empty person",
			{ event: { distinct_id: "app-user-42", properties: {} }, person: null },
			null,
		],
		[
			"warehouse row built without a person",
			{ event: { distinct_id: "data-warehouse-table-distinct-id-do-not-use", properties: {} } },
			null,
		],
	];
	it.each(cases)(
		"the user ID default only resolves for identified people: %s",
		(_name, globals, expected) => {
			expect(resolveUserIdDefault(globals)).toBe(expected);
		},
	);
});
