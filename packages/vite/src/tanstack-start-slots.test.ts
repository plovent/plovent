/**
 * `ploventRequest` and the build's slots (API.md §5.52): `handle` is given the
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
		const served = await ploventRequest({
			request: new Request("https://site.example/landing", {
				headers: { "x-plovent-prerender": "build-1" },
			}),
			...page,
		});
		expect(handled).toEqual([]);
		expect(page.contexts).toEqual([undefined]);
		expect(prerenderVariants("hero")).toEqual(LIVE.hero);
		// Cleared once the page is read: no request after it is rendered with them.
		expect(await served.response.text()).toBe("<html></html>");
		expect(prerenderVariants("hero")).toBeUndefined();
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

	it("holds the live variants while a prerendered page streams, each of the build's requests at once, and clears them once the last is read", async () => {
		/** A page whose body is written as the test says, as a stream a render goes on into. */
		const streamed = () => {
			let write!: ReadableStreamDefaultController<Uint8Array>;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					write = controller;
				},
			});
			// Set as the stream is made: `start` runs at once.
			return { controller: write, next: async () => ({ response: new Response(body) }) };
		};
		const prerender = (page: ReturnType<typeof streamed>) =>
			ploventRequest({
				request: new Request("https://site.example/landing", {
					headers: { "x-plovent-prerender": "build-1" },
				}),
				next: page.next,
			});
		const first = streamed();
		const second = streamed();
		const one = await prerender(first);
		const two = await prerender(second);
		const reading = [one.response.text(), two.response.text()];
		// Rendering after `next` answered: a slot deep in the page reads them as it streams.
		expect(prerenderVariants("hero")).toEqual(LIVE.hero);
		first.controller.enqueue(new TextEncoder().encode("<html>one</html>"));
		first.controller.close();
		expect(await reading[0]).toBe("<html>one</html>");
		// The other page still rendering: still held.
		expect(prerenderVariants("hero")).toEqual(LIVE.hero);
		second.controller.close();
		await reading[1];
		expect(prerenderVariants("hero")).toBeUndefined();
		// A render that fails lets go too.
		await expect(
			ploventRequest({
				request: new Request("https://site.example/landing", {
					headers: { "x-plovent-prerender": "build-1" },
				}),
				next: async () => {
					throw new Error("render failed");
				},
			}),
		).rejects.toThrow("render failed");
		expect(prerenderVariants("hero")).toBeUndefined();
		// Nor is any request after them rendered with them.
		await ploventRequest({ request: new Request("https://site.example/"), ...rendered() });
		expect(prerenderVariants("hero")).toBeUndefined();
	});
});
