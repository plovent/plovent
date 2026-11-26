/**
 * `Astro.locals.plovent`: the page's view and an experiment's variant in it,
 * and the visitor's own snapshot, for a page rendered on demand, each had
 * once and only when the page asks, a variant or a slot never reading the snapshot;
 * none for a prerendered page, built for no one.
 */

import type { APIContext, MiddlewareNext } from "astro";
import { prerenderVariants, setPrerenderSlots } from "@plovent/vite/slots";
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

/** A slot's schema, by hand: Standard Schema, and its JSON Schema. */
const titleSchema = {
	"~standard": {
		version: 1 as const,
		vendor: "test",
		validate: (value: unknown) =>
			typeof (value as { title?: unknown }).title === "string"
				? { value: value as { title: string } }
				: { issues: [{ message: "a title" }] },
		jsonSchema: {
			input: () => ({ type: "object", properties: { title: { type: "string" } } }),
			output: () => ({ type: "object", properties: { title: { type: "string" } } }),
		},
	},
};
const { defineSlot, schemaHashOf, hashOf } = await import("./slots.ts");
const heading = defineSlot({ key: "heading", version: 1, schema: titleSchema });
const headingVariant = {
	slot: "heading",
	v: 1,
	schema: schemaHashOf(heading),
	props: { title: "Measured" },
};

/** The page's view, as `@plovent/worker` gives it: the experiments shown, nothing of the visitor's. */
const view = {
	experiments: {
		"hero-test": { variant: "bold", value: { headline: "Ship faster" } },
		"heading-test": { variant: "short", value: headingVariant },
	},
};

const asked: Request[] = [];
const viewed: Request[] = [];
const handled: Request[] = [];

vi.mock("virtual:plovent/server", () => ({
	default: { projectToken: "phc_test", host: "https://plovent.example.com" },
	prerenderSlots: {
		heading: [{ flag: "heading-test", variant: "plain", value: { slot: "heading" } }],
	},
	slotData: async () => null,
}));
vi.mock("@plovent/vite/snapshot", () => ({
	pageSnapshot: (_page: unknown, request: Request) => {
		let had: Promise<unknown> | undefined;
		let seen: Promise<unknown> | undefined;
		return {
			view: () => {
				if (!seen) {
					viewed.push(request);
					seen = Promise.resolve(view);
				}
				return seen;
			},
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
	readSlotManifest: (value: unknown) => value ?? undefined,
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
	const response = await onRequest(
		{ request, locals, isPrerendered } as unknown as APIContext,
		next,
	);
	// Read to its end, as Astro reads a page it renders.
	if (response instanceof Response) await response.text();
	return { request, read };
}

describe("Astro.locals.plovent", () => {
	beforeEach(() => {
		asked.length = 0;
		viewed.length = 0;
		handled.length = 0;
	});

	it("gives an experiment's variant and payload from the page's view, had once, never reading the visitor's snapshot", async () => {
		const { request, read } = await render(false, async (plovent) => [
			await plovent.variant("hero-test"),
			await plovent.variant("missing"),
			await plovent.view(),
		]);
		expect(read).toEqual([
			{ variant: "bold", payload: { headline: "Ship faster" } },
			{ variant: undefined, payload: undefined },
			view,
		]);
		expect(viewed).toEqual([request]);
		// The page may be kept for the next visitor shown its variants.
		expect(asked).toEqual([]);
		expect(handled).toEqual([request]);
	});

	it("gives a slot's props from the view, a variant's over the code's where it fits the slot, never reading the snapshot", async () => {
		const { read } = await render(false, async (plovent) => [
			await plovent.slot(heading, { title: "Sign up" }),
			await plovent.slot(defineSlot({ key: "heading", version: 2, schema: titleSchema }), {
				title: "Sign up",
			}),
		]);
		expect(read).toEqual([
			{
				slot: "heading",
				props: { title: "Measured" },
				state: "variant",
				flag: "heading-test",
				variant: "short",
				specHash: hashOf(headingVariant),
				exposed: true,
			},
			{
				slot: "heading",
				props: { title: "Sign up" },
				state: "invalid",
				flag: "heading-test",
				variant: "short",
				reason: "it is version 1's, the slot 2's",
				exposed: false,
			},
		]);
		expect(asked).toEqual([]);
	});

	it("gives the visitor's own snapshot where the page asks for it", async () => {
		const { request, read } = await render(false, async (plovent) => plovent.snapshot());
		expect(read).toEqual(snapshot);
		expect(asked).toEqual([request]);
	});

	it("asks nothing for a page that reads no flag", async () => {
		await render(false, async () => undefined);
		expect([...asked, ...viewed]).toEqual([]);
	});

	it("has no view or snapshot on a prerendered page, whose flags give no variant", async () => {
		const { read } = await render(true, async (plovent) => [
			await plovent.variant("hero-test"),
			await plovent.view(),
			await plovent.snapshot(),
			// Built with each slot's live variants beside the page, for the build to take out (API.md §5.52).
			prerenderVariants("heading"),
		]);
		expect(read).toEqual([
			{ variant: undefined, payload: undefined },
			null,
			null,
			[{ flag: "heading-test", variant: "plain", value: { slot: "heading" } }],
		]);
		expect([...asked, ...viewed, ...handled]).toEqual([]);
	});

	it("clears the slot variants once the prerendered page is read, so nothing after it renders them", async () => {
		setPrerenderSlots(undefined);
		const locals: { plovent?: Locals } = {};
		const page = (await onRequest(
			{
				request: new Request("https://site.example/landing"),
				locals,
				isPrerendered: true,
			} as unknown as APIContext,
			(async () => {
				expect(prerenderVariants("heading")).toHaveLength(1);
				return new Response("<html>page</html>");
			}) as MiddlewareNext,
		)) as Response;
		// Held while the page streams.
		expect(prerenderVariants("heading")).toHaveLength(1);
		expect(await page.text()).toBe("<html>page</html>");
		expect(prerenderVariants("heading")).toBeUndefined();
		// A render that fails lets go too.
		await expect(
			onRequest(
				{
					request: new Request("https://site.example/x"),
					locals,
					isPrerendered: true,
				} as unknown as APIContext,
				(async () => {
					throw new Error("render failed");
				}) as MiddlewareNext,
			),
		).rejects.toThrow("render failed");
		expect(prerenderVariants("heading")).toBeUndefined();
	});

	it("renders no slot variant beside a page rendered on demand", async () => {
		setPrerenderSlots(undefined);
		await render(false, async (plovent) => [await plovent.view()]);
		expect(prerenderVariants("heading")).toBeUndefined();
	});
});
