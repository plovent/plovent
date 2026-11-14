/**
 * A flag's variant as the snapshot has it, and its exposure: reported
 * through the browser's flags where they hold what was shown, else as the
 * snapshot has it; never for a bot shown the control, an automated browser,
 * a preview, or a prerendered page before it is shown; once a page.
 */

import type { FlagRecord, FlagsBootstrap } from "@plovent/browser/flags";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	calledProperties,
	type ExposureClient,
	exposeVariant,
	forgetExposures,
	getVariant,
	recordOf,
	variantOf,
} from "./variants.ts";

vi.mock("virtual:plovent/client", () => ({ plovent: undefined }));

const experiment: FlagRecord = {
	key: "hero-test",
	value: { headline: "Ship faster" },
	reason: { code: "experiment_split", condition_index: 0, description: "Rule 1 split" },
	metadata: {
		id: 7,
		version: 3,
		config_version: 2,
		has_experiment: true,
		rule_type: "experiment",
		rule_id: "rule-1",
		experiment_id: 41,
		variant_key: "bold",
	},
};

const snapshot: FlagsBootstrap = {
	distinctId: "visitor-1",
	response: {
		flags: {
			"hero-test": experiment,
			"new-pricing": { key: "new-pricing", value: true },
			"cta-copy": { key: "cta-copy", value: "Start free" },
			broken: { key: "broken", value: null, failed: true },
			off: { key: "off", value: false },
		},
		errorsWhileComputingFlags: false,
	},
};

describe("a flag's variant", () => {
	it("is the experiment's variant key, its value the payload", () => {
		expect(variantOf(snapshot, "hero-test")).toEqual({
			variant: "bold",
			payload: { headline: "Ship faster" },
		});
	});

	it("is a string value, or a boolean", () => {
		expect(variantOf(snapshot, "cta-copy")).toEqual({ variant: "Start free", payload: undefined });
		expect(variantOf(snapshot, "new-pricing").variant).toBe(true);
		expect(variantOf(snapshot, "off").variant).toBe(false);
	});

	it("is none for a flag the snapshot has no value for, or that failed, or with no snapshot", () => {
		for (const key of ["missing", "broken"]) {
			expect(variantOf(snapshot, key)).toEqual({ variant: undefined, payload: undefined });
		}
		expect(variantOf(null, "hero-test").variant).toBeUndefined();
	});

	it("reads values alone, as a bootstrap of values gives them", () => {
		expect(variantOf({ featureFlags: { "cta-copy": "Book a demo" } }, "cta-copy").variant).toBe(
			"Book a demo",
		);
	});

	it("is read in a loader from its router context, or from a snapshot as it is", () => {
		expect(getVariant({ context: { plovent: snapshot } }, "hero-test").variant).toBe("bold");
		expect(getVariant({ context: {} }, "hero-test").variant).toBeUndefined();
		expect(getVariant(snapshot, "cta-copy").variant).toBe("Start free");
	});
});

describe("calledProperties", () => {
	it("is `$feature_flag_called` as the browser sends it, from the record shown", async () => {
		expect(await calledProperties("hero-test", experiment)).toEqual({
			$feature_flag: "hero-test",
			$feature_flag_response: true,
			$feature_flag_payload: { headline: "Ship faster" },
			$feature_flag_bootstrapped_response: { headline: "Ship faster" },
			$used_bootstrap_value: true,
			$feature_flag_has_experiment: true,
			$feature_flag_version: 3,
			$feature_flag_reason: "Rule 1 split",
			$feature_flag_reason_code: "experiment_split",
			$feature_flag_id: 7,
			$feature_flag_config_version: 2,
			$feature_flag_rule_id: "rule-1",
			$feature_flag_rule_type: "experiment",
			$feature_flag_experiment_id: 41,
			$feature_flag_variant: "bold",
		});
	});

	it("is the browser's own report of the flag (`reportFlagCall`), what it leaves out included", async () => {
		const held: FlagRecord = {
			...experiment,
			reason: { code: "holdout", condition_index: 0, description: "Held out by rule 1" },
			metadata: {
				id: 7,
				version: 3,
				config_version: 2,
				has_experiment: true,
				rule_type: "experiment",
				rule_id: "rule-1",
				experiment_id: 41,
				// As the wire may carry it, where the type says a number.
				holdout_id: null as unknown as number,
			},
		};
		const { reportFlagCall } = await import("@plovent/browser/flags");
		expect(await calledProperties("hero-test", held)).toEqual({
			...reportFlagCall("hero-test", held),
			$feature_flag_bootstrapped_response: { headline: "Ship faster" },
			$used_bootstrap_value: true,
		});
		expect(await calledProperties("hero-test", held)).toMatchObject({
			$feature_flag_holdout_id: null,
		});
	});
});

