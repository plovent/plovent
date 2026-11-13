/**
 * The Install screen's proxy secrets, against a stand-in of the auth
 * Worker's `/v0/tokens`: listed, issued with a label and shown once, and
 * revoked only once confirmed in place; and, for a person who may not
 * manage them (403), how to issue one with the API instead.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, test, vi } from "vitest";

import { ProxySecrets } from "./proxy-secrets.tsx";

interface Sent {
	method: string;
	path: string;
	project: string | null;
	body: unknown;
}

const secret = (id: string, label: string, last_used_at: string | null = null) => ({
	id,
	label,
	scopes: ["capture:proxy"],
	mask: `prx_…${id.slice(-4)}`,
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:u1",
	last_used_at,
	expires_at: null,
	projects: ["shop"],
	template: "proxy",
	limited: true,
});

/** The auth Worker's `/v0/tokens`, as far as the screen asks it: its secrets, kept between calls. */
function standIn(status = 200) {
	const kept = [secret("tok_00000000000000000001", "shop: nginx", "2026-11-05T08:00:00Z")];
	const sent: Sent[] = [];
	const fetch = vi.fn(
		async (input: string, init: { method?: string; headers?: HeadersInit; body?: string } = {}) => {
			const path = input;
			const method = init.method ?? "GET";
			const headers = new Headers(init.headers);
			sent.push({
				method,
				path,
				project: headers.get("x-plovent-project"),
				body: init.body ? JSON.parse(init.body) : null,
			});
			if (status !== 200)
				return Response.json({ type: "permission_denied", code: "missing_scope" }, { status });
			if (method === "GET") return Response.json({ tokens: kept });
			if (method === "POST") {
				const { label } = JSON.parse(init.body ?? "{}") as { label: string };
				const made = secret("tok_00000000000000000002", label);
				kept.push(made);
				return Response.json({ ...made, token: "prx_THE-SECRET-ITSELF" }, { status: 201 });
			}
			const id = path.split("/").at(-1);
			kept.splice(
				kept.findIndex((one) => one.id === id),
				1,
			);
			return new Response(null, { status: 204 });
		},
	);
	return { fetch, sent };
}

let root: ReturnType<typeof createRoot> | undefined;

beforeAll(() => {
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	act(() => root?.unmount());
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

/** Lets the stand-in answer and React render what it said. */
async function settle() {
	for (let i = 0; i < 5; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function render(fetch: typeof globalThis.fetch) {
	vi.stubGlobal("fetch", fetch);
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	act(() =>
		root?.render(
			<QueryClientProvider client={client}>
				<Suspense fallback={null}>
					<ProxySecrets project="shop" />
				</Suspense>
			</QueryClientProvider>,
		),
	);
	await settle();
	return host;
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

test("lists the project's proxy secrets, issues one shown once, and revokes one once confirmed", async () => {
	const { fetch, sent } = standIn();
	const host = await render(fetch as never);
	expect(host.textContent).toContain("shop: nginx");
	expect(host.textContent).toContain("prx_…0001");
	// Never expiring unless issued to, as the API's are.
	expect(host.textContent).toContain("Expires");
	expect(host.textContent).toContain("Never");
	expect(sent[0]).toMatchObject({ method: "GET", path: "/v0/tokens", project: "shop" });

	// Issued from a label alone; the secret shown once, with the list asked again.
	const label = host.querySelector("input") as HTMLInputElement;
	type(label, "shop: Vercel");
	await click(button(host, "New proxy secret"));
	expect(sent.find((one) => one.method === "POST")).toEqual({
		method: "POST",
		path: "/v0/tokens",
		project: "shop",
		body: { label: "shop: Vercel" },
	});
	expect(host.textContent).toContain("Shown once");
	expect(host.innerHTML).toContain("prx_THE-SECRET-ITSELF");
	expect(host.textContent).toContain("prx_…0002");
	await click(button(host, "Done"));
	expect(host.innerHTML).not.toContain("prx_THE-SECRET-ITSELF");

	// Revoked only once confirmed, in place; kept where it isn't.
	const revokes = () => sent.filter((one) => one.method === "DELETE");
	await click(button(host, "Revoke") as HTMLElement);
	expect(host.textContent).toContain("Its proxy's capture is refused within a minute.");
	await click(button(host, "Keep"));
	expect(revokes()).toEqual([]);
	await click(button(host, "Revoke") as HTMLElement);
	await click(button(host, "Revoke shop: nginx"));
	expect(revokes()).toEqual([
		{
			method: "DELETE",
			path: "/v0/tokens/tok_00000000000000000001",
			project: "shop",
			body: null,
		},
	]);
	expect(host.textContent).not.toContain("shop: nginx");
	expect(host.textContent).toContain("shop: Vercel");
});

test("says how to issue one with the API where the person may not manage them", async () => {
	const { fetch, sent } = standIn(403);
	const host = await render(fetch as never);
	expect(host.textContent).toContain("token:write");
	expect(host.textContent).toContain('"scopes": ["capture:proxy"]');
	expect(host.querySelector("input")).toBeNull();
	expect(sent.map((one) => one.method)).toEqual(["GET"]);
});
