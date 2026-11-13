/**
 * The app's lists read whole: the project's experiments a page at a time
 * while the API says there are more, so none past its first page is missing.
 */

import { afterEach, expect, test, vi } from "vitest";

import { listExperiments } from "./api.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

/** An API of `total` experiments, a hundred a page, as `GET /v0/experiments` pages them. */
function standIn(total: number) {
	const asked: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string) => {
			asked.push(input);
			const params = new URL(input, "https://app.test").searchParams;
			const offset = Number(params.get("offset") ?? 0);
			const ids = Array.from({ length: total }, (_, i) => i + 1).slice(offset, offset + 100);
			return Response.json({
				experiments: ids.map((id) => ({ id, archived: params.get("archived") === "true" })),
				has_more: offset + 100 < total,
			});
		}),
	);
	return asked;
}

test("reads every experiment, a page at a time while there are more", async () => {
	const asked = standIn(230);
	const listed = await listExperiments("shop");
	expect(listed.map((one) => one.id)).toEqual(Array.from({ length: 230 }, (_, i) => i + 1));
	expect(asked).toEqual([
		"/v0/experiments",
		"/v0/experiments?offset=100",
		"/v0/experiments?offset=200",
	]);
});

test("asks once where the first page is all of them, and of the archived where asked", async () => {
	const asked = standIn(3);
	expect(await listExperiments("shop")).toHaveLength(3);
	expect(await listExperiments("shop", undefined, true)).toEqual([
		{ id: 1, archived: true },
		{ id: 2, archived: true },
		{ id: 3, archived: true },
	]);
	expect(asked).toEqual(["/v0/experiments", "/v0/experiments?archived=true"]);
});
