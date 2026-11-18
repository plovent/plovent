/**
 * A slot a router and its experiment both name (API.md §5.62): shown from
 * the router that decided it, in a page's view (`router`) and in a
 * visitor's snapshot (its record's reason `router`), whatever the flags'
 * keys; from the slot's experiment where no route decided; and a slot
 * experiment's `routed` control never over the router's, with no warning.
 */

import type { FlagRecord } from "@plovent/browser/flags";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineSlotDefinition, resolveSlot, schemaHashOf } from "./slots.ts";
import type { PloventView } from "./variants.ts";

const slot = defineSlotDefinition({
	key: "hero",
	version: 1,
	schema: toStandardJsonSchema(v.object({ title: v.pipe(v.string(), v.maxLength(60)) })),
});
const value = (title: string) => ({
	slot: "hero",
	v: 1,
	schema: schemaHashOf(slot),
	props: { title },
});
const CODE = { title: "Code" };

afterEach(() => vi.restoreAllMocks());

const record = (key: string, variant: string, given: unknown, code: string): FlagRecord => ({
	key,
	value: given as never,
	reason: { code, condition_index: 0 },
	metadata: {
		id: 1,
		version: 1,
		config_version: 2,
		variant_key: variant,
		experiment_id: 7,
		rule_type: "experiment",
	},
});

describe("a slot a router decided", () => {
	it("is the router's in a page's view, before an experiment whose key sorts first", () => {
		const view: PloventView = {
			experiments: {
				"a-slot-hero": { variant: "control", value: { slot: "hero" }, control: true },
				"z-router": { variant: "brand", value: value("Brand") as never, router: true },
			},
		};
		expect(resolveSlot(slot, view, CODE)).toMatchObject({
			state: "variant",
			flag: "z-router",
			props: { title: "Brand" },
		});
		// The router's holdout: its control, still the router's, whose exposure counts.
		const held: PloventView = {
			experiments: {
				"a-slot-hero": { variant: "control", value: { slot: "hero" }, control: true },
				"z-router": { variant: "control", value: { slot: "hero" }, control: true, router: true },
			},
		};
		expect(resolveSlot(slot, held, CODE)).toMatchObject({ state: "control", flag: "z-router" });
	});

	it("is the router's in a snapshot, the experiment's `routed` control last, with no warning", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		// A slot of its own: a warning is said once a slot.
		const lead = defineSlotDefinition({ key: "lead", version: 1, schema: slot.schema });
		const snapshot = {
			distinctId: "v",
			response: {
				flags: {
					"a-slot-hero": record("a-slot-hero", "control", { slot: "lead" }, "routed"),
					"z-router": record("z-router", "control", { slot: "lead" }, "router"),
				},
				errorsWhileComputingFlags: false,
			},
		};
		expect(resolveSlot(lead, snapshot, CODE)).toMatchObject({ state: "control", flag: "z-router" });
		expect(warn).not.toHaveBeenCalled();
	});

	it("is the experiment's where no route decided", () => {
		const view: PloventView = {
			experiments: { "a-slot-hero": { variant: "brand", value: value("Split") as never } },
		};
		expect(resolveSlot(slot, view, CODE)).toMatchObject({
			flag: "a-slot-hero",
			props: { title: "Split" },
		});
	});
});
