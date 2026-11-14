/**
 * `ploventRequest` and the build's slots (B2): `handle` is given the
 * build's slot data, had once an isolate; and a request of the build's own
 * prerender, naming the build, is rendered for no one with each slot's live
 * variants beside it, never through `handle`, which a request naming
 * another build, or none, always goes through.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { PRERENDER_SLOTS, prerenderVariants } from "./slots.ts";

const handled: Array<Record<string, unknown>> = [];
const loaded = vi.hoisted(() => ({ count: 0 }));
const LIVE = { hero: [{ flag: "hero-test", variant: "bold", value: { slot: "hero" } }] };
const MANIFEST = { format: 1, slots: ["hero"], routes: { "/": ["hero"] }, pages: {}, html: [] };

vi.mock("virtual:plovent/server", () => ({
	default: { projectToken: "phc_test", host: "https://plovent.example.com", buildId: "build-1" },
	prerenderSlots: { hero: [{ flag: "hero-test", variant: "bold", value: { slot: "hero" } }] },
	slotData: async () => {
		loaded.count++;
		return { format: 1, slots: ["hero"], routes: { "/": ["hero"] }, pages: {}, html: [] };
	},
}));
vi.mock("@tanstack/react-start/server", () => ({}));
vi.mock("./snapshot.ts", () => ({ pageSnapshot: () => ({ snapshot: async () => undefined }) }));
vi.mock("@plovent/worker", () => ({
	readSlotManifest: (value: unknown) => value ?? undefined,
	handle: async (
		_request: Request,
		next: () => Promise<Response>,
		options: Record<string, unknown>,
	) => {
		handled.push(options);
		return next();
	},
}));

const { ploventRequest } = await import("./tanstack-start.ts");

const rendered = () => {
	const contexts: unknown[] = [];
	return {
		contexts,
		next: async (options?: { context: unknown }) => {
			contexts.push(options?.context);
			return { response: new Response("<html></html>") };
		},
	};
};

describe("ploventRequest and the build's slots", () => {
	afterEach(() => {
		handled.length = 0;
		delete (globalThis as Record<symbol, unknown>)[PRERENDER_SLOTS];
	});

	it("gives handle the build's slot data, had once", async () => {
		await ploventRequest({ request: new Request("https://site.example/"), ...rendered() });
		await ploventRequest({ request: new Request("https://site.example/pricing"), ...rendered() });
		expect(handled.map((options) => options.slots)).toEqual([MANIFEST, MANIFEST]);
		expect(loaded.count).toBe(1);
		expect(prerenderVariants("hero")).toBeUndefined();
	});

	it("renders the build's own prerender for no one, each slot's live variants beside the page", async () => {
		const page = rendered();
		await ploventRequest({
			request: new Request("https://site.example/landing", {
				headers: { "x-plovent-prerender": "build-1" },
			}),
			...page,
		});
		expect(handled).toEqual([]);
		expect(page.contexts).toEqual([undefined]);
		expect(prerenderVariants("hero")).toEqual(LIVE.hero);
	});

	it("goes through handle for a request naming another build, and renders no variant beside it", async () => {
		await ploventRequest({
			request: new Request("https://site.example/landing", {
				headers: { "x-plovent-prerender": "build-0" },
			}),
			...rendered(),
		});
		expect(handled).toHaveLength(1);
		expect(prerenderVariants("hero")).toBeUndefined();
	});
});
