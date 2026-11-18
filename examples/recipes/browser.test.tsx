// @vitest-environment jsdom
/**
 * What runs in the visitor's browser, in jsdom:
 *
 * - The React recipe (`plovent-react.tsx`, Next.js and React Router): the
 *   server's markup and the browser's hydration read the same variant from the
 *   same bootstrap, so React finds nothing to mend; an exposure is reported
 *   once the branch is shown, after hydration, and never for the control a
 *   page with no decision shows, nor for a variant with no branch.
 * - The script tag's experiment (`guides/script-tag-experiments.mdx`), its
 *   code taken from the page itself: only the tested element waits; the
 *   variant drawn by a rule on `<html>`; a second at most, then the control
 *   with nothing reported; the control at once without the script; and the
 *   exposure reported only once the experiment is on the page, a single-page
 *   site's later page too.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlagsBootstrap } from "./plovent";

const reported: string[] = [];
vi.mock("./plovent.client", () => ({
	startPlovent: vi.fn(async () => ({})),
	reportShown: vi.fn(async (_bootstrap: unknown, key: string) => {
		reported.push(key);
	}),
}));
const { Experiment, PloventProvider, useVariant } = await import("./plovent-react");

const HERE = dirname(fileURLToPath(import.meta.url));

/** A bootstrap as plovent.server.ts writes it: `hero-test` decided as `bold`. */
const BOOTSTRAP: FlagsBootstrap = {
	distinctId: "0192e1a0-5b7c-7d3e-8f50-6b7c8d9e0f1a",
	isIdentified: false,
	response: {
		errorsWhileComputingFlags: false,
		flags: {
			"hero-test": {
				key: "hero-test",
				value: "bold",
				reason: { code: "experiment_split", condition_index: 0 },
				metadata: { id: 1, version: 1, config_version: 2, experiment_id: 7, variant_key: "bold" },
			},
		},
	},
};

beforeEach(() => {
	reported.length = 0;
	document.documentElement.removeAttribute("data-hero-test");
	document.documentElement.className = "";
	document.head.innerHTML = "";
	document.body.innerHTML = "";
});

describe("the React recipe", () => {
	function Page({ bootstrap }: { bootstrap: FlagsBootstrap | undefined }) {
		return (
			<PloventProvider bootstrap={bootstrap}>
				<Read />
				<Experiment
					flag="hero-test"
					variants={{ control: <h1>Plan your week</h1>, bold: <h1>Your week, planned</h1> }}
				/>
			</PloventProvider>
		);
	}
	function Read() {
		return <p>{String(useVariant("hero-test"))}</p>;
	}

	/** Rendered as the server does, then hydrated as the browser does: what React had to mend. */
	async function hydrate(bootstrap: FlagsBootstrap | undefined) {
		const container = document.createElement("div");
		container.innerHTML = renderToString(<Page bootstrap={bootstrap} />);
		const server = container.innerHTML;
		document.body.append(container);
		const mended: unknown[] = [];
		await act(async () => {
			hydrateRoot(container, <Page bootstrap={structuredClone(bootstrap)} />, {
				onRecoverableError: (error) => mended.push(error),
			});
		});
		return { server, client: container.innerHTML, mended };
	}

	it("renders the variant on the server and hydrates it as it was, reporting it once shown", async () => {
		const { server, client, mended } = await hydrate(BOOTSTRAP);
		expect(server).toContain("Your week, planned");
		expect(server).toContain("<p>bold</p>");
		expect(client).toBe(server);
		expect(mended).toEqual([]);
		expect(reported).toEqual(["hero-test"]);
	});

	it("shows the control where the server decided nothing, and reports nothing", async () => {
		const { server, mended } = await hydrate(undefined);
		expect(server).toContain("Plan your week");
		expect(server).toContain("<p>undefined</p>");
		expect(mended).toEqual([]);
		expect(reported).toEqual([]);
	});

	it("shows the control for a variant with no branch here, and reports nothing", async () => {
		const other = structuredClone(BOOTSTRAP);
		const record = other.response?.flags["hero-test"];
		if (record?.metadata)
			Object.assign(record, { metadata: { ...record.metadata, variant_key: "calm" } });
		const { server } = await hydrate(other);
		expect(server).toContain("Plan your week");
		expect(reported).toEqual([]);
	});
});