/** A page: its document, navigator and location, on `globalThis`. */
function onPage(page: { prerendering?: boolean; webdriver?: boolean; search?: string } = {}) {
	const listeners = new Map<string, () => void>();
	vi.stubGlobal("document", {
		prerendering: page.prerendering ?? false,
		addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
	});
	vi.stubGlobal("navigator", { webdriver: page.webdriver ?? false });
	vi.stubGlobal("location", { search: page.search ?? "" });
	return listeners;
}

/** A client whose flags hold `held`, with what it was asked and sent. */
function clientHolding(held: FlagRecord | undefined, loaded = true) {
	const reads: Array<{ key: string; sendEvent: boolean | undefined }> = [];
	const captured: Array<{ event: string; properties: Record<string, unknown> | undefined }> = [];
	let tell: (() => void) | undefined;
	const flags = {
		hasLoadedFlags: loaded,
		getFeatureFlag: (key: string, options?: { sendEvent?: boolean }) => {
			reads.push({ key, sendEvent: options?.sendEvent });
			return held && held.key === key ? { key, value: held.value } : undefined;
		},
		onFeatureFlags: (callback: () => void) => {
			tell = callback;
			return { dispose() {} };
		},
	};
	const client = {
		capture: (event: string, properties?: Record<string, unknown>) => {
			captured.push({ event, properties });
		},
		getExtension: (name: string) => (name === "featureFlags" ? flags : undefined),
	} as unknown as ExposureClient;
	return {
		client,
		reads,
		captured,
		load: () => {
			flags.hasLoadedFlags = true;
			tell?.();
		},
	};
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("exposeVariant", () => {
	beforeEach(() => {
		forgetExposures();
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("reports through the browser's flags where they hold the value shown, once a page", async () => {
		onPage();
		const { client, reads, captured } = clientHolding(experiment);
		exposeVariant("hero-test", experiment, { client });
		exposeVariant("hero-test", experiment, { client });
		await settle();
		expect(reads).toEqual([
			{ key: "hero-test", sendEvent: false },
			{ key: "hero-test", sendEvent: undefined },
		]);
		expect(captured).toEqual([]);
	});

	it("waits for the browser's flags to load", async () => {
		onPage();
		const { client, reads, load } = clientHolding(experiment, false);
		exposeVariant("hero-test", experiment, { client });
		await settle();
		expect(reads).toEqual([]);
		load();
		await settle();
		expect(reads.at(-1)).toEqual({ key: "hero-test", sendEvent: undefined });
	});

	it("reports what was shown where the browser's flags have changed since", async () => {
		onPage();
		const { client, reads, captured } = clientHolding({ ...experiment, value: "other" });
		exposeVariant("hero-test", experiment, { client });
		await settle();
		expect(reads).toEqual([{ key: "hero-test", sendEvent: false }]);
		expect(captured).toEqual([
			{
				event: "$feature_flag_called",
				properties: await calledProperties("hero-test", experiment),
			},
		]);
	});

	it("waits for a prerendered page to be shown", async () => {
		const listeners = onPage({ prerendering: true });
		const { client, reads } = clientHolding(experiment);
		exposeVariant("hero-test", experiment, { client });
		await settle();
		expect(reads).toEqual([]);
		listeners.get("prerenderingchange")?.();
		await settle();
		expect(reads.at(-1)).toEqual({ key: "hero-test", sendEvent: undefined });
	});

	it("reports nothing for a bot shown the control, an automated browser, or a preview", async () => {
		const bot: FlagRecord = {
			...experiment,
			reason: { code: "bot_control", condition_index: 0 },
		};
		const cases: Array<[Parameters<typeof onPage>[0], FlagRecord, boolean]> = [
			[{}, bot, false],
			[{ webdriver: true }, experiment, false],
			[{ search: "?__plovent_preview=token" }, experiment, false],
			[{}, experiment, true],
		];
		for (const [page, record, preview] of cases) {
			forgetExposures();
			onPage(page);
			const { client, reads, captured } = clientHolding(record);
			exposeVariant("hero-test", record, { client, preview });
			await settle();
			expect([...reads, ...captured]).toEqual([]);
			vi.unstubAllGlobals();
		}
	});

	it("reports nothing on a server, or for a flag with no value", async () => {
		const { client, reads, captured } = clientHolding(experiment);
		exposeVariant("hero-test", experiment, { client });
		onPage();
		exposeVariant("broken", { key: "broken", value: null }, { client });
		await settle();
		expect([...reads, ...captured]).toEqual([]);
	});

	it("tries again on a later mount where the page had no client to report with", async () => {
		onPage();
		exposeVariant("hero-test", experiment, {});
		await settle();
		const { client, reads } = clientHolding(experiment);
		exposeVariant("hero-test", experiment, { client });
		await settle();
		expect(reads.at(-1)).toEqual({ key: "hero-test", sendEvent: undefined });
	});
});

describe("recordOf", () => {
	it("keeps a record's reason and metadata", () => {
		expect(recordOf(snapshot, "hero-test")).toBe(experiment);
	});
});
