/**
 * `ploventRequest` on a TanStack Start that no longer exports
 * `transferResponseBodyOwnership` (1.169 on, which tells a page's own
 * response by its body being read): the module still loads, and nothing is
 * told.
 */

import { describe, expect, it, vi } from "vitest";

const handled: Array<Record<string, unknown>> = [];

vi.mock("virtual:plovent/server", () => ({
	default: { projectToken: "phc_test", host: "https://plovent.example.com" },
	prerenderSlots: null,
	slotData: async () => null,
}));
// As 1.169's `@tanstack/react-start/server`: other exports, and not that one.
vi.mock("@tanstack/react-start/server", () => ({ createStartHandler: () => undefined }));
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

describe("ploventRequest, on a TanStack Start with no `transferResponseBodyOwnership`", () => {
	it("loads, serves the page, and tells Start nothing", async () => {
		const { ploventRequest } = await import("./tanstack-start.ts");
		const page = new Response("<html></html>");
		const result = await ploventRequest({
			request: new Request("https://site.example/"),
			next: async () => ({ response: page }),
		});
		expect(result.response).toBe(page);
		expect(handled).toHaveLength(1);
		expect(handled[0]).toMatchObject({ projectToken: "phc_test" });
		expect(handled[0]).not.toHaveProperty("derive");
	});
});
