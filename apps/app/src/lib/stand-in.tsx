/**
 * The whole app, for a test: its routes in a router at a path, over a
 * stand-in of the deployment's API, which answers discovery as one project's
 * and each other call as the test says, keeping every call it was sent.
 */

import { APP_CHANGES } from "@plovent/api/app-calls";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";

import { routeTree } from "../routeTree.gen.ts";

export interface Sent {
	method: string;
	/** Its path and query, under `/v0`. */
	path: string;
	project: string | null;
	body: unknown;
}

/** An answer to a call, or undefined for a 404. */
export type Answer = (sent: Sent) => Response | undefined | Promise<Response | undefined>;

const DISCOVERY = {
	project: { id: "shop", name: "Shop" },
	projects: [{ id: "shop", name: "Shop", token: "phc_shop" }],
	// Who's asking, as discovery always says: a maker's id that's theirs reads "You".
	token: { id: "oauth:me" },
};

/**
 * A change with a field the auth Worker lets the app send nowhere, refused as
 * it refuses it (`apps/auth/src/changes.ts`): a field the API takes and the
 * app's calls (`@plovent/api/app-calls`) do not name fails here too.
 */
function refusal({ method, path, body }: Sent) {
	const route = path.replace(/\?.*$/, "");
	const change = APP_CHANGES.find((one) => one.method === method && one.path.test(route));
	const others = Object.keys(change && body ? body : {}).filter(
		(key) => !change?.fields.includes(key as never),
	);
	if (others.length === 0) return null;
	return Response.json(
		{
			type: "invalid_request",
			code: "invalid_value",
			detail: `The app does not change ${others.join(", ")} here`,
		},
		{ status: 400 },
	);
}

/** Lets the stand-in answer and React render what it said. */
export async function settle(times = 8) {
	for (let i = 0; i < times; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

/** Settles until `ready` holds, as a test under load may need more turns than settle's. */
export async function until(ready: () => boolean, turns = 100) {
	for (let i = 0; i < turns && !ready(); i++) await settle(1);
}

export async function renderApp(
	path: string,
	answer: Answer,
	/** What discovery answers, where a test has more to say than one project. */
	discovery: unknown = DISCOVERY,
) {
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	const sent: Sent[] = [];
	// jsdom has no media queries: the frame follows a light system.
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: false,
		media: query,
		addEventListener: () => {},
		removeEventListener: () => {},
	}));
	// Nor does it animate: a dialog waits on no animation to open or close.
	if (!("getAnimations" in Element.prototype)) {
		Reflect.set(Element.prototype, "getAnimations", () => []);
	}
	// Nor does it lay anything out: what watches a size hears nothing.
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async (
				input: string,
				init: { method?: string; headers?: HeadersInit; body?: string } = {},
			) => {
				const url = input;
				const one: Sent = {
					method: init.method ?? "GET",
					path: url.replace(/^\/v0/, ""),
					project: new Headers(init.headers).get("x-plovent-project"),
					body: init.body ? JSON.parse(init.body) : null,
				};
				// Discovery always says what the deployment has: nothing, unless the test says.
				if (one.path === "" || one.path.startsWith("?")) {
					return Response.json({ features: {}, ...(discovery as object) });
				}
				sent.push(one);
				const refused = refusal(one);
				if (refused) return refused;
				return (
					(await answer(one)) ??
					Response.json(
						{ type: "invalid_request", code: "not_found", detail: "Not here" },
						{ status: 404 },
					)
				);
			},
		),
	);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [path] }),
		context: { queryClient },
	});
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	act(() =>
		root.render(
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>,
		),
	);
	await settle();
	return {
		host,
		sent,
		router,
		unmount: () => {
			act(() => root.unmount());
			host.remove();
		},
	};
}

/** The button of these words, wherever it is on the page, a dialog's included. */
export function button(text: string) {
	const found = [...document.body.querySelectorAll("button")].find(
		(one) => one.textContent?.trim() === text || one.getAttribute("aria-label") === text,
	);
	if (!found) throw new Error(`no button "${text}" in: ${document.body.textContent}`);
	return found;
}

export async function click(element: HTMLElement) {
	await act(async () => element.click());
	await settle();
}

/** Types into a field as a person does, so React hears it. */
export function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
	const prototype =
		field instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	act(() => {
		Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
