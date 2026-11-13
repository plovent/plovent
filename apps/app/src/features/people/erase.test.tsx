/**
 * Erasing a person from their page, against a stand-in of the auth
 * Worker's `/v0/persons/erase`: sent only once `erase` is typed, by a
 * distinct id of theirs, and what the API did said after.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, test, vi } from "vitest";

import { Erase } from "./erase.tsx";

const PERSON = {
	id: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b",
	distinct_ids: ["anon-7f3", "ada@example.com"],
	properties: { email: "ada@example.com" },
	created_at: "2026-11-01T09:00:00Z",
	is_identified: true,
	last_seen_at: "2026-11-09T09:00:00Z",
};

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

const button = (host: HTMLElement, text: string) => {
	const found = [...host.querySelectorAll("button")].find(
		(one) => one.textContent?.trim() === text,
	);
	if (!found) throw new Error(`no button "${text}" in: ${host.textContent}`);
	return found;
};

async function click(element: HTMLElement) {
	await act(async () => element.click());
	await settle();
}

function type(input: HTMLInputElement, value: string) {
	// oxlint-disable-next-line typescript/unbound-method -- the DOM's own setter, called on the input below
	const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	act(() => {
		set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

test("erases a person only once confirmed, by a distinct id of theirs, and says what it did", async () => {
	const sent: { method: string; path: string; project: string | null; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async (
				input: string,
				init: { method?: string; headers?: HeadersInit; body?: string } = {},
			) => {
				sent.push({
					method: init.method ?? "GET",
					path: input,
					project: new Headers(init.headers).get("x-plovent-project"),
					body: init.body ? JSON.parse(init.body) : null,
				});
				return Response.json({
					erased: { person_id: PERSON.id, distinct_ids: PERSON.distinct_ids, objects: 2 },
					hidden: { events: { rows: 27, partitions: 2, delete_files: 2 } },
					recordings: { blocks_deleted: 112 },
					note: "another location may read this person from its cache for up to 5 minutes",
					external: [],
				});
			},
		),
	);
	const back = vi.fn();
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	act(() =>
		root?.render(
			<QueryClientProvider client={new QueryClient()}>
				<Erase project="shop" person={PERSON} name="ada@example.com" onBack={back} />
			</QueryClientProvider>,
		),
	);
	expect(host.textContent).toContain("It can't be undone.");

	// Kept where it isn't confirmed; not sent until `erase` is typed.
	await click(button(host, "Erase this person"));
	await click(button(host, "Keep them"));
	await click(button(host, "Erase this person"));
	const erase = button(host, "Erase ada@example.com");
	expect(erase.disabled).toBe(true);
	type(host.querySelector("input") as HTMLInputElement, "eras");
	expect(button(host, "Erase ada@example.com").disabled).toBe(true);
	type(host.querySelector("input") as HTMLInputElement, "Erase");
	expect(sent).toEqual([]);
	await click(button(host, "Erase ada@example.com"));

	expect(sent).toEqual([
		{
			method: "POST",
			path: "/v0/persons/erase",
			project: "shop",
			body: { distinct_id: "anon-7f3" },
		},
	]);
	expect(host.textContent).toContain(
		"2 distinct ids erased, 27 events hidden, 112 recording blocks deleted.",
	);
	expect(host.textContent).toContain("for up to 5 minutes");
	await click(button(host, "Back to People"));
	expect(back).toHaveBeenCalledOnce();
});