/** The experiment's tag, as the guide shows it: its style block and its own script. */
function snippet() {
	const page = readFileSync(
		join(HERE, "../../apps/site/content/docs/guides/script-tag-experiments.mdx"),
		"utf8",
	);
	const block = /```html\n(<style>\n\t\/\* hero-test[\s\S]*?)```/u.exec(page)?.[1];
	if (!block) throw new Error("no experiment snippet in the guide");
	const style = /<style>([\s\S]*?)<\/style>/u.exec(block)?.[1] ?? "";
	const script = [...block.matchAll(/<script>([\s\S]*?)<\/script>/gu)].at(-1)?.[1] ?? "";
	return { style, script };
}

/** The script tag's client, as far as the experiment uses it, deciding `variant` when `answer` is called. */
function fakePlovent(variant: string) {
	const calls: Array<{ key: string; sendEvent: boolean }> = [];
	let answer = () => {};
	const flags = {
		onFeatureFlags: (callback: () => void) => {
			answer = callback;
		},
		getFeatureFlag: (key: string, options?: { sendEvent?: boolean }) => {
			calls.push({ key, sendEvent: options?.sendEvent !== false });
			return { key, variantKey: variant };
		},
	};
	const posthog = { getExtension: () => flags };
	const plovent = {
		FeatureFlagsExtension: "featureFlags",
		createPostHog: async () => posthog,
		consentBanner: () => {},
		errors: () => ({}),
		flags: () => ({}),
		sessionReplay: () => ({}),
		autocapture: () => ({}),
		heatmaps: () => ({}),
		deadClicks: () => ({}),
	};
	return {
		plovent,
		calls,
		answer: () => answer(),
		exposures: () => calls.filter((c) => c.sendEvent),
	};
}

describe("the script tag's experiment", () => {
	const { style, script } = snippet();
	/** Which element each of the style's rules hides now, by its class. */
	const hidden = () => {
		const out: Record<string, string> = {};
		for (const [, selector, body] of style.matchAll(/([^{}]+)\{([^}]*)\}/gu)) {
			for (const element of document.querySelectorAll(
				(selector ?? "").replace(/\/\*[\s\S]*?\*\//gu, "").trim(),
			))
				out[element.className] = (body ?? "").trim();
		}
		return out;
	};
	const page = () => {
		document.body.innerHTML =
			'<h1 class="hero-test-control">Plan your week</h1><h1 class="hero-test-bold">Your week, planned</h1>';
	};
	const run = (plovent: unknown) => {
		vi.stubGlobal("plovent", plovent);
		// oxlint-disable-next-line typescript/no-implied-eval -- the guide's own script text is what is run, as a page's inline tag runs it
		new Function(script)();
	};
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("hides the control alone until the variant is in, then draws the variant and reports it", async () => {
		page();
		const fake = fakePlovent("bold");
		run(fake.plovent);
		expect(hidden()).toEqual({
			"hero-test-control": "visibility: hidden;",
			"hero-test-bold": "display: none;",
		});
		await Promise.resolve();
		fake.answer();
		expect(document.documentElement.getAttribute("data-hero-test")).toBe("bold");
		expect(hidden()).toEqual({ "hero-test-control": "display: none;" });
		expect(fake.exposures()).toEqual([{ key: "hero-test", sendEvent: true }]);
	});

	it("shows the control after a second, reporting nothing, whatever comes later", async () => {
		vi.useFakeTimers();
		page();
		const fake = fakePlovent("bold");
		run(fake.plovent);
		vi.advanceTimersByTime(1000);
		expect(document.documentElement.getAttribute("data-hero-test")).toBe("control");
		expect(document.documentElement.classList.contains("plovent-pending")).toBe(false);
		expect(hidden()).toEqual({ "hero-test-bold": "display: none;" });
		await vi.runAllTimersAsync();
		fake.answer();
		expect(document.documentElement.getAttribute("data-hero-test")).toBe("control");
		expect(fake.calls).toEqual([]);
	});

	it("shows the control at once where the script did not load", () => {
		page();
		run(undefined);
		expect(document.documentElement.getAttribute("data-hero-test")).toBe("control");
		expect(hidden()).toEqual({ "hero-test-bold": "display: none;" });
	});

	it("reports the exposure only once the experiment is on the page the visitor is on", async () => {
		const fake = fakePlovent("bold");
		run(fake.plovent);
		await Promise.resolve();
		fake.answer();
		expect(document.documentElement.getAttribute("data-hero-test")).toBe("bold");
		expect(fake.exposures()).toEqual([]);
		// A single-page site's next page, drawn without a load.
		page();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(fake.exposures()).toEqual([{ key: "hero-test", sendEvent: true }]);
		expect(hidden()).toEqual({ "hero-test-control": "display: none;" });
	});
});
