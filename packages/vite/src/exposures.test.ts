/**
 * A variant the site's server rendered, handed to the browser: its exposure,
 * reported where the page is shown (`exposeVariant`, as `<Experiment>`,
 * slots and Astro's `<Exposure>` report it), reaches the site's exposure
 * destinations (`@plovent/browser/exposures`) as a variant read in the
 * browser does, once a visitor and variant; with or without the browser's
 * flags, through the real client.
 */

import { analytics } from "@plovent/browser/analytics";
import { createPostHog } from "@plovent/browser/core";
import { exposures } from "@plovent/browser/exposures";
import { type FlagRecord, flags } from "@plovent/browser/flags";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exposeVariant, forgetExposures } from "./variants.ts";

vi.mock("virtual:plovent/client", () => ({ plovent: undefined }));

const record: FlagRecord = {
	key: "hero-test",
	value: { headline: "Ship faster" },
	reason: { code: "experiment_split", condition_index: 0 },
	metadata: {
		id: 7,
		version: 3,
		config_version: 2,
		has_experiment: true,
		rule_type: "experiment",
		experiment_id: 41,
		variant_key: "bold",
	},
};

const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function client(withFlags: boolean, onExposure: () => void) {
	return createPostHog({
		projectToken: "phc_handoff",
		apiHost: "https://ingest.example.com",
		fetch: async () => Response.json({}),
		capturePageview: false,
		storage: false,
		extensions: [
			analytics({ flushAt: 100, flushInterval: 0 }),
			...(withFlags ? [flags({ featureFlagEvaluation: false })] : []),
			exposures({ onExposure }),
		],
	});
}

beforeEach(() => {
	// A page, shown: what `exposeVariant` reports in.
	vi.stubGlobal("document", { prerendering: false, addEventListener: () => {} });
	vi.stubGlobal("navigator", { webdriver: false, userAgent: "Mozilla/5.0 Chrome/141.0.0.0" });
	vi.stubGlobal("location", { search: "" });
});
afterEach(() => {
	forgetExposures();
	vi.unstubAllGlobals();
});

describe("a server-rendered variant's exposure", () => {
	for (const withFlags of [true, false]) {
		it(`reaches the site's destinations ${withFlags ? "through the browser's flags" : "from a client without flags"}, once a visitor and variant`, async () => {
			const heard = vi.fn();
			const posthog = await client(withFlags, heard);
			exposeVariant("hero-test", record, {
				client: posthog,
				feedVersion: "local-abc",
				slot: "hero",
			});
			await settle();
			// Another page's render of the same variant, with another feed: the same exposure, heard once.
			forgetExposures();
			exposeVariant("hero-test", record, { client: posthog, feedVersion: "local-def" });
			await settle();
			expect(heard.mock.calls).toEqual([
				[
					"hero-test",
					"bold",
					{
						experiment: "hero-test",
						variant: "bold",
						experimentId: 41,
						slot: "hero",
						cookieless: false,
					},
				],
			]);
			await posthog.shutdown(0);
		});
	}
});
