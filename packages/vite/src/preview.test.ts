/**
 * A preview link's page (API.md §5.46): the variant it shows read first,
 * over the visitor's own, so the server renders and the browser hydrates the
 * same; and no exposure reported for it, nor for anything on a page whose
 * head says it is a preview, kept by its cookie with no query to read.
 */

import type { FlagRecord, FlagsBootstrap } from "@plovent/browser/flags";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ExposureClient,
	exposeVariant,
	forgetExposures,
	recordOf,
	variantOf,
} from "./variants.ts";

vi.mock("virtual:plovent/client", () => ({ plovent: undefined }));

const own: FlagRecord = {
	key: "hero",
	value: "control-value",
	reason: { code: "experiment_split", condition_index: 0, description: "Rule 1 split" },
	metadata: { id: 1, version: 1, config_version: 2, experiment_id: 7, variant_key: "control" },
};

const previewed: FlagRecord = {
	key: "hero",
	value: "bold-value",
	reason: { code: "preview", condition_index: 0, description: "Shown by a preview link" },
	metadata: { id: 1, version: 1, config_version: 2, experiment_id: 7, variant_key: "bold" },
};

const other: FlagRecord = {
	...own,
	key: "banner",
	value: "wide",
	metadata: { id: 2, version: 1, config_version: 2, experiment_id: 8, variant_key: "wide" },
};

const snapshot: FlagsBootstrap = {
	distinctId: "visitor-1",
	response: { flags: { hero: own, banner: other }, errorsWhileComputingFlags: false },
	preview: { hero: previewed },
};

/** A page in a browser, its head's snapshot as given, and a client that captures what it is told. */
function page(head?: FlagsBootstrap) {
	vi.stubGlobal("document", { prerendering: false, addEventListener: () => {} });
	vi.stubGlobal("navigator", { webdriver: false });
	vi.stubGlobal("location", { search: "" });
	if (head) vi.stubGlobal("__PLOVENT_BOOTSTRAP__", head);
	const captured: string[] = [];
	const client = {
		capture: (event: string) => {
			captured.push(event);
		},
		getExtension: () => undefined,
	} as unknown as ExposureClient;
	return { client, captured };
}

afterEach(() => {
	vi.unstubAllGlobals();
	forgetExposures();
});

describe("a preview link's variant", () => {
	it("is read over the visitor's own, the rest as they are", () => {
		expect(recordOf(snapshot, "hero")).toBe(previewed);
		expect(variantOf(snapshot, "hero").variant).toBe("bold");
		expect(variantOf(snapshot, "banner").variant).toBe("wide");
		const { preview: _preview, ...theirs } = snapshot;
		expect(variantOf(theirs, "hero").variant).toBe("control");
	});

	it("is never reported, nor is anything on a page whose head is a preview's", async () => {
		const shown = page(snapshot);
		exposeVariant("hero", previewed, { client: shown.client });
		exposeVariant("banner", other, { client: shown.client });
		// Long enough for a report to be had, as the one below is.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(shown.captured).toEqual([]);
		// A preview's record is no exposure on any page.
		vi.unstubAllGlobals();
		forgetExposures();
		const plain = page();
		exposeVariant("hero", previewed, { client: plain.client });
		// Where no preview is shown, a variant is reported as ever.
		exposeVariant("banner", other, { client: plain.client });
		await vi.waitFor(() => expect(plain.captured).toEqual(["$feature_flag_called"]));
	});
});
