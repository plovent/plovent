/**
 * `Astro.locals.plovent`: the request's snapshot and a flag's variant in it,
 * for a page rendered on demand, had once and only when the page asks; none
 * for a prerendered page, built for no one.
 */

import type { APIContext, MiddlewareNext } from "astro";
import { beforeEach, describe, expect, it, vi } from "vitest";

const snapshot = {
	distinctId: "visitor-1",
	response: {
		flags: {
			"hero-test": {
				key: "hero-test",
				value: { headline: "Ship faster" },
				metadata: { id: 1, version: 1, config_version: 2 as const, variant_key: "bold" },
			},
		},
		errorsWhileComputingFlags: false,
	},
};

const asked: Request[] = [];
const handled: Request[] = [];

vi.mock("virtual:plovent/server", () => ({
	default: { projectToken: "phc_test", host: "https://plovent.example.com" },
}));
vi.mock("@plovent/vite/snapshot", () => ({
	pageSnapshot: (_page: unknown, request: Request) => {
		let had: Promise<unknown> | undefined;
		return {
			snapshot: () => {
				if (!had) {
					asked.push(request);
					had = Promise.resolve(snapshot);
				}
				return had;
			},
		};
	},
}));
vi.mock("@plovent/worker", () => ({
	handle: async (request: Request, next: () => Promise<Response>) => {
		handled.push(request);
		return next();
	},
}));

const { onRequest } = await import("./middleware.ts");
type Locals = import("./middleware.ts").PloventLocals;

/** The middleware run for a page, and what the page found in its locals. */
async function render(isPrerendered: boolean, page: (plovent: Locals) => Promise<unknown>) {
	const request = new Request("https://site.example/");
	const locals: { plovent?: Locals } = {};
	let read: unknown;
	const next = (async () => {
		read = await page(locals.plovent as Locals);
		return new Response("<html></html>");
	}) as MiddlewareNext;
	await onRequest({ request, locals, isPrerendered } as unknown as APIContext, next);
	return { request, read };
}

describe("Astro.locals.plovent", () => {
	beforeEach(() => {
		asked.length = 0;
		handled.length = 0;
	});

	it("gives a flag's variant and payload from the request's snapshot, had once", async () => {
		const { request, read } = await render(false, async (plovent) => [
			await plovent.variant("hero-test"),
			await plovent.variant("missing"),
			await plovent.snapshot(),
		]);
		expect(read).toEqual([
			{ variant: "bold", payload: { headline: "Ship faster" } },
			{ variant: undefined, payload: undefined },
			snapshot,
		]);
		expect(asked).toEqual([request]);
		expect(handled).toEqual([request]);
	});

	it("asks nothing for a page that reads no flag", async () => {
		await render(false, async () => undefined);
		expect(asked).toEqual([]);
	});

	it("has no snapshot on a prerendered page, whose flags give no variant", async () => {
		const { read } = await render(true, async (plovent) => [
			await plovent.variant("hero-test"),
			await plovent.snapshot(),
		]);
		expect(read).toEqual([{ variant: undefined, payload: undefined }, null]);
		expect([...asked, ...handled]).toEqual([]);
	});
});
