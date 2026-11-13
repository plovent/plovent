/**
 * A maker's id shown as who they are (API.md §5.51), against a stand-in of
 * `GET /v0/principals`: a token by its label, the person signed in as "You"
 * without asking, an id nobody wrote with as itself; every id on the page
 * asked in one request; and the id itself where the API could not say.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, test, vi } from "vitest";

import { Principal } from "./principal.tsx";

let root: ReturnType<typeof createRoot> | undefined;

beforeAll(() => {
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	act(() => root?.unmount());
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

async function settle() {
	for (let i = 0; i < 5; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

/** The API, as far as these ask it: the labels it knows, or a failure. */
function standIn(fails = false) {
	const sent: Array<{ path: string; project: string | null }> = [];
	const fetch = vi.fn(
		async (input: string, init: { method?: string; headers?: HeadersInit; body?: string } = {}) => {
			const path = input;
			sent.push({ path, project: new Headers(init.headers).get("x-plovent-project") });
			if (fails) return Response.json({ code: "internal" }, { status: 500 });
			const ids = (new URL(path, "https://app.test").searchParams.get("ids") ?? "").split(",");
			const known: Record<string, string> = { tok_ci: "CI deploys", "oauth:ana": "Ana Silva" };
			return Response.json({
				principals: ids.map((id) =>
					known[id] ? { id, label: known[id], known: true } : { id, label: id, known: false },
				),
			});
		},
	);
	return { fetch, sent };
}

async function render(fetch: typeof globalThis.fetch, ids: string[]) {
	vi.stubGlobal("fetch", fetch);
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	// Who the app asks as, as discovery said.
	client.setQueryData(["discovery"], { token: { id: "oauth:me", label: "Me" } });
	act(() =>
		root?.render(
			<QueryClientProvider client={client}>
				{ids.map((id) => (
					<p key={id}>
						<Principal project="shop" id={id} />
					</p>
				))}
			</QueryClientProvider>,
		),
	);
	await settle();
	return [...host.querySelectorAll("p")];
}

test("names each maker, the signed-in person as You, in one request for the page", async () => {
	const { fetch, sent } = standIn();
	const shown = await render(fetch as never, ["tok_ci", "oauth:me", "oauth:ana", "tok_gone"]);
	expect(shown.map((one) => one.textContent)).toEqual([
		"CI deploys",
		"You",
		"Ana Silva",
		"tok_gone",
	]);
	// A name says which credential it is when pointed at.
	expect(shown[0]?.querySelector("span")?.title).toBe("tok_ci");
	// An id nobody wrote with is set as an id.
	expect(shown[3]?.querySelector(".font-mono")?.textContent).toBe("tok_gone");
	expect(sent).toEqual([
		{
			path: `/v0/principals?ids=${encodeURIComponent("tok_ci,oauth:ana,tok_gone")}`,
			project: "shop",
		},
	]);
});

test("shows the id where the API could not say who it is", async () => {
	const { fetch } = standIn(true);
	const [shown] = await render(fetch as never, ["tok_ci"]);
	expect(shown?.textContent).toBe("tok_ci");
});
