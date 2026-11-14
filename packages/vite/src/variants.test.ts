/**
 * A flag's variant as a snapshot or a page's view has it, and its exposure:
 * reported from the visitor's own decision (a view's from the page's head,
 * where it decided the variant shown), with the feed that decided it,
 * through the browser's flags, which count it with their own reads, else as
 * the snapshot has it; never for a bot shown the control, an automated
 * browser, a preview, or a prerendered page before it is shown; once a page.
 */

import type { FlagMetadata, FlagRecord, FlagsBootstrap } from "@plovent/browser/flags";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	calledProperties,
	type ExposureClient,
	exposeVariant,
	exposureOf,
	forgetExposures,
	getVariant,
	type PloventView,
	recordOf,
	variantOf,
	viewOf,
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

/** A page: its document, navigator and location, and its head's snapshot, on `globalThis`. */
function onPage(
	page: {
		prerendering?: boolean;
		webdriver?: boolean;
		search?: string;
		head?: FlagsBootstrap;
	} = {},
) {
	const listeners = new Map<string, () => void>();
	vi.stubGlobal("document", {
		prerendering: page.prerendering ?? false,
		addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
	});
	vi.stubGlobal("navigator", { webdriver: page.webdriver ?? false });
	vi.stubGlobal("location", { search: page.search ?? "" });
	if (page.head) vi.stubGlobal("__PLOVENT_BOOTSTRAP__", page.head);
	return listeners;
}

