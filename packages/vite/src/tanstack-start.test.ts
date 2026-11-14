/**
 * `ploventRequest` hands `@plovent/worker` the CSP nonce a middleware outside
 * it passed on in the request's context, so the bootstrap runs under a
 * policy set after it (`next({ context: { nonce } })`); and hands the render
 * the request's snapshot in its own (`serverContext.plovent`), had once and
 * only when asked.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const handled: Array<Record<string, unknown>> = [];
// A page `handle` serves from its variant cache, without calling `next`, where set.
let kept: Response | undefined;

vi.mock("virtual:plovent/server", () => ({
	default: { projectToken: "phc_test", host: "https://plovent.example.com" },
	prerenderSlots: null,
	slotData: async () => null,
}));
vi.mock("@tanstack/react-start/server", () => ({
	transferResponseBodyOwnership: (_source: Response, derived: Response) => derived,
}));
const snapshots: Request[] = [];
vi.mock("./snapshot.ts", () => ({
	pageSnapshot: (_page: unknown, request: Request) => {
		let had: Promise<unknown> | undefined;
		return {
			snapshot: () => {
				if (!had) {
					snapshots.push(request);
					had = Promise.resolve({ distinctId: "visitor-1" });
				}
				return had;
			},
		};
	},
}));
vi.mock("@plovent/worker", () => ({
	readSlotManifest: (value: unknown) => value ?? undefined,
	handle: async (
		_request: Request,
		next: () => Promise<Response>,
		options: Record<string, unknown>,
	) => {
		handled.push(options);
		return kept ?? next();
	},
}));

const { ploventRequest } = await import("./tanstack-start.ts");

const request = new Request("https://site.example/");
const next = async () => ({ response: new Response("<html></html>") });

describe("ploventRequest", () => {
	beforeEach(() => {
		handled.length = 0;
		snapshots.length = 0;
		kept = undefined;
	});

	it("gives Start a result of its own shape for a page served from the variant cache, rendering nothing", async () => {
		kept = new Response("<html>kept</html>");
		const rendered: unknown[] = [];
		const outer = { nonce: "abc-123" };
		const result = await ploventRequest({
			request,
			pathname: "/",
			context: outer,
			next: async (options) => {
				rendered.push(options);
				return { request, pathname: "/", context: {}, response: new Response("<html></html>") };
			},
		});
		expect(rendered).toEqual([]);
		expect(result.response).toBe(kept);
		expect(result.request).toBe(request);
		expect(result.pathname).toBe("/");
		expect(result.context).toBe(outer);
		// Without a path given, the request's own.
		const bare = await ploventRequest({
			request: new Request("https://site.example/pricing?plan=pro"),
			next: async () => ({ request, pathname: "/", context: {}, response: new Response("") }),
		});
		expect(bare).toMatchObject({ pathname: "/pricing", context: {}, response: kept });
	});

	it("puts the request's snapshot in the render's context, had once and only when asked", async () => {
		const given: unknown[] = [];
		const render = async (options?: { context: unknown }) => {
			given.push(options?.context);
			return { response: new Response("<html></html>") };
		};
		await ploventRequest({ request, next: render });
		const context = given[0] as { plovent: { snapshot(): Promise<unknown> } };
		expect(snapshots).toEqual([]);
		const [first, second] = await Promise.all([
			context.plovent.snapshot(),
			context.plovent.snapshot(),
		]);
		expect(first).toEqual({ distinctId: "visitor-1" });
		expect(second).toBe(first);
		expect(snapshots).toEqual([request]);
	});

	it("passes on the nonce in its context", async () => {
		await ploventRequest({ request, next, context: { nonce: "abc-123" } });
		expect(handled[0]).toMatchObject({ projectToken: "phc_test", nonce: "abc-123" });
	});

	it("tells a TanStack Start that asks to be told which response is the page's own", async () => {
		await ploventRequest({ request, next });
		const derive = handled[0]?.derive as (source: Response, derived: Response) => Response;
		const derived = new Response("<html><head></head></html>");
		expect(derive(new Response("<html></html>"), derived)).toBe(derived);
	});

	it("passes none where the context has none, or not a string", async () => {
		await ploventRequest({ request, next });
		await ploventRequest({ request, next, context: { nonce: 7 } });
		expect(handled.map((options) => options.nonce)).toEqual([undefined, undefined]);
	});
});