/** A client with what it reported: through its flags' `reportShown`, where it has them, else captured. */
function clientWith(flags = true) {
	const shown: Array<{ key: string; record: FlagRecord; properties: Record<string, unknown> }> = [];
	const captured: Array<{ event: string; properties: Record<string, unknown> | undefined }> = [];
	const extension = {
		reportShown: (key: string, record: FlagRecord, properties: Record<string, unknown> = {}) => {
			shown.push({ key, record, properties });
			return true;
		},
	};
	const client = {
		capture: (event: string, properties?: Record<string, unknown>) => {
			captured.push({ event, properties });
		},
		getExtension: (name: string) => (flags && name === "featureFlags" ? extension : undefined),
	} as unknown as ExposureClient;
	return { client, shown, captured, reported: () => [...shown, ...captured] };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("exposeVariant", () => {
	beforeEach(() => {
		forgetExposures();
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("reports through the browser's flags, which count it with their own reads, naming the feed, once a page", async () => {
		onPage();
		const { client, shown, captured } = clientWith();
		exposeVariant("hero-test", experiment, { client, feedVersion: "local-abc" });
		exposeVariant("hero-test", experiment, { client, feedVersion: "local-abc" });
		await settle();
		expect(shown).toEqual([
			{
				key: "hero-test",
				record: experiment,
				properties: {
					$feature_flag_bootstrapped_response: { headline: "Ship faster" },
					$used_bootstrap_value: true,
					$feature_flag_feed_version: "local-abc",
				},
			},
		]);
		expect(captured).toEqual([]);
		// Another feed's decision of the same variant is the browser's flags' to count or not.
		exposeVariant("hero-test", experiment, { client, feedVersion: "local-def" });
		await settle();
		expect(shown.map((one) => one.properties.$feature_flag_feed_version)).toEqual([
			"local-abc",
			"local-def",
		]);
	});

	it("reports as the snapshot has it, once a page, through a client with no flags", async () => {
		onPage();
		const { client, captured } = clientWith(false);
		exposeVariant("hero-test", experiment, { client, feedVersion: "local-abc" });
		exposeVariant("hero-test", experiment, { client, feedVersion: "local-abc" });
		await settle();
		expect(captured).toEqual([
			{
				event: "$feature_flag_called",
				properties: {
					...(await calledProperties("hero-test", experiment)),
					$feature_flag_feed_version: "local-abc",
				},
			},
		]);
	});

	it("waits for a prerendered page to be shown", async () => {
		const listeners = onPage({ prerendering: true });
		const { client, shown } = clientWith();
		exposeVariant("hero-test", experiment, { client });
		await settle();
		expect(shown).toEqual([]);
		listeners.get("prerenderingchange")?.();
		await settle();
		expect(shown).toHaveLength(1);
	});

	it("reports nothing for a bot shown the control, an automated browser, or a preview", async () => {
		const bot: FlagRecord = { ...experiment, reason: { code: "bot_control", condition_index: 0 } };
		const previewed: FlagRecord = {
			...experiment,
			reason: { code: "preview", condition_index: null },
		};
		// A page a preview link opened: its head shows the preview's flags.
		const previewHead: FlagsBootstrap = { ...snapshot, preview: { "other-test": previewed } };
		const cases: Array<[string, Parameters<typeof onPage>[0], FlagRecord, boolean]> = [
			["a bot", {}, bot, false],
			["an automated browser", { webdriver: true }, experiment, false],
			["a preview link", { search: "?__plovent_preview=token" }, experiment, false],
			["a preview said so", {}, experiment, true],
			["a preview's flag", {}, previewed, false],
			["a preview's page", { head: previewHead }, experiment, false],
		];
		for (const [what, page, record, preview] of cases) {
			forgetExposures();
			onPage(page);
			const { client, reported } = clientWith();
			exposeVariant("hero-test", record, { client, preview });
			await settle();
			expect(reported(), what).toEqual([]);
			vi.unstubAllGlobals();
		}
	});

	it("reports nothing on a server, or for a flag with no value", async () => {
		const { client, reported } = clientWith();
		exposeVariant("hero-test", experiment, { client });
		onPage();
		exposeVariant("broken", { key: "broken", value: null }, { client });
		await settle();
		expect(reported()).toEqual([]);
	});

	it("tries again on a later mount where the page had no client to report with", async () => {
		onPage();
		exposeVariant("hero-test", experiment, {});
		await settle();
		const { client, shown } = clientWith();
		exposeVariant("hero-test", experiment, { client });
		await settle();
		expect(shown).toHaveLength(1);
	});
});

describe("a page's view, and what its exposures report", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	/** The view a page showing `hero-test`'s `bold` and `pricing`'s control is rendered from. */
	const view: PloventView = {
		experiments: {
			"hero-test": { variant: "bold", value: { headline: "Ship faster" } },
			pricing: { variant: "control", value: "control" },
		},
	};
	const control: FlagRecord = {
		key: "pricing",
		value: "control",
		reason: { code: "experiment_split", condition_index: 0 },
		metadata: { id: 8, version: 1, config_version: 2, experiment_id: 42, variant_key: "control" },
	};
	const missed: FlagRecord = {
		key: "pricing",
		value: null,
		reason: { code: "rollout_miss", condition_index: 0 },
		metadata: { id: 8, version: 1, config_version: 2, experiment_id: 42 },
	};

	it("renders the variants it shows, and nothing of the visitor's", () => {
		expect(variantOf(view, "hero-test")).toEqual({
			variant: "bold",
			payload: { headline: "Ship faster" },
		});
		expect(variantOf(view, "pricing").variant).toBe("control");
		expect(getVariant({ context: { plovent: view } }, "hero-test").variant).toBe("bold");
		// A flag that is no experiment's is none of the view's, unless asked for.
		expect(variantOf(view, "cta-copy").variant).toBeUndefined();
		expect(
			variantOf({ ...view, flags: { "cta-copy": { value: "Start free" } } }, "cta-copy").variant,
		).toBe("Start free");
	});

	it("is made from a snapshot as the experiments that split the visitor, without who they are", () => {
		const made = viewOf(snapshot);
		expect(made).toEqual({
			experiments: { "hero-test": { variant: "bold", value: { headline: "Ship faster" } } },
		});
		expect(JSON.stringify(made)).not.toContain("visitor-1");
		expect(viewOf(null)).toBeUndefined();
	});

	it("reports the visitor's own decision, their head's, where it decided the variant shown, with its feed", () => {
		onPage({
			head: {
				distinctId: "visitor-2",
				feedVersion: "local-abc",
				response: {
					flags: { "hero-test": experiment, pricing: control },
					errorsWhileComputingFlags: false,
				},
			},
		});
		expect(exposureOf(view, "hero-test")).toEqual({ record: experiment, feedVersion: "local-abc" });
		expect(exposureOf(view, "pricing")).toEqual({ record: control, feedVersion: "local-abc" });
		expect(exposureOf(view, "cta-copy")).toBeUndefined();
	});

	it("reports nothing for a visitor shown the control's page who is in no arm, or whose head says another", () => {
		onPage({
			head: {
				distinctId: "visitor-3",
				response: {
					flags: {
						"hero-test": {
							...experiment,
							metadata: { ...(experiment.metadata as FlagMetadata), variant_key: "calm" },
						},
						pricing: missed,
					},
					errorsWhileComputingFlags: false,
				},
			},
		});
		expect(exposureOf(view, "pricing")).toBeUndefined();
		expect(exposureOf(view, "hero-test")).toBeUndefined();
	});

	it("reports nothing on a server, where there is no head", () => {
		expect(exposureOf(view, "hero-test")).toBeUndefined();
	});

	it("reports a snapshot's own record, and a view made in the browser its own snapshot's", () => {
		expect(exposureOf({ ...snapshot, feedVersion: "local-xyz" }, "hero-test")).toEqual({
			record: experiment,
			feedVersion: "local-xyz",
		});
		onPage({ head: { distinctId: "someone-else" } });
		expect(
			exposureOf({ experiments: viewOf(snapshot)?.experiments ?? {}, own: snapshot }, "hero-test"),
		).toEqual({
			record: experiment,
		});
	});
});

describe("recordOf", () => {
	it("keeps a record's reason and metadata", () => {
		expect(recordOf(snapshot, "hero-test")).toBe(experiment);
	});
});
